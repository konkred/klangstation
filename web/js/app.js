"use strict";

/* =========================================================== Helfer */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const enc = encodeURIComponent;

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

let toastTimer;
function toast(msg, err = false) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.toggle("err", err);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3500);
}

async function api(path, opts = {}) {
  const init = { headers: {} };
  if (opts.body !== undefined) {
    init.method = "POST";
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(opts.body);
  }
  let res, data = null;
  try {
    res = await fetch(path, init);
  } catch (e) {
    toast("Keine Verbindung zur Klangstation", true);
    throw e;
  }
  try { data = await res.json(); } catch (e) { /* leere Antwort */ }
  if (res.status === 401 && data && data.auth && !opts.retried) {
    // Geschützter Bereich: anmelden und die Anfrage einmal wiederholen
    await requireLogin("Für diese Aktion ist eine Anmeldung nötig.");
    return api(path, Object.assign({}, opts, { retried: true }));
  }
  if (!res.ok) {
    const msg = (data && data.error) || "Fehler " + res.status;
    if (!opts.quiet) toast(msg, true);
    throw new Error(msg);
  }
  return data;
}
const post = (path, body = {}) => api(path, { body });

/* =========================================================== Anmeldung */
let authInfo = { enabled: false, scope: "settings", logged_in: true };
let loginWait = null;

async function refreshAuth() {
  try { authInfo = await (await fetch("/api/auth/status")).json(); } catch (e) { /* offline */ }
  return authInfo;
}

function requireLogin(message, mandatory = false) {
  if (loginWait) return loginWait.promise;
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  loginWait = { promise, resolve, reject };
  $("#login-msg").textContent = message || "Bitte gib das Passwort ein.";
  $("#login-err").textContent = "";
  $("#login-cancel").hidden = mandatory;
  $("#login").hidden = false;
  setTimeout(() => $("#login-pw").focus(), 50);
  return promise;
}

$("#login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const res = await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ password: $("#login-pw").value }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { $("#login-err").textContent = data.error || "Anmeldung fehlgeschlagen"; $("#login-pw").select(); return; }
  $("#login-pw").value = "";
  $("#login").hidden = true;
  await refreshAuth();
  const w = loginWait; loginWait = null;
  if (w) w.resolve();
});
$("#login-cancel").onclick = () => {
  $("#login").hidden = true;
  const w = loginWait; loginWait = null;
  if (w) w.reject(new Error("Anmeldung abgebrochen"));
};

const KIND_LABEL = { file: "Bibliothek", radio: "Webradio", cd: "Audio-CD", spotify: "Spotify Connect", airplay: "AirPlay",
  upnp: "UPnP/DLNA", bluetooth: "Bluetooth" };
// Quellen, die ausschließlich in der App auf dem Handy gesteuert werden
const APP_ONLY = new Set(["spotify", "airplay"]);
const LOCAL_KINDS = new Set(["file", "radio", "cd"]);
const ICON = (id) => `<svg><use href="#i-${id}"/></svg>`;

/* =========================================================== Zustand & WebSocket */
let S = null;
let receivedAt = 0;
let settings = null;
let queueItems = [];
let seeking = false;

let waitLink = false, loads = 0;
/* Warte-Dialog des Themes „Bordsystem“: Kreis fuellt sich in Achteln (CSS .pie). Aehnlich in tv.js.
   Zustaende kommen nur bei Aenderungen: beim Radio darum hoechstens 8 s nach der letzten Meldung warten. */
function waitReason() {
  if (waitLink) return ["", "Verbindung zur Klangstation wird hergestellt …"];
  if (!S) return null;
  const n = S.now || {}, play = n.state === "play", name = (n.extra || "").split(" · ")[0];
  if (loads) return ["", document.body.dataset.view === "radio" ? "Sender werden geladen …" : "Bibliothek wird geladen …"];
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
// Laufende Ladevorgaenge zaehlen (Bibliothek, Senderlisten)
const loading = (fn) => async (...a) => {
  loads++; updateWait();
  try { return await fn(...a); } finally { loads--; updateWait(); }
};
// Kreis neben einem Text, nur im Bordsystem sichtbar
const PIE = '<i class="pie" aria-hidden="true"></i> ';

function connect() {
  const ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
  let ping;
  ws.onopen = () => { waitLink = false; updateWait(); ping = setInterval(() => ws.readyState === 1 && ws.send("ping"), 25000); loadQueue(); };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "state") { S = msg.data; receivedAt = performance.now(); render(); }
    else if (msg.type === "queue") loadQueue();
    else if (msg.type === "library") onLibraryChanged();
    else if (msg.type === "shares") {
      if (settingsRes) settingsRes.shares = msg.data;
      if (currentView === "settings") renderShares();
    }
    else if (msg.type === "playlists") { if (currentView === "library" && lib.tab === "playlists") renderLibrary(); }
    // Einstellungen wurden woanders geändert; ein offenes Optionen-Formular bleibt unangetastet
    else if (msg.type === "settings") loadSettings(true).then(() => {
      if (currentView === "cd") renderCD();
      if (currentView === "settings") { renderShares(); renderAuthState(); renderToken(); }
    });
  };
  ws.onclose = async (ev) => {
    clearInterval(ping);
    waitLink = ev.code !== 4401;
    $("#lamps").innerHTML = '<span class="lamp"><span>Verbindung getrennt…</span></span>';
    if (ev.code === 4401) {
      // Sitzung abgelaufen oder Schutz eingeschaltet
      await refreshAuth();
      try { await requireLogin("Bitte melde dich an.", true); } catch (e) { /* bleibt offen */ }
    }
    setTimeout(connect, 2000);
  };
}

function elapsedNow() {
  if (!S || !S.now) return 0;
  let e = S.now.elapsed || 0;
  if (S.now.state === "play") e += (performance.now() - receivedAt) / 1000;
  return S.now.duration ? Math.min(e, S.now.duration) : e;
}

function audioFormat(n) {
  const parts = [];
  if (n.format) {
    const [rate, bits, ch] = n.format.split(":");
    if (rate && rate !== "*") parts.push((rate / 1000).toLocaleString("de-DE") + " kHz");
    if (bits && bits !== "*" && bits !== "f") parts.push(bits + " bit");
    if (bits === "dsd" || (rate || "").startsWith("dsd")) parts.push("DSD");
    if (ch) parts.push(ch === "2" ? "Stereo" : ch === "1" ? "Mono" : ch + " Kanäle");
  }
  if (n.bitrate && n.bitrate !== "0") parts.push(n.bitrate + " kbit/s");
  return parts.join(" · ");
}

/* =========================================================== Rendern */
let lastArt = null;
function setArt(img, fallback, url) {
  if (url === lastArt) return;
  lastArt = url;
  // Bis das neue Bild da ist, Platzhalter zeigen: sonst bleibt das alte Cover stehen, solange das neue laedt
  // (MusicBrainz braucht bei Drosselung bis zu ~30 s)
  img.hidden = true; fallback.hidden = false;
  if (!url) return;
  img.onload = () => {
    if (lastArt !== url) return;
    img.parentElement.classList.toggle("small-logo", img.naturalWidth > 0 && img.naturalWidth < 128);
    img.hidden = false; fallback.hidden = true;
  };
  img.onerror = () => { if (lastArt === url) { img.hidden = true; fallback.hidden = false; } };
  img.referrerPolicy = "no-referrer";
  img.src = url;
}

function render() {
  if (!S) return;
  const n = S.now || {};
  const remote = APP_ONLY.has(n.kind);
  const playing = n.state === "play";

  $("#tb-device").textContent = S.device_name;
  $("#tb-output").textContent = "Ausgabe: " + (S.output || "–") + (S.speaker && S.speaker.error ? " (nicht erreichbar)"
    : S.speaker && S.speaker.taken ? " (dort läuft etwas anderes)" : "");
  const sv = S.services || {};
  const lamp = (name, label, key) => {
    const s = sv[key] || {};
    if (!s.available && key !== "mpd") return "";
    const cls = ["lamp", s.running ? "on" : "", S.source === key && playing ? "active" : ""].join(" ");
    const title = !s.available ? "nicht installiert" : s.running ? "läuft" : "aus";
    return `<span class="${cls}" title="${label}: ${title}"><span>${label}</span></span>`;
  };
  $("#lamps").innerHTML = lamp("mpd", "Player", "mpd") + lamp("airplay", "AirPlay", "airplay") +
    lamp("spotify", "Spotify", "spotify") + lamp("upnp", "UPnP", "upnp") + lamp("bluetooth", "Bluetooth", "bluetooth");

  // Wiedergabe-Ansicht
  const src = KIND_LABEL[n.kind] || "";
  $("#np-source").textContent = src + (n.extra ? " · " + n.extra : "");
  scrollText($("#np-title"), n.title || (n.kind ? "" : "Keine Wiedergabe"));
  scrollText($("#np-artist"), n.artist || "");
  scrollText($("#np-album"), n.album || "");
  $("#np-format").textContent = audioFormat(n);
  $("#np-art").parentElement.classList.toggle("logo", n.kind === "radio");
  recStateChanged();
  setArt($("#np-art"), $("#np-fallback"), n.art || null);

  // Transport
  $("#play-icon").setAttribute("href", playing ? "#i-pause" : "#i-play");
  $("#b-play").title = playing ? "Pause" : "Wiedergabe";
  $("#b-shuffle").classList.toggle("on", !!S.random);
  $("#b-repeat").classList.toggle("on", !!S.repeat);
  const seek = $("#seek");
  seek.disabled = remote || n.kind === "bluetooth" || !n.duration;
  const vol = $("#vol");
  // Bei AirPlay/Spotify zeigt der Regler die Lautstärke des Handys nur an - außer am Netzwerk-Lautsprecher
  const phoneVol = remote && !S.speaker;
  vol.disabled = phoneVol || S.volume < 0;
  vol.title = phoneVol ? "Lautstärke wird am Handy eingestellt" : "Lautstärke";
  if (!vol.matches(":active") && S.volume >= 0) { vol.value = S.volume; paintRange(vol); }
  $("#vol-icon").setAttribute("href", S.volume === 0 ? "#i-mute" : "#i-vol");

  const line = n.title ? (playing ? "Wird wiedergegeben: " : n.state === "pause" ? "Angehalten: " : "Bereit: ") +
    n.title + (n.artist ? " – " + n.artist : "") : S.mpd_online ? "Bereit" : "Player startet…";
  scrollText($("#mini-text"), line);
  statusRight();
  const tm = S.timers || {};
  $("#b-timer").classList.toggle("on", !!tm.sleep);
  if (!$("#timer-modal").hidden) renderTimers();
  $("#nav-update").hidden = !(S.update && S.update.available);
  document.title = n.title && playing ? n.title + " – Klangstation" : "Klangstation";

  // Warteschlange: aktuellen Titel markieren
  $$("#queue li").forEach((li) => li.classList.toggle("cur", LOCAL_KINDS.has(n.kind) && +li.dataset.pos === S.queue_pos));

  if (currentView === "cd") renderCD();
  if (currentView === "settings") renderBluetooth();
  networkState();
  vis.playing = playing;
  tick();
  updateLock();
}

function paintRange(r) {
  const p = r.max > 0 ? ((r.value - r.min) / (r.max - r.min)) * 100 : 0;
  r.style.setProperty("--p", p + "%");
}

function tick() {
  if (!S || !S.now) return;
  const n = S.now;
  const e = elapsedNow();
  $("#t-elapsed").textContent = fmt(e);
  $("#t-total").textContent = n.duration ? fmt(n.duration) : n.kind === "radio" ? "Live" : "0:00";
  const seek = $("#seek");
  if (!seeking) {
    seek.max = Math.max(1, Math.round((n.duration || 0) * 10));
    seek.value = Math.round(e * 10);
    paintRange(seek);
  }
}
setInterval(tick, 500);

/* =========================================================== Warteschlange */
async function loadQueue() {
  const ol = $("#queue");
  try {
    queueItems = await api("/api/queue", { quiet: true });
  } catch (e) {
    ol.innerHTML = '<div class="queue-empty">Der Player ist noch nicht bereit…</div>';
    return;
  }
  if (!queueItems.length) {
    ol.innerHTML = '<div class="queue-empty">Die Wiedergabeliste ist leer.<br>Wähle Musik in der Bibliothek, im Radio oder von CD.</div>';
    return;
  }
  ol.innerHTML = queueItems.map((q) => `
    <li data-id="${q.id}" data-pos="${q.pos}">
      <span class="q-t">${esc(q.title)}<small>${esc(q.artist || KIND_LABEL[q.kind] || "")}</small></span>
      <span class="q-d">${q.duration ? fmt(q.duration) : ""}</span>
      <button class="q-x" title="Entfernen" data-remove="${q.id}">${ICON("x")}</button>
    </li>`).join("");
  if (S) render();
}

$("#queue").addEventListener("click", (ev) => {
  const rm = ev.target.closest("[data-remove]");
  if (rm) { post("/api/queue/remove", { id: +rm.dataset.remove }); return; }
  const li = ev.target.closest("li[data-id]");
  if (li) post("/api/queue/play", { id: +li.dataset.id });
});
$("#q-clear").onclick = () => post("/api/queue/clear");

/* =========================================================== Transport */
$("#b-play").onclick = () => {
  const n = (S && S.now) || {};
  if (APP_ONLY.has(n.kind)) {
    toast("AirPlay und Spotify werden in der App auf dem Handy gesteuert. Stopp beendet die Verbindung.");
    return;
  }
  post("/api/player/toggle");
};
$("#b-stop").onclick = () => post("/api/player/stop");
$("#b-prev").onclick = () => post("/api/player/prev");
$("#b-next").onclick = () => post("/api/player/next");
$("#b-shuffle").onclick = () => post("/api/player/mode", { random: !(S && S.random) });
$("#b-repeat").onclick = () => post("/api/player/mode", { repeat: !(S && S.repeat) });

const seekEl = $("#seek");
seekEl.addEventListener("input", () => { seeking = true; paintRange(seekEl); $("#t-elapsed").textContent = fmt(seekEl.value / 10); });
seekEl.addEventListener("change", async () => {
  try { await post("/api/player/seek", { position: seekEl.value / 10 }); } finally { seeking = false; }
});

const volEl = $("#vol");
const sendVol = debounce((v) => post("/api/player/volume", { volume: v }), 120);
volEl.addEventListener("input", () => { paintRange(volEl); sendVol(+volEl.value); });
let volBeforeMute = 50;
$("#b-mute").onclick = () => {
  if (!S || S.volume < 0) return;
  if (S.volume > 0) { volBeforeMute = S.volume; post("/api/player/volume", { volume: 0 }); }
  else post("/api/player/volume", { volume: volBeforeMute || 50 });
};

/* =========================================================== Navigation */
let currentView = "now";
function showView(name) {
  if (!$("#view-" + name)) name = "now";
  currentView = name;
  document.body.dataset.view = name;
  $$(".view").forEach((v) => { v.hidden = v.id !== "view-" + name; });
  $$("#taskbar a").forEach((a) => a.classList.toggle("on", a.dataset.view === name));
  vis.visible = name === "now";
  rescroll();  // versteckt hatte die Wiedergabe-Ansicht keine Breite
  if (name === "library") renderLibrary();
  if (name === "radio") renderRadio();
  if (name === "cd") renderCD();
  if (name === "settings") {
    if (authInfo.enabled && !authInfo.logged_in) {
      requireLogin("Die Optionen sind mit einem Passwort geschützt.")
        .then(loadSettings)
        .catch(() => { location.hash = "#now"; });
    } else {
      loadSettings();
    }
  }
}
window.addEventListener("hashchange", () => showView(location.hash.slice(1)));

function segTabs(container, onChange) {
  container.addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-tab]");
    if (!b) return;
    $$("button", container).forEach((x) => x.classList.toggle("on", x === b));
    onChange(b.dataset.tab);
  });
}

/* =========================================================== Gemeinsame Tabellen */
function songTable(songs, { showAlbum = true } = {}) {
  if (!songs.length) return '<div class="empty">Keine Titel gefunden.</div>';
  return `<table class="grid"><thead><tr>
      <th class="num">Nr.</th><th>Titel</th><th class="hide-m">Interpret</th>${showAlbum ? '<th class="hide-m">Album</th>' : ""}
      <th class="dur">Länge</th><th class="act act4"></th></tr></thead><tbody>
    ${songs.map((s, i) => `<tr data-uri="${esc(s.uri)}">
      <td class="num">${esc(String(s.track || "").split("/")[0] || i + 1)}</td>
      <td title="${esc(s.name)}">${esc(s.name)}</td>
      <td class="hide-m">${esc(s.artist)}</td>${showAlbum ? `<td class="hide-m">${esc(s.album)}</td>` : ""}
      <td class="dur">${s.duration ? fmt(s.duration) : ""}</td>
      <td class="act act4">${rowButtons(s.uri)}</td>
    </tr>`).join("")}</tbody></table>`;
}

const rowButtons = (uri) =>
  `<button class="rowbtn${favUris.has(uri) ? " fav" : ""}" data-act="fav" title="Favorit">${ICON("star")}</button>` +
  `<button class="rowbtn" data-act="play" title="Abspielen">${ICON("play")}</button>` +
  `<button class="rowbtn" data-act="add" title="An die aktuelle Wiedergabeliste anhängen">${ICON("plus")}</button>` +
  `<button class="rowbtn" data-act="pl" title="Zu einer gespeicherten Wiedergabeliste …">${ICON("list")}</button>`;

/* Lieblingstitel: die Sterne in allen Titellisten lesen aus dieser Menge */
let favUris = new Set();
const loadFavorites = () => api("/api/library/favorites").then((f) => { favUris = new Set(f.map((x) => x.uri)); return f; }).catch(() => []);
loadFavorites();

