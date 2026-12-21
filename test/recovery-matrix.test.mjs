import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachProject } from '../src/project.mjs';
import { listProjectTasks, saveProjectTask } from '../src/task-store.mjs';
import {
  beginStopProject, claimProject, finishStopProject, readState, recoveryCandidates,
  resumeProject, transitionProject,
} from '../src/state.mjs';

async function isolatedProject(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ai-recovery-matrix-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const directory = join(root, 'state');
  await mkdir(project);
  return { root, project, directory };
}

// A fresh worker owns only the temporary project. SIGKILL makes sure no
// JavaScript finally handler can release its runtime claim or task-store lock.
const worker = `
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { claimProject, beginStopProject } from ${JSON.stringify(new URL('../src/state.mjs', import.meta.url).href)};
import { saveProjectTask } from ${JSON.stringify(new URL('../src/task-store.mjs', import.meta.url).href)};
const { directory, project, scenario, revision } = JSON.parse(process.argv[1]);
const base = { directory, project, taskId: 'TASK-001', ownerId: 'lost-worker', policyRevision: 'policy-1' };
if (scenario === 'task-admission') {
  await saveProjectTask(project, { id: base.taskId, section: 'Сейчас', expectedRevision: revision }, {
    beforeWrite: async () => {
      await claimProject(base);
      process.kill(process.pid, 'SIGKILL');
    },
  });
} else {
  await claimProject(base);
  const path = join(project, 'balance.json');
  const balance = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ amount: balance.amount + 7 }) + '\\n');
  if (scenario === 'stopping') {
    await beginStopProject({ ...base, targetStatus: 'cancelled' });
  } else if (scenario === 'duplicate') {
    const retry = JSON.parse(await readFile(path, 'utf8'));
    await writeFile(path, JSON.stringify({ amount: retry.amount + 7 }) + '\\n');
  } else if (scenario === 'complete') {
    await writeFile(join(project, 'receipt.txt'), 'applied once\\n');
  }
  process.kill(process.pid, 'SIGKILL');
}
throw new Error('Worker unexpectedly returned after SIGKILL');
`;

async function crashWorker(t, parameters) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker, JSON.stringify(parameters)], {
    stdio: ['ignore', 'ignore', 'pipe'], timeout: 10_000, killSignal: 'SIGKILL',
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const [code, signal] = await once(child, 'close');
  assert.equal(code, null, stderr);
  assert.equal(signal, 'SIGKILL', stderr);
  return child.pid;
}

