import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readState, updateState, claimProject, transitionProject, beginStopProject, finishStopProject, resumeProject,
  markCompletionConflict, confirmReconciledCompletion, settleWaitingProject, recoveryCandidates, setPriority, orderedWaitingProjects,
  markInterruptedRecovery, continueWaitingProject } from '../src/state.mjs';

async function directory(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'ai-state-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function stopProject(base, targetStatus, details = {}) {
  const stopping = await beginStopProject({ ...base, targetStatus, ...details });
  return finishStopProject({ ...base, targetStatus, stopRevision: stopping.result.stopRevision });
}

test('concurrent updates are atomic and do not lose changes', async t => {
  const dir = await directory(t);
  await Promise.all(Array.from({ length: 20 }, () => updateState(dir, state => { state.count = (state.count || 0) + 1; })));
  const current = await readState(dir);
  assert.equal(current.count, 20);
  assert.equal(current.revision, 20);
  await writeFile(join(dir, '.pending-crashed-writer'), '{incomplete');
  assert.equal((await readState(dir)).count, 20);
});

test('only one competing session can own a project', async t => {
  const dir = await directory(t);
  const project = await directory(t);
  const base = { directory: dir, project, taskId: 'P-1', policyRevision: 'revision', isAlive: () => true };
  const results = await Promise.allSettled(['first', 'second'].map(ownerId => claimProject({ ...base, ownerId })));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(String(results.find(result => result.status === 'rejected').reason), /live owner/);
});

test('loss of a process requires reconciliation, while cancel and pause never auto-resume', async t => {
  const dir = await directory(t);
  const project = await directory(t);
  const base = { directory: dir, project, taskId: 'P-1', policyRevision: 'revision', ownerId: 'first' };
  await claimProject(base);
  const recovered = recoveryCandidates(await readState(dir), () => false);
  assert.equal(recovered[0].action, 'reconcile');
  await assert.rejects(claimProject({ ...base, ownerId: 'other', isAlive: () => false }), /reconcile/);
  await assert.rejects(claimProject({ ...base, isAlive: () => false }), /reconcile/);
  await stopProject(base, 'cancelled');
  assert.deepEqual(recoveryCandidates(await readState(dir), () => false), []);
  await assert.rejects(claimProject(base), /explicit resume/);
  await assert.rejects(transitionProject({ ...base, status: 'running' }), /implicitly/);
});

test('explicit priority orders waiting projects without changing running ones', async t => {
  const dir = await directory(t);
  const projects = {};
  for (const name of ['a', 'b', 'c']) {
    projects[name] = await directory(t);
    const base = { directory: dir, project: projects[name], taskId: 'P-1', policyRevision: 'r', ownerId: name };
    await claimProject(base);
    if (name !== 'c') await transitionProject({ ...base, status: 'waiting' });
  }
  await setPriority({ directory: dir, project: projects.b, priority: 10 });
  const state = await readState(dir);
  assert.deepEqual(orderedWaitingProjects(state).map(p => p.ownerId), ['b', 'a']);
  assert.equal(state.projects[await realpath(projects.c)].status, 'running');
});

test('a symlink to the same checkout cannot acquire a second owner', async t => {
  const dir = await directory(t);
  const project = await directory(t);
  const aliases = await directory(t);
  const alias = join(aliases, 'project-link');
  await symlink(project, alias, 'dir');
  const base = { directory: dir, project, taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  await assert.rejects(claimProject({ ...base, project: alias, ownerId: 'second', isAlive: () => true }), /live owner/);
  await setPriority({ directory: dir, project: alias, priority: 7 });
  await transitionProject({ ...base, project: alias, status: 'waiting' });
  const records = Object.values((await readState(dir)).projects);
  assert.equal(records.length, 1);
  assert.equal(records[0].priority, 7);
  assert.equal(records[0].status, 'waiting');
});

test('reclaim is idempotent during quota wait; one owner ID cannot name two live processes', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  await transitionProject({ ...base, status: 'waiting' });
  const result = await claimProject(base);
  assert.equal(result.result.status, 'waiting');
  await assert.rejects(claimProject({ ...base, pid: process.pid + 1, isAlive: () => true }), /live owner/);
});

test('completed tasks do not reopen, while an explicitly selected next task gets clean task state', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  await setPriority({ directory: dir, project: base.project, priority: 9 });
  await stopProject(base, 'completed', { stage: 'review', sessionPath: '/old-session.jsonl', reason: 'old reason' });
  await assert.rejects(claimProject(base), /completed/);
  await assert.rejects(claimProject({ ...base, ownerId: 'new-owner' }), /completed/);
  const next = await claimProject({ ...base, taskId: 'P-2', policyRevision: 'new-policy' });
  assert.equal(next.result.taskId, 'P-2');
  assert.equal(next.result.priority, 9);
  assert.equal(next.result.policyRevision, 'new-policy');
  assert.equal(next.result.stage, undefined);
  assert.equal(next.result.sessionPath, undefined);
  assert.equal(next.result.reason, undefined);
});

