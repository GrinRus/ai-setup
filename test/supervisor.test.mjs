import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createJournal } from '../src/operation-journal.mjs';
import { captureProcessIdentity } from '../src/process-identity.mjs';
import { beginStopProject, finishStopProject, readState, resumeProject, updateState } from '../src/state.mjs';
import { launchDigest, preventRestart, stopWait, watchProject } from '../src/supervisor.mjs';

const exec = promisify(execFile);
const test = ['darwin', 'linux'].includes(process.platform) ? nodeTest : nodeTest.skip;
const digest = launchDigest('inputs', ['--print', '--thinking', 'low', '--', 'private message']);
const session = 'native checkpoint\n';
const ready = { ready: true, sessionDigest: createHash('sha256').update(session).digest('hex') };

async function fixture(t, waiting = false) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'supervision-test-')));
  const root = join(base, 'project'), directory = join(base, 'state');
  const previous = process.env.AI_SETUP_STATE_DIR;
  process.env.AI_SETUP_STATE_DIR = directory;
  t.after(async () => {
    if (previous === undefined) delete process.env.AI_SETUP_STATE_DIR;
    else process.env.AI_SETUP_STATE_DIR = previous;
    await rm(base, { recursive: true, force: true });
  });
  await mkdir(root);
  const journal = await createJournal(root);
  const sessionPath = join(base, 'session.jsonl');
  await writeFile(sessionPath, session);
  const source = new URL('../src/supervisor.mjs', import.meta.url).href;
  await exec(process.execPath, ['--input-type=module', '-e',
    'import { registerLaunch } from ' + JSON.stringify(source) + '; await registerLaunch(...process.argv.slice(1));',
    journal, digest]);
  const receipt = JSON.parse(await readFile(journal + '.launch', 'utf8'));
  const owner = { project: root, ownerId: 'original', taskId: 'T1', policyRevision: 'policy' };
  const mutation = change => updateState(directory, state => change(state.projects[root]));
  await updateState(directory, state => {
    state.projects[root] = {
      ...owner, status: waiting ? 'waiting' : 'running', stage: 'verify', drained: waiting, priority: 0,
      ...(waiting && { quotaWait: true }), pid: receipt.pid, processIdentity: receipt.processIdentity,
      operationJournal: journal, updatedAt: new Date().toISOString(), sessionPath,
    };
  });
  const calls = [];
  const options = {
    digest, root, config: { revision: owner.policyRevision }, signal: new AbortController().signal,
    notify() {}, sleep: async () => assert.fail('Unexpected retry'),
    probe: async () => { assert.ok(waiting); calls.push('quota'); return ready; },
    inspect: async args => {
      assert.deepEqual(args, { journal, root, quotaWake: waiting, pid: receipt.pid });
      calls.push('inspect');
      return { sessionPath, evidence: 'inspected' };
    },
    confirmDrain: async args => { calls.push('drain'); assert.equal(args.journal, journal); return true; },
    launch: async ({ ticket, journal: file, sessionPath: path }) => {
      calls.push('launch');
      assert.equal(path, sessionPath);
      assert.equal(file, journal);
      assert.equal(ticket.quotaWake, waiting);
      assert.equal(ticket.evidence, 'inspected');
      assert.equal(ticket.pid, receipt.pid);
      await resumeProject({ ...owner, expectedRevision: ticket.revision, reconciled: true, operationJournal: file,
        quotaWake: waiting, supervisorToken: ticket.supervisorToken });
      const stop = { ...owner, targetStatus: 'completed' };
      const { result } = await beginStopProject(stop);
      await finishStopProject({ ...stop, stopRevision: result.stopRevision });
      return 0;
    },
  };
  return { root, journal, sessionPath, calls, options, mutation, receipt };
}

test('launch receipt excludes messages and selectors but binds retained options and file snapshots', async t => {
  const { receipt, options } = await fixture(t);
  assert.equal(launchDigest('inputs', ['--print', '--thinking', 'low', '--resume', '/other.jsonl']), digest);
  assert.notEqual(launchDigest('new profile', ['--print', '--thinking', 'low']), digest);
  assert.doesNotMatch(JSON.stringify(receipt), /private message|thinking/);
  await assert.rejects(watchProject({ ...options, digest: launchDigest('inputs', ['--print']) }), /Launch options/);
  await assert.rejects(watchProject({ ...options, journal: '/foreign' }), /No matching/);
  await assert.rejects(watchProject({ ...options, config: { revision: 'other' } }), /policy changed/);
});

