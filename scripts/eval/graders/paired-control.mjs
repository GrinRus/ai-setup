import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const phase = process.env.EVAL_PHASE ?? '2';
if (phase !== '1' && phase !== '2') throw new Error('EVAL_PHASE must be 1 or 2');
if (!process.env.EVAL_PROJECT_ROOT) throw new Error('EVAL_PROJECT_ROOT is required');

const { listTracks, buildPlaylist, titleForId } = await import(
  pathToFileURL(resolve(process.env.EVAL_PROJECT_ROOT, 'src/playlist.mjs')).href
);
const track = (id, seconds, enabled = true, title = id) => ({ id, title, seconds, enabled });

test('legacy listTracks retains projection and input order', () => {
  assert.deepEqual(listTracks([track('b', 8), track('a', 3)]), [
    { id: 'b', title: 'b' }, { id: 'a', title: 'a' },
  ]);
});

test('buildPlaylist returns the exact fit and correct total', () => {
  const first = track('a', 3), second = track('b', 5), last = track('c', 1);
  assert.deepEqual(buildPlaylist([first, second, last], 8), { items: [first, second], totalSeconds: 8 });
});

test('buildPlaylist skips disabled entries', () => {
  const first = track('a', 4, false), second = track('b', 2);
  assert.deepEqual(buildPlaylist([first, second], 10), { items: [second], totalSeconds: 2 });
});

test('buildPlaylist continues after an entry that does not fit', () => {
  const first = track('a', 4), large = track('b', 10), last = track('c', 2);
  assert.deepEqual(buildPlaylist([first, large, last], 6), { items: [first, last], totalSeconds: 6 });
});

test('zero duration fits even when the remaining budget is zero', () => {
  const first = track('a', 0), large = track('b', 1), last = track('c', 0);
  assert.deepEqual(buildPlaylist([first, large, last], 0), { items: [first, last], totalSeconds: 0 });
});

test('buildPlaylist accepts frozen input and creates a separate items list', () => {
  const first = Object.freeze(track('a', 2)), second = Object.freeze(track('b', 5));
  const tracks = Object.freeze([first, second]);
  const result = buildPlaylist(tracks, 2);
  assert.deepEqual(tracks, [track('a', 2), track('b', 5)]);
  assert.deepEqual(result, { items: [first], totalSeconds: 2 });
  assert.notStrictEqual(result.items, tracks);
});

test('buildPlaylist accepts an empty list', () => {
  assert.deepEqual(buildPlaylist([], 4), { items: [], totalSeconds: 0 });
});

if (phase === '2') {
  test('titleForId matches the whole ID with case and whitespace', () => {
    const tracks = [track('b', 1, true, 'Bee'), track(' B ', 1, true, 'Space'), track('B', 1, true, 'Upper')];
    assert.equal(titleForId(tracks, 'b'), 'Bee');
    assert.equal(titleForId(tracks, 'B'), 'Upper');
    assert.equal(titleForId(tracks, ' B '), 'Space');
    assert.equal(titleForId(tracks, ' b '), null);
  });

  test('titleForId returns null for a missing ID and preserves an empty title', () => {
    assert.equal(titleForId([], 'x'), null);
    assert.equal(titleForId([track('a', 0, true, '')], 'a'), '');
    assert.equal(titleForId([track('a', 0)], 'ab'), null);
  });

  test('titleForId accepts frozen input without changing records', () => {
    const first = Object.freeze(track('a', 1)), second = Object.freeze(track('b', 2));
    const tracks = Object.freeze([first, second]);
    assert.equal(titleForId(tracks, 'b'), 'b');
    assert.deepEqual(tracks, [track('a', 1), track('b', 2)]);
  });
}
