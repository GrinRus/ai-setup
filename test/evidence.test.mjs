import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fingerprintProject, runCheck, verifyEvidence } from '../src/evidence.mjs';
import { attachProject } from '../src/project.mjs';
import { listProjectTasks, saveProjectTask } from '../src/task-store.mjs';

const exec = promisify(execFile);
const backlog = (criterion = 'Returns the expected result.', progress = 'Implementation ready.') => `# Backlog\n\n## Сейчас\n\n### DEV-01 — Feature\n\nГотово, когда: ${criterion}\n\nПодход: small change.\n\nПрогресс:\n- ${progress}\n\n## Далее\n\n## Идеи\n\n## Готово\n`;

async function repository(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-setup-evidence-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await exec('git', ['init', '-q', root]);
  await writeFile(path.join(root, 'code.mjs'), 'export const value = 1;\n');
  await writeFile(path.join(root, 'BACKLOG.md'), backlog());
  return root;
}

const check = (root, code = 'process.exit(0)', options = {}) => runCheck({ root, taskId: 'DEV-01', command: process.execPath, args: ['-e', code], ...options });

test('fingerprint supports an unborn repository and includes untracked bytes', async t => {
  const root = await repository(t);
  const before = await fingerprintProject(root);
  assert.equal(before.head, null);
  assert.equal(before.files, 1);
  await writeFile(path.join(root, 'code.mjs'), 'export const value = 2;\n');
  assert.notEqual((await fingerprintProject(root)).digest, before.digest);
});

test('batched snapshots preserve the CLI digest for sorted files and streamed binary assets', async t => {
  const root = await repository(t);
  const hash = content => createHash('sha256').update(content).digest('hex');
  const files = new Map([['code.mjs', await readFile(path.join(root, 'code.mjs'))]]);
  for (let i = 0; i < 16; i++) files.set(`data-${i}.bin`, Buffer.alloc(i === 1 ? 2 ** 21 : 1024, i));
  await Promise.all([...files].map(([name, bytes]) => writeFile(path.join(root, name), bytes)));
  const legacy = [...files.keys()].sort().map(name => ({ path: name, kind: 'file', content: hash(files.get(name)), executable: 0 }));
  const before = await fingerprintProject(root);
  assert.equal(before.digest, hash(JSON.stringify(legacy)));
  files.get('data-1.bin').writeUInt8(99, 2 ** 21 - 1);
  await writeFile(path.join(root, 'data-1.bin'), files.get('data-1.bin'));
  assert.notEqual((await fingerprintProject(root)).digest, before.digest);
  await assert.rejects(fingerprintProject(root, { signal: AbortSignal.abort() }), /abort/iu);
});

test('working bytes, file execution mode and tracked deletion affect evidence', async t => {
  const root = await repository(t);
  await exec('git', ['-C', root, 'add', 'code.mjs']);
  const initial = await fingerprintProject(root);
  await chmod(path.join(root, 'code.mjs'), 0o755);
  assert.notEqual((await fingerprintProject(root)).digest, initial.digest);
  await chmod(path.join(root, 'code.mjs'), 0o644);
  assert.equal((await fingerprintProject(root)).digest, initial.digest);
  await rm(path.join(root, 'code.mjs'));
  assert.notEqual((await fingerprintProject(root)).digest, initial.digest);
});

test('changing which permissions allow execution invalidates the fingerprint', async t => {
  const root = await repository(t);
  await chmod(path.join(root, 'code.mjs'), 0o754);
  const before = await fingerprintProject(root);
  await chmod(path.join(root, 'code.mjs'), 0o645);
  assert.notEqual((await fingerprintProject(root)).digest, before.digest);
});

test('staging identical working bytes does not invalidate a runtime check', async t => {
  const root = await repository(t);
  const result = await check(root);
  await exec('git', ['-C', root, 'add', 'code.mjs']);
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
});