async function toggleFavorite(btn, uri) {
  const on = !favUris.has(uri);
  const favs = await post("/api/library/favorites", { uri, on });
  favUris = new Set(favs.map((x) => x.uri));
  btn.classList.toggle("fav", on);
  toast(on ? "Zu den Favoriten hinzugefügt" : "Aus den Favoriten entfernt");
  if (!on && lib.tab === "favorites" && currentView === "library" && lib.q.length < 2) renderLibrary();
}

function bindSongTable(root, allUris) {
  root.onclick = (ev) => {
    const btn = ev.target.closest("[data-act]");
    const tr = ev.target.closest("tr[data-uri]");
    if (!btn || !tr) return;
    if (btn.dataset.act === "fav") { toggleFavorite(btn, tr.dataset.uri); return; }
    if (btn.dataset.act === "add") { post("/api/queue/add", { uris: [tr.dataset.uri] }).then(() => toast("An die aktuelle Wiedergabeliste angehängt")); return; }
    if (btn.dataset.act === "pl") { pickPlaylist([tr.dataset.uri]); return; }
    playFrom(allUris, tr.dataset.uri);
  };
  root.ondblclick = (ev) => {
    const tr = ev.target.closest("tr[data-uri]");
    if (tr && !ev.target.closest("[data-act]")) playFrom(allUris, tr.dataset.uri);
  };
}

async function playFrom(uris, start) {
  // ab dem gewählten Titel abspielen, die restlichen Titel folgen
  const i = Math.max(0, uris.indexOf(start));
  await post("/api/queue/add", { uris: uris.slice(i).concat(uris.slice(0, i)), mode: "play" });
}

/* =========================================================== Bibliothek */
// name: gewählter Interpret bzw. gewähltes Genre (null = Liste), cache: Antworten je URL bis zum nächsten Einlesen
const lib = { tab: "albums", path: "", name: null, album: null, playlist: null, q: "", cache: {} };

segTabs($("#lib-tabs"), (tab) => { lib.tab = tab; lib.name = null; lib.album = null; lib.playlist = null; lib.q = ""; $("#lib-search").value = ""; renderLibrary(); });
$("#lib-search").addEventListener("input", debounce((ev) => { lib.q = ev.target.value.trim(); renderLibrary(); }, 350));
$("#lib-update").onclick = () => post("/api/library/update").then(() => toast("Bibliothek wird neu eingelesen…"));

function onLibraryChanged() {
  lib.cache = {};
  if (currentView === "library") renderLibrary();
}

async function libGet(url, { cache = true } = {}) {
  if (cache && lib.cache[url]) return lib.cache[url];
  const data = await api(url);
  if (cache) lib.cache[url] = data;
  return data;
}

const renderLibrary = loading(loadLibrary);
async function loadLibrary() {
  const body = $("#lib-body"), crumbs = $("#lib-crumbs");
  try {
    if (lib.q.length >= 2) {
      crumbs.innerHTML = `Suchergebnisse für „${esc(lib.q)}“`;
      const songs = await api("/api/library/search?q=" + enc(lib.q));
      body.innerHTML = songTable(songs);
      bindSongTable(body, songs.map((s) => s.uri));
    } else if (lib.tab === "playlists") {
      await renderPlaylists(body, crumbs);
    } else if (lib.tab === "folders") {
      await renderFolder(body, crumbs);
    } else if (lib.tab === "favorites") {
      await renderFavorites(body, crumbs);
    } else {
      await renderAlbums(body, crumbs);
    }
  } catch (e) {
    body.innerHTML = '<div class="empty">Die Bibliothek ist gerade nicht erreichbar.</div>';
  }
}

const artUrl = (album, artist) => "/api/art?album=" + enc(album) + "&artist=" + enc(artist);

// Brotkrumen: [[Text, Klick oder null], …]
function setCrumbs(crumbs, parts) {
  crumbs.innerHTML = parts.map(([label, fn], i) => fn ? `<a data-c="${i}">${esc(label)}</a>` : esc(label)).join(" › ");
  $$("a[data-c]", crumbs).forEach((a) => { a.onclick = parts[+a.dataset.c][1]; });
}

const LIB_VIEWS = {
  albums: { title: "Alle Alben", url: "/api/library/albums" },
  artists: { title: "Interpreten", tag: "artist", empty: "(ohne Interpret)" },
  genres: { title: "Genres", tag: "genre", empty: "(ohne Genre)" },
  added: { title: "Neu hinzugefügt", url: "/api/library/albums?view=added",
    hint: "Die neuesten Alben zuerst, nach dem Datum der Dateien." },
  played: { title: "Zuletzt gespielt", url: "/api/library/albums?view=played", live: true,
    hint: "Alben aus der eigenen Musik, das zuletzt gehörte zuerst." },
};

async function renderAlbums(body, crumbs) {
  const view = LIB_VIEWS[lib.tab];
  const trail = [[view.title, () => { lib.name = null; lib.album = null; renderLibrary(); }]];
  if (view.tag && lib.name !== null) trail.push([lib.name || view.empty, () => { lib.album = null; renderLibrary(); }]);
  body.onclick = body.ondblclick = null;

  if (lib.album) {
    const { album, artist } = lib.album;
    setCrumbs(crumbs, trail.concat([[album, null]]));
    const songs = await api("/api/library/album?album=" + enc(album) + "&artist=" + enc(artist));
    const uris = songs.map((s) => s.uri);
    const total = songs.reduce((a, s) => a + (s.duration || 0), 0);
    body.innerHTML = `<div class="album-head"><div class="art">${ICON("note")}<img src="${artUrl(album, artist)}" alt="" onerror="this.remove()"></div>
      <div><h2>${esc(album)}</h2><div class="sub">${esc(artist || "Verschiedene Interpreten")} · ${songs.length} Titel · ${fmt(total)}</div>
      <button class="btn primary" id="alb-play">${ICON("play")}Album abspielen</button> <button class="btn" id="alb-add">${ICON("plus")}Anhängen</button>
      <button class="btn" id="alb-pl">${ICON("list")}Zu Wiedergabeliste …</button></div></div>
      <div id="alb-tracks">${songTable(songs, { showAlbum: false })}</div>`;
    bindSongTable($("#alb-tracks"), uris);
    $("#alb-play").onclick = () => post("/api/queue/add", { uris, mode: "play" });
    $("#alb-add").onclick = () => post("/api/queue/add", { uris }).then(() => toast("Album angehängt"));
    $("#alb-pl").onclick = () => pickPlaylist(uris);
    return;
  }

  if (view.tag && lib.name === null) {
    // Liste der Interpreten bzw. Genres
    crumbs.innerHTML = "";
    const names = await libGet("/api/library/names?tag=" + view.tag);
    if (!names.length) { body.innerHTML = '<div class="empty">Noch nichts gefunden.</div>'; return; }
    body.innerHTML = `<table class="grid"><thead><tr><th class="ico"></th><th>${esc(view.title)}</th></tr></thead><tbody>
      ${names.map((n, i) => `<tr data-i="${i}" class="link"><td class="ico">${ICON(view.tag === "artist" ? "note" : "lib")}</td><td>${esc(n || view.empty)}</td></tr>`).join("")}
      </tbody></table>`;
    body.onclick = (ev) => {
      const tr = ev.target.closest("tr[data-i]");
      if (tr) { lib.name = names[+tr.dataset.i]; renderLibrary(); }
    };
    return;
  }

  const url = view.tag ? `/api/library/albums?${view.tag}=${enc(lib.name)}` : view.url;
  if (view.tag) setCrumbs(crumbs, trail.slice(0, 1).concat([[lib.name || view.empty, null]]));
  else crumbs.textContent = view.hint || "";
  const albums = await libGet(url, { cache: !view.live });
  if (!albums.length) {
    body.innerHTML = lib.tab === "played" ? '<div class="empty">Noch nichts aus der Bibliothek gehört.</div>'
      : '<div class="empty">Noch keine Alben gefunden.<br>Stecke einen USB-Stick oder eine SD-Karte mit Musik an. Sie wird automatisch eingelesen.</div>';
    return;
  }
  body.innerHTML = `<div class="albums">${albums.map((a, i) => `
    <div class="album" data-i="${i}">
      <div class="art">${ICON("note")}<img loading="lazy" src="${artUrl(a.album, a.artist)}" alt="" onerror="this.remove()"></div>
      <b title="${esc(a.album)}">${esc(a.album)}</b><span>${esc(a.artist || "Verschiedene")}</span>
    </div>`).join("")}</div>`;
  body.onclick = (ev) => {
    const el = ev.target.closest(".album[data-i]");
    if (el) { lib.album = albums[+el.dataset.i]; renderLibrary(); }
  };
}

async function renderFavorites(body, crumbs) {
  body.onclick = body.ondblclick = null;
  const songs = await loadFavorites();
  crumbs.textContent = songs.length ? `${songs.length} Lieblingstitel` : "";
  if (!songs.length) {
    body.innerHTML = '<div class="empty">Noch keine Favoriten.<br>Tippe in einer Titelliste auf den Stern, um einen Titel hier zu sammeln.</div>';
    return;
  }
  const uris = songs.map((s) => s.uri);
  body.innerHTML = `<div class="fav-acts"><button class="btn primary" id="fav-play">${ICON("play")}Alle abspielen</button>
    <button class="btn" id="fav-add">${ICON("plus")}Anhängen</button></div><div id="fav-songs">${songTable(songs)}</div>`;
  bindSongTable($("#fav-songs"), uris);
  $("#fav-play").onclick = () => post("/api/queue/add", { uris, mode: "play" });
  $("#fav-add").onclick = () => post("/api/queue/add", { uris }).then(() => toast("Favoriten angehängt"));
}

async function renderFolder(body, crumbs) {
  const parts = lib.path ? lib.path.split("/") : [];
  const media = (S && S.media) || [];
  const label = (seg, i) => (i === 0 ? (media.find((m) => m.dir === seg) || {}).label || seg : seg);
  crumbs.innerHTML = `<a data-path="">Alle Laufwerke</a>` + parts.map((p, i) =>
    ` › <a data-path="${esc(parts.slice(0, i + 1).join("/"))}">${esc(label(p, i))}</a>`).join("");
  $$("a[data-path]", crumbs).forEach((a) => { a.onclick = () => { lib.path = a.dataset.path; renderLibrary(); }; });

  const items = await api("/api/library/browse?path=" + enc(lib.path));
  const dirs = items.filter((x) => x.type === "dir");
  const songs = items.filter((x) => x.type === "song");
  if (!items.length) {
    body.innerHTML = lib.path ? '<div class="empty">Dieser Ordner ist leer.</div>'
      : '<div class="empty">Kein Datenträger gefunden.<br>USB-Sticks und SD-Karten werden beim Einstecken automatisch eingebunden.</div>';
    return;
  }
  const dirIcon = (d) => {
    if (lib.path) return ICON("folder");
    const m = media.find((x) => x.dir === d.uri);
    return ICON(m ? "usb" : d.uri.startsWith("Netz-") ? "net" : "folder");
  };
  let html = "";
  if (dirs.length) {
    html += `<table class="grid"><thead><tr><th class="ico"></th><th>Name</th><th class="act act3"></th></tr></thead><tbody>
      ${dirs.map((d) => `<tr data-dir="${esc(d.uri)}"><td class="ico">${dirIcon(d)}</td><td>${esc(d.name)}</td>
        <td class="act act3"><button class="rowbtn" data-dplay title="Ordner abspielen">${ICON("play")}</button><button class="rowbtn" data-dadd title="Ordner anhängen">${ICON("plus")}</button><button class="rowbtn" data-dpl title="Ordner zu einer gespeicherten Wiedergabeliste …">${ICON("list")}</button></td></tr>`).join("")}
      </tbody></table>`;
  }
  if (songs.length) html += `<div id="folder-songs">${songTable(songs)}</div>`;
  body.innerHTML = html;
  body.onclick = (ev) => {
    const tr = ev.target.closest("tr[data-dir]");
    if (!tr) return;
    if (ev.target.closest("[data-dplay]")) post("/api/queue/add", { uris: [tr.dataset.dir], mode: "play" });
    else if (ev.target.closest("[data-dadd]")) post("/api/queue/add", { uris: [tr.dataset.dir] }).then(() => toast("Ordner angehängt"));
    else if (ev.target.closest("[data-dpl]")) pickPlaylist([tr.dataset.dir]);
    else { lib.path = tr.dataset.dir; renderLibrary(); }
  };
  body.ondblclick = null;
  if (songs.length) bindSongTable($("#folder-songs"), songs.map((s) => s.uri));
}

