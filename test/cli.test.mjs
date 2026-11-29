import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const backlog = '# Backlog\n\n## Сейчас\n\n### DEMO-01 — CLI fixture\n\nГотово, когда: check is reproducible.\n\nПодход: bounded change.\n\nПрогресс:\n- Implementing.\n\n## Далее\n\n## Идеи\n\n## Готово\n';
const model = {
  id: 'fixture/standard', provider: 'fixture', modelId: 'standard', accountId: 'private-fixture-account',
  poolId: 'fixture-pool', tier: 'standard', capabilities: ['code', 'tools'], billing: 'subscription', enabled: true,
};

async function fixture(t) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-setup-cli-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  await mkdir(root);
  await exec('git', ['init', '-q', root]);
  const profile = path.join(base, 'profile.json');
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [model] }));
  return { base, root, profile };
}

async function run(args, options = {}) {
  try {
    const output = await exec(process.execPath, [cli, ...args], { maxBuffer: 1024 * 1024, ...options });
    return { code: 0, ...output };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function activeProject(root) {
  assert.equal((await run(['init', root])).code, 0);
  await writeFile(path.join(root, 'BACKLOG.md'), backlog);
  await writeFile(path.join(root, 'feature.mjs'), 'export const value = 1;\n');
}

test('CLI initializes and reads a project without overwriting existing rules', async t => {
  const { root } = await fixture(t);
  await writeFile(path.join(root, 'AGENTS.md'), '# Keep our existing rules\n');
  const init = await run(['init', root]);
  assert.equal(init.code, 0);
  assert.deepEqual(JSON.parse(init.stdout), { created: ['BACKLOG.md'], preserved: ['AGENTS.md'] });
  const context = await run(['context', root]);
  assert.equal(context.code, 0);
  assert.match(context.stdout, /Keep our existing rules/u);
  assert.match(context.stdout, /No active task/u);
});

test('CLI creates a private empty profile once and refuses replacement', async t => {
  const { base } = await fixture(t);
  const target = path.join(base, 'local', 'private.json');
  assert.equal((await run(['profile-init', target])).code, 0);
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')).models, []);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  const repeat = await run(['profile-init', target]);
  assert.equal(repeat.code, 2);
  assert.match(repeat.stderr, /already exists/u);
});

test('route is explicitly offline, uses normalized quota data and does not print account IDs', async t => {
  const { base, profile } = await fixture(t);
  const quotas = path.join(base, 'quotas.json');
  await writeFile(quotas, JSON.stringify([{ poolId: 'fixture-pool', observedAt: new Date().toISOString(), source: 'test', windows: [{ id: 'monthly', remainingFraction: 0.6, resetAt: new Date(Date.now() + 60_000).toISOString() }] }]));
  const result = await run(['route', '--config', profile, '--quotas', quotas, '--stage', 'implement']);
  assert.equal(result.code, 0, result.stderr);
  const decision = JSON.parse(result.stdout);
  assert.equal(decision.mode, 'dry-run');
  assert.equal(decision.selected.id, 'fixture/standard');
  assert.equal(decision.candidates[0].quotaStatus, 'known');
  assert.ok(!result.stdout.includes('private-fixture-account'));
});

test('check and verify infer the active task and detect a later code change', async t => {
  const { root } = await fixture(t);
  await activeProject(root);
  const checked = await run(['check', root, '--', process.execPath, '-e', 'process.exit(0)']);
  assert.equal(checked.code, 0, checked.stderr);
  const evidence = JSON.parse(checked.stdout);
  assert.equal(evidence.taskId, 'DEMO-01');
  assert.equal(evidence.status, 'passed');
  const fresh = await run(['verify', root, '--evidence', evidence.reportPath]);
  assert.equal(fresh.code, 0, fresh.stderr);
  assert.equal(JSON.parse(fresh.stdout).valid, true);
  await writeFile(path.join(root, 'feature.mjs'), 'export const value = 2;\n');
  const stale = await run(['verify', root, '--evidence', evidence.reportPath]);
  assert.equal(stale.code, 2);
  assert.equal(JSON.parse(stale.stdout).valid, false);
  const failed = await run(['check', root, '--', process.execPath, '-e', 'process.exit(4)']);
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).runHealth, 'healthy');
});

