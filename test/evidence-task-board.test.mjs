import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { attachProject } from '../src/project.mjs';
import { saveProjectTask } from '../src/task-store.mjs';
import { runCheck, verifyEvidence } from '../src/evidence.mjs';

const exec = promisify(execFile);

async function project(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-setup-unregistered-card-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await exec('git', ['init', '-q', root]);
  await attachProject(root, { apply: true });
  await saveProjectTask(root, { id: 'TASK-001', title: 'Active feature', body: 'Готово, когда: checks pass.', section: 'Сейчас' });
  const idea = await saveProjectTask(root, { id: 'TASK-002', title: 'Future idea', body: 'Keep for later.', section: 'Идеи' });
  return { root, idea };
}

test('a card removed from the board becomes a checked project input again', async t => {
  const { root, idea } = await project(t);
  const checked = await runCheck({ root, taskId: 'TASK-001', command: process.execPath, args: ['-e', 'process.exit(0)'] });
  assert.equal(checked.status, 'passed');
  assert.equal((await verifyEvidence({ root, taskId: 'TASK-001', evidence: checked })).valid, true);
  const saved = JSON.parse(await readFile(checked.reportPath, 'utf8'));
  assert.equal((await verifyEvidence({ root, taskId: 'TASK-001', evidence: saved })).valid, true, 'Saved relative report paths remain supported');

  const index = path.join(root, 'backlog', 'README.md');
  await writeFile(index, (await readFile(index, 'utf8')).replace(/^- \[TASK-002[^\n]*\n/mu, ''));
  await writeFile(path.join(root, idea.path), '# Ordinary project file\n\nChanged after checking.\n');
  const stale = await verifyEvidence({ root, taskId: 'TASK-001', evidence: saved });
  assert.equal(stale.valid, false);
  assert.match(stale.reason, /Project inputs changed/u);
});

test('a planning card explicitly selected as instructions remains a checked input', async t => {
  const { root, idea } = await project(t);
  const descriptorPath = path.join(root, '.ai-setup', 'project.json');
  const descriptor = JSON.parse(await readFile(descriptorPath, 'utf8'));
  descriptor.instructions = [idea.path];
  await writeFile(descriptorPath, JSON.stringify(descriptor));
  const checked = await runCheck({ root, taskId: 'TASK-001', command: process.execPath, args: ['-e', 'process.exit(0)'] });
  assert.equal(checked.status, 'passed');
  assert.equal((await verifyEvidence({ root, taskId: 'TASK-001', evidence: checked })).valid, true);
  await saveProjectTask(root, { id: 'TASK-002', body: 'New project-wide rule: require an additional compatibility check.' });
  const stale = await verifyEvidence({ root, taskId: 'TASK-001', evidence: checked });
  assert.equal(stale.valid, false);
  assert.match(stale.reason, /Project inputs changed/u);
});