/* =========================================================== Wiedergabelisten (gespeichert) */
async function renderPlaylists(body, crumbs) {
  body.ondblclick = null;
  if (lib.playlist) {
    const name = lib.playlist;
    crumbs.innerHTML = `<a data-back>Alle Wiedergabelisten</a> › ${esc(name)}`;
    crumbs.querySelector("[data-back]").onclick = () => { lib.playlist = null; renderLibrary(); };
    const tracks = await api("/api/playlist?name=" + enc(name));
    const total = tracks.reduce((a, t) => a + (t.duration || 0), 0);
    body.innerHTML = `<div class="pl-head">${ICON("list")}<div><h2>${esc(name)}</h2>
        <div class="sub">${tracks.length} Einträge${total ? " · " + fmt(total) : ""}</div></div>
        <div class="acts">
          <button class="btn primary" data-pl-act="play">${ICON("play")}Abspielen</button>
          <button class="btn" data-pl-act="append">${ICON("plus")}Anhängen</button>
          <button class="btn" data-pl-act="rename">Umbenennen</button>
          <button class="btn" data-pl-act="delete">Löschen</button>
        </div></div>
      ${tracks.length ? `<table class="grid"><thead><tr><th class="num">Nr.</th><th>Titel</th><th class="hide-m">Interpret</th>
        <th class="dur">Länge</th><th class="act"></th></tr></thead><tbody>
        ${tracks.map((t) => `<tr data-pos="${t.pos}"><td class="num">${t.pos + 1}</td><td title="${esc(t.name)}">${esc(t.name)}</td>
          <td class="hide-m">${esc(t.artist)}</td><td class="dur">${t.duration ? fmt(t.duration) : ""}</td>
          <td class="act"><button class="rowbtn" data-t="play" title="Ab hier abspielen">${ICON("play")}</button><button class="rowbtn" data-t="remove" title="Aus der Liste entfernen">${ICON("x")}</button></td></tr>`).join("")}
        </tbody></table>` : '<div class="empty">Diese Wiedergabeliste ist leer.</div>'}`;
    body.onclick = async (ev) => {
      const act = ev.target.closest("[data-pl-act]");
      if (act) {
        const a = act.dataset.plAct;
        if (a === "play") await post("/api/playlist/play", { name });
        else if (a === "append") { await post("/api/playlist/append", { name }); toast("An die aktuelle Wiedergabeliste angehängt"); }
        else if (a === "rename") {
          const nn = prompt("Neuer Name der Wiedergabeliste:", name);
          if (nn && nn.trim() && nn.trim() !== name) { await post("/api/playlist/rename", { name, new_name: nn.trim() }); lib.playlist = nn.trim(); renderLibrary(); }
        } else if (a === "delete" && confirm(`Wiedergabeliste „${name}“ löschen?`)) {
          await post("/api/playlist/delete", { name }); lib.playlist = null; renderLibrary();
        }
        return;
      }
      const btn = ev.target.closest("[data-t]"), tr = ev.target.closest("tr[data-pos]");
      if (!btn || !tr) return;
      if (btn.dataset.t === "play") await post("/api/playlist/play", { name, start: +tr.dataset.pos });
      else { await post("/api/playlist/remove_track", { name, pos: +tr.dataset.pos }); renderLibrary(); }
    };
    body.ondblclick = (ev) => {
      const tr = ev.target.closest("tr[data-pos]");
      if (tr) post("/api/playlist/play", { name, start: +tr.dataset.pos });
    };
    return;
  }
  crumbs.innerHTML = "";
  const lists = await api("/api/playlists");
  if (!lists.length) {
    body.innerHTML = '<div class="empty">Noch keine Wiedergabelisten.<br>Speichere die aktuelle Wiedergabeliste über „Speichern“ oder füge Titel mit dem Listen-Symbol hinzu.</div>';
    body.onclick = null;
    return;
  }
  body.innerHTML = `<table class="grid"><thead><tr><th class="ico"></th><th>Wiedergabeliste</th><th class="hide-m" style="width:160px">Geändert</th><th class="act"></th></tr></thead><tbody>
    ${lists.map((p) => `<tr data-name="${esc(p.name)}"><td class="ico">${ICON("list")}</td><td>${esc(p.name)}</td>
      <td class="hide-m">${p.modified ? esc(new Date(p.modified).toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" })) : ""}</td>
      <td class="act"><button class="rowbtn" data-p="play" title="Abspielen">${ICON("play")}</button><button class="rowbtn" data-p="delete" title="Löschen">${ICON("x")}</button></td></tr>`).join("")}
    </tbody></table>`;
  body.onclick = async (ev) => {
    const tr = ev.target.closest("tr[data-name]");
    if (!tr) return;
    const name = tr.dataset.name, btn = ev.target.closest("[data-p]");
    if (btn && btn.dataset.p === "play") await post("/api/playlist/play", { name });
    else if (btn && btn.dataset.p === "delete") {
      if (confirm(`Wiedergabeliste „${name}“ löschen?`)) { await post("/api/playlist/delete", { name }); renderLibrary(); }
    } else { lib.playlist = name; renderLibrary(); }
  };
}

/* Auswahl, zu welcher gespeicherten Liste etwas hinzugefügt wird */
let pickUris = [], pickStations = [];
async function pickPlaylist(uris, stations = []) {
  pickUris = uris;
  pickStations = stations;  // Sendername/Logo für Radio-Einträge
  let lists = [];
  try { lists = await api("/api/playlists"); } catch (e) { return; }
  $("#pl-pick-list").innerHTML = lists.length
    ? lists.map((p) => `<button type="button" data-name="${esc(p.name)}">${ICON("list")}${esc(p.name)}</button>`).join("")
    : '<p class="hint">Noch keine Wiedergabelisten vorhanden.</p>';
  $("#pl-pick-new").value = "";
  $("#pl-pick").hidden = false;
}
async function addToPlaylist(name) {
  await post("/api/playlist/add", { name, uris: pickUris, stations: pickStations });
  $("#pl-pick").hidden = true;
  toast(`Zu „${name}“ hinzugefügt`);
}
$("#pl-pick-list").addEventListener("click", (ev) => {
  const b = ev.target.closest("button[data-name]");
  if (b) addToPlaylist(b.dataset.name);
});
$("#pl-pick-create").onclick = () => {
  const name = $("#pl-pick-new").value.trim();
  if (!name) { $("#pl-pick-new").focus(); return; }
  addToPlaylist(name);
};
$("#pl-pick-new").addEventListener("keydown", (ev) => { if (ev.key === "Enter") $("#pl-pick-create").click(); });
$("#pl-pick-cancel").onclick = () => { $("#pl-pick").hidden = true; };

$("#q-save").onclick = async () => {
  if (!queueItems.length) { toast("Die aktuelle Wiedergabeliste ist leer."); return; }
  const name = (prompt("Aktuelle Wiedergabeliste speichern unter:") || "").trim();
  if (!name) return;
  try {
    await api("/api/playlist/save", { body: { name }, quiet: true });
  } catch (e) {
    if (!/gibt es schon/.test(e.message)) { toast(e.message, true); return; }
    if (!confirm(e.message + ". Überschreiben?")) return;
    await post("/api/playlist/save", { name, overwrite: true });
  }
  toast(`Als „${name}“ gespeichert`);
};

/* =========================================================== Radio */
const radio = { tab: "favorites", q: "", tag: "", country: null, list: [] };

segTabs($("#radio-tabs"), (tab) => { radio.tab = tab; radio.tag = ""; radio.q = ""; $("#radio-search").value = ""; renderRadio(); });
$("#radio-search").addEventListener("input", debounce((ev) => { radio.q = ev.target.value.trim(); renderRadio(); }, 400));
$("#radio-country").addEventListener("change", (ev) => { radio.country = ev.target.value; renderRadio(); });

let countriesLoaded = false;
async function loadCountries() {
  if (countriesLoaded) return;
  try {
    const list = await api("/api/radio/countries", { quiet: true });
    const opts = list.map((c) => `<option value="${esc(c.code)}">${esc(c.name)} (${c.count})</option>`).join("");
    $("#radio-country").insertAdjacentHTML("beforeend", opts);
    $("#set-country").insertAdjacentHTML("beforeend", opts);
    countriesLoaded = true;
    if (radio.country === null && settings) radio.country = settings.radio_country || "";
    $("#radio-country").value = radio.country || "";
    if (settings) $("#set-country").value = settings.radio_country || "";
  } catch (e) { /* offline */ }
}

const favs = () => (settings && settings.radio_favorites) || [];
const isFav = (st) => favs().some((f) => f.uuid === st.uuid);

const renderRadio = loading(loadRadio);
async function loadRadio() {
  const body = $("#radio-body"), crumbs = $("#radio-crumbs");
  if (!settings) await loadSettings(true);
  loadCountries();
  if (radio.country === null) radio.country = settings.radio_country || "";
  const country = radio.country || "";
  if (radio.tab === "recordings" && radio.q.length < 2) { crumbs.textContent = ""; return renderRecordings(body); }
  try {
    if (radio.q.length >= 2) {
      crumbs.textContent = `Suche nach „${radio.q}“`;
      radio.list = await api(`/api/radio/search?q=${enc(radio.q)}&country=${enc(country)}&limit=100`);
    } else if (radio.tab === "favorites") {
      crumbs.textContent = "";
      radio.list = favs();
      if (!radio.list.length) {
        body.innerHTML = '<div class="empty">Noch keine Favoriten. Markiere Sender mit dem Stern.</div>';
        return;
      }
    } else if (radio.tab === "top") {
      crumbs.textContent = "Meistgehörte Sender" + (country ? " · " + ($("#radio-country").selectedOptions[0] || {}).textContent : "");
      radio.list = await api(`/api/radio/search?country=${enc(country)}&limit=100`);
    } else if (radio.tab === "genres" && !radio.tag) {
      crumbs.textContent = "Genre wählen";
      const tags = await api("/api/radio/tags");
      body.innerHTML = `<div class="tags">${tags.map((t) => `<button class="tag" data-tag="${esc(t.name)}">${esc(t.name)} <small>${t.count}</small></button>`).join("")}</div>`;
      body.onclick = (ev) => { const b = ev.target.closest("[data-tag]"); if (b) { radio.tag = b.dataset.tag; renderRadio(); } };
      return;
    } else {
      crumbs.innerHTML = `<a data-back>Genres</a> › ${esc(radio.tag)}`;
      crumbs.querySelector("[data-back]").onclick = () => { radio.tag = ""; renderRadio(); };
      radio.list = await api(`/api/radio/search?tag=${enc(radio.tag)}&country=${enc(country)}&limit=100`);
    }
  } catch (e) {
    body.innerHTML = '<div class="empty">Radio-Verzeichnis nicht erreichbar. Besteht eine Internetverbindung?</div>';
    return;
  }
  body.innerHTML = radio.list.length ? `<table class="grid"><thead><tr><th class="ico"></th><th>Sender</th>
      <th class="hide-m">Land</th><th class="hide-m" style="width:120px">Format</th><th class="act act4"></th></tr></thead><tbody>
    ${radio.list.map((st, i) => `<tr data-i="${i}">
      <td class="ico">${st.favicon ? `<img loading="lazy" referrerpolicy="no-referrer" src="${esc(st.favicon)}" alt="" onerror="this.outerHTML='<svg><use href=&quot;#i-radio&quot;/></svg>'">` : ICON("radio")}</td>
      <td title="${esc(st.name)}">${esc(st.name)}</td>
      <td class="hide-m">${esc(st.country || st.countrycode || "")}</td>
      <td class="hide-m">${esc([st.codec, st.bitrate ? st.bitrate + " kbit/s" : ""].filter(Boolean).join(" · "))}</td>
      <td class="act act4"><button class="rowbtn rec-btn" data-rec title="Aufnehmen …">${ICON("rec")}</button><button class="rowbtn ${isFav(st) ? "fav" : ""}" data-fav title="Favorit">${ICON("star")}</button><button class="rowbtn" data-pl title="Zu einer gespeicherten Wiedergabeliste …">${ICON("list")}</button><button class="rowbtn" data-play title="Abspielen">${ICON("play")}</button></td>
    </tr>`).join("")}</tbody></table>` : '<div class="empty">Keine Sender gefunden.</div>';
  body.onclick = async (ev) => {
    const tr = ev.target.closest("tr[data-i]");
    if (!tr) return;
    const st = radio.list[+tr.dataset.i];
    if (ev.target.closest("[data-fav]")) {
      settings.radio_favorites = await post("/api/radio/favorites", Object.assign({}, st, { favorite: !isFav(st) }));
      if (radio.tab === "favorites" && !radio.q) renderRadio();
      else ev.target.closest("[data-fav]").classList.toggle("fav", isFav(st));
    } else if (ev.target.closest("[data-rec]")) {
      recPick = st;
      radio.q = ""; $("#radio-search").value = "";
      $$("#radio-tabs button").forEach((b) => b.classList.toggle("on", b.dataset.tab === "recordings"));
      radio.tab = "recordings";
      renderRadio();
    } else if (ev.target.closest("[data-pl]")) {
      pickPlaylist([st.url], [st]);
    } else if (ev.target.closest("[data-play]")) {
      playStation(st);
    }
  };
  body.ondblclick = (ev) => { const tr = ev.target.closest("tr[data-i]"); if (tr) playStation(radio.list[+tr.dataset.i]); };
}

/* ---------------------------------------------------------- Radio-Aufnahmen */
const REC_MINUTES = [15, 30, 60, 90, 120, 180, 240, 360];
const REC_STATE = { connecting: "verbindet …", recording: "nimmt auf", reconnecting: "Verbindung unterbrochen – neuer Versuch …" };
let recPick = null;     // Sender aus der Liste („Aufnehmen …“)
let recData = null;     // GET /api/recordings
let recTimer = null;
const fmtMin = (m) => m >= 60 ? (m % 60 ? (m / 60).toLocaleString("de-DE") : m / 60) + " h" : m + " min";
const fmtMB = (b) => (b / 1048576).toLocaleString("de-DE", { maximumFractionDigits: b < 10485760 ? 1 : 0 }) + " MB";
const hhmm = (ts) => { const d = new Date(ts * 1000); return d.getHours() + ":" + String(d.getMinutes()).padStart(2, "0"); };

// Sender zur Auswahl: aus der Liste gewaehlter, gerade laufender, Favoriten (ohne doppelte)
function recStations() {
  const out = [], seen = new Set();
  const add = (st) => { if (st && st.url && !seen.has(st.url)) { seen.add(st.url); out.push(st); } };
  add(recPick);
  const n = (S && S.now) || {};
  if (n.kind === "radio" && n.uri) add({ url: n.uri, name: (n.extra || "").split(" · ")[0] || n.uri });
  favs().forEach(add);
  return out;
}

async function renderRecordings(body) {
  clearTimeout(recTimer);
  try { recData = await api("/api/recordings", { quiet: true }); } catch (e) { recData = recData || { plans: [], files: [], active: [] }; }
  if (radio.tab !== "recordings" || document.body.dataset.view !== "radio" || radio.q.length >= 2) return;
  const stations = recStations();
  const keep = body.querySelector("#rec-form") ? {
    st: $("#rec-station").value, when: $("#rec-when").value, time: $("#rec-time").value, min: $("#rec-min").value,
    days: $$("#rec-days button.on").map((b) => +b.dataset.d) } : null;
  const active = recData.active || [], plans = recData.plans || [], files = recData.files || [];
  const last = recData.last;
  body.innerHTML = `<div class="rec-view">
    <form class="alarm-form rec-form" id="rec-form" autocomplete="off">
      <label class="field">Sender<select id="rec-station">${stations.length ? stations.map((st, i) => `<option value="${i}">${esc(st.name || st.url)}</option>`).join("")
        : '<option value="">– keine Favoriten –</option>'}</select></label>
      <label class="field">Dauer<select id="rec-min">${REC_MINUTES.map((m) => `<option value="${m}"${m === 60 ? " selected" : ""}>${fmtMin(m)}</option>`).join("")}</select></label>
      <label class="field">Start<select id="rec-when"><option value="now">Sofort</option><option value="time">Zu einer Uhrzeit</option></select></label>
      <label class="field rec-at">Uhrzeit<input type="time" id="rec-time" value="20:00"></label>
      <div class="field rec-at rec-days-field">Tage <small class="hint">(keiner = einmalig)</small><div class="days" id="rec-days">${DAY_NAMES.map((d, i) => `<button type="button" data-d="${i}">${d}</button>`).join("")}</div></div>
      <div class="alarm-buttons"><button type="submit" class="btn primary" id="rec-go"${stations.length ? "" : " disabled"}>${ICON("rec")} Aufnahme starten</button></div>
    </form>
    ${stations.length ? "" : '<p class="hint">Zur Auswahl stehen deine Favoriten und der laufende Sender. Andere Sender nimmst du über den Knopf ● in „Beliebt“, „Genres“ oder der Suche auf.</p>'}
    ${last && last.error && Date.now() / 1000 - last.at < 3600 ? `<p class="rec-msg err">Aufnahme „${esc(last.name)}“: ${esc(last.error)}</p>` : ""}
    <h4 class="subhead">Läuft gerade</h4>
    ${active.length ? `<div class="alarm-list">${active.map((r) => `<div class="alarm rec-item" data-id="${esc(r.id)}">
        <span class="rec-dot${r.state === "recording" ? "" : " wait"}"></span>
        <span class="al-info"><b>${esc(r.name)}</b><small>${esc(REC_STATE[r.state] || r.state)} · seit ${hhmm(r.started)} bis ${hhmm(r.until)} · ${fmtMB(r.bytes)}${r.reconnects ? " · " + r.reconnects + "× neu verbunden" : ""}</small></span>
        <button type="button" class="mini" data-rec-stop>Beenden</button></div>`).join("")}</div>` : '<p class="hint">Keine Aufnahme.</p>'}
    <h4 class="subhead">Geplant</h4>
    ${plans.length ? `<div class="alarm-list">${plans.map((p) => `<div class="alarm${p.enabled ? "" : " off"}" data-id="${esc(p.id)}">
        <label class="switch" title="Ein/aus"><input type="checkbox" data-plan="toggle"${p.enabled ? " checked" : ""}></label>
        <b class="al-time">${esc(p.time)}</b>
        <span class="al-info">${esc(alarmDays(p))} · ${esc(p.station.name || "Webradio")}<small>${fmtMin(p.minutes)}</small></span>
        <button type="button" class="mini" data-plan="delete" title="Löschen">${ICON("x")}</button></div>`).join("")}</div>` : '<p class="hint">Nichts geplant.</p>'}
    <h4 class="subhead">Aufnahmen <small class="hint">(in der Bibliothek unter Lokal › Radioaufnahmen)</small></h4>
    ${files.length ? `<table class="grid"><tbody>${files.map((f, i) => `<tr data-f="${i}">
        <td title="${esc(f.name)}">${esc(f.name)}</td><td class="hide-m" style="width:90px">${fmtMB(f.size)}</td>
        <td class="act act3"><button class="rowbtn" data-fdel title="Löschen">${ICON("trash")}</button><button class="rowbtn" data-fadd title="An die Wiedergabeliste anhängen">${ICON("plus")}</button><button class="rowbtn" data-fplay title="Abspielen">${ICON("play")}</button></td></tr>`).join("")}</tbody></table>`
      : '<p class="hint">Noch keine Aufnahmen.</p>'}
    <p class="hint">Die Aufnahme speichert den Stream so, wie der Sender ihn schickt (meist MP3 oder AAC), über eine eigene Verbindung – die Wiedergabe läuft ungestört weiter. Bricht die Verbindung ab, setzt sie bis zum Ende der Zeit wieder ein.</p>
  </div>`;
  const showAt = () => $$(".rec-at").forEach((el) => { el.hidden = $("#rec-when").value !== "time"; });
  if (keep) {
    if (keep.st && keep.st < stations.length) $("#rec-station").value = keep.st;
    $("#rec-when").value = keep.when; $("#rec-time").value = keep.time; $("#rec-min").value = keep.min;
    $$("#rec-days button").forEach((b) => b.classList.toggle("on", keep.days.includes(+b.dataset.d)));
  }
  showAt();
  $("#rec-when").onchange = showAt;
  $("#rec-days").onclick = (ev) => { const b = ev.target.closest("button"); if (b) b.classList.toggle("on"); };
  $("#rec-form").onsubmit = async (ev) => {
    ev.preventDefault();
    const st = stations[+$("#rec-station").value];
    if (!st) return;
    const station = { url: st.url, name: st.name, uuid: st.uuid || "", favicon: st.favicon || "", codec: st.codec || "" };
    const minutes = +$("#rec-min").value;
    try {
      if ($("#rec-when").value === "now") {
        await post("/api/recordings/start", { station, minutes });
        toast("Aufnahme läuft: " + st.name);
      } else {
        const days = $$("#rec-days button.on").map((b) => +b.dataset.d);
        await post("/api/recordings/save", { station, minutes, time: $("#rec-time").value, days });
        toast("Aufnahme geplant: " + st.name + " um " + $("#rec-time").value);
        $("#rec-when").value = "now";
      }
      recPick = null;
      renderRecordings(body);
    } catch (e) { /* Meldung kam schon */ }
  };
  body.onclick = async (ev) => {
    const item = ev.target.closest("[data-id]"), row = ev.target.closest("tr[data-f]");
    try {
      if (ev.target.closest("[data-rec-stop]")) {
        await post("/api/recordings/stop", { id: item.dataset.id });
        setTimeout(() => renderRecordings(body), 500);
      } else if (ev.target.closest("[data-plan]")) {
        const act = ev.target.closest("[data-plan]").dataset.plan;
        if (act === "delete" && !confirm("Geplante Aufnahme löschen?")) return;
        await post("/api/recordings/" + act, { id: item.dataset.id });
        renderRecordings(body);
      } else if (row) {
        const f = files[+row.dataset.f];
        if (ev.target.closest("[data-fplay]")) post("/api/queue/add", { uris: [f.uri], mode: "play" });
        else if (ev.target.closest("[data-fadd]")) { await post("/api/queue/add", { uris: [f.uri] }); toast("Angehängt: " + f.name); }
        else if (ev.target.closest("[data-fdel]")) {
          if (!confirm(`Aufnahme „${f.name}“ löschen?`)) return;
          await post("/api/recordings/delete-file", { uri: f.uri });
          renderRecordings(body);
        }
      }
    } catch (e) { /* Meldung kam schon */ }
  };
  body.ondblclick = null;
  // Groesse und Zustand laufender Aufnahmen auffrischen
  if (active.length) recTimer = setTimeout(function again() {
    if (body.querySelector("#rec-form") && body.querySelector("#rec-form").contains(document.activeElement)) recTimer = setTimeout(again, 5000);
    else renderRecordings(body);
  }, 5000);
}

// Aufnahme gestartet/beendet (Zustand ueber den WebSocket): offenen Reiter „Aufnahmen“ auffrischen
let recKey = null;
function recStateChanged() {
  const r = (S && S.recording) || {};
  const key = JSON.stringify([(r.active || []).map((a) => a.id + a.state), r.last && r.last.at, r.next && r.next.at]);
  if (key === recKey) return;
  const first = recKey === null;
  recKey = key;
  if (!first && radio.tab === "recordings" && document.body.dataset.view === "radio" && radio.q.length < 2) renderRecordings($("#radio-body"));
}

function playStation(st) {
  post("/api/radio/play", st).then(() => toast("Sender: " + st.name));
}

/* =========================================================== CD */
const CD_STATUS = {
  none: "Kein CD-Laufwerk gefunden.",
  empty: "Keine CD eingelegt.",
  open: "Die Laufwerksschublade ist offen.",
  busy: "Laufwerk liest die CD…",
  unknown: "Laufwerksstatus unbekannt.",
};

let ripInfo = null;    // Ziele/Platzbedarf fuers Rippen (GET /api/cd/rip)
let lastRipKey = null;

function renderCD() {
  if (!S) return;
  const cd = S.cd || {};
  const has = cd.present && cd.audio;
  $("#cd-title").textContent = has ? cd.album || "Audio-CD" : "Audio-CD";
  $("#cd-artist").textContent = has ? cd.artist || "" : "";
  let status = CD_STATUS[cd.status] || "";
  if (cd.present && !cd.audio) status = "Die eingelegte Disc enthält keine Audiotitel.";
  if (has) {
    const total = (cd.tracks || []).reduce((a, t) => a + t.duration, 0);
    status = `${cd.tracks.length} Titel · ${fmt(total)}` +
      (cd.lookup === "pending" ? " · Titel werden bei MusicBrainz gesucht…" : cd.lookup === "unknown" ? " · CD ist bei MusicBrainz nicht bekannt" :
        cd.lookup === "offline" ? " · MusicBrainz gerade nicht erreichbar, wird regelmäßig erneut versucht" : "") +
      (cd.date ? " · " + cd.date : "");
  }
  $("#cd-status").textContent = status;
  if (has && cd.lookup === "unknown" && cd.submit_url) {
    $("#cd-status").insertAdjacentHTML("beforeend",
      ` · <a href="${esc(cd.submit_url)}" target="_blank" rel="noopener">Bei MusicBrainz eintragen</a>`);
  }
  const ripping = !!(S.rip && S.rip.state === "running");
  $("#cd-play").disabled = !has || ripping;
  $("#cd-eject").disabled = !cd.available || ripping;
  const ripKey = [cd.disc_id || "", cd.lookup || "", (S.media || []).map((m) => m.dir).join(","), S.rip ? S.rip.state : ""].join("|");
  if (ripKey !== lastRipKey) { lastRipKey = ripKey; loadRipInfo(); } else renderRip();
  const img = $("#cd-art");
  if (has && cd.art) {
    if (img.getAttribute("src") !== cd.art) img.src = cd.art;
    img.hidden = false; $("#cd-art-fallback").style.display = "none";
  } else {
    img.hidden = true; $("#cd-art-fallback").style.display = "";
  }
  if (settings) $("#cd-autoplay").checked = !!settings.cd_autoplay;
  const body = $("#cd-body");
  const key = has ? cd.disc_id + cd.lookup + (cd.album || "") : "none";
  if (body.dataset.key === key) return;
  body.dataset.key = key;
  body.innerHTML = has ? `<table class="grid"><thead><tr><th class="num">Nr.</th><th>Titel</th><th class="hide-m">Interpret</th><th class="dur">Länge</th><th class="act"></th></tr></thead><tbody>
    ${cd.tracks.map((t) => `<tr data-track="${t.number}"><td class="num">${t.number}</td><td>${esc(t.title || "Titel " + t.number)}</td>
      <td class="hide-m">${esc(t.artist || cd.artist || "")}</td><td class="dur">${fmt(t.duration)}</td>
      <td class="act"><button class="rowbtn" title="Ab hier abspielen">${ICON("play")}</button></td></tr>`).join("")}
    </tbody></table>` : `<div class="empty">${esc(status)}</div>`;
}

$("#cd-body").addEventListener("click", (ev) => {
  const tr = ev.target.closest("tr[data-track]");
  if (tr && ev.target.closest(".rowbtn")) post("/api/cd/play", { track: +tr.dataset.track });
});
$("#cd-body").addEventListener("dblclick", (ev) => {
  const tr = ev.target.closest("tr[data-track]");
  if (tr) post("/api/cd/play", { track: +tr.dataset.track });
});
$("#cd-play").onclick = () => post("/api/cd/play", { track: 1 });
$("#cd-eject").onclick = () => post("/api/cd/eject");
/* CD rippen */
async function loadRipInfo() {
  try { ripInfo = await api("/api/cd/rip"); } catch (e) { ripInfo = null; }
  renderRip();
}
const gb = (b) => (b / 2 ** 30).toLocaleString("de-DE", { maximumFractionDigits: 1 }) + " GB";
function fmtEta(sec) {
  if (sec == null) return "";
  if (sec < 60) return " · noch unter einer Minute";
  return ` · noch etwa ${Math.round(sec / 60)} Min.`;
}
function renderRip() {
  const cd = (S && S.cd) || {};
  const job = S && S.rip;
  const has = cd.present && cd.audio;
  const running = !!(job && job.state === "running");
  $("#cd-rip").hidden = !has && !job;
  $("#rip-form").hidden = running || !has;
  $("#rip-run").hidden = !running;
  const note = $("#rip-note");
  note.className = "rip-note";
  if (running) {
    const pct = Math.floor((job.progress || 0) * 100);
    $("#rip-bar").style.width = pct + "%";
    note.textContent = job.track ? `Titel ${job.track} von ${job.tracks}: ${job.title} · ${pct} %${fmtEta(job.eta)}` : "Wird vorbereitet …";
  } else if (job && job.state === "done") {
    note.classList.add(job.warning ? "err" : "ok");
    note.textContent = (job.warning ? job.warning + " " : "") +
      `Fertig: „${job.album}“ liegt auf „${job.target}“ unter ${job.folder}.`;
  } else if (job && job.state === "error") {
    note.classList.add("err");
    note.textContent = "Rippen fehlgeschlagen: " + job.error;
  } else if (job && job.state === "cancelled") {
    note.textContent = "Abgebrochen – angefangene Dateien wurden gelöscht.";
  } else note.textContent = "";
  if (!has || running || !ripInfo) return;
  if (!job || job.disc_id !== cd.disc_id) {
    note.className = "rip-note";
    note.textContent = cd.lookup === "pending" ? "Warte auf Titel und Cover von MusicBrainz …"
      : `Etwa ${gb(ripInfo.need)} · verlustfrei mit Fehlerkorrektur` +
        (cd.lookup === "found" ? ", mit Titeln und Cover von MusicBrainz"
          : cd.lookup === "offline" ? " – Achtung: MusicBrainz ist gerade nicht erreichbar, jetzt gerippt " +
            "bekämen die Dateien nur „Titel 1, 2 …“. Besser ein paar Minuten warten."
          : cd.lookup === "off" ? ", ohne Titelangaben (Online-Metadaten sind abgeschaltet)"
          : ", ohne Titelangaben (CD ist bei MusicBrainz unbekannt)");
  }
  const sel = $("#rip-target");
  const optKey = ripInfo.targets.map((t) => t.id + t.free).join("|");
  if (sel.dataset.key !== optKey) {
    const keep = sel.value || ripInfo.target;
    sel.dataset.key = optKey;
    sel.innerHTML = ripInfo.targets.map((t) =>
      `<option value="${esc(t.id)}"${t.free < ripInfo.need ? " disabled" : ""}>${esc(t.label)} (frei: ${gb(t.free)})</option>`).join("");
    if (ripInfo.targets.some((t) => t.id === keep)) sel.value = keep;
  }
  if (!sel.dataset.touched) $("#rip-eject").checked = !!ripInfo.eject;
  $("#rip-start").disabled = cd.lookup === "pending" || !ripInfo.targets.length;
}
$("#rip-target").onchange = () => { $("#rip-target").dataset.touched = "1"; };
$("#rip-eject").onchange = () => { $("#rip-target").dataset.touched = "1"; };
$("#rip-start").onclick = async () => {
  try {
    ripInfo = await post("/api/cd/rip", { target: $("#rip-target").value, eject: $("#rip-eject").checked });
    toast("CD wird gerippt …");
  } catch (e) { /* Meldung kam schon */ }
};
$("#rip-cancel").onclick = async () => {
  if (!confirm("Rippen abbrechen? Bereits gelesene Titel werden verworfen.")) return;
  ripInfo = await post("/api/cd/rip/cancel");
};

$("#cd-autoplay").onchange = async (ev) => {
  const res = await post("/api/settings", { cd_autoplay: ev.target.checked });
  settings = res.settings;
  toast(ev.target.checked ? "CDs werden beim Einlegen automatisch abgespielt" : "Automatisches Abspielen aus");
};

/* =========================================================== Optionen */
const KIND_TXT = { usb: "USB", hdmi: "HDMI", analog: "Analog", i2s: "DAC", net: "Netz", other: "ALSA" };

let settingsTab = "out";
segTabs($("#set-tabs"), (tab) => {
  $$("#settings-form fieldset").forEach((f) => { f.hidden = f.dataset.pane !== tab; });
  // Hilfe, Info und Netzwerk haben nichts zu uebernehmen (Netzwerk wirkt sofort)
  $("#settings-form .dlg-buttons").hidden = tab === "help" || tab === "about" || tab === "net";
  settingsTab = tab;
  if (tab === "net") loadNetwork();
  if (tab === "help" && S) $$(".help-name").forEach((el) => { el.textContent = "„" + S.device_name + "“"; });
});

async function loadSettings(silent = false) {
  let res;
  try { res = await api("/api/settings", { quiet: silent }); } catch (e) { return; }
  settings = res.settings;
  settingsRes = res;
  if (silent) return;
  fillSettings(res);
}
let settingsRes = null;

function renderSysInfo(sy) {
  const row = (label, main, ...sub) => main ? `<dt>${label}</dt><dd>${esc(main)}${sub.filter(Boolean).length
    ? `<small>${sub.filter(Boolean).map(esc).join(" · ")}</small>` : ""}</dd>` : "";
  const b = sy.board || {}, c = sy.cpu || {}, r = sy.ram || {}, d = sy.disk || {}, o = sy.os || {}, a = sy.battery || {};
  $("#sys-info").innerHTML = !sy.os ? "<dd>Nicht ermittelbar</dd>" : [
    row("Board", b.name, b.detail),
    row("Prozessor", c.name, c.detail),
    row("Arbeitsspeicher", r.name, r.detail),
    row("RAM-Module", (sy.memory || {}).name, (sy.memory || {}).detail, (sy.memory || {}).modules),
    row("Bootlaufwerk", d.name, d.detail, d.device, d.fstype, d.usage),
    row("Akku", a.name, a.health, a.model, a.cycles),
    row("Betriebssystem", o.name, o.boot ? `Start per ${o.boot}` : ""),
    row("Version", o.version),
    row("Architektur", o.bits, o.arch),
    row("Kernel", o.kernel),
    row("Gerätename", sy.hostname, sy.uptime ? `läuft seit ${sy.uptime}` : ""),
  ].join("");
}

async function powerAction(mode) {
  const name = S && S.device_name ? `„${S.device_name}“` : "das Gerät";
  const q = mode === "reboot" ? `${name} jetzt neu starten? Die Oberfläche ist danach etwa eine Minute nicht erreichbar.`
    : `${name} jetzt herunterfahren? Danach ist es nicht mehr erreichbar, bis du es aus- und wieder einschaltest.`;
  if (!confirm(q)) return;
  await post("/api/system/power", { mode });
  toast(mode === "reboot" ? "Startet neu …" : "Fährt herunter …");
}
$("#power-reboot").onclick = () => powerAction("reboot");
$("#power-off").onclick = () => powerAction("poweroff");

/* Equalizer: die Regler wirken sofort (ohne „Speichern“), Ein/Aus gehört zu den übrigen Einstellungen */
const EQ_PRESETS = {
  flat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  bass: [6, 5, 4, 2, 0, 0, 0, 0, 0, 0],
  treble: [0, 0, 0, 0, 0, 0, 2, 4, 5, 6],
  loud: [6, 4, 2, 0, -1, -1, 0, 2, 4, 5],
  voice: [-4, -3, -1, 0, 2, 3, 3, 2, 0, -2],
  lessbass: [-6, -5, -3, -1, 0, 0, 0, 0, 0, 0],
};
let eqInfo = { available: false, active: false, bands: [] };
const fmtDb = (v) => (v > 0 ? "+" : v < 0 ? "\u2212" : "") + Math.abs(v);

function renderEq(res) {
  eqInfo = res.eq || eqInfo;
  const bands = res.settings.eq_bands || EQ_PRESETS.flat;
  $("#eq-bands").innerHTML = eqInfo.bands.map((label, i) => `<label class="eq-band">
    <span>${esc(label)}</span><input type="range" min="-12" max="12" step="1" value="${bands[i]}" data-band="${i}"><output>${fmtDb(bands[i])} dB</output></label>`).join("");
  const preset = Object.keys(EQ_PRESETS).find((k) => EQ_PRESETS[k].every((v, i) => v === bands[i]));
  $("#eq-preset").value = preset || "";
  updateEq();
}

function updateEq() {
  const f = $("#settings-form");
  const bp = f.elements.bitperfect.checked, on = f.elements.eq_enabled.checked;
  f.elements.eq_enabled.disabled = !eqInfo.available;
  $("#eq-box").hidden = !eqInfo.available || !on || bp;
  $("#eq-note").textContent = !eqInfo.available
    ? "Der Equalizer braucht die Pakete libasound2-plugin-equal und caps, install.sh bringt beide mit. Nach einem Update mit install.sh steht er hier bereit."
    : bp ? "Bei „Bit-perfekt“ geht der Ton unverändert an das Gerät, darum ohne Equalizer."
    : on && settings.eq_enabled && !eqInfo.active ? "Der Equalizer ist gerade nicht aktiv – das Gerät war beim Start belegt oder wird nicht unterstützt."
    : "Gilt für alle Quellen, auch AirPlay, Spotify und Bluetooth. Die Regler wirken sofort; Ein- und Ausschalten startet die Wiedergabe kurz neu. Anheben kann bei lauter Musik verzerren – dann lieber die übrigen Bänder etwas absenken.";
}

let eqTimer = null;
const eqValues = () => $$("#eq-bands input").map((r) => +r.value);
function sendEq() {
  clearTimeout(eqTimer);
  eqTimer = setTimeout(() => post("/api/settings", { eq_bands: eqValues() }).then((res) => { settings = res.settings; }).catch(() => {}), 200);
}
$("#eq-bands").addEventListener("input", (ev) => {
  const slider = ev.target.closest("input[data-band]");
  if (!slider) return;
  slider.nextElementSibling.textContent = fmtDb(+slider.value) + " dB";
  $("#eq-preset").value = "";
  sendEq();
});
$("#eq-preset").addEventListener("change", (ev) => {
  const values = EQ_PRESETS[ev.target.value];
  if (!values) return;
  $$("#eq-bands input").forEach((slider, i) => { slider.value = values[i]; slider.nextElementSibling.textContent = fmtDb(values[i]) + " dB"; });
  sendEq();
});

// Lautsprecher 5.1/7.1 nur anbieten, wenn das gewaehlte Geraet so viele Kanaele hat
let speakerOutputs = { list: [], active: {}, surround: 2 };
function updateSpeakers() {
  const f = $("#settings-form");
  const id = (f.querySelector("input[name=output]:checked") || {}).value || speakerOutputs.active.id;
  const out = speakerOutputs.list.find((o) => o.id === id) || {};
  const ch = out.channels || 0;
  const sel = f.elements.speakers;
  const net = String(id || "").startsWith("upnp:");
  $("#net-box").hidden = !net;
  if (net && $("#net-name").dataset.id !== id) showNetName(out);
  f.elements.bitperfect.disabled = net;
  const bp = f.elements.bitperfect.checked;
  $("#speakers-box").hidden = ch < 6;
  for (const opt of sel.options) opt.disabled = +opt.value > ch;
  sel.disabled = bp;
  if (+sel.value > ch) sel.value = "2";
  const want = +settings.speakers || 2;
  $("#speakers-note").textContent = bp
    ? "Bei „Bit-perfekt“ geht der Ton unverändert an das Gerät, darum ohne Hochmischen. "
    : want > 2 && id === speakerOutputs.active.id && speakerOutputs.surround === 2
      ? "Hochmischen ist gerade nicht aktiv – das Gerät war beim Start belegt oder hat zu wenige Kanäle. "
      : "";
}

function showNetName(out) {
  const input = $("#net-name");
  input.dataset.id = out.id || "";
  input.value = out.label && out.label !== out.name ? out.label : "";
  input.placeholder = out.name || "Name des Geräts";
  $("#net-remove").hidden = out.id === speakerOutputs.active.id;
}

// Nur die Netzwerk-Lautsprecher in der Liste erneuern: nicht gespeicherte Änderungen im Formular bleiben
function showSpeakers(speakers, select) {
  const checked = select || ($("#out-list input:checked") || {}).value || "";
  $$("#out-list input").filter((i) => i.value.startsWith("upnp:")).forEach((i) => i.closest(".out").remove());
  $("#out-list").insertAdjacentHTML("beforeend", speakers.map((o) => outRow(o, "", speakerOutputs.active)).join(""));
  const radios = $$("#out-list input");
  (radios.find((i) => i.value === checked) || radios.find((i) => i.value === (speakerOutputs.active.id || "")) || radios[0]).checked = true;
  speakerOutputs.list = speakerOutputs.list.filter((o) => o.kind !== "net").concat(speakers);
  $("#net-name").dataset.id = "";
  updateSpeakers();
}

function outRow(o, selected, active) {
  return `
    <label class="out"><input type="radio" name="output" value="${esc(o.id)}" ${selected === o.id ? "checked" : ""}>
      <span class="kind ${o.kind}">${o.id ? KIND_TXT[o.kind] || "ALSA" : "Auto"}</span>
      <span>${esc(o.label)} ${o.id && o.id === active.id ? '<span class="cur">· aktiv</span>' : ""}<small>${esc(o.detail)}${o.channels > 2 ? ` · ${o.channels > 8 ? "bis " + o.channels : o.channels} Kanäle` : ""}${o.id ? " · " + esc(o.id) : ""}</small></span>
    </label>`;
}

function fillSettings(res) {
  const f = $("#settings-form");
  const s = res.settings;
  for (const el of f.elements) {
    if (!el.name || el.name === "output") continue;
    if (el.type === "checkbox") el.checked = !!s[el.name];
    else if (el.name in s) el.value = s[el.name] == null ? "" : s[el.name];
  }
  const active = res.active_output || {};
  const outs = [{ id: "", label: "Automatisch wählen", detail: "USB-DAC › I²S-DAC › Analog › HDMI", kind: "other" }].concat(res.outputs);
  $("#out-list").innerHTML = outs.map((o) => outRow(o, s.output || "", active)).join("");
  speakerOutputs = { list: res.outputs, active, surround: res.surround || 2 };
  $("#net-search").disabled = $("#net-add").disabled = !res.net_ready;
  $("#net-name").dataset.id = "";
  if (!res.net_ready) $("#net-msg").textContent = "Netzwerk-Lautsprecher gehen hier noch nicht: Das Kernel-Modul snd-aloop fehlt. Ein Update über den Installer richtet es ein.";
  updateSpeakers();
  renderEq(res);
  const SVC = { mpd: "Player (MPD)", airplay: "AirPlay (shairport-sync)", spotify: "Spotify Connect (librespot)",
    upnp: "UPnP/DLNA (gmediarender)", bluetooth: "Bluetooth (bluez-alsa)" };
  $("#svc-list").innerHTML = res.services.map((d) => {
    const [cls, txt] = !d.available ? ["no", "nicht installiert"] : d.running ? ["ok", "läuft"] : ["off", "aus"];
    return `<div class="svc"><span>${SVC[d.name] || d.name}</span><span class="st ${cls}">${txt}</span></div>`;
  }).join("");
  renderSysInfo(res.system || {});
  renderUpdate();
  $("#about-text").innerHTML = `Klangstation ${esc(res.version)}<br>Wiedergabe: MPD · AirPlay: shairport-sync · Spotify Connect: librespot<br>
    Metadaten: <a href="https://musicbrainz.org" target="_blank" rel="noopener">MusicBrainz</a> &amp; <a href="https://coverartarchive.org" target="_blank" rel="noopener">Cover Art Archive</a> ·
    Radio: <a href="https://www.radio-browser.info" target="_blank" rel="noopener">radio-browser.info</a>`;
  loadCountries().then(() => { $("#set-country").value = s.radio_country || ""; });
  spotifyLogin = !!res.spotify_login;
  renderSpotify();
  btKey = "";
  renderBluetooth();
  renderShares();
  renderAuthState();
  renderToken();
  renderCecStatus(res.cec || {});
}

/* Fernseher: CEC-Zustand und Bildschirm */
function renderCecStatus(cec) {
  const el = $("#cec-status");
  let text = "", warn = false;
  if (settings && !settings.cec_enabled) text = "";
  else if (!cec.available) { text = cec.error || "HDMI-CEC ist nicht verfügbar."; warn = true; }
  else if (cec.tv_responds === false) { text = cec.error; warn = true; }
  else text = `CEC aktiv an ${cec.device} (HDMI-Adresse ${cec.physical_address})` +
    (cec.tv_responds ? ", Fernseher antwortet." : ". Ob der Fernseher reagiert, zeigt sich beim nächsten Abspielen.");
  el.textContent = text;
  el.classList.toggle("warn", warn);
}
$("#tv-show").onclick = () => post("/api/tv/show").then(() => toast("Der Bildschirm am HDMI-Ausgang wird geöffnet …"));

/* Netzwerkfreigaben */
function shareScan(scan) {
  if (!scan) return "";
  const total = scan.total || 0;
  const done = Math.min(scan.done || 0, total);
  const known = total > 0;
  const pct = known ? Math.floor((done / total) * 100) : 0;
  const text = known ? `${done.toLocaleString("de-DE")} von ${total.toLocaleString("de-DE")} Titeln (${pct} %)`
                     : scan.total === 0 ? "Keine Musikdateien gefunden" : "wird gezählt …";
  return `
    <div class="share-scan">
      <div class="scanbar${known ? "" : " busy"}"><i style="width:${known ? pct : 100}%"></i></div>
      <small>Wird eingelesen: ${text}. Abspielen von dieser Freigabe ist bis dahin gesperrt.</small>
    </div>`;
}
function renderShares() {
  const list = (settingsRes && settingsRes.shares) || [];
  $("#share-list").innerHTML = list.map((sh) => `
    <div class="share" data-id="${esc(sh.id)}">
      ${ICON("net")}
      <span><b>${esc(sh.name)}</b><small>${sh.type === "nfs" ? "nfs" : "smb"}://${esc(sh.host)}/${esc(sh.path)}${sh.user ? " · " + esc(sh.user) : ""} –
        ${sh.mounted ? `<span class="ok">${sh.scan ? "eingebunden, wird eingelesen" : "eingebunden"}</span>`
                     : `<span class="err">${esc(sh.error || "nicht eingebunden")}</span>`}</small></span>
      <button type="button" class="mini" data-share="rescan"${sh.scan ? " disabled" : ""}>Neu einlesen</button>
      <button type="button" class="mini" data-share="remove">Entfernen</button>
      ${shareScan(sh.scan)}
    </div>`).join("") || '<p class="hint">Noch keine Freigaben eingerichtet.</p>';
}
function shareFormData() {
  const d = {};
  $$("#share-form [data-f]").forEach((el) => { d[el.dataset.f] = el.value; });
  return d;
}
$("#share-form [data-f='type']").addEventListener("change", (ev) => {
  $$("#share-form .smb-only").forEach((el) => { el.hidden = ev.target.value === "nfs"; });
});
$("#share-add").onclick = async () => {
  const btn = $("#share-add");
  btn.disabled = true; btn.innerHTML = PIE + "Wird eingebunden …";
  try {
    const shares = await post("/api/shares/save", shareFormData());
    settingsRes.shares = shares;
    renderShares();
    const added = shares[shares.length - 1];
    if (added && added.mounted) {
      toast(`„${added.name}“ eingebunden. Die Musik wird jetzt eingelesen.`);
      $$("#share-form [data-f]").forEach((el) => { if (el.tagName === "INPUT") el.value = ""; });
    } else if (added) toast(`„${added.name}“: ${added.error || "nicht eingebunden"}`, true);
  } catch (e) { /* Meldung kam schon */ }
  btn.disabled = false; btn.textContent = "Freigabe einbinden";
};
$("#share-list").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-share]");
  if (!b) return;
  const id = b.closest("[data-id]").dataset.id;
  if (b.dataset.share === "remove" && !confirm("Freigabe entfernen? Die Dateien auf dem Server bleiben unberührt.")) return;
  settingsRes.shares = await post("/api/shares/" + b.dataset.share, { id });
  renderShares();
  if (b.dataset.share === "rescan") toast("Freigabe wird neu eingelesen …");
});

