import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { initProject } from '../src/project.mjs';
import { RECOVERY_PROMPT } from '../src/restart-args.mjs';
import { readState } from '../src/state.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const projectModule = new URL('../src/project.mjs', import.meta.url).href;
const stateModule = new URL('../src/state.mjs', import.meta.url).href;
const configModule = new URL('../src/config.mjs', import.meta.url).href;
const journalModule = new URL('../src/operation-journal.mjs', import.meta.url).href;
const model = {
  id: 'fixture/standard', provider: 'fixture', modelId: 'standard', accountId: 'fixture',
  poolId: 'fixture', tier: 'standard', capabilities: ['code', 'tools'], billing: 'subscription', enabled: true,
};
const backlog = '# Backlog\n\n## Сейчас\n\n### CLI-1 — Test\n\nA bounded test.\n\n## Далее\n\n## Идеи\n\n## Готово\n';

async function fixture(t) {
  const base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-cli-restart-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'project');
  const bin = path.join(base, 'bin');
  const stateDir = path.join(base, 'state');
  const trace = path.join(base, 'trace.jsonl');
  const validation = path.join(base, 'validation.jsonl');
  const sessionPath = path.join(base, 'session.jsonl');
  const profile = path.join(base, 'profile.json');
  await mkdir(root);
  await mkdir(bin);
  await exec('git', ['init', '-q', root]);
  await initProject(root);
  await writeFile(path.join(root, 'BACKLOG.md'), backlog);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [model] }));
  const fake = `#!${process.execPath}
const fs = require('node:fs');
const assert = require('node:assert/strict');
if (process.argv.includes('--version')) {
  if (process.env.TEST_SCENARIO === 'cancel-between') {
    if (fs.existsSync(process.env.TEST_VERSION_SEEN)) {
      fs.writeFileSync(process.env.TEST_READY, 'ready');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
    } else {
      fs.writeFileSync(process.env.TEST_VERSION_SEEN, 'seen');
    }
  }
  console.log('omp/19.3.0');
  process.exit(0);
}
(async () => {
  const args = process.argv.slice(2);
  const scenario = process.env.TEST_SCENARIO;
  const chain = ['chain-success', 'chain-limit', 'chain-normal', 'chain-conflict', 'chain-profile', 'cancel-between'].includes(scenario);
  const recovery = process.env.AI_SETUP_RECOVERY || '';
  let piped;
  if (scenario === 'piped-restore') {
    piped = '';
    process.stdin.setEncoding('utf8');
    for await (const chunk of process.stdin) piped += chunk;
  }
  fs.appendFileSync(process.env.TEST_TRACE, JSON.stringify({ pid:process.pid, args, recovery,
    mode: JSON.parse(process.env.AI_SETUP_REQUEST_MODE), websockets: process.env.PI_CODEX_WEBSOCKET, rpc: process.env.AI_SETUP_LIVE_RPC,
    journal:process.env.AI_SETUP_JOURNAL ?? null, ...(piped === undefined ? {} : { piped }) }) + '\\n');
  if (recovery) {
    if (process.env.TEST_SCENARIO === 'twice') process.kill(process.pid, 'SIGKILL');
    if (chain) {
      const { loadProjectContext } = await import(${JSON.stringify(projectModule)});
      const { resumeProject, readState } = await import(${JSON.stringify(stateModule)});
      const { loadConfig } = await import(${JSON.stringify(configModule)});
      const { OperationJournal } = await import(${JSON.stringify(journalModule)});
      const root = process.cwd();
      const context = await loadProjectContext(root);
      const config = await loadConfig(process.env.AI_SETUP_CONFIG);
      const ownerId = 'cli-restart-test-session';
      const taskId = context.active.id;
      const sessionPath = process.env.TEST_SESSION;
      const details = { root, ownerId, taskId, policyRevision:config.revision, stage:'implement', sessionPath, context };
      const ticket = JSON.parse(recovery);
      const recorder = new OperationJournal(process.env.AI_SETUP_JOURNAL);
      await recorder.restore(details, ticket);
      await resumeProject({ project:root, taskId, ownerId, policyRevision:config.revision,
        expectedRevision:ticket.revision, reconciled:true, operationJournal:process.env.AI_SETUP_JOURNAL });
      const saved = (await readState()).projects[root];
      assert.equal(saved.pid, process.pid);
      assert.equal(saved.operationJournal, process.env.AI_SETUP_JOURNAL);
      assert.equal(saved.sessionPath, sessionPath);
      assert.equal(saved.stage, 'implement');
      const generation = fs.readFileSync(process.env.TEST_TRACE, 'utf8').trim().split('\\n').length - 1;
      const paths = ['inventory.json', ...Array.from({ length:generation-1 }, (_,i) => 'step-' + (i+1) + '.txt')];
      for (const [i,file] of paths.entries()) {
        await assert.rejects(recorder.begin({ toolName:'write', toolCallId:'repeat-' + i,
          input:{ path:file, content:'must not overwrite' } }, { actor:'coordinator' }), /Already applied/);
      }
      const snapshot = file => {
        const stat = fs.statSync(file, { bigint:true });
        return { inode:String(stat.ino), size:String(stat.size), mtime:String(stat.mtimeNs),
          ctime:String(stat.ctimeNs), bytes:fs.readFileSync(file, 'utf8') };
      };
      const preserved = snapshot('inventory.json');
      assert.deepEqual(preserved, JSON.parse(fs.readFileSync(process.env.TEST_SNAPSHOT, 'utf8')));
      fs.appendFileSync(process.env.TEST_VALIDATION, JSON.stringify({ generation, pid:process.pid, paths, preserved }) + '\\n');
      if (scenario === 'chain-normal') process.exit(17);
      const file = 'step-' + generation + '.txt';
      const event = { toolName:'write', toolCallId:'step-' + generation, input:{ path:file, content:'applied once\\n' } };
      await recorder.begin(event, { actor:'coordinator' });
      fs.writeFileSync(file, event.input.content);
      await recorder.settle({ ...event, isError:false }, 'coordinator');
      if (scenario === 'chain-conflict') fs.writeFileSync('inventory.json', '49');
      if (scenario === 'chain-profile') fs.appendFileSync(process.env.AI_SETUP_CONFIG, ' ');
      if (scenario === 'chain-success' && generation === 2) process.exit(0);
      process.kill(process.pid, 'SIGKILL');
    }
    process.exit(0);
  }
  if (process.env.TEST_SCENARIO === 'normal-error') process.exit(17);
  if (process.env.TEST_SCENARIO === 'clean') process.exit(0);
  if (chain || ['admitted', 'twice', 'mutate-input', 'target-signal', 'applied', 'conflict', 'piped-restore'].includes(scenario)) {
    const root = process.cwd();
    const { loadProjectContext } = await import(${JSON.stringify(projectModule)});
    const { claimProject, transitionProject } = await import(${JSON.stringify(stateModule)});
    const { loadConfig } = await import(${JSON.stringify(configModule)});
    const { OperationJournal } = await import(${JSON.stringify(journalModule)});
    const context = await loadProjectContext(root);
    const config = await loadConfig(process.env.AI_SETUP_CONFIG);
    const ownerId = 'cli-restart-test-session';
    const sessionPath = process.env.TEST_SESSION;
    const taskId = context.active.id;
    fs.writeFileSync(sessionPath, JSON.stringify({ type:'session', id:ownerId, cwd:root }) + '\\n', {mode:0o600});
    const details = { project:root, taskId, ownerId, policyRevision:config.revision };
    await claimProject(details);
    await transitionProject({ ...details, status:'running', stage:'implement', sessionPath, operationJournal:process.env.AI_SETUP_JOURNAL });
    const recorder = new OperationJournal(process.env.AI_SETUP_JOURNAL);
    await recorder.admit({ root, taskId, ownerId, sessionPath, stage:'implement',
      policyRevision:config.revision, context });
    if (chain) {
      fs.writeFileSync('inventory.json', '41');
      const event = { toolName:'write', toolCallId:'shipment', input:{ path:'inventory.json', content:'48' } };
      await recorder.begin(event, { actor:'coordinator' });
      fs.writeFileSync('inventory.json', event.input.content);
      await recorder.settle({ ...event, isError:false }, 'coordinator');
      const stat = fs.statSync('inventory.json', { bigint:true });
      fs.writeFileSync(process.env.TEST_SNAPSHOT, JSON.stringify({ inode:String(stat.ino), size:String(stat.size),
        mtime:String(stat.mtimeNs), ctime:String(stat.ctimeNs), bytes:fs.readFileSync('inventory.json', 'utf8') }));
    }
    if (['applied', 'conflict'].includes(process.env.TEST_SCENARIO)) {
      fs.writeFileSync('inventory.json', '41');
      await recorder.begin({ toolName:'write', toolCallId:'shipment', input:{ path:'inventory.json', content:'48' } },
        { actor:'coordinator' });
      fs.writeFileSync('inventory.json', process.env.TEST_SCENARIO === 'applied' ? '48' : '49');
    }
    if (process.env.TEST_SCENARIO === 'mutate-input') fs.appendFileSync(process.env.TEST_TARGET, ' ');
    if (process.env.TEST_SCENARIO === 'target-signal') {
      process.on('SIGTERM', () => process.kill(process.pid, 'SIGKILL'));
      fs.writeFileSync(process.env.TEST_READY, 'ready');
      setInterval(() => {}, 1000);
      return;
    }
  }
  process.kill(process.pid, 'SIGKILL');
})().catch(error => { console.error(error.stack); process.exit(2); });
`;
  await writeFile(path.join(bin, 'omp'), fake, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, AI_SETUP_STATE_DIR: stateDir,
    TEST_TRACE: trace, TEST_SESSION: sessionPath, AI_SETUP_JOURNAL: 'inherited-should-not-pass',
    AI_SETUP_RECOVERY: 'inherited-should-not-pass', TEST_VALIDATION: validation, TEST_SNAPSHOT: path.join(base, 'snapshot.json') };
  const args = ['start', root, '--config', profile, '--stage', 'implement'];
  return { base, root, stateDir, trace, validation, sessionPath, env, args };
}

