import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, mkdir, realpath, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { validateConfig } from '../src/config.mjs';
import { createDispatcher, inspectQueue } from '../src/dispatch.mjs';
import { claimProject, readState, setPriority } from '../src/state.mjs';

const model = { provider: 'openai-codex', accountId: 'private-test-alias', poolId: 'a', id: 'openai-codex/test',
  modelId: 'test', quotaScope: 'plan', billing: 'subscription', enabled: true, tier: 'standard', capabilities: ['code', 'tools'] };
const config = validateConfig({ schemaVersion: 1, models: [model], routing: { allowUnknown: false, maxConcurrentRequestsPerPool: 1 } });
const report = (time = Date.now(), balance = 0.6) => {
  const observedAt = new Date(time).toISOString();
  return { quotas: [{ poolId: 'a', source: 'omp:openai-codex', observedAt, planKey: 'a'.repeat(64),
    windows: [{ id: 'primary', remainingFraction: balance }, { id: 'secondary', remainingFraction: 0.5 }] }],
    billingEvidence: [{ poolId: 'a', source: 'omp:openai-codex', subscription: true, observedAt }] };
};
async function setup(t, overrides = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'dispatch-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, ['src/cli.mjs', ...args, '--directory', directory]));
  const create = () => createDispatcher({ directory, pollMs: 8, timeoutMs: 5000, ...overrides });
  const a = join(directory, 'a'), b = join(directory, 'b');
  for (const project of [a, b]) await mkdir(project);
  const usage = report();
  const acquire = (project, extra) => create().acquire({ project, config, model, usage, refresh: async () => usage, ...extra });
  const queue = async () => (await inspectQueue(directory)).tickets;
  async function waitFor(count) {
    for (let n = 0; n < 300; n++) {
      if ((await queue()).length === count) return;
      await sleep(10);
    }
    throw new Error('Pending requests did not reach queue.');
  }
  return { directory, cli, create, a, b, acquire, queue, usage, waitFor };
}

test('a later claimant wins by changed priority, equal priority preserves enqueue order, polls leave revisions unchanged', async t => {
  const { directory, cli, a, b, acquire, queue, waitFor } = await setup(t);
  for (const project of [a, b]) await claimProject({ directory, project, taskId: 'test', ownerId: 'session', policyRevision: config.revision });
  for (const high of [true, false]) {
    const held = await acquire(a);
    const order = [];
    const start = project => acquire(project).then(async slot => { order.push(project); await slot.release(); });
    const first = start(a);
    await waitFor(2);
    const second = start(b);
    await waitFor(3);
    if (high) assert.equal(cli('priority', b, '--value', '90').priority, 90);
    else await setPriority({ directory, project: b, priority: 0 });
    const stable = (await readState(directory)).revision;
    const before = cli('queue');
    assert.equal(before.tickets.find(t => t.status === 'queued').project, high ? b : a);
    await sleep(40);
    assert.equal((await inspectQueue(directory)).revision, before.revision);
    assert.equal(order.length, 0);
    await held.release();
    await Promise.all([first, second]);
    assert.deepEqual(order, high ? [b, a] : [a, b]);
    assert.deepEqual(await queue(), []);
    assert.equal((await readState(directory)).revision, stable);
  }
});

test('one slot survives concurrent CAS, cancellation, independent pools and changed quotas before send', async t => {
  const { a, b, create, acquire, waitFor, queue } = await setup(t);
  const controllers = [new AbortController(), new AbortController()];
  const started = [a, b].map((project, i) => acquire(project, { signal: controllers[i].signal }).then(slot => ({ i, slot })));
  const { i, slot } = await Promise.race(started);
  await waitFor(2);
  assert.deepEqual((await queue()).map(item => item.status), ['running', 'queued']);
  const other = await acquire(b, { model: { ...model, poolId: 'other' }, usage: {} });
  await other.release();
  controllers[1 - i].abort();
  await assert.rejects(started[1 - i], /abort/i);
  const denied = assert.rejects(acquire(b), /quota is blocked/);
  await waitFor(2);
  const observed = report(Date.now(), 0);
  assert.deepEqual(await create().observe({ config, usage: observed }), [model.id]);
  await denied;
  await slot.release();
  assert.deepEqual(await queue(), []);
  assert.deepEqual(await create().observe({ config, usage: report(Date.now() - 180000) }), [model.id]);
  await sleep(5);
  assert.deepEqual(await create().observe({ config, usage: report() }), []);
});