/* Zugangsschutz */
function renderAuthState() {
  const on = authInfo.enabled;
  const el = $("#auth-state");
  el.textContent = on
    ? `Geschützt: ${authInfo.scope === "all" ? "die gesamte Oberfläche" : "Optionen, Bluetooth-Kopplung und Freigaben"}.` +
      (authInfo.local ? " (Du bist direkt am Pi angemeldet.)" : "")
    : "Kein Passwort gesetzt. Jeder im Netzwerk kann Klangstation bedienen und einstellen.";
  el.classList.toggle("on", on);
  $("#auth-scope").value = authInfo.scope || "settings";
  $("#auth-remove").hidden = !on;
  $("#auth-logout").hidden = !on || authInfo.local;
  $("#auth-set").textContent = on ? "Passwort ändern" : "Passwort festlegen";
}
$("#auth-set").onclick = async () => {
  const pw = $("#auth-pw").value, pw2 = $("#auth-pw2").value;
  if (pw.length < 6) { toast("Das Passwort muss mindestens 6 Zeichen haben.", true); return; }
  if (pw !== pw2) { toast("Die Passwörter stimmen nicht überein.", true); return; }
  await post("/api/auth/password", { password: pw, scope: $("#auth-scope").value });
  $("#auth-pw").value = $("#auth-pw2").value = "";
  await refreshAuth(); renderAuthState();
  toast("Passwort gespeichert. Andere Geräte müssen sich neu anmelden.");
};
$("#auth-scope").addEventListener("change", async (ev) => {
  if (!authInfo.enabled) return;  // wird mit dem Passwort gespeichert
  await post("/api/auth/password", { scope: ev.target.value });
  await refreshAuth(); renderAuthState();
  toast("Schutzumfang geändert.");
});
$("#auth-remove").onclick = async () => {
  if (!confirm("Zugangsschutz entfernen? Danach kann jeder im Netzwerk alles einstellen.")) return;
  await post("/api/auth/password", { remove: true });
  await refreshAuth(); renderAuthState();
  toast("Zugangsschutz entfernt.");
};
$("#auth-logout").onclick = async () => {
  await post("/api/auth/logout");
  location.reload();
};