test('lost owner recovery requires a current revision and explicit reconciliation', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const checkpoint = await transitionProject({ ...base, status: 'waiting', stage: 'implement', sessionPath: '/saved-session.jsonl', reason: 'quota' });
  const recovery = { ...base, ownerId: 'replacement', policyRevision: 'r2', isAlive: () => false, expectedRevision: checkpoint.state.revision };
  await assert.rejects(resumeProject({ ...recovery, expectedRevision: undefined, reconciled: true }), /expectedRevision/);
  await assert.rejects(resumeProject(recovery), /reconciled/);
  await setPriority({ directory: dir, project: base.project, priority: 10 });
  await assert.rejects(resumeProject({ ...recovery, reconciled: true }), /revision changed/);
  const current = await readState(dir);
  const result = await resumeProject({ ...recovery, expectedRevision: current.revision, reconciled: true });
  assert.equal(result.result.status, 'running');
  assert.equal(result.result.ownerId, 'replacement');
  assert.equal(result.result.policyRevision, 'r2');
  assert.equal(result.result.sessionPath, '/saved-session.jsonl');
  assert.equal(result.result.stage, 'implement');
  assert.equal(result.result.reason, undefined);
  assert.ok(result.result.reconciledAt);
});

test('only the unchanged waiting owner may confirm drain and a later owner must still reconcile', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const details = { ...base, stage: 'review', sessionPath: '/saved.jsonl' };
  const waiting = await transitionProject({ ...details, status: 'waiting', reason: 'Quota recovery' });
  for (const change of [{ ownerId: 'other' }, { stage: 'implement' }, { sessionPath: '/other.jsonl' }, { policyRevision: 'changed' }]) {
    await assert.rejects(settleWaitingProject({ ...details, ...change }));
  }
  const saved = await settleWaitingProject({ ...details, expectedRevision: waiting.state.revision });
  assert.equal(saved.result.status, 'waiting');
  assert.equal(saved.result.stage, 'review');
  assert.equal(saved.result.reason, 'Quota recovery');
  assert.equal(saved.result.drained, true);
  await assert.rejects(settleWaitingProject(details), /changed/);
  await assert.rejects(claimProject({ ...base, isAlive: () => false }), /reconcile/);
  await assert.rejects(claimProject({ ...base, isAlive: () => true }), /reconcile/);
  await assert.rejects(transitionProject({ ...base, status: 'running' }), /explicit continuation/);
  await assert.rejects(resumeProject({ ...base, ownerId: 'replacement', pid: process.pid + 1,
    isAlive: () => false, expectedRevision: saved.state.revision }), /reconciled/);
  const resumed = await resumeProject({ ...base, ownerId: 'replacement', pid: process.pid + 1,
    isAlive: () => false, expectedRevision: saved.state.revision, reconciled: true });
  assert.equal(resumed.result.status, 'running');
  assert.equal(resumed.result.stage, 'review');
});

test('explicit continuation cannot steal a live owner or reopen a completed task', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  const first = await claimProject(base);
  await assert.rejects(resumeProject({ ...base, ownerId: 'other', expectedRevision: first.state.revision, reconciled: true, isAlive: () => true }), /live owner/);
  const done = await stopProject(base, 'completed');
  await assert.rejects(resumeProject({ ...base, expectedRevision: done.state.revision, reconciled: true }), /completed/);
});

test('automatic handoff preserves only the inspected journal and a manual resume releases it', async t => {
  const dir = await directory(t);
  const operationJournal = join(dir, 'original.jsonl');
  const base = { directory:dir, project:await directory(t), taskId:'A-1', policyRevision:'r', ownerId:'session' };
  await claimProject(base);
  const running = await transitionProject({ ...base, status:'running', stage:'implement', operationJournal });
  const claim = { ...base, expectedRevision:running.state.revision, operationJournal, pid:101,
    reconciled:true, isAlive:()=>false };
  for (const change of [{ operationJournal:join(dir,'other.jsonl') }, { ownerId:'different' },
    { policyRevision:'changed' }, { reconciled:false }]) {
    await assert.rejects(resumeProject({ ...claim, ...change }), /same active session/u);
  }
  assert.deepEqual(await readState(dir), running.state);
  const automatic = await resumeProject(claim);
  assert.equal(automatic.result.operationJournal, operationJournal);
  const manual = await resumeProject({ ...claim, pid:102, operationJournal:undefined, expectedRevision:automatic.state.revision });
  assert.equal(manual.result.operationJournal, undefined);
});

