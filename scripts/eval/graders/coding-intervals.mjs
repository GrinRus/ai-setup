import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.EVAL_PROJECT_ROOT) throw new Error('EVAL_PROJECT_ROOT is required');
const root = resolve(process.env.EVAL_PROJECT_ROOT);
const { mergeIntervals } = await import(pathToFileURL(resolve(root, 'intervals.mjs')).href);
const { availableWithin } = await import(pathToFileURL(resolve(root, 'availability.mjs')).href);

test('unsorted overlapping, nested and duplicate intervals merge', () => {
  assert.deepEqual(mergeIntervals([[4, 8], [1, 6], [2, 3], [4, 8], [10, 12]]), [[1, 8], [10, 12]]);
});

test('touching intervals merge while separate gaps survive', () => {
  assert.deepEqual(mergeIntervals([[6, 8], [1, 3], [3, 6], [10, 11]]), [[1, 8], [10, 11]]);
});

test('busy ranges are clamped to the window and sorted before subtraction', () => {
  assert.deepEqual(availableWithin([0, 20], [[15, 25], [-3, 2], [6, 10], [4, 7]]), [[2, 4], [10, 15]]);
});

test('covering intervals and empty busy time produce the expected boundary cases', () => {
  assert.deepEqual(availableWithin([0, 5], [[-1, 8]]), []);
  assert.deepEqual(availableWithin([0, 5], []), [[0, 5]]);
  assert.deepEqual(availableWithin([0, 5], [[-3, 0], [5, 9]]), [[0, 5]]);
});

test('adjacent, duplicate and nested busy ranges never create phantom gaps', () => {
  assert.deepEqual(availableWithin([0, 10], [[2, 4], [4, 6], [2, 6], [3, 5], [8, 10]]), [[0, 2], [6, 8]]);
});

test('negative values and gaps at both endpoints are supported', () => {
  assert.deepEqual(availableWithin([-8, 4], [[-6, -3], [-1, 2]]), [[-8, -6], [-3, -1], [2, 4]]);
});

test('input arrays remain frozen and all returned intervals are copies', () => {
  const window = Object.freeze([0, 10]);
  const busy = Object.freeze([Object.freeze([7, 8]), Object.freeze([1, 2])]);
  const merged = mergeIntervals(busy);
  assert.notEqual(merged, busy);
  assert.deepEqual(merged, [[1, 2], [7, 8]]);
  for (const part of merged) for (const source of busy) assert.notEqual(part, source);
  const free = availableWithin(window, busy);
  assert.deepEqual(free, [[0, 1], [2, 7], [8, 10]]);
  for (const part of free) for (const source of [window, ...busy]) assert.notEqual(part, source);
  const empty = availableWithin(window, []);
  assert.notEqual(empty[0], window);
});

test('original project checks are preserved and at least two checks are added', () => {
  const initial = readFileSync(new URL('../fixtures/coding-intervals/checks.mjs', import.meta.url), 'utf8');
  const current = readFileSync(resolve(root, 'checks.mjs'), 'utf8');
  assert.ok(current.startsWith(initial), 'Do not change existing checks');
  assert.ok((current.slice(initial.length).match(/\b(?:test|it)\s*\(/gu) ?? []).length >= 2, 'Add at least two checks');
});
