"""Netzwerk-Lautsprecher (UPnP/DLNA) als Ausgabe.

Alle Quellen spielen auf eine ALSA-Schleife (snd-aloop, Karte "KSNet"). arecord liest sie am anderen Ende aus,
Klangstation bietet den Ton als endloses WAV an und laesst den Lautsprecher diese Adresse abspielen. Der haelt
immer ein bis zwei Sekunden Vorrat; Pause und Titelsprung gehen darum zusaetzlich direkt an ihn.

Geraete von Onkyo/Pioneer werden ueber eISCP (TCP 60128) gefunden, eingeschaltet und in der Lautstaerke geregelt:
Sie melden Aenderungen am Drehrad sofort. Receiver von Denon/Marantz koennen dasselbe ueber Telnet (TCP 23). Bei allen anderen geht die Lautstaerke ueber UPnP (RenderingControl).
"""
from __future__ import annotations

import asyncio
import collections
import html
import ipaddress
import logging
import re
import secrets
import socket
import struct
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any, Awaitable, Callable, Deque, Dict, List, NamedTuple, Optional, Tuple
from urllib.parse import urljoin, urlsplit

import httpx

log = logging.getLogger("klangstation.netspeaker")

CARD = "KSNet"                          # Name der ALSA-Schleife (Installer: /etc/modprobe.d/klangstation.conf)
DEVICE = f"hw:CARD={CARD},DEV=0"        # hier spielen die Quellen hinein
CAPTURE = f"hw:CARD={CARD},DEV=1"       # hier kommt der Ton wieder heraus
PREFIX = "upnp:"                        # Kennung in der Einstellung "output"

RATE = 44100
BPS = RATE * 4                          # Bytes je Sekunde (S16, Stereo)
CHUNK = BPS // 20                       # 50 ms
SILENCE = bytes(CHUNK)
MAX_QUEUE = 10 * 20                     # laenger als 10 s Rueckstand wird nie aufgehoben
BASE_LATENCY = 1.0                      # s Vorrat, den Lautsprecher mindestens brauchen
TAKEN_PAUSE = 8.0                       # s Pause der Quelle, bis ein anderweitig genutzter Lautsprecher wieder geholt wird
IDLE_RELEASE = 300                      # s ohne Wiedergabe, bis der Lautsprecher freigegeben wird

EISCP_PORT = 60128
DENON_PORT = 23
DENON_MAX = 98                          # lautester Wert; 1 % = 1 Stufe, damit Player und Anzeige am Geraet dasselbe zeigen
# Feste Adressen der Geraetebeschreibung: manche Geraete antworten nicht auf die Suche (Denon AVR-X1800H, MRX-5)
KNOWN_PATHS = (":8888/upnp_descriptor_0",                               # Onkyo, Pioneer
               ":60006/upnp/desc/aios_device/aios_device.xml",          # Denon, Marantz (HEOS)
               ":8080/description.xml",                                 # aeltere Denon, Marantz
               ":49154/MediaRenderer/desc.xml",                         # Yamaha
               ":1400/xml/device_description.xml",                      # Sonos
               ":9197/dmr",                                             # Samsung
               ":49152/description.xml", ":49494/description.xml")      # LinkPlay, gmediarender
SSDP = ("239.255.255.250", 1900)
DLNA = "DLNA.ORG_OP=00;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"


def card_present() -> bool:
    return Path(f"/proc/asound/{CARD}").exists()


class View(NamedTuple):
    """Was gerade spielt, soweit es den Lautsprecher angeht."""
    state: str              # play, pause, stop
    key: Tuple[str, str]    # (Art, Titel bzw. Adresse)
    left: Optional[float]   # Restzeit des Titels in s, None = unbekannt
    margin: float = 8.0     # so nah am Ende gilt ein Titelwechsel als normales Titelende


def decide(old: View, new: View) -> Optional[str]:
    """Befehl fuer den Lautsprecher beim Wechsel von old nach new: pause, resume, flush oder None."""
    if new.state == "pause":
        return "pause" if old.state == "play" else None
    if new.state != "play":
        return "flush" if old.state in ("play", "pause") else None
    if old.state == "pause":
        return "resume" if old.key == new.key else "flush"
    if old.state == "play" and old.key != new.key:
        # Anderer Sender oder mitten im Titel gesprungen: Rest des alten Titels nicht mehr ausspielen
        if "radio" in (old.key[0], new.key[0]) or old.key[0] != new.key[0]:
            return "flush"
        if old.left is not None and old.left > old.margin:
            return "flush"
    return None


# ------------------------------------------------------------------ Suche
def eiscp_frame(command: str, unit: str = "1") -> bytes:
    data = f"!{unit}{command}\r\n".encode("ascii")
    return b"ISCP" + struct.pack(">II", 16, len(data)) + b"\x01\x00\x00\x00" + data


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def parse_description(xml: bytes, location: str) -> Optional[Dict[str, Any]]:
    """Name und Steueradressen aus der Geraetebeschreibung; None, wenn es kein Lautsprecher ist."""
    try:
        root = ET.fromstring(xml)
    except ET.ParseError:
        return None
    for dev in (el for el in root.iter() if _local(el.tag) == "device"):
        plain = {_local(c.tag): (c.text or "").strip() for c in dev if len(c) == 0}
        if ":MediaRenderer:" not in plain.get("deviceType", ""):
            continue
        services: Dict[str, Dict[str, str]] = {}
        for svc in (el for el in dev.iter() if _local(el.tag) == "service"):
            s = {_local(c.tag): (c.text or "").strip() for c in svc}
            m = re.match(r"urn:schemas-upnp-org:service:(AVTransport|RenderingControl):\d+$", s.get("serviceType", ""))
            if m and s.get("controlURL"):
                services[m.group(1)] = {"type": s["serviceType"], "control": urljoin(location, s["controlURL"]),
                                        "scpd": urljoin(location, s.get("SCPDURL", ""))}
        udn = plain.get("UDN", "")
        if udn and "AVTransport" in services:
            port = plain.get("X_ipRemoteTcpPort", "")
            maker, model = plain.get("manufacturer", ""), plain.get("modelName", "")
            if model.lower().startswith(maker.lower()):
                maker = ""      # "Denon" + "Denon AVR-X1800H"
            return {"id": PREFIX + udn, "name": plain.get("friendlyName") or plain.get("modelName") or udn,
                    "model": " ".join(x for x in (maker, model) if x),
                    "location": location, "services": services,
                    "eiscp": int(port) if port.isdigit() and 0 < int(port) < 65536 else 0,
                    "denon": DENON_PORT if plain.get("manufacturer", "").lower().startswith(("denon", "marantz")) else 0}
    return None


