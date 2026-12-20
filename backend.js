// Speicher für Gruppen: Firebase (echt) oder lokal (zum Testen in einem Browser).
// Beide haben dieselben Funktionen, app.js merkt keinen Unterschied.
'use strict';

function makeFirebaseBackend(config) {
  firebase.initializeApp(config);
  const db = firebase.database();
  const auth = firebase.auth();
  const g = code => db.ref('groups/' + code);
  return {
    kind: 'firebase',
    async init() {
      if (!auth.currentUser) await auth.signInAnonymously();
      return auth.currentUser.uid;
    },
    async groupExists(code) { return (await g(code).child('created').get()).exists(); },
    async createGroup(code) { await g(code).child('created').set(firebase.database.ServerValue.TIMESTAMP); },
    watchGroup(code, cb) {
      const ref = g(code); const h = s => cb(s.val() || {});
      ref.on('value', h); return () => ref.off('value', h);
    },
    setMember(code, uid, data) { return g(code).child('members/' + uid).update(data); },
    removeMember(code, uid) { return g(code).child('members/' + uid).remove(); },
    setMeet(code, meet) { return g(code).child('meet').set(meet); },
    ping(code, toUid, from) { return g(code).child('pings/' + toUid).set({ from, t: firebase.database.ServerValue.TIMESTAMP }); },
    onConnection(cb) { db.ref('.info/connected').on('value', s => cb(!!s.val())); },
    now() { return Date.now(); },
  };
}

function makeLocalBackend() {
  // Jeder Eintrag hat einen eigenen Schlüssel, damit sich gleichzeitige Änderungen nicht überschreiben.
  const P = 'fl:';
  const listeners = new Set();
  const fire = () => listeners.forEach(l => l());
  const get = k => { try { const v = localStorage.getItem(P + k); return v == null ? null : JSON.parse(v); } catch (e) { return null; } };
  const put = (k, v) => { v == null ? localStorage.removeItem(P + k) : localStorage.setItem(P + k, JSON.stringify(v)); fire(); };
  // 'storage' kommt in anderen Tabs erst, wenn die Änderung dort wirklich lesbar ist
  addEventListener('storage', e => { if (!e.key || e.key.startsWith(P)) listeners.forEach(l => l()); });
  const group = code => {
    const g = {}; const pre = P + code + ':';
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i); if (!k || !k.startsWith(pre)) continue;
      const parts = k.slice(pre.length).split(':'); const v = JSON.parse(localStorage.getItem(k));
      if (parts.length === 1) g[parts[0]] = v; else { g[parts[0]] = g[parts[0]] || {}; g[parts[0]][parts[1]] = v; }
    }
    return g;
  };
  return {
    kind: 'local',
    async init() {
      let uid = sessionStorage.getItem('finden-uid');
      if (!uid) { uid = 'u' + Math.random().toString(36).slice(2, 10); sessionStorage.setItem('finden-uid', uid); }
      return uid;
    },
    async groupExists(code) { return get(code + ':created') != null; },
    async createGroup(code) { put(code + ':created', Date.now()); },
    watchGroup(code, cb) { const l = () => cb(group(code)); listeners.add(l); l(); return () => listeners.delete(l); },
    setMember(code, uid, data) { put(code + ':members:' + uid, Object.assign(get(code + ':members:' + uid) || {}, data)); return Promise.resolve(); },
    removeMember(code, uid) { put(code + ':members:' + uid, null); return Promise.resolve(); },
    setMeet(code, meet) { put(code + ':meet', meet); return Promise.resolve(); },
    ping(code, toUid, from) { put(code + ':pings:' + toUid, { from, t: Date.now() }); return Promise.resolve(); },
    onConnection(cb) { cb(navigator.onLine); addEventListener('online', () => cb(true)); addEventListener('offline', () => cb(false)); },
    now() { return Date.now(); },
  };
}
