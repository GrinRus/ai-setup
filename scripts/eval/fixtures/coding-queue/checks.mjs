import test from 'node:test';
import assert from 'node:assert/strict';
import { nextJob } from './queue.mjs';
import { planJobs } from './plan.mjs';

const job = id => ({ id, priority: 1, availableAt: 0 });

test('an empty queue has no next job', () => {
  assert.equal(nextJob([]), null);
});

test('the first of equally ranked ready jobs is selected', () => {
  const jobs = [job('a'), job('b')];
  assert.equal(nextJob(jobs), jobs[0]);
});

test('a default plan selects the first job', () => {
  assert.deepEqual(planJobs([job('a'), job('b')]), ['a']);
});

test('empty plans and zero limits have no jobs', () => {
  assert.deepEqual(planJobs([], 0, 3), []);
  assert.deepEqual(planJobs([job('a')], 0, 0), []);
});
