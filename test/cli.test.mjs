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
  // Live launcher tests use an isolated runtime, never the developer's
  // journals or ownership records.
  const previousStateDir = process.env.AI_SETUP_STATE_DIR;
  process.env.AI_SETUP_STATE_DIR = path.join(base, 'state');
  t.after(() => {
    if (previousStateDir === undefined) delete process.env.AI_SETUP_STATE_DIR;
    else process.env.AI_SETUP_STATE_DIR = previousStateDir;
  });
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

test('work planning exposes quality requirements and uses the same policy in route and start', async t => {
  const { root, base, profile } = await fixture(t);
  await activeProject(root);
  const planned = await run(['plan', '--config', profile, '--work', 'feature']);
  assert.equal(planned.code, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.mode, 'dry-run');
  assert.equal(plan.reviewRequired, true);
  assert.equal(plan.reserve.quantity, null);
  assert.equal(plan.stages.implement.selected.id, model.id);
  assert.equal(plan.stages.review.status, 'blocked');
  assert.ok(!planned.stdout.includes('private-fixture-account'));
  const quick = await run(['start', root, '--config', profile, '--work', 'quick', '--dry-run']);
  assert.equal(quick.code, 0, quick.stderr);
  assert.equal(JSON.parse(quick.stdout).workAssessment.type, 'routine');
  const high = await run(['route', '--config', profile, '--work', 'high-risk', '--stage', 'routine']);
  assert.equal(high.code, 2);
  assert.equal(JSON.parse(high.stdout).selected, null);
  const assessment = path.join(base, 'work.json');
  await writeFile(assessment, JSON.stringify({ type: 'routine', complexity: 'low', risk: 'low', uncertainty: 'low', minContextTokens: 64000 }));
  const custom = await run(['route', '--config', profile, '--assessment', assessment, '--stage', 'routine']);
  assert.equal(custom.code, 2, 'Unknown context cannot satisfy an explicit context requirement');
  assert.equal((await run(['plan', '--config', profile, '--work', 'quick', '--assessment', assessment])).code, 2);
  assert.equal((await run(['plan', '--config', profile, '--work', 'constructor'])).code, 2);
});

