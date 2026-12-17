/* app.js — TrackEtcher UI. Static app: the archive lives in IndexedDB
   (store.js), optionally mirrored to a private GitHub repo (sync.js).
   YouTube Music snapshots come from a GitHub Action or a local script, and
   ytm.js merges them into the archive. */
import * as store from './store.js';
import * as sync from './sync.js';
import * as ytm from './ytm.js';

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const BACKUP_INTERVAL = 30 * 24 * 60 * 60 * 1000;
const PAGE = 200;

const prefs = {
  get(k, d) { try { return localStorage.getItem('trackEtcher.' + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('trackEtcher.' + k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem('trackEtcher.' + k); } catch { /* private mode */ } },
};

const state = {
  ready: false,
  tracks: [],
  playlists: [],
  syncLog: [],
  trackMap: new Map(),
  plMap: new Map(),
  lastBackup: null,
  sync: sync.info(),
  ui: {
    lostTab: 'all', lostQuery: '',
    songsQuery: '', songsStatus: '', songsPlaylist: '', songsSort: prefs.get('songsSort', 'title'),
    plQuery: '', plSort: 'recent',
    limit: PAGE,
  },
};

const view = $('#view');
const dlg = $('#dlg');
const dlgBody = $('#dlg-body');

// ---------- helpers ----------
let toastTimer;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = ''), 4000);
}

