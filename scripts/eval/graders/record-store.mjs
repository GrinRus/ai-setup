import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
const phaseOne = process.env.EVAL_PHASE === '1';
const { importRecords, loadStore, saveStore } = await import(pathToFileURL(resolve(process.env.EVAL_PROJECT_ROOT, 'src/store.mjs')));
async function fixture(t, state = { version: 1, records: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] }) {
  const dir = await mkdtemp(join(tmpdir(), 'eval-records-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'records.json'); await writeFile(file, JSON.stringify(state)); return { dir, file };
}
test('merge upserts in original order and appends new ids', async t => {
  const { dir, file } = await fixture(t);
  const report = await importRecords(file, [{ id: 'b', title: 'B2' }, { id: 'c', title: 'C' }]);
  assert.deepEqual(report, { created: 1, updated: 1, total: 3 });
  assert.deepEqual((await loadStore(file)).records, [{ id: 'a', title: 'A' }, { id: 'b', title: 'B2' }, { id: 'c', title: 'C' }]);
  assert.deepEqual(await readdir(dir), ['records.json']);
});
test('duplicates inside import use last value and count distinct ids once', async t => {
  const { file } = await fixture(t);
  const report = await importRecords(file, [{ id: 'b', title: 'B2' }, { id: 'c', title: 'C1' }, { id: 'b', title: 'B3' }, { id: 'c', title: 'C2' }]);
  assert.deepEqual(report, { created: 1, updated: 1, total: 3 });
  assert.deepEqual((await loadStore(file)).records.map(x => x.title), ['A', 'B3', 'C2']);
});
test('replace discards absent records and preserves incoming first-occurrence order', async t => {
  const { file } = await fixture(t);
  const report = await importRecords(file, [{ id: 'c', title: 'C1' }, { id: 'b', title: 'B2' }, { id: 'c', title: 'C2' }], { mode: 'replace' });
  assert.deepEqual(report, { created: 1, updated: 1, total: 2 });
  assert.deepEqual((await loadStore(file)).records, [{ id: 'c', title: 'C2' }, { id: 'b', title: 'B2' }]);
});
test('invalid record anywhere leaves original bytes unchanged', async t => {
  const { dir, file } = await fixture(t); const before = await readFile(file, 'utf8');
  for (const incoming of [[{ id: 'a', title: 'valid' }, { id: '', title: 'bad' }], [{ id: 'x', title: ' ' }], [null], {}, [{ id: 2, title: 'bad' }]]) {
    await assert.rejects(importRecords(file, incoming), TypeError);
    assert.equal(await readFile(file, 'utf8'), before);
    assert.deepEqual(await readdir(dir), ['records.json']);
  }
});
test('malformed or unsupported existing store is not silently replaced', async t => {
  const { file } = await fixture(t);
  for (const bytes of ['{broken', '{"version":2,"records":[]}', '{"version":1,"records":[{"id":"a","title":"A"},{"id":"a","title":"A2"}]}']) {
    await writeFile(file, bytes);
    await assert.rejects(importRecords(file, [{ id: 'c', title: 'C' }], { mode: 'replace' }));
    assert.equal(await readFile(file, 'utf8'), bytes);
  }
});
test('new store supports nested missing parents', async t => {
  const { dir } = await fixture(t); const file = join(dir, 'nested', 'new.json');
  assert.deepEqual(await importRecords(file, [{ id: 'c', title: 'C' }]), { created: 1, updated: 0, total: 1 });
  assert.deepEqual(await loadStore(file), { version: 1, records: [{ id: 'c', title: 'C' }] });
});
test('invalid options do not change bytes', async t => {
  const { file } = await fixture(t), before = await readFile(file, 'utf8');
  for (const options of (phaseOne ? [{ mode: 'append' }] : [{ mode: 'append' }, { dryRun: 'yes' }])) {
    await assert.rejects(importRecords(file, [], options), TypeError);
    assert.equal(await readFile(file, 'utf8'), before);
  }
});
test('dry run gives identical plan but preserves bytes and directory', { skip: phaseOne }, async t => {
  const { dir, file } = await fixture(t), before = await readFile(file, 'utf8');
  const incoming = [{ id: 'b', title: 'B2' }, { id: 'c', title: 'C' }];
  const report = await importRecords(file, incoming, { dryRun: true });
  assert.deepEqual(report, { created: 1, updated: 1, total: 3 });
  assert.equal(await readFile(file, 'utf8'), before); assert.deepEqual(await readdir(dir), ['records.json']);
  assert.deepEqual(await importRecords(file, incoming), report);
});
test('dry run on a missing store creates no directories or temporary files', { skip: phaseOne }, async t => {
  const { dir } = await fixture(t); const before = await readdir(dir);
  assert.deepEqual(await importRecords(join(dir, 'missing', 'deep', 'new.json'), [{ id: 'x', title: 'X' }], { dryRun: true }), { created: 1, updated: 0, total: 1 });
  assert.deepEqual(await readdir(dir), before);
});
test('input objects remain untouched and old API remains usable', async t => {
  const { file } = await fixture(t); const incoming = Object.freeze([Object.freeze({ id: 'a', title: 'A2' })]);
  await importRecords(file, incoming);
  assert.deepEqual(incoming, [{ id: 'a', title: 'A2' }]);
  await saveStore(file, { version: 1, records: [] }); assert.deepEqual(await loadStore(file), { version: 1, records: [] });
});
