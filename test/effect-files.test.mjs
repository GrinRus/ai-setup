import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, open, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { effectIntent, effectPaths, fileStamp } from '../src/effect-files.mjs';

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'effect-files-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const write = path => ({ path, content: 'new contents\n' });
const replace = path => ({ path, old_string: 'old', new_string: 'new' });

const digest = text => 'sha256:' + createHash('sha256').update(text).digest('hex');
const change = body => ['*** Begin Patch', '[stock#BE01]', body, '*** End Patch', ''].join('\n');

test('multi-file projections bind each digest to its path independently of header order', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'stock'), '41\n');
  await writeFile(path.join(root, 'held'), '8\n');
  const stock = await fileStamp(root, 'stock'), held = await fileStamp(root, 'held');
  const input = change('PUT 1.=1:\n+48\n[held#CAFE]\nPUT 1.=1:\n+11');
  const projected = await effectIntent(root, 'edit', { input, paths: ['stock', 'held'] });
  assert.deepEqual(projected, {
    files: [['held', held], ['stock', stock]],
    expectedFiles: [['held', digest('11\n')], ['stock', digest('48\n')]],
  });
  const update = '*** Begin Patch\n*** Update File: stock\n@@\n-41\n+48\n*** Add File: receipt\n+ok\n*** End Patch\n';
  assert.deepEqual(await effectIntent(root, 'apply_patch', { input: update }), {
    files: [['receipt', 'missing'], ['stock', stock]],
    expectedFiles: [['receipt', digest('ok\n')], ['stock', digest('48\n')]],
  });
  for (const patch of [
    input.replace('+11', '+8'), input.replace('[held', '[stock'), input.replace('[held', '[STOCK'),
    input.replace('PUT 1.=1:\n+11', 'CUT 1.=1'), input.replace('PUT 1.=1:\n+11', 'MV pending'),
    input.replace('[held', '[missing'), input.replace('+11', '+11\nPUT >1:\n+x'),
  ]) {
    const intent = await effectIntent(root, 'edit', patch);
    assert.deepEqual(Object.keys(intent), ['files']);
  }
});

test('before dispatch the expected digest covers the entire file and preserves literal UTF-8 bytes', async t => {
  const root = await project(t);
  const original = 'stock\nold\nend\n';
  await writeFile(path.join(root, 'stock'), original);
  const before = await fileStamp(root, 'stock');
  const body = 'PUT 2.=2:\n+Остаток $&\n++7';
  for (const [input, result] of [
    [{ ...replace('stock'), new_string: 'Остаток $&' }, 'stock\nОстаток $&\nend\n'],
    [{ input: change(body), path: 'stock', paths: ['stock'] }, 'stock\nОстаток $&\n+7\nend\n'],
    [{ _input: change('PUT 1.=2:\n+new') }, 'new\nend\n'],
    [change('PUT >$:\n+last'), original + 'last\n'],
    [change('PUT <1:\n+first'), 'first\n' + original],
    [change('PUT >2:\n+'), 'stock\nold\n\nend\n'],
  ]) {
    assert.deepEqual(await effectIntent(root, 'edit', input), {
      files: [['stock', before]], expected: digest(result),
    });
  }
  assert.deepEqual(await effectIntent(root, 'write', write('missing')), {
    files: [['missing', 'missing']], expected: digest('new contents\n'),
  });
  assert.equal(await fileStamp(root, 'stock'), before);
});

