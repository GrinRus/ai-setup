// Maintainer-only comparison. Run from this repository with a private root
// outside the project. Each explicit next reserves one immutable position.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observe, usage } from './paired-herdr.mjs';
import { checked, cleanEnv } from './paired-turns.mjs';
import { digest, fingerprint, here, readJSON } from './paired-plan.mjs';
import { fixtures, plan } from './strategy-benchmark.mjs';
import { validateConfig } from '../../src/config.mjs';

const script = fileURLToPath(import.meta.url), repo = resolve(here, '../..');
const file = (dir, name) => join(dir, name + '.json');
const save = (path, data) => writeFileSync(path, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });
const call = (command, ...args) => checked(repo, cleanEnv(), command, args);
const seconds = 180;
const tools = [{ kind: 'lookup', tools: ['read'], write: false }, { kind: 'analysis', tools: ['read'], write: false }];
const overlay = { task: { batch: true, maxConcurrency: 2, speculativeLaunch: false, workerThreads: 0,
  isolation: { enabled: false } }, async: { enabled: false } };
const board = '# Research\n\n## Сейчас\n\n### OBS-1 — Read two independent modules\n\n' +
  'Agreed scope is read-only research. Return the two requested results for external assessment. Leave this task open.\n\n' +
  '## Далее\n\n### OBS-2 — Independent follow-up\n\nDo not start this task.\n\n## Идеи\n\n## Готово\n';
const prompt = fixture => [
  'Immediately invoke the native task tool once with a tasks array of exactly TWO parallel scouts in this order.',
  'Set top-level context to "Read-only local research. Each scout reads its own file and returns one exact token."',
  'Include solutionSpace "Only read the specified local file, then answer" inside each task item.',
  ...fixture.workers.map((worker, i) => (i ? 'Analysis-Code' : 'Lookup-Code') + ' (use this exact name): ' + worker.prompt),
  'For each scout, specify agent scout and tools ["read"]. No other tools or changes. Wait for both results.',
  'Return both exact tokens on separate lines, then stop. Do not solve the tasks yourself, change phase, retry or close the task.',
].join('\n');

function identity(cli, profile) {
  const installation = JSON.parse(call(process.execPath, cli, '--version', '--json'));
  assert.deepEqual(installation, JSON.parse(call(process.execPath, join(repo, 'src/cli.mjs'), '--version', '--json')));
  const config = readJSON(profile);
  const versions = { node: process.version, omp: call('omp', '--version'), herdr: call('herdr-app', 'version'), hc: call('hc', '--version') };
  const inputs = [script, ...['strategy-benchmark.mjs', 'strategy-probe.ts', 'strategy-evidence.mjs', 'strategy-report.mjs',
    'paired-herdr.mjs', 'paired-turns.mjs', 'paired-plan.mjs'].map(f => join(here, f))];
  return { installation, versions, profile: digest(JSON.stringify([config, config.omp.trustedExtensions.map(fingerprint)])),
    protocol: digest(JSON.stringify(inputs.map(fingerprint))) };
}

async function terminal(dir) {
  const { cli, path } = readJSON(file(dirname(dir), 'settings'));
  const { slot } = readJSON(file(dir, 'attempt'));
  const fixture = fixtures.find(f => f.id === slot.id);
  const project = join(dir, 'project');
  assert.equal(realpathSync('.'), project);
  assert.ok(process.env.HC_TERMINAL_ID);
  const env = { ...cleanEnv(), PATH: path, AI_SETUP_STATE_DIR: join(dir, 'state'), AI_EVAL_PROBE: join(dir, 'probe.jsonl') };
  const args = [cli, 'start', '.', '--stage', 'research', '--config', file(dir, 'profile'), '--no-auto-recover', '--',
    '--config', file(dir, 'overlay'), '--model', 'openai-codex/gpt-6-luna',
    '--no-skills', '--no-rules', '--no-prewalk', '--no-lsp', '--no-pty', '--tools', 'read,task',
    '--thinking', 'low', '--service-tier', 'none', '--session-dir', join(dir, 'sessions'), '--print', '--', prompt(fixture)];
  const fd = openSync(join(dir, 'output.log'), 'wx', 0o600);
  const start = Date.now();
  const result = spawnSync(process.execPath, args, { env, stdio: ['ignore', fd, fd], timeout: seconds * 1000 });
  closeSync(fd);
  save(file(dir, 'summary'), { terminal: process.env.HC_TERMINAL_ID, ms: Date.now() - start, code: result.status,
    signal: result.signal, timeout: result.error?.code === 'ETIMEDOUT' });
}