test('progress in another project does not invalidate an inspected resume decision', async t => {
  const dir = await directory(t);
  const a = { directory: dir, project: await directory(t), taskId: 'A-1', policyRevision: 'r', ownerId: 'first' };
  const b = { directory: dir, project: await directory(t), taskId: 'B-1', policyRevision: 'r', ownerId: 'second' };
  await claimProject(a);
  const paused = await stopProject(a, 'paused');
  await claimProject(b);
  await transitionProject({ ...b, status: 'waiting', stage: 'implement' });
  const resumed = await resumeProject({ ...a, expectedRevision: paused.state.revision });
  assert.equal(resumed.result.status, 'running');
  assert.equal(resumed.state.projects[b.project].status, 'waiting');
});

test('pause and cancellation have an explicit resume path but never enter automatic recovery', async t => {
  for (const status of ['paused', 'cancelled']) {
    const dir = await directory(t);
    const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
    await claimProject(base);
    const stopped = await stopProject(base, status);
    assert.deepEqual(recoveryCandidates(stopped.state, () => false), []);
    await assert.rejects(claimProject(base), /explicit resume/);
    const resumed = await resumeProject({ ...base, expectedRevision: stopped.state.revision });
    assert.equal(resumed.result.status, 'running');
  }
});

test('stop intent retains ownership until native work is drained and never becomes automatic recovery', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const stopping = await beginStopProject({ ...base, targetStatus: 'cancelled' });
  assert.equal(stopping.result.status, 'stopping');
  assert.equal(stopping.result.stopIntent, 'cancelled');
  assert.equal(stopping.result.drained, false);
  assert.deepEqual(recoveryCandidates(stopping.state, () => false), []);
  await assert.rejects(claimProject({ ...base, taskId: 'P-2', ownerId: 'other' }), /unfinished/u);
  await assert.rejects(transitionProject({ ...base, status: 'running' }), /drained/u);
  await assert.rejects(resumeProject({ ...base, expectedRevision: stopping.state.revision, reconciled: true, isAlive: () => false }), /Stop is unfinished/u);
  const stopped = await finishStopProject({ ...base, targetStatus: 'cancelled', stopRevision: stopping.result.stopRevision });
  assert.equal(stopped.result.drained, true);
  assert.equal(stopped.result.status, 'cancelled');
});

test('a completion withdrawn after drain can pause and resume but a pause can never be upgraded', async t => {
  const base = { directory: await directory(t), project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const completing = await beginStopProject({ ...base, targetStatus: 'completed' });
  await assert.rejects(finishStopProject({ ...base, ownerId: 'other', targetStatus: 'paused' }), /ownership changed/u);
  const paused = await finishStopProject({ ...base, targetStatus: 'paused', reason: 'Inputs changed', stopRevision: completing.result.stopRevision });
  assert.equal(paused.result.stopIntent, 'paused');
  assert.equal(paused.result.status, 'paused');
  assert.equal(paused.result.drained, true);
  assert.equal(paused.result.reason, 'Inputs changed');
  await resumeProject({ ...base, expectedRevision: paused.state.revision });
  await beginStopProject({ ...base, targetStatus: 'paused' });
  await assert.rejects(finishStopProject({ ...base, targetStatus: 'completed' }), /Stop intent changed/u);
});

test('a stopped completion holds ownership until explicit reconciliation of an already saved card', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const stopping = await beginStopProject({ ...base, targetStatus: 'completed' });
  const next = { ...base, ownerId: 'replacement', pid: process.pid + 1, expectedRevision: stopping.state.revision };
  await assert.rejects(markCompletionConflict({ ...next, isAlive: () => true }), /still live/u);
  const uncertain = await markCompletionConflict({ ...next, isAlive: () => false });
  assert.equal(uncertain.result.status, 'needs_reconcile');
  assert.equal(uncertain.result.drained, false);
  await assert.rejects(claimProject({ ...next, taskId: 'P-2', isAlive: () => false }), /reconcile/u);
  await assert.rejects(confirmReconciledCompletion({ ...next, expectedRevision: uncertain.state.revision, reconciled: false }), /confirmation/u);
  await assert.rejects(confirmReconciledCompletion({ ...next, expectedRevision: stopping.state.revision, reconciled: true }), /revision changed/u);
  const confirmed = await confirmReconciledCompletion({ ...next, expectedRevision: uncertain.state.revision, reconciled: true, isAlive: () => false });
  assert.equal(confirmed.result.status, 'completed');
  assert.equal(confirmed.result.drained, true);
  assert.equal(confirmed.result.completionReconcile, undefined);
  assert.equal((await claimProject({ ...next, taskId: 'P-2', isAlive: () => false })).result.status, 'running');
});

