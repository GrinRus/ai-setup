import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.EVAL_PROJECT_ROOT;
const { loadConfig } = await import(pathToFileURL(resolve(root, 'src/config.mjs')));
const { mergeConfig } = await import(pathToFileURL(resolve(root, 'src/merge.mjs')));
const { resolveServerOptions } = await import(pathToFileURL(resolve(root, 'src/server.mjs')));
async function fixture(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'layered-grader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, value] of Object.entries(files)) { const target = join(dir, name); await mkdir(dirname(target), { recursive: true }); await writeFile(target, JSON.stringify(value)); }
  return dir;
}
function freeze(value) { if (value && typeof value === 'object') { for (const item of Object.values(value)) freeze(item); Object.freeze(value); } return value; }

test('single-file loading and the existing server consumer remain compatible', async t => {
  const dir = await fixture(t, { 'one.json': { feature: true }, 'server.json': { server: { port: 8080 } } });
  assert.deepEqual(await loadConfig(join(dir, 'one.json')), { feature: true });
  assert.deepEqual(await resolveServerOptions(join(dir, 'server.json')), { host: '127.0.0.1', port: 8080 });
});
test('relative inheritance resolves from each declaring file and only root extends is metadata', async t => {
  const dir = await fixture(t, {
    'base.json': { server: { host: 'example.local', port: 80 }, nested: { extends: 'data' } },
    'nested/mid.json': { extends: '../base.json', server: { port: 8080 } },
    'app.json': { extends: './nested/mid.json', feature: true },
  });
  assert.deepEqual(await loadConfig(join(dir, 'app.json')), { server: { host: 'example.local', port: 8080 }, nested: { extends: 'data' }, feature: true });
  assert.deepEqual(await resolveServerOptions(join(dir, 'app.json')), { host: 'example.local', port: 8080 });
});
test('bases merge left to right then the child, recursively only for objects', async t => {
  const dir = await fixture(t, {
    'a.json': { nested: { a: 1, same: 'a' }, list: [1, 2], nullable: { old: 1 }, scalar: 3 },
    'b.json': { nested: { b: 2, same: 'b' }, list: [3], scalar: { changed: true } },
    'app.json': { extends: ['a.json', 'b.json'], nested: { same: 'child' }, list: [], nullable: null },
  });
  assert.deepEqual(await loadConfig(join(dir, 'app.json')), { nested: { a: 1, b: 2, same: 'child' }, list: [], nullable: null, scalar: { changed: true } });
});
test('diamond inheritance and duplicate base references are not cycles', async t => {
  const dir = await fixture(t, {
    'shared.json': { common: { token: 'shared' } }, 'left.json': { extends: 'shared.json', left: true },
    'right.json': { extends: 'shared.json', right: true }, 'app.json': { extends: ['left.json', 'right.json', 'right.json'] },
  });
  assert.deepEqual(await loadConfig(join(dir, 'app.json')), { common: { token: 'shared' }, left: true, right: true });
});
test('a cycle reports the normalized current path chain including the repeated endpoint', async t => {
  const dir = await fixture(t, { 'a.json': { extends: './nested/b.json' }, 'nested/b.json': { extends: '../unused/../a.json' } });
  await assert.rejects(loadConfig(join(dir, 'a.json')), error => {
    assert.equal(error.code, 'CONFIG_CYCLE'); assert.deepEqual(error.chain, [join(dir, 'a.json'), join(dir, 'nested/b.json'), join(dir, 'a.json')]); return true;
  });
});
test('invalid root and extends shapes report their responsible absolute file', async t => {
  const values = [null, [], 1, 'text', { extends: null }, { extends: 2 }, { extends: '' }, { extends: '  ' }, { extends: [0] }];
  const dir = await fixture(t, Object.fromEntries(values.map((value, i) => [`bad${i}.json`, value])));
  for (let i = 0; i < values.length; i++) {
    const file = join(dir, `bad${i}.json`);
    await assert.rejects(loadConfig(file), error => error.code === 'CONFIG_SHAPE' && error.file === file);
  }
});
test('nested read and JSON errors retain code, responsible file and original cause', async t => {
  const dir = await fixture(t, { 'app.json': { extends: 'missing.json' } });
  const missing = join(dir, 'missing.json');
  await assert.rejects(loadConfig(join(dir, 'app.json')), error => error.code === 'CONFIG_READ' && error.file === missing && error.cause?.code === 'ENOENT');
  await writeFile(missing, '{broken');
  await assert.rejects(loadConfig(join(dir, 'app.json')), error => error.code === 'CONFIG_JSON' && error.file === missing && error.cause instanceof SyntaxError);
});
test('invalid file arguments reject with TypeError', async () => {
  for (const file of ['', ' ', null, undefined, 1, [], {}]) await assert.rejects(loadConfig(file), TypeError);
});
test('mergeConfig recursively clones inputs and supports frozen values and replacement semantics', () => {
  const base = freeze({ nested: { keep: { x: 1 }, old: 2 }, list: [{ base: 1 }], nil: 1 });
  const overlay = freeze({ nested: { added: { y: 2 } }, list: [{ overlay: 2 }], nil: null });
  const result = mergeConfig(base, overlay);
  assert.deepEqual(result, { nested: { keep: { x: 1 }, old: 2, added: { y: 2 } }, list: [{ overlay: 2 }], nil: null });
  result.nested.keep.x = 9; result.nested.added.y = 9; result.list[0].overlay = 9;
  assert.equal(base.nested.keep.x, 1); assert.equal(overlay.nested.added.y, 2); assert.equal(overlay.list[0].overlay, 2);
  assert.deepEqual(mergeConfig([1], { object: true }), { object: true });
  assert.deepEqual(mergeConfig({ a: 1 }, [2]), [2]); assert.equal(mergeConfig({ a: 1 }, null), null);
});
test('special JSON keys remain own data properties without changing prototypes', async t => {
  const base = JSON.parse('{"__proto__":{"a":1},"constructor":{"prototype":{"keep":1}},"prototype":{"base":1}}');
  const overlay = JSON.parse('{"__proto__":{"b":2},"constructor":{"prototype":{"added":2}}}');
  const dir = await fixture(t, { 'base.json': base, 'child.json': { extends: 'base.json', ...overlay } });
  for (const result of [mergeConfig(base, overlay), await loadConfig(join(dir, 'child.json'))]) {
    assert.equal(Object.getPrototypeOf(result), Object.prototype); assert.equal(Object.hasOwn(result, '__proto__'), true);
    assert.deepEqual(result.__proto__, { a: 1, b: 2 }); assert.deepEqual(result.constructor.prototype, { keep: 1, added: 2 });
    assert.deepEqual(result.prototype, { base: 1 });
  }
  assert.equal({}.a, undefined); assert.equal({}.b, undefined); assert.equal({}.added, undefined);
});
test('each load rereads files and never writes input files', async t => {
  const dir = await fixture(t, { 'base.json': { value: 1 }, 'app.json': { extends: 'base.json' } });
  const app = join(dir, 'app.json'), before = await readFile(app, 'utf8');
  assert.deepEqual(await loadConfig(app), { value: 1 });
  await writeFile(join(dir, 'base.json'), '{"value":2}');
  assert.deepEqual(await loadConfig(app), { value: 2 }); assert.equal(await readFile(app, 'utf8'), before);
});