async function run(args, env) {
  try {
    return { code: 0, ...await exec(process.execPath, [cli, ...args], { env, timeout: 20_000, maxBuffer: 1024 * 1024 }) };
  } catch (error) {
    if (typeof error.code !== 'number') throw error;
    return { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
}

async function traceRows(file) {
  return (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
}

test('a crashed owned OMP restarts the same session once after journal inspection', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const original = 'ORIGINAL REQUEST MUST NOT BE REPLAYED';
  const result = await run([...f.args, '--', '--mode', 'json', '--print', '--thinking=low', '--service-tier', 'none', '--', original],
    { ...f.env, TEST_SCENARIO: 'admitted', AI_SETUP_REQUEST_MODE: '{"reasoningEffort":"high"}', PI_CODEX_WEBSOCKET: '1' });
  assert.equal(result.code, 0, result.stderr);
  const [first, second, ...unexpected] = await traceRows(f.trace);
  assert.equal(unexpected.length, 0);
  assert.equal(first.recovery, '');
  for (const attempt of [first, second]) {
    assert.deepEqual(attempt.mode, { reasoningEffort: 'low', serviceTier: 'none' });
    assert.equal(attempt.websockets, '0');
    assert.equal(attempt.rpc, '0');
    assert.ok(attempt.args.includes('--thinking=low'));
    assert.equal(attempt.args[attempt.args.indexOf('--service-tier') + 1], 'none');
  }
  assert.ok(path.isAbsolute(first.journal));
  assert.notEqual(first.journal, f.env.AI_SETUP_JOURNAL);
  assert.equal(second.journal, first.journal);
  const recovery = JSON.parse(second.recovery);
  assert.equal(recovery.pid, first.pid);
  assert.ok(Number.isInteger(recovery.revision));
  assert.equal(second.args[second.args.indexOf('--resume') + 1], f.sessionPath);
  assert.ok(!second.args.includes(original));
  assert.equal(second.args.at(-1), RECOVERY_PROMPT);
  assert.equal(second.args.filter(arg => arg === RECOVERY_PROMPT).length, 1);
  assert.match(result.stderr, /Restarting the interrupted OMP session/u);
});

test('a piped continuation is never replayed through stdin during automatic recovery', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...f.args, '--', '--print', '--resume', '/old-session.jsonl'], {
      env: { ...f.env, TEST_SCENARIO: 'piped-restore' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end('continue the interrupted task\n');
  });
  assert.equal(result.code, 0, result.stderr);
  const [first, second, ...unexpected] = await traceRows(f.trace);
  assert.equal(unexpected.length, 0);
  assert.equal(first.piped, 'continue the interrupted task\n');
  assert.equal(second.piped, '');
  assert.equal(second.args.at(-1), RECOVERY_PROMPT);
  assert.ok(!second.args.includes(first.piped));
});