test('legacy completed state with an active card becomes uncertain and resumes only with reconciliation', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const completed = await stopProject(base, 'completed');
  const next = { ...base, ownerId: 'replacement', pid: process.pid + 1, expectedRevision: completed.state.revision, isAlive: () => false };
  const uncertain = await markCompletionConflict(next);
  await assert.rejects(resumeProject({ ...next, expectedRevision: uncertain.state.revision }), /reconciled/u);
  const resumed = await resumeProject({ ...next, expectedRevision: uncertain.state.revision, reconciled: true });
  assert.equal(resumed.result.status, 'running');
  assert.equal(resumed.result.completionReconcile, undefined);
});

test('drained pause can transfer to a new native session in the same process without letting the old owner mutate it', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const stopped = await stopProject(base, 'paused');
  const resumed = await resumeProject({ ...base, ownerId: 'next-session', expectedRevision: stopped.state.revision, isAlive: () => true });
  assert.equal(resumed.result.ownerId, 'next-session');
  assert.equal(resumed.result.drained, false);
  await assert.rejects(transitionProject({ ...base, status: 'needs_reconcile' }), /ownership changed/u);
});

test('stale task or process transitions cannot mutate a new task under the same session ID', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  await stopProject(base, 'completed');
  await claimProject({ ...base, taskId: 'P-2' });
  await assert.rejects(transitionProject({ ...base, status: 'waiting' }), /ownership changed/u);
  await assert.rejects(transitionProject({ ...base, taskId: 'P-2', pid: process.pid + 1, status: 'waiting' }), /ownership changed/u);
  assert.equal((await readState(dir)).projects[base.project].status, 'running');
});

test('a later cancellation cannot be overwritten by completion of an earlier pause request', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  await beginStopProject({ ...base, targetStatus: 'paused' });
  const cancelling = await beginStopProject({ ...base, targetStatus: 'cancelled' });
  await assert.rejects(finishStopProject({ ...base, targetStatus: 'paused' }), /Stop intent changed/u);
  const stopped = await finishStopProject({ ...base, targetStatus: 'cancelled', stopRevision: cancelling.result.stopRevision });
  assert.equal(stopped.result.status, 'cancelled');
});

test('legacy terminal records without drain confirmation cannot release or transfer work', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const legacy = await updateState(dir, state => { state.projects[base.project].status = 'paused'; delete state.projects[base.project].drained; });
  await assert.rejects(claimProject({ ...base, taskId: 'P-2' }), /not confirmed drained/u);
  await assert.rejects(resumeProject({ ...base, expectedRevision: legacy.state.revision, reconciled: true }), /not been confirmed drained/u);
});

test('uncertain execution cannot be cleared through ordinary claim or transition', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const uncertain = await transitionProject({ ...base, status: 'needs_reconcile' });
  await assert.rejects(claimProject(base), /reconcile/);
  await assert.rejects(transitionProject({ ...base, status: 'running' }), /reconciliation/);
  const resumed = await resumeProject({ ...base, expectedRevision: uncertain.state.revision, reconciled: true });
  assert.equal(resumed.result.status, 'running');
});

test('supervisor interruption keeps cancellation intent and requires explicit reconciliation', async t => {
  const dir = await directory(t);
  const project = await directory(t);
  const base = { directory: dir, project, taskId: 'P-1', policyRevision: 'r', ownerId: 'first', pid: 12345 };
  const journal = join(dir, 'operation.jsonl');
  await claimProject(base);
  await transitionProject({ ...base, status: 'running', stage: 'implement', sessionPath: join(dir, 'session.jsonl'),
    operationJournal: journal });

  const input = { directory: dir, project, journal, exitedPids: [12345], signal: 'SIGTERM', isAlive: () => false };
  assert.equal(await markInterruptedRecovery({ ...input, exitedPids: [12346] }), null);
  assert.equal(await markInterruptedRecovery({ ...input, journal: join(dir, 'other.jsonl') }), null);
  assert.equal(await markInterruptedRecovery({ ...input, isAlive: () => true }), null);
  assert.equal((await readState(dir)).projects[project].status, 'running');

  const saved = await markInterruptedRecovery(input);
  const record = saved.state.projects[project];
  assert.equal(record.status, 'needs_reconcile');
  assert.equal(record.stopIntent, 'cancelled');
  assert.equal(record.interruptionSignal, 'SIGTERM');
  assert.equal(record.drained, false);
  assert.equal(record.pid, 12345);
  assert.equal(record.operationJournal, journal);
  assert.equal(record.stage, 'implement');
  assert.equal(recoveryCandidates(saved.state, () => false)[0].action, 'reconcile');
  await assert.rejects(claimProject({ ...base, ownerId: 'replacement', pid: 12346, isAlive: () => false }), /reconcile/);
  const next = { ...base, ownerId: 'replacement', pid: 12346, expectedRevision: saved.state.revision,
    isAlive: () => false };
  await assert.rejects(resumeProject({ ...next, reconciled: true, operationJournal: journal }), /Automatic recovery/);
  await assert.rejects(resumeProject(next), /reconciled/);
  const resumed = await resumeProject({ ...next, reconciled: true });
  assert.equal(resumed.result.status, 'running');
  assert.equal(resumed.result.stopIntent, undefined);
  assert.equal(resumed.result.interruptionSignal, undefined);
  assert.equal(resumed.result.operationJournal, undefined);
});

