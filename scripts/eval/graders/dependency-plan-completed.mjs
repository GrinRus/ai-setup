import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { buildPlan } = await import(pathToFileURL(resolve(process.env.EVAL_PROJECT_ROOT, 'src/planner.mjs')));
const code = expected => error => error instanceof Error && error.code === expected;

test('completed tasks disappear and satisfy dependencies of unfinished work', () => {
  const tasks = [{ id: 'a' }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['b'] }, { id: 'd', deps: ['a'] }];
  assert.deepEqual(buildPlan(tasks, { completed: ['a'] }), { batches: [['b', 'd'], ['c']], order: ['b', 'd', 'c'] });
  assert.deepEqual(buildPlan(tasks, { completed: ['a', 'b', 'c', 'd'] }), { batches: [], order: [] });
});
test('target dependency traversal stops at completed nodes', () => {
  const tasks = [{ id: 'a' }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['b'] }, { id: 'unused' }];
  assert.deepEqual(buildPlan(tasks, { targets: ['c'], completed: ['b'] }), { batches: [['c']], order: ['c'] });
  assert.deepEqual(buildPlan(tasks, { targets: ['b'], completed: ['b'] }), { batches: [], order: [] });
});
test('without targets every unfinished node is planned even behind a completed task', () => {
  const tasks = [{ id: 'a' }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['b'] }];
  assert.deepEqual(buildPlan(tasks, { completed: ['b'], maxParallel: 1 }), { batches: [['a'], ['c']], order: ['a', 'c'] });
});
test('completed arguments are validated and unknown IDs have a distinct diagnostic', () => {
  for (const completed of [null, 'a', {}, [''], ['  '], [1], Array(1)]) assert.throws(() => buildPlan([{ id: 'a' }], { completed }), TypeError);
  assert.throws(() => buildPlan([{ id: 'a' }], { completed: ['missing'] }), code('UNKNOWN_COMPLETED'));
});
test('completed status never conceals invalid edges or cycles', () => {
  assert.throws(() => buildPlan([{ id: 'a', deps: ['missing'] }], { targets: [], completed: ['a'] }), code('MISSING_DEPENDENCY'));
  assert.throws(() => buildPlan([{ id: 'a', deps: ['a'] }], { targets: [], completed: ['a'] }), code('CYCLE'));
});
test('duplicates, defaults and frozen completed inputs remain deterministic', () => {
  const tasks = Object.freeze([Object.freeze({ id: 'b', deps: Object.freeze(['a']) }), Object.freeze({ id: 'a' })]);
  assert.deepEqual(buildPlan(tasks), buildPlan(tasks, { completed: [] }));
  const completed = Object.freeze(['a', 'a']);
  assert.deepEqual(buildPlan(tasks, Object.freeze({ completed })), { batches: [['b']], order: ['b'] });
  assert.deepEqual(completed, ['a', 'a']); assert.deepEqual(tasks[0].deps, ['a']);
});
