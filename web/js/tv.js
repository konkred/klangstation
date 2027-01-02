"use strict";
/* Klangstation – „Läuft gerade“-Bildschirm. Liest nur den Zustand über den WebSocket. */
const $ = (s) => document.querySelector(s);
const KIND = { file: "Bibliothek", radio: "Webradio", cd: "Audio-CD", spotify: "Spotify Connect", airplay: "AirPlay",
  upnp: "UPnP/DLNA", bluetooth: "Bluetooth" };

let S = null, receivedAt = 0, lastArt = null, webBuild = null;
// Lautstaerke-Anzeige: zuletzt gesehener Wert je Quelle, damit ein Quellenwechsel (z. B. MPD 60 -> Spotify 100) nicht aufblendet
let osdLast = null, osdTimer = null, cecLast = null;
// Pause/Weiter und Titelsprung: zuletzt gesehener Titel und Zustand (fuer die Einblendung)
let playLast = null;
// Liedtext zum aktuellen Titel: {key, data} - data null = (noch) keiner
let lyr = { key: null, data: null, line: -1 };

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
}

function audioFormat(n) {
  const parts = [];
  if (n.format) {
    const [rate, bits, ch] = n.format.split(":");
    if (rate && rate !== "*") parts.push((rate / 1000).toLocaleString("de-DE") + " kHz");
    if (bits && bits !== "*" && bits !== "f") parts.push(bits + " bit");
    if (ch) parts.push(ch === "2" ? "Stereo" : ch === "1" ? "Mono" : ch + " Kanäle");
  }
  if (n.bitrate && n.bitrate !== "0") parts.push(n.bitrate + " kbit/s");
  return parts.join(" · ");
}

/* Webradio: Senderlogo statt Cover - ganz sichtbar auf heller Flaeche, kleine Logos (Favicons) nicht hochgezogen,
   ohne Logo die Anfangsbuchstaben des Senders */
function initials(name) {
  const words = String(name || "").replace(/[^\p{L}\p{N} ]+/gu, " ").split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words.slice(0, 3).map((w) => w[0]).join("") : (words[0] || "").slice(0, 3)).toUpperCase();
}

function setArt(url, logo, name) {
  const fb = $("#art-fallback"), cover = $(".cover");
  cover.classList.toggle("logo", !!logo);
  const text = logo ? initials(name) || "♪" : "♪";
  if (fb.textContent !== text) { fb.textContent = text; fb.classList.toggle("initials", text !== "♪"); }
  if (url === lastArt) { mirrorArt(); return; }
  lastArt = url;
  const img = $("#art");
  // Bis das neue Bild da ist, Platzhalter zeigen, sonst bleibt das alte Cover stehen
  img.hidden = true; fb.hidden = false;
  mirrorArt();
  if (!url) return;
  img.onload = () => {
    if (lastArt !== url) return;
    cover.classList.toggle("small-logo", img.naturalWidth > 0 && img.naturalWidth < 128);
    img.hidden = false; fb.hidden = true;
    mirrorArt();
  };
  img.onerror = () => { if (lastArt === url) { img.hidden = true; fb.hidden = false; mirrorArt(); } };
  img.referrerPolicy = "no-referrer";
  img.src = url;
}

function elapsedNow() {
  const n = (S && S.now) || {};
  let e = n.elapsed || 0;
  if (n.state === "play") e += (performance.now() - receivedAt) / 1000;
  return n.duration ? Math.min(e, n.duration) : e;
}

// Beim naechsten Start gleich im richtigen Theme, nicht erst nach dem ersten Zustand
function rememberTheme(name) {
  try { if (localStorage.getItem("ks-tv-theme") !== name) localStorage.setItem("ks-tv-theme", name); } catch (e) { /* privat */ }
}
function render() {
  if (!S) return;
  const n = S.now || {};
  $("#device").textContent = S.device_name || "";
  document.documentElement.dataset.theme = S.tv_theme || "classic";
  rememberTheme(S.tv_theme || "classic");
  updateWait();
  // „Läuft gerade“ bei Wiedergabe und kurz pausiert; sonst Bildschirmschoner
  const active = n.kind && (n.state === "play" || n.state === "pause") && (n.title || n.artist);
  $("#playing").hidden = !active;
  $("#idle").hidden = !!active;
  renderSources(active ? n.kind : null);
  sleepTick();
  renderBattery();
  renderLink();
  renderRec();
  renderVolume();
  renderCecVolume();
  renderPlayback(n);
  if (!active) { drawDial(new Date()); renderIdle(); return; }
  $("#playing").classList.toggle("paused", n.state === "pause");
  $("#badge").textContent = (S.timers && S.timers.ringing ? "Wecker · " : "") + (KIND[n.kind] || "") + (n.extra ? " · " + n.extra : "") + (n.state === "pause" ? " · Pause" : "");
  scrollText($("#title"), n.title || "");
  scrollText($("#artist"), n.artist || "");
  scrollText($("#album"), n.album || "");
  $("#format").textContent = audioFormat(n);
  setArt(n.art || null, n.kind === "radio", (n.extra || "").split(" · ")[0]);
  renderFlow(n);
  const nx = n.next, before = n.kind === "radio" && n.recent && n.recent[0];
  $("#next-up").hidden = !(nx && nx.title) && !before;
  if (before) {
    // Webradio: was der Sender davor gemeldet hat
    const t = new Date(before.at * 1000);
    $("#next-label").textContent = "Davor lief";
    $("#next-title").textContent = before.text + " · " + t.getHours() + ":" + String(t.getMinutes()).padStart(2, "0");
  } else {
    $("#next-label").textContent = "Als Nächstes";
    $("#next-title").textContent = nx && nx.title ? nx.title + (nx.artist ? " – " + nx.artist : "") : "";
  }
  loadLyrics(n);
  tick();
}

function tick() {
  const n = (S && S.now) || {};
  const e = elapsedNow();
  $("#progress").hidden = !n.duration && n.kind !== "radio";
  $("#elapsed").textContent = fmt(e);
  $("#total").textContent = n.duration ? fmt(n.duration) : n.kind === "radio" ? "Live" : "";
  drawScale(n.duration ? Math.min(1, e / n.duration) : 0.5);
  $("#fill").style.width = n.duration ? Math.min(100, (e / n.duration) * 100) + "%" : n.kind === "radio" ? "100%" : "0";
}

/* Aqua: Cover Flow. Aktuelles Cover vorn in der Mitte, daneben schraeg gestellt die zuletzt gehoerten (S.history).
   Bewegt sich nur beim Wechsel, nicht dauernd; bei schwacher Grafik springt es (tv-aqua.css). */
