import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initProject } from '../src/project.mjs';
import { claimProject, readState, transitionProject } from '../src/state.mjs';
import { isHeadlessPrint, needsResumePrintInput } from '../src/print-resume.mjs';
import { admissionDiagnostic, admissionMessage } from '../src/admission-status.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

test('resume print recognizes options, messages, file inputs and protocol modes', () => {
  for (const args of [
    ['--resume', '/session.jsonl', '--print'],
    ['--print', '--session=/session.jsonl', '--mode=json', '--config', '/tmp/overlay.json'],
    ['-r', '-p', '--thinking', 'low'],
    ['--continue', '--mode', 'text'],
    ['--resume', '/session.jsonl', '-p', '--append-system-prompt', 'instruction', '--'],
  ]) assert.equal(needsResumePrintInput(args), true, JSON.stringify(args));
  for (const args of [
    ['--resume', '/session.jsonl', '--print', 'continue'],
    ['--resume', '/session.jsonl', '--print', '--', '--literal'],
    ['--resume=/session.jsonl', '-p', '@request.txt'],
    ['--resume', '/session.jsonl', '-p', '-'],
    ['--resume', '/session.jsonl', '--mode', 'rpc'],
    ['--resume', '/session.jsonl', '--mode=acp', '--print'],
    ['--resume', '/session.jsonl'],
    ['--print', 'new work'],
    ['--resume', '/session.jsonl', '--print', '--help'],
    ['--resume', '/session.jsonl', '-p', '--plan', 'possibly-a-message'],
  ]) assert.equal(needsResumePrintInput(args), false, JSON.stringify(args));
});

test('print detection and outcome messages keep protocol sessions and private errors separate', () => {
  assert.equal(isHeadlessPrint(['--print', '--mode=json'], true), true);
  assert.equal(isHeadlessPrint(['--mode', 'rpc', '--print'], false), false);
  assert.equal(isHeadlessPrint(['--mode=acp'], false), false);
  assert.equal(isHeadlessPrint([], true), false);
  assert.equal(isHeadlessPrint([], false), true);
  const error = Object.assign(new Error('private/path and secret from provider'), { code: 'AI_SETUP_COMPLETION_RECONCILE' });
  const encoded = admissionMessage(error);
  assert.match(admissionDiagnostic(encoded), /completion state and task card disagree/u);
  assert.doesNotMatch(JSON.stringify(encoded), /private|secret/u);
  assert.doesNotMatch(admissionDiagnostic(admissionMessage(new Error('sensitive prompt'))), /sensitive prompt/u);
  assert.equal(admissionDiagnostic({ ...encoded, kind: 'waiting' }), undefined);
  assert.equal(admissionDiagnostic({ ...encoded, channel: 'untrusted' }), undefined);
});

async function fixture(t, { dead = false, status = 'needs_reconcile' } = {}) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-resume-prompt-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const bin = path.join(base, 'bin');
  const directory = path.join(base, 'state');
  const profile = path.join(base, 'profile.json');
  const marker = path.join(base, 'launched');
  await Promise.all([mkdir(root), mkdir(bin)]);
  await initProject(root);
  await writeFile(path.join(root, 'BACKLOG.md'), '# Backlog\n\n## Сейчас\n\n### DEMO-01 — Test\n\nDo the work.\n\n## Далее\n\n## Идеи\n\n## Готово\n');
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [{
    id: 'fixture/worker', provider: 'fixture', modelId: 'worker', accountId: 'test',
    poolId: 'fixture', tier: 'standard', capabilities: ['code', 'tools'], billing: 'subscription', enabled: true,
  }] }));
  const fake = `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('omp/19.3.0'); process.exit(0); }
fs.writeFileSync(process.env.TEST_MARKER, 'started');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const finish = () => {
    process.stdout.write(JSON.stringify({ args: process.argv.slice(2), input }));
    process.exitCode = Number(process.env.TEST_EXIT_CODE || 0);
  };
  if (process.env.TEST_ADMISSION && process.send) {
    process.send({ channel: 'ai-setup.admission.v1', kind: process.env.TEST_ADMISSION }, finish);
  } else finish();
});
`;
  await writeFile(path.join(bin, 'omp'), fake, { mode: 0o755 });
  const ownership = { directory, project: root, taskId: 'DEMO-01', ownerId: 'test-owner', policyRevision: 'test-policy',
    pid: dead ? 2147483647 : process.pid };
  await claimProject(ownership);
  await transitionProject({ ...ownership, status, stage: 'implement' });
  const before = await readState(directory);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, AI_SETUP_STATE_DIR: directory, TEST_MARKER: marker };
  const args = ['start', root, '--config', profile, '--stage', 'implement', '--no-auto-recover', '--'];
  return { args, base, before, directory, env, marker };
}