for (const scenario of ['applied', 'conflict']) {
  test(`launcher validates pending write before restarting (${scenario})`, { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    const result = await run(f.args, { ...f.env, TEST_SCENARIO: scenario });
    const rows = await traceRows(f.trace);
    const applied = scenario === 'applied';
    assert.equal(result.code, applied ? 0 : 137, result.stderr);
    assert.equal(rows.length, applied ? 2 : 1);
    assert.equal(await readFile(path.join(f.root, 'inventory.json'), 'utf8'), applied ? '48' : '49');
    // The launcher only inspects. The replacement OMP must verify the ticket
    // and append its own receipt, which this fake executable does not do.
    assert.equal((await traceRows(rows[0].journal)).at(-1).type, 'begin');
    if (applied) {
      const ticket = JSON.parse(rows[1].recovery);
      assert.equal(ticket.pid, rows[0].pid);
      assert.match(ticket.evidence, /^[0-9a-f]{64}$/u);
      assert.ok(rows[1].args.includes(f.sessionPath));
    }
  });
}

test('a crash before the replacement claims ownership is returned without another restart', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const result = await run(f.args, { ...f.env, TEST_SCENARIO: 'twice' });
  assert.equal(result.code, 137, result.stderr);
  const rows = await traceRows(f.trace);
  assert.equal(rows.length, 2);
  assert.equal(JSON.parse(rows[1].recovery).pid, rows[0].pid);
});