async function fileOrMissing(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

for (const scenario of ['partial', 'complete']) {
  test(`state resume after ${scenario} filesystem effects requires inspection and does not replay them`, async t => {
    const { directory, project } = await isolatedProject(t);
    const balance = join(project, 'balance.json');
    const receipt = join(project, 'receipt.txt');
    await writeFile(balance, '{"amount":41}\n');
    const pid = await crashWorker(t, { directory, project, scenario });
    const stopped = await readState(directory);
    assert.equal(stopped.projects[project].pid, pid);
    assert.deepEqual(recoveryCandidates(stopped).map(item => [item.ownerId, item.action]), [['lost-worker', 'reconcile']]);
    const replacement = { directory, project, taskId: 'TASK-001', ownerId: 'replacement', policyRevision: 'policy-1' };
    await assert.rejects(claimProject(replacement), /reconcile/iu);
    await assert.rejects(resumeProject({ ...replacement, expectedRevision: stopped.revision }), /reconciled/iu);

    // Reconciliation inspects both steps; a missing receipt must not be used
    // as proof that the preceding balance write did not happen.
    const observedBalance = await readFile(balance, 'utf8');
    const observedReceipt = await fileOrMissing(receipt);
    assert.equal(JSON.parse(observedBalance).amount, 48);
    assert.equal(observedReceipt, scenario === 'complete' ? 'applied once\n' : null);
    const resumed = await resumeProject({ ...replacement, expectedRevision: stopped.revision, reconciled: true });
    assert.equal(resumed.result.status, 'running');
    assert.equal(await readFile(balance, 'utf8'), observedBalance);
    assert.equal(await fileOrMissing(receipt), observedReceipt);
  });
}

test('a duplicated effect stays visible until an operator reconciles it', async t => {
  const { directory, project } = await isolatedProject(t);
  const balance = join(project, 'balance.json');
  await writeFile(balance, '{"amount":41}\n');
  await crashWorker(t, { directory, project, scenario: 'duplicate' });
  const observed = await readState(directory);
  const replacement = { directory, project, taskId: 'TASK-001', ownerId: 'replacement', policyRevision: 'policy-1' };
  await assert.rejects(resumeProject({ ...replacement, expectedRevision: observed.revision }), /reconciled/iu);
  assert.equal(JSON.parse(await readFile(balance, 'utf8')).amount, 55);
  assert.equal(recoveryCandidates(await readState(directory))[0].action, 'reconcile');

  // The fixture supplies the original value and the intended single increment.
  // State recovery itself neither detects duplicates nor undoes effects.
  await writeFile(balance, '{"amount":48}\n');
  await resumeProject({ ...replacement, expectedRevision: observed.revision, reconciled: true });
  assert.equal(JSON.parse(await readFile(balance, 'utf8')).amount, 48);
});

test('two replacements inspecting the same crashed owner cannot both take ownership', async t => {
  const { directory, project } = await isolatedProject(t);
  await writeFile(join(project, 'balance.json'), '{"amount":41}\n');
  const pid = await crashWorker(t, { directory, project, scenario: 'partial' });
  const observed = await readState(directory);
  const base = { directory, project, taskId: 'TASK-001', policyRevision: 'policy-1',
    expectedRevision: observed.revision, reconciled: true };
  const results = await Promise.allSettled(['replacement-a', 'replacement-b'].map(ownerId => resumeProject({ ...base, ownerId })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  const current = await readState(directory);
  assert.ok(['replacement-a', 'replacement-b'].includes(current.projects[project].ownerId));
  await assert.rejects(transitionProject({ directory, project, taskId: 'TASK-001', pid, ownerId: 'lost-worker', status: 'waiting' }), /ownership changed/iu);
  assert.equal(JSON.parse(await readFile(join(project, 'balance.json'), 'utf8')).amount, 48);
  assert.deepEqual(recoveryCandidates(current), []);
});

test('a worker killed during cancellation leaves its unconfirmed stop owned', async t => {
  const { directory, project } = await isolatedProject(t);
  await writeFile(join(project, 'balance.json'), '{"amount":41}\n');
  const pid = await crashWorker(t, { directory, project, scenario: 'stopping' });
  const stopped = await readState(directory);
  const record = stopped.projects[project];
  assert.equal(record.pid, pid);
  assert.equal(record.status, 'stopping');
  assert.equal(record.stopIntent, 'cancelled');
  assert.equal(record.drained, false);
  assert.deepEqual(recoveryCandidates(stopped), []);
  const replacement = { directory, project, taskId: 'TASK-001', ownerId: 'replacement', policyRevision: 'policy-1' };
  await assert.rejects(claimProject(replacement), /unfinished/iu);
  await assert.rejects(resumeProject({ ...replacement, expectedRevision: stopped.revision, reconciled: true }), /unfinished/iu);
  await assert.rejects(finishStopProject({ ...replacement, targetStatus: 'cancelled', stopRevision: record.stopRevision }), /ownership changed/iu);
  assert.deepEqual((await readState(directory)).projects[project], record);
  assert.equal(JSON.parse(await readFile(join(project, 'balance.json'), 'utf8')).amount, 48);
});

test('a killed task admission leaves its lock and claim for explicit reconciliation', async t => {
  const { directory, project } = await isolatedProject(t);
  await attachProject(project, { apply: true });
  const draft = await saveProjectTask(project, { title: 'Feature' });
  const card = join(project, draft.path);
  const cardBefore = await readFile(card, 'utf8');
  const pid = await crashWorker(t, { directory, project, scenario: 'task-admission', revision: draft.revision });
  const lock = join(project, '.agent-flow', 'task-store.lock');
  assert.equal(JSON.parse(await readFile(lock, 'utf8')).pid, pid);
  const inventory = await listProjectTasks(project);
  assert.equal(inventory.activeTaskId, null);
  assert.equal(inventory.revision, draft.revision);
  assert.equal(await readFile(card, 'utf8'), cardBefore);
  await assert.rejects(saveProjectTask(project, { id: draft.id, section: 'Сейчас', expectedRevision: draft.revision }), { code: 'TASK_STORE_BUSY' });
  const observed = await readState(directory);
  assert.equal(observed.projects[project].pid, pid);
  assert.equal(recoveryCandidates(observed)[0].action, 'reconcile');

  // This is an isolated fixture and this test has waited for its only worker
  // to die. No general lock-stealing or automatic recovery is implied.
  await unlink(lock);
  await resumeProject({ directory, project, taskId: draft.id, ownerId: 'replacement', policyRevision: 'policy-1',
    expectedRevision: observed.revision, reconciled: true });
  const active = await saveProjectTask(project, { id: draft.id, section: 'Сейчас', expectedRevision: inventory.revision });
  assert.equal(active.activeTaskId, draft.id);
  assert.equal(active.tasks.length, 1);
  assert.equal(await readFile(card, 'utf8'), cardBefore);
});

test('a delayed stop completion cannot finish a later stop of the same owner and task', async t => {
  const { directory, project, root } = await isolatedProject(t);
  const base = { directory, project, taskId: 'TASK-001', ownerId: 'session', policyRevision: 'policy-1' };
  await claimProject(base);
  const firstTicket = (await beginStopProject({ ...base, targetStatus: 'paused' })).result.stopRevision;
  const firstStop = await finishStopProject({ ...base, targetStatus: 'paused', stopRevision: firstTicket });
  await resumeProject({ ...base, expectedRevision: firstStop.state.revision });
  const secondTicket = (await beginStopProject({ ...base, targetStatus: 'paused' })).result.stopRevision;
  assert.notEqual(firstTicket, secondTicket);
  await assert.rejects(finishStopProject({ ...base, targetStatus: 'paused', stopRevision: firstTicket }), /stop revision/iu);
  await assert.rejects(finishStopProject({ ...base, targetStatus: 'paused' }), /stop revision/iu);
  assert.equal((await readState(directory)).projects[project].drained, false);

  const otherProject = join(root, 'other-project');
  await mkdir(otherProject);
  await claimProject({ ...base, project: otherProject, taskId: 'TASK-002', ownerId: 'other-session' });
  const secondStop = await finishStopProject({ ...base, targetStatus: 'paused', stopRevision: secondTicket });
  assert.equal(secondStop.result.status, 'paused');
  assert.equal(secondStop.result.drained, true);
});