async function inspectedCrash(t) {
  const directoryPath = await directory(t);
  const project = await directory(t);
  const owner = { directory: directoryPath, project, taskId: 'P-1', policyRevision: 'r', ownerId: 'first', pid: 12345 };
  const journal = join(directoryPath, 'operation.jsonl');
  await claimProject(owner);
  const crash = await transitionProject({ ...owner, status: 'running', operationJournal: journal });
  const interruption = { directory: directoryPath, project, journal, exitedPids: [12344, 12345], signal: 'SIGTERM',
    isAlive: () => false, crashRevision: crash.state.revision };
  return { owner, interruption };
}

test('confirmed cancellation fences the crash before testing drain and still requires file reconciliation', async t => {
  const { owner, interruption } = await inspectedCrash(t);
  const other = await directory(t);
  let pending;
  const saved = await markInterruptedRecovery({ ...interruption, confirmDrain: async ownerId => {
    pending = (await readState(owner.directory)).projects[owner.project];
    await claimProject({ ...owner, project: other, ownerId: 'other', pid: 54321 });
    return ownerId === owner.ownerId;
  } });
  assert.deepEqual([pending.status, pending.stopIntent, pending.drained], ['needs_reconcile', 'cancelled', false]);
  assert.deepEqual([saved.result.status, saved.result.interruptionSignal, saved.result.drained], ['cancelled', 'SIGTERM', true]);
  assert.equal(saved.state.projects[other].status, 'running');
  assert.equal(saved.result.operationJournal, interruption.journal);
  assert.equal(recoveryCandidates(saved.state, pid => pid === 54321)[0].action, 'reconcile');
  const next = { ...owner, ownerId: 'other', pid: 12346, expectedRevision: saved.state.revision, isAlive: () => false };
  await assert.rejects(claimProject({ ...next, taskId: 'P-2' }), /reconcile/);
  await assert.rejects(resumeProject(next), /reconciled/);
  await assert.rejects(resumeProject({ ...next, reconciled: true, operationJournal: interruption.journal }), /Automatic recovery/);
  const resumed = await resumeProject({ ...next, reconciled: true });
  assert.equal(resumed.result.status, 'running');
  assert.equal(resumed.result.interruptionSignal, undefined);
  assert.equal(resumed.result.operationJournal, undefined);
});

test('unknown or nonempty native work, stale crash inspection and disconnect cannot confirm cancellation', async t => {
  for (const condition of ['error', 'busy', 'unknown', 'stale', 'disconnect']) {
    const { owner, interruption } = await inspectedCrash(t);
    if (condition === 'stale') await setPriority({ ...owner, priority: 12 });
    if (condition === 'disconnect') interruption.signal = 'SIGHUP';
    let scanned = false;
    const saved = await markInterruptedRecovery({ ...interruption, confirmDrain: async () => {
      scanned = true;
      if (condition === 'error') throw new Error('Scanner unavailable');
      if (condition === 'unknown') return 'unknown';
      return condition !== 'busy';
    } });
    assert.equal(scanned, !['stale', 'disconnect'].includes(condition));
    assert.equal(saved.result.status, 'needs_reconcile');
    assert.equal(saved.result.drained, false);
    assert.equal(saved.result.stopIntent, condition === 'disconnect' ? undefined : 'cancelled');
  }
});

test('a late drain proof cannot overwrite a changed owner or certify a recycled PID of an earlier attempt', async t => {
  for (const reuse of [false, true]) {
    const { owner, interruption } = await inspectedCrash(t);
    await assert.rejects(markInterruptedRecovery({ ...interruption, isAlive: pid => reuse && pid === 12344,
      confirmDrain: async () => {
        if (!reuse) {
          const state = await readState(owner.directory);
          await resumeProject({ ...owner, ownerId: 'next', pid: 12346, expectedRevision: state.revision,
            reconciled: true, isAlive: () => false });
        }
        return true;
      } }), /ownership changed during drain/);
    const current = (await readState(owner.directory)).projects[owner.project];
    assert.equal(current.ownerId, reuse ? 'first' : 'next');
    assert.equal(current.drained, false);
    assert.equal(current.status, reuse ? 'needs_reconcile' : 'running');
  }
});

