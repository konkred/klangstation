# Klangstation

Headless-Musik-Streamer mit Weboberfläche für Raspberry Pi und Mini-PCs. Ein Gerät am Verstärker,
Aktivlautsprecher oder Fernseher, bedient über den Browser von Handy, Tablet oder PC. Oder ganz ohne Kabel als
**[Gateway für Netzwerk-Lautsprecher](#gateway-für-netzwerk-lautsprecher)**: Spotify Connect, AirPlay, Bluetooth, Webradio und die
eigene Musik auf Lautsprechern und Receivern, die das selbst nicht oder nur schlecht können.

<p align="center">
  <img src="docs/img/wiedergabe.jpg" alt="Oberfläche am PC: Spotify Connect spielt, daneben die Visualisierung" width="100%">
</p>
<p align="center">
  <img src="docs/img/handy-wiedergabe.jpg" alt="Wiedergabe am Handy" height="300">
  <img src="docs/img/handy-bibliothek.jpg" alt="Bibliothek am Handy" height="300">
  <img src="docs/img/bibliothek-aero.jpg" alt="Bibliothek im Erscheinungsbild Frutiger Aero" height="300">
</p>

**Inhalt:** [Funktionen](#funktionen) · [Gateway](#gateway-für-netzwerk-lautsprecher) · [Unterstützte Systeme](#unterstützte-systeme) ·
[Installation](#installation) · [Bedienung](#bedienung) · [Fehlersuche](#fehlersuche) ·
[Technik](#technik) · [API](#api-auszug)

## Funktionen

| Quelle / Funktion | Umsetzung |
|---|---|
| USB-Sticks, USB-Platten, SD-Karten | udev + `systemd-mount` hängen sie automatisch nur lesend ein, MPD liest sie ein |
| Netzwerkfreigaben | SMB/NFS (z. B. Synology, Windows-Freigabe), vom System nur lesend eingehängt, mit Fortschrittsbalken beim Einlesen; fällt der Server aus, hält die Wiedergabe an und geht danach an derselben Stelle weiter |
| Webradio | [Radio Browser API](https://api.radio-browser.info) (frei, ohne Key), Suche nach Land und Genre, Favoriten; verbindet nach Netzausfall von selbst neu; Senderlogo und „Davor lief“ auf „Läuft gerade“ |
| Radio aufnehmen | sofort oder nach Zeitplan (einmalig oder an Wochentagen), bis zu drei Sender gleichzeitig; speichert den Stream unverändert (MP3, AAC, Ogg) in die Bibliothek, unabhängig von der Wiedergabe |
| Apple AirPlay | `shairport-sync`, mit Titel, Interpret und Cover |
| Spotify Connect | `librespot` (Premium-Konto nötig, Anmeldung über die Spotify-App), auch [von unterwegs](#spotify-von-unterwegs) steuerbar |
| UPnP/DLNA | `gmediarender` als Renderer (z. B. BubbleUPnP, Hi-Fi Cast, Windows „Wiedergeben auf“) |
| Bluetooth | `bluez-alsa` (A2DP), Titeldaten und Fernsteuerung per AVRCP, Koppeln nur im 2-Minuten-Fenster |
| Audio-CD (USB-Laufwerk) | Erkennung per ioctl, Titelliste über MusicBrainz, Wiedergabe per MPD, optional Autoplay |
| CD rippen | `cdparanoia` (Fehlerkorrektur) + `flac`, mit Tags und Cover, in den internen Speicher oder auf USB |
| Metadaten & Cover | MusicBrainz + Cover Art Archive, gedrosselt und dauerhaft gecacht |
| Ausgabegerät | alle ALSA-Geräte (USB-DAC, I²S-HAT, Klinke, HDMI/DisplayPort, PC-Lautsprecher), automatische Wahl (wechselt beim An- und Abstecken), wahlweise bit-perfekt; 5.1/7.1-Karten: Stereo auf alle Lautsprecher verteilen |
| **Gateway für Netzwerk-Lautsprecher** | spielt alle Quellen auf Lautsprechern und Receivern mit UPnP/DLNA, Lautstärke mit dem Gerät abgeglichen (siehe [Gateway](#gateway-für-netzwerk-lautsprecher)) |
| Bibliothek | Alben, Interpreten, Genres, neu hinzugefügt, zuletzt gespielt, Ordner, Suche; Lieblingstitel per Stern |
| Wiedergabelisten | speichern, laden, ab Eintrag abspielen, umbenennen, Einträge entfernen; auch Radiosender |
| HDMI-CEC | TV beim Abspielen einschalten und Eingang wählen, TV-Fernbedienung, Pause bei TV aus, optional Standby; „Läuft gerade“ blendet die Lautstärke von AV-Receiver oder TV ein |
| „Läuft gerade“ | Vollbild unter `/tv` am HDMI-Ausgang oder in jedem Browser; ohne Wiedergabe Uhr, Wecker, Wetter ([Open-Meteo](https://open-meteo.com)) und zuletzt gehörte Cover; bei Bibliothek und CD der nächste Titel („Als Nächstes“); kurze Einblendung bei Lautstärke, Pause/Weiter und Titelsprung; oben rechts Verbindung (LAN oder WLAN mit Signalstärke), Datum und Uhrzeit, auf Laptops der Akkustand |
| Schlummer-Timer & Wecker | Timer mit Ausblenden; Wecker mit Radio, Wiedergabeliste oder Bibliothek, wird langsam lauter |
| Liedtexte | auf „Läuft gerade“ zeilengenau mitlaufend, aus einer `.lrc`-Datei neben dem Titel oder von [LRCLIB](https://lrclib.net) (frei, ohne Key); nicht bei Webradio |
| Lautstärke & Übergänge | Angleichen nach ReplayGain (Album/Titel automatisch) oder dynamisch, Überblenden 2–10 s; nicht bei bit-perfekt; Startlautstärke und Obergrenze |
| Equalizer | zehn Bänder mit Voreinstellungen für alle Quellen (`alsaequal`, nur Debian und Raspberry Pi OS); nicht bei bit-perfekt |
| Handy | als App auf den Homescreen legen; auf Wunsch Titel, Cover und Tasten im Sperrbildschirm (Bibliothek, Radio, CD) |
| Erscheinungsbild | acht zur Wahl, von Media Player der 2000er über Windows XP bis zum Navi-Bildschirm aus dem Auto (siehe [Erscheinungsbild](#erscheinungsbild)) |
| Netzwerk | Adapter anzeigen, DHCP oder feste Adresse (mit Rücknahme), WLAN auch per USB-Stick, SSH ein/aus, Port der Weboberfläche |
| Info | Board, Prozessor, Arbeitsspeicher (Typ, Takt, belegte Steckplätze), Laufwerk, Akku und Betriebssystem; Neustart und Herunterfahren |
| Zugangsschutz | optionales Passwort für die Optionen oder die ganze Oberfläche; API-Token für Home Assistant und Skripte |
| Musik hochladen | Dateien oder ganze Ordner per Browser in den internen Speicher kopieren (`Lokal/Hochgeladen`), auch vom Handy |
| Nachtmodus | Lautstärke im Zeitfenster oder rund um die Uhr begrenzen (nicht bei Spotify und AirPlay, der Wecker ist ausgenommen) |
| Sichern | Einstellungen, Favoriten, Wecker, Freigaben und Wiedergabelisten als Datei herunterladen und wieder einspielen, ohne Passwörter |
| Update | einmal am Tag Abfrage bei GitHub, ob es eine neue Version gibt (abschaltbar); installieren per Knopf in der Oberfläche, nie von selbst |

## Gateway für Netzwerk-Lautsprecher

Viele Netzwerk-Lautsprecher und Receiver klingen gut, aber ihre Streaming-Software ist veraltet, hakt oder bekommt keine
Updates mehr. Klangstation übernimmt dann das Streaming, und das Gerät ist nur noch Lautsprecher:

```
Spotify Connect ─┐
AirPlay ─────────┤
Bluetooth ───────┤                      Heimnetz
UPnP/DLNA ───────┼─►  Klangstation  ───────────────►  Netzwerk-Lautsprecher
Webradio ────────┤    (Pi oder PC)     UPnP/DLNA      oder AV-Receiver
Bibliothek, CD ──┘
```

* **Kein Audiokabel nötig:** Klangstation kann irgendwo im Heimnetz stehen, der Pi braucht weder DAC noch Verstärker.
* **Eine Lautstärke:** Der Regler im Handy und im Player stellt direkt den Lautsprecher. Dreht jemand am Gerät, zieht der Player nach.
* **Schnelle Bedienung:** Pause und Titelsprung gehen direkt an den Lautsprecher. Der Ton selbst kommt etwa ein bis zwei
  Sekunden verzögert, für Filmton taugt das nicht.
* **Eine Ausgabe zur Zeit:** Klangstation bespielt den gewählten Lautsprecher, nicht mehrere Räume gleichzeitig.

| Getestet mit | Lautstärke über | Hinweis |
|---|---|---|
| Pioneer MRX-5 | eISCP (Onkyo/Pioneer) | wird von der Suche gefunden |
| Denon AVR-X1800H (HEOS) | Telnet (Denon/Marantz) | per IP-Adresse hinzufügen; schaltet sich beim Abspielen ein, dann etwa 20 Sekunden bis zum Ton |

Andere Geräte sollten gehen, wenn sie WAV über UPnP/DLNA abspielen; die Lautstärke läuft dann über UPnP. Einrichten unter
*Optionen › Ausgabe*, Einzelheiten unter [Ausgabe](#ausgabe). In Spotify und AirPlay danach immer die Klangstation wählen,
nicht den Lautsprecher selbst.

## Unterstützte Systeme

**Nur Systeme ohne Desktop:** Dann greift nichts anderes auf den Tonausgang zu, und `--tv-headless` zeigt den
„Läuft gerade“-Bildschirm trotzdem am Fernseher.

| Hardware | Betriebssystem | Stand |
|---|---|---|
| **PC (x86-64)** (empfohlen) | Debian 13 | getestet |
| **Raspberry Pi 4 (4 GB)** (empfohlen) | Raspberry Pi OS Lite | getestet |

Unter Debian und Raspberry Pi OS kommen alle Programme fertig aus den Paketquellen. Mit Desktop würden PipeWire und die
Sitzung in Regler, Anschlüsse und Bluetooth eingreifen, der Rechner schliefe ein oder sperrte sich.

* **Laptop:** geht auch ohne Desktop (Debian 13: Deckel zuklappen, Display und Fernseher, eingebautes WLAN und Bluetooth).
* **Sollte laufen, nicht getestet:** Raspberry Pi 5, andere 64-Bit-ARM-Rechner mit Debian, Raspberry Pi 2/3 mit 32-Bit-System,
  ältere PCs mit Debian 13.
* **Nicht unterstützt:** Systeme mit Desktop (Raspberry Pi OS mit Desktop, Debian mit GNOME, KDE usw., bis 0.2.17
  unterstützt), AlmaLinux, RHEL, Rocky Linux, Fedora (bis 0.2.13 unterstützt, der Installer lehnt sie jetzt ab),
  Ubuntu und Ableger wie Linux Mint (Browser nur als Snap), andere Systeme wie Arch, openSUSE, Alpine. Bestehende
  Installationen mit Desktop oder unter AlmaLinux laufen weiter, `install.sh` aktualisiert sie aber nicht mehr.

<details>
<summary>Getestetes Zubehör</summary>

| Zubehör | Getestet mit | Hinweis |
|---|---|---|
| Tonausgang | Klinke (Pi), HDMI, DisplayPort, PC-Lautsprecher, Laptop-Lautsprecher; 5.1/7.1 nur ohne echte Karte geprüft | USB-DACs und I²S-HATs werden erkannt, sind aber nicht getestet |
| Fernseher | Fernseher an HDMI (Pi, Laptop), DP-Monitor | CEC am Pi mit LG und Denon geprüft; am PC braucht CEC einen USB-Adapter |
| CD-Laufwerk | USB-Laufwerk Samsung SE-218GN | USB-Laufwerk am Pi nur mit Y-Kabel oder aktivem Hub |
| Bluetooth | eingebaut am Laptop und am Pi 4 | |
| Netzwerk-Lautsprecher | Pioneer MRX-5, Denon AVR-X1800H | am Pi 4 im WLAN |
| WLAN-Stick | Edimax N150 | |
| USB-Speicher | Sticks mit FAT32, NTFS und exFAT | |

</details>

<details>
<summary>Was womit getestet ist</summary>

| | Raspberry Pi OS Lite | Debian 13, PC | Debian 13, Laptop |
|---|---|---|---|
| **Rechner** | Pi 4 | Thin Client, Celeron J4125 | Dell Latitude, i5 |
| Installation von null | ✓ | ✓ | ✓ |
| Update | ✓ | ✓ | |
| Update aus der Oberfläche | ✓ | ✓ | |
| Sichern und Einspielen | ✓ | ✓ | |
| Neustart | ✓ | ✓ | ✓ |
| Herunterfahren aus der Oberfläche | | ✓ | |
| „Läuft gerade“ | ✓ | ✓ | ✓ |
| Spotify, AirPlay | ✓ | ✓ | ✓ |
| Bluetooth mit iPhone | ✓ | (kein Adapter) | ✓ |
| UPnP | ✓ | ✓ | |
| Gateway für Netzwerk-Lautsprecher | ✓ | | |
| Radio, auch bei Netzausfall | | ✓ | ✓ |
| Radio aufnehmen, auch bei Netzausfall | | ✓ | |
| CD abspielen und rippen, auch auf USB | | ✓ | |
| Freigabe, auch bei Serverausfall | NFS | | |
| USB-Sticks, auch Abziehen im Betrieb | | ✓ | |
| CEC | ✓ | | |
| Schlummer-Timer, Wecker | ✓ (Wecker) | ✓ | ✓ |
| Musik hochladen | | ✓ | |
| Equalizer (auch 7.1 an USB-Karte), Lautstärke angleichen, Überblenden | ✓ (Equalizer) | ✓ | ✓ (ohne Equalizer) |
| Sperrbildschirm, Home-Bildschirm-App (iPhone) | | ✓ | |
| Erscheinungsbilder | | ✓ | |
| Laptop: Deckel, Bildschirm am Fernseher | | | ✓ |

Leere Felder sind dort noch nicht geprüft. Am Pi folgen noch
Freigabe über SMB und die übrigen Punkte.

</details>

## Installation

### Voraussetzungen

* ein unterstütztes System (siehe oben) mit Internetzugang und root- bzw. sudo-Rechten
* ein Audioausgang: Klinke, HDMI/DisplayPort, USB-DAC oder I²S-HAT; alternativ ein Netzwerk-Lautsprecher mit UPnP/DLNA
* optional: USB-CD-Laufwerk, Bluetooth-Adapter, Fernseher mit CEC

### Schnellstart

```bash
git clone https://github.com/konkred/klangstation.git && cd klangstation
sudo ./install.sh
```

Fehlt `git`: vorher `sudo apt install git`.

Danach im Browser `http://<hostname>.local:8080` öffnen (z. B. `http://raspberrypi.local:8080`).
Klappt der `.local`-Name nicht, geht auch die IP-Adresse: `http://192.168.x.y:8080`.

Ohne Optionen wird alles installiert: lokale Medien, Freigaben, Radio, CD, AirPlay, Spotify, UPnP und
Bluetooth. Fast alles kommt als Paket, die Installation dauert meist nur wenige Minuten.

### Optionen

Die Optionen lassen sich beliebig kombinieren. `sudo ./install.sh --help` zeigt sie auch im Terminal an.

| Option | Was sie tut | Wann verwenden |
|---|---|---|
| `--port <n>` | Die Weboberfläche lauscht auf Port `<n>` statt 8080. Firewall, Kiosk-Bildschirm und Dienst werden passend eingerichtet. | Wenn 8080 schon belegt ist oder die Adresse ohne Port gehen soll (`--port 80` → `http://<hostname>.local`). |
| `--no-airplay` | `shairport-sync` wird nicht installiert, das Gerät erscheint nicht als AirPlay-Lautsprecher. | Wenn niemand Apple-Geräte nutzt. |
| `--no-spotify` | `librespot` wird nicht installiert, kein Spotify Connect. | Ohne Spotify-Premium-Konto. Spart auf Systemen ohne passendes Paket den Rust-Build, der auf einem Raspberry Pi 20–60 Minuten dauert. |
| `--no-upnp` | `gmediarender` wird nicht installiert, das Gerät erscheint nicht als UPnP/DLNA-Renderer. | Wenn niemand von Android-Apps, Windows („Wiedergeben auf“) oder einem NAS aus abspielt. |
| `--no-wifi` | Keine WLAN-Unterstützung: NetworkManager-WLAN, `wpa_supplicant` und Firmware für USB-WLAN-Sticks werden nicht installiert. | Wenn das Gerät nur per Kabel im Netz hängt und kein WLAN vorgesehen ist. |
| `--no-bluetooth` | `bluez` und `bluez-alsa` werden nicht installiert, die Bluetooth-Konfiguration bleibt unverändert. | Ohne Bluetooth-Adapter, oder wenn Bluetooth am Gerät für etwas anderes gebraucht wird. |
| `--spotify-from-source` | `librespot` wird mit Cargo aus dem Quellcode gebaut statt aus dem Raspotify-Paketarchiv geholt. | Wenn kein fremdes Paketarchiv eingebunden werden soll oder das Raspotify-Paket Probleme macht. |
| `--tv-headless` | Installiert `cage` (minimaler Wayland-Kiosk) und `chromium` und richtet den Dienst `klangstation-tv` ein. Er zeigt den „Läuft gerade“-Bildschirm nach jedem Start im Vollbild auf dem ersten Bildschirm (tty1), ohne Anmeldung. | Wenn am HDMI-/DP-Ausgang ein Fernseher oder Monitor hängt. Ohne Bildschirm weglassen (spart Chromium). |
| `-h`, `--help` | Zeigt die Optionen an und beendet sich. | |

Hinweise:

* `--no-…` verhindert nur die Installation. Ist ein Programm schon vorhanden (aus einer früheren
  Installation oder von Hand installiert), nutzt Klangstation es trotzdem. Einzelne Quellen lassen sich
  außerdem jederzeit unter *Optionen › Dienste* abschalten, ohne neu zu installieren.
* Die Firewall-Ports werden immer für alle Dienste geöffnet, auch für abgewählte.
* `--tv-headless` belegt tty1: Dort erscheint kein Anmeldeprompt mehr. Anmelden geht weiter per SSH oder auf
  tty2 (Strg+Alt+F2).

### Beispiele

```bash
# Raspberry Pi OS Lite ohne Bildschirm, alles
sudo ./install.sh

# Raspberry Pi OS Lite am Fernseher, Oberfläche ohne Port
sudo ./install.sh --tv-headless --port 80

# Server ohne Bildschirm, nur Medien, Radio und AirPlay
sudo ./install.sh --no-spotify --no-upnp --no-bluetooth

# PC mit Debian ohne Desktop am Monitor, ohne Bluetooth-Adapter
sudo ./install.sh --tv-headless --no-bluetooth
```

### Sichern und Aktualisieren

Unter *Optionen › Info* lädst du eine Sicherung herunter und spielst sie wieder ein, etwa vor dem Neuaufsetzen. Passwörter,
Spotify-Anmeldung, gekoppelte Geräte und die Musik selbst stehen nicht darin.

Dort siehst du auch, ob es eine neue Version gibt. **„Jetzt aktualisieren“** lädt sie von GitHub und ruft den Installer mit
denselben Optionen wie beim letzten Mal auf (gemerkt in `/etc/klangstation/install-args`). Laufende Musik wird dabei
unterbrochen, die Oberfläche zeigt die Ausgabe des Installers und lädt sich danach neu. Das dauert meist ein bis drei Minuten.
Den Knopf gibt es ab 0.2.26; ältere Installationen einmal von Hand aktualisieren. Von Hand geht es weiterhin so:

```bash
git pull && sudo ./install.sh <dieselben Optionen wie beim ersten Mal>
```

Einstellungen, Favoriten, Wiedergabelisten, Freigaben und die Musikdatenbank in `/var/lib/klangstation`
sowie die Musik in `/media/klangstation/Lokal` bleiben erhalten.

### Verzeichnisse und Ports

| Pfad | Inhalt |
|---|---|
| `/opt/klangstation` | Anwendung, Python-venv, Hilfsskripte |
| `/var/lib/klangstation` | Einstellungen, Datenbank, Cover-Cache, Wiedergabelisten, Zwischenspeicher beim Rippen |
| `/media/klangstation/Lokal` | Musik auf dem Gerät selbst (hierhin kopieren oder rippen) |
| `/media/klangstation/<Name>` | eingesteckte USB-Medien, Netzwerkfreigaben als `Netz-<Name>` |

| Port | Dienst |
|---|---|
| 8080/tcp (bzw. `--port` oder *Optionen › Netzwerk*) | Weboberfläche |
| 5353/udp (mDNS) | `.local`-Namen, AirPlay- und Spotify-Erkennung |
| 5000/tcp, 6001–6011/udp | AirPlay |
| 4070/tcp | Spotify Connect |
| 8095/tcp | Ton für Netzwerk-Lautsprecher (nur, solange einer als Ausgabe gewählt ist) |
| 1900/udp, 49494–49504/tcp | UPnP/DLNA |

### Was der Installer macht

* Pakete aus den offiziellen Quellen von Debian bzw. Raspberry Pi OS: `mpd`, `shairport-sync`, `gmediarender`,
  `bluez-alsa-utils`, `avahi-daemon`, `cdparanoia`, `flac`, `cifs-utils`, `nfs-common`, `alsa-utils`,
  `ntfs-3g`, `dosfstools` und `exfatprogs` (Prüfen von FAT- und exFAT-Sticks beim Einstecken), `v4l-utils` (CEC), für WLAN `network-manager`, `wpasupplicant`, `iw` und Firmware für USB-Sticks
  (`firmware-realtek`, `-mediatek`, `-atheros`, `-iwlwifi`). `librespot` kommt aus dem Raspotify-Archiv (amd64/arm64/armhf), sonst per Cargo.
* Legt den Systembenutzer `klangstation` an (Gruppen `audio`, `cdrom`, `video`, `render`, `input`), installiert
  die Anwendung mit Python-venv nach `/opt/klangstation` und richtet den Dienst `klangstation` ein.
* Richtet die udev-Regel für USB/SD-Medien, die Hilfsdienste `ks-netmount` (Freigaben, Speichern gerippter CDs),
  `ks-netadmin` (Netzwerk) und `ks-update` (Update aus der Oberfläche) sowie die Firewall (firewalld bzw. ufw) ein.
* Schaltet die distributionseigenen Dienste `mpd`, `shairport-sync`, `raspotify`, `gmediarender` und
  `bluealsa-aplay` ab. Klangstation startet eigene Instanzen, damit es das Audiogerät zwischen den Quellen
  umschalten kann.
* Mit Bluetooth: `bluealsa` nur als Empfänger, Gerätetyp „Lautsprecher“ (auch auf PCs, deren Gehäusetyp BlueZ
  sonst „Desktop-Computer“ melden lässt).
* „Läuft gerade“ (`--tv-headless`): der Dienst `klangstation-tv`. Für dessen Sitzung werden PipeWire und WirePlumber
  gesperrt: Chromium würde sie sonst starten, und WirePlumber setzt die ALSA-Regler zurück (HDMI/DP nach dem Booten stumm).
* Bereitschaft und Ruhezustand: Die systemd-Ziele werden gesperrt, damit der Rechner nicht einschläft. Rückgängig: `systemctl unmask sleep.target suspend.target hibernate.target
  hybrid-sleep.target suspend-then-hibernate.target`.
* Laptop: Zuklappen des Deckels löst nichts aus (`/etc/systemd/logind.conf.d/90-klangstation.conf`, `HandleLidSwitch=ignore`).
  Rückgängig: Datei löschen und neu starten.
* Mit `dhcpcd` (Debian mit ifupdown): ein Hook (`/usr/lib/dhcpcd/dhcpcd-hooks/90-klangstation`) setzt die direkte
  IPv6-Route ins eigene Netz. Kündigt der Router sein Präfix zusätzlich als Route über sich selbst an (z. B. FRITZ!Box), legt
  dhcpcd nur diese an, und AirPlay vom iPhone bleibt stumm. Rückgängig: Datei löschen.
* Kabel und WLAN im selben Netz: Jede Schnittstelle beantwortet ARP nur noch für ihre eigene Adresse
  (`/etc/sysctl.d/90-klangstation.conf`, `arp_ignore=1`, `arp_announce=2`). Sonst „beansprucht“ der WLAN-Adapter die Adresse
  des Kabels, und das Gerät ist nach dem Verbinden mit dem WLAN unter seiner alten IP nicht mehr erreichbar. Rückgängig: Datei löschen.

* Netzwerk-Lautsprecher: lädt das Kernel-Modul `snd-aloop` als Karte `KSNet` (`/etc/modules-load.d/klangstation.conf`,
  `/etc/modprobe.d/klangstation.conf`). Rückgängig: beide Dateien löschen und neu starten.

## Bedienung

Eine Kurzanleitung zu allen Funktionen steht in der Oberfläche unter *Optionen › Hilfe*.

### Ausgabe

<p align="center">
  <img src="docs/img/optionen.jpg" alt="Optionen › Ausgabe mit der Liste der Tonausgänge" width="80%">
</p>

*Optionen › Ausgabe* listet alle Tonausgänge. Hinter HDMI-/DP-Ausgängen steht, ob ein Monitor oder Fernseher
angeschlossen ist. Solange dort nichts von Hand gewählt ist, nimmt Klangstation in dieser Reihenfolge:
USB-DAC oder I²S-HAT, dann HDMI/DP mit erkanntem Gerät, dann die Klinke. Ein HDMI-Ausgang ohne
angeschlossenes Gerät wird nie automatisch gewählt. Steckst du einen Fernseher, Monitor oder USB-DAC an oder
ab, wählt Klangstation nach etwa 6 Sekunden neu. Beim Wechsel spielt laufende Musik nach wenigen Sekunden
am neuen Ausgang weiter. Verbindungen über Spotify, AirPlay und Bluetooth brechen dabei ab, wie beim
Umschalten von Hand.

**Lautsprecher (5.1/7.1):** Hat das gewählte Gerät mindestens 6 Kanäle (getestet mit einer USB-Soundkarte
mit CM106), erscheint die Auswahl *Lautsprecher*. Bei 5.1 bzw. 7.1 spielen hintere und seitliche
Lautsprecher dasselbe wie vorne, Center und Subwoofer bekommen die Mitte aus links und rechts – kein echter
Raumklang, sondern Musik im ganzen Raum, für alle Quellen. Bei *Bit-perfekt* ist das aus.

**Lautstärke:** Die Regler der Soundkarte stehen immer auf 100 %, geregelt wird nur in den Quellen. Der Regler im Player
steht nach jedem Start von Klangstation auf 100 % (oder auf der *Startlautstärke*), Spotify beginnt mit 100 %, und AirPlay
bekommt 100 % als Vorschlag (das Handy kann seinen eigenen Wert mitbringen). Die Lautstärke des Raums bestimmt also der
Verstärker. Die *Obergrenze* gilt immer für Bibliothek, Radio, CD, UPnP und Bluetooth, auch für den Wecker; höher
lässt sich der Regler nicht stellen, und was ein Handy über UPnP oder Bluetooth lauter stellt, holt Klangstation nach
wenigen Sekunden zurück.

**Lautsprecher im Netzwerk (UPnP/DLNA):** *Lautsprecher im Netzwerk suchen* findet Lautsprecher und Receiver im Heimnetz, die
sich danach wie ein Tonausgang wählen lassen. Alle Quellen spielen dann dort, auch Spotify und AirPlay. Wozu das gut ist und
welche Geräte getestet sind, steht unter [Gateway für Netzwerk-Lautsprecher](#gateway-für-netzwerk-lautsprecher).

* **Hinzufügen per IP-Adresse:** Manche Geräte antworten nicht auf die Suche (z. B. Receiver von Denon). Dann ihre IP-Adresse eintragen
  und *Hinzufügen*; das Gerät bleibt gemerkt. Am besten im Router eine feste Adresse vergeben.
* **Eigener Name:** *Umbenennen* gilt nur in Klangstation, am Gerät und in anderen Apps bleibt der Name, wie er ist.
* **Verzögerung:** Der Ton kommt etwa ein bis zwei Sekunden später, Zeit und Liedtext sind entsprechend verschoben. Pause und
  Titelsprung gehen direkt an den Lautsprecher und wirken fast sofort. Stockt der Ton im WLAN, hilft *Zusätzlicher Vorrat*.
* **Lautstärke:** Es gilt die des Lautsprechers. Der Regler im Player und der im Handy (Spotify, AirPlay, Bluetooth, UPnP) stellt sie direkt, am Gerät
  Verstelltes erscheint im Player. Bei Geräten von Onkyo/Pioneer läuft das über eISCP, bei Receivern von Denon/Marantz über Telnet, sonst über UPnP. Ein Receiver aus dem Standby braucht
  etwa 20 Sekunden bis zum ersten Ton (bei Spotify, AirPlay, Bluetooth und Radio fehlt so lange der Anfang, eigene Musik und CDs beginnen von vorn); 100 % sind dort sehr laut, am besten eine *Obergrenze* setzen. Wählst du am Receiver (Denon/Marantz) einen anderen Eingang oder schaltest ihn aus, funkt Klangstation nicht dazwischen: Zurück holst du ihn mit mindestens acht Sekunden Pause und Weiter. Grenze:
  Dreht jemand am Gerät, zieht der Regler im Handy bei Bluetooth und UPnP mit (falls Handy bzw. App das können), bei
  AirPlay nicht und bei Spotify nur mit einem angepassten librespot (`tools/librespot/build.sh`). Beim Verbinden gilt die Lautstärke des Lautsprechers, eine *Startlautstärke* macht ihn höchstens leiser. Obergrenze und Nachtmodus gelten hier für alle Quellen.
* **Freigabe:** Nach fünf Minuten ohne Wiedergabe gibt Klangstation den Lautsprecher frei. Danach dauert der erste Ton einige
  Sekunden. Startet dort jemand etwas anderes, funkt Klangstation nicht dazwischen, bis du neu abspielst.
* *Bit-perfekt* und 5.1/7.1 gibt es hier nicht, der Ton geht mit 44,1 kHz und 16 Bit über das Netz.

**Equalizer:** Zehn Bänder von 31 Hz bis 16 kHz (±12 dB) mit Voreinstellungen wie *Mehr Bass* oder *Sprache*. Er gilt für
alle Quellen, auch AirPlay, Spotify und Bluetooth, und sitzt vor dem Hochmischen auf 5.1/7.1. Die Regler wirken sofort;
Ein- und Ausschalten startet die Wiedergabe kurz neu, wie ein Ausgabewechsel. Grundlage ist das ALSA-Plugin `alsaequal`
mit den Filtern aus `caps` (Pakete `libasound2-plugin-equal` und `caps`, bringt der Installer mit). Bei *Bit-perfekt* ist
er aus. Die Bänder überlappen sich: Ein einzelnes Band wirkt in seiner Mitte etwa halb so stark wie angezeigt
(+12 dB → etwa +7 dB, −12 dB → etwa −3,5 dB), mehrere Nachbarbänder zusammen etwa wie angezeigt. Anheben kann bei lauter
Musik verzerren, dann lieber die übrigen Bänder absenken.

**Nachtmodus:** Unter *Optionen › Ausgabe* lässt sich die Lautstärke für ein Zeitfenster begrenzen, gleiche Zeiten bei *Von* und
*Bis* begrenzen rund um die Uhr. Das gilt für Bibliothek, Radio, CD, UPnP und Bluetooth; Spotify und AirPlay regelst du am Handy.
Der Wecker ist ausgenommen und kann lauter werden. Nach dem Zeitfenster bleibt der Regler stehen, bis du ihn verschiebst.

**Lautstärke angleichen und Überblenden** (Bibliothek, Radio, CD): „Nach ReplayGain-Werten“ nutzt die Werte in den
Dateien (Album-Wert bei geordneter Wiedergabe, Titel-Wert bei Zufall), „Dynamisch“ regelt laufend nach und wirkt auch ohne
sie. Überblenden geht mit 2, 5 oder 10 Sekunden. Bei *Bit-perfekt* ist beides aus.

### Erscheinungsbild

**Klassisch** (Media Player der 2000er, oben), **Frutiger Aero** (Glas und Himmel, Bibliothek oben rechts), **Nacht**
(fast schwarz, für dunkle Räume), **Winamp Classic**, **Aqua** (Mac OS X um 2004, „Läuft gerade“ mit Cover Flow), **Hi-Fi-Anlage** (Holz und VU-Meter),
**Luna** (Windows XP) und **Bordsystem** (Navi-Bildschirm im Auto um 2010: goldene Menüleiste, gekippte CD-Hülle, rote Nadel;
muss Klangstation warten, füllt sich ein Kreis in Achteln).

Die **Oberfläche** stellt man unter *Optionen › Ausgabe › Auf diesem Gerät* ein. Die Wahl gilt nur für diesen
Browser, jedes Handy und jeder PC kann ein anderes Erscheinungsbild haben. „Automatisch“ nimmt Nacht, solange
das Handy oder der PC dunkel eingestellt ist, sonst Klassisch. **„Läuft gerade“** stellt *Optionen › Fernseher ›
Erscheinungsbild* für alle Bildschirme ein, die `/tv` zeigen; **Bordsystem** hat dort zusätzlich eine
Quellenleiste, eine Skala mit roter Nadel und im Ruhezustand eine Zeigeruhr. Auf alten Rechnern mit schwacher Grafik
bewegt sich „Läuft gerade“ von selbst sparsamer (etwa acht Bilder je Sekunde).

### Handy

* **Als App:** In Safari *Teilen › Zum Home-Bildschirm*, in Chrome *Zum Startbildschirm hinzufügen*. Klangstation
  öffnet sich dann ohne Browserleisten.
* **Sperrbildschirm:** *Optionen › Ausgabe › Auf diesem Gerät* zeigt Titel, Cover und Tasten im Sperrbildschirm und
  Kontrollzentrum. Handys tun das nur, solange die Seite selbst etwas abspielt – darum läuft eine stille
  Tonspur mit, solange Bibliothek, Radio oder CD spielen. Bei AirPlay und Bluetooth bleibt sie aus, damit sie die
  Wiedergabe des Handys nicht unterbricht. Die Einstellung gilt nur für diesen Browser.

### „Läuft gerade“-Bildschirm

<p align="center">
  <img src="docs/img/laeuft-gerade.jpg" alt="„Läuft gerade“ am Fernseher: Spotify Connect mit Cover, Titel und Fortschritt" width="100%">
</p>

* Mit `--tv-headless` installiert: Der Dienst `klangstation-tv` startet nach jedem Boot von selbst. Bei mehreren
  Bildschirmen nutzt er den zuletzt angeschlossenen: Am Laptop wechselt er beim Anstecken des Fernsehers ganz dorthin und
  beim Abziehen zurück aufs eingebaute Display.
* *Optionen › Fernseher* schaltet den Bildschirm ganz ab und wieder an.
* Jeder andere Browser (Tablet an der Wand, Fernseher-Browser): `http://<hostname>.local:8080/tv`.
* Ohne Wiedergabe zeigt er Uhr, Datum, den nächsten Wecker und ein durchlaufendes Band der zuletzt gehörten Alben und
  Sender. Für das Wetter trägt man unter *Optionen › Fernseher* einen Ort ein. Uhr und Band wandern, damit nichts einbrennt.
* Liedtexte laufen zeilengenau mit. Springt man bei Bluetooth am iPhone im Titel, laufen Zeit und Text von der alten
  Stelle weiter: Das iPhone meldet die neue Position nicht.
* Auf Laptops steht oben rechts der Akkustand, mit Blitz bei angestecktem Netzteil.
* Bei Webradio steht statt des Covers das Senderlogo (einmal geladen und auf dem Gerät gespeichert, ohne Logo die
  Anfangsbuchstaben), darunter „Davor lief“ mit dem vorigen Titel des Senders. Läuft eine Aufnahme, steht oben rechts REC.
* Nach einem Update lädt der Bildschirm die neue Oberfläche von selbst.

### Spotify von unterwegs

Wähle die Klangstation einmal im Heimnetz in der Spotify-App aus. Sie merkt sich die Anmeldung und steht danach auch in anderen
Netzen in der Geräteliste deines Kontos. Eine Portfreigabe oder ein VPN ist nicht nötig, die Steuerung läuft über Spotify.

* Es zählt das Konto, das das Gerät zuletzt ausgewählt hat. Nach einem Gast wählst du es im Heimnetz einfach wieder selbst aus.
* *Optionen › Dienste › Konto abmelden* löscht die Anmeldung. Läuft gerade Spotify, endet die Wiedergabe.
* Ohne den Haken *Spotify auch außerhalb des Heimnetzes erreichbar* wird keine Anmeldung gespeichert. Nach dem Trennen meldet sich
  die Klangstation dann nach etwa einer halben Minute vom Konto ab. Solange Spotify verbunden ist, bleibt sie von überall steuerbar.

AirPlay, Bluetooth, UPnP und die Weboberfläche gehen nur im Heimnetz. Für die Oberfläche von unterwegs eignet sich ein VPN zum Router.

### Radio aufnehmen

Der Knopf ● neben einem Sender (Beliebt, Genres, Suche) oder der Reiter *Radio › Aufnahmen* startet eine Aufnahme
sofort oder plant sie zu einer Uhrzeit, einmalig oder an Wochentagen, für 15 Minuten bis 6 Stunden.

* Klangstation speichert den Stream so, wie der Sender ihn schickt (meist MP3 oder AAC), über eine eigene
  Verbindung: Die Wiedergabe läuft ungestört weiter, auch ein anderer Sender oder Spotify. Bis zu drei Aufnahmen
  gleichzeitig.
* Die Dateien landen unter *Lokal › Radioaufnahmen › Sender* mit Datum und Uhrzeit im Namen und stehen danach in
  der Bibliothek (MP3 und AAC mit Titel, Interpret = Sender, Album „Radioaufnahmen“).
* Reißt die Verbindung ab, setzt die Aufnahme bis zum Ende der Zeit in derselben Datei wieder ein. Wird der Speicher
  knapp (unter 300 MB frei), endet sie.
* Sender, die als HLS senden (`.m3u8` mit Segmenten), lassen sich so nicht aufnehmen; die Oberfläche meldet das.

### Schlummer-Timer und Wecker

Das Mond-Symbol neben der Lautstärke öffnet beides.

* **Schlummer-Timer:** 15 bis 90 Minuten oder „Titelende“. In den letzten 30 Sekunden wird leiser geblendet (bei
  Bibliothek, Radio, CD, UPnP und Bluetooth), danach angehalten und die Lautstärke zurückgestellt. AirPlay- und
  Spotify-Sitzungen werden beendet. Die Restzeit steht unten rechts und oben auf dem Fernseher.
* **Wecker:** Uhrzeit, Wochentage (keiner = einmalig), was gespielt wird (Radio-Favorit, Wiedergabeliste oder die
  Bibliothek im Zufall), Ziellautstärke und ob er nach 15 Minuten bis 2 Stunden wieder ausschaltet. Er beginnt
  leise und wird über zwei Minuten lauter; wer die Lautstärke verstellt, übernimmt. Läuft zur Weckzeit schon
  Musik, bleibt sie ungestört. Spielt der Sender nach 20 Sekunden nicht, kommt Musik aus der Bibliothek. Ist
  HDMI-CEC an, schaltet sich der Fernseher mit ein.
* Wecker werden in den Einstellungen gespeichert und überstehen Neustarts; ein laufender Schlummer-Timer nicht.

### Netzwerkfreigaben

*Optionen › Freigaben*: Server, Freigabe und ggf. Zugangsdaten eintragen. Klangstation prüft zuerst, ob der
Server erreichbar ist, hängt die Freigabe nur lesend unter `/media/klangstation/Netz-<Name>` ein und liest
sie ein. Der Fortschritt steht als Balken in der Liste. Bis das Einlesen fertig ist, lassen sich Titel der
Freigabe nicht abspielen, damit das Einlesen schnell bleibt. Danach erscheint sie in der Bibliothek unter
„Ordner & Laufwerke“.

Zugangsdaten liegen in `/var/lib/klangstation/settings.json` (nur für den Dienstbenutzer lesbar) und werden nie
über die Oberfläche angezeigt.

### CD rippen

Im Bereich *CD* das Ziel wählen und „CD rippen“ drücken. Jeder Titel wird mit `cdparanoia` fehlerkorrigiert
gelesen und mit `flac` verlustfrei gespeichert, mit Titel, Interpret, Album, Jahr, MusicBrainz-IDs und Cover
(eingebettet und als `cover.jpg`). Ablage: `<Ziel>/<Interpret>/<Album> (<Jahr>)/NN Titel.flac`. Gibt es den
Ordner schon, wird „(2)“ angehängt. Unbekannte CDs landen unter `Unbekannter Interpret/Audio-CD <Disc-ID>`.

* **Interner Speicher:** `/media/klangstation/Lokal`.
* **USB-Stick/-Platte:** wird nur für das Kopieren beschreibbar gemacht und danach wieder lesend eingehängt
  (FAT, exFAT, ext2/3/4, NTFS, Btrfs, XFS, F2FS). Klappt das Speichern dort nicht (Stick voll, abgezogen),
  landet das Album im internen Speicher, und die Oberfläche sagt das.
* Fortschritt und Restzeit stehen im CD-Bereich. Auf Wunsch wirft Klangstation die CD am Ende aus.
* Während des Rippens lassen sich CD-Wiedergabe und Auswerfen nicht nutzen. „Abbrechen“ verwirft alle
  angefangenen Dateien. Zwischengespeichert wird in `/var/lib/klangstation/rip` (pro CD etwa 300–450 MB).

Private Kopien eigener CDs sind in Deutschland erlaubt, solange kein Kopierschutz umgangen wird.

### Netzwerk

*Optionen › Netzwerk* zeigt alle Netzwerkadapter mit Zustand, IPv4- und IPv6-Adressen, Gateway, DNS-Servern und
MAC-Adresse. Geändert wird über NetworkManager (Raspberry Pi OS nutzt ihn
ohnehin; unter Debian ohne NetworkManager installiert ihn der Installer für WLAN und lässt die
bestehende Kabelverbindung in Ruhe).

* **IP-Einstellungen:** pro LAN-/WLAN-Verbindung DHCP oder feste Adresse mit Präfix, Gateway und DNS. Danach
  erscheint oben ein Hinweis „Behalten?“. Wird die Änderung nicht innerhalb von 2 Minuten bestätigt – etwa weil
  die neue Adresse nicht erreichbar ist –, stellt das Gerät die alte Einstellung von selbst wieder her.
* **WLAN:** Netze suchen, mit Passwort verbinden (WPA2/WPA3-Personal oder offen, auch verborgene Netze),
  trennen, vergessen und WLAN ganz abschalten. Unternehmens-WLANs (802.1X) werden nicht unterstützt.
  Gespeicherte WLANs verbinden sich automatisch, sobald sie in Reichweite sind.
* **WLAN-Stick:** Hat das Gerät kein WLAN (viele PCs), genügt ein USB-WLAN-Stick. Er wird im laufenden Betrieb
  erkannt und erscheint nach wenigen Sekunden. Der Installer bringt Firmware für gängige Realtek-, MediaTek-
  und Atheros-Chips mit. Getestet sind Edimax N150 (RTL8188EU) und Netgear WNDA3100v3 (MT7632U).
* **SSH:** schaltet den SSH-Server ein oder aus (`ssh`). Laufende Sitzungen bleiben beim Ausschalten bestehen.
* **Ports:** Liste der offenen Ports mit Dienst und ob sie im Netzwerk oder nur am Gerät erreichbar sind. Den Port
  der Weboberfläche kann man ändern (80 oder 1024–65535); Dienst, Kiosk-Bildschirm und Firewall werden angepasst,
  die Seite wechselt danach von selbst zur neuen Adresse. Ein späteres Update behält den Port.

Die Änderungen nimmt der root-Hilfsdienst `ks-netadmin` vor (siehe Technik).

### Zugangsschutz

*Optionen › Zugang*: Passwort für „nur Optionen, Bluetooth-Kopplung und Freigaben“ oder „die gesamte Oberfläche“.
Passwörter werden mit PBKDF2 gespeichert, Sitzungen per signiertem Cookie (30 Tage). Nach mehreren Fehlversuchen
greift eine wachsende Sperre. Zugriffe vom Gerät selbst (Kiosk, interne Hooks) sind immer erlaubt.
Auch ohne Passwort nimmt Klangstation Befehle nur von der eigenen Oberfläche an: Eine andere Webseite, die im Heimnetz
im Browser offen ist, kann nichts verstellen und den Zustand nicht mitlesen.
Die Verbindung ist unverschlüsseltes HTTP, also nur für das Heimnetz gedacht. Passwort vergessen:

```bash
sudo /opt/klangstation/system/ks-reset-password
```

**API-Token:** Programme wie Home Assistant oder eigene Skripte können sich nicht per Passwort anmelden. Für sie erzeugst du
unter *Optionen › Zugang* ein Token. Es wird genau einmal angezeigt; gespeichert ist nur sein Hash. Das Programm schickt es bei
jeder Anfrage (auch beim WebSocket) mit und darf dann alles, was ein angemeldeter Browser darf. Ein neues Token ersetzt das alte.
Ohne Passwort braucht es kein Token.

```bash
curl -H "Authorization: Bearer ks_…" http://klangstation.local:8080/api/state
```

## Fehlersuche

```bash
journalctl -u klangstation -f       # Hauptdienst
journalctl -u klangstation-tv -b    # "Läuft gerade"
systemctl status ks-netmount.socket # Hilfsdienst für Freigaben
```

* **Nicht mehr erreichbar nach IP-Änderung:** 2 Minuten warten – dann gilt wieder die alte Einstellung.
  Danach unter `http://<hostname>.local:8080` (bzw. dem eigenen Port) neu laden.
* **WLAN-Stick erscheint nicht:** `ip link` zeigt, ob der Kernel ihn erkennt; `dmesg | tail` nennt fehlende
  Firmware. Meldet sich der Stick als CD-Laufwerk (Treiber-CD, z. B. AVM), schaltet ihn `eject /dev/sr<n>` in den
  WLAN-Modus.
* **Kein Ton:** Unter *Optionen › Ausgabe* den richtigen Ausgang wählen. Hinter HDMI-/DP-Ausgängen steht,
  ob ein Monitor angeschlossen ist. Ob ALSA selbst Ton ausgibt: `speaker-test -D plughw:CARD=<Karte>,DEV=<n> -c 2 -l 1`.
* **Netzwerk-Lautsprecher bleibt stumm oder stockt:** Den Grund nennt der Player. Hängt die Software des Lautsprechers, hilft es, ihn
  kurz vom Strom zu trennen. Ist eine Firewall aktiv, muss Port 8095/tcp offen sein (macht der Installer).
* **Kein Ton über HDMI am Pi:** Monitor muss beim Booten angeschlossen sein. Klangstation verwendet für `vc4hdmi`
  automatisch `default:CARD=…`.
* **Klinke am Pi fehlt:** In `/boot/firmware/config.txt` muss `dtparam=audio=on` stehen.
* **I²S-HAT (HiFiBerry & Co.):** Das passende `dtoverlay=` eintragen. Danach erscheint der HAT unter *Optionen › Ausgabe*.
* **Freigabe lässt sich nicht einhängen:** Die Meldung in *Optionen › Freigaben* nennt den Grund (Server nicht
  erreichbar, Zugangsdaten falsch, Freigabe unbekannt). Auf der Synology muss SMB2/3 aktiv sein.
* **Radio bricht ab oder Freigabe ist weg:** Klangstation verbindet von selbst neu bzw. spielt weiter, sobald der
  Server wieder da ist; bis dahin steht der Grund im Player.
* **NTFS-Stick erscheint nicht:** `ntfs-3g` muss installiert sein (macht der Installer).
* **CD wird nicht erkannt:** `ls -l /dev/sr0` zeigt, ob das Laufwerk da ist. Der Benutzer `klangstation` muss in der
  Gruppe `cdrom` sein.
* **CD lässt sich nicht auswerfen:** Hält ein anderes Programm das Laufwerk, meldet
  Klangstation das. Manche USB-Laufwerke brauchen einen eigenen Netzteil- bzw. Y-Kabel-Anschluss.
* **„Läuft gerade“ bleibt schwarz:** `journalctl -u klangstation-tv -b` prüfen; Monitor vor dem Start
  anschließen; unter *Optionen › Fernseher* muss der Bildschirm eingeschaltet sein.
* **AV-Receiver geht nicht mit an oder aus:** Am Receiver die HDMI-Steuerung (CEC) einschalten, ARC allein reicht nicht.
* **CEC reagiert nicht:** Am Fernseher die CEC-Funktion einschalten (Samsung „Anynet+“, LG „SimpLink“, Sony
  „Bravia Sync“, Philips „EasyLink“). PC-Monitore unterstützen CEC meist gar nicht.
  Test: `cec-ctl -d /dev/cec0 --to 0 --give-device-power-status`.
* **Radio-Suche schlägt fehl:** Die Radio-Browser-Server setzen zeitweise Verbindungen zurück; Klangstation versucht
  es automatisch mehrfach über alle Server. Ist der Dienst ganz ausgefallen (Meldung 503), hilft nur abwarten –
  gespeicherte Favoriten spielen weiter, weil sie die Adresse des Senders direkt kennen.
* **Spotify springt nach Sekunden zum nächsten Titel, AirPlay bleibt stumm:** Ein Programm außerhalb von Klangstation
  belegt den Ausgang (z. B. ein von Hand gestartetes `aplay`). Klangstations eigene Quellen geben ihn sich gegenseitig frei,
  fremde nicht. Wer ihn hält, zeigt `cat /proc/asound/card*/pcm*p/sub0/status` (`owner_pid`).
* **AirPlay ohne Cover vom iPhone:** shairport-sync liefert das Bild oft nur teilweise; Klangstation sucht das Cover dann
  bei MusicBrainz, das kann bei Drosselung eine Weile dauern.
* **AirPlay 2:** Installiert wird klassisches AirPlay (geht mit allen iPhones/Macs). Für AirPlay 2 (Multiroom in der
  Home-App) shairport-sync mit `--with-airplay-2` und `nqptp` bauen.

## Technik

```
Browser ──HTTP/WebSocket──► Klangstation (Python, Starlette, Benutzer "klangstation")
                              ├─ startet & überwacht ─► mpd             (Dateien, Freigaben, Radio, CD)
                              ├─ startet & überwacht ─► shairport-sync  (AirPlay)
                              ├─ startet & überwacht ─► librespot       (Spotify Connect)
                              ├─ startet & überwacht ─► gmediarender    (UPnP/DLNA, Abfrage per SOAP)
                              ├─ startet & überwacht ─► bluealsa-aplay  (Bluetooth; bluealsa läuft als Systemdienst)
                              ├─ startet bei Bedarf  ─► cdparanoia/flac (CD rippen)
                              ├─ HTTP, UPnP, eISCP   ─► Netzwerk-Lautsprecher (Ton aus der ALSA-Schleife KSNet per arecord)
                              ├─ Socket (root)       ─► ks-netmount     (Freigaben einhängen, auf USB speichern)
                              ├─ D-Bus: BlueZ + bluealsa (Kopplung, AVRCP, Zustand)
                              ├─ /dev/sr0 ioctl        (CD-Erkennung, Disc-ID, Auswerfen)
                              ├─ /proc/asound, amixer, DRM (Ausgabegeräte, HDMI-Erkennung, stumme Regler)
                              └─ MusicBrainz / Cover Art Archive / Radio Browser / LRCLIB / Open-Meteo
```

* ALSA-`hw`-Geräte sind exklusiv. Startet eine Quelle (z. B. AirPlay vom iPhone), gibt Klangstation das Gerät frei:
  MPD wird gestoppt bzw. die andere Sitzung beendet. AirPlay wartet über `wait_for_completion`, bis das erledigt ist,
  Spotify über das Ausgabeskript `ks-spotify-sink` (librespot selbst würde sich bei belegtem Gerät beenden).
* Beim Wechsel des Ausgabegeräts werden die Konfigurationen neu geschrieben und die Dienste neu gestartet. Lief
  gerade Musik, spielt sie danach weiter (ein Radiosender wird dafür neu verbunden).
* Zwei Wächter halten die Wiedergabe bei Netzproblemen am Laufen: Steht ein Radiosender 20 s still, verbindet
  Klangstation neu (bis zu 30 Minuten lang). Steht ein Titel von einer Netzwerkfreigabe 15 s still und antwortet
  der Server nicht, wird pausiert und nach seiner Rückkehr an derselben Stelle weitergespielt. Ohne das bliebe
  MPD stumm bzw. spränge nach einigen Minuten durch die ganze Warteschlange.
* Auf frisch installierten Systemen stehen ALSA-Regler oft stumm oder auf 0 %. Klangstation schaltet
  sie beim Wählen eines Ausgangs ein (auf 80 %); bewusst eingestellte Lautstärken bleiben unverändert.
* Ob an einem HDMI-/DP-Ausgang ein Monitor hängt, liest Klangstation bei PC-Grafik (Intel/AMD/NVIDIA) aus den
  ALSA-Jacks, am Raspberry Pi aus DRM (`/sys/class/drm`).
* Ohne „Bit-perfekt“ läuft alles über `plughw` (automatische Format- und Ratenwandlung, Software-Lautstärke).
  Mit „Bit-perfekt“ geht MPD direkt auf `hw`.
* Für 5.1/7.1 schreibt Klangstation ein ALSA-Gerät `ks_surround` (Typ `plug` mit Verteiltabelle `ttable`) in
  `/var/lib/klangstation/.asoundrc`; alle Dienste nutzen dann dieses statt `plughw`. MPD gibt dabei Stereo aus
  (`format "*:*:2"`). Die Kanalzahl des Geräts liest Klangstation mit `aplay --dump-hw-params`.
* Die MP3-Decoder `mpg123` und `mad` sind abgeschaltet: Sie lesen beim Einlesen jede MP3 ohne Xing-Header komplett,
  was über WLAN Stunden dauert. MP3 spielt `ffmpeg` ab.
* Python-Abhängigkeiten sind ausschließlich reine Python-Pakete. Auf ARM muss also nichts kompiliert werden.

### Netzwerkfreigaben und `ks-netmount`

MPDs eigener SMB-Zugriff (libsmbclient) ist nicht threadsicher und stürzt beim Einlesen ab. Darum hängt das
System die Freigaben ein (`mount.cifs`/`mount.nfs`). Der Dienstbenutzer darf das nicht selbst; das erledigt
der root-Hilfsdienst `ks-netmount` (`ks-netmount.socket`, erreichbar nur für die Gruppe `klangstation`). Er kann
ausschließlich SMB/NFS lesend unter `Netz-*` ein- und aushängen und gerippte CDs auf USB-Medien kopieren. Das
Passwort übergibt er per Datei an `mount.cifs`, die nur während des Einhängens in `/run/ks-netmount` (nur root) liegt.

### Netzwerk und `ks-netadmin`

Lesen geht ohne Rechte (`nmcli`, `ip`, `ss`, `systemctl`). Ändern darf nur der root-Hilfsdienst `ks-netadmin`
(`ks-netadmin.socket`, nur für die Gruppe `klangstation`). Er kann ausschließlich: WLAN verbinden, trennen und
vergessen, WLAN ein-/ausschalten, IPv4 einer LAN-/WLAN-Verbindung auf DHCP oder eine feste Adresse stellen,
den SSH-Server ein-/ausschalten, den Port der Weboberfläche ändern und das Gerät neu starten oder herunterfahren; lesend außerdem die Speichermodule (`dmidecode`, die DMI-Tabelle darf nur root lesen). WLAN-Passwörter schreibt er direkt in ein
NetworkManager-Profil (`/etc/NetworkManager/system-connections`, nur root), nie auf die Kommandozeile. Vor einer
IP-Änderung legt er einen Zeitgeber `ks-net-rollback.timer` an (2 Minuten), der die alte Einstellung
wiederherstellt, falls die Oberfläche die neue nicht bestätigt.

### Update und `ks-update`

Auch das Update aus der Oberfläche erledigt ein root-Hilfsdienst (`ks-update.socket`, nur für die Gruppe `klangstation`).
Er nimmt genau einen Auftrag an: den Stand des Zweigs `main` per HTTPS von GitHub laden und dessen `install.sh` mit den
gemerkten Optionen ausführen. Adresse und Optionen kann die Oberfläche nicht vorgeben. Das Update läuft als eigener
transienter Dienst `ks-update-run`, damit es den Neustart von Klangstation durch den Installer übersteht; Stand und Ausgabe
liegen in `/run/ks-update/`.

### Webradio: warum Radio Browser

* kostenlos, kein API-Key, keine Anmeldung, Open Data (Public Domain)
* etwa 50.000 Sender weltweit mit Land, Genre-Tags, Codec, Bitrate, Logo und geprüften Stream-URLs
* mehrere gespiegelte Server. Klangstation ermittelt sie wie empfohlen per DNS und weicht bei Ausfällen auf andere aus.
* Abrufe werden gemeldet (`/json/url/<uuid>`), damit die Beliebtheitslisten stimmen. Darum bittet das Projekt.

Alternativen wären TuneIn (inoffiziell, Nutzungsbedingungen problematisch), Shoutcast (Key nötig, nur
Shoutcast-Sender) oder laut.fm (nur eigene Sender).

### MusicBrainz: so wird eine Sperre vermieden

* höchstens eine Anfrage pro 1,1 s, global serialisiert
* User-Agent `Klangstation/<Version> ( <Kontakt> )`. Den Kontakt (E-Mail oder URL) unter *Optionen › CD & Metadaten* eintragen.
* HTTP 503/429: `Retry-After` wird beachtet, dann exponentielles Backoff. Nach vier Fehlschlägen werden fünf Minuten lang keine Anfragen gestellt.
* SQLite-Cache: Treffer 30 Tage, Fehlschläge 1 Tag, „kein Cover“ 7 Tage. Cover liegen als Datei auf dem Gerät.
* Gleichzeitige identische Anfragen werden gebündelt. Eingebettete Cover und `cover.jpg` im Ordner haben immer
  Vorrang, das Netz wird nur gefragt, wenn lokal nichts da ist.

### Google Cast

Ist **nicht** enthalten. Einen Cast-*Empfänger* gibt es für Linux nicht als freie Software: Google lässt
nur zertifizierte Geräte mit signierten Gerätezertifikaten zu. Als Ersatz bringt Klangstation einen
UPnP/DLNA-Renderer und einen Bluetooth-Empfänger mit, damit erreicht man praktisch jede App auf Android und Windows.

## API (Auszug)

| Methode | Pfad | Zweck |
|---|---|---|
| GET | `/api/state` | aktueller Zustand (auch per WebSocket `/ws`) |
| POST | `/api/player/{play,pause,toggle,stop,next,prev}` | Transport |
| POST | `/api/player/seek` `{position}` · `/api/player/volume` `{volume}` | Position, Lautstärke |
| GET/POST | `/api/queue` · `/api/queue/add` `{uris, mode}` · `/api/queue/play` `{id}` | Warteschlange |
| GET | `/api/playlists` | gespeicherte Wiedergabelisten |
| POST | `/api/library/upload?path=` (Datei als Rohdaten) · `/api/library/upload/done` | Musik hochladen, danach einlesen |
| GET/POST | `/api/backup` · `/api/backup/restore` | Sicherung herunterladen, einspielen |
| POST | `/api/update/check` | jetzt nach einer neuen Version suchen |
| POST/GET | `/api/update/start` · `/api/update/status` | Update installieren, Fortschritt |
| POST | `/api/auth/token` `{delete}` | API-Token erzeugen (Antwort enthält es einmalig) bzw. löschen |
| GET | `/api/library/albums` · `/api/library/browse?path=` · `/api/library/search?q=` | Bibliothek |
| GET | `/api/art?uri=` · `/api/art?album=&artist=` | Cover |
| GET | `/api/lyrics?artist=&title=&album=&duration=&uri=` | Liedtext (`synced` mit Zeitstempeln, `plain` oder `instrumental`), sonst 404 |
| GET | `/api/radio/search?q=&country=&tag=` · `/api/radio/tags` · `/api/radio/countries` | Radio |
| POST | `/api/radio/play` · `/api/radio/favorites` | Radio abspielen, Favoriten |
| GET | `/api/art/station?url=` | Senderlogo (auf dem Gerät zwischengespeichert) |
| GET | `/api/recordings` | Radio-Aufnahmen: laufende, geplante, fertige Dateien |
| POST | `/api/recordings/start` · `/stop` · `/save` · `/toggle` · `/delete` · `/delete-file` | Aufnahme starten/beenden, Zeitplan, Datei löschen |
| GET/POST | `/api/cd` · `/api/cd/play` `{track}` · `/api/cd/eject` | CD |
| GET/POST | `/api/cd/rip` `{target, eject}` · `/api/cd/rip/cancel` | CD rippen |
| GET/POST | `/api/shares` · `/api/shares/{action}` | Netzwerkfreigaben |
| GET/POST | `/api/tv` · `/api/tv/show` | „Läuft gerade“-Bildschirm |
| POST | `/api/sleep` `{minutes}` | Schlummer-Timer (`0` = aus, `"track"` = Titelende) |
| GET/POST | `/api/alarms` · `/api/alarms/{save,toggle,remove,test}` | Wecker |
| POST | `/api/spotify/logout` | gespeicherte Spotify-Anmeldung löschen |
| POST | `/api/speakers/search` | Lautsprecher im Netzwerk suchen (UPnP, eISCP) |
| POST | `/api/speakers/add` `{address}` · `/name` `{id, name}` · `/remove` `{id}` | Lautsprecher per IP-Adresse aufnehmen, umbenennen, entfernen |
| GET/POST | `/api/settings` | Einstellungen, Ausgabegeräte, Dienststatus |
| GET | `/api/silence.wav?s=` | stille Tonspur für den Sperrbildschirm (`s` Sekunden, mit Range) |
| GET/POST | `/api/bluetooth` · `/api/bluetooth/{pairing_on,pairing_off,disconnect,remove}` `{path}` | Bluetooth |
