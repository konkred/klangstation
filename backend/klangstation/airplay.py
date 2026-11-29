"""Liest die Metadaten-Pipe von shairport-sync (Titel, Interpret, Album, Cover, Position)."""
from __future__ import annotations

import asyncio
import base64
import binascii
import collections
import logging
import os
import re
import socket
import stat
import time
from pathlib import Path
from typing import Awaitable, Callable, Dict, Optional

log = logging.getLogger("klangstation.airplay")

_ITEM = re.compile(
    rb"<item><type>([0-9a-f]{8})</type><code>([0-9a-f]{8})</code><length>(\d+)</length>"
    rb"(?:\s*<data encoding=\"base64\">\s*(.*?)</data>)?\s*</item>", re.S)

_FIELDS = {("core", "minm"): "title", ("core", "asar"): "artist", ("core", "asal"): "album"}
# Fuer die Diagnose mitprotokollierte shairport-Codes (Titelwechsel, Bilder, Sitzungsende)
_TRACE_CODES = {"mdst", "mden", "pcst", "pcen", "PICT", "pbeg", "pend", "pfls", "prsm", "prgr", "phb0",
                "snam", "snua", "clip", "conn", "disc"}
_SUFFIX = re.compile(r"\s+[•·]\s+[^•·]*video[^•·]*$", re.I)


def _image_complete(data: bytes) -> bool:
    """JPEG muss mit EOI enden, PNG einen IEND-Block haben (abschliessende Nullen zaehlen nicht)."""
    if data[:3] == b"\xff\xd8\xff":
        return data.rstrip(b"\x00").endswith(b"\xff\xd9")
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return b"IEND" in data[-64:]
    return True


def _code(hexstr: bytes) -> str:
    return bytes.fromhex(hexstr.decode()).decode("latin-1")