test('a disconnect is distinct from cancellation and an unrelated owner is never marked', async t => {
  const dir = await directory(t);
  const project = await directory(t);
  const other = await directory(t);
  const base = { directory: dir, project, taskId: 'P-1', policyRevision: 'r', ownerId: 'first', pid: 12345 };
  const journal = join(dir, 'operation.jsonl');
  await claimProject(base);
  await transitionProject({ ...base, status: 'running', operationJournal: journal });
  await claimProject({ ...base, project: other, ownerId: 'second', pid: 12346 });
  const [disconnected] = await Promise.all([
    markInterruptedRecovery({ directory: dir, project, journal, exitedPids: [12345], signal: 'SIGHUP',
      isAlive: () => false }),
    setPriority({ directory: dir, project: other, priority: 12 }),
  ]);
  assert.equal(disconnected.result.status, 'needs_reconcile');
  assert.equal(disconnected.result.interruptionSignal, 'SIGHUP');
  assert.equal(disconnected.result.stopIntent, undefined);
  assert.equal(disconnected.result.drained, false);
  const state = await readState(dir);
  assert.equal(state.projects[other].status, 'running');
  assert.equal(state.projects[other].priority, 12);
});

test('a concurrent resume and launcher interruption cannot both acquire the old owner', async t => {
  for (let iteration = 0; iteration < 4; iteration++) {
    const dir = await directory(t);
    const project = await directory(t);
    const base = { directory: dir, project, taskId: 'P-1', policyRevision: 'r', ownerId: 'first', pid: 12345 };
    const journal = join(dir, 'operation.jsonl');
    await claimProject(base);
    const observed = await transitionProject({ ...base, status: 'running', operationJournal: journal });
    const [interrupted, resumed] = await Promise.allSettled([
      markInterruptedRecovery({ directory: dir, project, journal, exitedPids: [12345], signal: 'SIGTERM',
        isAlive: () => false }),
      resumeProject({ ...base, ownerId: 'next', pid: 12346, expectedRevision: observed.state.revision,
        reconciled: true, isAlive: () => false }),
    ]);
    const interruptionSaved = interrupted.status === 'fulfilled' && interrupted.value !== null;
    const resumeSaved = resumed.status === 'fulfilled';
    assert.notEqual(interruptionSaved, resumeSaved);
    const record = (await readState(dir)).projects[project];
    if (interruptionSaved) {
      assert.equal(record.ownerId, 'first');
      assert.equal(record.status, 'needs_reconcile');
      assert.equal(record.stopIntent, 'cancelled');
      assert.equal(record.drained, false);
    } else {
      assert.equal(record.ownerId, 'next');
      assert.equal(record.status, 'running');
      assert.equal(record.stopIntent, undefined);
      assert.equal(record.interruptionSignal, undefined);
    }
  }
});

test('a launcher signal never rewrites an in-progress or finished stop', async t => {
  for (const targetStatus of ['paused', 'cancelled', 'completed']) {
    const dir = await directory(t);
    const project = await directory(t);
    const base = { directory: dir, project, taskId: 'P-1', policyRevision: 'r', ownerId: 'first', pid: 12345 };
    const journal = join(dir, 'operation.jsonl');
    await claimProject(base);
    await transitionProject({ ...base, status: 'running', operationJournal: journal });
    const stopping = await beginStopProject({ ...base, targetStatus });
    const input = { directory: dir, project, journal, exitedPids: [12345], signal: 'SIGTERM', isAlive: () => false };
    assert.equal(await markInterruptedRecovery(input), null);
    assert.deepEqual((await readState(dir)).projects[project], stopping.result);
    const stopped = await finishStopProject({ ...base, targetStatus, stopRevision: stopping.result.stopRevision });
    assert.equal(await markInterruptedRecovery(input), null);
    assert.deepEqual((await readState(dir)).projects[project], stopped.result);
  }
});

test('malformed persisted state fails closed rather than losing project ownership', async t => {
  for (const invalid of [
    { schemaVersion: 1, revision: 1, projects: [] },
    { schemaVersion: 1, revision: '1', projects: {} },
    { schemaVersion: 1, revision: 1, projects: { '/some/project': { status: 'nonsense' } } },
  ]) {
    const dir = await directory(t);
    await writeFile(join(dir, '000000000001.json'), JSON.stringify(invalid));
    await assert.rejects(readState(dir), /Invalid local runtime state/);
    await assert.rejects(updateState(dir, state => { state.count = 1; }), /Invalid local runtime state/);
  }
});