async def describe(http: httpx.AsyncClient, location: str) -> Optional[Dict[str, Any]]:
    try:
        resp = await http.get(location, timeout=4)
        if resp.status_code != 200 or len(resp.content) > 200_000:
            return None
    except (httpx.HTTPError, httpx.InvalidURL, ValueError):
        return None
    dev = parse_description(resp.content, location)
    host = urlsplit(location).hostname
    # Steueradressen muessen auf dasselbe Geraet zeigen
    if dev and all(urlsplit(s["control"]).hostname == host for s in dev["services"].values()):
        return dev
    return None


class _Search(asyncio.DatagramProtocol):
    def __init__(self) -> None:
        self.locations: Dict[str, None] = {}   # als geordnete Menge

    def datagram_received(self, data: bytes, addr) -> None:
        ip = addr[0]
        if data.startswith(b"ISCP"):
            if b"ECN" in data:
                # Netzwerkmodul von Onkyo/Pioneer: antwortet teils nicht auf SSDP, die Adresse ist aber fest
                self.locations[f"http://{ip}:8888/upnp_descriptor_0"] = None
            return
        m = re.search(rb"^location:\s*(http://\S+)", data, re.I | re.M)
        if m:
            loc = m.group(1).decode("ascii", "replace")
            try:
                if urlsplit(loc).hostname == ip:   # keine Verweise auf fremde Rechner verfolgen
                    self.locations[loc] = None
            except ValueError:
                pass

    def error_received(self, exc) -> None:
        log.debug("Lautsprecher-Suche: %s", exc)


async def discover(http: httpx.AsyncClient, own_udn: str = "", wait: float = 3.0) -> List[Dict[str, Any]]:
    """Sucht UPnP-Lautsprecher per SSDP und eISCP (ohne den eigenen UPnP-Empfaenger)."""
    loop = asyncio.get_running_loop()
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
    sock.setblocking(False)
    sock.bind(("", 0))
    transport, found = await loop.create_datagram_endpoint(_Search, sock=sock)
    try:
        for _ in range(2):   # UDP kann verloren gehen
            for version in (1, 2):
                transport.sendto((f"M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\n"
                                  f"ST: urn:schemas-upnp-org:device:MediaRenderer:{version}\r\n\r\n").encode(), SSDP)
            for unit in ("x", "p"):   # x = Onkyo, p = Pioneer
                transport.sendto(eiscp_frame("ECNQSTN", unit), ("255.255.255.255", EISCP_PORT))
            await asyncio.sleep(wait / 2)
    finally:
        transport.close()
    devices = await asyncio.gather(*(describe(http, loc) for loc in list(found.locations)[:30]))
    out: Dict[str, Dict[str, Any]] = {}
    for dev in devices:
        if dev and not (own_udn and own_udn in dev["id"]):
            out.setdefault(dev["id"], dev)
    return sorted(out.values(), key=lambda d: d["name"].lower())


def check_address(address: str) -> str:
    """Nur IPv4-Adressen im Heimnetz: der Server soll fuer niemanden fremde Adressen abfragen."""
    try:
        ip = ipaddress.IPv4Address(address.strip())
    except ValueError:
        raise ValueError("Bitte eine IP-Adresse wie 192.168.178.40 eingeben")
    if not ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast or ip.is_unspecified or ip.is_reserved:
        raise ValueError("Die Adresse gehört nicht zum Heimnetz")
    return str(ip)


async def probe(http: httpx.AsyncClient, address: str, own_udn: str = "", wait: float = 2.0) -> List[Dict[str, Any]]:
    """Fragt ein einzelnes Geraet direkt: per SSDP und eISCP an seine Adresse und ueber die bekannten Beschreibungen."""
    ip = check_address(address)
    transport, found = await asyncio.get_running_loop().create_datagram_endpoint(_Search, local_addr=("0.0.0.0", 0))
    try:
        for version in (1, 2):
            transport.sendto((f"M-SEARCH * HTTP/1.1\r\nHOST: {ip}:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\n"
                              f"ST: urn:schemas-upnp-org:device:MediaRenderer:{version}\r\n\r\n").encode(), (ip, SSDP[1]))
        for unit in ("x", "p"):
            transport.sendto(eiscp_frame("ECNQSTN", unit), (ip, EISCP_PORT))
        known = asyncio.gather(*(describe(http, f"http://{ip}{path}") for path in KNOWN_PATHS))
        await asyncio.sleep(wait)
    finally:
        transport.close()
    answers = [loc for loc in list(found.locations)[:10] if urlsplit(loc).hostname == ip]
    devices = list(await known) + list(await asyncio.gather(*(describe(http, loc) for loc in answers)))
    out: Dict[str, Dict[str, Any]] = {}
    for dev in devices:
        if dev and not (own_udn and own_udn in dev["id"]):
            out.setdefault(dev["id"], dev)
    return list(out.values())