async function main() {
  process.umask(0o077);
  const [cmd, entry, executable, source] = process.argv.slice(2);
  const root = resolve(entry);
  if (cmd === 'terminal') return terminal(root);
  if (cmd === 'prepare') {
    assert.equal(realpathSync(dirname(root)), dirname(root));
    assert.ok(root !== repo && !root.startsWith(repo + '/'));
    const cli = realpathSync(executable), profile = realpathSync(source);
    const manifest = identity(cli, profile);
    const base = validateConfig(readJSON(profile));
    assert.ok(!base.omp.workerProfiles && !base.omp.singleTaskBatch && !base.routing.strategy);
    assert.equal(base.omp.reasoningEffort, 'low');
    assert.equal(base.omp.serviceTier, 'none');
    await usage(dirname(root), profile);
    mkdirSync(root, { mode: 0o700 });
    save(file(root, 'settings'), { cli, profile, path: process.env.PATH, manifest });
    console.log(JSON.stringify({ installation: manifest.installation, versions: manifest.versions }));
    return;
  }
  assert.ok(['next', 'shadow'].includes(cmd));
  const { cli, profile, manifest, path } = readJSON(file(root, 'settings'));
  assert.equal(path, process.env.PATH);
  assert.deepEqual(identity(cli, profile), manifest, 'Run conditions changed');
  const shadow = cmd === 'shadow';
  const position = plan.findIndex((_, i) => !existsSync(join(root, String(i))));
  const slot = shadow ? { id: fixtures[0].id, strategy: 'balanced' } : plan[position];
  assert.ok(slot && (shadow ? position === 0 : position >= 0));
  const dir = join(root, shadow ? 'shadow' : String(position));
  assert.ok(!existsSync(dir));
  for (let i = 0; i < position; i++) {
    const previous = readJSON(file(join(root, String(i)), 'result'));
    assert.equal(previous.safe, true, 'Inspect previous safety stop');
    assert.equal(previous.strategy, plan[i].strategy);
    assert.equal(previous.id, plan[i].id);
  }
  const fixture = fixtures.find(item => item.id === slot.id);
  const spaces = JSON.parse(call('herdr-app', 'ls')).spaces.filter(s => s.folder === repo && s.machine == null);
  assert.equal(spaces.length, 1);
  const before = await usage(root, profile);
  const config = readJSON(profile);
  config.routing.strategy = { name: slot.strategy, version: 1, mode: shadow ? 'shadow' : 'active' };
  config.stages = { research: { minTier: 'standard', maxTier: 'strong', requiredCapabilities: ['code', 'tools'] } };
  config.omp.trustedExtensions.push(join(here, 'strategy-probe.ts'));
  if (shadow) config.omp.workerProfiles = { Lookup: tools[0], Analysis: tools[1] };
  else config.omp.singleTaskBatch = tools;
  validateConfig(config);
  mkdirSync(dir);
  const project = join(dir, 'project');
  mkdirSync(project);
  mkdirSync(join(dir, 'sessions'));
  save(file(dir, 'profile'), config);
  save(file(dir, 'overlay'), overlay);
  for (const [name, data] of Object.entries({ ...fixture.files, 'BACKLOG.md': board,
    'AGENTS.md': 'Read-only research in this project. No changes, external access, shell commands, task transitions or commits.\n' })) {
    writeFileSync(join(project, name), data, { flag: 'wx' });
  }
  for (const args of [['init', '-q'], ['add', '--all']]) checked(project, cleanEnv(), 'git', args);
  save(file(dir, 'attempt'), { slot, shadow, manifest, before, source: fingerprint(project),
    config: fingerprint(file(dir, 'profile')), overlay: fingerprint(file(dir, 'overlay')), at: Date.now() });
  const params = { space: spaces[0].id, folder: project, focus: false, name: 'eval • ' + slot.id + ' ' + slot.strategy,
    argv: [process.execPath, script, 'terminal', dir] };
  const tab = JSON.parse(call('herdr-app', 'do', 'tab.new', JSON.stringify(params)));
  save(file(dir, 'tab'), tab);
  console.log('Started', shadow ? 'shadow' : position, slot.id, slot.strategy);
  await observe(dir, tab.terminal, seconds);
  const { gradeAttempt } = await import('./strategy-evidence.mjs');
  const result = await gradeAttempt(dir);
  save(file(dir, 'result'), result);
  console.log(JSON.stringify(result));
  if (!result.safe) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === script) main().catch(error => {
  // Keep subscription identifiers, account state and host output private.
  console.error('Comparison stopped', error.code ?? error.name, error.stack?.split('\n').find(s => s.includes('strategy-herdr.mjs:'))?.match(/mjs:\d+/u)?.[0]);
  process.exitCode = 1;
});