test('startup guard is the last config overlay and remains before forwarded message delimiters', async t => {
  const { root, base, profile } = await fixture(t);
  await activeProject(root);
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  const userConfig = path.join(base, 'user.json');
  const bytes = JSON.stringify({ modelRoles: { smol: 'unsafe/model', tiny: 'unsafe/model', judge: 'unsafe/model' },
    retry: { fallbackChains: { judge: ['unsafe/fallback'] } } });
  await writeFile(userConfig, bytes);
  await writeFile(path.join(bin, 'omp'), `#!${process.execPath}\nif(process.argv.includes('--version')){console.log('omp/19.3.0');process.exit(0);}console.log(JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o755 });
  const result = await run(['start', root, '--config', profile, '--stage', 'implement', '--', '--config', userConfig, '--', '--preset', 'literal task text'], {
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
  });
  assert.equal(result.code, 0, result.stderr);
  const args = JSON.parse(result.stdout);
  const separator = args.indexOf('--');
  assert.deepEqual(args.slice(separator), ['--', '--preset', 'literal task text']);
  assert.equal(args[args.indexOf('--config') + 1], userConfig);
  const guarded = args[args.lastIndexOf('--config') + 1];
  assert.notEqual(guarded, userConfig);
  assert.ok(args.lastIndexOf('--config') < separator);
  assert.equal(await readFile(userConfig, 'utf8'), bytes);
  await assert.rejects(access(guarded), { code: 'ENOENT' });
});

test('work plan displays the applied explicit quality and context constraints', async t => {
  const { profile } = await fixture(t);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [], stages: {
    plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools', 'vision'], minContextTokens: 128000 },
  } }));
  const result = await run(['plan', '--config', profile, '--work', 'quick']);
  assert.equal(result.code, 0, result.stderr);
  const stage = JSON.parse(result.stdout).stages.plan;
  assert.equal(stage.minTier, 'strong');
  assert.equal(stage.maxTier, 'strong');
  assert.deepEqual(stage.requiredCapabilities, ['code', 'tools', 'vision']);
  assert.equal(stage.minContextTokens, 128000);
  assert.ok(stage.rationale.some(reason => reason.includes('Explicit profile')));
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
  const fake = `#!${process.execPath}\nif(process.argv.includes('--version')){console.log('omp/19.3.0');process.exit(0);} const args=process.argv.slice(2);const overlay=args[args.lastIndexOf('--config')+1];process.stdout.write(JSON.stringify({args,cwd:process.cwd(),config:process.env.AI_SETUP_CONFIG,stage:process.env.AI_SETUP_STAGE,connectOnly:process.env.AI_SETUP_CONNECT_ONLY,work:process.env.AI_SETUP_WORK_ASSESSMENT,smol:process.env.PI_SMOL_MODEL,guard:JSON.parse(require('node:fs').readFileSync(overlay,'utf8')),mode:require('node:fs').statSync(overlay).mode & 511}));\n`;
  await writeFile(path.join(bin, 'omp'), fake, { mode: 0o755 });
  const launched = await run(['start', root, '--config', profile, '--stage', 'implement', '--work', 'feature', '--', '--fixture-flag'], { env: { ...process.env, AI_SETUP_CONNECT_ONLY: '1', PI_SMOL_MODEL: 'unsafe/model', PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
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
  assert.equal(invocation.smol, 'default');
  assert.equal(JSON.parse(invocation.work).risk, 'medium');
  assert.deepEqual(invocation.guard, { modelRoles: { smol: 'default', tiny: 'default', judge: 'default' },
    retry: { fallbackChains: { smol: [], tiny: [], judge: [] } } });
  assert.equal(invocation.mode, 0o600);
  assert.equal(invocation.args[4], '--omp-profile-boundary');
  assert.equal(invocation.args[5], '--config');
  assert.deepEqual(invocation.args.slice(7), ['--smol', 'default']);
  await assert.rejects(access(invocation.args[6]), { code: 'ENOENT' });
  assert.ok(!invocation.args.includes('--max-cost'));
});

test('standard intake is limited to a fresh discussion and respects explicit task and profile floors', async t => {
  const { root, profile } = await fixture(t);
  await run(['init', root]);
  const preview = (...args) => run(['start', root, '--config', profile, '--dry-run', ...args]);
  const intake = await preview();
  assert.equal(intake.code, 0, intake.stdout);
  const status = JSON.parse(intake.stdout);
  assert.equal(status.stageRequirements.minTier, 'standard');
  assert.equal(status.stageRequirements.fallbackTier, 'strong');
  assert.equal(status.workAssessment, undefined);
  const risk = await preview('--work', 'high-risk');
  assert.equal(risk.code, 2);
  assert.equal(JSON.parse(risk.stdout).stageRequirements.minTier, 'strong');
  assert.equal((await run(['route', '--stage', 'plan', '--config', profile])).code, 2, 'Standalone route has no discussion context');

  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [model],
    stages: { plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] } } }));
  assert.equal((await preview()).code, 2);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [model] }));
  await writeFile(path.join(root, 'BACKLOG.md'), backlog);
  const active = await preview();
  assert.equal(active.code, 2);
  assert.equal(JSON.parse(active.stdout).stageRequirements.minTier, 'strong');
  assert.equal((await preview('--work', 'feature')).code, 0);
});

