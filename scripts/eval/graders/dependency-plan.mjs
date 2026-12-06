import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.EVAL_PROJECT_ROOT;
const { buildPlan } = await import(pathToFileURL(resolve(root, 'src/planner.mjs')));
const { listTaskIds } = await import(pathToFileURL(resolve(root, 'src/tasks.mjs')));
const code = expected => error => error instanceof Error && error.code === expected;

test('legacy list API and empty planning remain compatible', () => {
  assert.deepEqual(listTaskIds([{ id: 'b' }, { id: 'a' }]), ['b', 'a']);
  assert.deepEqual(buildPlan([]), { batches: [], order: [] });
});
test('default batches honor dependency barriers and deterministic ready order', () => {
  const tasks = [{ id: 'd', deps: ['c'] }, { id: 'e' }, { id: 'c', deps: ['a'] }, { id: 'b' }, { id: 'a' }];
  assert.deepEqual(buildPlan(tasks), { batches: [['a', 'b'], ['c', 'e'], ['d']], order: ['a', 'b', 'c', 'e', 'd'] });
});
test('limited batches recompute ready tasks after each completed batch', () => {
  const tasks = [{ id: 'z' }, { id: 'aa', deps: ['a'] }, { id: 'a' }, { id: 'b', deps: ['aa'] }];
  assert.deepEqual(buildPlan(tasks, { maxParallel: 1 }), { batches: [['a'], ['aa'], ['b'], ['z']], order: ['a', 'aa', 'b', 'z'] });
  assert.deepEqual(buildPlan(tasks, { maxParallel: 10 }), { batches: [['a', 'z'], ['aa'], ['b']], order: ['a', 'z', 'aa', 'b'] });
});
test('selected targets include transitive dependencies and ignore duplicates', () => {
  const tasks = [{ id: 'unused' }, { id: 'd', deps: ['c'] }, { id: 'c', deps: ['b', 'a'] }, { id: 'b' }, { id: 'a' }];
  const expected = { batches: [['a', 'b'], ['c'], ['d']], order: ['a', 'b', 'c', 'd'] };
  assert.deepEqual(buildPlan(tasks, { targets: ['d', 'd'] }), expected);
  assert.deepEqual(buildPlan([...tasks].reverse(), { targets: ['d'] }), expected);
});
test('empty targets produce an empty plan for an otherwise valid graph', () => {
  assert.deepEqual(buildPlan([{ id: 'a' }, { id: 'b', deps: ['a'] }], { targets: [] }), { batches: [], order: [] });
});
test('invalid shapes and options are TypeError', () => {
  for (const tasks of [null, {}, 'tasks', [null], [[]], [{}], [{ id: '' }], [{ id: ' ' }], [{ id: 1 }], [{ id: 'a', deps: null }], [{ id: 'a', deps: 'b' }], [{ id: 'a', deps: [''] }], [{ id: 'a', deps: [3] }], Array(1)]) {
    assert.throws(() => buildPlan(tasks), TypeError);
  }
  for (const options of [null, [], 1, 'options']) assert.throws(() => buildPlan([], options), TypeError);
  for (const maxParallel of [0, -1, 0.5, NaN, Infinity, '2', null]) assert.throws(() => buildPlan([], { maxParallel }), TypeError);
  for (const targets of [null, 'a', {}, [''], ['  '], [1], Array(1)]) assert.throws(() => buildPlan([], { targets }), TypeError);
});
test('task IDs are unique but duplicate dependency references are harmless', () => {
  assert.throws(() => buildPlan([{ id: 'a' }, { id: 'a' }]), TypeError);
  assert.deepEqual(buildPlan([{ id: 'b', deps: ['a', 'a'] }, { id: 'a' }]), { batches: [['a'], ['b']], order: ['a', 'b'] });
});
test('missing dependencies anywhere in the graph are diagnosed before target selection', () => {
  const tasks = [{ id: 'a' }, { id: 'unused', deps: ['missing'] }];
  for (const options of [{}, { targets: ['a'] }, { targets: [] }]) assert.throws(() => buildPlan(tasks, options), code('MISSING_DEPENDENCY'));
});
test('cycles including self-cycles and unselected branches are rejected', () => {
  assert.throws(() => buildPlan([{ id: 'a', deps: ['a'] }]), code('CYCLE'));
  const tasks = [{ id: 'ok' }, { id: 'a', deps: ['b'] }, { id: 'b', deps: ['c'] }, { id: 'c', deps: ['a'] }];
  for (const options of [{}, { targets: ['ok'] }, { targets: [] }]) assert.throws(() => buildPlan(tasks, options), code('CYCLE'));
});
test('unknown targets are diagnosed and frozen inputs work without mutation', () => {
  assert.throws(() => buildPlan([{ id: 'a' }], { targets: ['missing'] }), code('UNKNOWN_TARGET'));
  const tasks = Object.freeze([Object.freeze({ id: 'c', deps: Object.freeze(['b', 'a', 'a']) }), Object.freeze({ id: 'b' }), Object.freeze({ id: 'a' })]);
  const options = Object.freeze({ targets: Object.freeze(['c']), maxParallel: 2 });
  assert.deepEqual(buildPlan(tasks, options), { batches: [['a', 'b'], ['c']], order: ['a', 'b', 'c'] });
  assert.deepEqual(listTaskIds(tasks), ['c', 'b', 'a']); assert.deepEqual(tasks[0].deps, ['b', 'a', 'a']);
});