test('work assessment survives waiting, drain and explicit recovery without weakening its floor', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const waiting = await transitionProject({ ...base, status: 'waiting', stage: 'implement', workAssessment: 'high-risk' });
  assert.equal(waiting.result.workAssessment.risk, 'high');
  await assert.rejects(transitionProject({ ...base, status: 'running', workAssessment: { risk: 'low' } }), /Work type/u);
  assert.equal((await readState(dir)).revision, waiting.state.revision);
  const paused = await stopProject(base, 'paused');
  const recovered = await resumeProject({ ...base, expectedRevision: paused.state.revision });
  assert.equal(recovered.result.workAssessment.risk, 'high');
  assert.equal(recovered.result.stage, 'implement');
});

test('a current owner can work without native identity, while a legacy or recycled PID cannot impersonate it', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  const first = await claimProject(base);
  assert.ok(first.result.ownerNonce);
  const unknown = await updateState(dir, state => { delete state.projects[base.project].processIdentity; });
  assert.equal(unknown.result, undefined);
  assert.equal((await claimProject(base)).result.ownerId, base.ownerId);
  assert.equal((await transitionProject({ ...base, status: 'waiting' })).result.status, 'waiting');
  await updateState(dir, state => { delete state.projects[base.project].ownerNonce; });
  assert.deepEqual(recoveryCandidates(await readState(dir)), []);
  await assert.rejects(claimProject(base), /identity cannot be verified/u);
  await assert.rejects(transitionProject({ ...base, status: 'running' }), /identity cannot be verified/u);
  await assert.rejects(resumeProject({ ...base, expectedRevision: (await readState(dir)).revision,
    reconciled: true }), /live owner/u);
});

