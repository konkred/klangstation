"""Kleine Helfer rund um das Geraet: Update-Hinweis, Musik hochladen, Sichern der Einstellungen."""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import httpx

from .config import MEDIA_ROOT, VERSION
from .ripper import LOCAL_DIR

log = logging.getLogger("klangstation.extras")

# ---------------------------------------------------------------- Update-Hinweis
# Das oeffentliche Repo kennt die neueste Version; es wird nichts ausser der Abfrage selbst uebertragen
# Zuerst ueber die GitHub-API: raw.githubusercontent.com liefert bis zu 5 min alte Staende aus dem Zwischenspeicher, und zwar
# je Kodierung getrennt (gzip-Anfragen sahen kurz nach einem Push noch die alte Version). Die API ist immer aktuell, erlaubt
# aber nur 60 Abfragen pro Stunde und Adresse - dann der Rueckfall auf raw.
UPDATE_API = "https://api.github.com/repos/konkred/klangstation/contents/backend/klangstation/config.py?ref=main"
UPDATE_URL = "https://raw.githubusercontent.com/konkred/klangstation/main/backend/klangstation/config.py"
UPDATE_EVERY = 24 * 3600
_VERSION_LINE = re.compile(r'^VERSION = "(\d+(?:\.\d+)*)"', re.M)


def _version_key(version: str) -> Tuple[int, ...]:
    return tuple(int(p) for p in version.split("."))


class UpdateCheck:
    def __init__(self, current: str = VERSION) -> None:
        self.current = current
        self.latest = ""
        self.checked = 0.0
        self.error = False

    def public(self) -> Dict[str, Any]:
        available = bool(self.latest) and _version_key(self.latest) > _version_key(self.current)
        return {"current": self.current, "latest": self.latest, "available": available,
                "checked": self.checked, "error": self.error}

    async def check(self) -> Dict[str, Any]:
        try:
            async with httpx.AsyncClient(timeout=15) as client:
                try:
                    res = await client.get(UPDATE_API, headers={"Accept": "application/vnd.github.raw"})
                    res.raise_for_status()
                except httpx.HTTPError as exc:
                    log.info("GitHub-API nicht nutzbar (%s), nehme raw.githubusercontent.com", str(exc).splitlines()[0])
                    res = await client.get(UPDATE_URL)
                    res.raise_for_status()
            m = _VERSION_LINE.search(res.text)
            if not m:
                raise ValueError("keine Versionsangabe gefunden")
            self.latest, self.error = m.group(1), False
        except (httpx.HTTPError, ValueError) as exc:
            log.info("Update-Pruefung fehlgeschlagen: %s", exc)
            self.error = True
        self.checked = time.time()
        return self.public()


# ---------------------------------------------------------------- Update aus der Oberflaeche
UPDATE_SOCKET = "/run/ks-update.sock"
UPDATE_STATE = Path("/run/ks-update")


async def update_start() -> Dict[str, Any]:
    """Bittet den root-Helfer ks-update, den Stand von GitHub zu laden und install.sh auszufuehren."""
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(UPDATE_SOCKET), timeout=5)
    except (OSError, asyncio.TimeoutError):
        return {"ok": False, "error": "Update-Dienst fehlt – einmal von Hand mit install.sh aktualisieren"}
    try:
        writer.write(b'{"action": "start"}\n')
        await writer.drain()
        line = await asyncio.wait_for(reader.readline(), timeout=30)
        return json.loads(line or b"{}") or {"ok": False, "error": "Keine Antwort vom Update-Dienst"}
    except asyncio.TimeoutError:
        return {"ok": False, "error": "Zeitüberschreitung"}
    except (OSError, ValueError) as exc:
        return {"ok": False, "error": f"Update-Dienst: {exc}"}
    finally:
        writer.close()


