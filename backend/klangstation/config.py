"""Pfade, Umgebungsvariablen und persistente Einstellungen."""
from __future__ import annotations

import hashlib
import json
import os
import re
import socket
import tempfile
from pathlib import Path
from typing import Any, Dict

VERSION = "0.2.38"

_ROOT = Path(__file__).resolve().parents[2]

DATA_DIR = Path(os.environ.get("KS_DATA_DIR", str(Path.home() / ".klangstation")))
RUN_DIR = DATA_DIR / "run"
COVER_DIR = DATA_DIR / "covers"
MEDIA_ROOT = Path(os.environ.get("KS_MEDIA_ROOT", "/media/klangstation"))
WEB_DIR = Path(os.environ.get("KS_WEB_DIR", str(_ROOT / "web")))
HOOK_PATH = Path(os.environ.get("KS_HOOK", str(_ROOT / "system" / "hooks" / "ks-hook")))
SPOTIFY_SINK = _ROOT / "system" / "ks-spotify-sink"


def _web_build() -> str:
    """Kennung der Oberflaechen-Dateien: aendert sich mit jedem Update, offene Bildschirme laden dann neu."""
    h = hashlib.sha1()
    for path in sorted(p for p in WEB_DIR.rglob("*") if p.is_file()):
        st = path.stat()
        h.update(f"{path.relative_to(WEB_DIR)}:{st.st_size}:{st.st_mtime_ns};".encode())
    return h.hexdigest()[:12]


WEB_BUILD = _web_build()

# Erscheinungsbilder von "Laeuft gerade" (je eine Datei web/css/tv-<name>.css, "classic" ist tv.css allein)
TV_THEMES = ("classic", "aero", "nacht", "winamp", "aqua", "hifi", "luna", "bord")

HOST = os.environ.get("KS_HOST", "0.0.0.0")
PORT = int(os.environ.get("KS_PORT", "8080"))
MPD_HOST = "127.0.0.1"
MPD_PORT = int(os.environ.get("KS_MPD_PORT", "6600"))
CD_DEVICE = os.environ.get("KS_CD_DEVICE", "/dev/sr0")
STREAM_PORT = int(os.environ.get("KS_STREAM_PORT", "8095"))  # Ton fuer Netzwerk-Lautsprecher
SPOTIFY_ZEROCONF_PORT = int(os.environ.get("KS_SPOTIFY_PORT", "4070"))

# Binaries koennen per Umgebung ueberschrieben werden (z. B. selbst gebautes librespot).
BIN_MPD = os.environ.get("KS_BIN_MPD", "mpd")
BIN_SHAIRPORT = os.environ.get("KS_BIN_SHAIRPORT", "shairport-sync")
BIN_LIBRESPOT = os.environ.get("KS_BIN_LIBRESPOT", "librespot")
BIN_GMEDIARENDER = os.environ.get("KS_BIN_GMEDIARENDER", "gmediarender")
BIN_BLUEALSA_APLAY = os.environ.get("KS_BIN_BLUEALSA_APLAY", "bluealsa-aplay")


def _default_name() -> str:
    host = socket.gethostname().split(".")[0] or "klangstation"
    return host[:1].upper() + host[1:]