test('ambiguous and unsupported edits keep their normal receipt path without guessing a digest', async t => {
  const root = await project(t);
  const file = path.join(root, 'stock');
  const text = 'old\nold\n';
  await writeFile(file, text);
  for (const input of [
    replace('stock'), { ...replace('stock'), old_string: '' }, { ...replace('stock'), old_string: 'unknown' },
    change('PUT 1.=1:\n+old'), change('PUT 4.=4:\n+new'), change('PUT 2.=1:\n+new'),
    change('PUT 1*:\n+block'), change('PUT 1.=1:\n+one\nPUT 2.=2:\n+two'),
    change('REM'), change('MV other'), change('CUT 1.=1'), change('PUT >3:\n+new'),
    change('PUT 1.=1:\n+new\n[other#BEEF]\nREM'),
  ]) {
    const intent = await effectIntent(root, 'edit', input);
    assert.ok(intent.files.length);
    assert.equal(intent.expected, undefined);
  }
  assert.equal((await effectIntent(root, 'write', { path: 'stock', content: text })).expected, undefined);
  for (const data of ['old\r\n', 'old\0', Buffer.from([255]), 'a'.repeat(1024 * 1024 + 1)]) {
    await writeFile(file, data);
    const intent = await effectIntent(root, 'edit', change('PUT 1.=1:\n+new'));
    assert.deepEqual(intent, { files: [['stock', await fileStamp(root, 'stock')]] });
  }
});

test('native write, replace and structured patch expose exactly their local targets', async t => {
  const root = await project(t);
  assert.deepEqual(effectPaths(root, 'write', write('[stock.json#Be01]')), ['stock.json']);
  assert.deepEqual(effectPaths(root, 'write', write('[stock.json]')), ['stock.json']);
  assert.deepEqual(effectPaths(root, 'write', write(path.join(root, 'nested', 'a.txt'))), ['nested/a.txt']);
  assert.deepEqual(effectPaths(root, 'edit', replace('./a.txt')), ['a.txt']);
  assert.deepEqual(effectPaths(root, 'edit', { path: 'z.txt', edits: [
    { op: 'update', rename: 'a.txt', diff: '@@\n-old\n+new\n' }, { op: 'delete' },
    { op: 'update', rename: 'a.txt' },
  ] }), ['a.txt', 'z.txt']);
});

test('multi-file OMP hashline and apply_patch collect moves and deduplicate paths', async t => {
  const root = await project(t);
  const hashline = '*** Begin Patch\n[b.json#B78D]\nPUT 2.=2:\n+new\nMV archive.json\n[a.json#2f10]\nCUT 1.=2\n*** End Patch\n';
  assert.deepEqual(effectPaths(root, 'edit', { input: hashline }), ['a.json', 'archive.json', 'b.json']);
  const patch = '*** Begin Patch\n*** Add File: a.txt\n+line\n*** Update File: b.txt\n*** Move to: c.txt\n@@ line\n-old\n+new\n*** Delete File: a.txt\n*** End Patch\n';
  const expected = ['a.txt', 'b.txt', 'c.txt'];
  assert.deepEqual(effectPaths(root, 'apply_patch', { input: patch }), expected);
  assert.deepEqual(effectPaths(root, 'edit', { input: patch }), expected);
  assert.deepEqual(effectPaths(root, 'apply_patch', patch), expected);
});

test('unsupported shapes, implicit path aliases and malformed patches fail closed', async t => {
  const root = await project(t);
  for (const name of ['', '../outside', 'nested/../outside', '/etc/passwd', '~/.local/x', '@file', 'file://local/x',
    'data.txt:raw', 'data\\name', ' leading', 'trailing ', 'a\nb', '[broken#tag]']) {
    assert.throws(() => effectPaths(root, 'write', write(name)), name);
  }
  for (const [tool, args] of [
    ['bash', { command: 'echo hello' }],
    ['write', { path: 'a', content: 'x', command: 'unknown' }],
    ['edit', { path: 'a', old_string: 'x', new_string: 'y', input: 'unknown' }],
    ['edit', replace('[a#1234]')],
    ['edit', { path: 'a', edits: [{ rename: '[destination#1234]' }] }],
    ['edit', { path: 'a', edits: [{ rename: '../outside' }] }],
    ['edit', { path: 'a', edits: [{ op: 'unknown' }] }],
    ['edit', { input: '*** Edit File: a\nunknown' }],
    ['edit', { input: '*** Begin Patch\n[a#1234]\nMV ../escape\n*** End Patch\n' }],
    ['edit', { input: '*** Begin Patch\n[a#1234]\n? unexpected\n*** End Patch\n' }],
    ['edit', { input: '*** Begin Patch\n*** Update File: a\n*** Mystery File: b\n*** End Patch\n' }],
    ['edit', { input: '*** Begin Patch\n[a#1234]\nPUT 1.=1:\n+x' }],
    ['apply_patch', { input: '*** Begin Patch\n[a#1234]\nPUT 1.=1:\n+x\n*** End Patch\n' }],
  ]) assert.throws(() => effectPaths(root, tool, args));
});

