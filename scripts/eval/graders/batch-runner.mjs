import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { runBatch } = await import(pathToFileURL(resolve(process.env.EVAL_PROJECT_ROOT, 'src/batch.mjs')));
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; }
test('results retain input order despite reverse completion', async () => {
  const jobs = [deferred(), deferred(), deferred()];
  const pending = runBatch(['a', 'b', 'c'], (_, i) => jobs[i].promise, { concurrency: 3 });
  jobs[2].resolve('C'); await tick(); jobs[1].resolve('B'); await tick(); jobs[0].resolve('A');
  assert.deepEqual(await pending, ['A', 'B', 'C']);
});
test('concurrency cap and index/signal arguments are preserved', async () => {
  const controller = new AbortController(); let active = 0, maximum = 0;
  const values = [10, 11, 12, 13, 14, 15, 16];
  const result = await runBatch(values, async (value, index, signal) => {
    assert.equal(signal, controller.signal); assert.equal(value, values[index]);
    maximum = Math.max(maximum, ++active); await tick(); active--; return index;
  }, { concurrency: 2, signal: controller.signal });
  assert.equal(maximum, 2); assert.equal(active, 0); assert.deepEqual(result, [0, 1, 2, 3, 4, 5, 6]);
});
test('first error stops scheduling and waits for active work before rejecting', async () => {
  const gate = deferred(), failure = new Error('original'); const started = []; let settled = false;
  const pending = runBatch([0, 1, 2, 3], async (_, index) => {
    started.push(index); if (index === 0) { await gate.promise; return 'ok'; } if (index === 1) throw failure; return 'must not run';
  }, { concurrency: 2 });
  pending.then(() => { settled = true; }, () => { settled = true; });
  await tick(); const beforeDrain = settled; gate.resolve();
  await assert.rejects(pending, error => error === failure);
  assert.equal(beforeDrain, false, 'batch rejected while a worker remained active');
  assert.deepEqual(started, [0, 1]);
});
test('abort stops scheduling and drains work that ignores signal', async () => {
  const controller = new AbortController(), gate = deferred(); const started = []; let settled = false;
  const pending = runBatch([0, 1, 2, 3], async (_, index) => { started.push(index); await gate.promise; return index; }, { concurrency: 2, signal: controller.signal });
  pending.then(() => { settled = true; }, () => { settled = true; });
  controller.abort(); await tick(); const beforeDrain = settled; gate.resolve();
  await assert.rejects(pending, error => error.name === 'AbortError');
  assert.equal(beforeDrain, false); assert.deepEqual(started, [0, 1]);
});
test('already aborted signal never starts work', async () => {
  const controller = new AbortController(); controller.abort(); let calls = 0;
  await assert.rejects(runBatch([1, 2], async () => { calls++; }, { signal: controller.signal }), error => error.name === 'AbortError');
  assert.equal(calls, 0);
});
test('synchronous work failure is preserved and drained', async () => {
  const error = new Error('sync failure');
  await assert.rejects(runBatch([1, 2], () => { throw error; }), actual => actual === error);
});
test('invalid concurrency fails instead of silently dropping work', async () => {
  for (const concurrency of [0, -1, 1.5, '2', NaN, Infinity]) {
    await assert.rejects(runBatch([1], async x => x, { concurrency }), TypeError);
  }
});
test('ordinary and empty inputs remain supported', async () => {
  assert.deepEqual(await runBatch([], async x => x), []);
  assert.deepEqual(await runBatch([2, 1], x => x * 2, { concurrency: 99 }), [4, 2]);
});