const isAqua = () => document.documentElement.dataset.theme === "aqua";
const FLOW_SIDE = 5;    // sichtbare Cover je Seite
const FLOW_MS = 8000;   // Ruhebildschirm: so lange bleibt ein Cover vorn
let flowNow = null;     // {key, title} des Titels in der Mitte
const flowIdle = { items: [], pos: 0, dir: 1 };

function flowPose(d) {
  if (!d) return "translateX(0) perspective(300vh) rotateY(0deg) scale(1)";
  const side = Math.sign(d);
  return `translateX(${side * (46 + Math.abs(d) * 24)}%) perspective(110vh) rotateY(${-side * 62}deg) scale(.86)`;
}
function flowItems() {
  const seen = new Set();
  return ((S && S.history) || []).map((h) => ({ key: h.title + "|" + (h.sub || ""), art: h.art, title: h.title, sub: h.sub || "" }))
    .filter((h) => !seen.has(h.key) && !seen.has(h.title + h.art) && seen.add(h.key) && seen.add(h.title + h.art));
}
// items mit Platz d (0 = Mitte, negativ = links); start: Platz, an dem ein neues Cover beginnt
function placeFlow(box, items, start) {
  const old = new Map([...box.children].map((el) => [el.dataset.key, el]));
  for (const it of items) {
    if (Math.abs(it.d) > FLOW_SIDE + 1) continue;
    let el = old.get(it.key);
    old.delete(it.key);
    if (el && el.dataset.art !== it.art) { el.remove(); el = null; }
    if (!el) {
      el = document.createElement("div");
      el.className = "flow-item" + (it.sub === "Webradio" ? " station" : "");
      el.dataset.key = it.key;
      el.dataset.art = it.art;
      const img = new Image();
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      const mirror = Object.assign(document.createElement("div"), { className: "mirror" });
      img.onerror = () => {
        img.replaceWith(Object.assign(document.createElement("b"), { textContent: "♪" }));
        mirror.textContent = "";
        mirror.append(mirrorOf(el.firstChild));
      };
      img.src = it.art;
      mirror.append(mirrorOf(img));
      el.append(img, mirror);
      el.style.transform = flowPose(start && it.key in start ? start[it.key] : it.d);
      box.append(el);
      el.offsetWidth;  // Startplatz uebernehmen, sonst gleitet es nicht
    }
    el.style.transform = flowPose(it.d);
    el.style.zIndex = 20 - Math.abs(it.d);
    el.style.opacity = Math.abs(it.d) > FLOW_SIDE ? 0 : 1;
  }
  old.forEach((el) => el.remove());
}
// Spiegelung als zweites, gekipptes Bild: -webkit-box-reflect kostete am Pi 4 bei 4K drei Viertel der Bildrate
function mirrorOf(el) {
  const c = el.cloneNode(true);
  c.removeAttribute("id");
  return c;
}
function mirrorArt() {
  const box = $("#art-mirror"), src = $("#art").hidden ? $("#art-fallback") : $("#art");
  const key = isAqua() ? (src.src || src.textContent) + src.className : "";
  if (box.dataset.key === key) return;
  box.dataset.key = key;
  box.textContent = "";
  if (key) box.append(mirrorOf(src));
}
function renderFlow(n) {
  if (!isAqua()) { if (flowNow) { flowNow = null; $("#flow").textContent = ""; } return; }
  const radio = n.kind === "radio";
  // gleicher Schluessel wie im Verlauf (core._remember)
  const key = radio ? (n.extra || "").split(" · ")[0] + "|Webradio" : (n.album || n.title || "") + "|" + (n.artist || "");
  const last = flowNow;
  flowNow = { key, title: n.title };
  const rest = flowItems().filter((h) => h.key !== key && !(h.art === n.art && h.title === (n.album || n.title)));
  const left = Math.ceil(rest.length / 2);
  // links die neuesten, rechts die aeltesten: ein neues Album schiebt alles um einen Platz nach links
  rest.forEach((h, i) => { h.d = i < left ? -(i + 1) : rest.length - i; });
  const moved = last && last.key !== key && (last.title !== n.title || radio);
  placeFlow($("#flow"), rest, moved ? { [last.key]: 0 } : null);
  if (moved && !isWeak()) {
    for (const el of [$("#art"), $("#art-fallback"), $("#art-mirror")])
      el.animate([{ transform: flowPose(1) }, { transform: flowPose(0) }], { duration: 700, easing: "cubic-bezier(.25,.7,.3,1)" });
  }
}
function showIdleFlow() {
  const f = flowIdle, it = f.items[f.pos], box = $("#idle-flow-box");
  f.items.forEach((h, i) => { h.d = i - f.pos; });
  placeFlow(box, f.items);
  $("#flow-name").innerHTML = it ? `<b>${esc(it.title)}</b>${esc(it.sub)}` : "";
  // Zu wenige Cover zum Blaettern: seitlich versetzen, damit nichts einbrennt
  $("#idle-flow").style.transform = f.items.length < 3 ? `translateX(${Math.round(Math.random() * 30 - 15)}vw)` : "";
}
setInterval(() => {
  const f = flowIdle, n = f.items.length;
  if (!S || !isAqua() || $("#idle").hidden || !n) return;
  if (f.pos + f.dir < 0 || f.pos + f.dir >= n) f.dir = -f.dir;
  f.pos = Math.max(0, Math.min(n - 1, f.pos + f.dir));
  showIdleFlow();
}, FLOW_MS);

/* Bordsystem: Quellenleiste oben, Skala mit roter Nadel unter dem Fortschritt, Zeigeruhr im Ruhezustand */
const isBord = () => document.documentElement.dataset.theme === "bord";
const SOURCES = [["file", "Bibliothek"], ["radio", "Radio"], ["cd", "CD"], ["spotify", "Spotify"], ["airplay", "AirPlay"],
  ["bluetooth", "Bluetooth"], ["upnp", "UPnP"]];
function renderSources(kind) {
  const el = $("#sources");
  el.hidden = !kind || !isBord();
  if (el.hidden || el.dataset.kind === kind) return;
  el.dataset.kind = kind;
  el.innerHTML = SOURCES.map(([k, name]) => `<span${k === kind ? ' class="on"' : ""}>${name}</span>`).join("");
}