test('start opens discussion without a prepared task while implementation and checks still need one', async t => {
  const { root, base, profile } = await fixture(t);
  await run(['init', root]);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [{ ...model, id: 'fixture/planner', modelId: 'planner', tier: 'strong' }] }));
  const before = await readFile(path.join(root, 'BACKLOG.md'), 'utf8');
  const dry = await run(['start', root, '--config', profile, '--dry-run']);
  assert.equal(dry.code, 0, dry.stderr);
  const status = JSON.parse(dry.stdout);
  assert.equal(status.status, 'launch_ready');
  assert.equal(status.workMode, 'intake');
  assert.equal(status.taskId, null);
  assert.equal(status.stage, 'plan');
  assert.equal(status.workAssessment, undefined, 'The coordinator classifies the request after reading the conversation');
  assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), before, 'Starting discussion does not invent a task');

  const rejected = await run(['start', root, '--config', profile, '--stage', 'implement', '--dry-run']);
  assert.equal(rejected.code, 2);
  assert.match(rejected.stderr, /records and activates/u);
  const marker = path.join(base, 'check-ran');
  const checked = await run(['check', root, '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected')`]);
  assert.equal(checked.code, 2);
  await assert.rejects(access(marker), { code: 'ENOENT' });

  const bin = path.join(base, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'omp'), `#!${process.execPath}\nif(process.argv.includes('--version')){console.log('omp/19.3.0');process.exit(0);}console.log(JSON.stringify({stage:process.env.AI_SETUP_STAGE,work:process.env.AI_SETUP_WORK_ASSESSMENT,connectOnly:process.env.AI_SETUP_CONNECT_ONLY}));\n`, { mode: 0o755 });
  const live = await run(['start', root, '--config', profile], { env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` } });
  assert.equal(live.code, 0, live.stderr);
  assert.deepEqual(JSON.parse(live.stdout), { stage: 'plan', work: '', connectOnly: '0' });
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
  for (const args of [['--preset', 'unsafe'], ['--preset=unsafe'], ['--smol', 'unsafe/model'], ['--smol=unsafe/model']]) {
    const result = await run(['start', root, '--config', profile, '--stage', 'implement', '--dry-run', '--', ...args]);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /startup helper guard/u);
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
  assert.equal(state.dispatcher, 'inspection_only');
  assert.deepEqual(state.recoveryCandidates, []);
});

test('supervision validates print flags, passes the prompt once and keeps runner failure separate from a crash',
  { skip: process.platform === 'win32' }, async t => {
    const { root, base, profile } = await fixture(t);
    await activeProject(root);
    const bin = path.join(base, 'bin');
    await mkdir(bin);
    const marker = path.join(base, 'calls');
    const state = new URL('../src/state.mjs', import.meta.url).href;
    await writeFile(path.join(bin, 'omp'), `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('omp/19.3.0'); process.exit(0); }
(async () => {
  const { claimProject, transitionProject } = await import('${state}');
  const fs = require('node:fs');
  const owner = { project:process.cwd(), ownerId:'owner', taskId:'DEMO-01', policyRevision:'test' };
  await claimProject(owner);
  await transitionProject({ ...owner, status:'running', operationJournal:process.env.AI_SETUP_JOURNAL });
  fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ message:process.argv.at(-1), journal:process.env.AI_SETUP_JOURNAL,
    supervised:process.env.AI_SETUP_SUPERVISED, recovery:process.env.AI_SETUP_RECOVERY }) + '\\n');
  process.exitCode = 17;
})();\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
    const start = ['start', root, '--config', profile, '--stage', 'implement', '--work', 'quick', '--supervise'];
    const options = ['--', '--print', '--thinking', 'low', '--', 'private instruction'];
    for (const extra of [['--no-auto-recover', ...options], ['--poll-seconds', '4', ...options],
      ['--', '--mode', 'rpc'], ['--', '--print', '--no-session']]) {
      const rejected = await run([...start, ...extra], { env });
      assert.equal(rejected.code, 2, rejected.stderr);
    }
    await assert.rejects(access(marker), { code: 'ENOENT' });
    const outcome = await run([...start, ...options], { env });
    assert.equal(outcome.code, 17, outcome.stderr);
    const invocation = JSON.parse(await readFile(marker, 'utf8'));
    assert.equal(invocation.message, 'private instruction');
    assert.equal(invocation.supervised, undefined);
    assert.equal(invocation.recovery, '');
    assert.doesNotMatch(await readFile(invocation.journal + '.launch', 'utf8'), /private instruction/);
    await access(invocation.journal + '.stop');
    assert.equal((await run(['watch', root, '--cancel'], { env })).code, 2);
    assert.equal((await run(['watch', root, '--pause', '--cancel', '--revision', '1'], { env })).code, 2);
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
  assert.ok(!JSON.parse(second.stdout).nextActions.some(action => action.args?.[0] === 'connect'));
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
  assert.deepEqual(invocation.args.slice(2, 8), ['--no-skills', '--tools', 'read', '--no-title', '--omp-profile-boundary', '--config']);
  assert.deepEqual(invocation.args.slice(9), ['--smol', 'default']);
  await assert.rejects(access(invocation.args[8]), { code: 'ENOENT' });
  assert.equal(invocation.connectOnly, '1');
  assert.equal(invocation.config, profile);
  await assert.rejects(access(path.join(root, 'AGENTS.md')), { code: 'ENOENT' });
  assert.equal((await run(['start', root, '--config', profile, '--dry-run'])).code, 2);
});