/* Bluetooth: Kopplungsfenster und gekoppelte Geräte (live aus dem Zustand) */
let btKey = "";
/* Spotify: gespeicherte Anmeldung (Gerät steht dann auch unterwegs in der Liste) */
let spotifyLogin = false;
function renderSpotify() {
  const on = settings && settings.spotify_enabled;
  const text = !on ? "" : !settings.spotify_remote
    ? "Nur im Heimnetz auswählbar. Etwa eine halbe Minute nach dem Trennen meldet sich Klangstation vom Spotify-Konto ab."
    : spotifyLogin
      ? "Ein Spotify-Konto ist angemeldet: das, welches dieses Gerät zuletzt ausgewählt hat. Dort steht es auch unterwegs in der Liste."
      : "Noch kein Spotify-Konto angemeldet. Wähle das Gerät einmal im Heimnetz in der Spotify-App aus.";
  $("#sp-login").innerHTML = text && `<p class="hint">${text}</p>`
    + (settings.spotify_remote && spotifyLogin ? '<button type="button" class="btn">Konto abmelden</button>' : "");
}
$("#sp-login").addEventListener("click", async (ev) => {
  const b = ev.target.closest("button");
  if (!b || !confirm("Spotify-Konto abmelden? Läuft gerade Spotify, endet die Wiedergabe. Unterwegs ist das Gerät erst wieder erreichbar, wenn du es im Heimnetz auswählst.")) return;
  b.disabled = true;
  try {
    spotifyLogin = (await post("/api/spotify/logout")).spotify_login;
  } catch (e) { /* Meldung kommt von post */ }
  renderSpotify();
});

function renderBluetooth() {
  const bt = (S && S.bluetooth) || {};
  const box = $("#bt-box");
  const enabled = settings && settings.bluetooth_enabled;
  const key = JSON.stringify([bt, enabled]);
  if (key === btKey) return;
  btKey = key;
  if (!enabled) { box.innerHTML = ""; return; }
  if (!bt.available) {
    box.innerHTML = `<p class="hint">${esc(bt.error || "Bluetooth ist nicht verfügbar.")}</p>`;
    return;
  }
  const devices = (bt.devices || []).map((d) => `
    <div class="bt-dev" data-path="${esc(d.path)}">
      ${ICON("bt")}<span><b>${esc(d.name || d.address)}</b><small>${esc(d.address)}${d.connected ? " · verbunden" : ""}</small></span>
      ${d.connected ? '<button type="button" class="mini" data-bt="disconnect">Trennen</button>' : ""}
      <button type="button" class="mini" data-bt="remove">Entfernen</button>
    </div>`).join("");
  box.innerHTML = `
    <div class="bt-head">
      ${bt.pairing
        ? `<button type="button" class="btn primary" data-bt="pairing_off">Kopplung beenden</button>
           <span class="bt-pairing">${PIE}Sichtbar als „${esc(S.device_name)}“, noch ${bt.pairing_left} s – jetzt am Handy in den Bluetooth-Einstellungen auswählen. Nach dem Koppeln schließt sich das Fenster von selbst.</span>`
        : `<button type="button" class="btn" data-bt="pairing_on">${ICON("bt")}Neues Gerät koppeln (2 Min.)</button>`}
    </div>
    ${!bt.pairing && bt.just_paired
      ? `<p class="bt-done">✓ „${esc(bt.just_paired)}“ wurde gekoppelt. Der Pi ist nicht mehr für neue Geräte sichtbar.</p>` : ""}
    ${devices || '<p class="hint">Noch keine Geräte gekoppelt.</p>'}`;
}

$("#bt-box").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-bt]");
  if (!b) return;
  const action = b.dataset.bt;
  const dev = b.closest("[data-path]");
  if (action === "remove" && !confirm("Gerät entfernen? Es muss danach neu gekoppelt werden.")) return;
  await post("/api/bluetooth/" + action, { path: dev ? dev.dataset.path : "" });
});
// Countdown im Kopplungsfenster auch ohne neue Statusmeldung weiterzählen
setInterval(() => {
  if (currentView === "settings" && S && S.bluetooth && S.bluetooth.pairing && S.bluetooth.pairing_left > 0) {
    S.bluetooth.pairing_left -= 1;
    renderBluetooth();
  }
}, 1000);

/* Netzwerk: Adapter, WLAN, SSH, Ports (Aenderungen erledigt der root-Hilfsdienst ks-netadmin) */
let net = null, netRev = -1, netBusy = false;
const NET_STATE = { connected: "verbunden", disconnected: "nicht verbunden", unavailable: "kein Kabel bzw. nicht bereit",
  unmanaged: "nicht von NetworkManager verwaltet", connecting: "verbindet …", "connected (externally)": "verbunden",
  "connecting (getting IP configuration)": "bezieht Adresse …", deactivating: "trennt …", up: "verbunden", down: "aus" };

async function loadNetwork() {
  try { net = await api("/api/network", { quiet: true }); } catch (e) {
    $("#net-adapters").innerHTML = `<p class="hint">${esc(e.message)}</p>`;
    return;
  }
  netRev = S && S.network ? S.network.rev : netRev;
  renderNetwork();
}

// Formular offen oder Eingabe aktiv: nicht neu zeichnen, sonst ist die Eingabe weg
const netEditing = () => netBusy || $$("#view-settings [data-pane='net'] .net-open").length > 0;

function networkState() {
  const n = S && S.network;
  if (!n) return;
  renderNetConfirm(n.pending);
  if (currentView === "settings" && settingsTab === "net" && n.rev !== netRev && !netEditing()) loadNetwork();
}

function ipRow(label, value) {
  return value ? `<dt>${label}</dt><dd>${value}</dd>` : "";
}