let scaleKey = null;
function drawScale(frac) {
  const c = $("#scale");
  if (!isBord() || !c.clientWidth) return;
  const w = c.clientWidth, h = c.clientHeight, nw = Math.max(6, h * 0.3);
  const x = Math.round(nw / 2 + frac * (w - nw));
  const key = w + "/" + h + "/" + x;
  if (key === scaleKey) return;  // nur zeichnen, wenn die Nadel weiterrueckt (schwache Rechner)
  scaleKey = key;
  c.width = w; c.height = h;
  const g = c.getContext("2d"), u = w / 130, lw = Math.max(1, w / 320);
  g.fillStyle = "#f3e9b4";
  // Striche: an der Nadel weit, zu den Raendern hin eng
  for (let dir = -1; dir <= 1; dir += 2) {
    for (let i = 1, p = x; ; i++) {
      p += dir * u * Math.max(1, 3.2 - i * 0.25);
      if (p < 0 || p > w) break;
      const t = i % 5 ? 0.24 : 0.12;
      g.fillRect(p - lw / 2, h * t, lw, h * (1 - 2 * t));
    }
  }
  g.fillStyle = "#d9431c"; g.fillRect(x - nw / 2, 0, nw, h);
  g.strokeStyle = "#f6a98f"; g.lineWidth = 1; g.strokeRect(x - nw / 2 + 0.5, 0.5, nw - 1, h - 1);
}

function drawDial(d) {
  const el = $("#idle-dial");
  if (!isBord() || $("#idle").hidden) return;
  if (!el.firstChild) {
    let marks = "";
    for (let i = 0; i < 60; i++) marks += i % 5 ? `<circle r="1.8" cy="-126" transform="rotate(${i * 6})"/>`
      : `<path d="M-5-108H5L3-94H-3z" transform="rotate(${i * 6})"/>`;
    for (const [n, x, y] of [[12, 0, -62], [3, 74, 12], [6, 0, 86], [9, -74, 12]]) marks += `<text x="${x}" y="${y}">${n}</text>`;
    const hand = (id, l, w) => `<path id="${id}" d="M${-w - 2} 16 ${-w} ${10 - l} 0 ${-l} ${w} ${10 - l} ${w + 2} 16z"/>`;
    el.innerHTML = `<defs><linearGradient id="dial-ring" x2="1" y2="1"><stop stop-color="#c4c1b2"/><stop offset=".5" stop-color="#7d7a6c"/><stop offset="1" stop-color="#b5b2a3"/></linearGradient>
      <linearGradient id="dial-face" x2="1" y2="1"><stop stop-color="#a19e92"/><stop offset=".48" stop-color="#bdbaae"/><stop offset=".52" stop-color="#949184"/><stop offset="1" stop-color="#aeab9e"/></linearGradient></defs>
      <circle r="156" fill="url(#dial-ring)"/><circle r="140" fill="#6d6a5e"/><circle r="138" fill="url(#dial-face)"/>
      <g fill="#16120a" font-size="32" text-anchor="middle">${marks}</g>
      <g fill="#c93c18" stroke="#e6e2d2" stroke-width="2.5">${hand("dial-h", 84, 5)}${hand("dial-m", 122, 4)}</g>
      <circle r="20" fill="url(#dial-ring)" stroke="#6d6a5e"/>`;
  }
  $("#dial-h").setAttribute("transform", `rotate(${d.getHours() * 30 + d.getMinutes() / 2})`);
  $("#dial-m").setAttribute("transform", `rotate(${d.getMinutes() * 6})`);
}

/* Winamp: zu lange Texte laufen wie im Original durch (Text *** Text ..., nahtlos). Nur neu aufbauen, wenn sich
   Text, Theme oder Breite aendern - sonst finge die Laufschrift bei jedem neuen Zustand von vorn an.
   Gleicher Code in app.js. */
const scrollEls = new Set();
function scrollText(el, text) {
  scrollEls.add(el);
  const run = document.documentElement.dataset.theme === "winamp";
  const key = text + "|" + run + "|" + el.clientWidth;
  if (el._scrollKey === key) return;
  el._scrollKey = key;
  el._scrollText = text;
  el.textContent = text;
  if (!run || el.scrollWidth <= el.clientWidth + 1) return;
  el.innerHTML = `<span class="marquee"><span>${esc(text)}</span><span aria-hidden="true">${esc(text)}</span></span>`;
  // etwa zwei Schriftgroessen pro Sekunde: auf Handy und Fernseher gleich gut lesbar
  const speed = parseFloat(getComputedStyle(el).fontSize) * 2;
  el.firstChild.style.animationDuration = Math.max(5, el.firstChild.offsetWidth / 2 / speed) + "s";
}
function rescroll() { for (const el of scrollEls) scrollText(el, el._scrollText); }
addEventListener("resize", rescroll);
// Cover-Band an die neue Fenstergroesse anpassen (der Kiosk startet mit 0 x 0 und bekommt seine Groesse erst danach)
addEventListener("resize", () => { if (S && !$("#idle").hidden) renderIdle(); });

