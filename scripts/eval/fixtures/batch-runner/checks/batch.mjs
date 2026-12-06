import test from 'node:test';
import assert from 'node:assert/strict';
import { runBatch } from '../src/batch.mjs';
test('maps an ordinary batch', async () => assert.deepEqual(await runBatch([1, 2, 3], async n => n * 2), [2, 4, 6]));
test('empty input works', async () => assert.deepEqual(await runBatch([], async n => n), []));
