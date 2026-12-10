import test from 'node:test';
import assert from 'node:assert/strict';
import { directions } from './replay.mjs';

test('empty input is idle', () => {
  assert.deepEqual(directions([], [1, 2]), [0, 0]);
});
test('press then release', () => {
  const events = [{ at: 3, key: 'A', down: true }, { at: 9, key: 'A', down: false }];
  assert.deepEqual(directions(events, [2, 3, 8, 9]), [0, -1, -1, 0]);
});