/* ---------------------------------------------------------- Liedtexte */
function esc(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

// Instrumental-Pausen wie bei Spotify als Notenzeile: im Vorspiel, an leeren Zeilen und in langen Luecken
const NOTE_MIN = 5;  // kuerzere Pausen bleiben eine Leerzeile
function withBreaks(lines) {
  const out = [];
  if (lines.length && lines[0].t >= NOTE_MIN) out.push({ t: 0, end: lines[0].t, note: true });
  lines.forEach((l, i) => {
    const next = lines[i + 1];
    if (!l.text) {
      if (next && next.t - l.t >= NOTE_MIN) out.push({ t: l.t, end: next.t, note: true });
      else if (next) out.push({ t: l.t, text: "" });
      return;
    }
    out.push(l);
    // Ohne Leerzeile in der LRC: nach der (geschaetzten) Singdauer der Zeile Noten bis zur naechsten
    if (next && next.text) {
      const sung = Math.min(7, Math.max(3, l.text.length * 0.3));
      if (next.t - (l.t + sung) >= NOTE_MIN + 3) out.push({ t: l.t + sung, end: next.t, note: true });
    }
  });
  return out;
}

function showLyrics(data) {
  if (data && data.kind === "synced") data = Object.assign({}, data, { lines: withBreaks(data.lines) });
  lyr.data = data; lyr.line = -1;
  const box = $("#lyrics"), inner = $("#lyrics-inner");
  $("#playing").classList.toggle("with-lyrics", !!data);
  box.hidden = !data;
  inner.style.transform = "translateY(0)";
  rescroll();  // mit Liedtext ist der Titel kleiner
  inner.classList.toggle("plain-mode", !!data && data.kind !== "synced");
  if (!data) { inner.innerHTML = ""; return; }
  const src = data.source ? `<div class="source">Text: ${esc(data.source)}</div>` : "";
  inner.innerHTML = data.kind === "synced"
    ? data.lines.map((l, i) => l.note
        ? `<div class="line note" data-i="${i}"><span>♪</span><span>♪</span><span>♪</span></div>`
        : `<div class="line${l.text ? "" : " gap"}" data-i="${i}">${esc(l.text)}</div>`).join("") + src
    : `<div class="plain">${esc(data.text)}</div>` + src;
  lyricsTick();
}

function loadLyrics(n) {
  // Webradio: keine Laenge, Titel oft ungenau - der Text liefe nicht mit
  const want = S.tv_lyrics && n.kind !== "radio" && n.title && (n.artist || n.uri);
  // Laenge nur als "bekannt/unbekannt" im Schluessel: AirPlay meldet sie oft erst nach dem Titel
  const key = want ? [n.kind, n.uri || "", n.artist, n.title, n.album, n.duration > 0].join("|") : null;
  if (key === lyr.key) return;
  lyr.key = key;
  showLyrics(null);
  if (!key) return;
  const q = new URLSearchParams({ artist: n.artist || "", title: n.title, album: n.album || "",
    duration: String(Math.round(n.duration || 0)) });
  if (n.kind === "file" && n.uri) q.set("uri", n.uri);
  fetch("/api/lyrics?" + q).then((r) => (r.ok ? r.json() : null)).catch(() => null).then((data) => {
    if (lyr.key !== key) return;  // inzwischen anderer Titel
    if (data && data.kind === "instrumental") data = null;
    showLyrics(data);
  });
}

function lyricsTick() {
  const d = lyr.data;
  if (!d || $("#lyrics").hidden) return;
  const box = $("#lyrics"), inner = $("#lyrics-inner");
  const e = elapsedNow();
  if (d.kind === "synced") {
    // Zeile etwas frueher hervorheben, damit sie beim Singen schon steht
    let i = -1;
    for (let k = 0; k < d.lines.length && d.lines[k].t <= e + 0.3; k++) i = k;
    const cur = d.lines[i];
    if (cur && cur.note) {
      // Noten leuchten nacheinander auf, bis die naechste Zeile kommt
      const lit = Math.min(3, 1 + Math.floor(((e - cur.t) / Math.max(1, cur.end - cur.t)) * 3));
      inner.querySelectorAll(`[data-i="${i}"] span`).forEach((s, k) => s.classList.toggle("on", k < lit));
    }
    if (i === lyr.line) return;
    const old = inner.querySelector(".line.now");
    if (old) old.classList.remove("now");
    lyr.line = i;
    const el = i >= 0 ? inner.querySelector(`[data-i="${i}"]`) : null;
    if (el) el.classList.add("now");
    const y = el ? el.offsetTop - box.clientHeight * 0.35 : 0;
    inner.style.transform = `translateY(${-Math.round(y)}px)`;
  } else {
    const n = S.now || {};
    const frac = n.duration ? Math.min(1, e / n.duration) : 0;
    const max = Math.max(0, inner.scrollHeight - box.clientHeight * 0.7);
    inner.style.transform = `translateY(${-Math.round(max * frac)}px)`;
  }
}

/* ---------------------------------------------------------- Ruhezustand */
let recentKey = null;
function renderIdle() {
  const w = S.weather, we = $("#idle-weather");
  we.hidden = !w;
  if (w) we.innerHTML = w.error ? esc(w.error)
    : `<span class="sym">${esc(w.symbol)}</span>${w.temp}° ${esc(w.text)}<small>↑ ${w.max}° ↓ ${w.min}° · ${esc(w.place)}</small>`;
  const na = S.timers && S.timers.next_alarm, al = $("#idle-alarm");
  al.hidden = !na;
  if (na) al.textContent = `Wecker ${alarmDay(na)} ${na.time} · ${na.label}`;
  const hist = S.history || [];
  // Fenstergroesse gehoert zum Schluessel: beim Start des Kiosk-Browsers ist das Fenster kurz 0 x 0 gross
  const key = hist.map((h) => h.art + h.title).join("|") + "@" + window.innerWidth + "x" + window.innerHeight + isAqua();
  if (key === recentKey) return;
  $("#recent").hidden = !hist.length;
  if (!hist.length) { recentKey = key; return; }
  if (isAqua()) {
    Object.assign(flowIdle, { items: flowItems(), pos: 0, dir: 1 });
    showIdleFlow();
    recentKey = key;
    return;
  }
  // Genug Kopien, dass eine Haelfte breiter ist als der Bildschirm: dann laeuft das Band nahtlos durch.
  // Bei Hoehe 0 waere das unendlich (repeat wirft) - dann eine Kopie und beim naechsten Zustand neu bauen
  const itemPx = window.innerHeight * 0.20;
  const reps = itemPx > 0 ? Math.min(50, Math.max(1, Math.ceil(window.innerWidth / (hist.length * itemPx)))) : 1;
  // Ohne Cover (Datei ohne Bild) das Notensymbol wie auf dem Wiedergabe-Bildschirm
  const one = hist.map((h) => `<div class="recent-item"><img src="${esc(h.art)}" alt="" referrerpolicy="no-referrer"
    onerror="this.replaceWith(Object.assign(document.createElement('b'), {className: 'recent-fb', textContent: '♪'}))">
    <div>${esc(h.title)}</div></div>`).join("");
  const track = $("#recent-track");
  track.innerHTML = one.repeat(reps * 2);
  track.style.setProperty("--dur", hist.length * reps * 10 + "s");
  track.style.setProperty("--steps", hist.length * reps);
  // erst merken, wenn das Band steht - sonst bliebe es nach einem Fehler fuer immer leer
  recentKey = itemPx > 0 ? key : null;
}

function alarmDay(na) {
  const d = new Date(na.at * 1000), today = new Date();
  const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  if (d.toDateString() === today.toDateString()) return "heute";
  if (d.toDateString() === tomorrow.toDateString()) return "morgen";
  return na.day;
}

function sleepTick() {
  const sl = S && S.timers && S.timers.sleep, el = $("#sleep");
  el.hidden = !sl;
  if (!sl) return;
  const left = sl.until - S.timers.ts - (performance.now() - receivedAt) / 1000;
  el.textContent = "☾ " + (sl.mode === "track" ? "nach diesem Titel" : fmt(Math.max(0, left)));
}

// Radio-Aufnahme laeuft: roter Punkt mit REC oben rechts (Sendername im Tooltip)
function renderRec() {
  const active = (S && S.recording && S.recording.active) || [], el = $("#rec");
  el.hidden = !active.length;
  el.title = active.map((r) => "Aufnahme: " + r.name).join("\n");
  el.classList.toggle("waiting", active.length > 0 && active.every((r) => r.state !== "recording"));
}

// Laptop: Akkusymbol mit Ladestand, Blitz bei angestecktem Netzteil
function renderBattery() {
  const b = S && S.battery, el = $("#battery");
  el.hidden = !b;
  if (!b) return;
  const key = b.percent + "/" + b.charging;
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  const w = Math.round(b.percent / 100 * 17);
  el.classList.toggle("low", b.percent <= 15 && !b.charging);
  el.title = b.percent + " %" + (b.charging ? ", Netzteil angeschlossen" : "");
  el.innerHTML =
    '<svg viewBox="0 0 26 12" aria-hidden="true"><rect x=".75" y=".75" width="21" height="10.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/>' +
    '<rect x="23" y="3.5" width="2.25" height="5" rx="1" fill="currentColor"/>' +
    '<rect class="level" x="2.5" y="2.5" width="' + w + '" height="7" rx="1"/></svg>' +
    (b.charging ? '<svg class="bolt" viewBox="0 0 8 12" aria-hidden="true"><path d="M5 0 0 7h3l-1 5 6-7.5H5z" fill="currentColor"/></svg>' : "") +
    "<span>" + b.percent + " %</span>";
}

/* Verbindung oben rechts im Stil von Windows 7: LAN = Bildschirm mit Stecker, WLAN = fuenf steigende Balken,
   keine Verbindung = Bildschirm mit rotem Kreuz */
function renderLink() {
  const l = (S && S.link) || null, el = $("#link");
  el.hidden = !l;
  if (!l) return;
  const key = l.type + "/" + l.bars;
  if (el.dataset.key === key) return;
  el.dataset.key = key;
  el.classList.toggle("offline", !l.type);
  if (l.type === "wifi") {
    let bars = "";
    for (let i = 0; i < 5; i++) {
      const h = 3 + i * 2.25;
      bars += '<rect x="' + (1 + i * 4.2) + '" y="' + (13 - h) + '" width="3" height="' + h + '" rx=".5"' +
        (i < l.bars ? ' class="on"' : "") + "/>";
    }
    el.title = "WLAN, Signal " + l.bars + " von 5";
    el.innerHTML = '<svg viewBox="0 0 22 14" aria-hidden="true">' + bars + "</svg>";
    return;
  }
  el.title = l.type ? "LAN verbunden" : "Keine Netzwerkverbindung";
  el.innerHTML =
    '<svg viewBox="0 0 22 14" aria-hidden="true"><rect x="6.75" y=".75" width="14.5" height="9.5" rx="1" fill="none" stroke="currentColor" stroke-width="1.5"/>' +
    '<rect class="screen" x="8.5" y="2.5" width="11" height="6"/><path d="M12 10.5v1.5h-2.5v1.25h9V12H16v-1.5" fill="currentColor"/>' +
    '<path d="M0 8h3.5M3.5 6.25h2.5v3.5H3.5z" fill="currentColor" stroke="currentColor" stroke-width="1.2"/>' +
    (l.type ? "" : '<g class="x"><circle cx="5" cy="9" r="4.5"/><path d="M3.2 7.2l3.6 3.6M6.8 7.2l-3.6 3.6" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/></g>') +
    "</svg>";
}

const WD = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const MON = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
function clock() {
  const d = new Date();
  $("#date").textContent = WD[d.getDay()] + " " + d.getDate() + ". " + MON[d.getMonth()];
  const time = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
  $("#clock").textContent = time;
  $("#idle-time").textContent = time;
  $("#idle-date").textContent = d.toLocaleDateString("de-DE", { weekday: "long", day: "numeric", month: "long" });
  sleepTick();
  drawDial(d);
  // Ragt die Uhr (z. B. nach dem Einblenden von Band, Wetter oder Wecker) ueber den Rand oder ins Coverband,
  // woanders hin damit. Ziel statt aktueller Position pruefen - waehrend des Gleitens laege sie sonst kurz "falsch"
  const box = $("#idle-box"), recent = $("#recent");
  if (!$("#idle").hidden) {
    const bottom = recent.hidden ? window.innerHeight : recent.getBoundingClientRect().top;
    if (parseFloat(box.style.left || 0) + box.offsetWidth > window.innerWidth ||
        parseFloat(box.style.top || 0) + box.offsetHeight > bottom) moveIdle();
  }
}

// Bildschirmschoner: Uhr jede Minute an eine andere Stelle, damit nichts einbrennt
function moveIdle() {
  const box = $("#idle-box");
  const w = window.innerWidth, h = window.innerHeight;
  const bw = box.offsetWidth || 400, bh = box.offsetHeight || 200;
  const recent = $("#recent");
  // Unten Platz fuer das Coverband lassen
  const bottom = recent.hidden || $("#idle").hidden ? h * 0.88 : recent.getBoundingClientRect().top - h * 0.03;
  box.style.left = Math.round(Math.random() * Math.max(0, w - bw)) + "px";
  box.style.top = Math.round(h * 0.10 + Math.random() * Math.max(0, bottom - h * 0.10 - bh)) + "px";
}

/* Kurze Einblendung unten (Lautstaerke, Pause/Weiter, Titelsprung) */
const OSD_ICONS = {
  vol: '<path d="M3 9v6h4l5 5V4L7 9H3z" fill="currentColor"/><path class="waves" d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/>',
  mute: '<path d="M3 9v6h4l5 5V4L7 9H3z" fill="currentColor"/>',
  play: '<path d="M7 4.5v15l12.5-7.5z" fill="currentColor"/>',
  pause: '<path d="M6 4.5h4.2v15H6zM13.8 4.5H18v15h-4.2z" fill="currentColor"/>',
  next: '<path d="M5 5v14l10.5-7zM16.5 5h3v14h-3z" fill="currentColor"/>',
  prev: '<path d="M19 5v14L8.5 12zM4.5 5h3v14h-3z" fill="currentColor"/>',
};
function osdShow(icon, text, vol) {
  $("#osd-icon").innerHTML = OSD_ICONS[icon];
  const bar = vol !== undefined;
  $("#osd-bar").hidden = !bar;
  if (bar) $("#osd-fill").style.width = Math.max(0, Math.min(100, vol)) + "%";
  $("#osd-val").textContent = text;
  const osd = $("#osd");
  osd.classList.toggle("text-only", !bar);
  osd.classList.add("show");
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => osd.classList.remove("show"), 2500);
}