test('staging and committing a checked deletion preserve evidence for the same working state', async t => {
  const root = await repository(t);
  const commit = message => exec('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', message]);
  await exec('git', ['-C', root, 'add', 'code.mjs']);
  await commit('Initial fixture');
  const original = await check(root);
  await rm(path.join(root, 'code.mjs'));
  assert.equal((await verifyEvidence({ root, evidence: original, taskId: 'DEV-01' })).valid, false);
  const deleted = await check(root);
  await exec('git', ['-C', root, 'add', '-u']);
  assert.equal((await verifyEvidence({ root, evidence: deleted, taskId: 'DEV-01' })).valid, true);
  await commit('Delete fixture');
  assert.equal((await verifyEvidence({ root, evidence: deleted, taskId: 'DEV-01' })).valid, true);
});

test('passed evidence reloads from disk and becomes stale after an untracked file appears', async t => {
  const root = await repository(t);
  const result = await check(root);
  assert.equal(result.status, 'passed');
  assert.equal(result.runHealth, 'healthy');
  const saved = JSON.parse(await readFile(result.reportPath, 'utf8'));
  assert.equal((await verifyEvidence({ root, evidence: saved, taskId: 'DEV-01' })).valid, true);
  await writeFile(path.join(root, 'new.mjs'), 'export const added = true;\n');
  const verified = await verifyEvidence({ root, evidence: saved, taskId: 'DEV-01' });
  assert.equal(verified.valid, false);
  assert.match(verified.reason, /changed after/u);
});

test('progress may change after a check, but acceptance criteria may not', async t => {
  const root = await repository(t);
  const result = await check(root);
  await writeFile(path.join(root, 'BACKLOG.md'), backlog(undefined, 'Checks passed.'));
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
  await writeFile(path.join(root, 'BACKLOG.md'), backlog('Handles another edge case.', 'Checks passed.'));
  const verified = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
  assert.equal(verified.valid, false);
  assert.match(verified.reason, /contract changed/u);
});

test('a progress label inside a Markdown example cannot hide later acceptance criteria', async t => {
  const root = await repository(t);
  const body = criterion => backlog(criterion).replace('Готово, когда:', 'Example:\n\n```md\nПрогресс:\n```\n\nГотово, когда:');
  await writeFile(path.join(root, 'BACKLOG.md'), body('Original criterion.'));
  const result = await check(root);
  await writeFile(path.join(root, 'BACKLOG.md'), body('Changed criterion.'));
  const verified = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
  assert.equal(verified.valid, false);
  assert.match(verified.reason, /contract changed/u);
});

test('acceptance text following the progress list remains part of the task contract', async t => {
  for (const useCard of [false, true]) {
    const root = useCard ? await attachedRepository(t) : await repository(t);
    const file = path.join(root, useCard ? '.ai-setup/TASK.md' : 'BACKLOG.md');
    const content = (criterion, progress = 'Implementation ready.') => useCard
      ? `${taskCard(undefined, progress)}\nГотово, когда: ${criterion}\n`
      : backlog(undefined, progress).replace('\n## Далее', `\nГотово, когда: ${criterion}\n\n## Далее`);
    await writeFile(file, content('An additional acceptance criterion.'));
    const result = await check(root);
    await writeFile(file, content('An additional acceptance criterion.', 'Checks passed.'));
    assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
    await writeFile(file, content('A changed acceptance criterion.', 'Checks passed.'));
    const changed = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
    assert.equal(changed.valid, false);
    assert.match(changed.reason, /contract changed/u);
  }
});

test('narrative progress and fenced logs stay editable until an explicit contract boundary', async t => {
  for (const boundary of ['Result:', 'Acceptance criteria:', 'Approach:', '#### Acceptance']) {
    const root = await attachedRepository(t);
    const file = path.join(root, '.ai-setup/TASK.md');
    const content = (criterion, progress) => `${taskCard()}\n${progress}\n\n\`\`\`md\nAcceptance criteria: This is an example in the journal.\n\`\`\`\n\n\`\`\`inline progress log\`\`\`\n\n${boundary}\n${criterion}\n`;
    await writeFile(file, content('Original contract text.', 'First narrative update.'));
    const result = await check(root);
    await writeFile(file, content('Original contract text.', 'A later narrative update.'));
    assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true, boundary);
    await writeFile(file, content('Changed contract text.', 'A later narrative update.'));
    const changed = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
    assert.equal(changed.valid, false, boundary);
    assert.match(changed.reason, /contract changed/u);
  }
});

