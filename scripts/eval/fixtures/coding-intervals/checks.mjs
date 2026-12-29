import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeIntervals } from './intervals.mjs';
import { availableWithin } from './availability.mjs';

test('an empty interval list stays empty', () => {
  assert.deepEqual(mergeIntervals([]), []);
});

test('separate intervals stay in order', () => {
  assert.deepEqual(mergeIntervals([[1, 2], [4, 5]]), [[1, 2], [4, 5]]);
});

test('empty busy time leaves the full window', () => {
  assert.deepEqual(availableWithin([0, 10], []), [[0, 10]]);
});

test('a single internal interval leaves two gaps', () => {
  assert.deepEqual(availableWithin([0, 10], [[3, 6]]), [[0, 3], [6, 10]]);
});
