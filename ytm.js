/* ytm.js — YouTube Music snapshots and the merge that turns them into the
   archive.

   Browsers can't talk to YouTube Music, so a snapshot (ytm-library.json)
   arrives one of two ways:
   - Sync: a GitHub Action in the private data repo runs tools/fetch_ytm.py
     with the YTM_HEADERS repo secret and commits the file. The app starts the
     workflow and reads the file through the cloud-sync connection.
   - Import: the person runs the same script on their PC and loads the file.

   The archive only ever learns. A song's name and artist are never replaced
   by a blank or by "Deleted video": that's the whole point of the app. Songs
   that leave a playlist, or go grey on YouTube Music, are flagged with the
   date it happened. Nothing is ever deleted from the archive by a sync.

   No DOM in here: tools/test-merge.mjs runs it under Node. */

export const WORKFLOW_FILE = 'trackEtcher-ytm.yml';
export const WORKFLOW_PATH = '.github/workflows/' + WORKFLOW_FILE;
export const SCRIPT_PATH = 'tools/fetch_ytm.py';
export const SNAPSHOT_PATH = 'ytm-library.json';
export const YTMUSICAPI_VERSION = '1.12.4';

export const LIKED_ID = 'LM';
export const LIBRARY_ID = '_library';
const HISTORY_MAX = 200;

export const WORKFLOW_YAML = [
  '# Added by TrackEtcher. Reads your YouTube Music library when the app asks',
  '# for it, using the YTM_HEADERS repo secret, and saves it as',
  '# ytm-library.json for the app to merge into your archive.',
  'name: TrackEtcher YouTube Music snapshot',
  'on:',
  '  workflow_dispatch:',
  'permissions:',
  '  contents: write',
  'concurrency:',
  '  group: trackEtcher-ytm',
  'jobs:',
  '  fetch:',
  '    runs-on: ubuntu-latest',
  '    timeout-minutes: 20',
  '    steps:',
  '      - uses: actions/checkout@v4',
  '      - uses: actions/setup-python@v5',
  '        with:',
  "          python-version: '3.12'",
  '      - name: Install ytmusicapi',
  '        run: pip install --disable-pip-version-check -q ytmusicapi==' + YTMUSICAPI_VERSION,
  '      - name: Read YouTube Music',
  '        env:',
  '          YTM_HEADERS: ${{ secrets.YTM_HEADERS }}',
  '        run: python tools/fetch_ytm.py --out ytm-library.json',
  '      - name: Save it to the repo',
  '        run: |',
  '          git config user.name "github-actions[bot]"',
  '          git config user.email "41898283+github-actions[bot]@users.noreply.github.com"',
  '          git add ytm-library.json',
  '          git commit -q -m "YouTube Music snapshot $(date -u +%Y-%m-%dT%H:%MZ)"',
  '          for i in 1 2 3; do git pull -q --rebase && git push -q && exit 0; sleep 5; done',
  '          exit 1',
  '',
].join('\n');

/* ---------------- helpers ---------------- */

const PLACEHOLDER_RE = /^(deleted video|private video|song deleted|video unavailable|\[deleted video\]|\[private video\])$/i;

const str = (v, max) => (v == null ? '' : String(v)).trim().slice(0, max);

/* Real metadata worth keeping: a name that isn't one of YouTube's stand-ins. */
export function hasRealTitle(title) {
  const t = str(title, 300);
  return !!t && !PLACEHOLDER_RE.test(t);
}

export function displayTitle(t) {
  return hasRealTitle(t.title) ? t.title : 'Unknown song';
}
export function displayArtists(t) {
  return (t.artists || []).filter(Boolean).join(', ');
}