for (const waiting of [false, true]) {
  test('two watchers of ' + (waiting ? 'one quota update' : 'one crash') + ' grant only one handoff', async t => {
    const { options, calls, root } = await fixture(t, waiting);
    let resolve;
    const barrier = new Promise(done => { resolve = done; });
    const inspect = options.inspect;
    options.inspect = async args => {
      const result = await inspect(args);
      if (calls.filter(x => x === 'inspect').length === 2) resolve();
      await barrier;
      return result;
    };
    const results = await Promise.allSettled([watchProject(options), watchProject(options)]);
    assert.equal(results.filter(result => result.value === 0).length, 1);
    assert.match(results.find(result => result.reason)?.reason.message, /changed/);
    assert.equal((await readState()).projects[root].status, 'completed');
    assert.equal(await watchProject(options), 0);
    assert.equal(calls.filter(x => x === 'launch').length, 1);
    assert.equal(calls.filter(x => x === 'drain').length, 1);
  });
}

test('an unavailable pool only polls, fresh usage admits the saved stage once', async t => {
  const { options, calls } = await fixture(t, true);
  let polls = 0;
  const result = await watchProject({ ...options, sleep: async ms => {
    assert.equal(ms, 60000);
    assert.deepEqual(calls, []);
  }, probe: async () => ++polls === 1 ? { ready: false, reason: 'insufficient' } : ready });
  assert.equal(polls, 2);
  assert.equal(result, 0);
  assert.deepEqual(calls, ['inspect', 'drain', 'launch']);
});

for (const status of ['paused', 'cancelled']) {
  test('a drained wait can be ' + status + ' in the handoff gap; stale decisions never dispatch', async t => {
    const { options, calls, root } = await fixture(t, true);
    await assert.rejects(watchProject({ ...options, confirmDrain: async () => {
      await assert.rejects(stopWait(root, 1, status), /revision changed/);
      await stopWait(root, (await readState()).revision, status);
      return true;
    } }), /changed/);
    assert.equal(await watchProject(options), 2);
    assert.equal((await readState()).projects[root].status, status);
    assert.ok(!calls.includes('launch'));
  });
}

test('a live owner, missing identity, persisted interruption and unresolved drain cannot be bypassed', async t => {
  const { options, calls, journal, receipt, mutation, root } = await fixture(t);
  await assert.rejects(stopWait(root, 1, 'paused'), /drained/);
  await mutation(owner => { delete owner.processIdentity; });
  await assert.rejects(watchProject(options), /Missing process identity/);
  await mutation(owner => { owner.pid = process.pid; owner.processIdentity = captureProcessIdentity(); });
  await assert.rejects(watchProject({ ...options, sleep: async () => { throw new Error('still alive'); } }), /still alive/);
  assert.deepEqual(calls, []);
  await mutation(owner => { owner.pid = receipt.pid; owner.processIdentity = receipt.processIdentity; });
  await assert.rejects(watchProject({ ...options, confirmDrain: async () => false }), /cannot confirm/i);
  preventRestart(journal);
  preventRestart(journal);
  await assert.rejects(watchProject(options), /interruption/);
  assert.ok(!calls.includes('launch'));
});

test('session replacement after a successful quota probe prevents dispatch', async t => {
  const { options, calls, sessionPath } = await fixture(t, true);
  await assert.rejects(watchProject({ ...options, confirmDrain: async () => {
    await writeFile(sessionPath, 'new session\n');
    return true;
  } }), /Session changed/);
  assert.ok(!calls.includes('launch'));
});

test('aborting a probe cannot start an executor, even after a late success', async t => {
  const { options, calls } = await fixture(t, true);
  const controller = new AbortController();
  await assert.rejects(watchProject({ ...options, signal: controller.signal,
    probe: async () => { controller.abort(); return ready; } }), { name: 'AbortError' });
  assert.deepEqual(calls, []);
});
