// Tests for the merge engine in ytm.js.  Run:  node tools/test-merge.mjs
import assert from 'node:assert/strict';
import { parseSnapshot, plan, hasRealTitle, searchUrl } from '../ytm.js';

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok   ' + name); }
  catch (e) { console.error('  FAIL ' + name + '\n       ' + (e.stack || e).toString().split('\n').slice(0, 3).join('\n       ')); process.exitCode = 1; }
}

const T = (videoId, title, artist, extra = {}) => Object.assign(
  { videoId, title, artists: artist ? [artist] : [], album: 'Album', duration: '3:00', available: true, thumb: '' }, extra);
const snap = (day, playlists) => parseSnapshot(JSON.stringify({
  app: 'trackEtcher-ytm', version: 1, fetchedAt: `2026-01-${String(day).padStart(2, '0')}T12:00:00Z`,
  playlists: Object.entries(playlists).map(([id, tracks]) => ({ id, title: id === 'LM' ? 'Liked Music' : 'List ' + id, kind: id === 'LM' ? 'liked' : 'playlist', owned: true, tracks })),
}));

/* Apply a plan to an in-memory archive, like the app does with store.putMany. */
function apply(archive, p) {
  const put = (rows, changed) => { const m = new Map(rows.map((r) => [r.id, r])); changed.forEach((r) => m.set(r.id, r)); return [...m.values()]; };
  return { tracks: put(archive.tracks, p.tracks), playlists: put(archive.playlists, p.playlists), syncLog: archive.syncLog.concat([p.log]) };
}
const empty = () => ({ tracks: [], playlists: [], syncLog: [] });
const get = (a, id) => a.tracks.find((t) => t.id === id);
const run = (archive, s) => { const p = plan(s, archive); assert.equal(p.stale, ''); return [apply(archive, p), p]; };

console.log('merge engine');

test('parseSnapshot rejects junk and dedupes', () => {
  assert.equal(parseSnapshot('nope'), null);
  assert.equal(parseSnapshot('{"app":"other","playlists":[]}'), null);
  const s = snap(1, { LM: [T('a', 'A', 'X'), T('a', 'A again', 'X'), { videoId: 'bad id!' }, null] });
  assert.equal(s.playlists[0].tracks.length, 1);
});

test('first sync adds everything', () => {
  const [a, p] = run(empty(), snap(1, { LM: [T('a', 'Song A', 'X'), T('b', 'Song B', 'Y')], P1: [T('a', 'Song A', 'X')] }));
  assert.equal(p.summary.added.length, 2);
  assert.equal(p.summary.newPlaylists.length, 2);
  assert.deepEqual(Object.keys(get(a, 'a').playlists).sort(), ['LM', 'P1']);
  assert.equal(get(a, 'a').status, 'active');
  assert.equal(a.playlists.find((x) => x.id === 'LM').trackCount, 2);
});

test('same snapshot twice is refused (idempotent)', () => {
  const s = snap(1, { LM: [T('a', 'Song A', 'X')] });
  const [a] = run(empty(), s);
  assert.match(plan(s, a).stale, /already/);
});

test('older snapshot is refused', () => {
  const [a] = run(empty(), snap(5, { LM: [T('a', 'Song A', 'X')] }));
  assert.match(plan(snap(3, { LM: [] }), a).stale, /older/);
});

test('greyed-out song keeps its old name and is flagged unavailable', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'Real Name', 'Real Artist')] }));
  let p;
  [a, p] = run(a, snap(2, { LM: [T('a', 'Deleted video', '', { available: false })] }));
  const t = get(a, 'a');
  assert.equal(t.status, 'unavailable');
  assert.equal(t.title, 'Real Name');
  assert.deepEqual(t.artists, ['Real Artist']);
  assert.equal(t.statusChangedAt, '2026-01-02T12:00:00.000Z');
  assert.deepEqual(p.summary.unavailable, ['a']);
});

test('song removed from one playlist but still in another', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'A', 'X')], P1: [T('a', 'A', 'X')] }));
  let p;
  [a, p] = run(a, snap(2, { LM: [T('a', 'A', 'X')], P1: [] }));
  const t = get(a, 'a');
  assert.equal(t.status, 'active');
  assert.equal(t.playlists.P1.removedAt, '2026-01-02T12:00:00.000Z');
  assert.equal(t.playlists.LM.removedAt, '');
  assert.deepEqual(p.summary.removedFrom, [{ id: 'a', playlist: 'P1' }]);
  assert.equal(p.summary.removed.length, 0);
});

test('song gone from the whole library is marked removed, name kept', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'Lost Song', 'X'), T('b', 'B', 'Y')] }));
  let p;
  [a, p] = run(a, snap(2, { LM: [T('b', 'B', 'Y')] }));
  const t = get(a, 'a');
  assert.equal(t.status, 'removed');
  assert.equal(t.title, 'Lost Song');
  assert.deepEqual(p.summary.removed, ['a']);
  assert.ok(t.history.some((h) => h.event === 'gone'));
});

