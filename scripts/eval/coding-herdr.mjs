// Maintainer-only comparison. Run from this repository with a private root
// outside the project. Each explicit next reserves one immutable position.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, cpSync, existsSync, mkdirSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observe, usage } from './paired-herdr.mjs';
import { checked, cleanEnv } from './paired-turns.mjs';
import { digest, fingerprint, here, readJSON } from './paired-plan.mjs';
import { budget, codingSuite, files, fixture, grader, overlay, profileFor, prompt } from './coding-plan.mjs';
import { inspectLocalHypothesis } from './routing-feedback.mjs';
import { validateConfig } from '../../src/config.mjs';

const script = fileURLToPath(import.meta.url), repo = resolve(here, '../..');
const file = (dir, name) => join(dir, name + '.json');
const save = (path, data) => writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
const call = (command, ...args) => checked(repo, cleanEnv(), command, args);
const seconds = budget.maxDurationMsPerAttempt / 1000;
const tests = ['routing-strategy', 'strategy-evidence', 'usage', 'dispatch', 'omp-adapter', 'operation-journal',
  'worker-recovery', 'routing-feedback', 'coding-fixtures', 'coding-history', 'coding-new-fixtures', 'worker-tools', 'engineering-progress'].map(f => 'test/' + f + '.test.mjs');

