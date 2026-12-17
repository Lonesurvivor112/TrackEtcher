/* sync.js — GitHub cloud sync for TrackEtcher (same model as GameList,
   Bin & Shelf, VehicleVault and SnakApp).

   The app is public on GitHub Pages. The archive is one JSON file in a
   separate PRIVATE repo, read and written through the GitHub Contents API with
   a fine-grained token. IndexedDB stays the working copy, so the app still
   opens and edits offline; the cloud copy catches up when there is signal.

   How changes move:
   - every local edit marks the device "dirty" (kept in IndexedDB, so it
     survives the app closing with no signal) and pushes ~2 s later;
   - other devices notice a new cloud version within a minute, or as soon as
     the app comes back into view;
   - each push is a commit, so the repo history is a full version history.

   Conflicts (both sides changed since the last sync): the newer copy wins,
   and the losing copy is never thrown away. If this device loses, its copy is
   committed to conflicts/ in the private repo before the cloud copy is pulled;
   if the cloud loses, its copy is already in the repo history.

   The token and settings live only in this device's localStorage. They are
   never written into the database, the cloud file, or a backup export. */

import * as store from './store.js';

const SETTINGS_KEY = 'trackEtcher.sync';
const DEFAULT_PATH = 'trackEtcher-db.json';
const PUSH_DELAY_MS = 2000;
const POLL_MS = 60000;

const NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9_.\/-]{1,200}$/;
const PATH_RE = /^[A-Za-z0-9_.\/-]{1,200}\.json$/;

let cfg = null;          // { owner, repo, branch, path, token }
let state = 'off';       // off | syncing | ok | offline | error
let lastError = '';
let lastSyncedAt = null;
let baseSha = null;      // sha of the cloud file this device last matched
let dirty = false;       // local edits not yet in the cloud
let running = null;      // the sync in flight, if any
let again = false;       // something changed while a sync was in flight
let pushTimer = null;
let pollTimer = null;
let started = false;

let hooks = {
  status: function(){},                                 // (info) => void
  canApply: function(){ return true; },                 // safe to swap data under the UI?
  choose: function(){ return Promise.resolve(null); },  // first-connect choice
  notice: function(){}                                  // (message) => void
};

/* ---------------- settings (device only) ---------------- */

export function loadSettings(){
  try { return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {}; } catch (e) { return {}; }
}
function saveSettings(s){
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch (e) { /* private mode */ }
}

function validate(s){
  var c = {
    owner: String(s.owner || '').trim(),
    repo: String(s.repo || '').trim(),
    branch: String(s.branch || 'main').trim() || 'main',
    path: String(s.path || DEFAULT_PATH).trim().replace(/^\/+/, '') || DEFAULT_PATH,
    token: String(s.token || '').trim()
  };
  if (!NAME_RE.test(c.owner)) throw new Error('Enter your GitHub username.');
  if (!NAME_RE.test(c.repo)) throw new Error('Enter the private repo name (letters, numbers, - _ . only).');
  if (!BRANCH_RE.test(c.branch) || c.branch.indexOf('..') !== -1) throw new Error('That branch name is not valid.');
  if (!PATH_RE.test(c.path) || c.path.split('/').indexOf('..') !== -1) throw new Error('The file path must end in .json and stay inside the repo.');
  if (!c.token) throw new Error('Paste a fine-grained token.');
  /* Classic tokens (ghp_) usually reach every repo you own. Insist on a
     fine-grained one scoped to the single database repo. */
  if (!/^github_pat_[A-Za-z0-9_]{20,}$/.test(c.token)) {
    throw new Error('Use a fine-grained token (it starts with github_pat_), limited to the one private repo.');
  }
  return c;
}

function cfgKey(c){ return c ? [c.owner, c.repo, c.branch, c.path].join('|').toLowerCase() : ''; }

/* ---------------- status ---------------- */

function setState(next, err){
  state = next;
  lastError = err || '';
  hooks.status(info());
}

export function info(){
  return {
    state: state,
    connected: !!cfg,
    error: lastError,
    lastSyncedAt: lastSyncedAt,
    dirty: dirty,
    repo: cfg ? cfg.owner + '/' + cfg.repo : '',
    path: cfg ? cfg.path : ''
  };
}

/* ---------------- GitHub API ---------------- */

function headers(extra){
  return Object.assign({
    Authorization: 'Bearer ' + cfg.token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  }, extra || {});
}

