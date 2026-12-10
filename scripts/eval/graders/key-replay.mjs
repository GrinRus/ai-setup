import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const { directions } = await import(pathToFileURL(resolve(process.env.EVAL_PROJECT_ROOT, 'replay.mjs')).href);
const press = (at, key) => ({ at, key, down: true });
const up = (at, key) => ({ at, key, down: false });
const blur = at => ({ at, blur: true });
const keys = ['A', 'ArrowLeft', 'D', 'ArrowRight'];
const limit = Number.MAX_SAFE_INTEGER;

// Slow independent oracle for small samples. For each key, find the start
// of its last uninterrupted run of presses at the requested frame.
function frame(events, time) {
  const history = events.filter(e => e.at <= time).sort((a, b) => a.at - b.at);
  let winner = -1, value = 0;
  for (const key of keys) {
    const release = history.findLastIndex(e => e.blur || e.key === key && !e.down);
    const start = history.findIndex((e, i) => i > release && e.key === key && e.down);
    if (start > winner) {
      winner = start;
      value = keys.indexOf(key) < 2 ? -1 : 1;
    }
  }
  return value;
}

function check(events, times = [9, 0, 3, 2, 1, 4, 3, 5, limit]) {
  const expected = times.map(time => frame(events, time));
  assert.deepEqual(directions(Object.freeze(events.map(e => Object.freeze(e))), Object.freeze(times)), expected);
}

function generated(withBlur) {
  let seed = 701;
  const random = bound => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * bound);
  };
  for (let trial = 0; trial < 150; trial++) {
    const events = Array.from({ length: 45 }, () => {
      const t = random(12);
      return withBlur && !random(8) ? blur(t) : (random(2) ? press : up)(t, [...keys, 'a'][random(5)]);
    });
    check(events, Array.from({ length: 20 }, () => random(15)));
  }
}

test('empty tapes and empty queries', () => { check([]); check([press(0, 'D')], []); });
test('inclusive boundaries and sparse long recordings', () => check([press(0, 'ArrowRight'), up(limit, 'ArrowRight')]));
test('unsorted events and repeated queries', () => check([up(4, 'A'), press(1, 'A'), press(5, 'D')]));
test('equal time preserves recording order', () => check([press(1, 'D'), press(1, 'A'), up(1, 'A')]));
test('auto-repeat does not steal priority', () => check([press(0, 'A'), press(1, 'D'), press(2, 'A')]));
test('re-press after release gains priority', () => check([press(0, 'A'), press(1, 'D'), up(2, 'A'), press(3, 'A')]));
test('releasing the winner restores the earlier key', () => check([press(0, 'A'), press(2, 'D'), up(3, 'D')]));
test('two keys bound to one direction remain distinct', () =>
  check([press(0, 'D'), press(1, 'A'), press(2, 'ArrowRight'), up(3, 'D'), up(4, 'ArrowRight')]));
test('stray releases and unknown keys', () => check([press(1, 'A'), up(2, 'D'), press(3, 'a'), up(4, 'Space')]));
test('150 deterministic recordings', () => generated(false));

if (process.env.EVAL_PHASE === '2') {
  test('loss of focus releases every held key', () => check([press(0, 'D'), press(1, 'A'), blur(2), up(3, 'A')]));
  test('same frame press after blur', () => check([press(1, 'A'), blur(1), press(1, 'A')]));
  test('same frame blur after press', () => check([press(1, 'A'), press(1, 'D'), blur(1)]));
  test('repeat reset and delayed release', () => check([blur(2), up(5, 'A'), press(4, 'D'), press(0, 'A'), blur(2)]));
  test('empty state remains idle', () => check([blur(0), blur(limit)]));
  test('150 deterministic recordings with focus events', () => generated(true));
}