test('file stamp distinguishes missing, contents, same-content rewrites and replacement', async t => {
  const root = await project(t);
  assert.equal(await fileStamp(root, 'a/b.txt'), 'missing');
  await mkdir(path.join(root, 'a'));
  assert.equal(await fileStamp(root, 'a/b.txt'), 'missing');
  const target = path.join(root, 'a/b.txt');
  await writeFile(target, 'initial');
  const first = await fileStamp(root, 'a/b.txt');
  assert.match(first, new RegExp(`^file:.*:sha256:${createHash('sha256').update('initial').digest('hex')}$`, 'u'));
  assert.equal(await fileStamp(root, 'a/b.txt'), first);
  await writeFile(target, 'changed');
  const changed = await fileStamp(root, 'a/b.txt');
  assert.notEqual(changed, first);
  await writeFile(target, 'initial');
  const sameContent = await fileStamp(root, 'a/b.txt');
  assert.notEqual(sameContent, first);
  await writeFile(path.join(root, 'new.txt'), 'initial');
  await rename(path.join(root, 'new.txt'), target);
  assert.notEqual(await fileStamp(root, 'a/b.txt'), sameContent);
  await rm(target);
  assert.equal(await fileStamp(root, 'a/b.txt'), 'missing');
});

test('a concurrent write during hashing cannot publish a file stamp', async t => {
  const root = await project(t);
  const target = path.join(root, 'changing.txt');
  await writeFile(target, 'initial');
  const handle = await open(target, 'r');
  const prototype = Object.getPrototypeOf(handle);
  const originalRead = prototype.read;
  let modified = false;
  const read = t.mock.method(prototype, 'read', async function (...args) {
    const result = await originalRead.apply(this, args);
    if (!modified) {
      modified = true;
      await writeFile(target, 'changed');
    }
    return result;
  });
  try {
    await assert.rejects(fileStamp(root, 'changing.txt'), /changed|grew/u);
    assert.equal(modified, true);
  } finally {
    read.mock.restore();
    await handle.close();
  }
});

test('file stamp refuses symlinks, hardlinks, directories, invalid relative paths and link roots', async t => {
  const root = await project(t);
  const other = await project(t);
  await writeFile(path.join(other, 'secret'), 'outside');
  await writeFile(path.join(root, 'inside'), 'inside');
  await symlink(path.join(other, 'secret'), path.join(root, 'target-link'));
  await symlink(other, path.join(root, 'directory-link'));
  await symlink(path.join(root, 'missing'), path.join(root, 'dangling'));
  await link(path.join(root, 'inside'), path.join(root, 'hardlink'));
  await mkdir(path.join(root, 'directory'));
  for (const name of ['target-link', 'directory-link/secret', 'dangling', 'inside', 'hardlink', 'directory',
    '../secret', 'directory/../inside', '/etc/passwd', 'directory//other']) {
    await assert.rejects(fileStamp(root, name), undefined, name);
  }
  const rootLink = path.join(other, 'root-link');
  await symlink(root, rootLink);
  await assert.rejects(fileStamp(rootLink, 'inside'));
});