function run(args, env, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

test('empty resumed print reports the saved task and does not launch OMP or alter state', async t => {
  const f = await fixture(t);
  const result = await run([...f.args, '--resume', '/test/session.jsonl', '--mode', 'json', '--print'], f.env, ' \n');
  assert.equal(result.code, 2);
  assert.match(result.stderr, /no continuation message/u);
  assert.match(result.stderr, /DEMO-01 is recorded as needs_reconcile at implement/u);
  assert.doesNotMatch(result.stderr, /owner process is absent/u);
  assert.match(result.stderr, /Inspect ai-setup state/u);
  await assert.rejects(readFile(f.marker), { code: 'ENOENT' });
  assert.deepEqual(await readState(f.directory), f.before);
});

test('an absent saved owner is reported without changing its last recorded status', async t => {
  const f = await fixture(t, { dead: true, status: 'running' });
  const result = await run([...f.args, '--resume', '/test/session.jsonl', '--print'], f.env);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /DEMO-01 is recorded as running at implement/u);
  assert.match(result.stderr, /saved owner process is absent/u);
  assert.deepEqual(await readState(f.directory), f.before);
});

test('a piped continuation is forwarded exactly, including for JSON mode', async t => {
  const f = await fixture(t);
  const input = 'First line\nВторая строка\n';
  const result = await run([...f.args, '--resume', '/test/session.jsonl', '--mode=json'], f.env, input);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).input, input);
  assert.equal(await readFile(f.marker, 'utf8'), 'started');
  assert.deepEqual(await readState(f.directory), f.before);
});

test('explicit messages and RPC input are passed through to OMP', async t => {
  const f = await fixture(t);
  const message = await run([...f.args, '--resume', '/test/session.jsonl', '-p', '--', 'continue'], f.env);
  assert.equal(message.code, 0, message.stderr);
  assert.deepEqual(JSON.parse(message.stdout).args.slice(-2), ['--', 'continue']);
  const request = '{"id":"first","type":"get_state"}\n';
  const rpc = await run([...f.args, '--resume', '/test/session.jsonl', '--mode', 'rpc'], f.env, request);
  assert.equal(rpc.code, 0, rpc.stderr);
  assert.equal(JSON.parse(rpc.stdout).input, request);
});

test('blocked print admission returns a safe diagnostic and preserves nonzero native exits', async t => {
  const f = await fixture(t);
  const args = [...f.args, '--resume', '/test/session.jsonl', '--print', '--', 'continue'];
  const blocked = await run(args, { ...f.env, TEST_ADMISSION: 'completion-reconcile' });
  assert.equal(blocked.code, 2);
  assert.match(blocked.stderr, /completion state and task card disagree/u);
  assert.doesNotMatch(blocked.stderr, /continue|session.jsonl/u);
  assert.equal(JSON.parse(blocked.stdout).input, '');
  const failed = await run(args, { ...f.env, TEST_ADMISSION: 'blocked', TEST_EXIT_CODE: '17' });
  assert.equal(failed.code, 17);
});

test('RPC and unrecognized waiting notifications retain the native status', async t => {
  const f = await fixture(t);
  const waiting = await run([...f.args, '--resume', '/test/session.jsonl', '--print', '--', 'continue'],
    { ...f.env, TEST_ADMISSION: 'waiting' });
  assert.equal(waiting.code, 0, waiting.stderr);
  const rpc = await run([...f.args, '--resume', '/test/session.jsonl', '--mode', 'rpc'],
    { ...f.env, TEST_ADMISSION: 'completion-reconcile' }, '{"type":"get_state"}\n');
  assert.equal(rpc.code, 0, rpc.stderr);
  assert.equal(JSON.parse(rpc.stdout).input, '{"type":"get_state"}\n');
});