DEFAULTS: Dict[str, Any] = {
    "device_name": _default_name(),
    "output": None,              # ALSA-Geraet, None = automatisch waehlen
    "net_known": [],             # per Adresse hinzugefuegte oder umbenannte Lautsprecher [{id, name, location, alias}]
    "net_speaker": None,         # gewaehlter Netzwerk-Lautsprecher {id, name, location}, gehoert zu output "upnp:..."
    "net_buffer": 0,             # zusaetzlicher Vorrat fuer Netzwerk-Lautsprecher in s (gegen Aussetzer im WLAN)
    "bitperfect": False,         # hw: statt plughw:, kein Software-Mixer in MPD
    "speakers": 2,               # 2 = Stereo, 6 = 5.1, 8 = 7.1 (Stereo auf alle Lautsprecher hochmischen)
    "loudness": "off",           # Lautstaerke angleichen: "off", "replaygain" (Tags) oder "dynamic" (MPD-Normalisierung)
    "crossfade": 0,              # Ueberblenden zwischen Titeln in Sekunden
    "night_enabled": False,      # Nachtmodus: Lautstaerke im Zeitfenster begrenzen
    "night_from": "22:00",
    "night_to": "07:00",         # gleiche Zeiten = immer begrenzen
    "night_limit": 40,           # hoechste Lautstaerke in %
    "volume_start": None,        # Lautstaerke von MPD nach dem Start in % (None = 100)
    "volume_max": 100,           # Obergrenze fuer alle regelbaren Quellen, auch fuer den Wecker
    "eq_enabled": False,         # Equalizer (alsaequal), nicht bei Bit-perfekt
    "eq_bands": [0] * 10,        # zehn Baender in dB, 31 Hz bis 16 kHz
    "update_check": True,        # einmal am Tag nachsehen, ob es eine neuere Version gibt
    "airplay_enabled": True,
    "spotify_enabled": True,
    "spotify_bitrate": 320,
    "spotify_remote": True,      # Anmeldung behalten: auch ausserhalb des Heimnetzes in Spotify auswaehlbar
    "upnp_enabled": True,
    "upnp_uuid": "",             # wird beim ersten Start erzeugt, damit Apps den Renderer wiedererkennen
    "bluetooth_enabled": True,
    "cd_autoplay": False,
    "metadata_online": True,
    "musicbrainz_contact": "",   # E-Mail oder URL fuer den User-Agent
    "radio_country": "DE",
    "radio_favorites": [],
    "track_favorites": [],       # Lieblingstitel der Bibliothek: {uri, name, artist, album, duration}
    "auth_hash": "",             # leer = kein Zugangsschutz
    "auth_scope": "settings",    # "all" oder "settings"
    "api_token_hash": "",        # SHA-256 des API-Tokens (Home Assistant, Skripte), leer = keins
    "api_token_hint": "",        # letzte Zeichen des Tokens zum Wiedererkennen
    "shares": [],                # Netzwerkfreigaben (SMB/NFS)
    "cec_enabled": True,
    "cec_tv_on": True,           # beim Abspielen Fernseher einschalten und Eingang waehlen
    "cec_standby_minutes": 0,    # Fernseher nach so vielen Minuten Stille ausschalten (0 = nie)
    "cec_pause_on_tv_off": True,
    "tv_enabled": True,          # "Laeuft gerade"-Bildschirm am HDMI-Ausgang
    "tv_lyrics": True,           # Liedtexte auf dem "Laeuft gerade"-Bildschirm
    "tv_theme": "classic",       # Erscheinungsbild des "Laeuft gerade"-Bildschirms (siehe TV_THEMES)
    "tv_history": True,          # Ruhebildschirm: zuletzt gehoerte Cover
    "weather_place": "",         # Ruhebildschirm: Wetter fuer diesen Ort (leer = aus)
    "alarms": [],                # Wecker (siehe timers.py)
    "recordings": [],            # geplante Radio-Aufnahmen (siehe recorder.py)
    "rip_target": "local",       # Ziel beim CD-Rippen: "local" oder Ordnername eines USB-Datentraegers
    "rip_eject": True,           # CD nach dem Rippen auswerfen
}

# Werden nie ueber die API herausgegeben
SECRET_KEYS = ("auth_hash", "api_token_hash")

_HHMM = re.compile(r"([01]\d|2[0-3]):[0-5]\d")


def _known_speaker(v: Any) -> bool:
    return (isinstance(v, dict) and set(v) == {"id", "name", "location", "alias"} and isinstance(v["alias"], str)
            and len(v["alias"]) <= 40 and all(isinstance(v[k], str) and 0 < len(v[k]) < 300 for k in ("id", "name", "location"))
            and v["id"].startswith("upnp:") and v["location"].startswith("http://"))