async def _host_name(ip: str) -> str:
    """Rechnername zur Adresse: erst mDNS (iPhones melden sich oft nur ueber link-lokales IPv6), dann DNS."""
    try:
        proc = await asyncio.create_subprocess_exec("avahi-resolve", "-a", ip, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(proc.communicate(), 5)
        parts = out.decode("utf-8", "replace").split()
        if len(parts) >= 2:
            return parts[1]
    except (OSError, asyncio.TimeoutError):
        pass
    try:
        return (await asyncio.wait_for(asyncio.to_thread(socket.gethostbyaddr, ip), 5))[0]
    except (OSError, asyncio.TimeoutError):
        return ""


def _friendly(host: str) -> str:
    """"iPhone-JJT60D06J3.local" -> "iPhone-JJT60D06J3": der Rechnername, wie das Geraet ihn meldet."""
    return host.split(".")[0].strip()


class MetadataReader:
    def __init__(self, pipe: Path, on_update: Callable[[Dict], Awaitable[None]]):
        self.pipe = pipe
        self.on_update = on_update
        self.meta: Dict = {}
        self.cover: bytes = b""
        self.cover_version = 0
        # RTP-Zeitstempel ordnen Bild und Titeldaten demselben Titel zu (mdst/pcst)
        self.meta_rtp: Optional[str] = None
        self.pic_rtp: Optional[str] = None
        self.cover_rtp: Optional[str] = None
        self.trace: "collections.deque[str]" = collections.deque(maxlen=40)
        # Zwischen mdst und mden kommen Titel, Interpret und Album einzeln - erst bei mden gemeinsam
        # uebernehmen. Sonst sah jeder andere Abruf des Zustands (Verlauf, Cover ueber MusicBrainz) kurz das
        # neue Album neben dem alten Interpreten ("Results May Vary" von The Who)
        self._in_block = False
        self._block: Dict[str, str] = {}
        self._block_rtp: Optional[str] = None  # RTP-Zeitstempel des zuletzt uebernommenen Blocks
        self._tasks: "set[asyncio.Task]" = set()

    def ensure_pipe(self) -> None:
        self.pipe.parent.mkdir(parents=True, exist_ok=True)
        if self.pipe.exists() and not stat.S_ISFIFO(self.pipe.stat().st_mode):
            self.pipe.unlink()
        if not self.pipe.exists():
            os.mkfifo(str(self.pipe), 0o660)

    def reset(self, keep_client: bool = False) -> None:
        # Name und Adresse des Handys kommen nur beim Verbinden - bei "pend" (Pause, Titelwechsel) behalten
        kept = {k: self.meta[k] for k in ("client", "client_ip") if keep_client and k in self.meta}
        self.meta = kept
        self.cover = b""
        self.meta_rtp = self.pic_rtp = self.cover_rtp = None
        self._in_block = False
        self._block = {}
        self._block_rtp = None

    def _commit_block(self) -> None:
        """Titeldaten eines mdst/mden-Blocks auf einmal uebernehmen. Neuer Titel (anderer RTP-Zeitstempel, ohne
        Zeitstempel: Block mit Titel): Felder, die der Block nicht mitbringt, gehoeren zum alten und fallen weg
        (kein altes Album zum neuen Interpreten). Weitere Bloecke zum selben Titel ergaenzen nur."""
        block, self._block = self._block, {}
        if not block:
            return
        new = self.meta_rtp != self._block_rtp if self.meta_rtp else "title" in block
        self._block_rtp = self.meta_rtp
        if new:
            for field in ("title", "artist", "album"):
                self.meta.pop(field, None)
        self.meta.update(block)

    async def _lookup_name(self, ip: str) -> None:
        host = await _host_name(ip)
        log.info("AirPlay von %s (%s)", ip, host or "kein Name")
        name = _friendly(host) if host else ""
        if name and self.meta.get("client_ip") == ip and not self.meta.get("client"):
            self.meta["client"] = name
            await self.on_update(self.meta)

    @property
    def cover_current(self) -> bool:
        """Gehoert das zuletzt empfangene Bild zum aktuellen Titel?"""
        if not self.cover:
            return False
        return not self.meta_rtp or not self.cover_rtp or self.cover_rtp == self.meta_rtp

    def position(self) -> float:
        """Aktuelle Position; shairport-sync meldet sie nur bei Start und Spulen."""
        elapsed = self.meta.get("elapsed", 0.0)
        if not self.meta.get("paused") and self.meta.get("at"):
            elapsed += time.time() - self.meta["at"]
        duration = self.meta.get("duration") or 0
        return min(elapsed, duration) if duration else elapsed

    async def run(self) -> None:
        if not hasattr(os, "mkfifo"):
            return
        self.ensure_pipe()
        loop = asyncio.get_running_loop()
        # O_RDWR: Unter Linux blockiert das Oeffnen nie und es gibt kein EOF,
        # wenn shairport-sync neu startet. Gelesen wird ereignisgesteuert.
        fd = os.open(str(self.pipe), os.O_RDWR | os.O_NONBLOCK)
        queue: "asyncio.Queue[bytes]" = asyncio.Queue()

        def readable() -> None:
            try:
                data = os.read(fd, 65536)
            except BlockingIOError:
                return
            if data:
                queue.put_nowait(data)

        loop.add_reader(fd, readable)
        buf = b""
        try:
            while True:
                buf += await queue.get()
                buf = await self._consume(buf)
        finally:
            loop.remove_reader(fd)
            os.close(fd)

    async def _consume(self, buf: bytes) -> bytes:
        changed = False
        end = 0
        for m in _ITEM.finditer(buf):
            end = m.end()
            kind, code = _code(m.group(1)), _code(m.group(2))
            try:
                data = base64.b64decode(m.group(4)) if m.group(4) else b""
            except (binascii.Error, ValueError):
                self.trace.append(f"{time.strftime('%H:%M:%S')} {kind}/{code} kaputt")
                continue
            if kind == "core" or code in _TRACE_CODES:
                preview = f"{len(data)} Bytes" if code == "PICT" else data[:60].decode("utf-8", "replace")
                self.trace.append(f"{time.strftime('%H:%M:%S')} {kind}/{code} {preview}")
            field = _FIELDS.get((kind, code))
            if field:
                value = data.decode("utf-8", "replace")
                if field == "artist":
                    # Apple Music haengt z. B. " • Video verfügbar" an den Interpreten
                    value = _SUFFIX.sub("", value)
                if self._in_block:
                    self._block[field] = value
                else:
                    self.meta[field] = value
                    changed = True
            elif (kind, code) == ("ssnc", "mdst"):
                self.meta_rtp = data.decode("ascii", "replace").strip() or None
                self._in_block = True
                self._block = {}
            elif (kind, code) == ("ssnc", "mden"):
                self._in_block = False
                self._commit_block()
                changed = True
            elif (kind, code) == ("ssnc", "pcst"):
                self.pic_rtp = data.decode("ascii", "replace").strip() or None
            elif (kind, code) == ("ssnc", "PICT") and data and not _image_complete(data):
                # shairport-sync liefert manche Bilder nur teilweise (Rest mit Nullen aufgefuellt)
                got = len(data.rstrip(b"\x00"))
                self.trace.append(f"{time.strftime('%H:%M:%S')} ssnc/PICT unvollstaendig ({got} von {len(data)} Bytes), verworfen")
                log.info("AirPlay-Cover unvollstaendig (%d von %d Bytes), verworfen", got, len(data))
                self.pic_rtp = None
            elif (kind, code) == ("ssnc", "PICT") and data:
                self.cover = data
                self.cover_rtp = self.pic_rtp or self.meta_rtp
                self.pic_rtp = None
                self.cover_version += 1
                changed = True
            elif (kind, code) == ("ssnc", "prgr") and data:
                try:
                    start, cur, stop = (int(x) for x in data.decode().split("/"))
                    # RTP-Zeitstempel sind 32 Bit und koennen ueberlaufen
                    self.meta["elapsed"] = ((cur - start) & 0xFFFFFFFF) / 44100.0
                    self.meta["duration"] = ((stop - start) & 0xFFFFFFFF) / 44100.0
                    self.meta["at"] = time.time()
                    self.meta["paused"] = False
                    changed = True
                except ValueError:
                    pass
            elif (kind, code) == ("ssnc", "pvol") and data:
                # "airplay_volume,volume,lowest,highest"; AirPlay-Skala -30..0 dB, -144 = stumm
                try:
                    av = float(data.decode().split(",")[0])
                    self.meta["volume"] = 0 if av <= -144 else round(max(0.0, min(1.0, (av + 30) / 30)) * 100)
                    changed = True
                except ValueError:
                    pass
            elif (kind, code) == ("ssnc", "pfls") and not self.meta.get("paused"):
                self.meta["elapsed"] = self.position()
                self.meta["paused"] = True
                changed = True
            elif (kind, code) == ("ssnc", "prsm") and self.meta.get("paused"):
                self.meta["at"] = time.time()
                self.meta["paused"] = False
                changed = True
            elif (kind, code) == ("ssnc", "snam") and data:
                self.meta["client"] = data.decode("utf-8", "replace")
                log.info("AirPlay von %s", self.meta["client"])
                changed = True
            elif (kind, code) == ("ssnc", "clip") and data:
                ip = data.decode("utf-8", "replace").strip()
                if ip != self.meta.get("client_ip"):
                    self.meta["client_ip"] = ip
                    if not self.meta.get("client"):
                        # AirPlay 2 schickt oft keinen Namen: den Rechnernamen beim Router erfragen
                        task = asyncio.get_running_loop().create_task(self._lookup_name(ip))
                        self._tasks.add(task)  # asyncio haelt Aufgaben nur schwach
                        task.add_done_callback(self._tasks.discard)
            elif (kind, code) == ("ssnc", "pend"):
                self.reset(keep_client=True)
                changed = True
        if changed and not self._in_block:
            await self.on_update(self.meta)
        rest = buf[end:]
        return rest[-2_000_000:]  # nie unbegrenzt wachsen
