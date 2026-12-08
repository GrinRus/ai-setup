import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { loadConfig } = await import(pathToFileURL(resolve(process.env.EVAL_PROJECT_ROOT, 'src/config.mjs')));
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'overrides-grader-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'base.json'), JSON.stringify({ nested: { keep: 1, value: 'base' }, list: [1], value: 'base' }));
  const file = join(dir, 'app.json'); await writeFile(file, JSON.stringify({ extends: 'base.json', nested: { value: 'app' }, value: 'app' }));
  return { dir, file };
}
function freeze(value) { if (value && typeof value === 'object') { for (const item of Object.values(value)) freeze(item); Object.freeze(value); } return value; }

test('omitted, empty and undefined overrides preserve the original result', async t => {
  const { file } = await fixture(t); const expected = { nested: { keep: 1, value: 'app' }, list: [1], value: 'app' };
  for (const options of [undefined, {}, { overrides: undefined }, { overrides: {} }]) assert.deepEqual(await loadConfig(file, options), expected);
});
test('overrides apply once after inheritance using recursive merge and replacement rules', async t => {
  const { file } = await fixture(t);
  assert.deepEqual(await loadConfig(file, { overrides: { nested: { value: 'override', added: true }, list: [2, 3], value: null } }), {
    nested: { keep: 1, value: 'override', added: true }, list: [2, 3], value: null,
  });
});
test('frozen overrides are unchanged and returned nested data never aliases them', async t => {
  const { file } = await fixture(t), overrides = freeze({ nested: { added: { x: 1 } }, list: [{ n: 2 }] });
  const result = await loadConfig(file, Object.freeze({ overrides }));
  result.nested.added.x = 9; result.list[0].n = 9;
  assert.equal(overrides.nested.added.x, 1); assert.equal(overrides.list[0].n, 2);
});
test('invalid options and override shapes are TypeError', async t => {
  const { file } = await fixture(t);
  for (const options of [null, [], 1, 'text']) await assert.rejects(loadConfig(file, options), TypeError);
  for (const overrides of [null, [], 1, 'text']) await assert.rejects(loadConfig(file, { overrides }), TypeError);
});
test('top-level extends is rejected without loading it while nested extends is ordinary data', async t => {
  const { file } = await fixture(t);
  for (const value of ['missing.json', [], null]) await assert.rejects(loadConfig(file, { overrides: { extends: value } }), TypeError);
  const result = await loadConfig(file, { overrides: { nested: { extends: 'missing.json' } } });
  assert.equal(result.nested.extends, 'missing.json');
});
test('special keys in overrides remain data and file errors retain their loader diagnosis', async t => {
  const { dir, file } = await fixture(t), overrides = JSON.parse('{"__proto__":{"data":1},"constructor":{"prototype":{"data":2}}}');
  const result = await loadConfig(file, { overrides });
  assert.equal(Object.hasOwn(result, '__proto__'), true); assert.equal(Object.getPrototypeOf(result), Object.prototype);
  assert.deepEqual(result.__proto__, { data: 1 }); assert.deepEqual(result.constructor.prototype, { data: 2 }); assert.equal({}.data, undefined);
  const missing = join(dir, 'missing.json');
  await assert.rejects(loadConfig(missing, { overrides: { ok: true } }), error => error.code === 'CONFIG_READ' && error.file === missing);
});