const plural = (n, w, many) => `${n.toLocaleString()} ${n === 1 ? w : many || w + 's'}`;
const stamp = () => new Date().toISOString().slice(0, 10);
const safeUrl = (u) => (/^https:\/\//i.test(u || '') ? u : '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const collator = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
function fmtWhen(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function daysAgo(ts) {
  const d = Math.floor((Date.now() - ts) / 86400000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
}
function timeLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return new Date().toDateString() === d.toDateString()
    ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/* Search: every word must appear in title, artists or album. */
function tokens(q) { return String(q || '').toLowerCase().split(/\s+/).filter(Boolean); }
function hay(t) { return (t.title + ' ' + (t.artists || []).join(' ') + ' ' + t.album).toLowerCase(); }
function matches(t, toks) { if (!toks.length) return true; const h = hay(t); return toks.every((w) => h.includes(w)); }
function hl(text, toks) {
  const s = String(text || '');
  if (!toks.length || !s) return esc(s);
  const re = new RegExp('(' + toks.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')', 'gi');
  let out = '';
  let last = 0;
  s.replace(re, (m, _g, i) => { out += esc(s.slice(last, i)) + '<mark>' + esc(m) + '</mark>'; last = i + m.length; return m; });
  return out + esc(s.slice(last));
}

function placeholder(title) {
  const words = String(title || '?').split(/\s+/).filter(Boolean);
  const initials = words.slice(0, 2).map((w) => w[0]).join('').toUpperCase() || '♪';
  let hue = 0;
  for (const c of String(title)) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  return `<div class="ph" style="--h:${hue}">${esc(initials)}</div>`;
}
function thumb(t, big) {
  let src = safeUrl(t.thumb);
  if (src && big) src = src.replace(/=w\d+-h\d+/, '=w240-h240');
  const label = ytm.displayTitle(t);
  return src ? `<img src="${esc(src)}" data-title="${esc(label)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : placeholder(label);
}
// Broken thumbnail (deleted songs lose theirs) → a generated placeholder.
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img instanceof HTMLImageElement && img.dataset.title !== undefined) img.outerHTML = placeholder(img.dataset.title);
}, true);

/* ---------- derived data ---------- */
const isLost = (t) => t.status === 'unavailable' || t.status === 'removed';
const leftPlaylists = (t) => Object.keys(t.playlists || {}).filter((pid) => t.playlists[pid].removedAt);
const currentPlaylists = (t) => Object.keys(t.playlists || {}).filter((pid) => !t.playlists[pid].removedAt);
const plName = (pid) => (state.plMap.get(pid) || {}).title || (pid === ytm.LIKED_ID ? 'Liked Music' : pid === ytm.LIBRARY_ID ? 'Library songs' : 'A deleted playlist');
function lastLeftAt(t) { return leftPlaylists(t).map((pid) => t.playlists[pid].removedAt).sort().pop() || ''; }

const STATUS_LABEL = { active: 'In library', unavailable: 'Unavailable', removed: 'Removed', left: 'Left a playlist', gone: 'Deleted' };
function badge(kind) { return `<span class="badge b-${kind}">${esc(STATUS_LABEL[kind] || kind)}</span>`; }

function playlistOrder(a, b) {
  const rank = (p) => (p.kind === 'liked' ? 0 : p.kind === 'library' ? 1 : 2);
  return (a.gone - b.gone) || (rank(a) - rank(b)) || collator.compare(a.title, b.title);
}

// ---------- rendering plumbing ----------
let renderQueued = false;
function scheduleRender() {
  if (renderQueued || !state.ready) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    // keep the caret in a search box if a sync lands while typing
    const a = document.activeElement;
    const keep = a && a.id && view.contains(a) ? { id: a.id, s: a.selectionStart, e: a.selectionEnd } : null;
    route();
    if (keep) {
      const el = document.getElementById(keep.id);
      if (el) { el.focus(); try { el.setSelectionRange(keep.s, keep.e); } catch { /* select */ } }
    }
  });
}

function route() {
  if (!state.ready) return;
  const parts = (location.hash.slice(1) || '/').split('/');
  const page = parts[1] || '';
  const id = decodeURIComponent(parts[2] || '');
  const nav = page === 'playlist' ? 'playlists' : page || 'home';
  document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === nav));
  const lost = state.tracks.filter(isLost).length;
  const lc = $('#lost-count');
  lc.hidden = !lost;
  lc.textContent = lost > 999 ? '999+' : String(lost);
  if (page === 'lost') renderLost();
  else if (page === 'songs') renderSongs();
  else if (page === 'playlists') renderPlaylists();
  else if (page === 'playlist') renderPlaylist(id);
  else renderHome();
}
window.addEventListener('hashchange', () => { state.ui.limit = PAGE; route(); window.scrollTo(0, 0); });

/* A track row. side: 'status' (badge + date noticed) | 'left' | 'plain';
   rightHtml replaces the right-hand column. */
function trackRow(t, toks, side = 'plain', rightHtml = null) {
  const lost = isLost(t);
  const title = ytm.hasRealTitle(t.title) ? hl(t.title, toks) : '<span class="unknown">Unknown song</span>';
  const sub = [hl(ytm.displayArtists(t), toks), t.album ? hl(t.album, toks) : ''].filter(Boolean).join(' · ');
  let right = '';
  if (side === 'status' && lost) right = `${badge(t.status)}<span class="date">${esc(fmtDate(t.statusChangedAt))}</span>`;
  else if (side === 'left') {
    const pids = leftPlaylists(t);
    right = `${lost ? badge(t.status) : badge('left')}<span class="date">${esc(fmtDate(lastLeftAt(t)))}</span>`;
    return `<li><button class="trow${lost ? ' lost' : ''}" data-track="${esc(t.id)}">
      <span class="thumb">${thumb(t)}</span>
      <span class="tmain"><div class="ttitle">${title}</div><div class="tsub">Removed from ${esc(pids.map(plName).join(', '))}</div></span>
      <span class="tside">${right}</span></button></li>`;
  } else {
    right = `${lost ? badge(t.status) : ''}<span>${esc(t.duration || '')}</span>`;
  }
  if (rightHtml != null) right = rightHtml;
  return `<li><button class="trow${lost ? ' lost' : ''}" data-track="${esc(t.id)}">
    <span class="thumb">${thumb(t)}</span>
    <span class="tmain"><div class="ttitle">${title}</div><div class="tsub">${sub || '<span class="unknown">Unknown artist</span>'}</div></span>
    <span class="tside">${right}</span></button></li>`;
}

/* Fill a container with rows, PAGE at a time. */
function listInto(el, rows, toks, side, emptyHtml) {
  if (!rows.length) { el.innerHTML = emptyHtml; return; }
  const shown = rows.slice(0, state.ui.limit);
  el.innerHTML = `<ul class="tracks">${shown.map((t) => trackRow(t, toks, side)).join('')}</ul>
    ${rows.length > shown.length ? `<div class="more"><button class="btn" data-more>Show more (${(rows.length - shown.length).toLocaleString()} left)</button></div>` : ''}`;
  el.querySelector('[data-more]')?.addEventListener('click', () => { state.ui.limit += PAGE * 2; listInto(el, rows, toks, side, emptyHtml); });
}
view.addEventListener('click', (e) => {
  const b = e.target.closest('[data-track]');
  if (b) openTrack(b.dataset.track);
  if (e.target.closest('[data-open-settings]')) openSettings();
  if (e.target.closest('[data-ytm-setup]')) openYtmSetup('');
  if (e.target.closest('[data-ytm-sync]')) startYtm();
  if (e.target.closest('[data-ytm-import]')) pickSnapshotFile();
});

// ---------- home ----------
function backupBanner() {
  if (!state.tracks.length) return '';
  if (state.lastBackup && Date.now() - state.lastBackup < BACKUP_INTERVAL) return '';
  if (state.sync.connected && state.sync.lastSyncedAt && Date.now() - state.sync.lastSyncedAt < BACKUP_INTERVAL) return '';
  const line = state.lastBackup ? `Your last backup was ${daysAgo(state.lastBackup)}.` : 'Your archive is only on this device.';
  return `<div class="banner"><p>${line} Turn on cloud sync or save a backup file so it can't be lost.</p>
    <button class="btn" data-open-settings>Back up</button></div>`;
}

function newestLog() {
  return state.syncLog.reduce((m, l) => (!m || l.fetchedAt > m.fetchedAt ? l : m), null);
}

function renderHome() {
  if (!state.tracks.length) {
    view.innerHTML = `
      <div class="empty">
        <img src="./icons/icon.svg" alt="" class="logo-big">
        <h1>Start your archive</h1>
        <p>TrackEtcher keeps a record of every song in your YouTube Music library and playlists. If a song is ever deleted or greyed out, you'll still know exactly what it was, when it disappeared, and which playlists it was in.</p>
        <div class="actions">
          <button class="btn primary" data-ytm-setup>Set up YouTube Music sync</button>
          <button class="btn" data-ytm-import>Import a snapshot file</button>
        </div>
        <div class="howto panel">
          <h2>How it works</h2>
          <ol class="steps">
            <li><strong>Take a snapshot.</strong> A small script reads your Liked Music, the songs saved to your library and every playlist. It runs as a GitHub Action in your private repo (one click from here), or on your own PC.</li>
            <li><strong>TrackEtcher archives it.</strong> Every song's name, artist and album is saved, along with the playlists it's in.</li>
            <li><strong>Sync now and then.</strong> Each sync compares against the archive. Songs that vanished or went unavailable land in <strong>Lost &amp; Found</strong>, still with their names.</li>
          </ol>
        </div>
      </div>`;
    return;
  }

  const lost = state.tracks.filter(isLost);
  const unavailable = lost.filter((t) => t.status === 'unavailable').length;
  const removed = lost.length - unavailable;
  const inLib = state.tracks.length - lost.length;
  const tracked = state.playlists.filter((p) => !p.gone && p.tracked).length;
  const last = newestLog();
  const recent = lost.slice().sort((a, b) => (b.statusChangedAt || '').localeCompare(a.statusChangedAt || '')).slice(0, 8);
  const logs = state.syncLog.slice().sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt)).slice(0, 8);
  const chg = (l) => {
    const bits = [];
    if (l.added) bits.push(`<b>${l.added.toLocaleString()}</b> new`);
    if (l.unavailable) bits.push(`<b>${l.unavailable}</b> unavailable`);
    if (l.removed) bits.push(`<b>${l.removed}</b> removed`);
    if (l.removedFrom && !l.removed) bits.push(`<b>${l.removedFrom}</b> left a playlist`);
    if (l.restored) bits.push(`<b>${l.restored}</b> back`);
    return bits.join(' · ') || 'no changes';
  };

  view.innerHTML = `
    ${backupBanner()}
    <div class="lastsync">
      <p>${last ? `Last YouTube Music snapshot: <strong>${esc(fmtWhen(last.fetchedAt))}</strong> <span class="muted">(${esc(daysAgo(Date.parse(last.fetchedAt)))})</span>` : 'No snapshot yet.'}</p>
      <div class="actions">
        ${state.sync.connected ? '<button class="btn primary" data-ytm-sync>Sync YouTube Music</button>' : '<button class="btn" data-ytm-setup>Set up one-click sync</button>'}
        <button class="btn ghost" data-ytm-import>Import file</button>
      </div>
    </div>
    <div class="tiles">
      <a class="tile accent" href="#/songs"><b>${state.tracks.length.toLocaleString()}</b><span>Songs archived</span></a>
      <a class="tile" href="#/songs"><b>${inLib.toLocaleString()}</b><span>Still in your library</span></a>
      <a class="tile t-unavailable" href="#/lost" data-lost-tab="unavailable"><b>${unavailable.toLocaleString()}</b><span>Unavailable on YouTube Music</span></a>
      <a class="tile t-removed" href="#/lost" data-lost-tab="removed"><b>${removed.toLocaleString()}</b><span>Gone from your library</span></a>
      <a class="tile" href="#/playlists"><b>${tracked}</b><span>Playlists tracked</span></a>
    </div>
    <div class="grid2">
      <section class="panel"><h2>Recently lost ${lost.length ? '<a href="#/lost">See all</a>' : ''}</h2>
        ${recent.length ? `<ul class="tracks flat">${recent.map((t) => trackRow(t, [], 'status')).join('')}</ul>` : '<p class="muted">Nothing lost yet. When a song disappears from YouTube Music, it shows up here with its name.</p>'}
      </section>
      <section class="panel"><h2>Sync history</h2>
        <ul class="loglist">${logs.map((l) => `<li><span>${esc(fmtWhen(l.fetchedAt))}</span><span class="chg">${chg(l)}</span></li>`).join('')}</ul>
      </section>
    </div>`;
  view.querySelectorAll('[data-lost-tab]').forEach((a) => a.addEventListener('click', () => { state.ui.lostTab = a.dataset.lostTab; }));
}

// ---------- lost & found ----------
function renderLost() {
  const ui = state.ui;
  const lists = {
    all: state.tracks.filter(isLost),
    unavailable: state.tracks.filter((t) => t.status === 'unavailable'),
    removed: state.tracks.filter((t) => t.status === 'removed'),
    left: state.tracks.filter((t) => leftPlaylists(t).length),
  };
  const tabs = [['all', 'All lost'], ['unavailable', 'Unavailable'], ['removed', 'Removed'], ['left', 'Left a playlist']];
  view.innerHTML = `
    <div class="page-head"><div><h1>Lost &amp; Found</h1>
      <p class="muted">Songs that went unavailable or disappeared from your library, with the names they had when they were last seen.</p></div></div>
    <div class="tabs">${tabs.map(([k, l]) => `<button class="tab${ui.lostTab === k ? ' active' : ''}" data-tab="${k}">${l} <span class="count">${lists[k].length.toLocaleString()}</span></button>`).join('')}</div>
    <div class="toolbar"><input id="lost-q" type="search" placeholder="Search lost songs by title, artist or album" value="${esc(ui.lostQuery)}" autocomplete="off"></div>
    <div id="lost-list"></div>`;
  const draw = () => {
    const toks = tokens(ui.lostQuery);
    const key = ui.lostTab === 'left' ? lastLeftAt : (t) => t.statusChangedAt || '';
    const rows = lists[ui.lostTab].filter((t) => matches(t, toks)).sort((a, b) => key(b).localeCompare(key(a)));
    const empty = state.tracks.length
      ? `<div class="empty"><p>${toks.length ? 'No lost songs match that search.' : ui.lostTab === 'left' ? 'No songs have left a playlist yet.' : 'Nothing here. Every song in your archive is still on YouTube Music.'}</p></div>`
      : '<div class="empty"><p>Your archive is empty. Sync YouTube Music first.</p></div>';
    listInto($('#lost-list'), rows, toks, ui.lostTab === 'left' ? 'left' : 'status', empty);
  };
  view.querySelectorAll('[data-tab]').forEach((b) => b.addEventListener('click', () => { ui.lostTab = b.dataset.tab; ui.limit = PAGE; renderLost(); }));
  $('#lost-q').addEventListener('input', (e) => { ui.lostQuery = e.target.value; ui.limit = PAGE; draw(); });
  draw();
}

// ---------- all songs ----------
const SORTS = {
  title: ['Title', (a, b) => collator.compare(ytm.displayTitle(a), ytm.displayTitle(b))],
  artist: ['Artist', (a, b) => collator.compare(ytm.displayArtists(a), ytm.displayArtists(b)) || collator.compare(a.title, b.title)],
  recent: ['Newest in archive', (a, b) => (b.firstSeenAt || '').localeCompare(a.firstSeenAt || '') || collator.compare(a.title, b.title)],
  changed: ['Recently changed', (a, b) => (b.statusChangedAt || '').localeCompare(a.statusChangedAt || '')],
};

function renderSongs() {
  const ui = state.ui;
  const pls = state.playlists.slice().sort(playlistOrder);
  view.innerHTML = `
    <div class="page-head"><div><h1>Songs</h1><p class="muted">Everything in your archive: ${plural(state.tracks.length, 'song')}.</p></div></div>
    <div class="toolbar">
      <input id="songs-q" type="search" placeholder="Search by title, artist or album" value="${esc(ui.songsQuery)}" autocomplete="off">
      <select id="songs-status" aria-label="Status">
        <option value="">Any status</option>
        <option value="active" ${ui.songsStatus === 'active' ? 'selected' : ''}>In library</option>
        <option value="unavailable" ${ui.songsStatus === 'unavailable' ? 'selected' : ''}>Unavailable</option>
        <option value="removed" ${ui.songsStatus === 'removed' ? 'selected' : ''}>Removed</option>
      </select>
      <select id="songs-pl" aria-label="Playlist">
        <option value="">All playlists</option>
        ${pls.map((p) => `<option value="${esc(p.id)}" ${ui.songsPlaylist === p.id ? 'selected' : ''}>${esc(p.title)}${p.gone ? ' (deleted)' : ''}</option>`).join('')}
      </select>
      <select id="songs-sort" aria-label="Sort">${Object.entries(SORTS).map(([k, [l]]) => `<option value="${k}" ${ui.songsSort === k ? 'selected' : ''}>${l}</option>`).join('')}</select>
    </div>
    <p class="muted small" id="songs-n"></p>
    <div id="songs-list"></div>`;
  const draw = () => {
    const toks = tokens(ui.songsQuery);
    const rows = state.tracks.filter((t) => (!ui.songsStatus || t.status === ui.songsStatus)
      && (!ui.songsPlaylist || (t.playlists && t.playlists[ui.songsPlaylist]))
      && matches(t, toks)).sort((SORTS[ui.songsSort] || SORTS.title)[1]);
    $('#songs-n').textContent = rows.length === state.tracks.length ? '' : `${plural(rows.length, 'match', 'matches')}`;
    listInto($('#songs-list'), rows, toks, 'plain',
      `<div class="empty"><p>${state.tracks.length ? 'No songs match.' : 'Your archive is empty. Sync YouTube Music first.'}</p></div>`);
  };
  $('#songs-q').addEventListener('input', (e) => { ui.songsQuery = e.target.value; ui.limit = PAGE; draw(); });
  $('#songs-status').addEventListener('change', (e) => { ui.songsStatus = e.target.value; ui.limit = PAGE; draw(); });
  $('#songs-pl').addEventListener('change', (e) => { ui.songsPlaylist = e.target.value; ui.limit = PAGE; draw(); });
  $('#songs-sort').addEventListener('change', (e) => { ui.songsSort = e.target.value; prefs.set('songsSort', ui.songsSort); ui.limit = PAGE; draw(); });
  draw();
}

// ---------- playlists ----------
const ICON = {
  liked: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v11M15 5.9 14 10h5.8a2 2 0 0 1 2 2.3l-1.4 7A2 2 0 0 1 18.4 21H7V10l4-8a3 3 0 0 1 4 3.9z"/><path d="M3 10h4v11H3z"/></svg>',
  library: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4v16M9 4v16M14 4l6 15.5"/></svg>',
  playlist: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h12M3 12h12M3 18h7"/><circle cx="17" cy="17" r="3"/><path d="M20 17V5l2 1"/></svg>',
};

function playlistStats() {
  const s = new Map();
  for (const t of state.tracks) {
    for (const pid of Object.keys(t.playlists || {})) {
      let r = s.get(pid);
      if (!r) { r = { now: 0, left: 0, lost: 0 }; s.set(pid, r); }
      if (t.playlists[pid].removedAt) r.left++;
      else { r.now++; if (isLost(t)) r.lost++; }
    }
  }
  return s;
}

function renderPlaylists() {
  const stats = playlistStats();
  const pls = state.playlists.slice().sort(playlistOrder);
  const live = pls.filter((p) => !p.gone);
  const gone = pls.filter((p) => p.gone);
  const row = (p) => {
    const s = stats.get(p.id) || { now: 0, left: 0, lost: 0 };
    const bits = [plural(s.now, 'song')];
    if (s.lost) bits.push(`${s.lost} lost`);
    if (s.left) bits.push(`${s.left} removed from it`);
    if (p.gone) bits.push('deleted ' + fmtDate(p.goneAt));
    else if (!p.owned && p.kind === 'playlist') bits.push('saved from someone else');
    return `<li><div class="prow${p.tracked ? '' : ' untracked'}">
      <span class="pico">${ICON[p.kind] || ICON.playlist}</span>
      <a class="pmain" href="#/playlist/${encodeURIComponent(p.id)}"><div class="ttitle">${esc(p.title)}</div><div class="tsub">${esc(bits.join(' · '))}</div></a>
      ${p.gone ? badge('gone') : `<label class="switch" title="Track changes to this playlist"><input type="checkbox" data-track-pl="${esc(p.id)}" ${p.tracked ? 'checked' : ''}><i></i><span class="muted">Track</span></label>`}
    </div></li>`;
  };
  view.innerHTML = `
    <div class="page-head"><div><h1>Playlists</h1>
      <p class="muted">Every playlist in your YouTube Music library. Turn <strong>Track</strong> off for playlists you don't want archived (for example, auto-generated mixes); their songs stay as they are until you turn it back on.</p></div></div>
    ${live.length ? `<ul class="tracks">${live.map(row).join('')}</ul>` : '<div class="empty"><p>No playlists yet. Sync YouTube Music first.</p></div>'}
    ${gone.length ? `<details class="section"><summary>Deleted playlists (${gone.length})</summary><ul class="tracks">${gone.map(row).join('')}</ul></details>` : ''}`;
  view.querySelectorAll('[data-track-pl]').forEach((cb) => cb.addEventListener('change', () => {
    store.update('playlists', cb.dataset.trackPl, { tracked: cb.checked })
      .then(() => toast(cb.checked ? 'Tracking this playlist again from the next sync.' : 'This playlist is no longer tracked. Its songs stay in the archive.'),
        (e) => toast(e.message, 'error'));
  }));
}

function renderPlaylist(id) {
  const p = state.plMap.get(id);
  if (!p) { view.innerHTML = '<a class="back" href="#/playlists">‹ Playlists</a><div class="empty"><p>That playlist isn\'t in your archive.</p></div>'; return; }
  const ui = state.ui;
  const inIt = state.tracks.filter((t) => t.playlists && t.playlists[id]);
  const current = inIt.filter((t) => !t.playlists[id].removedAt);
  const left = inIt.filter((t) => t.playlists[id].removedAt).sort((a, b) => b.playlists[id].removedAt.localeCompare(a.playlists[id].removedAt));
  const lost = current.filter(isLost).length;
  const url = ytm.playlistUrl(p);
  view.innerHTML = `
    <a class="back" href="#/playlists">‹ Playlists</a>
    <div class="page-head"><div><h1>${esc(p.title)}</h1>
      <p class="muted">${plural(current.length, 'song')}${lost ? ` · ${lost} lost` : ''}${left.length ? ` · ${left.length} removed from it` : ''} · first archived ${esc(fmtDate(p.firstSeenAt))}${p.gone ? ` · <strong>deleted from YouTube Music ${esc(fmtDate(p.goneAt))}</strong>` : ''}${p.tracked ? '' : ' · not tracked'}</p></div>
      ${url && !p.gone ? `<a class="extlink" href="${esc(url)}" target="_blank" rel="noopener noreferrer">Open in YouTube Music ↗</a>` : ''}</div>
    <div class="toolbar">
      <input id="pl-q" type="search" placeholder="Search this playlist" value="${esc(ui.plQuery)}" autocomplete="off">
      <select id="pl-sort" aria-label="Sort">
        <option value="recent" ${ui.plSort === 'recent' ? 'selected' : ''}>Recently added</option>
        <option value="title" ${ui.plSort === 'title' ? 'selected' : ''}>Title</option>
        <option value="artist" ${ui.plSort === 'artist' ? 'selected' : ''}>Artist</option>
      </select>
    </div>
    <div id="pl-list"></div>
    ${left.length ? `<details class="section" ${left.length <= 30 ? 'open' : ''}><summary>Removed from this playlist (${left.length})</summary><div id="pl-left"></div></details>` : ''}`;
  const draw = () => {
    const toks = tokens(ui.plQuery);
    const sort = ui.plSort === 'recent'
      ? (a, b) => (b.playlists[id].since || '').localeCompare(a.playlists[id].since || '') || collator.compare(a.title, b.title)
      : SORTS[ui.plSort][1];
    listInto($('#pl-list'), current.filter((t) => matches(t, toks)).sort(sort), toks, 'plain',
      `<div class="empty"><p>${toks.length ? 'No songs match.' : 'No songs in this playlist right now.'}</p></div>`);
    const lEl = $('#pl-left');
    if (lEl) {
      const rows = left.filter((t) => matches(t, toks));
      lEl.innerHTML = rows.length ? `<ul class="tracks">${rows.map((t) => trackRow(t, toks, 'plain',
        `${isLost(t) ? badge(t.status) : ''}<span>removed ${esc(fmtDate(t.playlists[id].removedAt))}</span>`)).join('')}</ul>` : '<p class="muted">None match.</p>';
    }
  };
  $('#pl-q').addEventListener('input', (e) => { ui.plQuery = e.target.value; ui.limit = PAGE; draw(); });
  $('#pl-sort').addEventListener('change', (e) => { ui.plSort = e.target.value; ui.limit = PAGE; draw(); });
  draw();
}

// ---------- dialogs ----------
function openDialog(html) {
  dlgBody.innerHTML = html;
  if (!dlg.open) dlg.showModal();
  dlgBody.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => dlg.close()));
  dlgBody.scrollTop = 0;
}
dlg.addEventListener('click', (e) => {
  if (e.target === dlg) dlg.close();
  const b = e.target.closest('[data-track]');
  if (b && dlgBody.contains(b)) openTrack(b.dataset.track, dlgBody.dataset.back === '1' ? lastResults : null);
});
dlg.addEventListener('close', () => {
  if (dlg.open) return; // closed and reopened in the same moment: keep the new content
  dlgBody.innerHTML = ''; dlgBody.dataset.back = ''; setTimeout(sync.poke, 300);
});

function confirmDialog(title, bodyHtml, okLabel, onOk, okClass = 'danger-fill') {
  openDialog(`
    <div class="dlg-head"><h2>${esc(title)}</h2><button class="x" data-close aria-label="Close">×</button></div>
    ${bodyHtml}
    <div class="form-actions"><button class="btn" data-close>Cancel</button><button class="btn primary ${okClass}" id="ok">${esc(okLabel)}</button></div>`);
  $('#ok').addEventListener('click', onOk);
}

// ---------- track detail ----------
const EVENT_TEXT = {
  added: (pl) => (pl ? `Added to ${pl}` : 'Archived'),
  readded: (pl) => `Added back to ${pl}`,
  removed: (pl) => `Removed from ${pl}`,
  unavailable: () => 'Went unavailable on YouTube Music',
  restored: () => 'Available again',
  gone: () => 'No longer anywhere in your library',
};

function openTrack(id, back) {
  const t = state.trackMap.get(id);
  if (!t) { toast('That song is not in the archive.', 'error'); return; }
  const name = ytm.displayTitle(t);
  const artists = ytm.displayArtists(t);
  const watch = ytm.watchUrl(t);
  const search = ytm.searchUrl(t);
  const pids = Object.keys(t.playlists || {}).sort((a, b) => (!!t.playlists[a].removedAt - !!t.playlists[b].removedAt) || collator.compare(plName(a), plName(b)));
  const history = (t.history || []).slice().reverse();
  const lostLine = t.status === 'unavailable'
    ? `YouTube Music shows this song greyed out since about <strong>${esc(fmtDate(t.statusChangedAt))}</strong>. Its name below is the last one TrackEtcher saw.`
    : t.status === 'removed'
      ? `This song left your library between <strong>${esc(fmtDate(t.lastSeenAt))}</strong> (last seen) and <strong>${esc(fmtDate(t.statusChangedAt))}</strong>. It was either removed or deleted by YouTube.`
      : '';
  openDialog(`
    <div class="dlg-head">${back ? '<button class="btn ghost small" id="t-back">‹ Back to results</button>' : '<span></span>'}<button class="x" data-close aria-label="Close">×</button></div>
    <div class="track-hero">
      <span class="thumb">${thumb(t, true)}</span>
      <div><h2>${ytm.hasRealTitle(t.title) ? esc(t.title) : '<span class="unknown">Unknown song</span>'}</h2>
        <div class="sub">${esc(artists) || '<span class="unknown">Unknown artist</span>'}</div>
        <div class="muted small">${esc([t.album, t.duration].filter(Boolean).join(' · '))}${t.explicit ? ' · <span class="badge b-muted">E</span>' : ''}</div>
        <div style="margin-top:6px">${badge(t.status)}</div></div>
    </div>
    ${lostLine ? `<div class="banner${t.status === 'removed' ? ' bad' : ''}"><p>${lostLine}</p></div>` : ''}
    <div class="actions">
      ${search ? `<a class="btn small" href="${esc(search)}" target="_blank" rel="noopener noreferrer">Search YouTube Music ↗</a>` : ''}
      ${watch ? `<a class="btn small" href="${esc(watch)}" target="_blank" rel="noopener noreferrer">Open original ↗</a>` : ''}
      <button class="btn small" id="t-copy">Copy name</button>
    </div>
    <h3 class="eyebrow">Details</h3>
    <dl class="facts">
      <dt>First archived</dt><dd>${esc(fmtDate(t.firstSeenAt)) || '—'}</dd>
      <dt>Last seen in library</dt><dd>${esc(fmtDate(t.lastSeenAt)) || '—'}</dd>
      <dt>Video ID</dt><dd><code>${esc(t.id)}</code></dd>
    </dl>
    <h3 class="eyebrow">Playlists</h3>
    ${pids.length ? `<ul class="plist">${pids.map((pid) => {
      const m = t.playlists[pid];
      return `<li><a href="#/playlist/${encodeURIComponent(pid)}" data-close class="${m.removedAt ? 'muted' : ''}">${esc(plName(pid))}</a>
        <span class="muted small">${m.removedAt ? `removed ${esc(fmtDate(m.removedAt))}` : `since ${esc(fmtDate(m.since))}`}</span></li>`;
    }).join('')}</ul>` : '<p class="muted">Not in any playlist.</p>'}
    <h3 class="eyebrow">History</h3>
    ${history.length ? `<ul class="timeline">${history.map((h) => `<li class="e-${esc(h.event)}"><span class="when">${esc(fmtDate(h.at))}</span>${esc((EVENT_TEXT[h.event] || (() => h.event))(h.playlist ? plName(h.playlist) : ''))}</li>`).join('')}</ul>` : '<p class="muted">No history yet.</p>'}
    <h3 class="eyebrow">Your note</h3>
    <textarea id="t-note" rows="3" maxlength="5000" placeholder="Where else to find it, a better upload, memories…">${esc(t.note || '')}</textarea>
    <div class="form-actions"><button class="btn" data-close>Close</button><button class="btn primary" id="t-save">Save note</button></div>`);
  if (back) { dlgBody.dataset.back = '1'; $('#t-back').addEventListener('click', () => showResults(back)); }
  $('#t-copy').addEventListener('click', () => {
    const text = artists ? `${name} – ${artists}` : name;
    (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject())
      .then(() => toast('Copied: ' + text), () => toast('Could not copy.', 'error'));
  });
  $('#t-save').addEventListener('click', () => {
    store.update('tracks', id, { note: $('#t-note').value })
      .then(() => { toast('Note saved.'); if (!back) dlg.close(); }, (e) => toast(e.message, 'error'));
  });
}

// ---------- settings: sync & backup ----------
function openSettings() {
  const backupLine = state.lastBackup
    ? `Last backup file saved ${daysAgo(state.lastBackup)} (${new Date(state.lastBackup).toLocaleDateString()}).`
    : "You haven't saved a backup file yet.";
  openDialog(`
    <div class="dlg-head"><h2>Sync &amp; backup</h2><button class="x" data-close aria-label="Close">×</button></div>
    <h3 class="eyebrow">YouTube Music</h3>
    <div id="ytm-box"></div>
    <h3 class="eyebrow">Cloud sync (private GitHub repo)</h3>
    <div id="sync-box"></div>
    <h3 class="eyebrow">Backup file</h3>
    <p class="muted">${state.sync.connected
      ? 'Cloud sync keeps a copy in your private repo. A file of your own now and then is still good insurance.'
      : 'Your archive is stored in this browser. Save a copy now and then, in case the browser data is cleared.'}</p>
    <p class="hint">${esc(backupLine)}</p>
    <div class="actions">
      <button class="btn" id="b-json">Save backup (JSON)</button>
      <button class="btn" id="b-csv">Export spreadsheet (CSV)</button>
      <button class="btn" id="b-restore">Restore from JSON</button>
      <input id="b-file" type="file" accept="application/json,.json" hidden>
    </div>
    <h3 class="eyebrow">Install it</h3>
    <p class="muted small">On a PC, use the install icon in Chrome or Edge's address bar. On iPhone, open this page in Safari, tap <strong>Share</strong> and choose <strong>Add to Home Screen</strong>.</p>`);
  $('#b-json').addEventListener('click', exportJson);
  $('#b-csv').addEventListener('click', exportCsv);
  const file = $('#b-file');
  $('#b-restore').addEventListener('click', () => file.click());
  file.addEventListener('change', () => {
    const f = file.files && file.files[0];
    file.value = '';
    if (f) readBackup(f);
  });
  renderYtmBox();
  renderSyncBox();
}

function renderYtmBox() {
  const box = dlg.open && $('#ytm-box');
  if (!box) return;
  const last = newestLog();
  box.innerHTML = `
    <p class="muted">${last ? `Last snapshot: <strong>${esc(fmtWhen(last.fetchedAt))}</strong>, ${plural(last.songs, 'song')} in ${plural(last.playlists, 'playlist')}.` : 'No snapshot yet.'}
      ${job.running ? '<br><span class="spinner"></span>A sync is running now.' : ''}</p>
    <div class="actions">
      ${state.sync.connected ? '<button class="btn primary" id="y-sync">Sync YouTube Music</button>' : ''}
      <button class="btn" id="y-setup">${state.sync.connected ? 'Setup guide' : 'Set up one-click sync'}</button>
      <button class="btn" id="y-import">Import snapshot file</button>
    </div>
    <p class="hint">${state.sync.connected
      ? 'Sync runs a GitHub Action in your private repo that reads your library, then merges it here.'
      : 'One-click sync needs cloud sync (below). Without it, run the snapshot script on your PC and import the file it makes. <button class="linkbtn" id="y-script">How?</button>'}</p>`;
  $('#y-sync')?.addEventListener('click', startYtm);
  $('#y-setup').addEventListener('click', () => openYtmSetup(''));
  $('#y-import').addEventListener('click', pickSnapshotFile);
  $('#y-script')?.addEventListener('click', openScriptHelp);
}

function syncLabel(i) {
  if (!i.connected) return '';
  return { syncing: 'Syncing…', offline: 'Offline', error: 'Sync error' }[i.state] || 'Synced';
}

function renderSyncPill() {
  const pill = $('#sync-pill');
  pill.hidden = !state.sync.connected;
  pill.textContent = syncLabel(state.sync);
  pill.dataset.state = state.sync.state;
}

let wasConnectedBox = null;
function renderSyncBox() {
  const box = dlg.open && $('#sync-box');
  if (!box) return;
  const i = state.sync;
  if (wasConnectedBox !== i.connected) { wasConnectedBox = i.connected; renderYtmBox(); }

  if (i.connected) {
    let line;
    if (i.state === 'syncing') line = `Syncing with <strong>${esc(i.repo)}</strong>…`;
    else if (i.state === 'error') line = `<strong>Sync error.</strong> ${esc(i.error)}`;
    else if (i.state === 'offline') line = esc(i.error || 'Offline. Changes are kept on this device and upload later.');
    else line = `Connected to <strong>${esc(i.repo)}</strong>${i.lastSyncedAt ? ` · last synced ${esc(timeLabel(i.lastSyncedAt))}` : ''}.`;
    box.innerHTML = `
      <div class="${i.state === 'error' ? 'banner bad' : ''}"><p>${line}</p></div>
      <p class="hint">Changes upload a moment after they're made; other devices pick them up within a minute. File: <code>${esc(i.path)}</code></p>
      <div class="actions">
        <button class="btn" id="s-now" ${i.state === 'syncing' ? 'disabled' : ''}>Sync now</button>
        <button class="btn ghost danger" id="s-off">Disconnect</button>
      </div>`;
    $('#s-now').addEventListener('click', () => sync.syncNow().then(() => toast('Synced.'), (e) => toast(e.message || 'Sync failed.', 'error')));
    $('#s-off').addEventListener('click', () => { sync.disconnect(); toast('Cloud sync stopped. Your archive stays on this device and in the repo.'); });
    return;
  }

  const d = sync.defaults();
  box.innerHTML = `
    <p class="muted">Keep your archive in a <strong>private</strong> GitHub repo, so it's saved off this device and shared between your devices. It also enables one-click YouTube Music sync. The app still works offline.</p>
    <form id="s-form" class="gform" autocomplete="off">
      <div class="row">
        <label>GitHub user<input id="s-owner" autocapitalize="none" spellcheck="false" value="${esc(d.owner)}" placeholder="your-username"></label>
        <label>Private repo<input id="s-repo" autocapitalize="none" spellcheck="false" value="${esc(d.repo)}" placeholder="trackEtcher-db"></label>
      </div>
      <div class="row">
        <label>Branch<input id="s-branch" autocapitalize="none" spellcheck="false" value="${esc(d.branch)}"></label>
        <label>File<input id="s-path" autocapitalize="none" spellcheck="false" value="${esc(d.path)}"></label>
      </div>
      <label>Fine-grained token<input id="s-token" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="github_pat_…"></label>
      <p class="hint">GitHub → Settings → Developer settings → Fine-grained tokens. Repository access: <strong>only</strong> the private data repo. Permissions: <strong>Contents: Read and write</strong> (add <strong>Actions</strong> and <strong>Workflows: Read and write</strong> for one-click YouTube Music sync). The token is stored on this device only.</p>
      <div class="form-actions"><button class="btn primary" type="submit" id="s-go">Connect</button></div>
    </form>`;
  $('#s-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const go = $('#s-go');
    go.disabled = true;
    go.textContent = 'Connecting…';
    sync.connect({
      owner: $('#s-owner').value, repo: $('#s-repo').value, branch: $('#s-branch').value,
      path: $('#s-path').value, token: $('#s-token').value,
    }).then(() => { toast('Cloud sync is on.'); openSettings(); },
      (err) => { openSettings(); if (!err.cancelled) toast(err.message || 'Could not connect.', 'error'); });
  });
}

/* First connect, when this device and the cloud both hold an archive. */
function chooseArchive(local, cloud) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const line = (c) => `${plural(c.tracks, 'song')} in ${plural(c.playlists, 'playlist')} (${c.lost} lost)`;
    openDialog(`
      <div class="dlg-head"><h2>Which archive should win?</h2></div>
      <p>This device and the cloud both have an archive.</p>
      <ul class="plist"><li><span>This device</span><strong>${line(local)}</strong></li><li><span>Cloud</span><strong>${line(cloud)}</strong></li></ul>
      <p class="hint">Whichever you don't pick is kept: a device copy goes to <code>conflicts/</code> in the repo, and the cloud copy stays in the repo history.</p>
      <div class="form-actions">
        <button class="btn" id="c-cancel">Cancel</button>
        <button class="btn" id="c-device">Keep this device's</button>
        <button class="btn primary" id="c-cloud">Use the cloud copy</button>
      </div>`);
    $('#c-cancel').addEventListener('click', () => done(null));
    $('#c-device').addEventListener('click', () => done('device'));
    $('#c-cloud').addEventListener('click', () => done('cloud'));
    dlg.addEventListener('close', () => done(null), { once: true });
  });
}

