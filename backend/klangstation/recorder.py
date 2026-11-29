"""Webradio aufnehmen: sofort oder nach Zeitplan, unabhaengig von der Wiedergabe.

Der Stream wird ueber eine eigene HTTP-Verbindung unveraendert in eine Datei geschrieben (MP3, AAC, Ogg wie
gesendet, nichts wird umgerechnet - auf dem Pi kostet das kaum Rechenzeit). Ohne Icy-MetaData-Kopf, sonst
stuenden die Titelangaben des Senders mitten in den Audiodaten. Bricht die Verbindung ab, verbindet die Aufnahme
bis zum Ende der geplanten Zeit neu und schreibt in dieselbe Datei weiter.
Ziel: Lokal/Radioaufnahmen/<Sender>/<Datum Uhrzeit> <Sender>.<Endung>, danach liest MPD den Ordner ein.
Waehrend der Aufnahme heisst die Datei .part (MPD kennt die Endung nicht und liest sie nicht halb ein).
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import secrets
import shutil
import struct
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, Dict, List, Optional, Tuple

import httpx

from .config import MEDIA_ROOT, VERSION
from .ripper import LOCAL_DIR
from .timers import DAYS, next_ring

if TYPE_CHECKING:
    from .core import Core

log = logging.getLogger("klangstation.recorder")

REC_DIR = "Radioaufnahmen"
DURATIONS = (15, 30, 60, 90, 120, 180, 240, 360)   # Minuten
MAX_ACTIVE = 3
MAX_PLANS = 20
MIN_FREE = 300 * 1024 * 1024    # darunter wird die Aufnahme beendet
RETRY = 5                       # Sekunden bis zum neuen Verbindungsversuch
FIRST_DATA = 120                # so lange darf es beim Start dauern, bis der Sender Daten schickt
AUDIO_EXT = {"audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/aac": "aac", "audio/aacp": "aac", "audio/x-aac": "aac",
             "audio/ogg": "ogg", "application/ogg": "ogg", "audio/opus": "opus", "audio/flac": "flac",
             "audio/x-flac": "flac"}
FILE_EXT = ("mp3", "aac", "ogg", "opus", "flac")
_HHMM = re.compile(r"([01]\d|2[0-3]):[0-5]\d")


def rec_root() -> Path:
    return MEDIA_ROOT / LOCAL_DIR / REC_DIR


def safe_name(name: str) -> str:
    """Sendername als Ordner- und Dateiname: ohne Schraegstriche und Steuerzeichen."""
    name = re.sub(r"[\x00-\x1f/\\:*?\"<>|]+", " ", name).strip(" .")
    return re.sub(r"\s+", " ", name)[:80] or "Webradio"


def guess_ext(content_type: str, head: bytes, codec: str = "") -> Optional[str]:
    ext = AUDIO_EXT.get(content_type.split(";")[0].strip().lower())
    if ext:
        return ext
    if head[:3] == b"ID3" or (len(head) > 1 and head[0] == 0xFF and head[1] & 0xF6 == 0xF2):
        return "mp3"     # MPEG Layer III (Sync-Wort, Layer-Bits 01)
    if len(head) > 1 and head[0] == 0xFF and head[1] & 0xF6 == 0xF0:
        return "aac"     # ADTS (Layer-Bits 00)
    if head[:4] == b"OggS":
        return "ogg"
    if head[:4] == b"fLaC":
        return "flac"
    codec = codec.lower()
    return {"mp3": "mp3", "aac": "aac", "aac+": "aac", "ogg": "ogg", "flac": "flac"}.get(codec)


def id3_tag(title: str, artist: str, album: str, year: str) -> bytes:
    """Kleiner ID3v2.3-Kopf (Titel, Interpret, Album, Jahr), damit die Aufnahme in der Bibliothek richtig heisst."""
    def frame(fid: str, text: str) -> bytes:
        data = b"\x01" + b"\xff\xfe" + text.encode("utf-16-le") + b"\x00\x00"  # UTF-16 mit BOM
        return fid.encode() + struct.pack(">I", len(data)) + b"\x00\x00" + data
    body = frame("TIT2", title) + frame("TPE1", artist) + frame("TALB", album) + frame("TYER", year)
    size = len(body)
    syncsafe = bytes(((size >> 21) & 0x7F, (size >> 14) & 0x7F, (size >> 7) & 0x7F, size & 0x7F))
    return b"ID3\x03\x00\x00" + syncsafe + body


def clean_plan(data: Dict[str, Any], old: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Prueft eine geplante Aufnahme aus der Oberflaeche."""
    st = data.get("station") or {}
    url = str(st.get("url", ""))
    if not url.startswith(("http://", "https://")):
        raise ValueError("Bitte wähle einen Sender")
    hhmm = str(data.get("time", ""))
    if not _HHMM.fullmatch(hhmm):
        raise ValueError("Ungültige Startzeit")
    minutes = int(data.get("minutes", 60))
    if minutes not in DURATIONS:
        raise ValueError("Ungültige Dauer")
    days = sorted({int(d) for d in data.get("days") or [] if str(d).isdigit() and 0 <= int(d) < 7})
    return {
        "id": (old or {}).get("id") or secrets.token_hex(4),
        "enabled": bool(data.get("enabled", True)),
        "time": hhmm,
        "days": days,
        "minutes": minutes,
        "station": {"url": url, "name": str(st.get("name", ""))[:120], "uuid": str(st.get("uuid", ""))[:64],
                    "favicon": str(st.get("favicon") or "")[:500], "codec": str(st.get("codec") or "")[:20]},
    }