_VALIDATORS = {
    "net_known": lambda v: isinstance(v, list) and len(v) <= 30 and all(_known_speaker(x) for x in v),
    "device_name": lambda v: isinstance(v, str) and 0 < len(v.strip()) <= 40,
    "output": lambda v: v is None or (isinstance(v, str) and len(v) < 200),
    "net_speaker": lambda v: v is None or (isinstance(v, dict) and set(v) == {"id", "name", "location"}
                                           and all(isinstance(x, str) and 0 < len(x) < 300 for x in v.values())
                                           and v["id"].startswith("upnp:") and v["location"].startswith("http://")),
    "net_buffer": lambda v: v in (0, 1, 2, 4) and not isinstance(v, bool),
    "bitperfect": lambda v: isinstance(v, bool),
    "speakers": lambda v: v in (2, 6, 8),
    "loudness": lambda v: v in ("off", "replaygain", "dynamic"),
    "crossfade": lambda v: v in (0, 2, 5, 10),
    "night_enabled": lambda v: isinstance(v, bool),
    "night_from": lambda v: isinstance(v, str) and bool(_HHMM.fullmatch(v)),
    "night_to": lambda v: isinstance(v, str) and bool(_HHMM.fullmatch(v)),
    "night_limit": lambda v: v in range(10, 100, 10),
    "volume_start": lambda v: v is None or (isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= 100),
    "volume_max": lambda v: v in range(10, 101, 10),
    "eq_enabled": lambda v: isinstance(v, bool),
    "eq_bands": lambda v: (isinstance(v, list) and len(v) == 10
                           and all(isinstance(b, int) and not isinstance(b, bool) and -12 <= b <= 12 for b in v)),
    "update_check": lambda v: isinstance(v, bool),
    "airplay_enabled": lambda v: isinstance(v, bool),
    "spotify_enabled": lambda v: isinstance(v, bool),
    "spotify_bitrate": lambda v: v in (96, 160, 320),
    "spotify_remote": lambda v: isinstance(v, bool),
    "upnp_enabled": lambda v: isinstance(v, bool),
    "upnp_uuid": lambda v: isinstance(v, str) and len(v) <= 64,
    "bluetooth_enabled": lambda v: isinstance(v, bool),
    "cd_autoplay": lambda v: isinstance(v, bool),
    "metadata_online": lambda v: isinstance(v, bool),
    "musicbrainz_contact": lambda v: isinstance(v, str) and len(v) <= 200,
    "radio_country": lambda v: isinstance(v, str) and len(v) <= 2,
    "radio_favorites": lambda v: isinstance(v, list) and len(v) <= 500,
    "track_favorites": lambda v: (isinstance(v, list) and len(v) <= 500
                                  and all(isinstance(f, dict) and isinstance(f.get("uri"), str) for f in v)),
    "auth_hash": lambda v: isinstance(v, str) and len(v) <= 300,
    "auth_scope": lambda v: v in ("all", "settings"),
    "api_token_hash": lambda v: isinstance(v, str) and (v == "" or bool(re.fullmatch(r"[0-9a-f]{64}", v))),
    "api_token_hint": lambda v: isinstance(v, str) and len(v) <= 8,
    "shares": lambda v: isinstance(v, list) and len(v) <= 20 and all(isinstance(s, dict) for s in v),
    "cec_enabled": lambda v: isinstance(v, bool),
    "cec_tv_on": lambda v: isinstance(v, bool),
    "cec_standby_minutes": lambda v: v in (0, 5, 10, 30, 60),
    "cec_pause_on_tv_off": lambda v: isinstance(v, bool),
    "tv_enabled": lambda v: isinstance(v, bool),
    "tv_lyrics": lambda v: isinstance(v, bool),
    "tv_theme": lambda v: v in TV_THEMES,
    "tv_history": lambda v: isinstance(v, bool),
    "weather_place": lambda v: isinstance(v, str) and len(v) <= 80,
    "alarms": lambda v: isinstance(v, list) and len(v) <= 10 and all(isinstance(a, dict) for a in v),
    "recordings": lambda v: isinstance(v, list) and len(v) <= 20 and all(isinstance(r, dict) for r in v),
    "rip_target": lambda v: isinstance(v, str) and 0 < len(v) <= 64,
    "rip_eject": lambda v: isinstance(v, bool),
}


class Settings:
    def __init__(self, path: Path):
        self.path = path
        self._data: Dict[str, Any] = dict(DEFAULTS)
        if path.exists():
            try:
                stored = json.loads(path.read_text(encoding="utf-8"))
                for key, value in stored.items():
                    if key in _VALIDATORS and _VALIDATORS[key](value):
                        self._data[key] = value
            except (OSError, ValueError):
                pass

    def get(self, key: str) -> Any:
        return self._data[key]

    def all(self) -> Dict[str, Any]:
        return dict(self._data)

    def public(self) -> Dict[str, Any]:
        """Fuer die Oberflaeche: ohne Passwort-Hash und ohne Freigabe-Passwoerter."""
        out = {k: v for k, v in self._data.items() if k not in SECRET_KEYS}
        out["auth_enabled"] = bool(self._data.get("auth_hash"))
        out["api_token"] = bool(self._data.get("api_token_hash"))
        out["shares"] = [dict(s, password="", has_password=bool(s.get("password"))) for s in self._data["shares"]]
        return out

    @staticmethod
    def valid(key: str, value: Any) -> bool:
        return key in _VALIDATORS and _VALIDATORS[key](value)

    def update(self, changes: Dict[str, Any]) -> Dict[str, Any]:
        """Uebernimmt gueltige Werte und gibt die tatsaechlich geaenderten zurueck."""
        changed = {}
        for key, value in changes.items():
            if key not in _VALIDATORS:
                raise ValueError(f"Unbekannte Einstellung: {key}")
            if isinstance(value, str) and key != "output":
                value = value.strip()
            if not _VALIDATORS[key](value):
                raise ValueError(f"Ungueltiger Wert fuer {key}")
            if self._data.get(key) != value:
                self._data[key] = value
                changed[key] = value
        if changed:
            self.save()
        return changed

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), prefix=".settings")
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(self._data, fh, indent=2, ensure_ascii=False)
        os.replace(tmp, self.path)