function repoUrl(){
  return 'https://api.github.com/repos/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo);
}
function contentsUrl(path){
  return repoUrl() + '/contents/' + path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

function offlineError(){
  var e = new Error(navigator.onLine === false ? 'No connection. Changes are saved on this device and will upload later.' : 'Could not reach GitHub. Changes are saved on this device.');
  e.offline = true;
  return e;
}

async function call(url, opts){
  try {
    return await fetch(url, Object.assign({ cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer' }, opts));
  } catch (e) {
    throw offlineError();
  }
}

function apiError(res){
  var msg = {
    401: 'The token is invalid or has expired. Make a new one and reconnect.',
    403: res.headers && res.headers.get('x-ratelimit-remaining') === '0'
      ? 'GitHub rate limit reached. Sync will retry shortly.'
      : 'The token cannot write to this repo. It needs Contents: Read and write on it.',
    404: 'Repo, branch or folder not found, or the token is not allowed to see it.',
    409: 'The cloud copy changed at the same moment.',
    422: 'The cloud copy changed at the same moment.'
  }[res.status] || ('GitHub error ' + res.status + '.');
  var e = new Error(msg);
  e.status = res.status;
  e.conflict = res.status === 409 || res.status === 422;
  return e;
}

/* Refuse to sync into a public repo: the app repo is public, the archive
   is meant to stay private. */
async function checkRepo(){
  var res = await call(repoUrl(), { headers: headers() });
  if (res.status === 404) throw new Error('Repo ' + cfg.owner + '/' + cfg.repo + ' not found, or the token is not allowed to see it.');
  if (!res.ok) throw apiError(res);
  var j = await res.json();
  if (!j.private) {
    throw new Error(cfg.owner + '/' + cfg.repo + ' is PUBLIC. Use a separate private repo for the database, never the app repo.');
  }
  if (j.permissions && j.permissions.push === false) {
    throw new Error('The token can read this repo but not write to it. Give it Contents: Read and write.');
  }
}

function toB64(text){
  var bytes = new TextEncoder().encode(text);
  var bin = '';
  for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function fromB64(b64){
  var bin = atob(String(b64).replace(/\s/g, ''));
  var bytes = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/* -> { sha, text } or null when the file doesn't exist yet */
async function readRemote(path){
  path = path || cfg.path;
  var url = contentsUrl(path) + '?ref=' + encodeURIComponent(cfg.branch);
  var res = await call(url, { headers: headers() });
  if (res.status === 404) return null;
  if (!res.ok) throw apiError(res);
  var j = await res.json();
  if (Array.isArray(j) || j.type !== 'file') throw new Error(path + ' is a folder in the repo, not a file.');
  if (j.encoding === 'base64' && j.content) return { sha: j.sha, text: fromB64(j.content) };
  /* over 1 MB the JSON response leaves content out; fetch it raw instead */
  var raw = await call(url, { headers: headers({ Accept: 'application/vnd.github.raw+json' }) });
  if (!raw.ok) throw apiError(raw);
  return { sha: j.sha, text: await raw.text() };
}

async function writeRemote(text, sha, path, message){
  var body = {
    message: message || ('TrackEtcher sync ' + new Date().toISOString()),
    content: toB64(text),
    branch: cfg.branch
  };
  if (sha) body.sha = sha;
  var res = await call(contentsUrl(path || cfg.path), {
    method: 'PUT',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body)
  });
  if (!res.ok) throw apiError(res);
  return (await res.json()).content.sha;
}

/* ---------------- local side ---------------- */

async function localSnapshot(){
  var data = await store.exportAll();
  var at = await store.getMeta('localUpdatedAt');
  data.updatedAt = new Date(typeof at === 'number' ? at : 0).toISOString();
  return data;
}

function hasRealData(d){
  return Array.isArray(d.tracks) && d.tracks.length > 0;
}
function counts(d){
  var tracks = d.tracks || [];
  var lost = tracks.filter(function(t){ return t && t.status !== 'active'; }).length;
  return { tracks: tracks.length, playlists: (d.playlists || []).length, lost: lost };
}

function setDirty(v){
  dirty = v;
  store.setMeta('syncDirty', v).catch(function(){});
}
function setBase(sha){
  baseSha = sha;
  store.setMeta('syncBase', { key: cfgKey(cfg), sha: sha }).catch(function(){});
}

/* keep a copy of a version that is about to be replaced, inside the private repo */
async function keepCopy(data, reason){
  var dir = cfg.path.indexOf('/') !== -1 ? cfg.path.slice(0, cfg.path.lastIndexOf('/') + 1) : '';
  var base = cfg.path.split('/').pop().replace(/\.json$/, '');
  var when = new Date().toISOString().replace(/[:.]/g, '-');
  var path = dir + 'conflicts/' + base + '-' + when + '-' + reason + '.json';
  await writeRemote(JSON.stringify(data, null, 2), null, path, 'TrackEtcher: kept ' + reason + ' copy');
  return path;
}

/* ---------------- the sync itself ---------------- */

async function push(sha){
  var seqBefore = store.changeSeq();
  var local = await localSnapshot();
  try {
    setBase(await writeRemote(JSON.stringify(local, null, 2), sha));
  } catch (e) {
    if (e.conflict) { again = true; return; }  // someone else wrote first: run again
    throw e;
  }
  if (store.changeSeq() === seqBefore) setDirty(false);
  else again = true;                           // edited during the upload
}

async function pull(remoteData, sha, seqAtStart, force){
  if (!force && !hooks.canApply()) return false; // a sheet or a half-typed field is open
  if (store.changeSeq() !== seqAtStart) { again = true; return false; }
  await store.replaceAll(remoteData, { fromSync: true });
  var rt = Date.parse(remoteData.updatedAt);
  await store.setMeta('localUpdatedAt', isFinite(rt) ? rt : Date.now());
  setBase(sha);
  if (store.changeSeq() === seqAtStart) setDirty(false);
  else again = true;
  return true;
}

async function syncOnce(first){
  var seqAtStart = store.changeSeq();
  var remote = await readRemote();

  if (!remote) { await push(null); return; }            // first device: create the file

  if (remote.sha === baseSha) {                          // cloud unchanged since last sync
    if (dirty) await push(remote.sha);
    return;
  }

  var rdata;
  try { rdata = JSON.parse(remote.text); } catch (e) { rdata = null; }
  if (!store.isBackup(rdata)) {
    throw new Error('The cloud file ' + cfg.path + ' is not a TrackEtcher archive. Fix or delete it in the repo.');
  }

  var local = await localSnapshot();
  if (store.fingerprint(local) === store.fingerprint(rdata)) {   // same content, new sha
    setBase(remote.sha);
    setDirty(false);
    return;
  }

  /* an empty device never overwrites a real archive */
  if (!hasRealData(local) && hasRealData(rdata)) { await pull(rdata, remote.sha, seqAtStart, first); return; }

  if (first) {
    if (!hasRealData(local)) { await pull(rdata, remote.sha, seqAtStart, true); return; }
    var pick = await hooks.choose(counts(local), counts(rdata));
    if (pick === 'cloud') {
      await keepCopy(local, 'device-before-connect');
      await pull(rdata, remote.sha, store.changeSeq(), true);
    } else if (pick === 'device') {
      await push(remote.sha);
    } else {
      var c = new Error('Connection cancelled. Nothing was changed.');
      c.cancelled = true;
      throw c;
    }
    return;
  }

  if (!dirty) { await pull(rdata, remote.sha, seqAtStart); return; }

  /* both sides changed: newer wins, the other is kept */
  var lt = Date.parse(local.updatedAt) || 0;
  var rt = Date.parse(rdata.updatedAt) || 0;
  if (rt > lt) {
    if (!hooks.canApply()) return;               // wait until the UI is idle, then decide
    var kept = await keepCopy(local, 'this-device');
    if (await pull(rdata, remote.sha, seqAtStart, true)) {
      hooks.notice('Another device saved newer changes. This device\'s version was kept in ' + kept + '.');
    }
  } else {
    await push(remote.sha);
    hooks.notice('Kept this device\'s newer changes. The other version is in the repo history.');
  }
}

function run(first){
  if (!cfg) return Promise.reject(new Error('Cloud sync is not connected.'));
  if (running) { again = true; return running; }
  clearTimeout(pushTimer);
  pushTimer = null;
  setState('syncing');
  running = (async function(){
    try {
      var n = 0;
      do {
        again = false;
        await syncOnce(first);
        first = false;
      } while (again && ++n < 4);
      lastSyncedAt = Date.now();
      store.setMeta('lastCloudSyncAt', lastSyncedAt).catch(function(){});
      setState('ok');
    } catch (e) {
      setState(e.offline ? 'offline' : 'error', e.message || String(e));
      throw e;
    } finally {
      running = null;
    }
  })();
  return running;
}

function schedulePush(){
  if (!cfg) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(function(){ pushTimer = null; run().catch(function(){}); }, PUSH_DELAY_MS);
}

function startPolling(){
  clearInterval(pollTimer);
  pollTimer = setInterval(poke, POLL_MS);
}

/* Cheap "anything new?" check. Also retries after an error or offline spell. */
export function poke(){
  if (!cfg || running || pushTimer) return;
  if (document.visibilityState === 'hidden') return;
  run().catch(function(){});
}

/* ---------------- public API ---------------- */

export async function init(h){
  hooks = Object.assign(hooks, h || {});
  if (started) return;
  started = true;

  var meta = await Promise.all([store.getMeta('syncDirty'), store.getMeta('syncBase'), store.getMeta('lastCloudSyncAt')]);
  dirty = meta[0] === true;
  lastSyncedAt = typeof meta[2] === 'number' ? meta[2] : null;

  store.onLocalChange(function(){
    if (!dirty) setDirty(true);
    schedulePush();
  });

  document.addEventListener('visibilitychange', function(){
    if (document.visibilityState === 'visible') poke();
    else if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; run().catch(function(){}); } // leaving: flush now
  });
  window.addEventListener('online', poke);

  var s = loadSettings();
  if (!s.connected) { setState('off'); return; }
  try { cfg = validate(s); } catch (e) { cfg = null; setState('off'); return; }
  baseSha = meta[1] && meta[1].key === cfgKey(cfg) ? meta[1].sha : null;
  startPolling();
  run().catch(function(e){ console.warn('TrackEtcher: sync at startup failed.', e); });
}

export async function connect(input){
  if (running) await running.catch(function(){});
  cfg = validate(input);
  setState('syncing');
  try {
    await checkRepo();
    setBase(null);
    await run(true);
    saveSettings({ owner: cfg.owner, repo: cfg.repo, branch: cfg.branch, path: cfg.path, token: cfg.token, connected: true });
    startPolling();
  } catch (e) {
    cfg = null;
    setState('off');
    throw e;
  }
}

export async function syncNow(){
  return run();
}

/* Stop syncing on this device. The token is wiped from the device too. */
export function disconnect(){
  clearInterval(pollTimer);
  clearTimeout(pushTimer);
  pushTimer = null;
  cfg = null;
  baseSha = null;
  lastSyncedAt = null;
  store.setMeta('syncBase', null).catch(function(){});
  var s = loadSettings();
  saveSettings({ owner: s.owner, repo: s.repo, branch: s.branch, path: s.path, connected: false });
  setState('off');
}

export function defaults(){
  var s = loadSettings();
  return { owner: s.owner || '', repo: s.repo || '', branch: s.branch || 'main', path: s.path || DEFAULT_PATH, hasToken: !!s.token };
}

/* ---------------- extras for the YouTube Music sync ----------------
   YouTube Music can't be called from a browser, so a GitHub Action in the
   same private repo takes a snapshot of the library and commits it as a
   file. These read that file, add the workflow, and start or check a run. */

function needCfg(){
  if (!cfg) throw new Error('Connect cloud sync first.');
}

export async function readFile(path){
  needCfg();
  return readRemote(path);
}

export async function writeFile(path, text, message){
  needCfg();
  var cur = await readRemote(path).catch(function(e){ if (e.status === 404) return null; throw e; });
  if (cur && cur.text === text) return cur.sha;
  return writeRemote(text, cur ? cur.sha : null, path, message);
}

/* -> true when a run was started. A 403/404 is thrown with .status set. */
export async function runWorkflow(file){
  needCfg();
  var res = await call(repoUrl() + '/actions/workflows/' + encodeURIComponent(file) + '/dispatches', {
    method: 'POST',
    headers: headers({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ref: cfg.branch })
  });
  if (res.status === 204) return true;
  var e = new Error('GitHub error ' + res.status + '.');
  e.status = res.status;
  throw e;
}

/* The newest run of a workflow: { status, conclusion, url, createdAt } or null. */
export async function latestRun(file){
  needCfg();
  var res = await call(repoUrl() + '/actions/workflows/' + encodeURIComponent(file) + '/runs?per_page=1', { headers: headers() });
  if (!res.ok) return null;
  var r = ((await res.json()).workflow_runs || [])[0];
  return r ? { status: r.status, conclusion: r.conclusion, url: r.html_url, createdAt: r.created_at } : null;
}

export function repoWebUrl(){
  return cfg ? 'https://github.com/' + encodeURIComponent(cfg.owner) + '/' + encodeURIComponent(cfg.repo) : '';
}
