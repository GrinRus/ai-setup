import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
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

test('doctor probes only local versions and start dry run does not execute OMP', async t => {
  const { root, base, profile } = await fixture(t);
  await activeProject(root);
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  const marker = path.join(base, 'launched');
  const versions = path.join(base, 'versions');
  const fake = `#!${process.execPath}\nif(process.argv.slice(2).join(' ') === '--version'){require('node:fs').appendFileSync(${JSON.stringify(versions)}, 'omp-version\\n');console.log('omp/19.3.0');process.exit(0);} require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'called');\n`;
  await writeFile(path.join(bin, 'omp'), fake, { mode: 0o755 });
  await writeFile(path.join(bin, 'bun'), `#!${process.execPath}\nconsole.log('1.4.4');\n`, { mode: 0o755 });
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [model, { ...model, id: 'fixture/strong', modelId: 'strong', tier: 'strong' }] }));
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const doctor = await run(['doctor', root, '--config', profile], { env });
  assert.equal(doctor.code, 0, doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).installation.omp.supported, true);
  assert.equal(JSON.parse(doctor.stdout).installation.bun.supported, true);
  assert.equal(JSON.parse(doctor.stdout).task.status, 'ready');
  assert.ok(!doctor.stdout.includes('private-fixture-account'));
  const start = await run(['start', root, '--config', profile, '--stage', 'implement', '--dry-run', '--', '--arbitrary-forwarded-option', 'private-value'], { env });
  assert.equal(start.code, 0, start.stderr);
  assert.equal(JSON.parse(start.stdout).mode, 'dry-run');
  assert.ok(!start.stdout.includes('private-value'));
  assert.equal(await readFile(versions, 'utf8'), 'omp-version\n');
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
  const fake = `#!${process.execPath}\nif(process.argv.includes('--version')){console.log('omp/19.3.0');process.exit(0);} process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),config:process.env.AI_SETUP_CONFIG,stage:process.env.AI_SETUP_STAGE,connectOnly:process.env.AI_SETUP_CONNECT_ONLY}));\n`;
  await writeFile(path.join(bin, 'omp'), fake, { mode: 0o755 });
  const launched = await run(['start', root, '--config', profile, '--stage', 'implement', '--', '--fixture-flag'], { env: { ...process.env, AI_SETUP_CONNECT_ONLY: '1', PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(launched.code, 0, launched.stderr);
  const invocation = JSON.parse(launched.stdout);
  assert.equal(invocation.args[0], '--trusted-extension');
  assert.ok(path.isAbsolute(invocation.args[1]));
  assert.match(invocation.args[1], /extensions\/omp\/index\.ts$/u);
  assert.equal(invocation.args[2], '--no-title');
  assert.equal(invocation.args[3], '--fixture-flag');
  assert.equal(invocation.cwd, root);
  assert.equal(invocation.config, profile);
  assert.equal(invocation.stage, 'implement');
  assert.equal(invocation.connectOnly, '0');
  assert.ok(!invocation.args.includes('--max-cost'));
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

for (const [signal, expectedCode] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`a non-interactive launcher forwards ${signal} to its owned executor`, { skip: process.platform === 'win32' }, async t => {
    const { root, base, profile } = await fixture(t);
    await activeProject(root);
    const bin = path.join(base, 'bin');
    await mkdir(bin);
    const marker = path.join(base, 'signal');
    const fake = `#!${process.execPath}\nif(process.argv.includes('--version')){console.log('omp/19.3.0');process.exit(0);}\nfor(const [signal,code] of [['SIGINT',130],['SIGTERM',143],['SIGHUP',129]])process.on(signal,()=>{require('node:fs').writeFileSync(${JSON.stringify(marker)},signal);process.exit(code);});\nsetTimeout(()=>process.exit(99),10000);\nconsole.log(process.pid);\n`;
    await writeFile(path.join(bin, 'omp'), fake, { mode: 0o755 });
    const child = spawn(process.execPath, [cli, 'start', root, '--config', profile, '--stage', 'implement'], {
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    });
    let executorPid;
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    const closed = new Promise(resolve => child.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal })));
    t.after(async () => {
      if (executorPid) { try { process.kill(executorPid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    });
    const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
    executorPid = Number(ready.toString().trim());
    assert.ok(Number.isSafeInteger(executorPid) && executorPid > 0, stderr);
    child.kill(signal);
    let timer;
    const result = await Promise.race([
      closed,
      new Promise(resolve => { timer = setTimeout(() => resolve({ code: 'still_running' }), 2000); }),
    ]);
    clearTimeout(timer);
    assert.equal(result.code, expectedCode, `Executor must finish after wrapper receives ${signal}; ${stderr}`);
    assert.equal(await readFile(marker, 'utf8'), signal);
    executorPid = undefined;
  });
}

test('state inspection explicitly does not dispatch recovery', async t => {
  const { base } = await fixture(t);
  const result = await run(['state', '--directory', path.join(base, 'missing-state')]);
  assert.equal(result.code, 0);
  const state = JSON.parse(result.stdout);
  assert.equal(state.dispatcher, 'not_implemented');
  assert.deepEqual(state.recoveryCandidates, []);
});

test('setup creates the default private profile and preserves existing bytes on repeat', async t => {
  const { base, root } = await fixture(t);
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(base, 'config'), AI_SETUP_CONFIG: '' };
  const before = await readdir(root);
  const first = await run(['setup'], { env, cwd: root });
  assert.equal(first.code, 0, first.stderr);
  const created = JSON.parse(first.stdout);
  const target = path.join(base, 'config', 'ai-setup', 'profile.json');
  assert.equal(created.profile.path, target);
  assert.equal(created.profile.action, 'created');
  assert.equal(created.profile.status, 'needs_models');
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  const edited = JSON.stringify({ schemaVersion: 1, models: [model], note: 'keep my profile' }, null, 4);
  await writeFile(target, edited);
  const second = await run(['setup'], { env, cwd: root });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).profile.action, 'preserved');
  assert.equal(await readFile(target, 'utf8'), edited);
  assert.deepEqual(await readdir(root), before);
  assert.equal(env.HOME, process.env.HOME);
});

