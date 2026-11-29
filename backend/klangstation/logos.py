"""Senderlogos fuer Webradio: einmal vom Server des Senders laden und auf dem Geraet zwischenspeichern.

Vorher zeigte die Oberflaeche das Logo (favicon aus radio-browser.info) direkt von der Seite des Senders: Das
klappte nicht ohne Internet, bei Sperren gegen Fremdeinbindung und bei Adressen, die nicht mehr gehen. Jetzt
laedt Klangstation es selbst, prueft, dass es ein Bild ist, und gibt es unter /api/art/station heraus.
Reihenfolge: favicon des Senders, sonst radio-browser.info nach der Stream-Adresse fragen, sonst
apple-touch-icon der Homepage. Adressen im eigenen Netz werden nicht abgefragt (kein Umweg ins Heimnetz).
"""
from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import logging
import socket
import time
from pathlib import Path
from typing import Any, Awaitable, Callable, Dict, Optional, Tuple
from urllib.parse import urljoin, urlsplit

import httpx

from .config import VERSION

log = logging.getLogger("klangstation.logos")

MAX_BYTES = 512 * 1024
KEEP = 30 * 86400      # Logo nach 30 Tagen neu laden
RETRY_MISSING = 86400  # kein Logo gefunden: erst nach einem Tag wieder versuchen


def sniff(data: bytes) -> Optional[str]:
    """Bildtyp anhand der ersten Bytes, None = kein (unterstuetztes) Bild."""
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:3] == b"GIF":
        return "image/gif"
    if data[:4] == b"\x00\x00\x01\x00":
        return "image/x-icon"
    head = data[:1024].lstrip().lower()
    if head.startswith(b"<svg") or (head.startswith(b"<?xml") and b"<svg" in head):
        return "image/svg+xml"
    return None


async def _public_host(host: str) -> bool:
    """Nur Server im Internet abfragen, keine Adressen im eigenen Netz (Router, NAS ...)."""
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, None, type=socket.SOCK_STREAM)
    except OSError:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0].split("%")[0])
        except ValueError:
            return False
        if not ip.is_global:
            return False
    return bool(infos)


class StationLogos:
    def __init__(self, cache_dir: Path, lookup: Callable[[str], Awaitable[Dict[str, Any]]]):
        self.dir = cache_dir
        self.lookup = lookup  # Stream-Adresse -> Senderdaten aus radio-browser.info ({} = unbekannt)
        self.http = httpx.AsyncClient(timeout=8, follow_redirects=True, max_redirects=4,
                                      headers={"User-Agent": f"Klangstation/{VERSION}"})
        self._locks: Dict[str, asyncio.Lock] = {}

    async def close(self) -> None:
        await self.http.aclose()

    def _paths(self, stream_url: str) -> Tuple[Path, Path]:
        key = hashlib.sha1(stream_url.encode("utf-8", "replace")).hexdigest()
        return self.dir / (key + ".img"), self.dir / (key + ".json")

    @staticmethod
    def _missing(info: Dict[str, Any], station: Dict[str, Any]) -> bool:
        """Vergeblich gesucht und seitdem nichts Neues bekannt (z. B. Logo-Adresse erst beim Abspielen gemerkt)?"""
        if info.get("type") or not info or time.time() - info.get("at", 0) >= RETRY_MISSING:
            return False
        return (station.get("favicon") or "") == info.get("favicon", "")

    def known_missing(self, stream_url: str, station: Dict[str, Any]) -> bool:
        """Wurde schon vergeblich gesucht? Dann zeigt die Oberflaeche gleich den Platzhalter."""
        _, meta = self._paths(stream_url)
        try:
            info = json.loads(meta.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        return self._missing(info, station)

    async def get(self, stream_url: str, station: Dict[str, Any]) -> Optional[Tuple[bytes, str]]:
        img, meta = self._paths(stream_url)
        try:
            info = json.loads(meta.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            info = {}
        age = time.time() - info.get("at", 0)
        if info.get("type") and age < KEEP:
            try:
                return img.read_bytes(), info["type"]
            except OSError:
                pass
        elif self._missing(info, station):
            return None
        lock = self._locks.setdefault(stream_url, asyncio.Lock())
        async with lock:
            found = await self._find(stream_url, station)
            self.dir.mkdir(parents=True, exist_ok=True)
            try:
                if found:
                    img.write_bytes(found[0])
                    meta.write_text(json.dumps({"type": found[1], "at": time.time(), "from": found[2]}))
                elif info.get("type") and img.exists():
                    # Server gerade nicht erreichbar: altes Logo weiter verwenden
                    meta.write_text(json.dumps(dict(info, at=time.time())))
                    return img.read_bytes(), info["type"]
                else:
                    meta.write_text(json.dumps({"at": time.time(), "favicon": station.get("favicon") or ""}))
            except OSError as exc:
                log.info("Senderlogo nicht gespeichert: %s", exc)
            self._locks.pop(stream_url, None)
        return (found[0], found[1]) if found else None

    async def _find(self, stream_url: str, station: Dict[str, Any]) -> Optional[Tuple[bytes, str, str]]:
        tried = set()
        candidates = [station.get("favicon") or ""]
        homepage = station.get("homepage") or ""
        for step in range(3):
            for url in candidates:
                if url and url not in tried:
                    tried.add(url)
                    data = await self._fetch(url)
                    if data:
                        return data[0], data[1], url
            if step == 0:
                # Sender ohne (gueltiges) Logo: radio-browser.info kennt es vielleicht unter der Stream-Adresse
                try:
                    rb = await self.lookup(stream_url)
                except Exception:  # noqa: BLE001 - Verzeichnis nicht erreichbar
                    rb = {}
                candidates = [rb.get("favicon") or ""]
                homepage = homepage or rb.get("homepage") or ""
            elif step == 1 and homepage.startswith(("http://", "https://")):
                candidates = [urljoin(homepage, "/apple-touch-icon.png")]
            else:
                break
        log.info("Kein Senderlogo fuer %s", station.get("name") or stream_url)
        return None

    async def _fetch(self, url: str) -> Optional[Tuple[bytes, str]]:
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return None
        if not await _public_host(parts.hostname):
            log.info("Senderlogo uebergangen (Adresse im eigenen Netz): %s", parts.hostname)
            return None
        try:
            async with self.http.stream("GET", url) as resp:
                if resp.status_code != 200:
                    return None
                # Weiterleitungen koennen ins eigene Netz zeigen
                host = resp.url.host
                if host != parts.hostname and not await _public_host(host):
                    return None
                data = b""
                async for chunk in resp.aiter_bytes():
                    data += chunk
                    if len(data) > MAX_BYTES:
                        return None
        except (httpx.HTTPError, OSError):
            return None
        kind = sniff(data)
        return (data, kind) if kind and len(data) > 64 else None