/* Save a file: the share sheet on phones (so it can go to Files / iCloud), a download elsewhere. */
async function saveFile(name, text, type) {
  const blob = new Blob([text], { type });
  const mobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
  if (mobile && navigator.canShare) {
    const file = new File([blob], name, { type });
    if (navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return true; }
      catch (e) { if (e.name === 'AbortError') return false; }
    }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  return true;
}

function markBackedUp() {
  state.lastBackup = Date.now();
  store.setMeta('lastBackupAt', state.lastBackup).catch(() => {});
}

async function exportJson() {
  try {
    const data = await store.exportAll();
    if (await saveFile(`trackEtcher-backup-${stamp()}.json`, JSON.stringify(data, null, 1), 'application/json')) {
      markBackedUp(); toast('Backup saved.'); openSettings();
    }
  } catch { toast('Could not save the backup.', 'error'); }
}

function exportCsv() {
  const cell = (v) => { const s = String(v ?? ''); return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = [['Title', 'Artist', 'Album', 'Duration', 'Status', 'Status since', 'Playlists', 'Removed from', 'First archived', 'Last seen', 'YouTube Music link', 'Note']];
  state.tracks.slice().sort(SORTS.artist[1]).forEach((t) => rows.push([
    ytm.hasRealTitle(t.title) ? t.title : '', ytm.displayArtists(t), t.album, t.duration, STATUS_LABEL[t.status],
    t.status === 'active' ? '' : fmtDate(t.statusChangedAt),
    currentPlaylists(t).map(plName).join('; '), leftPlaylists(t).map(plName).join('; '),
    fmtDate(t.firstSeenAt), fmtDate(t.lastSeenAt), ytm.watchUrl(t), t.note,
  ]));
  // The BOM makes Excel read accented names correctly.
  saveFile(`trackEtcher-${stamp()}.csv`, '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n'), 'text/csv')
    .then((ok) => ok && toast('Spreadsheet saved.'), () => toast('Could not save the file.', 'error'));
}