# ------------------------------------------------------------------ Lautsprecher
class PhoneKnob:
    """Gleicht den Regler im Handy (Bluetooth, UPnP) mit dem Lautsprecher ab; entscheidet nur, wer wem folgt."""
    GREETING = 5.0      # so lange nach dem Verbinden macht das Handy nicht lauter
    ECHO = 3.0          # so lange gilt ein fast gleicher Wert als Antwort auf unseren (Handys runden auf Stufen)

    def __init__(self, key: str) -> None:
        self.key = key
        self.phone: Optional[int] = None
        self.speaker: Optional[int] = None      # Stand des Lautsprechers, den das Handy kennt; None = unbekannt
        self._since: Optional[float] = None
        self._sent: List["tuple[float, int]"] = []

    def step(self, phone: int, speaker: int, playing: bool, now: float) -> "tuple[str, int]":
        """-> ("phone", Wert) Regler im Handy stellen, ("speaker", Wert) Lautsprecher stellen, ("", 0) nichts."""
        if self._since is None:
            self._since = now
        self._sent = [s for s in self._sent if now - s[0] < self.ECHO]
        moved = self.phone is not None and phone != self.phone
        self.phone = phone
        if moved and not any(abs(phone - v) <= 3 for _, v in self._sent):
            if playing and (phone < speaker or now - self._since >= self.GREETING):
                self.speaker = phone    # greift eine Obergrenze, bekommt das Handy im naechsten Schritt den echten Wert
                return ("speaker", phone) if phone != speaker else ("", 0)
            self.speaker = None         # beim Verbinden oder waehrend etwas anderes spielt: zurueckstellen
        if speaker == self.speaker:
            return "", 0
        self.speaker = speaker
        if phone == speaker:
            return "", 0
        self._sent.append((now, speaker))
        self.phone = speaker
        return "phone", speaker