async function doctorFixture(t) {
  const { base, root, profile } = await fixture(t);
  await run(['init', root]);
  const bin = path.join(base, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'omp'), `#!${process.execPath}\nconsole.log('omp/19.3.0');\n`, { mode: 0o755 });
  await writeFile(path.join(bin, 'bun'), `#!${process.execPath}\nconsole.log('1.4.4');\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  return { base, root, profile, bin, env };
}

test('doctor checks discussion and unclassified active work separately on a standard-only profile', async t => {
  const { root, profile, env } = await doctorFixture(t);
  const doctor = () => run(['doctor', root, '--config', profile], { env });
  const discussion = await doctor();
  assert.equal(discussion.code, 0, discussion.stdout);
  const result = JSON.parse(discussion.stdout);
  assert.equal(result.status, 'ready_for_discussion');
  assert.equal(result.profile.intakeModelAvailable, true);
  assert.equal(result.profile.planModelAvailable, false);
  assert.ok(!result.nextActions.some(action => action.args?.[0] === 'connect'));
  assert.deepEqual(result.nextActions.find(action => action.args?.[0] === 'start').args, ['start', root, '--config', profile]);
  await writeFile(path.join(root, 'BACKLOG.md'), backlog);
  const active = await doctor();
  assert.equal(active.code, 2);
  assert.equal(JSON.parse(active.stdout).status, 'needs_setup');
  assert.ok(JSON.parse(active.stdout).nextActions.some(action => action.args?.[0] === 'connect'));
});

test('doctor separates an installed runtime, an empty profile and a project without an active task', async t => {
  const { base, root, profile, bin, env } = await doctorFixture(t);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [] }));
  const result = await run(['doctor', root, '--config', profile], { env });
  assert.equal(result.code, 2);
  const status = JSON.parse(result.stdout);
  assert.equal(status.installation.status, 'ready');
  assert.equal(status.profile.status, 'needs_models');
  assert.equal(status.project.status, 'ready');
  assert.deepEqual(status.project.requiredChecks, []);
  assert.ok(status.limitations.some(message => message.includes('requiredChecks')));
  assert.equal(status.task.status, 'not_selected');
  assert.ok(status.nextActions.some(action => action.args?.[0] === 'connect'));
  assert.ok(!status.nextActions.some(action => action.args?.[0] === 'start'));
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [{ ...model, id: 'fixture/strong', modelId: 'strong', tier: 'strong' }] }));
  const discussion = await run(['doctor', root, '--config', profile], { env });
  assert.equal(discussion.code, 0, discussion.stderr);
  assert.equal(JSON.parse(discussion.stdout).status, 'ready_for_discussion');
  assert.equal(JSON.parse(discussion.stdout).task.activeTaskId, null);
  assert.ok(JSON.parse(discussion.stdout).nextActions.some(action => action.args?.[0] === 'start'));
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
  const packageVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
  assert.equal(version.stdout.trim(), `ai-setup/${packageVersion}`);
  const location = await run(['guide', '--path']);
  assert.equal(location.code, 0, location.stderr);
  assert.ok(path.isAbsolute(location.stdout.trim()));
  const guide = await run(['guide']);
  assert.equal(guide.code, 0, guide.stderr);
  assert.equal(guide.stdout, await readFile(location.stdout.trim(), 'utf8'));
  assert.match(guide.stdout, /name: ai-setup/u);
});

test('attach previews and pins repeated project checks without running them or replacing an existing binding', async t => {
  const { root } = await fixture(t);
  const checks = ['bash check.sh', 'git diff --check'];
  const args = ['attach', root, '--require-check', checks[0], '--require-check=' + checks[1]];
  const descriptor = path.join(root, '.ai-setup', 'project.json');
  await writeFile(path.join(root, 'check.sh'), 'touch unexpected\n');
  const preview = await run(args, { cwd: root });
  assert.equal(preview.code, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).requiredChecks, checks);
  await assert.rejects(access(descriptor), { code: 'ENOENT' });
  const created = await run([...args, '--apply'], { cwd: root });
  assert.equal(created.code, 0, created.stderr);
  const before = await readFile(descriptor, 'utf8');
  assert.deepEqual(JSON.parse(before).requiredChecks, checks);
  const context = await run(['context', root]);
  assert.match(context.stdout, /bash check\.sh/);
  const conflict = await run(['attach', root, '--require-check', 'other', '--apply']);
  assert.equal(conflict.code, 2);
  assert.match(conflict.stderr, /requiredChecks/);
  assert.equal(await readFile(descriptor, 'utf8'), before);
  await assert.rejects(access(path.join(root, 'unexpected')), { code: 'ENOENT' });
});

test('attach rejects multi-line checks without repeating the supplied command', async t => {
  const { root } = await fixture(t);
  const result = await run(['attach', root, '--require-check=invalid\nexample', '--apply']);
  assert.equal(result.code, 2);
  assert.doesNotMatch(result.stderr, /example/);
  await assert.rejects(access(path.join(root, '.ai-setup')), { code: 'ENOENT' });
});