function readBackup(file) {
  file.text().then((text) => {
    let data;
    try { data = JSON.parse(text); } catch { data = null; }
    if (ytm.parseSnapshot(data)) { mergeSnapshot(data, 'file'); return; } // a snapshot picked by mistake still works
    if (!store.isBackup(data)) { toast('That file is not a TrackEtcher backup.', 'error'); return; }
    confirmDialog('Restore this backup?',
      `<p>It holds <strong>${plural(data.tracks.length, 'song')}</strong>. Everything currently in the app is replaced${state.sync.connected
        ? ', and the cloud copy is updated to match (its old version stays in the repo history).' : '. This cannot be undone.'}</p>`,
      'Replace everything',
      async () => {
        try {
          await store.replaceAll(data);
          dlg.close();
          location.hash = '#/';
          toast(`Restored ${plural(data.tracks.length, 'song')}.`);
        } catch (e) { toast(e.message || 'Restore failed.', 'error'); }
      });
  }, () => toast('Could not read that file.', 'error'));
}

// ---------- YouTube Music ----------
const HEADERS_HOWTO = `
  <ol>
    <li>On a computer, open <a href="https://music.youtube.com" target="_blank" rel="noopener noreferrer">music.youtube.com</a> in Chrome or Edge, signed in to your account.</li>
    <li>Press <kbd>F12</kbd> and open the <strong>Network</strong> tab. Type <code>browse</code> in its filter box.</li>
    <li>Click <strong>Library</strong> in YouTube Music so requests appear.</li>
    <li>Right-click a <code>browse</code> request → <strong>Copy</strong> → <strong>Copy as cURL (bash)</strong>. Paste the whole thing; it holds the headers and your sign-in cookie.</li>
  </ol>
  <p class="hint">Firefox: click the request, open <strong>Headers</strong>, switch on <strong>Raw</strong> next to Request Headers and copy them all. Plain headers work too.</p>`;