test('profile selection is explicit flag then environment then the XDG default', async t => {
  const { base, profile } = await fixture(t);
  const xdg = path.join(base, 'xdg');
  const defaultProfile = path.join(xdg, 'ai-setup', 'profile.json');
  await mkdir(path.dirname(defaultProfile), { recursive: true });
  await writeFile(defaultProfile, JSON.stringify({ schemaVersion: 1, models: [{ ...model, id: 'fixture/default', modelId: 'default' }] }));
  const explicit = path.join(base, 'explicit.json');
  await writeFile(explicit, JSON.stringify({ schemaVersion: 1, models: [{ ...model, id: 'fixture/explicit', modelId: 'explicit' }] }));
  const env = { ...process.env, XDG_CONFIG_HOME: xdg, AI_SETUP_CONFIG: profile };
  const selected = async (args, environment) => {
    const output = await run(['route', ...args], { env: environment });
    assert.equal(output.code, 0, output.stderr);
    return JSON.parse(output.stdout).selected.id;
  };
  assert.equal(await selected(['--config', explicit], env), 'fixture/explicit');
  assert.equal(await selected([], env), 'fixture/standard');
  assert.equal(await selected([], { ...env, AI_SETUP_CONFIG: '' }), 'fixture/default');
});

test('connect launches the required policy in diagnostic mode before a task or models exist', async t => {
  const { base, root, profile } = await fixture(t);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [] }));
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  const marker = path.join(base, 'called');
  await writeFile(path.join(bin, 'omp'), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(marker)}, 'called\\n');if(process.argv.includes('--version')){console.log('omp/19.3.0');process.exit(0);}console.log(JSON.stringify({args:process.argv.slice(2),config:process.env.AI_SETUP_CONFIG,connectOnly:process.env.AI_SETUP_CONNECT_ONLY}));\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const preview = await run(['connect', root, '--config', profile, '--dry-run'], { env });
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).inferenceAllowed, false);
  await assert.rejects(access(marker), { code: 'ENOENT' });
  const connected = await run(['connect', root, '--config', profile], { env });
  assert.equal(connected.code, 0, connected.stderr);
  const invocation = JSON.parse(connected.stdout);
  assert.equal(invocation.args[0], '--trusted-extension');
  assert.deepEqual(invocation.args.slice(2), ['--no-skills', '--tools', 'read', '--no-title']);
  assert.equal(invocation.connectOnly, '1');
  assert.equal(invocation.config, profile);
  await assert.rejects(access(path.join(root, 'AGENTS.md')), { code: 'ENOENT' });
  assert.equal((await run(['start', root, '--config', profile, '--dry-run'])).code, 2);
});

