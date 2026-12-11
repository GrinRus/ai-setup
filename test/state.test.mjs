import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readState, updateState, claimProject, transitionProject, beginStopProject, finishStopProject, resumeProject, recoveryCandidates, setPriority, orderedWaitingProjects } from '../src/state.mjs';

async function directory(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(), 'ai-state-')));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function stopProject(base, targetStatus, details = {}) {
  await beginStopProject({ ...base, targetStatus, ...details });
  return finishStopProject({ ...base, targetStatus });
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

test('explicit continuation cannot steal a live owner or reopen a completed task', async t => {
  const dir = await directory(t);
  const base = { directory: dir, project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  const first = await claimProject(base);
  await assert.rejects(resumeProject({ ...base, ownerId: 'other', expectedRevision: first.state.revision, reconciled: true, isAlive: () => true }), /live owner/);
  const done = await stopProject(base, 'completed');
  await assert.rejects(resumeProject({ ...base, expectedRevision: done.state.revision, reconciled: true }), /completed/);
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
  const stopped = await finishStopProject({ ...base, targetStatus: 'cancelled' });
  assert.equal(stopped.result.drained, true);
  assert.equal(stopped.result.status, 'cancelled');
});

test('a completion withdrawn after drain can pause and resume but a pause can never be upgraded', async t => {
  const base = { directory: await directory(t), project: await directory(t), taskId: 'P-1', policyRevision: 'r', ownerId: 'first' };
  await claimProject(base);
  await beginStopProject({ ...base, targetStatus: 'completed' });
  await assert.rejects(finishStopProject({ ...base, ownerId: 'other', targetStatus: 'paused' }), /ownership changed/u);
  const paused = await finishStopProject({ ...base, targetStatus: 'paused', reason: 'Inputs changed' });
  assert.equal(paused.result.stopIntent, 'paused');
  assert.equal(paused.result.status, 'paused');
  assert.equal(paused.result.drained, true);
  assert.equal(paused.result.reason, 'Inputs changed');
  await resumeProject({ ...base, expectedRevision: paused.state.revision });
  await beginStopProject({ ...base, targetStatus: 'paused' });
  await assert.rejects(finishStopProject({ ...base, targetStatus: 'completed' }), /Stop intent changed/u);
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
  await beginStopProject({ ...base, targetStatus: 'cancelled' });
  await assert.rejects(finishStopProject({ ...base, targetStatus: 'paused' }), /Stop intent changed/u);
  const stopped = await finishStopProject({ ...base, targetStatus: 'cancelled' });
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
  await beginStopProject({ ...base, targetStatus: 'paused' });
  const paused = await finishStopProject({ ...base, targetStatus: 'paused' });
  const recovered = await resumeProject({ ...base, expectedRevision: paused.state.revision });
  assert.equal(recovered.result.workAssessment.risk, 'high');
  assert.equal(recovered.result.stage, 'implement');
});