function renderNetwork() {
  if (!net) return;
  const ad = net.adapters.map((a) => {
    const v4 = a.ipv4.map(esc).join("<br>");
    const how = a.method === "manual" ? "feste Adresse" : a.method === "auto" ? "DHCP" : "";
    const state = NET_STATE[a.state] || a.state;
    const name = a.type === "wifi" && a.ssid ? `${a.kind} „${esc(a.ssid)}“` : a.kind;
    const cfg = a.config || {};
    return `
    <div class="share net-ad" data-uuid="${esc(a.uuid)}" data-name="${esc(a.name)}">
      ${ICON(a.type === "wifi" ? "wifi" : "net")}
      <span><b>${name} · ${esc(a.name)}${a.usb ? " (USB)" : ""}</b>
        <small><span class="${a.ipv4.length ? "ok" : ""}">${esc(state)}</span>${a.speed && a.ipv4.length ? " · " + esc(a.speed) : ""}${how ? " · " + how : ""}</small></span>
      ${a.editable ? '<button type="button" class="mini" data-net="edit">IP-Einstellungen</button>' : "<span></span>"}
      <span></span>
      <dl class="net-dl">${ipRow("IPv4", v4)}${ipRow("Gateway", esc(a.gateway))}${ipRow("DNS", a.dns.map(esc).join(", "))}
        ${ipRow("IPv6", a.ipv6.map(esc).join("<br>"))}${ipRow("MAC", esc(a.mac))}</dl>
      ${a.editable ? `
      <div class="share-form net-ipform" hidden>
        <label class="field">IPv4-Adresse beziehen
          <select data-ip="method"><option value="auto"${a.method === "auto" ? " selected" : ""}>Automatisch (DHCP)</option>
          <option value="manual"${a.method === "manual" ? " selected" : ""}>Feste Adresse</option></select></label>
        <span></span>
        <label class="field ip-man">Adresse<input data-ip="address" inputmode="decimal" placeholder="192.168.1.50" value="${esc((cfg.address || a.ipv4[0] || "").split("/")[0])}"></label>
        <label class="field ip-man">Präfix (Netzmaske)<select data-ip="prefix">${[24, 16, 8, 25, 26, 27, 28, 23, 22, 20].map((p) =>
          `<option value="${p}"${String(p) === ((cfg.address || a.ipv4[0] || "/24").split("/")[1] || "24") ? " selected" : ""}>/${p}${p === 24 ? " (255.255.255.0)" : p === 16 ? " (255.255.0.0)" : p === 8 ? " (255.0.0.0)" : ""}</option>`).join("")}</select></label>
        <label class="field ip-man">Gateway (Router)<input data-ip="gateway" inputmode="decimal" placeholder="192.168.1.1" value="${esc(cfg.gateway || a.gateway)}"></label>
        <label class="field ip-man">DNS-Server (mit Komma getrennt)<input data-ip="dns" inputmode="decimal" placeholder="192.168.1.1" value="${esc((cfg.dns && cfg.dns.length ? cfg.dns : a.dns.filter((d) => d.includes("."))).join(", "))}"></label>
        <div class="net-btns"><button type="button" class="btn primary" data-net="ipv4">Übernehmen</button>
          <button type="button" class="btn" data-net="cancel">Abbrechen</button></div>
        <p class="hint">Wird die neue Einstellung nicht innerhalb von 2 Minuten bestätigt, stellt Klangstation die alte von selbst wieder her.</p>
      </div>` : ""}
    </div>`;
  }).join("");
  $("#net-adapters").innerHTML = (net.managed ? "" : '<p class="hint">NetworkManager fehlt oder läuft nicht – die Adressen werden nur angezeigt.</p>') +
    (ad || '<p class="hint">Keine Netzwerkadapter gefunden.</p>');
  $$("#net-adapters .net-ipform").forEach(ipManual);
  renderWifi();
  const ssh = net.ssh;
  $("#net-ssh").checked = ssh.active;
  $("#net-ssh").disabled = !ssh.installed;
  $("#net-ssh-state").innerHTML = !ssh.installed
    ? "Kein SSH-Server installiert (Paket openssh-server)."
    : (ssh.active ? `Eingeschaltet – erreichbar mit <code>ssh &lt;Benutzer&gt;@${esc(net.hostname)}.local</code>.` : "Ausgeschaltet.") +
      (ssh.active !== ssh.enabled ? (ssh.enabled ? " Startet beim nächsten Hochfahren." : " Startet beim nächsten Hochfahren nicht von selbst.") : "");
  $("#net-ports").innerHTML = `<table class="grid net-ports"><thead><tr><th class="port">Port</th><th>Dienst</th><th class="hide-m">erreichbar</th></tr></thead><tbody>
    ${net.ports.map((p) => `<tr><td class="port">${p.port}/${p.proto}</td><td>${esc(p.name)}</td><td class="hide-m">${p.local ? "nur am Gerät" : "im Netzwerk"}</td></tr>`).join("")}
    </tbody></table>`;
  if (document.activeElement !== $("#net-webport")) $("#net-webport").value = net.web_port;
}

function ipManual(form) {
  const manual = $("[data-ip='method']", form).value === "manual";
  $$(".ip-man", form).forEach((el) => { el.hidden = !manual; });
}

function signalBars(pct) {
  return `<span class="net-sig" title="Signal ${pct} %"><i class="${pct > 15 ? "on" : ""}"></i><i class="${pct > 40 ? "on" : ""}"></i><i class="${pct > 60 ? "on" : ""}"></i><i class="${pct > 80 ? "on" : ""}"></i></span>`;
}

function renderWifi() {
  const w = net.wifi;
  const box = $("#net-wifi");
  if (!w.adapters.length) { box.innerHTML = `<p class="hint">${esc(w.hint)}</p>`; return; }
  if (!net.managed) { box.innerHTML = '<p class="hint">WLAN braucht NetworkManager.</p>'; return; }
  const savedSsids = new Set(w.saved.map((s) => s.ssid));
  const rows = w.networks.map((n, i) => `
    <div class="share net-wl${n.active ? " cur" : ""}" data-i="${i}">
      ${ICON("wifi")}
      <span><b>${esc(n.ssid)}</b><small>${n.active ? '<span class="ok">verbunden</span> · ' : ""}${n.band}${n.secured ? " · " + ICON("lock") : " · offen"}${savedSsids.has(n.ssid) && !n.active ? " · gespeichert" : ""}</small></span>
      ${signalBars(n.signal)}
      ${n.active ? '<button type="button" class="mini" data-net="down">Trennen</button>'
        : n.security === "enterprise" ? '<span class="hint">nicht unterstützt</span>'
        : '<button type="button" class="mini" data-net="pick">Verbinden</button>'}
    </div>`).join("");
  const saved = w.saved.map((s) => `
    <div class="share" data-uuid="${esc(s.uuid)}">
      ${ICON("wifi")}<span><b>${esc(s.ssid)}</b><small>${s.device ? '<span class="ok">aktiv</span>' : "verbindet sich automatisch, wenn in Reichweite"}</small></span>
      ${s.device ? "<span></span>" : '<button type="button" class="mini" data-net="up">Verbinden</button>'}
      <button type="button" class="mini" data-net="forget">Vergessen</button>
    </div>`).join("");
  box.innerHTML = `
    <div class="net-wifi-head">
      <label class="check"><input type="checkbox" id="net-radio"${w.radio ? " checked" : ""}> WLAN eingeschaltet</label>
      ${w.radio ? '<button type="button" class="mini" data-net="scan">Neu suchen</button><button type="button" class="mini" data-net="hidden">Verborgenes Netz …</button>' : ""}
    </div>
    ${w.radio ? `<div class="share-list">${rows || '<p class="hint">Keine WLANs gefunden. „Neu suchen“ versucht es noch einmal.</p>'}</div>
    <div class="share-form net-join" hidden>
      <label class="field">WLAN-Name (SSID)<input data-w="ssid" maxlength="32" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
      <label class="field net-sec">Sicherheit<select data-w="security"><option value="wpa-psk">WPA2/WPA3-Personal</option><option value="sae">nur WPA3</option><option value="none">offen (ohne Passwort)</option></select></label>
      <label class="field net-pw">Passwort<input data-w="password" type="password" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
      <div class="net-btns"><button type="button" class="btn primary" data-net="connect">Verbinden</button>
        <button type="button" class="btn" data-net="cancel">Abbrechen</button></div>
    </div>` : ""}
    ${saved ? `<h4 class="subhead">Gespeicherte WLANs</h4><div class="share-list">${saved}</div>` : ""}`;
}

function openJoin(n) {
  const form = $("#net-wifi .net-join");
  form.hidden = false;
  form.classList.add("net-open");
  form.dataset.hidden = n ? "" : "1";
  const ssid = $("[data-w='ssid']", form);
  ssid.value = n ? n.ssid : "";
  ssid.closest(".field").hidden = !!n;
  $(".net-sec", form).hidden = !!n;
  $("[data-w='security']", form).value = n ? n.security : "wpa-psk";
  $(".net-pw", form).hidden = n ? n.security === "none" : false;
  $("[data-w='password']", form).value = "";
  const i = String(net.wifi.networks.indexOf(n));
  $$("#net-wifi .net-wl").forEach((r) => r.classList.toggle("sel", !!n && r.dataset.i === i));
  (n && n.security !== "none" ? $("[data-w='password']", form) : ssid).focus();
}

async function netDo(action, data, msg) {
  netBusy = true;
  try {
    await post("/api/network/" + action, data);
    if (msg) toast(msg);
  } catch (e) { /* Meldung kam schon */ }
  netBusy = false;
  await loadNetwork();
}

$("#net-adapters").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-net]");
  if (!b) return;
  const card = b.closest(".net-ad");
  const form = $(".net-ipform", card);
  if (b.dataset.net === "edit") { form.hidden = !form.hidden; form.classList.toggle("net-open", !form.hidden); return; }
  if (b.dataset.net === "cancel") { form.hidden = true; form.classList.remove("net-open"); return; }
  if (b.dataset.net !== "ipv4") return;
  const v = (k) => $(`[data-ip='${k}']`, form).value.trim();
  const data = { uuid: card.dataset.uuid, method: v("method"), address: v("address"), prefix: +v("prefix"),
    gateway: v("gateway"), dns: v("dns").split(/[\s,;]+/).filter(Boolean) };
  const port = location.port ? ":" + location.port : "";
  const viaThis = card.querySelector(".net-dl").textContent.includes(location.hostname);
  const target = data.method === "manual" ? `http://${data.address}${port}` : `http://${net.hostname}.local${port}`;
  if (!confirm(`IP-Einstellungen von ${card.dataset.name} ändern?\n\n` +
      (viaThis ? `Danach ist Klangstation unter ${target} erreichbar. Öffne die Adresse und bestätige dort innerhalb von 2 Minuten – sonst wird die alte Einstellung wiederhergestellt.`
               : "Bestätige die Änderung danach innerhalb von 2 Minuten, sonst wird die alte Einstellung wiederhergestellt."))) return;
  b.disabled = true; b.innerHTML = PIE + "Wird angewendet …";
  netBusy = true;
  try {
    await post("/api/network/ipv4", data);
    form.classList.remove("net-open");
  } catch (e) {
    if (viaThis) alert(`Die Verbindung ist weg – vermutlich hat die neue Adresse schon gegriffen.\n\nÖffne ${target} und bestätige dort.`);
  }
  netBusy = false;
  b.disabled = false; b.textContent = "Übernehmen";
  await loadNetwork();
});
$("#net-adapters").addEventListener("change", (ev) => {
  if (ev.target.matches("[data-ip='method']")) ipManual(ev.target.closest(".net-ipform"));
});

$("#net-wifi").addEventListener("click", async (ev) => {
  const b = ev.target.closest("[data-net]");
  if (!b) return;
  const act = b.dataset.net;
  const form = $("#net-wifi .net-join");
  if (act === "scan") { b.disabled = true; b.innerHTML = PIE + "Sucht …"; await netDo("wifi_scan", {}); return; }
  if (act === "hidden") { openJoin(null); return; }
  if (act === "pick") { openJoin(net.wifi.networks[+b.closest("[data-i]").dataset.i]); return; }
  if (act === "cancel") { form.hidden = true; form.classList.remove("net-open"); return; }
  if (act === "connect") {
    const v = (k) => $(`[data-w='${k}']`, form).value;
    const data = { ssid: v("ssid").trim(), security: v("security"), password: v("password"), hidden: form.dataset.hidden === "1" };
    if (!data.ssid) { toast("Bitte den WLAN-Namen eingeben.", true); return; }
    b.disabled = true; b.innerHTML = PIE + "Verbindet …";
    netBusy = true;
    try {
      await post("/api/network/wifi_connect", data);
      toast(`Mit „${data.ssid}“ verbunden.`);
      form.classList.remove("net-open");
    } catch (e) { b.disabled = false; b.textContent = "Verbinden"; netBusy = false; return; }
    netBusy = false;
    await loadNetwork();
    return;
  }
  if (act === "down") {
    const n = net.wifi.networks[+b.closest("[data-i]").dataset.i];
    const s = net.wifi.saved.find((x) => x.ssid === n.ssid && x.device);
    if (!s) return;
    if (!confirm(`Vom WLAN „${n.ssid}“ trennen?` + WIFI_CUT())) return;
    await netDo("wifi_down", { uuid: s.uuid });
    return;
  }
  const row = b.closest("[data-uuid]");
  if (act === "up") { b.disabled = true; b.innerHTML = PIE + "Verbindet …"; await netDo("wifi_up", { uuid: row.dataset.uuid }); return; }
  if (act === "forget") {
    const active = (net.wifi.saved.find((x) => x.uuid === row.dataset.uuid) || {}).device;
    if (!confirm("Dieses WLAN vergessen? Das Passwort muss danach neu eingegeben werden." + (active ? WIFI_CUT() : ""))) return;
    await netDo("wifi_forget", { uuid: row.dataset.uuid }, "WLAN vergessen.");
  }
});
// Haengt die Seite am WLAN? Per IP erkennbar; ueber den Namen aufgerufen: wenn kein Kabel eine Adresse hat
function WIFI_CUT() {
  const wifi = net.adapters.filter((a) => a.type === "wifi" && a.ipv4.length);
  if (!wifi.length) return "";
  const byIp = wifi.some((a) => a.ipv4.some((ip) => ip.startsWith(location.hostname + "/")));
  const wired = net.adapters.some((a) => a.type !== "wifi" && a.ipv4.length);
  if (!wired) return "\n\nKlangstation hängt nur an diesem WLAN – danach ist es nicht mehr erreichbar, bis ein Kabel steckt oder das WLAN am Gerät wieder eingeschaltet wird.";
  return byIp ? "\n\nDu bist gerade über dieses WLAN verbunden – die Seite ist danach nur noch über die Kabel-Adresse erreichbar." : "";
}
$("#net-wifi").addEventListener("change", async (ev) => {
  if (ev.target.id === "net-radio") {
    if (!ev.target.checked && !confirm("WLAN ausschalten?" + WIFI_CUT())) { ev.target.checked = true; return; }
    await netDo("wifi_radio", { on: ev.target.checked });
  }
  if (ev.target.matches("[data-w='security']")) $("#net-wifi .net-pw").hidden = ev.target.value === "none";
});
$("#net-wifi").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && ev.target.closest(".net-join")) { ev.preventDefault(); $("#net-wifi [data-net='connect']").click(); }
});

$("#net-ssh").addEventListener("change", async (ev) => {
  const on = ev.target.checked;
  if (!on && !confirm("SSH ausschalten?\n\nDanach ist das Gerät nur noch über diese Oberfläche, Tastatur und Bildschirm erreichbar. Laufende SSH-Sitzungen bleiben bestehen.")) {
    ev.target.checked = true;
    return;
  }
  await netDo("ssh", { enable: on }, on ? "SSH eingeschaltet." : "SSH ausgeschaltet.");
});

$("#net-port-set").onclick = async () => {
  const port = +$("#net-webport").value;
  if (port === net.web_port) return;
  if (!(port === 80 || (port >= 1024 && port <= 65535))) { toast("Erlaubt sind 80 und 1024 bis 65535.", true); return; }
  const url = `${location.protocol}//${location.hostname}${port === 80 ? "" : ":" + port}/`;
  if (!confirm(`Weboberfläche auf Port ${port} umstellen?\n\nKlangstation startet dafür neu (die Wiedergabe stoppt kurz). Neue Adresse: ${url}\nLesezeichen und Home-Bildschirm-Apps müssen danach neu angelegt werden.`)) return;
  try { await post("/api/network/port", { port }); } catch (e) { return; }
  toast(`Port ${port} gesetzt – die Seite wechselt gleich zur neuen Adresse …`);
  // warten, bis Klangstation auf dem neuen Port antwortet (no-cors: nur erreichbar ja/nein)
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { await fetch(url + "api/auth/status", { mode: "no-cors", cache: "no-store" }); break; } catch (e) { /* noch nicht da */ }
  }
  location.href = url + "#settings";
};

/* Neue IP-Einstellung bestaetigen (sonst nimmt das Geraet sie nach 2 Minuten zurueck) */
let netConfirmTimer = null;
function renderNetConfirm(p) {
  const bar = $("#net-confirm");
  clearInterval(netConfirmTimer);
  if (!p) { bar.hidden = true; return; }
  let left = p.left;
  const show = () => {
    $("#net-confirm-text").textContent = `Neue Netzwerkeinstellung behalten? Sonst wird sie in ${Math.max(0, left)} s zurückgenommen.`;
    left -= 1;
  };
  show();
  bar.hidden = false;
  netConfirmTimer = setInterval(show, 1000);
}
$("#net-keep").onclick = async () => { await post("/api/network/ipv4_confirm"); toast("Netzwerkeinstellung behalten."); };
$("#net-revert").onclick = async () => { await post("/api/network/ipv4_revert").catch(() => {}); toast("Alte Einstellung wird wiederhergestellt …"); };

/* =========================================================== Update-Hinweis */
function renderUpdate() {
  const u = (S && S.update) || {};
  $("#nav-update").hidden = !u.available;
  const el = $("#update-state");
  $("#update-run").hidden = !u.available || updatePoll !== null;
  if (updatePoll !== null) return;  // waehrend des Updates steht dort der Fortschritt
  if (u.available) el.innerHTML = `<b>Version ${esc(u.latest)} ist verfügbar.</b> „Jetzt aktualisieren“ lädt sie von GitHub und installiert sie mit denselben Optionen wie beim letzten Mal.`;
  else if (u.error) el.textContent = "GitHub war nicht erreichbar, es wird später erneut versucht.";
  else el.textContent = u.latest ? "Klangstation ist auf dem neuesten Stand." : "Noch nicht nach Updates gesucht.";
}
$("#update-check").onclick = async () => {
  if (S) S.update = await post("/api/update/check");
  renderUpdate();
};

/* Update aus der Oberflaeche: der root-Helfer laedt den Stand von GitHub und ruft install.sh auf. Klangstation
   startet dabei neu - waehrenddessen scheitern die Abfragen, danach laedt die Seite die neue Oberflaeche. */