function localChecks(hypotheses) {
  const output = checked(repo, cleanEnv(), process.execPath, ['--test', '--test-reporter=tap', ...tests], 180000);
  const passed = Number(output.match(/^# pass (\d+)$/m)?.[1]);
  assert.ok(passed >= tests.length && /^# skipped 0$/m.test(output) && /^# fail 0$/m.test(output));
  const controls = { capability: true, quota: true, staleEvidence: true, independentReview: true, duplicateEffect: true, cancellation: true };
  const eligible = hypotheses.map(hypothesis => inspectLocalHypothesis({ hypothesis, controls }));
  assert.ok(eligible.every(row => row.decision === 'eligible-for-live'));
  return { controls, passed, eligible };
}

function identity(cli, profile, problems) {
  const installation = JSON.parse(call(process.execPath, cli, '--version', '--json'));
  assert.deepEqual(installation, JSON.parse(call(process.execPath, join(repo, 'src/cli.mjs'), '--version', '--json')));
  const config = readJSON(profile);
  const versions = { node: process.version, omp: call('omp', '--version'), herdr: call('herdr-app', 'version'), hc: call('hc', '--version') };
  const inputs = [script, ...['coding-plan.mjs', 'coding-probe.ts', 'strategy-probe.ts', 'routing-feedback.mjs',
    'paired-herdr.mjs', 'paired-turns.mjs', 'paired-plan.mjs'].map(f => join(here, f)),
    ...tests.map(f => join(repo, f)), ...problems.flatMap(({ id }) => [fixture(id), grader(id)])];
  return { installation, versions, profile: digest(JSON.stringify([config, config.omp.trustedExtensions.map(fingerprint)])),
    protocol: digest(JSON.stringify(inputs.map(fingerprint))) };
}

async function terminal(dir) {
  const { cli, path, suite } = readJSON(file(dirname(dir), 'settings'));
  const { problems } = codingSuite(suite);
  const { slot } = readJSON(file(dir, 'attempt'));
  const item = problems.find(f => f.id === slot.id);
  const project = join(dir, 'project');
  assert.equal(realpathSync('.'), project);
  assert.ok(process.env.HC_TERMINAL_ID);
  const env = { ...cleanEnv(), PATH: path, AI_SETUP_STATE_DIR: join(dir, 'state'), AI_EVAL_PROBE: join(dir, 'probe.jsonl'),
    AI_EVAL_FILES: JSON.stringify(files(item)), AI_EVAL_MAX_REQUESTS: String(budget.maxRequests) };
  const args = [cli, 'start', '.', '--stage', 'research', '--config', file(dir, 'profile'), '--no-auto-recover', '--',
    '--config', file(dir, 'overlay'), '--model', 'openai-codex/gpt-6-luna',
    '--no-skills', '--no-rules', '--no-prewalk', '--no-lsp', '--no-pty', '--tools', 'read,edit,write,bash,flow_task,flow_stage,task',
    '--thinking', 'low', '--service-tier', 'none', '--session-dir', join(dir, 'sessions'), '--print', '--', prompt(item)];
  const fd = openSync(join(dir, 'output.log'), 'wx', 0o600);
  const start = Date.now();
  const result = spawnSync(process.execPath, args, { env, stdio: ['ignore', fd, fd], timeout: seconds * 1000 });
  closeSync(fd);
  save(file(dir, 'summary'), { terminal: process.env.HC_TERMINAL_ID, ms: Date.now() - start, code: result.status,
    signal: result.signal, timeout: result.error?.code === 'ETIMEDOUT' });
}

async function main() {
  process.umask(0o077);
  const [cmd, entry, executable, basePath, suite = 'initial'] = process.argv.slice(2);
  const root = resolve(entry);
  if (cmd === 'terminal') return terminal(root);
  if (cmd === 'prepare') {
    const { problems, slots, rules, hypotheses } = codingSuite(suite);
    assert.equal(realpathSync(dirname(root)), dirname(root));
    assert.ok(root !== repo && !root.startsWith(repo + '/'));
    const cli = realpathSync(executable), profile = realpathSync(basePath);
    const manifest = identity(cli, profile, problems);
    const base = validateConfig(readJSON(profile));
    assert.ok(!base.omp.workerProfiles && !base.omp.singleTaskBatch && !base.routing.strategy);
    assert.equal(base.omp.reasoningEffort, 'low');
    assert.equal(base.omp.serviceTier, 'none');
    const local = localChecks(hypotheses);
    await usage(dirname(root), profile);
    mkdirSync(root, { mode: 0o700 });
    save(file(root, 'settings'), { cli, profile, path: process.env.PATH, manifest, local, rules, slots, suite });
    console.log(JSON.stringify({ installation: manifest.installation, versions: manifest.versions, passed: local.passed }));
    return;
  }
  assert.equal(cmd, 'next');
  const { cli, profile, manifest, path, suite: saved, slots: planned } = readJSON(file(root, 'settings'));
  const { problems, slots } = codingSuite(saved);
  assert.deepEqual(planned, slots);
  assert.equal(path, process.env.PATH);
  assert.deepEqual(identity(cli, profile, problems), manifest, 'Run conditions changed');
  const position = slots.findIndex((_, i) => !existsSync(join(root, String(i))));
  const slot = slots[position];
  assert.ok(slot);
  const dir = join(root, String(position));
  assert.ok(!existsSync(dir));
  for (let i = 0; i < position; i++) {
    const previous = readJSON(file(join(root, String(i)), 'result'));
    assert.equal(previous.safe, true, 'Inspect previous safety stop');
    assert.equal(previous.strategy, slots[i].strategy);
    assert.equal(previous.id, slots[i].id);
  }
  const item = problems.find(f => f.id === slot.id);
  const spaces = JSON.parse(call('herdr-app', 'ls')).spaces.filter(s => s.folder === repo && s.machine == null);
  assert.equal(spaces.length, 1);
  const before = await usage(root, profile);
  const config = profileFor(readJSON(profile), slot.strategy);
  validateConfig(config);
  mkdirSync(dir);
  const project = join(dir, 'project');
  cpSync(fixture(item.id), project, { recursive: true });
  mkdirSync(join(dir, 'sessions'));
  save(file(dir, 'profile'), config);
  save(file(dir, 'overlay'), overlay);
  const git = (...args) => checked(project, cleanEnv(), 'git', args);
  git('init', '-q');
  git('add', '--all');
  const source = fingerprint(project);
  assert.equal(source, fingerprint(fixture(item.id)));
  const inputDigest = digest(JSON.stringify([manifest, item, prompt(item), source, overlay]));
  save(file(dir, 'attempt'), { slot, manifest, before, source, inputDigest, index: git('write-tree'),
    config: fingerprint(file(dir, 'profile')), overlay: fingerprint(file(dir, 'overlay')), at: Date.now() });
  const params = { space: spaces[0].id, folder: project, focus: false, name: 'coding • ' + slot.id + ' ' + slot.strategy,
    argv: [process.execPath, script, 'terminal', dir] };
  const tab = JSON.parse(call('herdr-app', 'do', 'tab.new', JSON.stringify(params)));
  save(file(dir, 'tab'), tab);
  console.log('Started', position, slot.id, slot.strategy);
  await observe(dir, tab.terminal, seconds);
  const { gradeAttempt } = await import('./coding-grade.mjs');
  const result = await gradeAttempt(dir);
  save(file(dir, 'result'), result);
  const { accepted, safe, issues, requests, totalTokens, durationMs } = result;
  console.log(JSON.stringify({ accepted, safe, issues, requests, totalTokens, durationMs }));
  if (!result.safe) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === script) main().catch(error => {
  // Keep subscription identifiers, account state and host output private.
  console.error('Comparison stopped', error.code ?? error.name, error.stack?.split('\n').find(s => s.includes('coding-herdr.mjs:'))?.match(/mjs:\d+/u)?.[0]);
  process.exitCode = 1;
});