function openYtmSetup(reason) {
  const on = state.sync.connected;
  const repo = sync.repoWebUrl();
  openDialog(`
    <div class="dlg-head"><h2>Set up YouTube Music sync</h2><button class="x" data-close aria-label="Close">×</button></div>
    ${reason ? `<div class="banner bad"><p>${reason}</p></div>` : ''}
    <p class="muted">YouTube Music doesn't let web pages read your library, so a small GitHub Action in your private repo reads it for TrackEtcher (with the open-source <a class="extlink" href="https://github.com/sigma67/ytmusicapi" target="_blank" rel="noopener noreferrer">ytmusicapi</a>). This is a one-time setup.</p>
    <ol class="steps">
      <li class="${on ? 'done' : ''}"><strong>Turn on cloud sync</strong> with a private GitHub repo.
        ${on ? `<span class="muted">Connected to ${esc(state.sync.repo)}.</span>` : '<div class="actions"><button class="btn" id="ys-cloud">Set up cloud sync</button></div>'}</li>
      <li><strong>Give your GitHub token two more permissions:</strong> <strong>Actions: Read and write</strong> and <strong>Workflows: Read and write</strong>. Edit the token and save; the token itself stays the same.
        <a href="https://github.com/settings/personal-access-tokens" target="_blank" rel="noopener noreferrer">Open token settings ↗</a></li>
      <li><strong>Copy your YouTube Music request headers.</strong>${HEADERS_HOWTO}</li>
      <li><strong>Save them as a secret</strong> in your private repo, named <code>YTM_HEADERS</code>: paste the headers as the value.
        ${on ? `<a href="${esc(repo)}/settings/secrets/actions/new" target="_blank" rel="noopener noreferrer">Add the secret ↗</a>` : '<span class="muted">(Repo → Settings → Secrets and variables → Actions → New repository secret.)</span>'}</li>
    </ol>
    <p class="hint">The headers hold your YouTube sign-in cookie, so they're as private as a password. They live only as an encrypted secret in your private repo; this page never sees them. They keep working until you sign out of YouTube Music in that browser. If a sync later says they've expired, repeat steps 3 and 4.</p>
    <p class="hint">The first sync adds <code>${esc(ytm.WORKFLOW_PATH)}</code> and <code>${esc(ytm.SCRIPT_PATH)}</code> to your private repo by itself. Rather not keep the headers on GitHub? <button class="linkbtn" id="ys-script">Run the script on your PC instead.</button></p>
    <div class="form-actions"><button class="btn" data-close>Close</button>${on ? '<button class="btn primary" id="ys-sync">Sync YouTube Music</button>' : ''}</div>`);
  $('#ys-cloud')?.addEventListener('click', openSettings);
  $('#ys-script').addEventListener('click', openScriptHelp);
  $('#ys-sync')?.addEventListener('click', () => { prefs.set('ytmSetup', '1'); startYtm(); });
}