let updatePoll = null;
function updateProgress(st) {
  const el = $("#update-state"), logEl = $("#update-log");
  logEl.hidden = !st.log || !st.log.length;
  logEl.textContent = (st.log || []).join("\n");
  logEl.scrollTop = logEl.scrollHeight;
  if (st.state === "done") {
    clearInterval(updatePoll); updatePoll = null;
    el.innerHTML = "<b>Update installiert.</b> Die Seite wird neu geladen …";
    setTimeout(() => location.reload(), 3000);
  } else if (st.state === "failed") {
    clearInterval(updatePoll); updatePoll = null;
    el.innerHTML = `<b>Update fehlgeschlagen:</b> ${esc(st.error || "unbekannter Fehler")}. Die letzten Zeilen stehen unten.`;
    renderUpdate();
  } else {
    el.innerHTML = PIE + "<b>Update läuft …</b> Das dauert meist ein bis drei Minuten, auf einem Raspberry Pi auch länger. Klangstation startet dabei neu.";
  }
}
function watchUpdate() {
  if (updatePoll !== null) return;
  updatePoll = setInterval(async () => {
    // waehrend des Neustarts ist Klangstation kurz nicht erreichbar: still weiter versuchen
    try { updateProgress(await api("/api/update/status", { quiet: true })); } catch (e) { /* Neustart */ }
  }, 2000);
  renderUpdate();
}
$("#update-run").onclick = async () => {
  if (!confirm("Jetzt aktualisieren?\n\nKlangstation lädt die neue Version von GitHub und installiert sie. Laufende Musik wird dabei unterbrochen, die Oberfläche ist ein bis drei Minuten nicht erreichbar.")) return;
  updateProgress(await post("/api/update/start"));
  watchUpdate();
};
// Laeuft beim Oeffnen der Seite schon ein Update (z. B. von einem anderen Geraet gestartet)? Dann Fortschritt zeigen
api("/api/update/status", { quiet: true }).then((st) => {
  if (st.state === "running" || st.state === "starting") { updateProgress(st); watchUpdate(); }
}).catch(() => {});

/* API-Token fuer Home Assistant und Skripte */
function renderToken() {
  const has = settings && settings.api_token;
  $("#token-state").textContent = has
    ? `Ein Token ist eingerichtet (endet auf „${settings.api_token_hint || "?"}“).`
    : "Kein Token eingerichtet.";
  $("#token-state").classList.toggle("on", !!has);
  $("#token-del").hidden = !has;
  $("#token-new").textContent = has ? "Neues Token erzeugen" : "Token erzeugen";
}
$("#token-new").onclick = async () => {
  if (settings && settings.api_token &&
      !confirm("Neues Token erzeugen? Das alte gilt danach nicht mehr – Programme, die es nutzen, brauchen das neue.")) return;
  const r = await post("/api/auth/token", {});
  $("#token-value").textContent = r.token;
  $("#token-show").hidden = false;
  await loadSettings();
};
$("#token-del").onclick = async () => {
  if (!confirm("Token löschen? Programme, die es nutzen, kommen dann nicht mehr herein.")) return;
  await post("/api/auth/token", { delete: true });
  $("#token-show").hidden = true;
  await loadSettings();
  toast("Token gelöscht.");
};
$("#token-copy").onclick = async () => {
  const text = $("#token-value").textContent;
  try {
    await navigator.clipboard.writeText(text);  // nur in sicherem Kontext (HTTPS/localhost) verfuegbar
    toast("Token kopiert.");
  } catch (e) {
    const range = document.createRange();
    range.selectNodeContents($("#token-value"));
    getSelection().removeAllRanges(); getSelection().addRange(range);
    toast("Token markiert – jetzt mit Strg+C bzw. „Kopieren“ übernehmen.");
  }
};

