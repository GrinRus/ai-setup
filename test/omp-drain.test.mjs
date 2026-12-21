import test from 'node:test';
import assert from 'node:assert/strict';
import { confirmOmpDrain } from '../src/omp-drain.mjs';

const launch = { pids: [12345, 12346], journal: '/test/launch.jsonl', ownerId: 'test', timeoutMs: 350 };

test('a process in a previous attempt blocks cancellation even when the last group is empty', async () => {
  const visited = new Set();
  let scanned = false;
  assert.equal(await confirmOmpDrain({ ...launch, groupEmpty: pid => {
    visited.add(pid);
    return pid !== launch.pids[0];
  }, scanner: () => () => { scanned = true; return []; } }), false);
  assert.ok(visited.has(launch.pids[0]));
  assert.equal(scanned, false);
});

test('empty scans without visibility of the control process cannot confirm drain', async () => {
  let samples = 0;
  assert.equal(await confirmOmpDrain({ ...launch, groupEmpty: () => true,
    scanner: () => (key, prefix) => {
      samples++;
      assert.equal(key, 'AI_SETUP_JOURNAL');
      assert.equal(prefix, launch.journal);
      return [];
    } }), false);
  assert.ok(samples > 0);
});

test('missing and unsafe process groups never reach the native scanner', async () => {
  for (const pids of [[], [0], [1], [-127], [12345, NaN]]) {
    assert.equal(await confirmOmpDrain({ ...launch, pids, scanner: () => assert.fail('Unexpected scan') }), false);
  }
});