class Recorder:
    def __init__(self, core: "Core"):
        self.core = core
        self.active: Dict[str, Dict[str, Any]] = {}
        self._tasks: Dict[str, asyncio.Task] = {}
        self._fired: Dict[str, float] = {}
        self.last: Optional[Dict[str, Any]] = None   # zuletzt beendete Aufnahme (Meldung in der Oberflaeche)
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(15, read=30), follow_redirects=True, max_redirects=5,
                                      headers={"User-Agent": f"Klangstation/{VERSION}"})

    async def close(self) -> None:
        for task in list(self._tasks.values()):
            task.cancel()
        await self.http.aclose()

    # ------------------------------------------------------------ Zustand
    def plans(self) -> List[Dict[str, Any]]:
        return list(self.core.settings.get("recordings"))

    def public(self) -> Dict[str, Any]:
        """Kurzfassung fuer den Zustand (Aufnahme-Anzeige)."""
        now = time.time()
        nxt = None
        for plan in self.plans():
            ts = next_ring(plan, now)
            if ts and (nxt is None or ts < nxt["at"]):
                nxt = {"at": ts, "name": plan["station"]["name"], "time": plan["time"],
                       "day": DAYS[time.localtime(ts).tm_wday]}
        return {"active": [self._public(r) for r in self.active.values()], "next": nxt, "last": self.last}

    @staticmethod
    def _public(rec: Dict[str, Any]) -> Dict[str, Any]:
        return {k: rec[k] for k in ("id", "name", "started", "until", "bytes", "file", "state", "reconnects")}

    def files(self, limit: int = 40) -> List[Dict[str, Any]]:
        out = []
        root = rec_root()
        try:
            paths = [p for p in root.rglob("*") if p.is_file() and p.suffix[1:].lower() in FILE_EXT]
        except OSError:
            return []
        for p in sorted(paths, key=lambda p: p.stat().st_mtime, reverse=True)[:limit]:
            st = p.stat()
            out.append({"uri": str(p.relative_to(MEDIA_ROOT)), "name": p.stem, "station": p.parent.name,
                        "size": st.st_size, "mtime": st.st_mtime})
        return out

    def delete_file(self, uri: str) -> None:
        """Laeuft in einem eigenen Thread (Dateisystem); danach liest der Aufrufer die Bibliothek neu ein."""
        path = Path(os.path.realpath(MEDIA_ROOT / uri))
        root = Path(os.path.realpath(rec_root()))
        if root not in path.parents or path.suffix[1:].lower() not in FILE_EXT or not path.is_file():
            raise ValueError("Diese Aufnahme gibt es nicht (mehr)")
        path.unlink()
        try:
            path.parent.rmdir()   # leeren Senderordner mit entfernen
        except OSError:
            pass

    # ------------------------------------------------------------ Zeitplan
    def plan_action(self, action: str, data: Dict[str, Any]) -> List[Dict[str, Any]]:
        plans = self.plans()
        idx = next((i for i, p in enumerate(plans) if p["id"] == data.get("id")), None)
        if action == "save":
            if idx is None:
                if len(plans) >= MAX_PLANS:
                    raise ValueError(f"Höchstens {MAX_PLANS} geplante Aufnahmen")
                plans.append(clean_plan(data))
            else:
                plans[idx] = clean_plan(data, plans[idx])
        elif idx is None:
            raise ValueError("Diese Aufnahme ist nicht (mehr) geplant")
        elif action == "toggle":
            plans[idx] = dict(plans[idx], enabled=not plans[idx]["enabled"])
        elif action == "delete":
            plans.pop(idx)
        else:
            raise ValueError("Unbekannte Aktion")
        self.core.settings.update({"recordings": plans})
        self.core.push()
        return plans

    async def loop(self) -> None:
        while True:
            await asyncio.sleep(5)
            now = time.time()
            for plan in self.plans():
                ts = next_ring(plan, now)
                if ts is None or ts > now:
                    continue
                key = f"{plan['id']}@{int(ts)}"
                if key in self._fired:
                    continue
                self._fired[key] = now
                if not plan["days"]:
                    # Einmalige Aufnahme: danach aus
                    plans = [dict(p, enabled=False) if p["id"] == plan["id"] else p for p in self.plans()]
                    self.core.settings.update({"recordings": plans})
                # bis zum geplanten Ende, auch wenn die Pruefung ein paar Sekunden spaeter dran war
                minutes = max(1.0, plan["minutes"] - (now - ts) / 60)
                try:
                    self.start(plan["station"], minutes, planned=True)
                except ValueError as exc:
                    log.warning("Geplante Aufnahme %s nicht gestartet: %s", plan["station"]["name"], exc)
                    self.last = {"name": plan["station"]["name"], "error": str(exc), "at": now}
                    self.core.push()
            for key, at in list(self._fired.items()):
                if now - at > 3600:
                    del self._fired[key]

    # ------------------------------------------------------------ Aufnehmen
    def start(self, station: Dict[str, Any], minutes: float, planned: bool = False) -> Dict[str, Any]:
        url = str(station.get("url", ""))
        if not url.startswith(("http://", "https://")):
            raise ValueError("Ungültige Stream-Adresse")
        if not planned and minutes not in DURATIONS:
            raise ValueError("Ungültige Dauer")
        if len(self.active) >= MAX_ACTIVE:
            raise ValueError(f"Es laufen schon {MAX_ACTIVE} Aufnahmen")
        if any(r["url"] == url for r in self.active.values()):
            raise ValueError("Dieser Sender wird schon aufgenommen")
        info = self.core.station(url)
        name = str(station.get("name") or info.get("name") or "Webradio")[:120]
        now = time.time()
        rec = {"id": secrets.token_hex(4), "url": url, "name": name, "codec": str(station.get("codec") or ""),
               "started": now, "until": now + minutes * 60, "bytes": 0, "file": "", "state": "connecting",
               "reconnects": 0, "planned": planned}
        self.active[rec["id"]] = rec
        task = asyncio.get_running_loop().create_task(self._run(rec))
        self._tasks[rec["id"]] = task   # asyncio haelt Aufgaben nur schwach
        log.info("Aufnahme gestartet: %s (%d min)", name, round(minutes))
        self.core.push()
        return self._public(rec)

    def stop(self, rec_id: str) -> None:
        task = self._tasks.get(rec_id)
        if not task:
            raise ValueError("Diese Aufnahme läuft nicht (mehr)")
        self.active[rec_id]["stop"] = True
        task.cancel()

    async def _resolve(self, url: str) -> str:
        """Wiedergabelisten (.pls/.m3u) aufloesen; HLS (.m3u8 mit Segmenten) laesst sich so nicht aufnehmen."""
        low = url.lower().split("?")[0]
        if not low.endswith((".pls", ".m3u", ".m3u8")):
            return url
        resp = await self.http.get(url)
        resp.raise_for_status()
        text = resp.text[:20000]
        if "#EXT-X-" in text:
            raise ValueError("Dieser Sender sendet als HLS – das lässt sich nicht aufnehmen")
        for line in text.splitlines():
            line = line.strip()
            if line.lower().startswith("file") and "=" in line:
                line = line.split("=", 1)[1].strip()
            if line.startswith(("http://", "https://")):
                return line
        raise ValueError("Keine Stream-Adresse in der Wiedergabeliste")

    async def _run(self, rec: Dict[str, Any]) -> None:
        part: Optional[Path] = None
        final: Optional[Path] = None
        error = ""
        fh = None
        try:
            folder = rec_root() / safe_name(rec["name"])
            stamp = time.strftime("%Y-%m-%d %H.%M", time.localtime(rec["started"]))
            while time.time() < rec["until"]:
                try:
                    url = await self._resolve(rec["url"])
                    async with self.http.stream("GET", url, headers={"Icy-MetaData": "0"}) as resp:
                        if 400 <= resp.status_code < 500 and fh is None:
                            raise ValueError(f"Sender nicht erreichbar (HTTP {resp.status_code})")
                        if resp.status_code != 200:
                            raise ConnectionError(f"HTTP {resp.status_code}")
                        ctype = resp.headers.get("content-type", "").lower()
                        if "mpegurl" in ctype:
                            raise ValueError("Dieser Sender sendet als HLS – das lässt sich nicht aufnehmen")
                        if "text/html" in ctype:
                            raise ValueError("Die Adresse liefert eine Webseite statt eines Streams")
                        rec["state"] = "recording"
                        self.core.push()
                        checked = time.monotonic()
                        async for chunk in resp.aiter_bytes(16384):
                            if fh is None:
                                ext = guess_ext(ctype, chunk, rec["codec"])
                                if not ext:
                                    raise ValueError(f"Unbekanntes Audioformat ({ctype or 'ohne Angabe'})")
                                # Ordner erst mit den ersten Daten anlegen: fehlgeschlagene Aufnahmen hinterlassen nichts
                                folder.mkdir(parents=True, exist_ok=True)
                                final, part = self._target(folder, f"{stamp} {safe_name(rec['name'])}", ext)
                                rec["file"] = str(final.relative_to(MEDIA_ROOT))
                                fh = open(part, "wb")
                                if ext in ("mp3", "aac"):
                                    lt = time.localtime(rec["started"])
                                    fh.write(id3_tag(f"{rec['name']} – {time.strftime('%d.%m.%Y %H:%M', lt)}",
                                                     rec["name"], REC_DIR, str(lt.tm_year)))
                            fh.write(chunk)
                            rec["bytes"] += len(chunk)
                            if time.time() >= rec["until"]:
                                break
                            if time.monotonic() - checked > 10:
                                checked = time.monotonic()
                                fh.flush()
                                if shutil.disk_usage(folder).free < MIN_FREE:
                                    raise ValueError("Speicher fast voll – Aufnahme beendet")
                except (httpx.HTTPError, ConnectionError) as exc:
                    # nur Netzfehler: Schreibfehler (OSError) beenden die Aufnahme statt endlos neu zu versuchen
                    if time.time() >= rec["until"]:
                        break
                    if fh is None and time.time() - rec["started"] > FIRST_DATA:
                        raise ValueError(f"Sender nicht erreichbar ({str(exc) or exc.__class__.__name__})")
                    rec["state"] = "reconnecting"
                    rec["reconnects"] += 1
                    log.info("Aufnahme %s unterbrochen (%s), neuer Versuch in %d s", rec["name"],
                             str(exc) or exc.__class__.__name__, RETRY)
                    self.core.push()
                    await asyncio.sleep(RETRY)
                    continue
                if time.time() < rec["until"]:
                    # Server hat den Stream beendet: neu verbinden
                    rec["state"] = "reconnecting"
                    rec["reconnects"] += 1
                    await asyncio.sleep(RETRY)
        except asyncio.CancelledError:
            pass
        except ValueError as exc:
            error = str(exc)
        except OSError as exc:
            error = f"Schreiben fehlgeschlagen: {exc.strerror or exc}"
        except Exception as exc:  # noqa: BLE001 - nie still sterben, sonst bliebe die Aufnahme fuer immer "laeuft"
            log.exception("Aufnahme %s abgebrochen", rec["name"])
            error = f"Aufnahme abgebrochen: {exc}"
        finally:
            if fh is not None:
                try:
                    fh.close()
                except OSError:
                    pass
            kept = False
            if part is not None and final is not None:
                try:
                    if rec["bytes"] >= 32 * 1024:
                        os.replace(part, final)
                        kept = True
                    else:
                        part.unlink()
                        try:
                            part.parent.rmdir()   # nur, wenn sonst nichts darin liegt
                        except OSError:
                            pass
                except OSError as exc:
                    error = error or f"Datei nicht gespeichert: {exc.strerror or exc}"
            self.active.pop(rec["id"], None)
            self._tasks.pop(rec["id"], None)
            if not kept and not error:
                error = "Keine Daten vom Sender empfangen"
            self.last = {"name": rec["name"], "file": rec["file"] if kept else "", "error": error,
                         "bytes": rec["bytes"], "at": time.time()}
            if error:
                log.warning("Aufnahme %s: %s", rec["name"], error)
            else:
                log.info("Aufnahme beendet: %s (%.1f MB)", rec["file"], rec["bytes"] / 1e6)
            if kept:
                self.core._spawn(self.core.upload_finished())
            self.core.push()

    @staticmethod
    def _target(folder: Path, base: str, ext: str) -> Tuple[Path, Path]:
        n = 1
        while True:
            name = base if n == 1 else f"{base} ({n})"
            final = folder / f"{name}.{ext}"
            part = folder / f"{name}.{ext}.part"
            if not final.exists() and not part.exists():
                return final, part
            n += 1