/* =========================================================== Sichern und Wiederherstellen */
$("#backup-save").onclick = async () => {
  const data = await api("/api/backup");
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  a.download = `klangstation-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
$("#backup-load").onclick = () => $("#backup-file").click();
$("#backup-file").onchange = async (ev) => {
  const file = ev.target.files[0];
  ev.target.value = "";
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) { toast("Das ist keine Sicherung von Klangstation.", true); return; }
  if (!confirm("Sicherung einspielen?\n\nEinstellungen, Wecker und Freigaben werden ersetzt, Wiedergabelisten gleichen Namens überschrieben. Laufende Musik kann kurz aussetzen.")) return;
  const r = await post("/api/backup/restore", data);
  toast(`Eingespielt: ${r.playlists} Wiedergabelisten, ${r.alarms} Wecker, ${r.shares} Freigaben.` +
    (r.missing_passwords ? ` Bitte bei ${r.missing_passwords} Freigaben das Passwort neu eintragen.` : ""));
  await loadSettings();
};

/* =========================================================== Musik hochladen */
const UPLOAD_OK = /\.(flac|mp3|m4a|aac|ogg|oga|opus|wav|wma|ape|wv|aif|aiff|dsf|dff|mka|jpe?g|png|lrc)$/i;
let uploadXhr = null;
let uploadStop = false;

function uploadOne(file, path, onProgress) {
  return new Promise((resolve) => {
    const xhr = uploadXhr = new XMLHttpRequest();
    xhr.open("POST", "/api/library/upload?path=" + encodeURIComponent(path));
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded); };
    xhr.onload = () => {
      let error = "";
      try { error = JSON.parse(xhr.responseText).error || ""; } catch (e) { /* leere Antwort */ }
      resolve({ status: xhr.status, error });
    };
    xhr.onerror = xhr.onabort = () => resolve({ status: 0, error: "Verbindung unterbrochen" });
    xhr.send(file);
  });
}

async function uploadFiles(list) {
  const files = list.filter((f) => UPLOAD_OK.test(f.name) && !f.name.startsWith("."));
  const skipped = list.length - files.length;
  if (!files.length) { $("#upload-result").textContent = "Keine passenden Dateien gefunden."; return; }
  const total = files.reduce((n, f) => n + f.size, 0);
  let done = 0, added = 0, existed = 0;
  const failed = [];
  uploadStop = false;
  $("#upload-result").textContent = "";
  $("#upload-progress").hidden = false;
  $("#upload-close").textContent = "Abbrechen";
  const bar = $("#upload-bar");
  for (const [i, f] of files.entries()) {
    if (uploadStop) break;
    $("#upload-text").textContent = `Datei ${i + 1} von ${files.length}: ${f.name}`;
    let r = await uploadOne(f, f.webkitRelativePath || f.name, (n) => { bar.value = total ? (done + n) / total * 100 : 100; });
    if (r.status === 401) {
      await requireLogin("Zum Hochladen ist eine Anmeldung nötig.");
      r = await uploadOne(f, f.webkitRelativePath || f.name, (n) => { bar.value = total ? (done + n) / total * 100 : 100; });
    }
    done += f.size;
    bar.value = total ? done / total * 100 : 100;
    if (r.status === 200) added++;
    else if (r.status === 409) existed++;
    else if (!uploadStop) failed.push(`${f.name}: ${r.error || "Fehler " + r.status}`);
  }
  uploadXhr = null;
  $("#upload-progress").hidden = true;
  $("#upload-close").textContent = "Schließen";
  if (added) await post("/api/library/upload/done").catch(() => {});
  const parts = [`${added} ${added === 1 ? "Datei" : "Dateien"} hochgeladen${added ? ", die Bibliothek liest sie jetzt ein" : ""}`];
  if (uploadStop) parts.push("abgebrochen");
  if (existed) parts.push(`${existed} gab es schon`);
  if (skipped) parts.push(`${skipped} übersprungen (falscher Dateityp)`);
  $("#upload-result").textContent = parts.join(", ") + "." + (failed.length ? " Fehler: " + failed.slice(0, 3).join("; ") : "");
}
$("#lib-upload").onclick = () => {
  $("#upload-result").textContent = "";
  $("#upload-modal").hidden = false;
};
$("#upload-files").onclick = () => $("#upload-input-files").click();
$("#upload-folder").onclick = () => $("#upload-input-folder").click();
for (const id of ["#upload-input-files", "#upload-input-folder"]) {
  $(id).onchange = (ev) => { const l = [...ev.target.files]; ev.target.value = ""; uploadFiles(l); };
}
$("#upload-close").onclick = () => {
  if (uploadXhr) { uploadStop = true; uploadXhr.abort(); return; }
  $("#upload-modal").hidden = true;
};

$("#net-search").onclick = async () => {
  const btn = $("#net-search"), msg = $("#net-msg");
  btn.disabled = true;
  msg.innerHTML = PIE + "Suche läuft …";
  try {
    const { speakers } = await post("/api/speakers/search", {});
    const known = new Set($$("#out-list input").map((i) => i.value));
    const fresh = speakers.filter((o) => !known.has(o.id));
    showSpeakers(speakers);
    msg.textContent = !speakers.length ? "Kein Lautsprecher gefunden. Ist er eingeschaltet und im selben Netzwerk?"
      : fresh.length ? `${fresh.length === 1 ? "Ein neuer Lautsprecher" : fresh.length + " neue Lautsprecher"} gefunden – oben auswählen und übernehmen.`
        : "Keine neuen Lautsprecher gefunden.";
  } catch (e) { msg.textContent = ""; }
  btn.disabled = false;
};

async function speakerAction(action, data, done) {
  const buttons = ["#net-add", "#net-rename", "#net-remove"].map((s) => $(s)), msg = $("#net-msg");
  buttons.forEach((b) => { b.disabled = true; });
  msg.innerHTML = action === "add" ? PIE + "Gerät wird abgefragt …" : "";
  try {
    done((await post("/api/speakers/" + action, data)).speakers, msg);
  } catch (e) { msg.textContent = e.message || ""; }
  buttons.forEach((b) => { b.disabled = false; });
}
$("#net-add").onclick = () => {
  const address = $("#net-ip").value.trim();
  if (!address) { $("#net-ip").focus(); return; }
  speakerAction("add", { address }, (speakers, msg) => {
    const hit = speakers.find((o) => o.detail.endsWith(" " + address));
    showSpeakers(speakers, hit && hit.id);
    $("#net-ip").value = "";
    msg.textContent = `„${hit ? hit.label : address}“ hinzugefügt und ausgewählt – zum Umschalten unten übernehmen.`;
  });
};
$("#net-rename").onclick = () => speakerAction("name", { id: $("#net-name").dataset.id, name: $("#net-name").value }, (speakers, msg) => {
  const id = $("#net-name").dataset.id;
  showSpeakers(speakers, id);
  msg.textContent = `Der Lautsprecher heißt hier jetzt „${(speakers.find((o) => o.id === id) || {}).label || ""}“.`;
});
$("#net-remove").onclick = () => speakerAction("remove", { id: $("#net-name").dataset.id }, (speakers, msg) => {
  showSpeakers(speakers);
  msg.textContent = "Lautsprecher entfernt.";
});
for (const [field, button] of [["#net-ip", "#net-add"], ["#net-name", "#net-rename"]]) {
  $(field).addEventListener("keydown", (ev) => { if (ev.key === "Enter") { ev.preventDefault(); $(button).click(); } });
}

$("#settings-form").addEventListener("change", (ev) => {
  if (ev.target.name === "output" || ev.target.name === "bitperfect") updateSpeakers();
  if (ev.target.name === "bitperfect" || ev.target.name === "eq_enabled") updateEq();
});
$("#settings-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  const data = {};
  for (const el of f.elements) {
    // nur echte Einstellungen; Passwort- und Freigabefelder haben eigene Knöpfe
    if (!el.name || (el.name !== "output" && !(el.name in settings))) continue;
    if (el.type === "checkbox") data[el.name] = el.checked;
    else if (el.type === "radio") { if (el.checked) data.output = el.value || null; }
    else if (["spotify_bitrate", "cec_standby_minutes", "crossfade", "speakers", "night_limit", "volume_max", "net_buffer"].includes(el.name)) data[el.name] = +el.value;
    else if (el.name === "volume_start") data[el.name] = el.value === "" ? null : +el.value;
    else data[el.name] = el.value;
  }
  $("#save-msg").textContent = "Wird übernommen…";
  try {
    const res = await post("/api/settings", data);
    settings = res.settings;
    fillSettings(res);
    $("#save-msg").textContent = "Gespeichert.";
  } catch (e) {
    $("#save-msg").textContent = "";
  }
});

/* =========================================================== Sperrbildschirm (Media Session) */
// Handys zeigen Titel und Tasten im Sperrbildschirm nur, solange die Seite selbst Ton abspielt. Darum laeuft
// auf Wunsch eine stille Tonspur mit - nur bei Bibliothek, Radio und CD: bei AirPlay und Bluetooth spielt das
// Handy selbst, die Tonspur wuerde dessen Wiedergabe unterbrechen.
const lock = { on: false, audio: null, key: "", unlocked: false, len: 0 };
try { lock.on = localStorage.getItem("ks-lock") === "1"; } catch (e) { /* privat */ }

// iOS nimmt die Zeitanzeige im Sperrbildschirm von der Tonspur der Seite: sie ist darum so lang wie der Titel
// und laeuft an derselben Stelle. Ohne Laenge (Radio) genuegen 5 s in Schleife.
function setSilence(seconds, loop) {
  lock.audio.loop = loop;
  lock.audio.src = "api/silence.wav?s=" + seconds;
  lock.len = loop ? -1 : seconds;
}

function lockActive() {
  const n = (S && S.now) || {};
  return lock.on && LOCAL_KINDS.has(n.kind) && (n.state === "play" || n.state === "pause");
}

function updateLock() {
  if (!("mediaSession" in navigator) || !lock.audio || lock.audio.muted) return;
  const ms = navigator.mediaSession, n = (S && S.now) || {};
  if (!lockActive()) {
    lock.audio.pause();
    if (lock.key) { ms.metadata = null; ms.playbackState = "none"; lock.key = ""; }
    return;
  }
  const pos = n.duration ? Math.min(elapsedNow(), n.duration) : 0, a = lock.audio;
  const len = n.duration ? Math.ceil(n.duration) + 1 : -1;
  if (lock.len !== len) setSilence(len > 0 ? len : 5, len < 0);
  if (n.duration && Math.abs(a.currentTime - pos) > 2) {
    try { a.currentTime = pos; } catch (e) { /* noch nicht geladen */ }
  }
  try {
    if (n.duration) ms.setPositionState({ duration: n.duration, position: pos, playbackRate: 1 });
    else ms.setPositionState();
  } catch (e) { /* aeltere Browser */ }
  const key = [n.title, n.artist, n.album, n.art].join("|");
  if (key !== lock.key) {
    lock.key = key;
    ms.metadata = new MediaMetadata({
      title: n.title || "", artist: n.artist || (n.kind === "radio" ? n.extra || "" : ""), album: n.album || "",
      artwork: n.art ? [{ src: new URL(n.art, location.href).href, sizes: "512x512" }] : [],
    });
  }
  ms.playbackState = n.state === "play" ? "playing" : "paused";
  if (n.state !== "play") lock.audio.pause();
  else if (lock.unlocked && lock.audio.paused) lock.audio.play().catch(() => {});
}

function setupLock() {
  if (lock.audio || !("mediaSession" in navigator)) return;
  lock.audio = new Audio();
  lock.audio.preload = "auto";
  setSilence(5, true);
  const ms = navigator.mediaSession;
  const on = (action, fn) => { try { ms.setActionHandler(action, fn); } catch (e) { /* nicht unterstuetzt */ } };
  on("play", () => { lock.audio.play().catch(() => {}); post("/api/player/play"); });
  on("pause", () => { lock.audio.pause(); post("/api/player/pause"); });
  on("nexttrack", () => post("/api/player/next"));
  on("previoustrack", () => post("/api/player/prev"));
  on("seekto", (d) => {
    const n = (S && S.now) || {};
    if (!n.duration) return;
    try { lock.audio.currentTime = d.seekTime; } catch (e) { /* noch nicht geladen */ }
    try { ms.setPositionState({ duration: n.duration, position: d.seekTime, playbackRate: 1 }); } catch (e) { /* egal */ }
    post("/api/player/seek", { position: d.seekTime });
  });
}

// iOS laesst Ton erst zu, nachdem die Tonspur einmal bei einer Beruehrung gestartet wurde. Das geschieht stumm:
// stumme Wiedergabe unterbricht nicht, was das Handy gerade selbst spielt (z. B. AirPlay zur Klangstation).
function unlockLock() {
  setupLock();
  const a = lock.audio;
  if (!a || lock.unlocked) return;
  a.muted = true;
  a.play().then(() => { a.pause(); a.muted = false; lock.unlocked = true; updateLock(); }, () => { a.muted = false; });
}

const lockBox = $("#lock-controls");
lockBox.checked = lock.on;
if (!("mediaSession" in navigator)) { lockBox.disabled = true; lockBox.parentElement.title = "Dieser Browser kann das nicht"; }
lockBox.addEventListener("change", () => {
  lock.on = lockBox.checked;
  try { localStorage.setItem("ks-lock", lock.on ? "1" : "0"); } catch (e) { /* privat */ }
  if (lock.on) unlockLock();
  else updateLock();
});
document.addEventListener("pointerdown", () => { if (lock.on) unlockLock(); }, { capture: true });

/* =========================================================== Schlummer-Timer & Wecker */
const DAY_NAMES = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
let alarmList = [], alarmEdit = null;

function sleepLeft() {
  const tm = (S && S.timers) || {};
  if (!tm.sleep || !tm.sleep.until) return null;
  // Restzeit gegen die Serveruhr gerechnet: die Uhr des Browsers darf abweichen
  return Math.max(0, tm.sleep.until - tm.ts - (performance.now() - receivedAt) / 1000);
}
function timerText() {
  const tm = (S && S.timers) || {};
  if (tm.sleep) return tm.sleep.mode === "track" ? "Schlummern nach diesem Titel" : "Schlummern " + fmt(sleepLeft());
  if (tm.next_alarm) return "Wecker " + tm.next_alarm.day + " " + tm.next_alarm.time;
  return "";
}
function statusRight() {
  const n = S.now || {};
  $("#status-right").textContent = [KIND_LABEL[n.kind] || "", n.kind === "radio" ? "Live" : "", timerText()]
    .filter(Boolean).join(" · ");
}
setInterval(() => {
  if (!(S && S.timers && S.timers.sleep)) return;
  statusRight();
  if (!$("#timer-modal").hidden) $("#sleep-state").textContent = sleepText();
}, 1000);
function sleepText() {
  const sl = S.timers.sleep;
  return !sl ? "Aus." : sl.mode === "track" ? "Hält nach dem laufenden Titel an."
    : `Noch ${fmt(sleepLeft())} – die letzten 30 Sekunden wird leiser geblendet.`;
}

function alarmDays(a) {
  if (!a.days.length) return "einmalig";
  if (a.days.length === 7) return "täglich";
  if (a.days.join() === "0,1,2,3,4") return "Mo–Fr";
  if (a.days.join() === "5,6") return "Sa, So";
  return a.days.map((d) => DAY_NAMES[d]).join(", ");
}
function alarmLabel(t) {
  return t.kind === "station" ? t.name || "Webradio" : t.kind === "playlist" ? "Liste „" + t.name + "“" : "Bibliothek (Zufall)";
}

function renderTimers() {
  const tm = (S && S.timers) || {};
  const sl = tm.sleep;
  $$("#sleep-seg button").forEach((b) => {
    const m = b.dataset.min;
    b.classList.toggle("on", sl ? (sl.mode === "track" ? m === "track" : +m === sl.minutes) : m === "0");
  });
  $("#sleep-state").textContent = sleepText();
  const next = tm.next_alarm;
  $("#alarm-list").innerHTML = alarmList.map((a) => `
    <div class="alarm${a.enabled ? "" : " off"}${next && next.id === a.id ? " next" : ""}" data-id="${esc(a.id)}">
      <label class="switch" title="Ein/aus"><input type="checkbox" data-al="toggle"${a.enabled ? " checked" : ""}></label>
      <b class="al-time">${esc(a.time)}</b>
      <span class="al-info">${esc(alarmDays(a))} · ${esc(alarmLabel(a.target))}<small>Lautstärke ${a.volume} %${a.stop_after ? " · aus nach " + (a.stop_after >= 60 ? a.stop_after / 60 + " h" : a.stop_after + " min") : ""}</small></span>
      <button type="button" class="mini" data-al="test" title="Jetzt auslösen">Test</button>
      <button type="button" class="mini" data-al="edit">Ändern</button>
      <button type="button" class="mini" data-al="remove" title="Löschen">${ICON("x")}</button>
    </div>`).join("") || '<p class="hint">Noch kein Wecker.</p>';
}

async function fillAlarmTargets(selected) {
  const sel = $("#al-target");
  let lists = [];
  try { lists = await api("/api/playlists", { quiet: true }); } catch (e) { /* MPD startet noch */ }
  const st = favs();
  sel.innerHTML =
    (st.length ? `<optgroup label="Radio-Favoriten">${st.map((f, i) => `<option value="s${i}">${esc(f.name)}</option>`).join("")}</optgroup>` : "") +
    (lists.length ? `<optgroup label="Wiedergabelisten">${lists.map((p) => `<option value="p:${esc(p.name)}">${esc(p.name)}</option>`).join("")}</optgroup>` : "") +
    '<option value="lib">Bibliothek (Zufall)</option>';
  if (selected) {
    let v = "lib";
    if (selected.kind === "station") {
      let i = st.findIndex((f) => f.url === selected.url);
      if (i < 0) {  // Sender ist kein Favorit mehr: trotzdem auswählbar lassen
        sel.insertAdjacentHTML("afterbegin", `<option value="cur">${esc(selected.name || "Webradio")}</option>`);
        v = "cur";
      } else v = "s" + i;
    } else if (selected.kind === "playlist") v = "p:" + selected.name;
    sel.value = v;
  }
}
function alarmTarget() {
  const v = $("#al-target").value;
  if (v === "cur") return alarmEdit.target;
  if (v.startsWith("s")) {
    const f = favs()[+v.slice(1)];
    return { kind: "station", url: f.url, name: f.name, uuid: f.uuid, favicon: f.favicon };
  }
  if (v.startsWith("p:")) return { kind: "playlist", name: v.slice(2) };
  return { kind: "library" };
}

function editAlarm(a) {
  alarmEdit = a;
  $("#al-time").value = a ? a.time : "07:00";
  const days = a ? a.days : [0, 1, 2, 3, 4];
  $$("#al-days button").forEach((b) => b.classList.toggle("on", days.includes(+b.dataset.d)));
  $("#al-vol").value = a ? a.volume : 30;
  $("#al-stop").value = String(a ? a.stop_after : 60);
  $("#al-save").textContent = a ? "Änderung speichern" : "Wecker anlegen";
  $("#al-cancel").hidden = !a;
  showVol();
  return fillAlarmTargets(a && a.target);
}
function showVol() { const r = $("#al-vol"); $("#al-vol-v").textContent = r.value + " %"; paintRange(r); }

$("#al-days").innerHTML = DAY_NAMES.map((d, i) => `<button type="button" data-d="${i}">${d}</button>`).join("");
$("#al-days").onclick = (ev) => { const b = ev.target.closest("button"); if (b) b.classList.toggle("on"); };
$("#al-vol").oninput = showVol;
$("#al-cancel").onclick = () => editAlarm(null);

$("#b-timer").onclick = async () => {
  $("#timer-modal").hidden = false;
  if (!settings) await loadSettings(true);
  try { alarmList = (await api("/api/alarms")).alarms; } catch (e) { /* Meldung kam schon */ }
  await editAlarm(null);
  renderTimers();
};
$("#timer-close").onclick = () => { $("#timer-modal").hidden = true; };
$("#timer-modal").addEventListener("click", (ev) => { if (ev.target.id === "timer-modal") $("#timer-modal").hidden = true; });

$("#sleep-seg").onclick = async (ev) => {
  const b = ev.target.closest("button");
  if (!b) return;
  const m = b.dataset.min;
  try {
    S.timers = Object.assign({}, S.timers, await post("/api/sleep", { minutes: m === "track" ? "track" : +m }));
    receivedAt = performance.now();
    render();
  } catch (e) { /* Meldung kam schon */ }
};

$("#alarm-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const data = {
    time: $("#al-time").value, target: alarmTarget(), volume: +$("#al-vol").value, stop_after: +$("#al-stop").value,
    days: $$("#al-days button.on").map((b) => +b.dataset.d), enabled: true,
  };
  if (alarmEdit) data.id = alarmEdit.id;
  try {
    const res = await post("/api/alarms/save", data);
    alarmList = res.alarms;
    S.timers = Object.assign({}, S.timers, { next_alarm: res.next_alarm });
    toast(res.next_alarm ? `Nächster Wecker: ${res.next_alarm.day} ${res.next_alarm.time}` : "Wecker gespeichert");
    await editAlarm(null);
    render();
  } catch (e) { /* Meldung kam schon */ }
});

$("#alarm-list").addEventListener("click", async (ev) => {
  const el = ev.target.closest("[data-al]");
  if (!el) return;
  const id = el.closest("[data-id]").dataset.id;
  const a = alarmList.find((x) => x.id === id);
  const act = el.dataset.al;
  if (act === "edit") { await editAlarm(a); $("#al-time").focus(); return; }
  if (act === "remove" && !confirm(`Wecker ${a.time} löschen?`)) return;
  if (act === "test" && !confirm("Wecker jetzt auslösen? Er spielt sofort, beginnend leise.")) return;
  try {
    const res = await post("/api/alarms/" + act, { id, enabled: el.checked });
    alarmList = res.alarms;
    S.timers = Object.assign({}, S.timers, { next_alarm: res.next_alarm });
    if (alarmEdit && alarmEdit.id === id && act === "remove") await editAlarm(null);
    render();
  } catch (e) { /* Meldung kam schon */ }
});

/* =========================================================== Erscheinungsbild (pro Geraet) */
const THEME_COLOR = { classic: "#0e1e3d", aero: "#3fa9e6", nacht: "#101216", winamp: "#1f1f29", aqua: "#a9adb3",
  hifi: "#2a2621", luna: "#0a5fe6", bord: "#0b0a08" };
// bars: oben, Mitte, unten
const VIS_PAL = {
  classic: { bars: ["#c6f1ff", "#2fb4ff", "#0b3c8c"], mirror: "rgba(47,180,255,0.18)", peak: "#e8f8ff",
    rings: ["rgba(111,211,255,.55)", "rgba(80,120,255,.45)", "rgba(180,90,255,.35)"] },
  aero: { bars: ["#ffffff", "#6fe0ff", "#3fae2a"], mirror: "rgba(255,255,255,0.25)", peak: "#ffffff",
    rings: ["rgba(255,255,255,.7)", "rgba(120,230,255,.6)", "rgba(150,230,90,.55)"] },
  nacht: { bars: ["#9dbbd6", "#4f7fa8", "#1d2c3d"], mirror: "rgba(79,127,168,0.12)", peak: "#b8c8d8",
    rings: ["rgba(127,168,204,.4)", "rgba(100,120,170,.32)", "rgba(130,110,170,.25)"] },
  winamp: { bars: ["#ff3000", "#e8d000", "#00c000"], mirror: "rgba(0,200,0,0.15)", peak: "#c8c8d0",
    rings: ["rgba(0,255,0,.6)", "rgba(0,200,0,.45)", "rgba(230,210,0,.35)"] },
  aqua: { bars: ["#ffffff", "#9cc8ff", "#3a6fd0"], mirror: "rgba(156,200,255,0.18)", peak: "#ffffff",
    rings: ["rgba(120,180,255,.6)", "rgba(200,120,255,.45)", "rgba(120,255,200,.4)"] },
  hifi: { bars: ["#ffd38a", "#f0a43a", "#7a3e0a"], mirror: "rgba(240,164,58,0.12)", peak: "#fff0d0",
    rings: ["rgba(255,181,71,.55)", "rgba(240,140,40,.4)", "rgba(200,90,30,.3)"] },
  luna: { bars: ["#ffffff", "#7fc6ff", "#2a5fd0"], mirror: "rgba(127,198,255,0.18)", peak: "#ffffff",
    rings: ["rgba(127,198,255,.6)", "rgba(95,191,76,.5)", "rgba(255,200,80,.4)"] },
  bord: { bars: ["#f3e9b4", "#b39a5f", "#4a3f22"], mirror: "rgba(179,154,95,0.12)", peak: "#f5efdc",
    rings: ["rgba(216,200,152,.45)", "rgba(179,154,95,.4)", "rgba(130,148,74,.35)"] },
};
// "auto": Nacht, solange das System dunkel eingestellt ist, sonst Klassisch
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
let themeChoice = "classic";
try { themeChoice = localStorage.getItem("ks-theme") || "classic"; } catch (e) { /* privat */ }
function applyTheme() {
  let name = themeChoice === "auto" ? (darkScheme.matches ? "nacht" : "classic") : themeChoice;
  if (!(name in THEME_COLOR)) name = themeChoice = "classic";
  document.documentElement.dataset.theme = name;
  $('meta[name="theme-color"]').setAttribute("content", THEME_COLOR[name]);
  $("#theme-select").value = themeChoice;
}
applyTheme();
darkScheme.addEventListener("change", () => { applyTheme(); visLabel(); rescroll(); });
$("#theme-select").addEventListener("change", (ev) => {
  themeChoice = ev.target.value;
  applyTheme();
  visLabel();
  rescroll();
  try { localStorage.setItem("ks-theme", themeChoice); } catch (e) { /* privat */ }
});

/* Winamp: zu lange Texte laufen wie im Original durch (Text *** Text ..., nahtlos). Nur neu aufbauen, wenn sich
   Text, Theme oder Breite aendern - sonst finge die Laufschrift bei jedem neuen Zustand von vorn an.
   Gleicher Code in tv.js. */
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

/* =========================================================== Visualisierung */
const vis = {
  canvas: $("#vis"),
  modes: ["Balken", "Ambience", "Aus"],
  mode: 0,
  playing: false,
  visible: true,
  level: 0,
  peaks: [],
  vu: [0, 0],
};
try { vis.mode = Math.max(0, vis.modes.indexOf(localStorage.getItem("ks-vis") || "Balken")); } catch (e) { /* privat */ }
// Bei der Hi-Fi-Anlage werden aus den Balken zwei VU-Meter, beim Bordsystem stehende Wellen (theme-bord.css)
function visLabel() {
  const own = { hifi: "VU-Meter", bord: "Wellen" }[document.documentElement.dataset.theme];
  $("#vis-switch").textContent = own && vis.mode === 0 ? own : vis.modes[vis.mode];
  vis.canvas.parentElement.dataset.vis = vis.mode;
}
visLabel();
$("#vis-switch").onclick = () => {
  vis.mode = (vis.mode + 1) % vis.modes.length;
  visLabel();
  try { localStorage.setItem("ks-vis", vis.modes[vis.mode]); } catch (e) { /* privat */ }
};

// Der Ton läuft auf dem Gerät, nicht im Browser. Die Animation ist daher eine
// Stimmungsanzeige im Stil alter Player und keine echte Spektralanalyse.
function drawVis(t) {
  requestAnimationFrame(drawVis);
  if (!vis.visible || document.hidden) return;
  const c = vis.canvas;
  const w = c.clientWidth, h = c.clientHeight;
  if (!w) return;  // am Handy ausgeblendet
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (c.width !== w * dpr || c.height !== h * dpr) { c.width = w * dpr; c.height = h * dpr; }
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  vis.level += ((vis.playing ? 1 : 0) - vis.level) * 0.04;
  const L = vis.level;
  const s = t / 1000;

  // Zu durchsichtig ausblenden: der Hintergrund kommt vom Theme (klassisch schwarz, Aero Himmel)
  g.globalCompositeOperation = "destination-out";
  g.fillStyle = "rgba(0,0,0,0.35)";
  g.fillRect(0, 0, w, h);
  g.globalCompositeOperation = "source-over";
  const theme = document.documentElement.dataset.theme;
  if (vis.mode === 2 || (vis.mode === 0 && theme === "bord")) { g.clearRect(0, 0, w, h); return; }
  const P = VIS_PAL[theme] || VIS_PAL.classic;

  if (vis.mode === 0 && theme === "hifi") {
    // Zeiger haben Traegheit; ohne Loeschen zoege der Zeiger eine Spur
    g.clearRect(0, 0, w, h);
    const mh = Math.min(h * 0.36, (w - 60) / 2 / 1.7), mw = mh * 1.7, gap = Math.min(30, w * 0.04);
    const x0 = (w - 2 * mw - gap) / 2, y0 = Math.max(12, h * 0.07);
    vuLevels(vis.vu, s, L);
    vuMeter(g, x0, y0, mw, mh, vis.vu[0], "L");
    vuMeter(g, x0 + mw + gap, y0, mw, mh, vis.vu[1], "R");
  } else if (vis.mode === 0) {
    const n = Math.max(16, Math.floor(w / 18));
    const bw = w / n;
    const base = h * 0.78;
    const beat = 0.6 + 0.4 * Math.pow(Math.max(0, Math.sin(s * 7.6)), 6);
    for (let i = 0; i < n; i++) {
      const x = i / n;
      const v = (0.55 * Math.abs(Math.sin(s * 1.7 + i * 0.45)) + 0.3 * Math.abs(Math.sin(s * 3.9 + i * 1.3)) +
        0.25 * Math.abs(Math.sin(s * 0.8 + i * 0.12))) * (1.1 - x * 0.55) * beat;
      const bh = Math.max(2, v * base * 0.75 * L + 2);
      const grad = g.createLinearGradient(0, base - bh, 0, base);
      P.bars.forEach((c, k) => grad.addColorStop([0, 0.35, 1][k], c));
      g.fillStyle = grad;
      g.fillRect(i * bw + 2, base - bh, bw - 4, bh);
      g.fillStyle = P.mirror;
      g.fillRect(i * bw + 2, base + 3, bw - 4, bh * 0.35);
      vis.peaks[i] = Math.max((vis.peaks[i] || 0) - 1.2, bh);
      g.fillStyle = P.peak;
      g.fillRect(i * bw + 2, base - vis.peaks[i] - 4, bw - 4, 2);
    }
  } else {
    const cx = w / 2, cy = h * 0.42;
    const r = Math.min(w, h) * 0.32;
    g.globalCompositeOperation = "lighter";
    for (let k = 0; k < 3; k++) {
      g.beginPath();
      for (let a = 0; a <= Math.PI * 2 + 0.01; a += 0.04) {
        const wob = 1 + (0.12 + 0.25 * L) * Math.sin(a * (3 + k) + s * (0.9 + k * 0.4)) * Math.sin(s * 0.7 + k);
        const x = cx + Math.cos(a + s * 0.2 * (k + 1)) * r * wob * (0.6 + k * 0.25);
        const y = cy + Math.sin(a + s * 0.2 * (k + 1)) * r * wob * (0.6 + k * 0.25) * 0.75;
        a === 0 ? g.moveTo(x, y) : g.lineTo(x, y);
      }
      g.strokeStyle = P.rings[k];
      g.lineWidth = 2 + L * 2;
      g.stroke();
    }
    g.globalCompositeOperation = "source-over";
  }
}
requestAnimationFrame(drawVis);

/* VU-Meter im Stil alter Verstaerker: hinterleuchtete Skala, Zeiger mit Traegheit.
   Gleicher Code in tv.js - der Ton laeuft auf dem Geraet, die Werte sind eine Stimmungsanzeige. */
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

/* =========================================================== Start */
(async () => {
  await refreshAuth();
  if (authInfo.enabled && authInfo.scope === "all" && !authInfo.logged_in) {
    await requireLogin("Klangstation ist mit einem Passwort geschützt.", true);
  }
  loadSettings(true);
  showView(location.hash.slice(1) || "now");
  connect();
})();