test('native OMP can decorate a hashline edit with matching path metadata only', async t => {
  const root = await project(t);
  const input = '*** Begin Patch\n[inventory.json#7E02]\nPUT 4.=4:\n+    "birch": 48,\n*** End Patch\n';
  const event = { input, path: 'inventory.json', paths: ['inventory.json'] };
  assert.deepEqual(effectPaths(root, 'edit', event), ['inventory.json']);
  for (const extra of [{ path: 'other' }, { paths: ['other'] }, { paths: [] }, { _input: input }]) {
    assert.throws(() => effectPaths(root, 'edit', { ...event, ...extra }));
  }
  const multiple = input.replace('*** End Patch', '[stock.json#ABCD]\nMV next.json\n*** End Patch');
  assert.deepEqual(effectPaths(root, 'edit', { input: multiple, paths: ['inventory.json', 'stock.json'] }),
    ['inventory.json', 'next.json', 'stock.json']);
});

test('hashline header padding names the same target and expected bytes as the native edit parser', async t => {
  const root = await project(t);
  const before = 'inventory\nold\nend\n';
  await writeFile(path.join(root, 'inventory.json'), before);
  // An actual file with a leading space must not be mistaken for the
  // hashline target when both names exist.
  await writeFile(path.join(root, ' inventory.json'), 'different\n');
  const stamp = await fileStamp(root, 'inventory.json');
  for (const header of ['[inventory.json#7E02]', '[ inventory.json#7E02]',
    '[inventory.json #7E02]', '[  inventory.json  #7E02]', '[\tinventory.json\t#7e02]']) {
    const input = `*** Begin Patch\n${header}\nPUT 2.=2:\n+new\n*** End Patch\n`;
    const args = { input, path: 'inventory.json', paths: ['inventory.json'] };
    assert.deepEqual(effectPaths(root, 'edit', args), ['inventory.json'], header);
    assert.deepEqual(await effectIntent(root, 'edit', args), {
      files: [['inventory.json', stamp]], expected: digest('inventory\nnew\nend\n'),
    }, header);
    assert.throws(() => effectPaths(root, 'edit', { ...args, paths: [' inventory.json'] }), header);
  }
});

test('hashline header padding remains bound to each distinct file in a multi-file edit', async t => {
  const root = await project(t);
  await writeFile(path.join(root, 'stock'), '41\n');
  await writeFile(path.join(root, 'held'), '8\n');
  const stock = await fileStamp(root, 'stock'), held = await fileStamp(root, 'held');
  const input = '*** Begin Patch\n[ stock #BE01]\nPUT 1.=1:\n+48\n[\theld#CAFE]\nPUT 1.=1:\n+11\n*** End Patch\n';
  assert.deepEqual(await effectIntent(root, 'edit', { input, paths: ['stock', 'held'] }), {
    files: [['held', held], ['stock', stock]],
    expectedFiles: [['held', digest('11\n')], ['stock', digest('48\n')]],
  });
  assert.throws(() => effectPaths(root, 'edit', { input, paths: ['held', 'stock'] }));
  const duplicate = input.replace('[\theld#CAFE]', '[ stock#CAFE]');
  assert.deepEqual(Object.keys(await effectIntent(root, 'edit', duplicate)), ['files']);
});

test('padding is not guessed for other edit formats or ambiguous hashline delimiters', async t => {
  const root = await project(t);
  for (const header of [
    '[ inventory.json#7E02 ]', ' [inventory.json#7E02]', '[\u00a0inventory.json#7E02]',
    '[inventory.json\u00a0#7E02]', '[ #7E02]', '[inventory.json]',
  ]) {
    const input = `*** Begin Patch\n${header}\nPUT 2.=2:\n+new\n*** End Patch\n`;
    assert.throws(() => effectPaths(root, 'edit', { input }), header);
  }
  // The actual apply_patch writer preserves this leading space even though
  // native inspection can report the trimmed name.
  const apply = '*** Begin Patch\n*** Update File:  inventory.json\n@@\n-old\n+new\n*** End Patch\n';
  for (const tool of ['edit', 'apply_patch']) assert.throws(() => effectPaths(root, tool, { input: apply }));
  const move = '*** Begin Patch\n[inventory.json#7E02]\nMV  destination.json\n*** End Patch\n';
  assert.throws(() => effectPaths(root, 'edit', { input: move }));
});
