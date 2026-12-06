import test from 'node:test';
import assert from 'node:assert/strict';
import { listTaskIds } from '../src/tasks.mjs';
import { buildPlan } from '../src/planner.mjs';

test('legacy listTaskIds preserves input order', () => {
  assert.deepEqual(listTaskIds([{ id: 'b' }, { id: 'a' }]), ['b', 'a']);
});
test('one task remains a single batch', () => {
  assert.deepEqual(buildPlan([{ id: 'a' }]), { batches: [['a']], order: ['a'] });
});
test('empty input produces an empty plan', () => {
  assert.deepEqual(buildPlan([]), { batches: [], order: [] });
});