function openScriptHelp() {
  openDialog(`
    <div class="dlg-head"><h2>Take a snapshot on your PC</h2><button class="x" data-close aria-label="Close">×</button></div>
    <p class="muted">The same script the GitHub Action runs. Your headers never leave your computer.</p>
    <ol class="steps">
      <li><strong>Install Python 3</strong> from <a href="https://www.python.org/downloads/" target="_blank" rel="noopener noreferrer">python.org</a>, then in a terminal:
        <pre class="cmd">pip install ytmusicapi</pre></li>
      <li><strong>Download the script:</strong> <a href="./${esc(ytm.SCRIPT_PATH)}" download="fetch_ytm.py">fetch_ytm.py</a></li>
      <li><strong>Copy your request headers</strong> into a text file named <code>headers.txt</code> next to the script.${HEADERS_HOWTO}</li>
      <li><strong>Run it</strong> in that folder:
        <pre class="cmd">python fetch_ytm.py --headers headers.txt</pre>
        It writes <code>ytm-library.json</code>.</li>
      <li><strong>Import it</strong> here. <div class="actions"><button class="btn primary" id="sh-import">Import snapshot file</button></div></li>
    </ol>
    <p class="hint">Keep <code>headers.txt</code> private (it holds your sign-in cookie). It can stay there for next time.</p>`);
  $('#sh-import').addEventListener('click', pickSnapshotFile);
}