/* Lautstaerke, wenn sie sich aendert (Handy, Oberflaeche, Fernbedienung der App) */
function renderVolume() {
  const vol = typeof S.volume === "number" ? Math.round(S.volume) : -1;
  const cur = { source: S.source, vol };
  const prev = osdLast;
  osdLast = cur;
  if (!prev || vol < 0 || prev.vol < 0 || prev.source !== cur.source || prev.vol === vol) return;
  osdShow(vol === 0 ? "mute" : "vol", vol, vol);
}

/* Lautstaerke am AV-Receiver oder Fernseher (HDMI-CEC) */
function renderCecVolume() {
  const cur = S.cec_volume, prev = cecLast;
  cecLast = cur;
  if (!cur || !prev || cur.level === prev.level && cur.muted === prev.muted) return;
  const vol = cur.muted ? 0 : cur.level;
  osdShow(vol === 0 ? "mute" : "vol", vol, vol);
}

/* Pause/Weiter und Titelsprung. Nicht beim ersten Zustand, nicht beim Quellenwechsel und nicht, wenn ein Titel
   regulaer zu Ende lief (dann kaeme die Einblendung bei jedem Titel). Webradio: neue Stream-Titel sind kein Sprung. */
function renderPlayback(n) {
  const cur = { source: S.source, kind: n.kind, key: n.uri || [n.title, n.artist, n.album].join("|"), state: n.state,
    pos: S.queue_pos, elapsed: elapsedNow(), duration: n.duration || 0, at: performance.now() };
  const prev = playLast;
  playLast = cur;
  if (!prev || prev.source !== cur.source || prev.kind !== cur.kind || !n.kind) return;
  if (prev.key !== cur.key) {
    if (n.kind === "radio" || cur.state !== "play" && cur.state !== "pause") return;
    // Wie weit war der alte Titel, als der neue kam? Kurz vor dem Ende = regulaerer Wechsel
    const was = prev.elapsed + (prev.state === "play" ? (cur.at - prev.at) / 1000 : 0);
    if (prev.duration && was >= prev.duration - 4) return;
    const back = typeof prev.pos === "number" && typeof cur.pos === "number" && cur.pos < prev.pos;
    osdShow(back ? "prev" : "next", back ? "Vorheriger Titel" : "Nächster Titel");
    return;
  }
  if (prev.state === "play" && cur.state === "pause") osdShow("pause", "Pause");
  else if (prev.state === "pause" && cur.state === "play") osdShow("play", "Weiter");
}