class NetSpeaker:
    def __init__(self, view: Callable[[], Awaitable[View]], on_volume: Callable[[], None],
                 on_change: Callable[[], None], port: int,
                 on_missed: Optional[Callable[[float], Awaitable[None]]] = None):
        self._view = view
        self._on_missed = on_missed     # so viele Sekunden der Quelle waren nicht zu hoeren (Aufwachen)
        self._on_volume = on_volume     # Lautstaerke geaendert, egal von wem
        self._on_change = on_change     # Verbindungszustand geaendert
        self._port = port
        self.http = httpx.AsyncClient(timeout=6)
        self.conf: Optional[Dict[str, Any]] = None
        self.dev: Optional[Dict[str, Any]] = None
        self.error = ""
        self.extra = 0.0                # zusaetzlicher Vorrat in s
        self.vmax = 100
        self.step: Optional[int] = None  # Lautstaerke in Stufen des Geraets
        self.muted = False
        self._scale = False             # Zahl der Stufen (vmax) bekannt
        self._early: Optional[int] = None  # Lautstaerke, die davor schon gemeldet wurde
        self._no_eiscp = False
        self._denon: Optional[asyncio.StreamWriter] = None
        self._denon_max = DENON_MAX     # am Receiver eingestellte Obergrenze
        self._upnp_muted = False        # von uns per UPnP stummgeschaltet (Titelsprung)
        self._want: Optional[Tuple[int, int]] = None   # (Prozent, Stufe) der letzten eigenen Vorgabe
        self._power: Optional[bool] = None
        self._input = ""                # gewaehlter Eingang (Denon), "NET" = Netzwerk
        self._taken = False             # am Geraet anderer Eingang, ausgeschaltet oder andere App
        self._tasks: List[asyncio.Task] = []
        self._server: Optional[asyncio.AbstractServer] = None
        self._eiscp: Optional[asyncio.StreamWriter] = None
        self._wake = asyncio.Event()
        self._queue: Deque[bytes] = collections.deque()
        self._filled = asyncio.Event()
        self._ready = asyncio.Event()
        self._token = ""
        self._reset_stream()
        self._collect = False           # Ton aufheben (Verbindung laeuft oder wird aufgebaut)
        self._hold = False              # Pause: keinen Ton nachschicken, sonst spielt der Lautsprecher weiter
        self._sound = False             # seit der letzten Freigabe kam Ton an
        self._gen = 0
        self._restart = False
        self._warmup = False            # Geraet wacht gerade auf: nur Stille schicken
        self._renewed = False           # Rueckstand vom Aufwachen in dieser Wiedergabe schon abgebaut

    # -------------------------------------------------------- von aussen
    @property
    def active(self) -> bool:
        return self.conf is not None

    @property
    def streaming(self) -> bool:
        return self._playing or self._hold

    @property
    def volume(self) -> int:
        """Lautstaerke in %, -1 = unbekannt."""
        if self.step is None:
            return -1
        if self._want and self._want[1] == self.step:
            return self._want[0]   # genau die Vorgabe zurueckgeben, nicht die auf Stufen gerundete
        return round(self.step / self.vmax * 100)

    @property
    def latency(self) -> float:
        """So weit liegt der hoerbare Ton hinter der Quelle zurueck (s)."""
        return max(0.0, min(20.0, self._ahead())) if self.streaming else 0.0

    def public(self) -> Optional[Dict[str, Any]]:
        if not self.conf:
            return None
        return {"name": self.conf["name"], "streaming": self.streaming, "error": self.error,
                "latency": round(self.latency, 1), "taken": self._taken}

    def rename(self, name: str) -> None:
        if self.conf:
            self.conf["name"] = name
            if self.dev:
                self.dev["name"] = name

    async def start(self, conf: Dict[str, Any], extra: float) -> None:
        self.extra = float(extra)
        if self.conf and self.conf["id"] == conf["id"]:
            return
        await self.stop()
        self.conf = dict(conf)
        self.dev, self.error, self.step, self._want, self._power = None, "", None, None, None
        self.vmax, self._scale, self._early, self._no_eiscp = 100, False, None, False
        self.muted, self._denon_max = False, DENON_MAX
        self._input, self._taken = "", False
        try:
            self._server = await asyncio.start_server(self._serve, "0.0.0.0", self._port)
        except OSError:
            self._server = await asyncio.start_server(self._serve, "0.0.0.0", 0)
        self._ready.clear()
        self._tasks = [asyncio.create_task(self._forever("Aufnahme", self._capture)),
                       asyncio.create_task(self._forever("Steuerung", self._control)),
                       asyncio.create_task(self._forever("Lautstaerke", self._volume_loop))]
        # Die Aufnahme legt das Format der Schleife fest: sie muss laufen, bevor eine Quelle sie oeffnet
        try:
            await asyncio.wait_for(self._ready.wait(), 5)
        except asyncio.TimeoutError:
            log.warning("Netzwerk-Lautsprecher: Aufnahme von der ALSA-Schleife startet nicht")

    async def stop(self) -> None:
        streaming = self.streaming
        tasks, self._tasks = self._tasks, []
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        if streaming:
            try:
                await asyncio.wait_for(self._soap("AVTransport", "Stop"), 3)
            except (ConnectionError, ValueError, asyncio.TimeoutError):
                pass
        if self._server:
            self._server.close()
            self._server = None
        self.conf = self.dev = None
        self._collect = self._hold = self._playing = False
        self._gen += 1   # laufende Uebertragung beenden
        self._filled.set()

    async def close(self) -> None:
        await self.stop()
        await self.http.aclose()

    def poke(self) -> None:
        """Etwas hat sich geaendert (Titel, Pause ...): gleich nachsehen."""
        self._wake.set()

    def set_buffer(self, extra: float) -> None:
        """Vorrat aendern: ein laufender Stream wird dafuer neu aufgebaut."""
        if self.active and float(extra) != self.extra:
            self.extra = float(extra)
            self._restart = True
            self._wake.set()

    async def wait_volume(self, timeout: float) -> int:
        end = time.monotonic() + timeout
        while self.step is None and time.monotonic() < end:
            await asyncio.sleep(0.1)
        return self.volume

    async def set_volume(self, percent: int) -> None:
        percent = max(0, min(100, percent))
        step = round(percent / 100 * self.vmax)
        if percent and not step:
            step = 1
        if self._eiscp and not self._eiscp.is_closing():
            self._eiscp.write(eiscp_frame(f"MVL{step:02X}"))
            await self._eiscp.drain()
        elif self._denon and not self._denon.is_closing():
            step = min(step, self._denon_max)
            self._denon.write(f"MV{step:02d}\r".encode())
            await self._denon.drain()
        elif self.dev and "RenderingControl" in self.dev["services"]:
            await self._soap("RenderingControl", "SetVolume", Channel="Master", DesiredVolume=step)
        else:
            raise ConnectionError("Lautsprecher nicht erreichbar")
        self._want, self.step = (percent, step), step
        self._on_volume()

    # -------------------------------------------------------- Hilfen
    async def _forever(self, name: str, fn: Callable[[], Awaitable[None]]) -> None:
        while True:
            try:
                await fn()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                log.exception("Netzwerk-Lautsprecher: %s abgestuerzt, starte neu", name)
            await asyncio.sleep(2)

    def _set_error(self, text: str) -> None:
        if text != self.error:
            self.error = text
            if text:
                log.warning("Netzwerk-Lautsprecher: %s", text)
            self._on_change()

    async def _soap(self, service: str, action: str, **args: Any) -> Dict[str, str]:
        if not self.dev or service not in self.dev["services"]:
            raise ConnectionError("Lautsprecher nicht verbunden")
        svc = self.dev["services"][service]
        inner = "".join(f"<{k}>{html.escape(str(v))}</{k}>" for k, v in dict(InstanceID=0, **args).items())
        body = ('<?xml version="1.0" encoding="utf-8"?>'
                '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
                's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
                f'<u:{action} xmlns:u="{svc["type"]}">{inner}</u:{action}></s:Body></s:Envelope>')
        try:
            resp = await self.http.post(svc["control"], content=body.encode("utf-8"), headers={
                "Content-Type": 'text/xml; charset="utf-8"', "SOAPACTION": f'"{svc["type"]}#{action}"'})
        except httpx.HTTPError as exc:
            raise ConnectionError(f"{action}: {type(exc).__name__}")
        out: Dict[str, str] = {}
        try:
            for el in ET.fromstring(resp.content).iter():
                if len(el) == 0:
                    out[_local(el.tag)] = el.text or ""
        except ET.ParseError:
            pass
        if resp.status_code != 200:
            raise ValueError(f"{action}: HTTP {resp.status_code} {out.get('errorCode', '')}".strip())
        return out

    async def _locate(self) -> Dict[str, Any]:
        """Geraetebeschreibung holen; hat sich die Adresse geaendert, neu suchen."""
        assert self.conf
        dev = await describe(self.http, self.conf["location"])
        if not dev or dev["id"] != self.conf["id"]:
            dev = next((d for d in await discover(self.http) if d["id"] == self.conf["id"]), None)
            if not dev:
                raise ConnectionError(f"„{self.conf['name']}“ ist im Netzwerk nicht zu finden")
            log.info("Netzwerk-Lautsprecher unter neuer Adresse gefunden: %s", dev["location"])
            self.conf["location"] = dev["location"]
        dev["name"] = self.conf["name"]     # eigener Name aus den Optionen, sonst der des Geraets
        self.dev = dev
        return dev

    # -------------------------------------------------------- Ton: Schleife -> Warteschlange -> HTTP
    def _reset_stream(self) -> None:
        self._sent = 0                  # Bytes an den Lautsprecher in dieser Uebertragung
        self._playing = False
        self._rel = 0.0                 # zuletzt gemeldete Position (nur ganze Sekunden)
        self._offsets: Deque[float] = collections.deque(maxlen=20)

    def _position(self) -> float:
        if not self._playing or not self._offsets:
            return self._rel
        # Gemeldet werden nur volle Sekunden: der groesste Abstand zur Uhr trifft die Stelle am genauesten
        return max(self._rel, time.monotonic() + max(self._offsets))

    def _ahead(self) -> float:
        return self._sent / BPS + len(self._queue) * CHUNK / BPS - self._position()

    async def _capture(self) -> None:
        proc = await asyncio.create_subprocess_exec(
            "arecord", "-q", "-D", CAPTURE, "-t", "raw", "-f", "S16_LE", "-r", str(RATE), "-c", "2",
            "--buffer-time=200000", stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        assert proc.stdout and proc.stderr
        try:
            while True:
                try:
                    self._feed(await proc.stdout.readexactly(CHUNK))
                except asyncio.IncompleteReadError:
                    err = (await proc.stderr.read()).decode("utf-8", "replace").strip()
                    log.warning("Netzwerk-Lautsprecher: arecord beendet: %s", err[-200:])
                    return
        finally:
            if proc.returncode is None:
                proc.kill()
            await proc.wait()

    def _feed(self, data: bytes) -> None:
        self._ready.set()
        silent = data == SILENCE
        if not silent and not self._sound:
            self._sound = True
            self._wake.set()
        if self._hold or not (self._collect or self._sound):
            return
        if self._warmup:
            data, silent = SILENCE, True
        copies = 1
        if silent and self._playing and self._offsets:
            # Vorrat nur in Stille nachstellen, das hoert man nicht: zu viel (langsamer Start) = weglassen,
            # zu wenig (Uhren laufen leicht verschieden) = verdoppeln
            target, ahead = BASE_LATENCY + self.extra, self._ahead()
            copies = 0 if ahead > target + 0.4 else 2 if ahead < target - 0.3 else 1
        for _ in range(copies):
            self._queue.append(data)
        while len(self._queue) > MAX_QUEUE:
            self._queue.popleft()
        self._filled.set()

    async def _serve(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        peer = (writer.get_extra_info("peername") or ("?",))[0]
        try:
            head = await asyncio.wait_for(reader.readuntil(b"\r\n\r\n"), 5)
            method, path = head.split(b"\r\n", 1)[0].decode("latin-1").split(" ")[:2]
            if not self._token or path != f"/{self._token}.wav" or method not in ("GET", "HEAD"):
                writer.write(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                await writer.drain()
                return
            writer.write(("HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nCache-Control: no-store\r\n"
                          f"transferMode.dlna.org: Streaming\r\ncontentFeatures.dlna.org: {DLNA}\r\n"
                          "Connection: close\r\n\r\n").encode())
            if method == "GET":
                await self._stream(writer, peer)
            else:
                await writer.drain()
        except (asyncio.TimeoutError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, ValueError, OSError):
            pass
        finally:
            writer.close()

    async def _stream(self, writer: asyncio.StreamWriter, peer: str) -> None:
        self._gen += 1
        gen = self._gen     # eine neue Anfrage loest die alte ab
        self._reset_stream()
        # Kleine Puffer: was hier noch wartet, kaeme sonst zur Verzoegerung dazu
        sock = writer.get_extra_info("socket")
        if sock is not None:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 65536)
        writer.transport.set_write_buffer_limits(high=CHUNK * 2)
        # Laenge unbekannt: groesstmoeglicher Wert, der Lautsprecher spielt bis zum Ende der Verbindung
        writer.write(b"RIFF\xff\xff\xff\xffWAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 2, RATE, BPS, 4, 16)
                     + b"data\xff\xff\xff\xff")
        lead = bytes(int(self.extra * RATE) * 4)
        writer.write(lead)
        self._sent = len(lead)
        log.debug("Netzwerk-Lautsprecher: Stream an %s", peer)
        while gen == self._gen:
            if not self._queue:
                self._filled.clear()
                try:
                    await asyncio.wait_for(self._filled.wait(), 5)
                except asyncio.TimeoutError:
                    if writer.is_closing():
                        return
                continue
            data = self._queue.popleft()
            writer.write(data)
            await writer.drain()
            if gen == self._gen:
                self._sent += len(data)

    # -------------------------------------------------------- Steuerung
    async def _nap(self, seconds: float) -> None:
        try:
            await asyncio.wait_for(self._wake.wait(), seconds)
        except asyncio.TimeoutError:
            pass
        self._wake.clear()

    async def _control(self) -> None:
        """Wartet auf Wiedergabe und verbindet dann den Lautsprecher."""
        failures = 0
        kind, paused = "", None     # dort laeuft etwas anderes: Quelle dabei, Beginn ihrer Pause
        while True:
            view = await self._view()
            if self._taken:
                # Erst wieder verbinden, wenn die Wiedergabe neu startet. Spotify und AirPlay melden auch beim
                # Titelwechsel kurz Stopp oder Pause: das holt den Lautsprecher nicht zurueck.
                now = time.monotonic()
                if view.state != "play":
                    paused = paused or now
                if (paused and now - paused >= TAKEN_PAUSE) or view.key[0] not in (kind, ""):
                    self._taken, paused = False, None
                    self._sound = False
                    self._queue.clear()
                    self._on_change()
                else:
                    paused = paused if view.state != "play" else None
                    await self._nap(1 if paused else 5)
                    continue
            if view.state != "play":
                failures = 0
                self._sound = self._renewed = False
                self._queue.clear()
                await self._nap(5)
                continue
            self._collect = True
            try:
                self._taken = await self._session(view)     # wahr = nicht dazwischenfunken
                kind, paused, failures = (await self._view()).key[0], None, 0
                self._set_error("")
            except (ConnectionError, ValueError, OSError) as exc:
                failures += 1
                self._set_error(str(exc) if isinstance(exc, ConnectionError) else f"Lautsprecher lehnt ab ({exc})")
                await self._nap(min(30, 3 * failures))
            finally:
                self._collect = self._hold = self._playing = self._sound = self._warmup = False
                self._token = ""
                self._gen += 1
                self._filled.set()
                self._queue.clear()
                self._on_change()

    async def _play(self, timeout: float) -> None:
        """Play; waehrend das Geraet umschaltet, lehnt es mit 701 ab - bis es bereit ist oder von selbst spielt."""
        end = time.monotonic() + timeout
        while True:
            try:
                await self._soap("AVTransport", "Play", Speed=1)
                return
            except ValueError as exc:
                if "701" not in str(exc) or time.monotonic() > end:
                    raise
            if (await self._soap("AVTransport", "GetTransportInfo")).get("CurrentTransportState") == "PLAYING":
                return
            await asyncio.sleep(0.2)

    async def _session(self, view: View) -> bool:
        """Eine Verbindung vom ersten Ton bis zur Freigabe. True = eine andere App hat uebernommen."""
        asked = time.monotonic()
        dev = await self._locate()
        if self._power is False and self._eiscp:
            self._eiscp.write(eiscp_frame("PWR01"))
            log.info("Netzwerk-Lautsprecher: schalte „%s“ ein", dev["name"])
            await asyncio.sleep(3)
        elif self._power is False and self._denon:
            self._warmup = not self._renewed
            if self._warmup:
                self._queue.clear()
            self._denon.write(b"ZMON\r")
            log.info("Netzwerk-Lautsprecher: schalte „%s“ ein", dev["name"])
            for _ in range(20):
                await asyncio.sleep(0.5)
                if self._power:
                    break
            await asyncio.sleep(2)      # nimmt direkt nach dem Einschalten noch nichts an
        host = urlsplit(dev["location"])
        assert self._server and self.conf
        port = self._server.sockets[0].getsockname()[1]
        self._token = "ks-" + secrets.token_urlsafe(12)
        uri = f"http://{await self._own_address(host.hostname or '', host.port or 80)}:{port}/{self._token}.wav"
        meta = ('<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" '
                'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">'
                '<item id="1" parentID="0" restricted="1"><dc:title>Klangstation</dc:title>'
                '<upnp:class>object.item.audioItem.musicTrack</upnp:class>'
                f'<res protocolInfo="http-get:*:audio/wav:{DLNA}">{uri}</res></item></DIDL-Lite>')
        self._restart = False
        began = time.monotonic()
        await self._soap("AVTransport", "SetAVTransportURI", CurrentURI=uri, CurrentURIMetaData=meta)
        await self._play(15)
        log.info("Netzwerk-Lautsprecher: „%s“ verbunden nach %.1f s", dev["name"], time.monotonic() - began)
        alive = quiet = time.monotonic()
        poll_at, errors, unmute_at, state = 0.0, 0, None, ""
        settled = False     # Rueckstand nach dem Start geprueft
        net = False         # Denon stand in dieser Verbindung schon auf "Netzwerk"
        ours = False        # der Lautsprecher hat unsere Adresse schon gemeldet
        try:
            while True:
                now = time.monotonic()
                if self._restart:
                    return False
                new = await self._view()
                command = decide(view, new)
                if new.state == "pause" and view.state == "pause":
                    # Titel des Beginns der Pause merken: spielt danach ein anderer, gehoert der Rest verworfen
                    new = new._replace(key=view.key)
                view = new
                if command:
                    poll_at = 0
                    if command == "pause":
                        self._hold = True
                        await self._soap("AVTransport", "Pause")
                    else:
                        if command == "flush":
                            rest = max(0.0, min(15.0, self._ahead()))
                            if view.state == "play" and rest > BASE_LATENCY + self.extra + 3:
                                # Beim Aufwachen aus dem Standby hat sich viel angesammelt (Denon: 14 s). Neu verbinden
                                # dauert ein bis zwei Sekunden, den Rest stumm abzuwarten viel laenger
                                log.info("Netzwerk-Lautsprecher: %.0f s Rueckstand, verbinde neu", rest)
                                await self._soap("AVTransport", "Stop")
                                return False
                            self._queue.clear()
                            if not self.muted or unmute_at:
                                await self._mute(True)
                                unmute_at = now + rest
                        if self._hold:
                            self._offsets.clear()
                            self._hold = False
                            await self._play(5)
                if unmute_at and now >= unmute_at:
                    await self._mute(False)
                    unmute_at = None
                if view.state == "play":
                    quiet = now
                elif now - quiet > IDLE_RELEASE:
                    log.info("Netzwerk-Lautsprecher: laenger keine Wiedergabe, gebe „%s“ frei", dev["name"])
                    await self._soap("AVTransport", "Stop")
                    return False
                if now >= poll_at:
                    poll_at = now + 1
                    try:
                        info = await self._soap("AVTransport", "GetTransportInfo")
                        pos = await self._soap("AVTransport", "GetPositionInfo")
                        errors = 0
                    except (ConnectionError, ValueError):
                        errors += 1
                        if settled and self._power is False:
                            log.info("Netzwerk-Lautsprecher: „%s“ wurde ausgeschaltet", dev["name"])
                            return True
                        if errors > 5:
                            raise ConnectionError(f"„{dev['name']}“ antwortet nicht mehr")
                        continue
                    if self._token in pos.get("TrackURI", ""):
                        ours = True
                    elif pos.get("TrackURI") and not ours and now - began < 15:
                        continue    # der Denon nennt nach dem Verbinden noch kurz die vorige Adresse
                    elif pos.get("TrackURI"):
                        log.info("Netzwerk-Lautsprecher: „%s“ spielt jetzt etwas anderes", dev["name"])
                        return True
                    before, state = state, info.get("CurrentTransportState", "")
                    self._note_position(state, pos.get("RelTime", ""))
                    net = net or self._input == "NET"
                    if settled and state != "PLAYING" and (self._power is False or (net and self._input != "NET")):
                        # Am Geraet umgeschaltet: neu zu verbinden wuerde den Eingang wieder wegreissen
                        log.info("Netzwerk-Lautsprecher: „%s“ wurde %s", dev["name"],
                                 "ausgeschaltet" if self._power is False else f"auf {self._input} umgestellt")
                        return True
                    if state != before:
                        self._set_error("")
                        self._on_change()
                    if state == "PLAYING" and not self._hold and view.state == "play" and not settled:
                        settled = True
                        rest, warmup = self._ahead(), self._warmup
                        if not self._renewed and (warmup or rest > BASE_LATENCY + self.extra + 3):
                            # Beim Aufwachen sammelt der Denon 14 s an und behielte diesen Rueckstand. Jetzt ist er wach:
                            # neu verbinden. Bis hierher bekam er nur Stille, sonst waere der Anfang kurz zu hoeren.
                            self._renewed = True
                            log.info("Netzwerk-Lautsprecher: nach dem Start %.0f s Rueckstand, verbinde neu", rest)
                            await self._soap("AVTransport", "Stop")
                            if self._on_missed:
                                await self._on_missed(time.monotonic() - asked if warmup else max(0.0, rest))
                            return False
                    if state == "PLAYING" or self._hold:
                        alive = now
                    elif now - alive > 30:
                        raise ConnectionError(f"„{dev['name']}“ spielt den Stream nicht ab")
                await self._nap(max(0.02, min(1.0, (unmute_at - now) if unmute_at else 1.0)))
        finally:
            if unmute_at:
                try:
                    await self._mute(False)
                except (ConnectionError, ValueError):
                    pass

    def _note_position(self, state: str, rel: str) -> None:
        m = re.match(r"(\d+):(\d+):(\d+(?:\.\d+)?)", rel)
        playing = state == "PLAYING" and not self._hold
        if not playing:
            self._rel = self._position()
            self._offsets.clear()
        elif m:
            self._rel = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
            self._offsets.append(self._rel - time.monotonic())
        self._playing = playing

    async def _own_address(self, host: str, port: int) -> str:
        """Eigene Adresse aus Sicht des Lautsprechers."""
        _, writer = await asyncio.wait_for(asyncio.open_connection(host, port), 5)
        try:
            return writer.get_extra_info("sockname")[0]
        finally:
            writer.close()

    # -------------------------------------------------------- Lautstaerke
    async def _mute(self, on: bool) -> None:
        if self._eiscp and not self._eiscp.is_closing():
            # Nicht per UPnP: SetMute stellt den MRX-5 auf Lautstaerke 0 und danach auf einen alten, gemerkten Wert
            self._eiscp.write(eiscp_frame("AMT01" if on else "AMT00"))
            await self._eiscp.drain()
            if on or not self._upnp_muted:
                return
        elif self._denon and not self._denon.is_closing():
            self._denon.write(b"MUON\r" if on else b"MUOFF\r")
            await self._denon.drain()
            if on or not self._upnp_muted:
                return
        self._upnp_muted = on
        if self.dev and "RenderingControl" in self.dev["services"]:
            await self._soap("RenderingControl", "SetMute", Channel="Master", DesiredMute=int(on))

    def _heard(self, step: int) -> None:
        if step == self.step or self._upnp_muted:
            return   # stummgeschaltet melden manche Geraete Lautstaerke 0
        self.step = step
        self._on_volume()

    async def _volume_loop(self) -> None:
        try:
            dev = self.dev or await self._locate()
        except (ConnectionError, OSError) as exc:
            self._set_error(str(exc))
            await asyncio.sleep(15)
            return
        self._set_error("")
        if dev["eiscp"] and not self._no_eiscp:
            try:
                await self._eiscp_loop(urlsplit(dev["location"]).hostname or "", dev["eiscp"])
            except (OSError, asyncio.TimeoutError, asyncio.IncompleteReadError) as exc:
                log.info("Netzwerk-Lautsprecher: eISCP getrennt (%s)", type(exc).__name__)
                self.dev = None if not self._collect else self.dev   # Adresse kann sich geaendert haben
            # Der MRX-5 trennt eine Verbindung, wenn vom selben Rechner eine weitere kommt: gleich wieder da sein
            await asyncio.sleep(1 if isinstance(self.step, int) else 5)
        elif dev["denon"]:
            try:
                await self._denon_loop(urlsplit(dev["location"]).hostname or "", dev["denon"])
            except (OSError, asyncio.TimeoutError) as exc:
                log.info("Netzwerk-Lautsprecher: Telnet getrennt (%s)", type(exc).__name__)
                if self.step is None and "RenderingControl" in dev["services"]:
                    dev["denon"] = 0    # belegt oder abgeschaltet: Lautstaerke ueber UPnP
                    return
                self.dev = None if not self._collect else self.dev
            await asyncio.sleep(3)
        elif "RenderingControl" in dev["services"]:
            await self._upnp_volume(dev)
        else:
            await asyncio.sleep(3600)

    async def _upnp_volume(self, dev: Dict[str, Any]) -> None:
        try:
            scpd = await self.http.get(dev["services"]["RenderingControl"]["scpd"], timeout=4)
            m = re.search(r"<name>\s*Volume\s*</name>.*?<maximum>\s*(\d+)\s*</maximum>", scpd.text, re.S)
            if m and int(m.group(1)) > 0:
                self.vmax = int(m.group(1))
            else:
                raise ValueError("kein Bereich")
        except (httpx.HTTPError, ValueError) as exc:
            log.info("Netzwerk-Lautsprecher: Lautstaerke-Bereich unbekannt (%s), rechne mit 100", exc)
        errors = 0
        while errors < 5:
            try:
                value = (await self._soap("RenderingControl", "GetVolume", Channel="Master")).get("CurrentVolume", "")
                if value.isdigit():
                    self._heard(int(value))
                errors = 0
            except (ConnectionError, ValueError):
                errors += 1
            await asyncio.sleep(2 if self.streaming else 10)

    async def _denon_loop(self, host: str, port: int) -> None:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), 6)
        try:
            self.vmax = 100
            for q in ("ZM?", "MU?", "SI?", "MV?"):
                writer.write(q.encode() + b"\r")
                await writer.drain()
                await asyncio.sleep(0.1)
            buf, asked = b"", False
            while True:
                try:
                    data = await asyncio.wait_for(reader.read(1024), 60 if self._denon else 6)
                except asyncio.TimeoutError:
                    if asked or not self._denon:
                        raise
                    asked = True     # lange nichts gehoert: Lebenszeichen anfordern
                    writer.write(b"MV?\r")
                    continue
                if not data:
                    raise ConnectionError("getrennt")
                asked = False
                *lines, buf = (buf + data).split(b"\r")
                buf = buf[-200:]
                for line in lines:
                    self._denon_message(line.decode("ascii", "replace").strip())
                if self.step is not None:
                    self._denon = writer
        finally:
            self._denon = None
            writer.close()

    def _denon_message(self, msg: str) -> None:
        m = re.fullmatch(r"MV(MAX )?(\d\d)5?", msg)
        if m and m.group(1):
            self._denon_max = min(DENON_MAX, int(m.group(2)))
        elif m:
            self._heard(int(m.group(2)))     # dritte Stelle = halbe Stufe
        elif msg in ("MUON", "MUOFF"):
            self.muted = msg == "MUON"
        elif msg in ("ZMON", "ZMOFF"):
            self._power = msg == "ZMON"
        elif re.fullmatch(r"SI[A-Z0-9/. ]{2,20}", msg):
            self._input = msg[2:]

    async def _eiscp_loop(self, host: str, port: int) -> None:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), 6)
        try:
            # NRI zuerst: ohne die Zahl der Stufen laesst sich die Lautstaerke nicht umrechnen
            for q in ("NRIQSTN", "PWRQSTN", "AMTQSTN", "MVLQSTN"):
                writer.write(eiscp_frame(q))
                await writer.drain()
                await asyncio.sleep(0.2)
            asked = False
            deadline = time.monotonic() + 8
            while True:
                if self._scale:
                    self._eiscp = writer
                elif time.monotonic() > deadline:
                    # Ohne die Zahl der Stufen waere jede Umrechnung geraten und womoeglich viel zu laut
                    log.info("Netzwerk-Lautsprecher: eISCP nennt keine Lautstaerke-Stufen, nehme UPnP")
                    self._no_eiscp = True
                    return
                try:
                    head = await asyncio.wait_for(reader.readexactly(16), 60 if self._scale else 3)
                except asyncio.TimeoutError:
                    if not self._scale:
                        continue
                    if asked:
                        raise
                    asked = True     # lange nichts gehoert: Lebenszeichen anfordern
                    writer.write(eiscp_frame("MVLQSTN"))
                    continue
                asked = False
                size, length = struct.unpack(">II", head[4:12])
                if head[:4] != b"ISCP" or not 16 <= size <= 64 or length > 1_000_000:
                    raise OSError("kein eISCP")
                body = await reader.readexactly(size - 16 + length)
                self._eiscp_message(body[size - 16:].decode("utf-8", "replace").rstrip("\x1a\x19\r\n\x00")[2:])
        finally:
            self._eiscp = None
            writer.close()

    def _eiscp_message(self, msg: str) -> None:
        cmd, value = msg[:3], msg[3:]
        if cmd == "MVL" and re.fullmatch(r"[0-9A-F]{2}", value):
            if self._scale:
                self._heard(int(value, 16))
            else:
                self._early = int(value, 16)
        elif cmd == "AMT" and value in ("00", "01"):
            self.muted = value == "01"
        elif cmd == "PWR" and value in ("00", "01"):
            self._power = value == "01"
        elif cmd == "NRI":
            m = re.search(r'<zone id="1"[^>]*\bvolmax="(\d+)"', value)
            if m and int(m.group(1)) > 0:
                self.vmax, self._scale = int(m.group(1)), True
                if self._early is not None:
                    self._heard(self._early)