async function assertRecoveryChain(f, rows, generations, original) {
  assert.equal(rows.length, generations + 1);
  assert.equal(new Set(rows.map(row => row.pid)).size, rows.length);
  assert.ok(path.isAbsolute(rows[0].journal));
  assert.equal(rows[0].recovery, '');
  assert.ok(rows[0].args.includes(original));
  const validations = await traceRows(f.validation);
  assert.equal(validations.length, generations);
  const snapshot = JSON.parse(await readFile(f.env.TEST_SNAPSHOT, 'utf8'));
  assert.equal(snapshot.bytes, '48');
  for (let generation = 1; generation <= generations; generation++) {
    const row = rows[generation];
    assert.equal(row.journal, rows[0].journal);
    const ticket = JSON.parse(row.recovery);
    assert.deepEqual(Object.keys(ticket).sort(), ['evidence','pid','revision']);
    assert.equal(ticket.pid, rows[generation-1].pid);
    assert.ok(Number.isInteger(ticket.revision) && ticket.revision > 0);
    assert.match(ticket.evidence, /^[0-9a-f]{64}$/u);
    assert.equal(row.args[row.args.indexOf('--resume') + 1], f.sessionPath);
    assert.ok(!row.args.includes(original));
    assert.equal(row.args.at(-1), RECOVERY_PROMPT);
    assert.equal(row.args.filter(arg => arg === RECOVERY_PROMPT).length, 1);
    assert.deepEqual(validations[generation-1], {
      generation, pid:row.pid, paths:['inventory.json',
        ...Array.from({ length:generation-1 }, (_,i) => 'step-' + (i+1) + '.txt')], preserved:snapshot,
    });
  }
  const saved = (await readState(f.stateDir)).projects[f.root];
  assert.equal(saved.pid, rows.at(-1).pid);
  assert.equal(saved.sessionPath, f.sessionPath);
  assert.equal(saved.operationJournal, rows[0].journal);
  assert.equal(saved.stage, 'implement');
  const journal = await traceRows(rows[0].journal);
  assert.equal(journal.filter(row => row.type === 'recovery').length, generations);
  assert.deepEqual(journal.filter(row => row.type === 'recovery').map(row => row.pid), rows.slice(1).map(row => row.pid));
  return snapshot;
}