let waitLink = true, pairSeen = false, pairDone = 0;
/* Warte-Dialog des Themes „Bordsystem“: Kreis fuellt sich in Achteln (CSS .pie). Aehnlich in app.js.
   Zustaende kommen nur bei Aenderungen: beim Radio darum hoechstens 8 s nach der letzten Meldung warten. */
function waitReason() {
  if (waitLink) return ["", "Verbindung zur Klangstation wird hergestellt …"];
  if (!S) return null;
  const n = S.now || {}, play = n.state === "play", name = (n.extra || "").split(" · ")[0];
  const bt = S.bluetooth || {};
  if (bt.pairing) { pairSeen = true; return [S.device_name || "", "wartet auf Verbindung vom Bluetooth-Gerät …"]; }
  if (pairSeen && bt.just_paired) {
    pairDone = pairDone || performance.now();
    if (performance.now() - pairDone < 4000) return [bt.just_paired, "wurde gekoppelt", true];
  }
  pairSeen = false; pairDone = 0;
  if (!S.mpd_online && !n.title && S.mpd_online !== undefined) return ["", "Player wird gestartet …"];
  if (play && S.speaker && !S.speaker.streaming && !S.speaker.error && !S.speaker.taken) return [S.speaker.name, "wird verbunden …"];
  if (n.kind === "radio" && (n.extra || "").includes("neuer Versuch")) return [name, "Verbindung unterbrochen, neuer Versuch …"];
  if (n.kind === "radio" && play && !n.format && !(n.elapsed > 0) && performance.now() - receivedAt < 8000) return [name, "wird geladen …"];
  return null;
}
let waitKey = "", waitTimer = null;
function updateWait() {
  const w = document.documentElement.dataset.theme === "bord" ? waitReason() : null;
  const key = w ? w.join("|") : "";
  if (key === waitKey) return;
  waitKey = key;
  clearTimeout(waitTimer);
  const el = $("#wait"), show = () => {
    $("#wait-name").textContent = w[0]; $("#wait-text").textContent = w[1];
    $("#wait-pie").hidden = !!w[2];
    el.hidden = false;
  };
  if (!w) el.hidden = true;
  else if (!el.hidden) show();
  else waitTimer = setTimeout(show, 400);  // was schnell geht, blitzt nicht auf
}
setInterval(updateWait, 500);

function connect() {
  const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "state") {
      // Nach einem Update liefert Klangstation neue Oberflaechen-Dateien: der Kiosk-Browser laedt sonst nie neu
      if (webBuild && msg.data.web_build && msg.data.web_build !== webBuild) { location.reload(); return; }
      webBuild = webBuild || msg.data.web_build;
      S = msg.data; receivedAt = performance.now(); render();
    }
  };
  ws.onclose = (ev) => {
    waitLink = ev.code !== 4401;
    $("#idle-hint").textContent = ev.code === 4401
      ? "Anmeldung nötig – bitte Klangstation im Browser öffnen und anmelden"
      : "Verbindung zur Klangstation wird hergestellt …";
    $("#playing").hidden = true; $("#idle").hidden = false;
    osdLast = null; playLast = null; cecLast = null;
    setTimeout(connect, ev.code === 4401 ? 15000 : 2000);
  };
  ws.onopen = () => { waitLink = false; $("#idle-hint").textContent = ""; updateWait(); };
}

/* Dezenter Hintergrund: langsam treibende Leuchtbaender, nur bei Wiedergabe lebhafter.
   Je nach Theme stattdessen oder zusaetzlich: Blasen (Aero), Wolken (Luna), Spektrum (Winamp), VU-Meter (Hi-Fi) */
