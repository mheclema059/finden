'use strict';
{
const $ = id => document.getElementById(id);
const COLORS = ['#2f6bff', '#ffb020', '#14b8a6', '#d946ef', '#ef4444', '#84cc16', '#0ea5e9', '#f97316'];
const MAX = 8;              // Personen pro Gruppe
const NEAR = 15;            // ab hier gilt jemand als gefunden (GPS ist auf ~10 m genau)
const STALE = 2 * 60e3;     // Standort älter als 2 Minuten = "zuletzt gesehen"
const SEND_EVERY = 3000;    // höchstens alle 3 s den eigenen Standort senden

// ---------- Test-Schalter (nur für automatische Tests): ?backend=local&pos=lat,lng&heading=deg ----------
const Q = new URLSearchParams(location.search);
const FAKE_POS = Q.get('pos') ? Q.get('pos').split(',').map(Number) : null;
const FAKE_HEAD = Q.has('heading') ? +Q.get('heading') : null;

const useLocal = Q.get('backend') === 'local' || !window.FINDEN_FIREBASE;
const B = useLocal ? makeLocalBackend() : makeFirebaseBackend(window.FINDEN_FIREBASE);

// ---------- Zustand ----------
const S = { uid: null, name: '', code: '', group: {}, me: null, heading: null, headingSrc: '', target: null,
  online: true, unsub: null, lastSent: 0, seenPing: 0, seenLost: '', seenMeet: 0, infoShown: '' };

// ---------- Helfer ----------
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = a => ((a % 360) + 540) % 360 - 180;
const toXY = (from, to) => { const k = Math.cos(from.lat * Math.PI / 180); return { x: (to.lng - from.lng) * 111320 * k, y: (to.lat - from.lat) * 110540 }; };
const dist = (a, b) => { const p = toXY(a, b); return Math.hypot(p.x, p.y); };
const bearing = (a, b) => { const p = toXY(a, b); return Math.atan2(p.x, p.y) * 180 / Math.PI; };
const fmt = d => d < 1000 ? Math.round(d) + ' m' : (d / 1000).toFixed(1).replace('.', ',') + ' km';
const ago = t => { const s = Math.max(0, (Date.now() - t) / 1000); return s < 90 ? 'gerade eben' : s < 3600 ? 'vor ' + Math.round(s / 60) + ' Min.' : 'vor ' + Math.round(s / 3600) + ' Std.'; };
const dirWord = rel => { const a = Math.abs(rel); if (a < 20) return 'vor dir'; if (a > 150) return 'hinter dir'; return (rel > 0 ? 'rechts' : 'links') + (a < 60 ? ' vorne' : a > 120 ? ' hinten' : ''); };
const instr = rel => { const a = Math.abs(rel); if (a < 20) return 'Geradeaus'; if (a > 150) return 'Umdrehen'; return (a < 60 ? 'Leicht ' : 'Nach ') + (rel > 0 ? 'rechts drehen' : 'links drehen'); };
let toastT;
const toast = m => { const t = $('toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 3000); };
const buzz = p => { try { navigator.vibrate && navigator.vibrate(p); } catch (e) {} };
const store = { get: k => { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) {} } };
const newCode = () => { const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; const r = crypto.getRandomValues(new Uint8Array(6)); for (const b of r) s += c[b % c.length]; return s; };
const joinUrl = () => location.origin + location.pathname + '#' + S.code;
const inviteText = () => `Komm in meine Gruppe in der Finden-App, damit wir uns nicht verlieren: ${joinUrl()} (Code ${S.code})`;

function show(id) {
  document.querySelectorAll('.scr').forEach(s => s.classList.toggle('on', s.id === id));
  S.screen = id; keepAwake(id === 's-nav'); render();
}
function info(t, p, key) { if (key && S.infoShown === key) return; S.infoShown = key || ''; $('info-t').textContent = t; $('info-p').textContent = p; $('m-info').classList.add('on'); buzz([80, 60, 80]); }

// ---------- Mitglieder ----------
function members() {
  const m = S.group.members || {};
  return Object.keys(m).sort((a, b) => (m[a].joined || 0) - (m[b].joined || 0) || a.localeCompare(b))
    .map((uid, i) => Object.assign({ uid, color: COLORS[i % COLORS.length] }, m[uid]));
}
const others = () => members().filter(m => m.uid !== S.uid);
const hasPos = m => m && typeof m.lat === 'number' && typeof m.lng === 'number';
const myself = () => members().find(m => m.uid === S.uid);
// Zuhause: der zuletzt gesetzte Ort in der Gruppe, sonst der auf diesem Handy gemerkte
function homePos() {
  let h = null;
  members().forEach(m => { const x = m.home; if (x && typeof x.lat === 'number' && (!h || (x.t || 0) > (h.t || 0))) h = x; });
  if (h) { const j = JSON.stringify({ lat: h.lat, lng: h.lng, t: h.t }); if (store.get('finden-home') !== j) store.set('finden-home', j); }
  else { try { h = JSON.parse(store.get('finden-home') || 'null'); } catch (e) {} }
  return h && typeof h.lat === 'number' ? Object.assign({ name: 'Zuhause' }, h) : null;
}

// Mehrere verlaufen sich: Jeder Verlaufene bekommt zuerst den nächsten freien Helfer,
// übrige Helfer gehen zum Verlaufenen, der ihnen am nächsten ist. Alle Handys rechnen gleich.
function assignment() {
  const all = members().filter(hasPos);
  const lost = all.filter(m => m.lost).sort((a, b) => a.uid.localeCompare(b.uid));
  if (!lost.length) return [];
  const free = all.filter(m => !m.lost).sort((a, b) => a.uid.localeCompare(b.uid));
  const out = [];
  for (const l of lost) { if (!free.length) break; free.sort((a, b) => dist(a, l) - dist(b, l) || a.uid.localeCompare(b.uid)); out.push([free.shift().uid, l.uid]); }
  free.forEach(h => out.push([h.uid, lost.slice().sort((a, b) => dist(h, a) - dist(h, b))[0].uid]));
  return out;
}

// ---------- Gruppe beitreten ----------
async function enter(code, create) {
  const name = $('in-name').value.trim();
  if (!name) { toast('Bitte gib zuerst deinen Namen ein.'); $('in-name').focus(); return; }
  S.name = name; store.set('finden-name', name);
  askSensors();
  try {
    if (create) { await B.createGroup(code); }
    else if (!(await B.groupExists(code))) { toast('Diese Gruppe gibt es nicht. Stimmt der Code?'); return; }
    const g = await new Promise(r => { let u = null, done = false; u = B.watchGroup(code, d => { if (done) return; done = true; r(d); setTimeout(() => u && u(), 0); }); });
    const ms = g.members || {};
    if (!ms[S.uid] && Object.keys(ms).length >= MAX) { toast('Die Gruppe ist voll (8 Personen).'); return; }
    S.code = code; store.set('finden-group', code);
    await B.setMember(code, S.uid, { name, joined: (ms[S.uid] && ms[S.uid].joined) || Date.now(), lost: false });
    listen();
    history.replaceState(null, '', location.pathname + location.search);
    if (create) { drawInvite(); show('s-lobby'); } else show('s-radar');
    sendPos(true);
  } catch (e) { console.error(e); toast('Keine Verbindung. Bitte später nochmal versuchen.'); }
}
function listen() {
  S.unsub && S.unsub(); S.loaded = false;
  S.unsub = B.watchGroup(S.code, g => { S.group = g; onGroup(); render(); });
}
async function leave() {
  const code = S.code;
  S.unsub && S.unsub(); S.unsub = null; S.code = ''; S.group = {}; S.target = null;
  if (code) await B.removeMember(code, S.uid).catch(() => {});
  store.set('finden-group', null); $('banner').classList.remove('on'); show('s-start');
}

function drawInvite() {
  $('t-code').textContent = S.code; $('t-group').textContent = 'Gruppe ' + S.code;
  $('b-wa').href = 'https://wa.me/?text=' + encodeURIComponent(inviteText());
  try { const q = qrcode(0, 'M'); q.addData(joinUrl()); q.make(); $('qr').innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true }); }
  catch (e) { $('qr').textContent = S.code; }
}