test('unknown flags and missing delimiter are rejected before executing a check', async t => {
  const { root } = await fixture(t);
  await activeProject(root);
  assert.equal((await run(['check', root, '--constructor', 'value'])).code, 2);
  assert.equal((await run(['constructor'])).code, 2);
  assert.equal((await run(['check', root, '--timeout'])).code, 2);
  assert.equal((await run(['check', root, process.execPath])).code, 2);
  assert.equal((await run(['check', root, '--task', 'OTHER-02', '--', process.execPath, '-e', 'process.exit(0)'])).code, 2);
});

test('doctor and start dry run never execute the OMP binary', async t => {
  const { root, base, profile } = await fixture(t);
  await activeProject(root);
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  const marker = path.join(base, 'launched');
  const fake = `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');\n`;
  await writeFile(path.join(bin, 'omp'), fake, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const doctor = await run(['doctor', root, '--config', profile], { env });
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).runtime.ompAvailable, true);
  assert.ok(!doctor.stdout.includes('private-fixture-account'));
  const start = await run(['start', root, '--config', profile, '--stage', 'implement', '--dry-run', '--', '--arbitrary-forwarded-option', 'private-value'], { env });
  assert.equal(start.code, 0, start.stderr);
  assert.equal(JSON.parse(start.stdout).mode, 'dry-run');
  assert.ok(!start.stdout.includes('private-value'));
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('start blocks empty profiles and launches an existing executor with extension and environment', async t => {
  const { root, base, profile } = await fixture(t);
  await activeProject(root);
  const empty = path.join(base, 'empty.json');
  await writeFile(empty, JSON.stringify({ schemaVersion: 1, models: [] }));
  const blocked = await run(['start', root, '--config', empty, '--dry-run']);
  assert.equal(blocked.code, 2);
  assert.equal(JSON.parse(blocked.stdout).status, 'blocked');
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  const fake = `#!${process.execPath}\nif(process.argv.includes('--version')){console.log('omp/19.3.0');process.exit(0);} process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),config:process.env.AI_SETUP_CONFIG,stage:process.env.AI_SETUP_STAGE}));\n`;
  await writeFile(path.join(bin, 'omp'), fake, { mode: 0o755 });
  const launched = await run(['start', root, '--config', profile, '--stage', 'implement', '--', '--fixture-flag'], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(launched.code, 0, launched.stderr);
  const invocation = JSON.parse(launched.stdout);
  assert.equal(invocation.args[0], '--trusted-extension');
  assert.ok(path.isAbsolute(invocation.args[1]));
  assert.match(invocation.args[1], /extensions\/omp\/index\.ts$/u);
  assert.equal(invocation.args[2], '--fixture-flag');
  assert.equal(invocation.cwd, root);
  assert.equal(invocation.config, profile);
  assert.equal(invocation.stage, 'implement');
});

test('start includes explicit observer files and rejects extension flag conflicts before launching', async t => {
  const { root, base, profile } = await fixture(t);
  await activeProject(root);
  const observer = path.join(base, 'observer.ts');
  await writeFile(observer, 'export default function () {}\n');
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [model], omp: { trustedExtensions: [observer] } }));
  const dry = await run(['start', root, '--config', profile, '--stage', 'implement', '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).trustedExtensionCount, 2);
  for (const flag of ['--extension', '--hook', '--trusted-extension', '-e']) {
    const result = await run(['start', root, '--config', profile, '--stage', 'implement', '--dry-run', '--', flag, observer]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /omp.trustedExtensions/u);
  }
  await rm(observer);
  assert.equal((await run(['start', root, '--config', profile, '--stage', 'implement', '--dry-run'])).code, 2);
});

test('start refuses an incompatible native version before starting an agent', async t => {
  const { root, base, profile } = await fixture(t);
  await activeProject(root);
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  const marker = path.join(base, 'agent-started');
  await writeFile(path.join(bin, 'omp'), `#!${process.execPath}\nif(process.argv.includes('--version')){console.log('omp/19.2.0');process.exit(0);}require('node:fs').writeFileSync(${JSON.stringify(marker)},'started');\n`, { mode: 0o755 });
  const result = await run(['start', root, '--config', profile, '--stage', 'implement'], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /requires the verified OMP 19.3.0/u);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('state inspection explicitly does not dispatch recovery', async t => {
  const { base } = await fixture(t);
  const result = await run(['state', '--directory', path.join(base, 'missing-state')]);
  assert.equal(result.code, 0);
  const state = JSON.parse(result.stdout);
  assert.equal(state.dispatcher, 'not_implemented');
  assert.deepEqual(state.recoveryCandidates, []);
});