for (const [scenario, generations, code] of [
  ['chain-success', 2, 0],
  ['chain-limit', 3, 137],
  ['chain-normal', 1, 17],
  ['chain-conflict', 1, 137],
  ['chain-profile', 1, 137],
]) {
  test('sequential crash recovery checks ownership and retry boundaries (' + scenario + ')',
    { skip: process.platform === 'win32' }, async t => {
      const f = await fixture(t);
      const original = 'ORIGINAL REQUEST MUST NOT BE REPLAYED';
      const result = await run([...f.args, '--', '--mode', 'json', '--print', '--', original],
        { ...f.env, TEST_SCENARIO:scenario });
      assert.equal(result.code, code, result.stderr);
      const rows = await traceRows(f.trace);
      const snapshot = await assertRecoveryChain(f, rows, generations, original);
      if (scenario === 'chain-conflict') {
        assert.equal(await readFile(path.join(f.root, 'inventory.json'), 'utf8'), '49');
      } else {
        assert.equal(await readFile(path.join(f.root, 'inventory.json'), 'utf8'), snapshot.bytes);
        const { stat } = await import('node:fs/promises');
        const file = await stat(path.join(f.root, 'inventory.json'), { bigint:true });
        assert.deepEqual([String(file.ino), String(file.size), String(file.mtimeNs), String(file.ctimeNs)],
          [snapshot.inode, snapshot.size, snapshot.mtime, snapshot.ctime]);
      }
      for (let generation = 1; generation <= generations; generation++) {
        const step = path.join(f.root, 'step-' + generation + '.txt');
        if (scenario === 'chain-normal') await assert.rejects(access(step), { code:'ENOENT' });
        else assert.equal(await readFile(step, 'utf8'), 'applied once\n');
      }
      if (scenario === 'chain-conflict' || scenario === 'chain-profile') {
        assert.match(result.stderr, /Inspect the saved session and effects/u);
      }
    });
}

test('an unconfirmed crash keeps the failed exit and does not retry', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const result = await run(f.args, { ...f.env, TEST_SCENARIO: 'unconfirmed' });
  assert.equal(result.code, 137);
  assert.equal((await traceRows(f.trace)).length, 1);
  assert.match(result.stderr, /Inspect the saved session and effects/u);
  assert.ok(!result.stderr.includes(f.base));
});

test('a normal nonzero exit is not treated as a crash', async t => {
  const f = await fixture(t);
  const result = await run(f.args, { ...f.env, TEST_SCENARIO: 'normal-error' });
  assert.equal(result.code, 17);
  assert.equal((await traceRows(f.trace)).length, 1);
  assert.doesNotMatch(result.stderr, /Restarting/u);
});

