/* store.js — IndexedDB adapter for TrackEtcher (same shape as GameList and
   Bin & Shelf).
     subscribe(collection, cb) -> unsubscribe
     update(collection, id, patch)
     putMany(collection, records)
   Collections: 'tracks', 'playlists', 'syncLog'. sync.js reads and replaces
   them wholesale. Anything from a file or the cloud is reshaped by normalize()
   before it's stored. */

const DB_NAME = 'trackEtcher';
const DB_VERSION = 1;
export const COLLECTIONS = ['tracks', 'playlists', 'syncLog'];
const META = 'meta';

let dbp = null;

function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      COLLECTIONS.concat([META]).forEach((name) => {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
      });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
  return dbp;
}

function reqp(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/* Settle on the transaction, so a write is on disk before the UI hears about it. */
function tx(storeNames, mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, mode);
    let result;
    let failure = null;
    t.oncomplete = () => (failure ? reject(failure) : resolve(result));
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(failure || t.error || new Error('aborted'));
    Promise.resolve(fn(t)).then(
      (v) => { result = v; },
      (e) => { failure = e; try { t.abort(); } catch (_) { /* settled */ } }
    );
  }));
}

function wrap(err) {
  const e = err instanceof Error ? err : new Error(String(err));
  if (!e.code) e.code = err && err.name === 'QuotaExceededError' ? 'quota_exceeded' : 'failed';
  if (e.code === 'quota_exceeded') e.message = 'This device is out of storage space for the archive.';
  return e;
}

/* ---- in-memory mirror ---- */
const cache = Object.create(null);
const listeners = Object.create(null);
COLLECTIONS.forEach((c) => { cache[c] = null; listeners[c] = []; });

let channel = null;
try { channel = new BroadcastChannel('trackEtcher'); } catch (e) { /* not everywhere */ }
if (channel) {
  channel.onmessage = (ev) => {
    const c = ev.data && ev.data.collection;
    if (c && COLLECTIONS.indexOf(c) !== -1) load(c, true).then(() => emit(c), () => {});
  };
}

const clone = (v) => JSON.parse(JSON.stringify(v));

function emit(collection) {
  const rows = cache[collection] || [];
  listeners[collection].slice().forEach((cb) => {
    try { cb(rows); } catch (e) { console.error(e); }
  });
}

function announce(collections) {
  collections.forEach((c) => {
    emit(c);
    if (channel) { try { channel.postMessage({ collection: c }); } catch (e) { /* closed */ } }
  });
}

/* ---- local-change tracking for the sync engine ---- */
let seq = 0;
const changeHooks = [];

export function changeSeq() { return seq; }

export function onLocalChange(cb) {
  changeHooks.push(cb);
  return () => {
    const i = changeHooks.indexOf(cb);
    if (i !== -1) changeHooks.splice(i, 1);
  };
}

function localChanged() {
  seq++;
  const at = Date.now();
  setMeta('localUpdatedAt', at).catch(() => {});
  changeHooks.slice().forEach((cb) => { try { cb(at); } catch (e) { console.error(e); } });
}

function load(collection, force) {
  if (cache[collection] && !force) return Promise.resolve(cache[collection]);
  return tx(collection, 'readonly', (t) => reqp(t.objectStore(collection).getAll())).then(
    (rows) => { cache[collection] = rows || []; return cache[collection]; },
    (e) => { throw wrap(e); }
  );
}

/* ---------------- public API ----------------
   The rows handed to subscribers are the cached objects themselves (the
   archive can hold thousands of songs, so no copy per render). Treat them as
   read-only: change data through update() / putMany(). */

export function subscribe(collection, cb) {
  listeners[collection].push(cb);
  load(collection).then(
    () => cb(cache[collection] || []),
    (e) => { console.error('Could not read ' + collection, e); cb([]); }
  );
  return function unsubscribe() {
    const i = listeners[collection].indexOf(cb);
    if (i !== -1) listeners[collection].splice(i, 1);
  };
}

const NORM = { tracks: normTrack, playlists: normPlaylist, syncLog: normLog };

export function update(collection, id, patch) {
  let next;
  return load(collection)
    .then(() => tx(collection, 'readwrite', (t) => {
      const store = t.objectStore(collection);
      return reqp(store.get(id)).then((cur) => {
        if (!cur) throw new Error('That record no longer exists.');
        next = NORM[collection](Object.assign({}, cur, patch, { id }));
        return reqp(store.put(next));
      });
    }))
    .then(() => {
      cache[collection] = (cache[collection] || []).map((r) => (r.id === id ? next : r));
      announce([collection]);
      localChanged();
      return next;
    }, (e) => { throw wrap(e); });
}

/* Write several collections' changes in ONE transaction, with one re-render
   each and one sync push. changes = { tracks: [...], playlists: [...], ... } */
export function putMany(changes) {
  const names = COLLECTIONS.filter((c) => changes[c] && changes[c].length);
  if (!names.length) return Promise.resolve();
  const recs = {};
  names.forEach((c) => { recs[c] = changes[c].map((r) => NORM[c](r)); });
  return Promise.all(names.map((c) => load(c)))
    .then(() => tx(names, 'readwrite', (t) => {
      names.forEach((c) => {
        const store = t.objectStore(c);
        recs[c].forEach((r) => store.put(r));
      });
    }))
    .then(() => {
      names.forEach((c) => {
        const byId = new Map(cache[c].map((r) => [r.id, r]));
        recs[c].forEach((r) => byId.set(r.id, r));
        cache[c] = [...byId.values()];
      });
      announce(names);
      localChanged();
    }, (e) => { throw wrap(e); });
}