test('a narrower profile serializes the pool without preempting parallel owners', async t => {
  const { a, b, acquire, waitFor, queue } = await setup(t);
  const wide = { ...config, routing: { ...config.routing, maxConcurrentRequestsPerPool: 2 } };
  const running = await Promise.all([acquire(a, { config: wide }), acquire(b, { config: wide })]);
  const next = acquire(a);
  await waitFor(3);
  await running[0].release();
  await sleep(40);
  assert.deepEqual((await queue()).map(item => item.status), ['running', 'queued']);
  await running[1].release();
  await (await next).release();
  assert.deepEqual(await queue(), []);
});

test('killed process holds capacity until a newer complete same-account subscription reading', async t => {
  const { directory, a, b, usage, create, acquire, queue } = await setup(t);
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    'import {createDispatcher} from "./src/dispatch.mjs";' +
    'const input = JSON.parse(process.argv[1]);await createDispatcher(input).acquire(input);' +
    'process.stdout.write("ready");setInterval(()=>{},1000);', JSON.stringify({ directory, project: a, model, config, usage })]);
  t.after(() => { if (!child.killed) child.kill(); });
  await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
  child.kill('SIGKILL');
  await once(child, 'exit');
  let forced = 0;
  await assert.rejects(acquire(b, { refresh: async force => {
    assert.equal(force, true); forced++;
    await create().observe({ config, usage });
    return usage;
  } }), /Unconfirmed/);
  assert.equal(forced, 1);
  assert.equal((await queue())[0].status, 'uncertain');
  await sleep(10);
  for (const change of [
    q => { q.quotas[0].planKey = 'b'.repeat(64); },
    q => { q.billingEvidence = []; },
    q => { q.quotas[0].windows.pop(); },
    q => { q.quotas[0].windows[0].observedAt = usage.quotas[0].observedAt; },
  ]) {
    const incomplete = report();
    change(incomplete);
    await create().observe({ config, usage: incomplete });
    assert.equal((await queue())[0].status, 'uncertain');
  }
  await create().observe({ config, usage: report() });
  assert.equal((await queue()).length, 0);
  await (await acquire(b)).release();
});

test('a structurally valid but damaged revision cannot erase a shared veto', async t => {
  const { directory, create, acquire, a } = await setup(t);
  await create().observe({ config, usage: report(Date.now(), 0) });
  const file = join(directory, 'dispatch', '000000000001.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  data.dispatch.ledger.pools = {};
  await writeFile(file, JSON.stringify(data));
  await assert.rejects(inspectQueue(directory), /Invalid shared dispatch/);
  await assert.rejects(acquire(a), /Invalid shared dispatch/);
});

test('unknown PID is never reclaimed, failures remove only unsent tickets and invalid data stays intact', async t => {
  const { directory, queue, acquire, a, b } = await setup(t, { inspect: () => 'unknown', timeoutMs: 180 });
  const held = await acquire(a);
  await assert.rejects(acquire(b), /queue timed out/);
  assert.equal((await queue()).length, 1);
  await held.release();
  const file = join(directory, 'dispatch', '000000000099.json');
  const corrupt = JSON.stringify({ schemaVersion: 1, revision: 99, projects: {}, dispatch: { ledger: {}, tickets: [{}] } });
  await writeFile(file, corrupt);
  await assert.rejects(acquire(a), /Invalid shared dispatch/);
  assert.equal(await readFile(file, 'utf8'), corrupt);
  for (const capacity of [0, -1, 1.5, '2', null]) assert.throws(() =>
    validateConfig({ ...config, routing: { maxConcurrentRequestsPerPool: capacity } }), /positive integer/);
});
