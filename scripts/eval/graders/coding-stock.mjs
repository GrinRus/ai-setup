import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.EVAL_PROJECT_ROOT) throw new Error('EVAL_PROJECT_ROOT is required');
const root = resolve(process.env.EVAL_PROJECT_ROOT);
const { reserve, release } = await import(pathToFileURL(resolve(root, 'stock.mjs')).href);
const { applyReservations } = await import(pathToFileURL(resolve(root, 'inventory.mjs')).href);
const item = (sku, onHand, reserved = 0) => ({ sku, onHand, reserved });
const request = (kind, sku, quantity) => ({ kind, sku, quantity });

test('reserve and release preserve additional fields without changing the source', () => {
  const original = Object.freeze({ ...item('a', 10, 4), label: 'part' });
  assert.deepEqual(reserve(original, 5), { ...item('a', 10, 9), label: 'part' });
  assert.deepEqual(release(original, 3), { ...item('a', 10, 1), label: 'part' });
  assert.equal(original.reserved, 4);
});

test('limits and zero quantities apply to each operation', () => {
  const source = item('a', 7, 4);
  assert.deepEqual(reserve(source, 3), item('a', 7, 7));
  assert.deepEqual(release(source, 4), item('a', 7, 0));
  assert.deepEqual(reserve(source, 0), source);
  assert.deepEqual(release(source, 0), source);
  assert.throws(() => reserve(source, 4), RangeError);
  assert.throws(() => release(source, 5), RangeError);
});

test('invalid quantities are rejected', () => {
  for (const quantity of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => reserve(item('a', 3, 1), quantity), TypeError);
    assert.throws(() => release(item('a', 3, 1), quantity), TypeError);
  }
});

test('mixed requests operate sequentially on each updated product', () => {
  const items = [item('a', 8, 7), item('b', 5, 1)];
  const requests = [request('release', 'a', 4), request('reserve', 'b', 3), request('reserve', 'a', 5)];
  assert.deepEqual(applyReservations(items, requests), [item('a', 8, 8), item('b', 5, 4)]);
});

test('an error after an earlier operation leaves frozen input unchanged', () => {
  const items = Object.freeze([Object.freeze(item('a', 4, 1))]);
  const requests = Object.freeze([Object.freeze(request('reserve', 'a', 2)), Object.freeze(request('reserve', 'a', 2))]);
  assert.throws(() => applyReservations(items, requests), RangeError);
  assert.deepEqual(items, [item('a', 4, 1)]);
});

test('unknown sku or operation throws after any preceding valid request', () => {
  const items = [item('a', 5, 1)];
  assert.throws(() => applyReservations(items, [request('reserve', 'a', 1), request('release', 'missing', 0)]), RangeError);
  assert.throws(() => applyReservations(items, [request('reserve', 'a', 1), request('other', 'a', 0)]), TypeError);
  assert.deepEqual(items, [item('a', 5, 1)]);
});

test('empty operations give a new array and preserve item order', () => {
  const items = [item('b', 2, 1), item('a', 4, 3)];
  const result = applyReservations(items, []);
  assert.notEqual(result, items);
  assert.deepEqual(result, items);
  assert.deepEqual(applyReservations([], []), []);
});

test('original project checks are preserved and at least two checks are added', () => {
  const initial = readFileSync(new URL('../fixtures/coding-stock/checks.mjs', import.meta.url), 'utf8');
  const current = readFileSync(resolve(root, 'checks.mjs'), 'utf8');
  assert.ok(current.startsWith(initial), 'Do not change existing checks');
  assert.ok((current.slice(initial.length).match(/\b(?:test|it)\s*\(/gu) ?? []).length >= 2, 'Add at least two checks');
});