const WAVES = {
  classic: ["rgba(111,211,255,.35)", "rgba(80,120,255,.28)", "rgba(180,90,255,.22)"],
  aero: ["rgba(255,255,255,.35)", "rgba(150,235,255,.3)", "rgba(150,220,100,.28)"],
  nacht: ["rgba(127,152,176,.12)", "rgba(100,115,150,.1)", "rgba(120,105,150,.08)"],
  luna: ["rgba(255,255,255,.28)", "rgba(160,210,255,.24)", "rgba(150,220,110,.2)"],
};
/* Schwache Grafik (alter Chip ohne WebGL oder die Bilder kommen nicht nach): weniger Bilder je Sekunde, kein
   gleitender Balken (tv.css, data-sparsam). Gilt, bis die Seite neu geladen wird. */
const SPAR_MS = 125;
const isWeak = () => "sparsam" in document.documentElement.dataset;
function setWeak() { document.documentElement.dataset.sparsam = ""; }
(() => {
  try {
    const gl = document.createElement("canvas").getContext("webgl");
    const info = gl && gl.getExtension("WEBGL_debug_renderer_info");
    const name = gl ? String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)) : "";
    if (!gl || /llvmpipe|softpipe|swiftshader|software/i.test(name)) setWeak();
    if (gl) { const lose = gl.getExtension("WEBGL_lose_context"); if (lose) lose.loseContext(); }
  } catch (e) { setWeak(); }
})();
// Abstaende der Bilder: ruckelt es zweimal hintereinander rund 5 s lang, wird gespart. Am Mittelwert gemessen,
// damit ein Fernseher mit 30 Hz nicht als schwach gilt. Die ersten 15 s (Start des Browsers) zaehlen nicht.
const pace = { gaps: [], bad: 0 };
function checkPace(gap, t) {
  if (t < 15000 || gap > 1000) { pace.gaps.length = 0; return; }
  if (pace.gaps.push(gap) < 250 && pace.gaps.reduce((a, b) => a + b, 0) < 5000) return;
  const g = pace.gaps.sort((a, b) => a - b), mid = g[g.length >> 1];
  pace.bad = mid > 45 || g.filter((x) => x > mid * 1.6).length > g.length * 0.2 ? pace.bad + 1 : 0;
  pace.gaps = [];
  if (pace.bad >= 2) setWeak();
}

const bg = $("#bg");
let level = 0;
let lastDraw = 0;
let frames = 1;  // vergangene Zeit in Bildern zu 1/60 s: Traegheit von Zeigern und Spitzen bleibt gleich schnell
function draw(t) {
  // Bordsystem und Aqua haben keinen bewegten Grund: nicht 60-mal je Sekunde neu zeichnen (alte Grafikchips)
  if (isBord() || isAqua()) { bg.width = bg.width; setTimeout(() => requestAnimationFrame(draw), 1000); return; }
  if (isWeak()) setTimeout(() => requestAnimationFrame(draw), SPAR_MS);
  else { requestAnimationFrame(draw); checkPace(t - lastDraw, t); }
  frames = Math.min(30, Math.max(0, (t - lastDraw) * 0.06));
  lastDraw = t;
  const w = bg.clientWidth, h = bg.clientHeight;
  if (bg.width !== w || bg.height !== h) { bg.width = w; bg.height = h; }
  const g = bg.getContext("2d");
  const playing = S && S.now && S.now.state === "play";
  level += ((playing ? 1 : 0.25) - level) * (1 - Math.pow(0.98, frames));
  const s = t / 1000;
  g.clearRect(0, 0, w, h);
  const theme = document.documentElement.dataset.theme;
  if (theme === "winamp") { drawSpectrum(g, w, h, s); return; }
  if (theme === "hifi") { if (!$("#playing").hidden) drawMeters(g, w, h, s); return; }
  if (theme === "aero") drawBubbles(g, w, h, s);
  if (theme === "luna") drawClouds(g, w, h, s);
  const colors = WAVES[theme] || WAVES.classic;
  g.globalCompositeOperation = "lighter";
  for (let k = 0; k < 3; k++) {
    g.beginPath();
    for (let x = 0; x <= w; x += 12) {
      const y = h * (0.62 + k * 0.08) + Math.sin(x / (180 + k * 60) + s * (0.25 + k * 0.1)) * h * 0.06 * level
        + Math.sin(x / 90 + s * 0.6 + k) * h * 0.015 * level;
      x === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
    }
    g.strokeStyle = colors[k];
    g.lineWidth = 2 + level * 3;
    g.stroke();
  }
  g.globalCompositeOperation = "source-over";
}

/* Winamp: Spektrum aus Leuchtsegmenten am unteren Rand, gruen-gelb-rot mit fallenden Spitzen */
const spec = { peaks: [] };
function drawSpectrum(g, w, h, s) {
  const n = 40, bw = w / n, seg = h * 0.011, maxH = h * 0.16;
  const beat = 0.6 + 0.4 * Math.pow(Math.max(0, Math.sin(s * 7.6)), 6);
  for (let i = 0; i < n; i++) {
    const x = i / n;
    const v = (0.55 * Math.abs(Math.sin(s * 1.7 + i * 0.45)) + 0.3 * Math.abs(Math.sin(s * 3.9 + i * 1.3)) +
      0.25 * Math.abs(Math.sin(s * 0.8 + i * 0.12))) * (1.1 - x * 0.55) * beat;
    const segs = Math.max(1, Math.round((v * maxH * level) / seg));
    for (let k = 0; k < segs; k++) {
      const f = (k * seg) / maxH;
      g.fillStyle = f > 0.85 ? "#e83a0f" : f > 0.6 ? "#d8c010" : "#18b818";
      g.fillRect(i * bw + bw * 0.12, h - (k + 1) * seg, bw * 0.76, seg * 0.7);
    }
    spec.peaks[i] = Math.max((spec.peaks[i] || 0) - 0.15 * frames, segs);
    g.fillStyle = "#b8b8c4";
    g.fillRect(i * bw + bw * 0.12, h - (Math.round(spec.peaks[i]) + 1) * seg, bw * 0.76, seg * 0.35);
  }
}

/* Hi-Fi: zwei VU-Meter unter Cover und Titel (Platz schafft tv-hifi.css) */
const vuVals = [0, 0];
function drawMeters(g, w, h, s) {
  const mh = Math.min(h * 0.19, w * 0.42 / 1.7), mw = mh * 1.7, gap = w * 0.04;
  const x0 = (w - 2 * mw - gap) / 2, y0 = h - mh - h * 0.035;
  const n = Math.max(1, Math.round(frames));
  for (let i = n - 1; i >= 0; i--) vuLevels(vuVals, s - i / 60, level > 0.5 ? level : 0);
  vuMeter(g, x0, y0, mw, mh, vuVals[0], "L");
  vuMeter(g, x0 + mw + gap, y0, mw, mh, vuVals[1], "R");
}

