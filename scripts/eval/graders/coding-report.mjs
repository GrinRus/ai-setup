import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const from = name => import(pathToFileURL(join(process.env.EVAL_PROJECT_ROOT, name + '.mjs')));
const { modelCosts, countAccepted } = await from('costs');
const { modelLines, qualityLine } = await from('lines');
const attempt = (accepted, byModel) => Object.freeze({ accepted, byModel: Object.freeze(byModel) });
const row = (model, known, missing, perAccepted) => ({ model, known, missing, perAccepted });
const mixed = Object.freeze([attempt(false, { c: 10, A: 8 }), attempt(true, { c: null, A: 4 }),
  attempt(true, { c: 2, b: 0 }), attempt(true, { c: null, A: 1 })]);

test('existing exports', () => {
  assert.equal(countAccepted(mixed), 3);
  assert.equal(qualityLine(mixed), '3/4');
});
test('empty samples', () => {
  assert.deepEqual(modelCosts([]), []);
  assert.deepEqual(modelLines([attempt(true, {})]), []);
});
test('costs of failed attempts and global denominator', () => {
  assert.deepEqual(modelCosts([attempt(true, {}), attempt(true, { x: 4 }), attempt(false, { x: 3 })]),
    [row('x', 7, 0, 3.5)]);
});
test('unknowns and missing model are distinct', () => {
  assert.deepEqual(modelCosts(mixed), [row('A', 13, 0, 13 / 3), row('b', 0, 0, 0), row('c', 12, 2, null)]);
});
test('failed tasks only', () => {
  const failed = [attempt(false, { x: 3, y: null })];
  assert.deepEqual(modelCosts(failed), [row('x', 3, 0, null), row('y', 0, 1, null)]);
  assert.deepEqual(modelLines(failed), ['x | 3 | 0 | unknown', 'y | 0 | 1 | unknown']);
});
test('formatting does not round source costs', () => {
  assert.deepEqual(modelLines(mixed), ['A | 13 | 0 | 4.33', 'b | 0 | 0 | 0.00', 'c | 12 | 2 | unknown']);
});
test('arbitrary own keys, including inherited method names', () => {
  const data = Object.setPrototypeOf({ constructor: 2, toString: 1, ['__proto__']: 3 }, { extra: 4 });
  assert.deepEqual(modelCosts([attempt(true, data)]), [row('__proto__', 3, 0, 3), row('constructor', 2, 0, 2), row('toString', 1, 0, 1)]);
});
test('lexical order for integer-looking identifiers', () => {
  assert.deepEqual(modelLines([attempt(true, { 11: 4, 2: 6 })]), ['11 | 4 | 0 | 4.00', '2 | 6 | 0 | 6.00']);
});