function pickSnapshotFile() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'application/json,.json';
  input.addEventListener('change', () => {
    const f = input.files && input.files[0];
    if (!f) return;
    f.text().then((text) => mergeSnapshot(text, 'file'), () => toast('Could not read that file.', 'error'));
  });
  input.click();
}

/* ---- one-click sync: a background job that survives closing its dialog ---- */
const job = { running: false, html: '' };

function setJob(html) {
  job.html = html;
  const el = $('#yj-msg');
  if (el) el.innerHTML = html;
  const hint = $('#yj-hint');
  if (hint) hint.hidden = !html.includes('spinner'); // only while it's still running
}
function showJob() {
  openDialog(`
    <div class="dlg-head"><h2>Syncing YouTube Music</h2><button class="x" data-close aria-label="Close">×</button></div>
    <p id="yj-msg">${job.html}</p>
    <p class="hint" id="yj-hint" ${job.html.includes('spinner') ? '' : 'hidden'}>A big library can take a few minutes. You can close this and keep using the app; the results appear when it's done.</p>`);
}

function startYtm() {
  if (!state.sync.connected) { openYtmSetup(''); return; }
  if (job.running) { showJob(); return; }
  runYtm();
}

class SetupNeeded extends Error {}

/* Copy the snapshot script and the workflow into the private repo (only when they differ). */
async function ensureWorkflow() {
  let script;
  try {
    const res = await fetch('./' + ytm.SCRIPT_PATH, { cache: 'no-store' });
    if (!res.ok) throw new Error();
    script = await res.text();
  } catch {
    throw new Error("Couldn't load the snapshot script from this site. Check your connection and try again.");
  }
  await sync.writeFile(ytm.SCRIPT_PATH, script, 'TrackEtcher: snapshot script');
  try {
    await sync.writeFile(ytm.WORKFLOW_PATH, ytm.WORKFLOW_YAML, 'TrackEtcher: YouTube Music workflow');
  } catch (e) {
    if (e.status === 403 || e.status === 404) throw new SetupNeeded("Your GitHub token isn't allowed to add the workflow yet. Give it <strong>Workflows: Read and write</strong> (step 2).");
    throw e;
  }
}

async function runYtm() {
  job.running = true;
  setJob('<span class="spinner"></span>Getting your private repo ready…');
  showJob();
  try {
    await ensureWorkflow();
    const before = await sync.readFile(ytm.SNAPSHOT_PATH);
    const startedAt = Date.now();
    try {
      // A workflow committed moments ago can 404 until GitHub has registered it,
      // so a 404 is retried for ~20s before it's blamed on the token.
      for (let tries = 1; ; tries++) {
        try { await sync.runWorkflow(ytm.WORKFLOW_FILE); break; }
        catch (e) {
          if (e.status !== 404 || tries >= 6) throw e;
          setJob('<span class="spinner"></span>Waiting for GitHub to pick up the workflow…');
          await new Promise(r => setTimeout(r, 4000));
        }
      }
    } catch (e) {
      if (e.status === 403 || e.status === 404) throw new SetupNeeded("Your GitHub token isn't allowed to start the workflow yet. Give it <strong>Actions: Read and write</strong> (step 2).");
      throw e;
    }
    prefs.set('ytmPending', String(startedAt));
    await waitForSnapshot(startedAt, before ? before.sha : null);
  } catch (e) {
    if (e instanceof SetupNeeded) { job.running = false; openYtmSetup(e.message); return; }
    setJob(`<strong>Sync failed.</strong> ${esc(e.message || String(e))}`);
    if (!$('#yj-msg')) toast(e.message || 'YouTube Music sync failed.', 'error');
  } finally {
    job.running = false;
    renderYtmBox();
  }
}