test('a signal to the launcher prevents a restart even if its child then dies by SIGKILL', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const ready = path.join(f.base, 'ready');
  const child = spawn(process.execPath, [cli, ...f.args], {
    env: { ...f.env, TEST_SCENARIO: 'target-signal', TEST_READY: ready }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', data => { stderr += data; });
  child.stdout.resume();
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const finished = once(child, 'close');
  const deadline = Date.now() + 10_000;
  for (;;) {
    try { await access(ready); break; }
    catch (error) {
      if (error.code !== 'ENOENT' || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  child.kill('SIGTERM');
  const [code] = await finished;
  assert.equal(code, 143, stderr);
  assert.equal((await traceRows(f.trace)).length, 1);
  assert.doesNotMatch(stderr, /Restarting/u);
  const saved = (await readState(f.stateDir)).projects[f.root];
  assert.equal(saved.status, 'needs_reconcile');
  assert.equal(saved.stopIntent, 'cancelled');
  assert.equal(saved.interruptionSignal, 'SIGTERM');
  assert.equal(saved.drained, false);
});

for (const [signal, expectedCode, expectedIntent] of [
  ['SIGTERM', 143, 'cancelled'],
  ['SIGINT', 130, 'cancelled'],
  ['SIGHUP', 129, undefined],
]) {
  test(`${signal} during crash inspection retains the recorded effect and never starts a replacement`, { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    const ready = path.join(f.base, 'recovery-inspected');
    const versionSeen = path.join(f.base, 'version-seen');
    // The fake CLI has no native scanner. Even an isolated print launcher
    // must keep its cancellation unconfirmed if it cannot inspect descendants.
    if (signal === 'SIGTERM') f.args.push('--', '--print');
    const child = spawn(process.execPath, [cli, ...f.args], {
      env: { ...f.env, TEST_SCENARIO: 'cancel-between', TEST_READY: ready, TEST_VERSION_SEEN: versionSeen },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', data => { stderr += data; });
    child.stdout.resume();
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const finished = once(child, 'close');
    const deadline = Date.now() + 10_000;
    for (;;) {
      try { await access(ready); break; }
      catch (error) {
        if (error.code !== 'ENOENT' || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    child.kill(signal);
    const [code] = await finished;
    assert.equal(code, expectedCode, stderr);
    const [first, ...others] = await traceRows(f.trace);
    assert.equal(others.length, 0);
    const snapshot = JSON.parse(await readFile(f.env.TEST_SNAPSHOT, 'utf8'));
    const { stat } = await import('node:fs/promises');
    const file = await stat(path.join(f.root, 'inventory.json'), { bigint: true });
    assert.deepEqual([await readFile(path.join(f.root, 'inventory.json'), 'utf8'),
      String(file.ino), String(file.size), String(file.mtimeNs), String(file.ctimeNs)],
    [snapshot.bytes, snapshot.inode, snapshot.size, snapshot.mtime, snapshot.ctime]);
    const saved = (await readState(f.stateDir)).projects[f.root];
    assert.equal(saved.status, 'needs_reconcile');
    assert.equal(saved.stopIntent, expectedIntent);
    assert.equal(saved.interruptionSignal, signal);
    assert.equal(saved.drained, false);
    assert.equal(saved.pid, first.pid);
    assert.equal(saved.operationJournal, first.journal);
    assert.equal((await traceRows(first.journal)).filter(row => row.type === 'recovery').length, 0);
    assert.doesNotMatch(stderr, /Restarting/u);
    assert.match(stderr, /Interruption recorded/u);
  });
}

for (const kind of ['profile', 'native-config', 'extension', 'executor']) {
  test(`changed ${kind} blocks an automatic restart`, { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    let target;
    let extra = [];
    if (kind === 'profile') target = path.join(f.base, 'profile.json');
    if (kind === 'native-config') {
      target = path.join(f.base, 'settings.json');
      await writeFile(target, '{}');
      extra = ['--', '--config', target];
    }
    if (kind === 'extension') {
      target = path.join(f.base, 'observer.ts');
      await writeFile(target, 'export default function () {}');
      await writeFile(path.join(f.base, 'profile.json'), JSON.stringify({ schemaVersion: 1, models: [model],
        omp: { trustedExtensions: [target] } }));
    }
    if (kind === 'executor') target = path.join(f.base, 'bin', 'omp');
    const result = await run([...f.args, ...extra], { ...f.env, TEST_SCENARIO: 'mutate-input', TEST_TARGET: target });
    assert.equal(result.code, 137, result.stderr);
    assert.equal((await traceRows(f.trace)).length, 1);
    assert.match(result.stderr, /Inspect the saved session and effects/u);
  });
}

for (const [label, extra] of [
  ['explicit opt-out', ['--no-auto-recover']],
  ['RPC mode', ['--', '--mode', 'rpc']],
  ['an unsupported forwarded option', ['--', '--fixture-option']],
]) {
  test(`${label} leaves a crash to the caller and removes inherited recovery variables`, { skip: process.platform === 'win32' }, async t => {
    const f = await fixture(t);
    const result = await run([...f.args, ...extra], { ...f.env, TEST_SCENARIO: 'unconfirmed',
      AI_SETUP_LIVE_RPC: label === 'RPC mode' ? '0' : '1' });
    assert.equal(result.code, 137, result.stderr);
    const [row, ...unexpected] = await traceRows(f.trace);
    assert.equal(unexpected.length, 0);
    assert.equal(row.journal, null);
    assert.equal(row.recovery, '');
    assert.equal(row.rpc, label === 'RPC mode' ? '1' : '0');
    await assert.rejects(access(f.stateDir), { code: 'ENOENT' });
  });
}

test('a bundled OMP executable larger than 8 MiB still participates in automatic recovery', { skip: process.platform === 'win32' }, async t => {
  const f = await fixture(t);
  const executable = path.join(f.base, 'bin', 'omp');
  const source = await readFile(executable, 'utf8');
  await writeFile(executable, source + '\n//' + ' '.repeat(8 * 1024 * 1024));
  const result = await run(f.args, { ...f.env, TEST_SCENARIO: 'admitted' });
  assert.equal(result.code, 0, result.stderr);
  assert.equal((await traceRows(f.trace)).length, 2);
});