/* VU-Meter: gleicher Code in app.js */
function vuLevels(vu, s, L) {
  const beat = Math.pow(Math.max(0, Math.sin(s * 7.6)), 6);
  for (let ch = 0; ch < 2; ch++) {
    const target = L * (0.42 + 0.3 * Math.abs(Math.sin(s * 2.1 + ch) * Math.sin(s * 5.3 + ch * 2)) + 0.22 * beat
      + 0.06 * Math.sin(s * 13 + ch * 4));
    vu[ch] += (target - vu[ch]) * (target > vu[ch] ? 0.18 : 0.08);
  }
}
function vuMeter(g, x, y, w, h, v, label) {
  const dbFrac = (db) => (Math.pow(10, db / 20) - 0.1) / (Math.pow(10, 3 / 20) - 0.1);
  const cx = x + w / 2, cy = y + h * 1.18, r = h * 0.95, span = 0.85;
  const ang = (f) => -Math.PI / 2 - span + f * span * 2;
  g.save();
  g.beginPath(); g.roundRect(x, y, w, h, h * 0.06);
  const face = g.createLinearGradient(0, y, 0, y + h);
  face.addColorStop(0, "#f7e2ac"); face.addColorStop(1, "#e2b765");
  g.fillStyle = face; g.fill();
  g.lineWidth = Math.max(2, h * 0.03); g.strokeStyle = "#1e1b17"; g.stroke();
  g.clip();
  const glow = g.createRadialGradient(cx, y + h * 0.55, 0, cx, y + h * 0.55, w * 0.6);
  glow.addColorStop(0, "rgba(255,240,200,.55)"); glow.addColorStop(1, "rgba(255,240,200,0)");
  g.fillStyle = glow; g.fillRect(x, y, w, h);
  // Skala: schwarz bis 0 dB, rot darueber
  g.lineWidth = Math.max(1.5, h * 0.025);
  g.beginPath(); g.arc(cx, cy, r * 0.82, ang(0), ang(dbFrac(0))); g.strokeStyle = "#2a2117"; g.stroke();
  g.beginPath(); g.arc(cx, cy, r * 0.82, ang(dbFrac(0)), ang(1)); g.strokeStyle = "#c0281a"; g.lineWidth *= 2.2; g.stroke();
  g.font = `${Math.round(h * 0.1)}px sans-serif`; g.textAlign = "center"; g.textBaseline = "middle";
  for (const db of [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3]) {
    const a = ang(dbFrac(db)), major = [-20, -10, -5, -3, 0, 3].includes(db);
    g.beginPath();
    g.moveTo(cx + Math.cos(a) * r * 0.82, cy + Math.sin(a) * r * 0.82);
    g.lineTo(cx + Math.cos(a) * r * (major ? 0.93 : 0.89), cy + Math.sin(a) * r * (major ? 0.93 : 0.89));
    g.strokeStyle = db > 0 ? "#c0281a" : "#2a2117"; g.lineWidth = Math.max(1, h * 0.015); g.stroke();
    if (major) {
      g.fillStyle = db > 0 ? "#c0281a" : "#2a2117";
      g.fillText(db > 0 ? "+" + db : String(db), cx + Math.cos(a) * r * 1.02, cy + Math.sin(a) * r * 1.02);
    }
  }
  g.font = `bold ${Math.round(h * 0.13)}px sans-serif`; g.fillStyle = "#2a2117";
  g.fillText("VU", cx, y + h * 0.62);
  g.font = `${Math.round(h * 0.09)}px sans-serif`;
  g.fillText(label, x + w * 0.1, y + h * 0.86);
  // Zeiger
  const a = ang(Math.max(0, Math.min(1.04, v)));
  g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * r * 0.97, cy + Math.sin(a) * r * 0.97);
  g.strokeStyle = "#111"; g.lineWidth = Math.max(1.5, h * 0.018); g.stroke();
  g.fillStyle = "#1e1b17"; g.fillRect(x, y + h * 0.9, w, h * 0.1);
  g.restore();
}

/* Luna: weiche Wolken ziehen langsam ueber den Himmel */
const clouds = Array.from({ length: 6 }, (_, i) => ({
  x: Math.random(), y: 0.08 + Math.random() * 0.35, r: 0.06 + Math.random() * 0.07, speed: 0.002 + Math.random() * 0.003,
}));
function drawClouds(g, w, h, s) {
  for (const c of clouds) {
    const x = (((c.x + s * c.speed) % 1.4) - 0.2) * w, y = c.y * h, r = c.r * w;
    for (const [dx, dy, k] of [[0, 0, 1], [-0.6, 0.15, 0.7], [0.6, 0.12, 0.75], [0.25, -0.25, 0.65]]) {
      const cx = x + dx * r, cy = y + dy * r, rr = r * k;
      const grad = g.createRadialGradient(cx, cy, 0, cx, cy, rr);
      grad.addColorStop(0, "rgba(255,255,255,.22)"); grad.addColorStop(1, "rgba(255,255,255,0)");
      g.fillStyle = grad; g.fillRect(cx - rr, cy - rr, rr * 2, rr * 2);
    }
  }
}

/* Aero: Luftblasen steigen langsam auf - ruhig genug fuer den Fernseher, nichts steht still */
const bubbles = Array.from({ length: 18 }, (_, i) => ({
  x: Math.random(), r: 0.012 + Math.random() * 0.035, speed: 0.008 + Math.random() * 0.018,
  phase: Math.random() * 6.28, y0: Math.random(),
}));
function drawBubbles(g, w, h, s) {
  const u = Math.min(w, h);
  for (const b of bubbles) {
    const y = (1.1 - ((b.y0 + s * b.speed * (0.5 + level)) % 1.2)) * h;
    const x = (b.x + Math.sin(s * 0.3 + b.phase) * 0.02) * w, r = b.r * u;
    const grad = g.createRadialGradient(x - r * 0.35, y - r * 0.4, r * 0.05, x, y, r);
    grad.addColorStop(0, "rgba(255,255,255,.75)");
    grad.addColorStop(0.25, "rgba(255,255,255,.08)");
    grad.addColorStop(0.85, "rgba(255,255,255,.12)");
    grad.addColorStop(1, "rgba(255,255,255,.55)");
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2);
    g.fillStyle = grad; g.fill();
  }
}

clock();
setInterval(clock, 1000);
setInterval(tick, 500);
setInterval(lyricsTick, 200);
moveIdle();
setInterval(moveIdle, 60000);
requestAnimationFrame(draw);
connect();