// ---------- Sensoren ----------
let watchId = null;
function startGps() {
  if (FAKE_POS) { S.me = { lat: FAKE_POS[0], lng: FAKE_POS[1], acc: 5, t: Date.now() }; return; }
  if (!('geolocation' in navigator)) { gpsNote('Dieses Handy kann keinen Standort bestimmen.'); return; }
  if (watchId != null) return;
  watchId = navigator.geolocation.watchPosition(p => {
    S.me = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, t: Date.now() };
    if (p.coords.heading != null && !isNaN(p.coords.heading) && p.coords.speed > 0.8 && S.headingSrc !== 'compass') { S.heading = p.coords.heading; S.headingSrc = 'gps'; }
    gpsNote(p.coords.accuracy > 50 ? `GPS ungenau (± ${Math.round(p.coords.accuracy)} m). Geh ins Freie, dann wird es besser.` : '');
    sendPos(); render();
  }, err => {
    gpsNote(err.code === 1 ? 'Standort ist nicht erlaubt. Erlaube ihn in den Einstellungen deines Browsers für diese Seite, sonst kann dich niemand finden.' : 'Standort wird gesucht …');
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
}
function gpsNote(t) { $('gps-note').textContent = t; $('gps-note').style.display = t ? '' : 'none'; }

function onOrient(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;
  else if (e.absolute && typeof e.alpha === 'number') h = 360 - e.alpha;
  if (h == null) return;
  const so = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  S.heading = (h + so + 360) % 360; S.headingSrc = 'compass';
}
let sensorsAsked = false;
async function askSensors() {
  if (sensorsAsked) return; sensorsAsked = true;
  try { if (typeof DeviceOrientationEvent !== 'undefined' && DeviceOrientationEvent.requestPermission) await DeviceOrientationEvent.requestPermission(); } catch (e) {}
  addEventListener('deviceorientationabsolute', onOrient);
  addEventListener('deviceorientation', onOrient);
  startGps();
}
if (FAKE_HEAD != null) { S.heading = FAKE_HEAD; S.headingSrc = 'compass'; }
if (FAKE_POS) window.fakeMove = (lat, lng) => { S.me = { lat, lng, acc: 5, t: Date.now() }; sendPos(true); render(); };

function sendPos(force) {
  if (!S.code || !S.me) return;
  const now = Date.now();
  if (!force && now - S.lastSent < SEND_EVERY) return;
  S.lastSent = now;
  B.setMember(S.code, S.uid, { lat: +S.me.lat.toFixed(6), lng: +S.me.lng.toFixed(6), acc: Math.round(S.me.acc || 0), t: now, name: S.name }).catch(() => {});
}

// Bildschirm wach halten, während man dem Pfeil folgt
let lock = null;
async function keepAwake(on) {
  try { if (on && !lock && navigator.wakeLock) { lock = await navigator.wakeLock.request('screen'); lock.addEventListener('release', () => lock = null); } else if (!on && lock) { lock.release(); lock = null; } } catch (e) {}
}

// ---------- Ereignisse aus der Gruppe ----------
function onGroup() {
  const me = myself();
  if (S.code && !me && S.screen !== 's-start') { /* entfernt worden oder abgelaufen: neu eintragen */ B.setMember(S.code, S.uid, { name: S.name, joined: Date.now(), lost: false }); return; }
  // Klingeln
  const p = S.group.pings && S.group.pings[S.uid];
  if (!S.loaded) { S.loaded = true; S.seenPing = (p && p.t) || 1; }
  if (p && p.t && p.t > S.seenPing) { S.seenPing = p.t; ring(p.from); }
  // Treffpunkt
  const mt = S.group.meet;
  if (mt && mt.t && mt.t !== S.seenMeet) { S.seenMeet = mt.t; if (mt.by !== S.uid) banner(`${mt.byName || 'Jemand'} hat einen Treffpunkt gesetzt`, 'Tippe auf „Hin“, um loszugehen.', { type: 'meet' }); }
  if (!mt && S.target && S.target.type === 'meet') { S.target = null; if (S.screen === 's-nav') { show('s-radar'); toast('Der Treffpunkt wurde aufgehoben.'); } }
  // Verlaufen
  const lost = members().filter(m => m.lost && m.uid !== S.uid);
  const key = lost.map(m => m.uid).join(',');
  if (key !== S.seenLost) {
    const added = lost.filter(m => !S.seenLost.split(',').includes(m.uid));
    S.seenLost = key;
    if (!lost.length) { if ($('banner').dataset.kind === 'lost') $('banner').classList.remove('on'); }
    else if (added.length && !(me && me.lost)) {
      const job = assignment().find(a => a[0] === S.uid); const mine = job && members().find(m => m.uid === job[1]);
      const names = lost.map(m => m.name);
      const title = names.length === 1 ? names[0] + ' hat sich verlaufen' : names.slice(0, -1).join(', ') + ' und ' + names.at(-1) + ' haben sich verlaufen';
      banner(title, mine ? (lost.length > 1 ? `Du suchst ${mine.name}, du bist am nächsten.` : 'Tippe auf „Hin“, um hinzulaufen.') : '', mine ? { type: 'member', uid: mine.uid } : null, 'lost');
      buzz([150, 80, 150]);
    }
  }
  // Ich bin verlaufen und jemand ist bei mir
  if (me && me.lost && hasPos(me)) {
    const near = others().find(o => hasPos(o) && !o.lost && Date.now() - (o.t || 0) < STALE && dist(me, o) < NEAR);
    if (near) { B.setMember(S.code, S.uid, { lost: false }); info('Gefunden!', `${near.name} ist bei dir.`, 'found-me-' + near.uid); }
  }
}
function banner(t, s, target, kind) {
  $('ban-t').textContent = t; $('ban-s').textContent = s;
  $('ban-go').style.display = target ? '' : 'none';
  $('banner').dataset.target = target ? JSON.stringify(target) : '';
  $('banner').dataset.kind = kind || '';
  $('banner').classList.add('on');
}
let audioCtx = null;
function ring(from) {
  buzz([400, 150, 400, 150, 400]);
  toast(`${from || 'Jemand'} sucht dich gerade, dein Handy klingelt.`);
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audioCtx.currentTime;
    for (let i = 0; i < 6; i++) { const o = audioCtx.createOscillator(), g = audioCtx.createGain(); o.frequency.value = i % 2 ? 1320 : 880; g.gain.value = .25; o.connect(g); g.connect(audioCtx.destination); o.start(t0 + i * .25); o.stop(t0 + i * .25 + .2); }
  } catch (e) {}
}