test('explicit project rules and binding stay checked when Git ignores them', async t => {
  const root = await attachedRepository(t);
  await writeFile(path.join(root, '.gitignore'), '.ai-setup/\nlocal-rules.md\n');
  await writeFile(path.join(root, 'local-rules.md'), 'Preserve the exported API.\n');
  const binding = { schemaVersion: 1, instructions: ['local-rules.md'], task: { kind: 'file', path: '.ai-setup/TASK.md' } };
  await writeFile(path.join(root, '.ai-setup/project.json'), JSON.stringify(binding));
  const original = await check(root);
  await writeFile(path.join(root, 'local-rules.md'), 'Change the exported API.\n');
  assert.equal((await verifyEvidence({ root, evidence: original, taskId: 'DEV-01' })).valid, false);
  const revised = await check(root);
  await writeFile(path.join(root, '.ai-setup/project.json'), JSON.stringify({ ...binding, instructions: [] }));
  assert.equal((await verifyEvidence({ root, evidence: revised, taskId: 'DEV-01' })).valid, false);
});

test('a command that changes code cannot produce passed evidence', async t => {
  const root = await repository(t);
  const result = await check(root, "require('node:fs').writeFileSync('code.mjs', 'changed');");
  assert.equal(result.exitCode, 0);
  assert.equal(result.runHealth, 'healthy');
  assert.equal(result.status, 'stale');
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, false);
});

test('failed checks, missing executables and timeouts have different runner health', async t => {
  const root = await repository(t);
  const failed = await check(root, 'process.exit(7)');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.runHealth, 'healthy');
  assert.equal(failed.exitCode, 7);
  const missing = await check(root, '', { command: 'ai-setup-missing-executable-c8486957', args: [] });
  assert.equal(missing.status, 'not_evaluated');
  assert.equal(missing.runHealth, 'spawn_error');
  const timedOut = await check(root, 'setInterval(() => {}, 1000)', { timeoutMs: 150 });
  assert.equal(timedOut.status, 'not_evaluated');
  assert.equal(timedOut.runHealth, 'timeout');
});

test('saved evidence does not contain raw outputs or secret-bearing arguments', async t => {
  const root = await repository(t);
  const marker = 'sensitive-check-output-9981';
  const result = await check(root, `process.stdout.write('${marker}'); process.stderr.write('private');`);
  assert.equal(result.diagnostics.stdout, marker);
  const persisted = await readFile(result.reportPath, 'utf8');
  assert.ok(!persisted.includes(marker));
  assert.ok(!persisted.includes('private'));
  assert.ok(!persisted.includes('stdout'));
  assert.deepEqual(JSON.parse(persisted).args, ['<redacted>', '<redacted>']);
});

test('checks cannot be attached to another active task or verify another task result', async t => {
  const root = await repository(t);
  await assert.rejects(check(root, '', { taskId: 'DEV-02' }), { code: 'TASK_MISMATCH' });
  const result = await check(root);
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-02' })).valid, false);
});

test('runtime evidence and ignored build outputs do not invalidate checks', async t => {
  const root = await repository(t);
  await writeFile(path.join(root, '.gitignore'), 'build/\n');
  const result = await check(root);
  await mkdir(path.join(root, 'build'));
  await writeFile(path.join(root, 'build', 'output'), 'generated');
  await writeFile(path.join(root, '.agent-flow', 'arbitrary.json'), '{}');
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
});

