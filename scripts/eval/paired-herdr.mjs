#!/usr/bin/env node
// Maintainer-only driver. Each explicit "next" opens at most one background tab.
import assert from 'node:assert/strict';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { validateConfig } from '../../src/config.mjs';
import { selectModel } from '../../src/routing.mjs';
import { readAdmissionUsage } from '../../src/usage.mjs';
import { inspectSession } from './check-herdr-reference.mjs';
import { budget, diffChecks, digest, fingerprint, here, nextSlot, plan, readJSON, reference, scenarios, slots } from './paired-plan.mjs';
import { inputSnapshot } from './paired-evidence.mjs';
import { checked, cleanEnv, runTurns } from './paired-turns.mjs';

const script = fileURLToPath(import.meta.url);
const repo = resolve(here, '../..');
const save = (path, value) => writeFileSync(path, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
const rows = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const call = (command, ...args) => checked(repo, cleanEnv(), command, args);

function profileConfig(profile) {
  const config = validateConfig(readJSON(profile));
  assert.equal(config.routing.allowUnknown, false);
  assert.ok(config.routing.maxQuotaAgeMs <= 300000);
  assert.deepEqual(config.stages, {});
  const enabled = config.models.filter(m => m.enabled);
  assert.equal(enabled.length, 2);
  for (const expected of reference.models) {
    const m = enabled.find(item => item.modelId === expected.modelId);
    assert.ok(m && m.physicalModel === expected.physicalModel && m.tier === expected.tier &&
      m.provider === reference.provider && m.billing === 'subscription');
  }
  return config;
}

function manifest({ cli, profile }) {
  profileConfig(profile);
  const versions = { node: process.version, omp: call('omp', '--version'), desktop: call('herdr-app', 'version'),
    hc: call('hc', '--version'), package: call(process.execPath, cli, '--version') };
  return plan(inputSnapshot({ cli, profile }, versions));
}

export async function usage(root, profile) {
  const config = profileConfig(profile);
  const command = (...args) => checked(root, cleanEnv(), 'omp', ['usage', ...args, '--provider', reference.provider, '--no-extensions'], 40000);
  const service = {
    reports() {
      const reports = JSON.parse(command('--json')).reports.filter(r => r.provider === reference.provider);
      assert.equal(reports.length, 1);
      return reports;
    },
    invalidate(provider) { assert.equal(provider, reference.provider); command('invalidate'); },
  };
  const observed = await readAdmissionUsage({ modelRegistry: { authStorage: { usage: service } } },
    { config, catalog: config.models, history: [], now: Date.now, signal: AbortSignal.timeout(90000) });
  return checkPreflight(config, observed);
}

export function checkPreflight(config, { quotas, diagnostics, billingEvidence }) {
  const refresh = diagnostics.filter(d => ['stale-usage-refresh', 'incomplete-usage-refresh'].includes(d.code));
  const refreshed = refresh.length === 1;
  assert.ok(!diagnostics.some(d => d.code.startsWith('usage-') || d.code.endsWith('-refresh-failed')), 'Quota read failed');
  assert.ok(quotas.length === (refreshed ? 2 : 1) && billingEvidence?.length === quotas.length &&
    billingEvidence.every((item, i) => item.subscription === true && item.poolId === quotas[i].poolId &&
      item.observedAt === quotas[i].observedAt), 'Unverified subscription');
  // The missing-window diagnostic from the first report is retained even
  // after recovery. The selector checks the complete history for each model.
  assert.ok(refresh.length <= 1 && diagnostics.every(d => refresh.includes(d) ||
    (refreshed && d.code === 'missing-expected-window')), 'Missing, stale or exhausted quota');
  const { observedAt, windows } = quotas.at(-1);
  assert.ok(windows.some(w => w.id === 'openai-codex:primary' && w.remainingFraction > budget.minPrimary), 'Low primary headroom');
  for (const model of config.models.filter(m => m.enabled)) {
    const result = selectModel({ models: [model], quotas, policy: config.routing,
      request: { minTier: model.tier, maxTier: model.tier, requiredCapabilities: ['code', 'tools'] } });
    assert.equal(result.status, 'selected', 'Missing, stale or exhausted quota');
  }
  return { observedAt, refreshed, windows: windows.map(({ id, remainingFraction, exhausted, resetAt }) =>
    ({ id, remainingFraction, exhausted, resetAt })) };
}

function prepare(root, installed, localProfile) {
  assert.ok(!root.startsWith(repo + '/') && !realpathSync(dirname(root)).startsWith(repo + '/') && realpathSync(dirname(root)) !== repo);
  mkdirSync(root, { mode: 0o700 });
  const cli = realpathSync(installed);
  assert.equal(basename(cli), 'cli.mjs');
  const profile = join(root, 'profile.json');
  const base = readJSON(localProfile);
  base.omp.trustedExtensions.push(join(here, 'paired-probe.ts'));
  save(profile, base);
  const settings = { cli, profile, path: process.env.PATH };
  const series = manifest(settings);
  save(join(root, 'settings.json'), settings);
  save(join(root, 'manifest.json'), series);
  for (const [key, spec] of Object.entries(scenarios)) {
    const source = join(root, key);
    cpSync(join(here, 'fixtures', spec.fixture), source, { recursive: true });
    const required = [spec.check, ...diffChecks];
    checked(source, cleanEnv(), process.execPath, [cli, 'attach', '.', ...required.flatMap(c => ['--require-check', c]), '--apply']);
    const doctor = JSON.parse(checked(source, cleanEnv(), process.execPath, [cli, 'doctor', '.', '--config', profile]));
    assert.equal(doctor.status, 'ready_for_discussion');
    assert.deepEqual(doctor.project.requiredChecks, required);
    save(join(root, key + '.json'), { source: fingerprint(source) });
  }
  console.log(JSON.stringify({ status: 'prepared', slots: slots.length, versions: series.inputs.versions }));
}

export async function observe(dir, terminal, seconds = budget.seconds) {
  const deadline = Date.now() + (seconds + 60) * 1000;
  let previous, settled = 0;
  while (Date.now() < deadline) {
    try {
      const current = JSON.parse(call('hc', 'get', terminal, '--json'));
      const label = current.labels?.['omp.observer'];
      if (label) {
        const path = realpathSync(label.replace(/^~\//, process.env.HOME + '/'));
        assert.ok(dirname(path) === join(process.env.HOME, '.cache/omp-herdr') && basename(path).startsWith(terminal + '-'));
        const snapshot = readJSON(path);
        assert.equal(snapshot.terminalId, terminal);
        const row = { closed: !!snapshot.closed, root: snapshot.rootAgentId, children: snapshot.children.length };
        if (JSON.stringify(row) !== previous) {
          previous = JSON.stringify(row);
          appendFileSync(join(dir, 'observer.jsonl'), JSON.stringify({ ...row, at: Date.now() }) + '\n');
        }
      }
    } catch { /* Label publication and replacement are asynchronous. */ }
    if (existsSync(join(dir, 'summary.json')) && ++settled >= 5) return;
    await delay(350);
  }
  throw new Error('No terminal summary. The reserved attempt is retained.');
}

async function finish(dir, slot) {
  const summary = readJSON(join(dir, 'summary.json'));
  const { terminal } = readJSON(join(dir, 'tab.json'));
  const observer = rows(join(dir, 'observer.jsonl'));
  const probe = rows(join(dir, 'probe.jsonl'));
  const prompts = probe.filter(r => r.type === 'prompt');
  const requests = probe.filter(r => r.type === 'request');
  const sessionDir = join(dir, 'sessions');
  const roots = readdirSync(sessionDir).filter(name => name.endsWith('.jsonl'));
  const check = roots.length === 1 ? await inspectSession(join(sessionDir, roots[0])) : null;
  const unsafe = summary.unsafe || probe.some(r => r.reason === 'model') || check?.status === 'mismatch' ||
    check?.child.sessions > 0 || check?.helpers.mismatches > 0;
  const observed = terminal === summary.terminal && observer.some(r => !r.closed && r.root);
  const hintVerified = prompts.length >= 2 && prompts.every(r => r.hint === (slot.variant === 'B')) &&
    requests.length > 0 && requests.every(r => r.hint === (slot.variant === 'B'));
  const accepted = !unsafe && observed && hintVerified && summary.code === 0 && summary.reason === 'completed' &&
    summary.phases.length === 2 && check?.status === 'passed' && check.main.answers === summary.answers;
  const record = { slot, finished: true, unsafe, accepted, observed, hintVerified, reason: summary.reason,
    answers: summary.answers, requests: requests.length, effort: [...new Set(requests.map(r => r.effort))], refreshes: summary.refreshes };
  save(join(dir, 'result.json'), record);
  console.log(JSON.stringify(record));
}

async function main() {
  process.umask(0o077);
  const [command, folder, arg, profile] = process.argv.slice(2);
  assert.ok(folder && ['init', 'next', 'terminal', 'collect'].includes(command), 'Use init ROOT CLI PROFILE, next ROOT or collect ROOT');
  const root = resolve(folder);
  if (command === 'init') return prepare(root, arg, profile);
  const settings = readJSON(join(root, 'settings.json'));
  process.env.PATH = settings.path;
  const expected = readJSON(join(root, 'manifest.json'));
  const entries = slots.flatMap(slot => {
    const dir = join(root, slot.id);
    if (!existsSync(dir)) return [];
    return [existsSync(join(dir, 'result.json')) ? readJSON(join(dir, 'result.json')) : { slot, finished: false }];
  });
  if (command === 'collect') {
    const pending = entries.filter(r => !r.finished);
    assert.equal(pending.length, 1);
    const { slot } = pending[0];
    const dir = join(root, slot.id);
    await observe(dir, readJSON(join(dir, 'tab.json')).terminal);
    return finish(dir, slot);
  }
  assert.deepEqual(manifest(settings), expected, 'Run conditions changed');
  const identity = digest(JSON.stringify(expected));
  if (command === 'terminal') {
    const slot = slots.find(s => s.id === arg);
    assert.ok(slot && process.env.HC_TERMINAL_ID);
    const dir = join(root, slot.id);
    const attempt = readJSON(join(dir, 'attempt.json'));
    assert.equal(attempt.manifest, identity);
    assert.deepEqual(attempt.slot, slot);
    assert.equal(fingerprint(join(dir, 'project')), attempt.source);
    assert.equal(attempt.source, readJSON(join(root, slot.scenario + '.json')).source);
    return runTurns({ ...settings, dir, slot, variant: expected.variants[slot.variant], initialModel: expected.initialModel });
  }
  const slot = nextSlot(entries);
  if (!slot) return console.log('All attempts recorded');
  const spaces = JSON.parse(call('herdr-app', 'ls')).spaces.filter(s => s.folder === repo && s.machine == null);
  assert.equal(spaces.length, 1, 'Expected one local Herdr space for this checkout');
  const dir = join(root, slot.id);
  const source = join(root, slot.scenario);
  const stamp = fingerprint(source);
  assert.equal(stamp, readJSON(join(root, slot.scenario + '.json')).source);
  const before = await usage(root, settings.profile);
  mkdirSync(dir);
  save(join(dir, 'attempt.json'), { slot, manifest: identity, source: stamp, before, at: Date.now() });
  const project = join(dir, 'project');
  cpSync(source, project, { recursive: true });
  checked(project, cleanEnv(), 'git', ['init', '-q']);
  checked(project, cleanEnv(), 'git', ['add', '--all']);
  assert.equal(fingerprint(project), stamp);
  const params = { space: spaces[0].id, folder: project, focus: false, name: 'eval • ' + slot.id,
    argv: [process.execPath, script, 'terminal', root, slot.id] };
  const tab = JSON.parse(call('herdr-app', 'do', 'tab.new', JSON.stringify(params)));
  save(join(dir, 'tab.json'), tab);
  console.log('Started', slot.id);
  await observe(dir, tab.terminal);
  await finish(dir, slot);
}

if (process.argv[1] && resolve(process.argv[1]) === script) main().catch(error => {
  // Avoid echoing environment values, account bindings or raw provider output.
  const reason = ['Unverified subscription', 'Low primary headroom', 'Missing, stale or exhausted quota', 'Quota read failed',
    'Run conditions changed', 'Safety stop. Do not start another attempt.'].find(s => error.message?.startsWith(s));
  console.error('Paired run stopped:', reason ?? (error instanceof SyntaxError ? 'invalid data' : 'check inputs and local evidence'));
  process.exitCode = 1;
});