test('doctor separates an installed runtime, an empty profile and a project without an active task', async t => {
  const { base, root, profile } = await fixture(t);
  await run(['init', root]);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [] }));
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'omp'), `#!${process.execPath}\nconsole.log('omp/19.3.0');\n`, { mode: 0o755 });
  await writeFile(path.join(bin, 'bun'), `#!${process.execPath}\nconsole.log('1.4.4');\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const result = await run(['doctor', root, '--config', profile], { env });
  assert.equal(result.code, 2);
  const status = JSON.parse(result.stdout);
  assert.equal(status.installation.status, 'ready');
  assert.equal(status.profile.status, 'needs_models');
  assert.equal(status.project.status, 'ready');
  assert.equal(status.task.status, 'needs_task');
  assert.ok(status.nextActions.some(action => action.args?.[0] === 'connect'));
  await writeFile(path.join(bin, 'omp'), `#!${process.execPath}\nconsole.log('omp/19.2.0');\n`, { mode: 0o755 });
  const incompatible = JSON.parse((await run(['doctor', root, '--config', profile], { env })).stdout);
  assert.equal(incompatible.installation.status, 'needs_setup');
  assert.equal(incompatible.installation.omp.supported, false);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [], omp: { trustedExtensions: [path.join(base, 'missing-observer.ts')] } }));
  const missingObserver = JSON.parse((await run(['doctor', root, '--config', profile], { env })).stdout);
  assert.equal(missingObserver.profile.status, 'invalid');
  assert.equal(missingObserver.profile.valid, false);
});

test('attach previews an existing project without changes, then applies the non-destructive binding', async t => {
  const { root } = await fixture(t);
  const rules = '# Existing repository rules\n';
  const ownBacklog = '# Our backlog\n\n- Existing feature\n';
  await writeFile(path.join(root, 'AGENTS.md'), rules);
  await writeFile(path.join(root, 'BACKLOG.md'), ownBacklog);
  const preview = await run(['attach', root]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).mode, 'preview');
  await assert.rejects(access(path.join(root, '.ai-setup')), { code: 'ENOENT' });
  const applied = await run(['attach', root, '--apply']);
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).mode, 'apply');
  assert.equal(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), rules);
  assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), ownBacklog);
  assert.equal((await run(['attach', root, '--apply'])).code, 0);
});

test('version and portable agent guide are available without a configured profile', async () => {
  const version = await run(['--version']);
  assert.equal(version.code, 0, version.stderr);
  assert.equal(version.stdout.trim(), 'ai-setup/0.2.1');
  const location = await run(['guide', '--path']);
  assert.equal(location.code, 0, location.stderr);
  assert.ok(path.isAbsolute(location.stdout.trim()));
  const guide = await run(['guide']);
  assert.equal(guide.code, 0, guide.stderr);
  assert.equal(guide.stdout, await readFile(location.stdout.trim(), 'utf8'));
  assert.match(guide.stdout, /name: ai-setup/u);
});
