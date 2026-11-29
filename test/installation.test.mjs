import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveProfilePath, setupProfile } from '../src/installation.mjs';

test('default profile uses an absolute XDG directory and never treats relative XDG as a project path', () => {
  const home = path.resolve('/virtual', 'user');
  assert.equal(resolveProfilePath(undefined, { env: {}, home }), path.join(home, '.config', 'ai-setup', 'profile.json'));
  assert.equal(resolveProfilePath(undefined, { env: { XDG_CONFIG_HOME: 'relative' }, home }), path.join(home, '.config', 'ai-setup', 'profile.json'));
  assert.equal(resolveProfilePath(undefined, { env: { XDG_CONFIG_HOME: '/custom' }, home }), '/custom/ai-setup/profile.json');
});

test('concurrent machine setup creates one private profile and never replaces existing invalid content', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-setup-install-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = path.join(root, 'config', 'profile.json');
  const results = await Promise.all([setupProfile(target), setupProfile(target), setupProfile(target)]);
  assert.equal(results.filter(result => result.action === 'created').length, 1);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')).models, []);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  await writeFile(target, '{incomplete personal edits');
  assert.equal((await setupProfile(target)).action, 'preserved');
  assert.equal(await readFile(target, 'utf8'), '{incomplete personal edits');
  const directory = path.join(root, 'directory');
  await mkdir(directory);
  assert.equal((await setupProfile(directory)).action, 'preserved');
});