// ---------- Anzeigen ----------
function render() {
  const conn = S.online ? 'Online' : 'Kein Netz';
  $('net').textContent = conn; $('net').classList.toggle('bad', !S.online);
  $('net2').textContent = conn; $('net2').classList.toggle('bad', !S.online);
  if (S.screen === 's-lobby') renderLobby();
  if (S.screen === 's-radar') renderRadar();
  if (S.screen === 's-nav') renderNav();
}

function renderLobby() {
  const ms = members();
  $('lobby-list').innerHTML = ms.map(m => `<div class="mem"><span class="dot" style="background:${m.color}">${esc((m.name || '?')[0])}</span><span class="grow n">${esc(m.name || '?')}${m.uid === S.uid ? ' (du)' : ''}</span><span class="mute small">${m.uid === S.uid ? '' : 'ist dabei'}</span></div>`).join('')
    + `<p class="mute small center" style="margin:4px 0 0">${ms.length} von ${MAX} Personen dabei${ms.length < 2 ? '. Warte auf die anderen …' : ''}</p>`;
  $('b-add').hidden = ms.length >= MAX;
}

function renderRadar() {
  const me = S.me, h = S.heading || 0;
  $('compass-note').textContent = !me ? 'Dein Standort wird gesucht …' : S.headingSrc === 'compass' ? 'Halte das Handy flach vor dich.' : S.headingSrc === 'gps' ? 'Kein Kompass: Die Richtung stimmt nur beim Gehen.' : 'Kein Kompass gefunden: Oben ist Norden.';
  const os = others();
  const vis = os.map(m => ({ m, ok: me && hasPos(m), d: me && hasPos(m) ? dist(me, m) : null, rel: me && hasPos(m) ? norm(bearing(me, m) - h) : 0, old: !m.t || Date.now() - m.t > STALE }));
  const far = Math.max(40, ...vis.filter(v => v.ok).map(v => v.d));
  const range = [50, 100, 200, 300, 500, 1000, 2000, 5000, 10000].find(r => r >= far * 1.1) || 20000;
  let s = '';
  [1, 2, 3].forEach(k => s += `<circle r="${30 * k}" fill="none" stroke="var(--line)" stroke-width="1.2"/>`);
  s += `<text x="0" y="68" font-size="7" text-anchor="middle" fill="var(--mute)">${fmt(range * 2 / 3)}</text><text x="0" y="98" font-size="7" text-anchor="middle" fill="var(--mute)">${fmt(range)}</text>`;
  const n = -h * Math.PI / 180;
  s += `<text x="${(Math.sin(n) * 96).toFixed(1)}" y="${(-Math.cos(n) * 96 + 3).toFixed(1)}" font-size="9" font-weight="800" text-anchor="middle" fill="var(--acc)">N</text>`;
  const mt = S.group.meet;
  if (me && mt) { const r = Math.min(90, dist(me, mt) / range * 90), a = norm(bearing(me, mt) - h) * Math.PI / 180; s += `<g transform="translate(${(Math.sin(a) * r).toFixed(1)} ${(-Math.cos(a) * r).toFixed(1)})"><rect x="-6" y="-6" width="12" height="12" rx="2" fill="var(--ink)" transform="rotate(45)"/><text y="18" font-size="8" text-anchor="middle" fill="var(--ink)">Treffpunkt</text></g>`; }
  const hm = homePos();
  if (me && hm) { const r = Math.min(90, dist(me, hm) / range * 90), a = norm(bearing(me, hm) - h) * Math.PI / 180; s += `<g transform="translate(${(Math.sin(a) * r).toFixed(1)} ${(-Math.cos(a) * r).toFixed(1)})"><text y="5" font-size="15" text-anchor="middle">🏠</text></g>`; }
  vis.filter(v => v.ok).forEach(({ m, d, rel, old }) => {
    const r = Math.min(90, d / range * 90), a = rel * Math.PI / 180;
    s += `<g class="pin" data-uid="${esc(m.uid)}" style="cursor:pointer" opacity="${old ? .5 : 1}" transform="translate(${(Math.sin(a) * r).toFixed(1)} ${(-Math.cos(a) * r).toFixed(1)})">${m.lost ? '<circle r="13" fill="#ef4444" fill-opacity=".3"/>' : ''}<circle r="8" fill="${m.color}" stroke="var(--bg)" stroke-width="2.5"/><text y="3" font-size="8" text-anchor="middle" fill="#fff" font-weight="800">${esc((m.name || '?')[0])}</text><text y="19" font-size="8" text-anchor="middle" fill="var(--ink)">${esc(m.name || '')}</text></g>`;
  });
  s += `<path d="M0 -11 L7 7 L0 3 L-7 7 Z" fill="var(--acc)" stroke="var(--bg)" stroke-width="1.5"/>`;
  $('radar').innerHTML = s;

  const asg = assignment();
  const helpTxt = m => { const a = asg.find(x => x[0] === m.uid); const l = a && members().find(x => x.uid === a[1]); return l && !m.lost ? ` · sucht ${l.name}` : ''; };
  const list = $('mem-list');
  const sig = vis.map(v => v.m.uid + v.m.color + v.m.name).join('|');
  if (list.dataset.sig !== sig) {
    list.dataset.sig = sig;
    list.innerHTML = vis.length ? vis.map(({ m }) => `<div class="mem"><span class="dot" style="background:${m.color}">${esc((m.name || '?')[0])}</span><div class="grow"><div class="n">${esc(m.name || '?')}</div><div class="mute small sub"></div></div><button class="pri" data-find="${esc(m.uid)}">Finden</button></div>`).join('')
      : '<p class="mute center">Noch niemand da. Tippe auf „Einladen“ und schick den Code an die anderen.</p>';
  }
  vis.forEach(({ m, ok, d, rel, old }, i) => {
    const row = list.children[i]; if (!row || !row.querySelector) return;
    row.classList.toggle('old', old);
    const sub = !ok ? 'Noch kein Standort' : `${fmt(d)} · ${dirWord(rel)}${old ? ' · zuletzt ' + ago(m.t) : ''}${m.lost ? ' · hat sich verlaufen' : ''}${helpTxt(m)}`;
    const el = row.querySelector('.sub'); if (el && el.textContent !== sub) el.textContent = sub;
    const b = row.querySelector('button'); if (b) b.disabled = !ok;
  });
  const meLost = myself() && myself().lost;
  $('b-lost').textContent = meLost ? 'Ich bin wieder da' : 'Ich hab mich verlaufen';
  $('b-meet').textContent = mt ? 'Zum Treffpunkt' : 'Treffpunkt';
  $('b-home').hidden = !hm;
  if (hm && me) $('b-home').textContent = '🏠 Nach Hause · ' + fmt(dist(me, hm));
  else if (hm) $('b-home').textContent = '🏠 Nach Hause';
  $('b-sethome').textContent = hm ? '🏠 Zuhause ändern' : '🏠 Zuhause merken';
}