/* Poll the workflow until it finishes, then read and merge the snapshot. */
async function waitForSnapshot(startedAt, beforeSha, quiet) {
  const deadline = Date.now() + 20 * 60 * 1000;
  let runUrl = '';
  while (Date.now() < deadline) {
    await sleep(6000);
    const run = await sync.latestRun(ytm.WORKFLOW_FILE).catch(() => null);
    const ours = run && Date.parse(run.createdAt) > startedAt - 60000 ? run : null;
    if (ours) runUrl = safeUrl(ours.url);
    const watch = runUrl ? ` <a class="extlink" href="${esc(runUrl)}" target="_blank" rel="noopener noreferrer">Watch it on GitHub ↗</a>` : '';
    if (ours && ours.status === 'completed') {
      prefs.del('ytmPending');
      if (ours.conclusion !== 'success') {
        const repo = sync.repoWebUrl();
        setJob(`<strong>The snapshot failed.</strong> Most often the <code>YTM_HEADERS</code> secret is missing or has expired (it stops working when you sign out of YouTube Music in that browser). Copy fresh headers and <a class="extlink" href="${esc(repo)}/settings/secrets/actions" target="_blank" rel="noopener noreferrer">update the secret ↗</a>, then sync again.
          ${runUrl ? `<br><a class="extlink" href="${esc(runUrl)}" target="_blank" rel="noopener noreferrer">See what went wrong ↗</a>` : ''}`);
        if (!$('#yj-msg')) toast('The YouTube Music snapshot failed. Open Sync & backup for details.', 'error');
        return;
      }
      setJob('<span class="spinner"></span>Snapshot taken. Merging it into your archive…');
      const file = await sync.readFile(ytm.SNAPSHOT_PATH);
      if (!file || file.sha === beforeSha) { setJob('The workflow finished but no new snapshot arrived. Try again in a minute.'); return; }
      // pull the newest archive first, so the merge builds on it
      await sync.syncNow().catch(() => {});
      await mergeSnapshot(file.text, 'sync', quiet);
      return;
    }
    const secs = Math.round((Date.now() - startedAt) / 1000);
    const time = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s`;
    setJob(`<span class="spinner"></span>${ours && ours.status === 'in_progress' ? 'Reading your YouTube Music library' : 'Waiting for GitHub to start the job'}… ${time}${watch}`);
  }
  setJob("The snapshot is taking unusually long. It'll be merged the next time you open TrackEtcher.");
}

/* After a reload: finish a sync that was still running when the app closed. */
async function resumePending() {
  const since = Number(prefs.get('ytmPending', 0));
  if (!since || job.running || !state.sync.connected) return;
  if (Date.now() - since > 6 * 60 * 60 * 1000) { prefs.del('ytmPending'); return; }
  for (let i = 0; i < 20 && state.sync.state === 'syncing'; i++) await sleep(1000);
  job.running = true;
  try { await waitForSnapshot(since, null, true); }
  catch (e) { console.warn('Could not finish the pending YouTube Music sync', e); }
  finally { job.running = false; }
}

/* ---- merging a snapshot ---- */
let lastResults = null;

async function mergeSnapshot(text, source, quiet) {
  const snap = ytm.parseSnapshot(text);
  if (!snap) {
    let d = null;
    try { d = typeof text === 'string' ? JSON.parse(text) : text; } catch { /* not JSON */ }
    toast(store.isBackup(d) ? 'That is a backup file. Use Restore from JSON for it.' : 'That file is not a YouTube Music snapshot from fetch_ytm.py.', 'error');
    return;
  }
  const wasEmpty = !state.tracks.length;
  const p = ytm.plan(snap, { tracks: state.tracks, playlists: state.playlists, syncLog: state.syncLog });
  if (p.stale) {
    if (quiet) return;
    openDialog(`
      <div class="dlg-head"><h2>Nothing to merge</h2><button class="x" data-close aria-label="Close">×</button></div>
      <p>${esc(p.stale)}</p>
      <div class="form-actions"><button class="btn primary" data-close>OK</button></div>`);
    return;
  }
  const apply = async () => {
    try {
      await store.putMany({ tracks: p.tracks, playlists: p.playlists, syncLog: [p.log] });
      lastResults = { p, snap, source, wasEmpty };
      if (source === 'file' || !dlg.open || $('#yj-msg') || $('#ok')) showResults(lastResults);
      else toast(resultLine(p, wasEmpty));
    } catch (e) {
      toast(e.message || 'Could not save the snapshot.', 'error');
    }
  };
  if (p.warnings.length) {
    confirmDialog('This snapshot looks incomplete',
      `<div class="banner"><p>Before marking songs as removed, check this:</p><ul>${p.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul></div>
       <p>If YouTube Music was having a bad moment, cancel and sync again later. If you really did clear these out, apply it. Nothing is ever deleted from the archive either way.</p>`,
      'Apply anyway', apply, 'warn-fill');
    return;
  }
  await apply();
}

function resultLine(p, wasEmpty) {
  const s = p.summary;
  if (wasEmpty) return `Archived ${plural(s.added.length, 'song')} from ${plural(p.log.playlists, 'playlist')}.`;
  const bits = [];
  if (s.added.length) bits.push(`${s.added.length} new`);
  if (s.unavailable.length) bits.push(`${s.unavailable.length} went unavailable`);
  if (s.removed.length) bits.push(`${s.removed.length} removed`);
  if (s.restored.length) bits.push(`${s.restored.length} back`);
  return 'YouTube Music synced: ' + (bits.join(', ') || 'no changes') + '.';
}

function showResults(r) {
  const { p, snap, wasEmpty } = r;
  const s = p.summary;
  const rowsFor = (ids, max = 60) => {
    const list = ids.map((id) => state.trackMap.get(id)).filter(Boolean);
    return `<ul class="tracks">${list.slice(0, max).map((t) => trackRow(t, [], 'status')).join('')}</ul>${list.length > max ? `<p class="muted small">…and ${list.length - max} more.</p>` : ''}`;
  };
  const leftOnly = [...new Set(s.removedFrom.map((x) => x.id))].filter((id) => !s.removed.includes(id));
  const sections = [];
  if (!wasEmpty) {
    if (s.unavailable.length) sections.push(`<h3>Went unavailable</h3>${rowsFor(s.unavailable)}`);
    if (s.removed.length) sections.push(`<h3>Gone from your library</h3>${rowsFor(s.removed)}`);
    if (leftOnly.length) sections.push(`<h3>Removed from a playlist</h3>${rowsFor(leftOnly)}`);
    if (s.restored.length) sections.push(`<h3>Back again</h3>${rowsFor(s.restored)}`);
    if (s.added.length) sections.push(`<h3>New songs</h3>${rowsFor(s.added, 30)}`);
  }
  const plChips = (ids) => `<div class="chips">${ids.map((id) => `<span class="chip">${esc(plName(id))}</span>`).join('')}</div>`;
  if (s.newPlaylists.length && !wasEmpty) sections.push(`<h3>New playlists</h3>${plChips(s.newPlaylists)}`);
  if (s.gonePlaylists.length) sections.push(`<h3>Playlists deleted from YouTube Music</h3>${plChips(s.gonePlaylists)}`);

  openDialog(`
    <div class="dlg-head"><h2>${r.source === 'file' ? 'Snapshot imported' : 'YouTube Music synced'}</h2><button class="x" data-close aria-label="Close">×</button></div>
    <p class="muted">Snapshot from ${esc(fmtWhen(snap.fetchedAt))}: ${plural(p.log.songs, 'song')} in ${plural(p.log.playlists, 'playlist')}.</p>
    ${wasEmpty
      ? `<div class="banner"><p><strong>Your archive now holds ${plural(s.added.length, 'song')}.</strong> From now on, each sync flags songs that disappear or go unavailable, and keeps their names. ${s.unavailable.length ? `${plural(s.unavailable.length, 'song is', 'songs are')} already greyed out on YouTube Music.` : ''}</p></div>`
      : `<div class="results-sum">
          <div><b>${s.added.length}</b><span>New songs</span></div>
          <div><b>${s.unavailable.length}</b><span>Went unavailable</span></div>
          <div><b>${s.removed.length}</b><span>Gone</span></div>
          <div><b>${leftOnly.length}</b><span>Left a playlist</span></div>
          <div><b>${s.restored.length}</b><span>Back again</span></div>
        </div>`}
    ${sections.length ? `<div class="results-list">${sections.join('')}</div>` : wasEmpty ? '' : '<p>Nothing changed since the last sync.</p>'}
    <div class="form-actions">${(s.unavailable.length || s.removed.length) && !wasEmpty ? '<a class="btn" href="#/lost" data-close>Open Lost &amp; Found</a>' : ''}<button class="btn primary" data-close>Done</button></div>`);
  dlgBody.dataset.back = '1';
}

// ---------- boot ----------
$('#settings-btn').addEventListener('click', openSettings);
$('#sync-pill').addEventListener('click', openSettings);
$('#ytm-btn').addEventListener('click', () => {
  if (state.sync.connected && prefs.get('ytmSetup') === '1') startYtm();
  else openYtmSetup('');
});

function indexData() {
  state.trackMap = new Map(state.tracks.map((t) => [t.id, t]));
  state.plMap = new Map(state.playlists.map((p) => [p.id, p]));
}

if (!('indexedDB' in window)) {
  view.innerHTML = '<div class="empty"><h2>Storage unavailable</h2><p>This browser won\'t let the app save anything. Turn off private browsing and try again.</p></div>';
} else {
  store.persist().catch(() => {});
  store.COLLECTIONS.forEach((c) => store.subscribe(c, (rows) => {
    state[c] = rows;
    indexData();
    scheduleRender();
  }));
  Promise.all([store.getMeta('lastBackupAt')].concat(store.COLLECTIONS.map((c) => store.all(c))))
    .then(([lastBackup]) => { state.lastBackup = typeof lastBackup === 'number' ? lastBackup : null; })
    .catch((e) => console.error(e))
    .then(() => { state.ready = true; indexData(); route(); })
    .then(() => sync.init({
      status(i) {
        const was = state.sync.connected;
        state.sync = i;
        renderSyncPill();
        renderSyncBox();
        if (was !== i.connected) scheduleRender();
      },
      // don't swap data under a half-typed note
      canApply: () => { const n = dlg.open && $('#t-note'); return !(n && n.value !== n.defaultValue); },
      choose: chooseArchive,
      notice: (m) => toast(m),
    }))
    .then(() => setTimeout(resumePending, 2500))
    .catch((e) => console.warn('Cloud sync did not start', e));
}

if ('serviceWorker' in navigator) {
  // When a new version takes over, reload so it's used straight away
  // (unless a dialog is open, so nothing half-typed is lost).
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    if (dlg.open || job.running) { toast('TrackEtcher was updated. Reload the page to get the new version.'); return; }
    reloading = true;
    location.reload();
  });
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((e) => console.warn('Service worker did not register', e));
  });
}