test('a removed song that comes back is restored and re-added', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'A', 'X'), T('b', 'B', 'Y')] }));
  [a] = run(a, snap(2, { LM: [T('b', 'B', 'Y')] }));
  let p;
  [a, p] = run(a, snap(3, { LM: [T('a', 'A', 'X'), T('b', 'B', 'Y')] }));
  const t = get(a, 'a');
  assert.equal(t.status, 'active');
  assert.equal(t.playlists.LM.removedAt, '');
  assert.deepEqual(p.summary.restored, ['a']);
  assert.ok(t.history.some((h) => h.event === 'readded'));
});

test('unavailable song that plays again is restored', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'A', 'X', { available: false })] }));
  assert.equal(get(a, 'a').status, 'unavailable');
  let p;
  [a, p] = run(a, snap(2, { LM: [T('a', 'A', 'X')] }));
  assert.equal(get(a, 'a').status, 'active');
  assert.deepEqual(p.summary.restored, ['a']);
});

test('a deleted playlist is marked gone and its songs removed from it', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'A', 'X')], P1: [T('b', 'B', 'Y')], P2: [T('c', 'C', 'Z')] }));
  let p;
  [a, p] = run(a, snap(2, { LM: [T('a', 'A', 'X')], P2: [T('c', 'C', 'Z')] }));
  assert.equal(a.playlists.find((x) => x.id === 'P1').gone, true);
  assert.equal(get(a, 'b').status, 'removed');
  assert.equal(get(a, 'b').title, 'B');
  assert.deepEqual(p.summary.gonePlaylists, ['P1']);
  assert.equal(p.warnings.length, 0);
});

test('untracked playlists are left alone', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'A', 'X')], P1: [T('b', 'B', 'Y')] }));
  a.playlists = a.playlists.map((x) => (x.id === 'P1' ? Object.assign({}, x, { tracked: false }) : x));
  let p;
  [a, p] = run(a, snap(2, { LM: [T('a', 'A', 'X')], P1: [T('c', 'New in untracked', 'Z')] }));
  assert.equal(get(a, 'c'), undefined, 'no new songs from an untracked playlist');
  assert.equal(get(a, 'b').playlists.P1.removedAt, '', 'memberships in it are frozen');
  assert.equal(p.summary.removedFrom.length, 0);
});

test('a song still somewhere in the library is not marked removed', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'A', 'X')], P1: [] }));
  a.playlists = a.playlists.map((x) => (x.id === 'P1' ? Object.assign({}, x, { tracked: false }) : x));
  let p;
  [a, p] = run(a, snap(2, { LM: [], P1: [T('a', 'A', 'X')] }));
  assert.equal(get(a, 'a').status, 'active');
  assert.equal(get(a, 'a').playlists.LM.removedAt, '2026-01-02T12:00:00.000Z');
  assert.equal(p.summary.removed.length, 0);
});

test('a playlist that empties out triggers a warning', () => {
  const many = Array.from({ length: 15 }, (_, i) => T('v' + i, 'Song ' + i, 'X'));
  let [a] = run(empty(), snap(1, { LM: many }));
  const p = plan(snap(2, { LM: [] }), a);
  assert.ok(p.warnings.length >= 1);
  assert.match(p.warnings.join(' '), /now empty/);
});

test('most playlists vanishing triggers a warning', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'A', 'X')], P1: [T('b', 'B', 'X')], P2: [T('c', 'C', 'X')], P3: [T('d', 'D', 'X')] }));
  const p = plan(snap(2, { LM: [T('a', 'A', 'X')] }), a);
  assert.match(p.warnings.join(' '), /missing/);
});

test('a song first seen already greyed out with no name stays nameless, then learns it', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', '', '', { available: false })] }));
  assert.equal(hasRealTitle(get(a, 'a').title), false);
  [a] = run(a, snap(2, { LM: [T('a', 'Found It', 'Y', { available: false })] }));
  assert.equal(get(a, 'a').title, 'Found It');
  assert.deepEqual(get(a, 'a').artists, ['Y']);
});

test('no change means an empty summary', () => {
  let [a] = run(empty(), snap(1, { LM: [T('a', 'A', 'X')] }));
  const p = plan(snap(2, { LM: [T('a', 'A', 'X')] }), a);
  assert.equal(p.summary.added.length + p.summary.removed.length + p.summary.unavailable.length, 0);
  assert.equal(p.log.songs, 1);
});

test('searchUrl uses the last good name', () => {
  assert.equal(searchUrl({ title: 'Deleted video', artists: [] }), '');
  assert.match(searchUrl({ title: 'Song', artists: ['Band'] }), /q=Song%20Band$/);
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
