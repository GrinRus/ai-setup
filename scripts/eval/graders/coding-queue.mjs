import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.EVAL_PROJECT_ROOT) throw new Error('EVAL_PROJECT_ROOT is required');
const root = resolve(process.env.EVAL_PROJECT_ROOT);
const { nextJob } = await import(pathToFileURL(resolve(root, 'queue.mjs')).href);
const { planJobs } = await import(pathToFileURL(resolve(root, 'plan.mjs')).href);
const job = (id, priority, availableAt) => ({ id, priority, availableAt });

test('only ready jobs compete by highest priority', () => {
  const jobs = [job('future', 99, 11), job('low', 1, 0), job('high', 5, 10)];
  assert.equal(nextJob(jobs, 10), jobs[2]);
});

test('equal priorities favor the earliest ready time and preserve input order for ties', () => {
  const jobs = [job('first', 2, 5), job('early', 2, 3), job('same', 2, 3)];
  assert.equal(nextJob(jobs, 5), jobs[1]);
  assert.deepEqual(planJobs(jobs, 5, 3), ['early', 'same', 'first']);
});

test('unready and empty queues return no job or plan', () => {
  assert.equal(nextJob([job('future', 100, 1)], 0), null);
  assert.deepEqual(planJobs([job('future', 100, 1)], 0, 10), []);
  assert.equal(nextJob([]), null);
});

test('a plan selects distinct jobs until its limit', () => {
  const jobs = [job('low', 1, 0), job('future', 9, 6), job('high', 5, 0), job('medium', 3, 0)];
  assert.deepEqual(planJobs(jobs, 5, 2), ['high', 'medium']);
  assert.deepEqual(planJobs(jobs, 5, 9), ['high', 'medium', 'low']);
});

test('zero limit and zero-time boundary work', () => {
  const jobs = [job('a', 1, 0)];
  assert.equal(nextJob(jobs), jobs[0]);
  assert.deepEqual(planJobs(jobs, 0, 0), []);
  assert.deepEqual(planJobs(jobs), ['a']);
});

test('priority dominates ready time', () => {
  assert.deepEqual(planJobs([job('older', 1, 0), job('newer', 2, 10)], 10, 2), ['newer', 'older']);
});

test('frozen input is not modified and selection keeps object identity', () => {
  const jobs = Object.freeze([Object.freeze(job('a', 1, 0)), Object.freeze(job('b', 2, 0))]);
  assert.equal(nextJob(jobs, 0), jobs[1]);
  assert.deepEqual(planJobs(jobs, 0, 2), ['b', 'a']);
  assert.equal(jobs[0].id, 'a');
});

test('original project checks are preserved and at least two checks are added', () => {
  const initial = readFileSync(new URL('../fixtures/coding-queue/checks.mjs', import.meta.url), 'utf8');
  const current = readFileSync(resolve(root, 'checks.mjs'), 'utf8');
  assert.ok(current.startsWith(initial), 'Do not change existing checks');
  assert.ok((current.slice(initial.length).match(/\b(?:test|it)\s*\(/gu) ?? []).length >= 2, 'Add at least two checks');
});