function targetPos() {
  if (!S.target) return null;
  if (S.target.type === 'meet') return S.group.meet || null;
  if (S.target.type === 'home') return homePos();
  return members().find(m => m.uid === S.target.uid) || null;
}
// ---------- Karte mit Fußweg ----------
const ROUTER = 'https://routing.openstreetmap.de/routed-foot/route/v1/driving/';
const MAP = { m: null, me: null, goal: null, goalKey: '', others: {}, line: null, fitKey: '', route: null, from: null, to: null, at: 0, busy: false };
S.view = store.get('finden-view') === 'map' ? 'map' : 'arrow';
function setView(v) {
  S.view = v; store.set('finden-view', v);
  $('v-arrow').classList.toggle('on', v === 'arrow'); $('v-map').classList.toggle('on', v === 'map');
  $('mapbox').hidden = v !== 'map'; $('s-nav').classList.toggle('s-map', v === 'map');
  if (v === 'map') { initMap(); MAP.fitKey = ''; setTimeout(() => { MAP.m && MAP.m.invalidateSize(); renderNav(); }, 50); }
  renderNav();
}
function initMap() {
  if (MAP.m || typeof L === 'undefined') return;
  MAP.m = L.map('map', { zoomControl: false, attributionControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(MAP.m);
  MAP.m.attributionControl.setPrefix(false);
}
const dot = (color, txt, size) => L.divIcon({ className: '', html: `<div class="mk" style="width:${size}px;height:${size}px;background:${color}">${esc(txt)}</div>`, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
function needRoute(me, t) {
  if (MAP.busy || Date.now() - MAP.at < 8000) return false;
  if (!MAP.route) return Date.now() - MAP.at > 8000 || !MAP.at;
  return dist(me, MAP.from) > 25 || dist(t, MAP.to) > 25;
}
async function fetchRoute(me, t) {
  MAP.busy = true; MAP.at = Date.now();
  const from = { lat: me.lat, lng: me.lng }, to = { lat: t.lat, lng: t.lng };
  try {
    const r = await fetch(`${ROUTER}${from.lng.toFixed(6)},${from.lat.toFixed(6)};${to.lng.toFixed(6)},${to.lat.toFixed(6)}?overview=full&geometries=geojson`);
    const j = await r.json();
    const rt = j && j.routes && j.routes[0];
    if (!rt) throw new Error('keine Route');
    MAP.route = { pts: rt.geometry.coordinates.map(c => [c[1], c[0]]), d: rt.distance, s: rt.distance / 1.2 };
  } catch (e) { MAP.route = { pts: null }; }
  MAP.from = from; MAP.to = to; MAP.busy = false;
  if (S.screen === 's-nav' && S.view === 'map') renderNav();
}
function renderMap(t, me, key) {
  initMap(); if (!MAP.m) { $('t-instr').textContent = 'Karte konnte nicht geladen werden.'; return; }
  const goalIcon = S.target.type === 'home' ? '🏠' : S.target.type === 'meet' ? '📍' : null;
  const gk = key + (goalIcon || t.color);
  if (MAP.goalKey !== gk) {
    MAP.goal && MAP.goal.remove(); MAP.goalKey = gk;
    MAP.goal = L.marker([t.lat, t.lng], { icon: goalIcon ? L.divIcon({ className: '', html: `<div class="mk-goal">${goalIcon}</div>`, iconSize: [30, 30], iconAnchor: [15, 28] }) : dot(t.color || '#ef4444', (t.name || '?')[0], 34), zIndexOffset: 500 }).addTo(MAP.m);
    MAP.route = null; MAP.at = 0; MAP.line && MAP.line.remove(); MAP.line = null;
  } else MAP.goal.setLatLng([t.lat, t.lng]);
  // die anderen klein dazu
  const seen = {};
  others().filter(hasPos).forEach(m => {
    if (S.target.type === 'member' && m.uid === S.target.uid) return;
    seen[m.uid] = 1;
    if (!MAP.others[m.uid]) MAP.others[m.uid] = L.marker([m.lat, m.lng], { icon: dot(m.color, (m.name || '?')[0], 24), opacity: .85 }).addTo(MAP.m);
    else MAP.others[m.uid].setLatLng([m.lat, m.lng]);
  });
  Object.keys(MAP.others).forEach(u => { if (!seen[u]) { MAP.others[u].remove(); delete MAP.others[u]; } });
  if (!me) { $('t-instr').textContent = 'Dein Standort wird gesucht …'; return; }
  if (!MAP.me) MAP.me = L.marker([me.lat, me.lng], { icon: dot('#2f6bff', '', 22), zIndexOffset: 1000 }).addTo(MAP.m); else MAP.me.setLatLng([me.lat, me.lng]);
  if (needRoute(me, t)) fetchRoute(me, t);
  const r = MAP.route, pts = r && r.pts ? [[me.lat, me.lng], ...r.pts] : [[me.lat, me.lng], [t.lat, t.lng]];
  if (!MAP.line) MAP.line = L.polyline(pts, { color: '#2f6bff', weight: 6, opacity: .85 }).addTo(MAP.m);
  else MAP.line.setLatLngs(pts);
  MAP.line.setStyle({ dashArray: r && r.pts ? null : '8 10' });
  if (MAP.fitKey !== gk) { MAP.fitKey = gk; MAP.m.fitBounds(L.latLngBounds([[me.lat, me.lng], [t.lat, t.lng]]).pad(0.3), { maxZoom: 18 }); }
  const d = dist(me, t);
  $('t-instr').textContent = d < NEAR ? 'Du bist ganz nah. Schau dich um!'
    : r && r.pts ? `Fußweg ${fmt(r.d)} · ca. ${Math.max(1, Math.round(r.s / 60))} Min.`
    : r ? `Luftlinie ${fmt(d)} · kein Fußweg gefunden` : `Luftlinie ${fmt(d)} · Weg wird gesucht …`;
}

function renderNav() {
  const t = targetPos(), me = S.me;
  if (!t) { show('s-radar'); return; }
  const isMeet = S.target.type === 'meet', isHome = S.target.type === 'home';
  $('t-to').textContent = isMeet ? 'Unterwegs zum Treffpunkt' : isHome ? 'Unterwegs nach Hause 🏠' : 'Unterwegs zu ' + (t.name || '?') + (t.t && Date.now() - t.t > STALE ? ' (zuletzt gesehen ' + ago(t.t) + ')' : '');
  $('b-ring').style.display = isMeet || isHome ? 'none' : '';
  $('b-stopmeet').style.display = isMeet ? '' : 'none';
  if (!me || !hasPos(t)) { $('t-dist').textContent = '–'; $('t-instr').textContent = 'Standort wird gesucht …'; return; }
  const d = dist(me, t), rel = norm(bearing(me, t) - (S.heading || 0));
  $('t-dist').textContent = fmt(d);
  $('arrow').style.transform = `rotate(${rel}deg)`;
  if (S.view === 'map') renderMap(t, me, S.target.type + (S.target.uid || ''));
  else $('t-instr').textContent = d < NEAR ? 'Du bist ganz nah. Schau dich um!' : S.headingSrc ? instr(rel) : 'Pfeil zeigt nach Norden ausgerichtet';
  $('t-hint').textContent = S.view === 'map' ? 'Fußweg: OpenStreetMap. Achte auf den Verkehr.' : 'Der Pfeil zeigt in Luftlinie. Folge Wegen und achte auf den Verkehr.';
  if (d < NEAR) {
    if (isHome) info('Du bist zu Hause!', 'Gut angekommen. 🏠', 'near-home' + (t.t || ''));
    else info(isMeet ? 'Am Treffpunkt!' : 'Fast da!', isMeet ? 'Warte hier auf die anderen.' : `${t.name} ist weniger als ${NEAR} m entfernt. Schau dich um oder lass das Handy klingeln.`, 'near-' + (isMeet ? 'meet' + S.group.meet.t : t.uid));
  }
}

function goTarget(t) { S.target = t; S.infoShown = ''; show('s-nav'); setView(S.view); }

// ---------- Knöpfe ----------
$('b-create').onclick = () => enter(newCode(), true);
$('b-join').onclick = () => {
  const c = $('in-code').value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.length !== 6) { toast('Der Code hat 6 Zeichen.'); $('in-code').focus(); return; }
  enter(c, false);
};
$('in-code').addEventListener('keydown', e => { if (e.key === 'Enter') $('b-join').click(); });
$('b-maps').onclick = () => {
  const t = targetPos();
  if (!t || !hasPos(t)) { toast('Noch kein Standort bekannt.'); return; }
  const url = 'https://www.google.com/maps/dir/?api=1&travelmode=walking&destination=' + t.lat.toFixed(6) + ',' + t.lng.toFixed(6);
  if (S.target && S.target.type === 'member') toast('Maps zeigt, wo ' + (t.name || 'die Person') + ' gerade ist. Bewegt sich jemand, öffne es neu.');
  window.open(url, '_blank');
};
$('v-arrow').onclick = () => setView('arrow');
$('v-map').onclick = () => setView('map');
$('b-home').onclick = () => goTarget({ type: 'home' });
$('b-sethome').onclick = () => $('m-home').classList.add('on');
$('m-home-no').onclick = () => $('m-home').classList.remove('on');
$('m-home-ok').onclick = () => {
  $('m-home').classList.remove('on');
  if (!S.me) { toast('Dein Standort wird noch gesucht. Versuch es gleich nochmal.'); return; }
  const home = { lat: +S.me.lat.toFixed(6), lng: +S.me.lng.toFixed(6), t: Date.now() };
  store.set('finden-home', JSON.stringify(home));
  B.setMember(S.code, S.uid, { home }).catch(() => {});
  toast('Zuhause gemerkt. Alle sehen jetzt „Nach Hause“.'); buzz(60); render();
};
$('b-go').onclick = () => show('s-radar');
$('b-add').onclick = async () => {
  if (navigator.share) { try { await navigator.share({ title: 'Finden', text: inviteText() }); return; } catch (e) { if (e && e.name === 'AbortError') return; } }
  window.open($('b-wa').href, '_blank');
};
$('b-invite').onclick = () => { drawInvite(); show('s-lobby'); };
$('b-copy').onclick = async () => { try { await navigator.clipboard.writeText(inviteText()); toast('Einladung kopiert. In jeder App einfügen.'); } catch (e) { toast('Code: ' + S.code); } };
$('radar').addEventListener('click', e => { const g = e.target.closest('.pin'); if (g) goTarget({ type: 'member', uid: g.dataset.uid }); });
$('mem-list').addEventListener('click', e => { const b = e.target.closest('[data-find]'); if (b) goTarget({ type: 'member', uid: b.dataset.find }); });
$('b-back').onclick = () => { S.target = null; show('s-radar'); };
$('b-ring').onclick = () => { const t = targetPos(); if (!t) return; B.ping(S.code, t.uid, S.name); toast(`${t.name}s Handy klingelt jetzt.`); };
$('b-meet').onclick = () => {
  if (S.group.meet) { goTarget({ type: 'meet' }); return; }
  const pts = members().filter(hasPos).filter(m => !m.t || Date.now() - m.t < 10 * 60e3);
  if (S.me && !pts.find(p => p.uid === S.uid)) pts.push(Object.assign({ uid: S.uid }, S.me));
  if (pts.length < 2) { toast('Für einen Treffpunkt braucht es mindestens 2 Personen mit Standort.'); return; }
  const meet = { lat: pts.reduce((a, p) => a + p.lat, 0) / pts.length, lng: pts.reduce((a, p) => a + p.lng, 0) / pts.length, by: S.uid, byName: S.name, t: Date.now() };
  S.seenMeet = meet.t; B.setMeet(S.code, meet); toast('Treffpunkt in der Mitte gesetzt. Alle bekommen Bescheid.');
  goTarget({ type: 'meet' });
};
$('b-stopmeet').onclick = () => { B.setMeet(S.code, null); S.target = null; show('s-radar'); };
$('b-lost').onclick = () => { if (myself() && myself().lost) { B.setMember(S.code, S.uid, { lost: false }); toast('Schön, dass du wieder da bist.'); } else $('m-lost').classList.add('on'); };
$('m-lost-no').onclick = () => $('m-lost').classList.remove('on');
$('m-lost-ok').onclick = () => { $('m-lost').classList.remove('on'); sendPos(true); B.setMember(S.code, S.uid, { lost: true, lostAt: Date.now() }); toast('Alle sehen jetzt einen Pfeil zu dir. Bleib stehen.'); buzz(60); };
$('b-rename').onclick = () => { $('in-rename').value = S.name; $('m-name').classList.add('on'); setTimeout(() => $('in-rename').focus(), 50); };
$('m-name-no').onclick = () => $('m-name').classList.remove('on');
const saveName = () => { const n = $('in-rename').value.trim().slice(0, 16); if (!n) { toast('Bitte einen Namen eingeben.'); return; } S.name = n; store.set('finden-name', n); $('in-name').value = n; B.setMember(S.code, S.uid, { name: n }); $('m-name').classList.remove('on'); toast('Name geändert.'); };
$('m-name-ok').onclick = saveName;
$('in-rename').addEventListener('keydown', e => { if (e.key === 'Enter') saveName(); });
$('b-leave').onclick = () => leave();
$('m-info-ok').onclick = () => $('m-info').classList.remove('on');
$('ban-go').onclick = () => { const t = $('banner').dataset.target; $('banner').classList.remove('on'); if (t) goTarget(JSON.parse(t)); };
$('ban-x').onclick = () => $('banner').classList.remove('on');

// ---------- Start ----------
(async () => {
  $('in-name').value = store.get('finden-name') || '';
  if (!window.FINDEN_FIREBASE && Q.get('backend') !== 'local') { $('setup-note').textContent = 'Hinweis: Firebase ist noch nicht eingerichtet. Die App läuft im Probemodus nur in diesem Browser.'; $('setup-note').style.display = ''; }
  try { S.uid = await B.init(); } catch (e) { console.error(e); toast('Keine Verbindung zum Server.'); return; }
  B.onConnection(on => { S.online = on; render(); });
  const fromLink = (location.hash || '').replace('#', '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const saved = store.get('finden-group');
  if (fromLink.length === 6) {
    $('in-code').value = fromLink;
    if (S.name || $('in-name').value) toast('Tippe auf „Beitreten“, um in die Gruppe zu kommen.'); else toast('Gib deinen Namen ein und tippe auf „Beitreten“.');
  } else if (saved && $('in-name').value) {
    S.name = $('in-name').value; S.code = saved;
    if (await B.groupExists(saved).catch(() => false)) { listen(); drawInvite(); show('s-radar'); askSensors(); }
    else { store.set('finden-group', null); S.code = ''; }
  }
  setInterval(() => { sendPos(); render(); }, 1000);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
}