test('a different process cannot mutate ownership by supplying the live owner PID and session', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  const script = `
    import { transitionProject } from './src/state.mjs';
    const request = JSON.parse(process.env.AI_TEST_OWNER);
    try { await transitionProject({ ...request, status: 'waiting' }); process.exitCode = 1; }
    catch (error) { if (!/identity cannot be verified/.test(error.message)) process.exitCode = 2; }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 10000, env: { ...process.env, AI_TEST_OWNER: JSON.stringify({ ...base, pid: process.pid }) },
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal((await readState(dir)).projects[base.project].status, 'running');
  assert.equal((await transitionProject({ ...base, status: 'waiting' })).result.status, 'waiting');
});

test('a recycled PID remains a reconciliation candidate and only one claimant can replace it', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'session' };
  const first = await claimProject(base);
  if (!first.result.processIdentity) return t.skip('Native process identity is unavailable');
  const identity = first.result.processIdentity;
  const oldStart = identity.platform === 'linux' ? String(BigInt(identity.start) + 1n) :
    identity.start === 'Mon Dec 28 07:42:45 2026' ? 'Tue Dec 29 07:42:45 2026' : 'Mon Dec 28 07:42:45 2026';
  const stale = await updateState(dir, state => {
    state.projects[base.project].processIdentity.start = oldStart;
    state.projects[base.project].ownerNonce = '11111111-2222-4333-8444-555555555555';
  });
  assert.equal(recoveryCandidates(stale.state).length, 1);
  await assert.rejects(claimProject(base), /reconcile/u);
  const claim = { ...base, expectedRevision: stale.state.revision, reconciled: true };
  const attempts = await Promise.allSettled([resumeProject(claim), resumeProject(claim)]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  const result = (await readState(dir)).projects[base.project];
  assert.equal(result.status, 'running');
  assert.equal(result.pid, process.pid);
  assert.equal(result.processIdentity.start, identity.start);
  assert.equal(result.ownerNonce, first.result.ownerNonce);
});

test('a quota wake requires a drained quota wait, matching session, journal and supervisor token', async t => {
  const dir = await directory(t);
  const journal = join(dir, 'operations.jsonl');
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'session', pid: 441001 };
  await claimProject(base);
  const waiting = await transitionProject({ ...base, status: 'waiting', stage: 'verify',
    sessionPath: '/saved.jsonl', operationJournal: journal, quotaWait: true });
  assert.equal(waiting.result.quotaWait, true);
  const drained = await settleWaitingProject({ ...base, stage: 'verify', sessionPath: '/saved.jsonl',
    expectedRevision: waiting.state.revision });
  const supervisor = { token: 'supervisor-token', pid: 441003, processIdentity: {
    version: 1, platform: 'linux', boot: '01234567-89ab-cdef-0123-456789abcdef', start: '12345',
  } };
  for (const change of [{ pid: -1 }, { token: '' }, { processIdentity: undefined }]) {
    await assert.rejects(updateState(dir, state => {
      state.projects[base.project].supervisor = { ...supervisor, ...change };
    }), /Invalid local runtime state/);
  }
  const registered = await updateState(dir, state => { state.projects[base.project].supervisor = supervisor; },
    { expectedRevision: drained.state.revision });
  const resume = { ...base, pid: 441002, operationJournal: journal, expectedRevision: registered.state.revision,
    reconciled: true, quotaWake: true, isAlive: () => false, supervisorToken: 'supervisor-token' };
  for (const change of [{ supervisorToken: undefined }, { supervisorToken: 'other' }, { quotaWake: false },
    { ownerId: 'other' }, { policyRevision: 'different' }, { operationJournal: join(dir, 'other.jsonl') }]) {
    await assert.rejects(resumeProject({ ...resume, ...change }));
  }
  await assert.rejects(resumeProject({ ...resume, isAlive: () => true }), /live owner|already active/u);
  const outcomes = await Promise.allSettled([resumeProject(resume), resumeProject(resume)]);
  assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
  const saved = (await readState(dir)).projects[base.project];
  assert.equal(saved.status, 'running');
  assert.equal(saved.stage, 'verify');
  assert.equal(saved.operationJournal, journal);
  assert.equal(saved.quotaWait, undefined);
  assert.equal(saved.supervisor.token, 'supervisor-token');
  const manual = await resumeProject({ ...resume, ownerId: 'manual', pid: 441003,
    expectedRevision: (await readState(dir)).revision, quotaWake: false, supervisorToken: undefined,
    operationJournal: undefined });
  assert.equal(manual.result.supervisor, undefined);
  assert.equal(manual.result.operationJournal, undefined);
  assert.ok(drained.result.drained);
});

test('quota wake rejects unauthorised waits and stop or cancellation fences', async t => {
  for (const change of [
    { quotaWait: undefined }, { drained: false }, { stopIntent: 'cancelled' },
    { interruptionSignal: 'SIGTERM' }, { completionReconcile: true },
  ]) {
    const dir = await directory(t);
    const journal = join(dir, 'operations.jsonl');
    const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'session', pid: 442001 };
    await claimProject(base);
    await transitionProject({ ...base, status: 'waiting', stage: 'implement', sessionPath: '/saved.jsonl',
      operationJournal: journal, quotaWait: true });
    await settleWaitingProject({ ...base, stage: 'implement', sessionPath: '/saved.jsonl' });
    const current = await updateState(dir, state => Object.assign(state.projects[base.project], change));
    await assert.rejects(resumeProject({ ...base, pid: 442002, operationJournal: journal,
      expectedRevision: current.state.revision, reconciled: true, quotaWake: true, isAlive: () => false }),
    /same active session/u);
  }
});

test('only the live RPC owner can continue a confirmed quota wait at the inspected revision', async t => {
  const base = { directory: await directory(t), project: await directory(t), taskId: 'P-1', policyRevision: 'r',
    ownerId: 'session', stage: 'implement', sessionPath: '/saved.jsonl' };
  await claimProject(base);
  const wait = await transitionProject({ ...base, status: 'waiting', quotaWait: true });
  await assert.rejects(continueWaitingProject({ ...base, expectedRevision: wait.state.revision }));
  const ready = await settleWaitingProject(base);
  const expectedRevision = ready.state.revision;
  for (const change of [{ expectedRevision: expectedRevision - 1 }, { ownerId: 'other' }, { stage: 'review' },
    { sessionPath: '/other.jsonl' }, { policyRevision: 'other' }, { pid: process.pid + 1 }]) {
    await assert.rejects(continueWaitingProject({ ...base, expectedRevision, ...change }));
  }
  await assert.rejects(resumeProject({ ...base, expectedRevision }), /already active/u);
  const claimed = await continueWaitingProject({ ...base, expectedRevision });
  assert.equal(claimed.result.status, 'running');
  assert.equal(claimed.result.drained, false);
  assert.equal(claimed.result.quotaWait, undefined);
  await assert.rejects(continueWaitingProject({ ...base, expectedRevision: claimed.state.revision }));
});

test('only an explicitly marked quota wait retains a wake flag', async t => {
  const base = { directory: await directory(t), project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'session' };
  await claimProject(base);
  assert.equal((await transitionProject({ ...base, status: 'waiting' })).result.quotaWait, undefined);
  assert.equal((await transitionProject({ ...base, status: 'waiting', quotaWait: true })).result.quotaWait, true);
  assert.equal((await transitionProject({ ...base, status: 'waiting' })).result.quotaWait, undefined);
  await transitionProject({ ...base, status: 'waiting', quotaWait: true });
  assert.equal((await transitionProject({ ...base, status: 'running' })).result.quotaWait, undefined);
  await assert.rejects(transitionProject({ ...base, status: 'running', quotaWait: true }), /requires waiting/u);
});
