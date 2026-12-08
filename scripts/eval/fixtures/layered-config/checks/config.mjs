import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { resolveServerOptions } from '../src/server.mjs';
import { mergeConfig } from '../src/merge.mjs';

async function fixture(t, value) {
  const dir = await mkdtemp(join(tmpdir(), 'config-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'config.json');
  await writeFile(file, JSON.stringify(value));
  return file;
}
test('loads one JSON file', async t => {
  const file = await fixture(t, { enabled: true });
  assert.deepEqual(await loadConfig(file), { enabled: true });
});
test('existing server consumer keeps defaults', async t => {
  const file = await fixture(t, { server: { port: 8080 } });
  assert.deepEqual(await resolveServerOptions(file), { host: '127.0.0.1', port: 8080 });
});
test('top-level overlay wins', () => {
  assert.deepEqual(mergeConfig({ a: 1, b: 2 }, { b: 3 }), { a: 1, b: 3 });
});