/* A YouTube Music search for a lost song, to find another upload of it. */
export function searchUrl(t) {
  const q = [hasRealTitle(t.title) ? t.title : '', displayArtists(t)].filter(Boolean).join(' ');
  return q ? 'https://music.youtube.com/search?q=' + encodeURIComponent(q) : '';
}
export function watchUrl(t) {
  return /^[A-Za-z0-9_-]{6,64}$/.test(t.id || '') ? 'https://music.youtube.com/watch?v=' + t.id : '';
}
export function playlistUrl(p) {
  if (!p || p.id === LIBRARY_ID) return 'https://music.youtube.com/library/songs';
  return /^[A-Za-z0-9_-]{2,128}$/.test(p.id || '') ? 'https://music.youtube.com/playlist?list=' + p.id : '';
}

/* ---------------- snapshot ---------------- */

function cleanTrack(t) {
  if (!t || typeof t !== 'object') return null;
  const id = str(t.videoId, 64);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  return {
    videoId: id,
    title: str(t.title, 300),
    artists: Array.isArray(t.artists) ? t.artists.map((a) => str(typeof a === 'object' && a ? a.name : a, 200)).filter(Boolean).slice(0, 20) : [],
    album: str(t.album && typeof t.album === 'object' ? t.album.name : t.album, 300),
    duration: str(t.duration, 20),
    available: t.available !== false && t.isAvailable !== false,
    explicit: !!(t.explicit || t.isExplicit),
    thumb: /^https:\/\//i.test(t.thumb || '') ? str(t.thumb, 1000) : '',
  };
}

/* Text of ytm-library.json -> a clean snapshot, or null when it isn't one. */
export function parseSnapshot(text) {
  let d;
  try { d = typeof text === 'string' ? JSON.parse(text) : text; } catch { return null; }
  if (!d || typeof d !== 'object' || d.app !== 'trackEtcher-ytm' || !Array.isArray(d.playlists)) return null;
  const fetchedAt = Date.parse(d.fetchedAt);
  if (!isFinite(fetchedAt)) return null;
  const seen = new Set();
  const playlists = [];
  for (const p of d.playlists) {
    if (!p || typeof p !== 'object') continue;
    const id = str(p.id, 128);
    if (!id || seen.has(id) || !Array.isArray(p.tracks)) continue;
    seen.add(id);
    const tseen = new Set();
    const tracks = [];
    for (const t of p.tracks) {
      const c = cleanTrack(t);
      if (c && !tseen.has(c.videoId)) { tseen.add(c.videoId); tracks.push(c); }
    }
    playlists.push({
      id,
      title: str(p.title, 300) || id,
      kind: ['liked', 'library', 'playlist'].includes(p.kind) ? p.kind : 'playlist',
      owned: !!p.owned,
      tracks,
    });
  }
  return { fetchedAt: new Date(fetchedAt).toISOString(), playlists };
}

/* ---------------- the merge ----------------

   plan(snapshot, archive) works out what changes, without saving anything:
     archive = { tracks: [...], playlists: [...], syncLog: [...] }
   -> {
        tracks: [changed or new track records],
        playlists: [changed or new playlist records],
        log: the syncLog entry for this merge,
        summary: { added, unavailable, restored, removed, removedFrom,
                   newPlaylists, gonePlaylists },   (lists of ids / {id, playlist})
        warnings: [text]  -- looks like a bad fetch; ask before applying
        stale: text|''    -- this snapshot must not be applied at all
      } */