def update_status(lines: int = 12) -> Dict[str, Any]:
    """Stand des Updates und die letzten Zeilen der Ausgabe von install.sh (ohne Farbcodes)."""
    try:
        status = json.loads((UPDATE_STATE / "status.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        status = {"state": "none"}
    try:
        text = (UPDATE_STATE / "log").read_text(encoding="utf-8", errors="replace")
        tail = [re.sub(r"\x1b\[[0-9;]*m", "", l) for l in text.splitlines() if l.strip()][-lines:]
    except OSError:
        tail = []
    status["log"] = tail
    status["available"] = Path(UPDATE_SOCKET).exists()
    return status


# ---------------------------------------------------------------- Musik hochladen
UPLOAD_DIR = MEDIA_ROOT / LOCAL_DIR / "Hochgeladen"
UPLOAD_MAX = 4 * 1024 ** 3        # je Datei
UPLOAD_RESERVE = 500 * 1024 ** 2  # so viel bleibt auf dem Laufwerk frei
UPLOAD_EXT = {".flac", ".mp3", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".wav", ".wma", ".ape", ".wv", ".aif", ".aiff",
              ".dsf", ".dff", ".mka", ".jpg", ".jpeg", ".png", ".lrc"}


def upload_target(rel: str) -> Path:
    """Zielpfad unterhalb von Lokal/Hochgeladen; relative Ordner aus dem Browser bleiben erhalten."""
    parts = rel.replace("\\", "/").split("/")
    if not rel or len(parts) > 8 or any(not p or p.startswith(".") or len(p) > 200 or not p.isprintable() for p in parts):
        raise ValueError("Ungültiger Dateiname")
    if Path(parts[-1]).suffix.lower() not in UPLOAD_EXT:
        raise ValueError("Dieser Dateityp wird nicht angenommen")
    return UPLOAD_DIR.joinpath(*parts)


# ---------------------------------------------------------------- Sichern
BACKUP_FORMAT = 1
BACKUP_MAX = 5 * 1024 ** 2
# Passwort-Hash, Schutzumfang und API-Token bleiben am Geraet; die UPnP-Kennung gehoert zu genau einem Geraet
BACKUP_SKIP = {"auth_hash", "auth_scope", "api_token_hash", "api_token_hint", "upnp_uuid"}


def make_backup(settings: Dict[str, Any], playlist_dir: Path) -> Dict[str, Any]:
    """Einstellungen und Wiedergabelisten als JSON. Freigabe-Passwoerter bleiben draussen."""
    data = {k: v for k, v in settings.items() if k not in BACKUP_SKIP}
    data["shares"] = [dict(s, password="") for s in settings.get("shares", [])]
    playlists = {p.stem: p.read_text(encoding="utf-8", errors="replace") for p in sorted(playlist_dir.glob("*.m3u"))}
    return {"klangstation_backup": BACKUP_FORMAT, "version": VERSION, "created": int(time.time()),
            "settings": data, "playlists": playlists}


def backup_parts(data: Any) -> Tuple[Dict[str, Any], Dict[str, str]]:
    if not isinstance(data, dict) or data.get("klangstation_backup") != BACKUP_FORMAT:
        raise ValueError("Das ist keine Sicherung von Klangstation")
    settings, playlists = data.get("settings"), data.get("playlists", {})
    if not isinstance(settings, dict) or not isinstance(playlists, dict):
        raise ValueError("Die Sicherung ist beschädigt")
    return ({k: v for k, v in settings.items() if k not in BACKUP_SKIP},
            {str(k): v for k, v in playlists.items() if isinstance(v, str)})


# ---------------------------------------------------------------- Nachtmodus
def in_window(start: str, end: str, now: Optional[time.struct_time] = None) -> bool:
    """Liegt die Uhrzeit im Zeitfenster? Es darf ueber Mitternacht gehen; gleiche Zeiten = immer."""
    now = now or time.localtime()
    minute = now.tm_hour * 60 + now.tm_min

    def parse(text: str) -> int:
        return int(text[:2]) * 60 + int(text[3:5])

    a, b = parse(start), parse(end)
    if a == b:
        return True
    return a <= minute < b if a < b else minute >= a or minute < b


def missing_passwords(shares: List[Dict[str, Any]]) -> int:
    return sum(1 for s in shares if s.get("type") == "smb" and s.get("user") and not s.get("password"))
