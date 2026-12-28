import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { collectBuildFiles, inspectBuild } from '../src/build-info.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ai-setup-build-')));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const source = join(dir, 'source'), installed = join(dir, 'installed');
  await mkdir(join(source, 'src'), { recursive: true });
  await mkdir(join(source, 'docs'));
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.5.0',
    files: ['src/', 'docs/configuration.md'] }) + '\n');
  await writeFile(join(source, 'README.md'), 'Guide\n');
  await writeFile(join(source, 'src', 'entry.mjs'), 'export const value = 1;\n');
  await writeFile(join(source, 'docs', 'configuration.md'), 'Configuration\n');
  await cp(source, installed, { recursive: true });
  return { dir, source, installed };
}

test('build identity covers package files and ignores checkout path, metadata and maintainer material', async t => {
  const { source, installed } = await fixture(t);
  assert.deepEqual(await collectBuildFiles(source), ['README.md', 'docs/configuration.md', 'package.json', 'src/entry.mjs']);
  const initial = await inspectBuild(source);
  assert.deepEqual(initial, await inspectBuild(installed));
  assert.equal(initial.name, 'fixture');
  assert.equal(initial.version, '0.5.0');
  assert.equal(initial.build.algorithm, 'sha256');
  assert.match(initial.build.digest, /^[0-9a-f]{64}$/u);
  await mkdir(join(source, '.git'));
  await writeFile(join(source, '.git', 'HEAD'), 'not part of the package\n');
  await writeFile(join(source, 'secret-local.txt'), 'not part of the package\n');
  await utimes(join(source, 'src', 'entry.mjs'), new Date(0), new Date(0));
  assert.deepEqual(await inspectBuild(source), initial);
});

test('different files, file names and bytes always change the build without changing the version', async t => {
  const { source, installed } = await fixture(t);
  const initial = await inspectBuild(source);
  await writeFile(join(installed, 'src', 'entry.mjs'), 'export const value = 2;\n');
  const changed = await inspectBuild(installed);
  assert.equal(changed.version, initial.version);
  assert.notEqual(changed.build.digest, initial.build.digest);
  await writeFile(join(installed, 'src', 'entry.mjs'), await readFile(join(source, 'src', 'entry.mjs')));
  assert.deepEqual(await inspectBuild(installed), initial);
  await writeFile(join(installed, 'src', 'new.mjs'), 'new\n');
  const added = await inspectBuild(installed);
  assert.notEqual(added.build.digest, initial.build.digest);
  await writeFile(join(installed, 'src', 'renamed.mjs'), 'new\n');
  await rm(join(installed, 'src', 'new.mjs'));
  assert.notEqual((await inspectBuild(installed)).build.digest, added.build.digest);
});

test('a symlink in the package payload cannot produce a misleading content identity', { skip: process.platform === 'win32' }, async t => {
  const { source } = await fixture(t);
  await symlink('entry.mjs', join(source, 'src', 'alias.mjs'));
  await assert.rejects(inspectBuild(source), /symbolic link/);
});

test('unsupported package declarations are refused instead of producing an incomplete identity', async t => {
  const { source } = await fixture(t);
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.5.0', files: ['src/*.mjs'] }));
  await assert.rejects(inspectBuild(source), /Unsupported package file declaration/);
  await writeFile(join(source, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.5.0', files: ['../outside'] }));
  await assert.rejects(inspectBuild(source), /Unsupported package file declaration/);
});

test('version exposes the build separately and preserves the existing plain format', async () => {
  const normal = (await exec(process.execPath, [cli, '--version'])).stdout.trim();
  const json = JSON.parse((await exec(process.execPath, [cli, '--version', '--json'])).stdout);
  const named = JSON.parse((await exec(process.execPath, [cli, 'version', '--json'])).stdout);
  assert.equal(normal, `ai-setup/${json.version}`);
  assert.equal(json.name, 'ai-setup');
  assert.deepEqual(json, named);
  assert.deepEqual(json, await inspectBuild());
});