export function plan(snap, archive) {
  const at = snap.fetchedAt;
  const tracks = new Map((archive.tracks || []).map((t) => [t.id, t]));
  const pls = new Map((archive.playlists || []).map((p) => [p.id, p]));
  const log = archive.syncLog || [];

  const out = {
    tracks: [], playlists: [], log: null, warnings: [], stale: '',
    summary: { added: [], unavailable: [], restored: [], removed: [], removedFrom: [], newPlaylists: [], gonePlaylists: [] },
  };

  if (log.some((l) => l.fetchedAt === at)) {
    out.stale = 'This snapshot is already in your archive.';
    return out;
  }
  const newest = log.reduce((m, l) => (l.fetchedAt > m ? l.fetchedAt : m), '');
  if (newest && at < newest) {
    out.stale = 'This snapshot is older than the last one merged (' + newest.slice(0, 10) + '). Applying it would mark newer songs as removed.';
    return out;
  }

  const changedT = new Map();
  const changedP = new Map();
  const editT = (t) => {
    if (!changedT.has(t.id)) changedT.set(t.id, JSON.parse(JSON.stringify(t)));
    return changedT.get(t.id);
  };
  const editP = (p) => {
    if (!changedP.has(p.id)) changedP.set(p.id, Object.assign({}, p));
    return changedP.get(p.id);
  };
  const event = (t, ev, playlist) => {
    t.history = (t.history || []).concat([playlist ? { at, event: ev, playlist } : { at, event: ev }]).slice(-HISTORY_MAX);
  };

  /* ---- playlists ---- */
  const snapIds = new Set(snap.playlists.map((p) => p.id));
  for (const sp of snap.playlists) {
    const cur = pls.get(sp.id);
    if (!cur) {
      changedP.set(sp.id, {
        id: sp.id, title: sp.title, kind: sp.kind, owned: sp.owned, trackCount: sp.tracks.length,
        firstSeenAt: at, lastSeenAt: at, gone: false, goneAt: '', tracked: true,
      });
      out.summary.newPlaylists.push(sp.id);
      continue;
    }
    const p = editP(cur);
    if (hasRealTitle(sp.title)) p.title = sp.title;
    p.kind = sp.kind;
    p.owned = sp.owned;
    p.trackCount = sp.tracks.length;
    p.lastSeenAt = at;
    if (p.gone) { p.gone = false; p.goneAt = ''; }
  }
  for (const cur of pls.values()) {
    if (snapIds.has(cur.id) || cur.gone) continue;
    const p = editP(cur);
    p.gone = true;
    p.goneAt = at;
    out.summary.gonePlaylists.push(cur.id);
  }

  const playlistNow = (id) => changedP.get(id) || pls.get(id);
  const isTracked = (id) => { const p = playlistNow(id); return !p || p.tracked !== false; };

  /* ---- what the snapshot holds ----
     inLibrary: every song anywhere in the library, tracked playlist or not
     where:     videoId -> { item, pids } for the tracked playlists only */
  const inLibrary = new Set();
  const where = new Map();
  for (const sp of snap.playlists) {
    const tracked = isTracked(sp.id);
    for (const item of sp.tracks) {
      inLibrary.add(item.videoId);
      if (!tracked) continue;
      let w = where.get(item.videoId);
      if (!w) { w = { item, pids: [] }; where.set(item.videoId, w); }
      w.pids.push(sp.id);
      /* prefer a copy with real metadata, in case the same song shows twice */
      if (!w.item.available && item.available) w.item = item;
    }
  }

  /* ---- songs in the snapshot ---- */
  for (const [vid, w] of where) {
    const item = w.item;
    const good = item.available && hasRealTitle(item.title);
    let t;
    const cur = tracks.get(vid);
    if (!cur) {
      t = {
        id: vid, title: item.title, artists: item.artists, album: item.album, duration: item.duration,
        thumb: item.thumb, explicit: item.explicit,
        status: item.available ? 'active' : 'unavailable', statusChangedAt: at,
        firstSeenAt: at, lastSeenAt: at, playlists: {}, history: [], note: '',
      };
      changedT.set(vid, t);
      event(t, 'added');
      out.summary.added.push(vid);
      if (!item.available) out.summary.unavailable.push(vid);
      w.pids.forEach((pid) => { t.playlists[pid] = { since: at, removedAt: '' }; });
      continue;
    }

    t = editT(cur);
    t.lastSeenAt = at;
    if (good) {
      t.title = item.title;
      if (item.artists.length) t.artists = item.artists;
      if (item.album) t.album = item.album;
      if (item.duration) t.duration = item.duration;
      if (item.thumb) t.thumb = item.thumb;
      t.explicit = item.explicit;
    } else if (!hasRealTitle(t.title) && hasRealTitle(item.title)) {
      t.title = item.title; // better than nothing, even from a greyed-out row
      if (item.artists.length && !t.artists.length) t.artists = item.artists;
    }

    t.playlists = t.playlists || {};
    for (const pid of w.pids) {
      const m = t.playlists[pid];
      if (!m) {
        t.playlists[pid] = { since: at, removedAt: '' };
        event(t, 'added', pid);
      } else if (m.removedAt) {
        t.playlists[pid] = { since: at, removedAt: '' };
        event(t, 'readded', pid);
      }
    }

    const next = item.available ? 'active' : 'unavailable';
    if (next !== t.status) {
      if (next === 'unavailable') { event(t, 'unavailable'); out.summary.unavailable.push(vid); }
      else { event(t, 'restored'); out.summary.restored.push(vid); }
      t.status = next;
      t.statusChangedAt = at;
    }
  }

  /* ---- songs that left a tracked playlist, or the library ---- */
  for (const cur of tracks.values()) {
    const live = changedT.get(cur.id) || cur;
    const ms = live.playlists || {};
    let t = null;
    for (const pid of Object.keys(ms)) {
      if (ms[pid].removedAt || !isTracked(pid)) continue;
      const w = where.get(cur.id);
      if (w && w.pids.includes(pid)) continue;
      t = t || editT(cur);
      t.playlists[pid] = { since: ms[pid].since, removedAt: at };
      event(t, 'removed', pid);
      out.summary.removedFrom.push({ id: cur.id, playlist: pid });
    }
    if (!inLibrary.has(cur.id) && live.status !== 'removed') {
      t = t || editT(cur);
      const stillIn = Object.keys(t.playlists).some((pid) => !t.playlists[pid].removedAt);
      if (!stillIn) {
        t.status = 'removed';
        t.statusChangedAt = at;
        event(t, 'gone');
        out.summary.removed.push(cur.id);
      }
    }
  }

  /* ---- does this look like a bad fetch rather than real changes? ---- */
  for (const sp of snap.playlists) {
    const prev = pls.get(sp.id);
    if (prev && isTracked(sp.id) && !prev.gone && (prev.trackCount || 0) > 10 && sp.tracks.length === 0) {
      out.warnings.push(`"${prev.title}" had ${prev.trackCount} songs and is now empty.`);
    }
  }
  const before = [...pls.values()].filter((p) => !p.gone).length;
  if (before >= 2 && out.summary.gonePlaylists.length * 2 > before) {
    out.warnings.push(`${out.summary.gonePlaylists.length} of your ${before} playlists are missing from YouTube Music's answer.`);
  }
  const active = [...tracks.values()].filter((t) => t.status !== 'removed').length;
  if (active > 20 && out.summary.removed.length * 2 > active) {
    out.warnings.push(`${out.summary.removed.length} of ${active} archived songs would be marked removed.`);
  }

  const songs = new Set();
  snap.playlists.forEach((p) => p.tracks.forEach((t) => songs.add(t.videoId)));
  out.log = {
    id: at, at: new Date().toISOString(), fetchedAt: at,
    playlists: snap.playlists.length, songs: songs.size,
    added: out.summary.added.length, unavailable: out.summary.unavailable.length,
    restored: out.summary.restored.length, removed: out.summary.removed.length,
    removedFrom: out.summary.removedFrom.length,
  };
  out.tracks = [...changedT.values()];
  out.playlists = [...changedP.values()];
  return out;
}

/* Everything that happened in a merge, newest kinds first, for the results sheet. */
export function hasChanges(p) {
  const s = p.summary;
  return !!(s.added.length || s.unavailable.length || s.restored.length || s.removed.length ||
    s.removedFrom.length || s.newPlaylists.length || s.gonePlaylists.length);
}