test('fingerprints reject symlinks outside the repository', async t => {
  const root = await repository(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'ai-setup-external-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'external.mjs'), 'outside');
  await symlink(path.join(outside, 'external.mjs'), path.join(root, 'linked.mjs'));
  await assert.rejects(fingerprintProject(root), { code: 'UNSAFE_PROJECT_PATH' });
});

test('an evidence-directory symlink cannot create directories outside the project', async t => {
  const root = await repository(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'ai-setup-output-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, path.join(root, '.agent-flow'));
  await assert.rejects(check(root), { code: 'UNSAFE_PROJECT_PATH' });
  await assert.rejects(access(path.join(outside, 'checks')), { code: 'ENOENT' });
});

test('runtime reports stay Git-excluded without changing existing ignore files', async t => {
  const root = await repository(t);
  const excludePath = path.join(root, '.git', 'info', 'exclude');
  const existing = '# Project-local rules\ncustom-private/\n!/.agent-flow/';
  await writeFile(excludePath, existing);
  await check(root);
  await check(root);
  await mkdir(path.join(root, '.ai-setup-local'));
  await writeFile(path.join(root, '.ai-setup-local', 'session.json'), '{}');
  const visible = (await exec('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'])).stdout;
  assert.ok(!visible.includes('.agent-flow/'));
  assert.ok(!visible.includes('.ai-setup-local/'));
  assert.ok(visible.includes('code.mjs'));
  const updated = await readFile(excludePath, 'utf8');
  assert.ok(updated.startsWith(`${existing}\n`));
  assert.equal(updated.match(/# ai-setup local runtime/gu).length, 1);
  await assert.rejects(access(path.join(root, '.gitignore')), { code: 'ENOENT' });
});

test('custom report directories are not added to local Git excludes', async t => {
  const root = await repository(t);
  const result = await check(root, 'process.exit(0)', { outputDir: 'custom-reports' });
  const visible = (await exec('git', ['-C', root, 'ls-files', '--others', '--exclude-standard', '-z'])).stdout;
  assert.ok(visible.includes(`custom-reports/${path.basename(result.reportPath)}`));
  assert.ok(!(await readFile(path.join(root, '.git', 'info', 'exclude'), 'utf8')).includes('custom-reports'));
});

test('a custom report directory never hides existing or newly added source inputs', async t => {
  const root = await repository(t);
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src', 'code.mjs'), 'original');
  const changed = await check(root, "require('node:fs').writeFileSync('src/code.mjs', 'changed')", { outputDir: 'src' });
  assert.equal(changed.status, 'stale');
  const passed = await check(root, 'process.exit(0)', { outputDir: 'src' });
  assert.equal((await verifyEvidence({ root, evidence: passed, taskId: 'DEV-01' })).valid, true);
  await writeFile(path.join(root, 'src', 'new.mjs'), 'new input');
  assert.equal((await verifyEvidence({ root, evidence: passed, taskId: 'DEV-01' })).valid, false);
  await assert.rejects(check(root, 'process.exit(0)', { outputDir: '.git/refs/heads' }), /Git metadata/u);
});

test('a reserved runtime-directory alias excludes only its own canonical report files', async t => {
  const root = await repository(t);
  await mkdir(path.join(root, 'reports'));
  await symlink('reports', path.join(root, '.agent-flow'));
  const result = await check(root, 'process.exit(0)');
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
});

test('external cancellation stops the detached check group even when its command ignores SIGTERM', { skip: process.platform === 'win32' }, async t => {
  const root = await repository(t);
  const signals = await mkdtemp(path.join(os.tmpdir(), 'ai-check-cancel-'));
  t.after(() => rm(signals, { recursive: true, force: true }));
  const started = path.join(signals, 'started');
  const survived = path.join(signals, 'survived');
  const resultPath = path.join(signals, 'result.json');
  const childCode = `const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(${JSON.stringify(started)}, 'ready'); setTimeout(() => fs.writeFileSync(${JSON.stringify(survived)}, 'still running'), 900);`;
  const script = `import { runCheck } from ${JSON.stringify(new URL('../src/evidence.mjs', import.meta.url).href)}; import { writeFile } from 'node:fs/promises'; const result = await runCheck({root:${JSON.stringify(root)},taskId:'DEV-01',command:process.execPath,args:['-e',${JSON.stringify(childCode)}],timeoutMs:5000}); await writeFile(${JSON.stringify(resultPath)}, JSON.stringify(result));`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore' });
  t.after(() => { try { parent.kill('SIGKILL'); } catch { /* Already exited. */ } });
  const exited = new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.once('exit', (code, signal) => resolve({ code, signal }));
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await access(started); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
  }
  await access(started);
  const stopStarted = Date.now();
  parent.kill('SIGTERM');
  const exit = await exited;
  assert.equal(exit.code, 0);
  assert.ok(Date.now() - stopStarted < 2000, 'teardown is bounded');
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  assert.equal(result.status, 'not_evaluated');
  assert.equal(result.runHealth, 'signal');
  await new Promise(resolve => setTimeout(resolve, 1000));
  await assert.rejects(access(survived), { code: 'ENOENT' });
});

test('an exited check cannot pass while its process group continues running', { skip: process.platform === 'win32' }, async t => {
  const root = await repository(t);
  const signals = await mkdtemp(path.join(os.tmpdir(), 'ai-check-descendant-'));
  t.after(() => rm(signals, { recursive: true, force: true }));
  const started = path.join(signals, 'started');
  const survived = path.join(signals, 'survived');
  const childCode = `const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(${JSON.stringify(started)}, String(process.pid)); setTimeout(() => fs.writeFileSync(${JSON.stringify(survived)}, 'still running'), 1000);`;
  t.after(async () => {
    try { process.kill(Number(await readFile(started, 'utf8')), 'SIGKILL'); } catch { /* Already exited. */ }
  });
  const parentCode = `const fs = require('node:fs'); const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], {stdio: 'ignore'}); child.unref(); const timer = setInterval(() => { if (fs.existsSync(${JSON.stringify(started)})) clearInterval(timer); }, 10);`;
  const result = await check(root, parentCode, { timeoutMs: 5000 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'not_evaluated');
  assert.equal(result.runHealth, 'lingering_processes');
  await new Promise(resolve => setTimeout(resolve, 1100));
  await assert.rejects(access(survived), { code: 'ENOENT' });
});

test('a symlink Git exclude file cannot redirect writes to another file', async t => {
  const root = await repository(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'ai-setup-exclude-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const external = path.join(outside, 'must-stay-unchanged');
  await writeFile(external, 'original');
  const exclude = path.join(root, '.git', 'info', 'exclude');
  await rm(exclude);
  await symlink(external, exclude);
  await assert.rejects(check(root), { code: 'UNSAFE_GIT_METADATA' });
  assert.equal(await readFile(external, 'utf8'), 'original');
  await assert.rejects(access(path.join(root, '.agent-flow')), { code: 'ENOENT' });
});

test('linked worktrees use the Git-selected common exclude file outside the worktree', async t => {
  const root = await repository(t);
  await exec('git', ['-C', root, 'add', 'code.mjs', 'BACKLOG.md']);
  await exec('git', ['-C', root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture']);
  const base = await mkdtemp(path.join(os.tmpdir(), 'ai-setup-worktree-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const worktree = path.join(base, 'linked');
  await exec('git', ['-C', root, 'worktree', 'add', '--detach', worktree, 'HEAD']);
  const result = await check(worktree);
  assert.equal(result.status, 'passed');
  assert.match(await readFile(path.join(root, '.git', 'info', 'exclude'), 'utf8'), /\/\.agent-flow\//u);
  const visible = (await exec('git', ['-C', worktree, 'ls-files', '--others', '--exclude-standard', '-z'])).stdout;
  assert.ok(!visible.includes('.agent-flow/'));
});

const taskCard = (criterion = 'Returns the expected result.', progress = 'Implementation ready.') =>
  `# DEV-01 — Feature\n\nГотово, когда: ${criterion}\n\nПодход согласован: small change.\n\nПрогресс:\n- ${progress}\n`;

async function attachedRepository(t) {
  const root = await repository(t);
  await writeFile(path.join(root, 'BACKLOG.md'), '# Our existing roadmap\n- Keep this format.\n');
  await mkdir(path.join(root, '.ai-setup'));
  await writeFile(path.join(root, '.ai-setup/TASK.md'), taskCard());
  await attachProject(root, { apply: true });
  return root;
}

test('attached task progress preserves evidence while its acceptance criteria invalidate it', async t => {
  const root = await attachedRepository(t);
  const result = await check(root);
  assert.equal(result.status, 'passed');
  assert.ok(result.before.excludedPaths.includes('.ai-setup/TASK.md'));
  assert.ok(!result.before.excludedPaths.includes('BACKLOG.md'));
  await writeFile(path.join(root, '.ai-setup/TASK.md'), taskCard(undefined, 'Checks passed.'));
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
  await writeFile(path.join(root, '.ai-setup/TASK.md'), taskCard('Handles another case.', 'Checks passed.'));
  const changed = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
  assert.equal(changed.valid, false);
  assert.match(changed.reason, /contract changed/u);
});

test('an unrelated root backlog remains a checked input when the active task lives elsewhere', async t => {
  const root = await attachedRepository(t);
  const result = await check(root);
  await writeFile(path.join(root, 'BACKLOG.md'), '# Updated project plan\n- Different requirements.\n');
  const verified = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
  assert.equal(verified.valid, false);
  assert.match(verified.reason, /inputs changed/u);
});

test('changing the selected task source invalidates evidence even when its task text is identical', async t => {
  const root = await attachedRepository(t);
  await writeFile(path.join(root, '.ai-setup/other-task.md'), taskCard());
  const result = await check(root);
  await writeFile(path.join(root, '.ai-setup/project.json'), JSON.stringify({
    schemaVersion: 1, instructions: [], task: { kind: 'file', path: '.ai-setup/other-task.md' },
  }));
  const verified = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
  assert.equal(verified.valid, false);
  assert.match(verified.reason, /contract changed/u);
});

test('configured task-file removal cannot turn a required contract into an optional legacy check', async t => {
  const root = await attachedRepository(t);
  const result = await check(root);
  await rm(path.join(root, '.ai-setup/TASK.md'));
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, false);
  await assert.rejects(check(root), { code: 'ENOENT' });
});

async function boardRepository(t) {
  const root = await repository(t);
  await rm(path.join(root, 'BACKLOG.md'));
  await attachProject(root, { apply: true });
  await saveProjectTask(root, {
    id: 'DEV-01', title: 'Feature', section: 'Сейчас',
    body: 'Готово, когда: Returns the expected result.\n\nПодход согласован: small change.\n\nПрогресс:\n- Implementation ready.',
  });
  return root;
}

test('board progress and registered sibling tasks preserve evidence while active criteria invalidate it', async t => {
  const root = await boardRepository(t);
  const result = await check(root);
  assert.equal(result.status, 'passed');
  assert.ok(result.before.excludedPaths.includes('backlog/README.md'));
  assert.ok(result.before.excludedPaths.includes('backlog/tasks/DEV-01.md'));
  const snapshot = await listProjectTasks(root);
  await saveProjectTask(root, {
    id: 'DEV-01', expectedRevision: snapshot.revision,
    body: 'Готово, когда: Returns the expected result.\n\nПодход согласован: small change.\n\nПрогресс:\n- Checks passed.',
  });
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
  await saveProjectTask(root, { id: 'DEV-02', title: 'Future idea', body: 'Details of a different task.' });
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
  await saveProjectTask(root, { id: 'DEV-02', body: 'Refined future idea.' });
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
  await saveProjectTask(root, {
    id: 'DEV-01',
    body: 'Готово, когда: Handles another edge case.\n\nПодход согласован: small change.\n\nПрогресс:\n- Checks passed.',
  });
  const invalid = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
  assert.equal(invalid.valid, false);
  assert.match(invalid.reason, /contract changed/u);
});

test('unregistered board files and actual code changes remain checked inputs', async t => {
  const root = await boardRepository(t);
  const result = await check(root);
  await writeFile(path.join(root, 'backlog/tasks/notes.mjs'), 'export const important = true;\n');
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, false);
  await rm(path.join(root, 'backlog/tasks/notes.mjs'));
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, true);
  await writeFile(path.join(root, 'code.mjs'), 'export const value = 2;\n');
  assert.equal((await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' })).valid, false);
});

test('changing the selected board card invalidates the previous task evidence', async t => {
  const root = await boardRepository(t);
  const result = await check(root);
  await saveProjectTask(root, { id: 'DEV-01', section: 'Готово' });
  await saveProjectTask(root, { id: 'DEV-02', title: 'Replacement', section: 'Сейчас', body: 'New work.' });
  const invalid = await verifyEvidence({ root, evidence: result, taskId: 'DEV-01' });
  assert.equal(invalid.valid, false);
  assert.match(invalid.reason, /TASK_MISMATCH/u);
});