export function all(collection) {
  return load(collection).then((rows) => rows.map(clone));
}

/* ---- key/value side table ---- */
export function getMeta(key) {
  return tx(META, 'readonly', (t) => reqp(t.objectStore(META).get(key))).then((r) => (r ? r.value : undefined), () => undefined);
}

export function setMeta(key, value) {
  return tx(META, 'readwrite', (t) => reqp(t.objectStore(META).put({ id: key, value }))).then(() => value, (e) => { throw wrap(e); });
}

/* ---- backup / restore ---- */
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function exportAll() {
  return Promise.all(COLLECTIONS.map(all)).then(([tracks, playlists, syncLog]) => ({
    app: 'trackEtcher',
    version: 1,
    exportedAt: new Date().toISOString(),
    tracks: tracks.sort(byId),
    playlists: playlists.sort(byId),
    syncLog: syncLog.sort(byId),
  }));
}

/* ---- input hygiene: anything from a file or the cloud is reshaped to the
   fields the app knows, with the types it expects. ---- */
export const STATUSES = ['active', 'unavailable', 'removed'];
export const EVENTS = ['added', 'readded', 'removed', 'unavailable', 'restored', 'gone'];
const ISO_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

function str(v, max) {
  if (v == null || typeof v === 'object') return '';
  return String(v).slice(0, max);
}
const iso = (v) => (ISO_RE.test(v || '') ? v : '');
const url = (v) => (/^https:\/\//i.test(v || '') ? str(v, 1000) : '');
const count = (v) => { const n = Number(v); return isFinite(n) && n >= 0 && n < 1e7 ? Math.floor(n) : 0; };

export function normTrack(r) {
  const t = {
    id: str(r.id, 64),
    title: str(r.title, 300),
    artists: Array.isArray(r.artists) ? r.artists.map((a) => str(a, 200)).filter(Boolean).slice(0, 20) : [],
    album: str(r.album, 300),
    duration: str(r.duration, 20),
    thumb: url(r.thumb),
    explicit: !!r.explicit,
    status: STATUSES.indexOf(r.status) !== -1 ? r.status : 'active',
    statusChangedAt: iso(r.statusChangedAt),
    firstSeenAt: iso(r.firstSeenAt),
    lastSeenAt: iso(r.lastSeenAt),
    playlists: {},
    history: [],
    note: str(r.note, 5000),
  };
  if (r.playlists && typeof r.playlists === 'object' && !Array.isArray(r.playlists)) {
    Object.keys(r.playlists).slice(0, 500).forEach((pid) => {
      const m = r.playlists[pid];
      if (!m || typeof m !== 'object' || !/^[A-Za-z0-9_-]{1,128}$/.test(pid)) return;
      t.playlists[pid] = { since: iso(m.since), removedAt: iso(m.removedAt) };
    });
  }
  if (Array.isArray(r.history)) {
    t.history = r.history.filter((h) => h && EVENTS.indexOf(h.event) !== -1 && iso(h.at)).slice(-200).map((h) => {
      const e = { at: h.at, event: h.event };
      if (h.playlist) e.playlist = str(h.playlist, 128);
      return e;
    });
  }
  return t;
}

export function normPlaylist(r) {
  return {
    id: str(r.id, 128),
    title: str(r.title, 300) || str(r.id, 128),
    kind: ['liked', 'library', 'playlist'].indexOf(r.kind) !== -1 ? r.kind : 'playlist',
    owned: !!r.owned,
    trackCount: count(r.trackCount),
    firstSeenAt: iso(r.firstSeenAt),
    lastSeenAt: iso(r.lastSeenAt),
    gone: !!r.gone,
    goneAt: iso(r.goneAt),
    tracked: r.tracked !== false,
  };
}

export function normLog(r) {
  const l = { id: str(r.id, 40), at: iso(r.at), fetchedAt: iso(r.fetchedAt) };
  ['playlists', 'songs', 'added', 'unavailable', 'restored', 'removed', 'removedFrom'].forEach((k) => { l[k] = count(r[k]); });
  return l;
}

export function normalize(data) {
  const out = {};
  COLLECTIONS.forEach((c) => {
    const rows = Array.isArray(data && data[c]) ? data[c] : [];
    const m = new Map();
    rows.filter((r) => r && typeof r === 'object').forEach((r) => {
      const n = NORM[c](r);
      if (n.id) m.set(n.id, n);
    });
    out[c] = [...m.values()].sort(byId);
  });
  return out;
}

export function isBackup(d) {
  return !!(d && typeof d === 'object' && d.app === 'trackEtcher' && Array.isArray(d.tracks));
}

/* Content-only fingerprint, so sync can tell "same data" from "different data". */
export function fingerprint(data) {
  return JSON.stringify(normalize(data));
}

/* Replaces everything. Used by Restore and by sync pulls ({fromSync:true}). */
export function replaceAll(data, opts) {
  const fromSync = !!(opts && opts.fromSync);
  const next = normalize(data);
  return tx(COLLECTIONS, 'readwrite', (t) => {
    COLLECTIONS.forEach((c) => {
      const store = t.objectStore(c);
      store.clear();
      next[c].forEach((r) => store.put(r));
    });
  })
    .then(() => Promise.all(COLLECTIONS.map((c) => load(c, true))))
    .then(() => {
      announce(COLLECTIONS);
      if (!fromSync) localChanged();
    }, (e) => { throw wrap(e); });
}

export function persist() {
  if (!navigator.storage || !navigator.storage.persist) return Promise.resolve(false);
  const s = navigator.storage;
  const already = s.persisted ? s.persisted() : Promise.resolve(false);
  return already.then((p) => (p ? true : s.persist())).catch(() => false);
}
