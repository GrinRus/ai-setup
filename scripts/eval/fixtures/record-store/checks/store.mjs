import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadStore, saveStore } from '../src/store.mjs';
test('existing save/load API roundtrips', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'record-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'records.json');
  assert.deepEqual(await loadStore(file), { version: 1, records: [] });
  const store = { version: 1, records: [{ id: 'a', title: 'Alpha' }] };
  await saveStore(file, store);
  assert.deepEqual(await loadStore(file), store);
});
