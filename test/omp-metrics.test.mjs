import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { measureHistories } from '../scripts/eval/omp-metrics.mjs';

async function temporary(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ai-setup-omp-metrics-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function history(id, parentSession) {
  let number = 0;
  const time = () => new Date(Date.UTC(2026, 11, 1, 0, 0, number++)).toISOString();
  const rows = [{ type: 'session', id, timestamp: time(), cwd: '/private/example' }];
  if (parentSession !== undefined) rows[0].parentSession = parentSession;
  const put = (type, fields) => rows.push({ type, id: `event-${id}-${number}`, timestamp: time(), ...fields });
  const flow = (taskId, stage = 'plan', extra = {}) => put('custom', {
    customType: 'ai-setup.flow.v1',
    data: { taskId, stage, completionPending: false, stopped: false, needsReconcile: false, ...extra },
  });
  const answer = (content = [], extra = {}) => put('message', { message: {
    role: 'assistant', provider: 'openai-codex', model: 'gpt-test',
    usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 0 },
    duration: 100, stopReason: 'toolUse', content, ...extra,
  } });
  const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
  const result = (id, toolName, status, isError, content = []) => put('message', { message: {
    role: 'toolResult', toolCallId: id, toolName, isError, details: status ? { status } : {}, content,
  } });
  return { rows, put, flow, answer, call, result };
}

const write = (file, rows) => writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const downgrade = [{ type: 'text', text: 'A model cannot lower declared task complexity or risk. Ask the operator.' }];

test('separates sequential tasks, finds the confirmed quick denial, and omits private data', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('opaque-session-should-not-leak');
  h.flow(null);
  h.answer([{ type: 'text', text: 'PRIVATE USER PROMPT' }]);
  h.flow('PRIVATE-TASK-ONE');
  h.answer([h.call('stage-1', 'flow_stage', { stage: 'implement' })]);
  h.result('stage-1', 'flow_stage', 'selected', false);
  h.flow('PRIVATE-TASK-ONE', 'implement');
  h.answer([h.call('edit-1', 'edit', { text: 'PRIVATE FILE CONTENT' })]);
  h.flow('PRIVATE-TASK-ONE', 'review');
  h.answer([h.call('finish-1', 'flow_task', { action: 'finish' })]);
  h.result('finish-1', 'flow_task', 'completion_pending', false);
  h.flow('PRIVATE-TASK-ONE', 'review', { stopped: true, stopStatus: 'completed', completionEvidence: { secret: 'PRIVATE EVIDENCE' } });
  h.flow(null);
  h.answer([h.call('bad-quick', 'flow_stage', { stage: 'plan', work: 'quick' })]);
  h.result('bad-quick', 'flow_stage', 'blocked', true, downgrade);
  h.flow('PRIVATE-TASK-TWO');
  h.answer([], { stopReason: 'stop' });
  await write(root, h.rows);
  const value = await measureHistories([root], { evidence: [{
    history: 0, task: 1, accepted: true, checksPassed: 2, checksFailed: 0,
    manualInterventions: 1, reviewFixes: 1, incidents: { quota: 1, cancellation: 0 },
  }] });
  assert.equal(value.status, 'complete');
  assert.equal(value.totals.answers, 6);
  assert.equal(value.totals.controls, 3);
  assert.equal(value.totals.blocked, 1);
  assert.equal(value.totals.waiting, 0);
  assert.equal(value.totals.quickDenials, 1);
  assert.equal(value.totals.quickDenialsAfterPriorFinish, 1);
  assert.equal(value.totals.finishCheckpoints, 1);
  const [record] = value.histories;
  assert.equal(record.tasks.length, 2);
  assert.equal(record.unattributed.quickDenialsAfterPriorFinish, 1);
  assert.equal(record.tasks[0].evidence.accepted, true);
  assert.equal(record.tasks[0].evidence.manualInterventions, 1);
  assert.equal(record.tasks[0].evidence.incidents.quota, 1);
  assert.equal(record.tasks[0].evidence.incidents.authentication, null);
  assert.equal(record.tasks[1].evidence.accepted, null);
  assert.equal(record.tasks[1].evidence.source, 'unknown');
  assert.deepEqual(record.byWorkProfile.map(p => [p.key, p.controls, p.quickDenials]), [
    ['omitted', 2, 0], ['quick', 1, 1],
  ]);
  const serialized = JSON.stringify(value);
  for (const secret of [root, dir, 'PRIVATE', 'opaque-session-should-not-leak', 'stage-1', 'bad-quick']) {
    assert.ok(!serialized.includes(secret), `unexpected disclosure of ${secret}`);
  }
});

test('includes nested child sessions and helper usage without counting duplicate inputs twice', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const childDir = path.join(dir, 'root');
  const child = path.join(childDir, 'child.jsonl');
  const grandDir = path.join(childDir, 'child');
  const grand = path.join(grandDir, 'grand.jsonl');
  await mkdir(grandDir, { recursive: true });
  const main = history('root');
  main.flow('one', 'research');
  main.answer();
  const childHistory = history('child', '../root.jsonl');
  childHistory.flow('one', 'research');
  childHistory.answer();
  childHistory.put('model_usage', {
    provider: 'openai-codex', model: 'gpt-test',
    usage: { input: 2, output: 1, cacheRead: 4, cacheWrite: 0 }, duration: 10,
  });
  const grandHistory = history('grand', '../child.jsonl');
  grandHistory.flow('one', 'research');
  grandHistory.answer();
  await write(root, main.rows);
  await write(child, childHistory.rows);
  await write(grand, grandHistory.rows);
  await write(path.join(childDir, 'changes.jsonl'), [{ type: 'change', privateText: 'DO-NOT-PRINT' }]);
  const value = await measureHistories([root, root]);
  assert.equal(value.status, 'complete');
  assert.equal(value.completeness.duplicateInputs, 1);
  assert.equal(value.histories[0].sessions, 3);
  assert.equal(value.histories[1].status, 'duplicate-input');
  assert.equal(value.totals.answers, 3);
  assert.equal(value.totals.helperRecords, 1);
  assert.equal(value.totals.helperAnswers, 1);
  assert.equal(value.totals.input, 32);
  assert.equal(value.totals.output, 7);
  assert.equal(value.totals.cacheRead, 13);
  assert.equal(value.histories[0].tasks.length, 1);
  assert.equal(value.histories[0].tasks[0].totals.answers, 3);
  assert.deepEqual(value.histories[0].byRole.map(item => item.key), ['child', 'childHelper', 'main']);
  assert.ok(!JSON.stringify(value).includes('DO-NOT-PRINT'));
});

test('reports missing fields and missing histories as unknown while retaining observed lower bounds', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.flow('one');
  h.answer([], { usage: { input: 4, output: 1, cacheRead: 2 } });
  h.put('model_usage', {
    provider: 'openai-codex', model: 'gpt-test', usage: { input: 3, cacheRead: 1, cacheWrite: 0 }, duration: 40,
  });
  await write(root, h.rows);
  const completeFile = await measureHistories([root]);
  assert.equal(completeFile.totals.answers, 1);
  assert.equal(completeFile.totals.input, 7);
  assert.equal(completeFile.totals.output, null);
  assert.equal(completeFile.totals.cacheWrite, null);
  assert.equal(completeFile.totals.helperAnswers, null);
  assert.equal(completeFile.completeness.missingUsage.output, 1);
  assert.equal(completeFile.completeness.missingUsage.cacheWrite, 1);
  assert.equal(completeFile.completeness.knownUsage.output, 1);
  const missingFile = await measureHistories([root, null]);
  assert.equal(missingFile.status, 'partial');
  assert.equal(missingFile.histories[1].status, 'no-history');
  assert.equal(missingFile.totals.answers, null);
  assert.equal(missingFile.totals.input, null);
  assert.equal(missingFile.completeness.knownCounts.answers, 1);
  assert.equal(missingFile.completeness.knownUsage.input, 7);
});

test('does not infer control outcomes or a quick denial from missing tool results and text', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.flow('one');
  h.answer([h.call('call-1', 'flow_stage', { stage: 'plan', work: 'quick' })]);
  h.result('call-1', 'flow_stage', 'blocked', true);
  h.answer([h.call('call-2', 'flow_task', { action: 'activate', work: 'feature' })]);
  await write(root, h.rows);
  const value = await measureHistories([root]);
  assert.equal(value.totals.controls, 2);
  assert.equal(value.totals.blocked, null);
  assert.equal(value.totals.waiting, null);
  assert.equal(value.totals.quickDenials, null);
  assert.equal(value.completeness.knownCounts.blocked, 1);
  assert.equal(value.completeness.unresolvedControls, 1);
  assert.equal(value.completeness.unknownQuickDenials, 1);
});

test('does not count a cancellation checkpoint as completed even if earlier evidence exists', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.flow('one');
  h.answer([h.call('finish', 'flow_task', { action: 'finish' })]);
  h.result('finish', 'flow_task', 'completion_pending', false);
  h.flow('one', 'review', { stopped: true, stopStatus: 'cancelled', completionEvidence: {} });
  h.flow(null);
  h.answer([h.call('bad-quick', 'flow_stage', { stage: 'plan', work: 'quick' })]);
  h.result('bad-quick', 'flow_stage', 'blocked', true, downgrade);
  await write(root, h.rows);
  const value = await measureHistories([root]);
  assert.equal(value.totals.finishCheckpoints, 0);
  assert.equal(value.totals.quickDenials, 1);
  assert.equal(value.totals.quickDenialsAfterPriorFinish, 0);
});

test('recognizes a blocked activation from details.reason and counts escalation separately', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.flow(null);
  h.answer([h.call('quick', 'flow_task', { action: 'activate', work: 'quick' })]);
  h.put('message', { message: {
    role: 'toolResult', toolCallId: 'quick', toolName: 'flow_task', isError: true,
    details: { status: 'blocked', reason: 'A model cannot lower declared task complexity or risk.' }, content: [],
  } });
  h.flow('one', 'review');
  h.answer([h.call('fix', 'flow_stage', { stage: 'implement' })]);
  h.result('fix', 'flow_stage', 'selected', false);
  h.flow('one', 'implement');
  h.answer([h.call('escalate', 'flow_stage', { stage: 'escalate' })]);
  h.result('escalate', 'flow_stage', 'selected', false);
  await write(root, h.rows);
  const value = await measureHistories([root]);
  assert.equal(value.totals.quickDenials, 1);
  assert.equal(value.totals.escalationCalls, 1);
  assert.equal(value.totals.returnsToImplementAfterReview, 1);
});

test('keeps a zero-output aborted response separate from a completed answer', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.answer([], {
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    duration: undefined, stopReason: 'aborted',
  });
  await write(root, h.rows);
  const value = await measureHistories([root]);
  assert.equal(value.histories[0].status, 'no-answer');
  assert.equal(value.totals.answers, 0);
  assert.equal(value.totals.emptyResponses, 1);
  assert.equal(value.totals.aborted, 1);
  assert.equal(value.totals.responseDurationMs, null);
});

test('records observed waiting by matching task and stage without inferring completion', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.flow('one', 'implement');
  h.answer([h.call('wait-1', 'flow_stage', { stage: 'review' })]);
  h.result('wait-1', 'flow_stage', 'waiting', true);
  h.answer([h.call('other-1', 'flow_stage', { stage: 'verify' })]);
  h.result('other-1', 'flow_stage', 'selected', false);
  h.answer([h.call('resume-1', 'flow_stage', { stage: 'review' })]);
  h.result('resume-1', 'flow_stage', 'selected', false);
  await write(root, h.rows);
  const value = await measureHistories([root]);
  assert.equal(value.totals.waiting, 1);
  assert.equal(value.totals.pairedWaits, 1);
  assert.equal(value.totals.openWaits, 0);
  assert.equal(value.totals.pairedWaitMs, 4000);
  assert.equal(value.histories[0].tasks[0].evidence.accepted, null);
});

test('rejects broken child ancestry, duplicate session identities, and symlinks', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const duplicate = path.join(dir, 'duplicate.jsonl');
  const rootData = history('same-id');
  rootData.answer();
  await write(root, rootData.rows);
  await write(duplicate, rootData.rows);
  const duplicateValue = await measureHistories([root, duplicate]);
  assert.equal(duplicateValue.status, 'partial');
  assert.equal(duplicateValue.histories[1].status, 'duplicate-session');
  assert.equal(duplicateValue.totals.answers, null);
  assert.equal(duplicateValue.completeness.knownCounts.answers, 1);
  const childDir = path.join(dir, 'root');
  await mkdir(childDir);
  const childData = history('child', '../../elsewhere.jsonl');
  childData.answer();
  await write(path.join(childDir, 'child.jsonl'), childData.rows);
  const badAncestry = await measureHistories([root]);
  assert.equal(badAncestry.status, 'partial');
  assert.equal(badAncestry.histories[0].status, 'invalid-history');
  const link = path.join(dir, 'symlink.jsonl');
  await symlink(root, link);
  const symlinkValue = await measureHistories([link]);
  assert.equal(symlinkValue.status, 'partial');
  assert.equal(symlinkValue.histories[0].status, 'invalid-history');
  for (const value of [duplicateValue, badAncestry, symlinkValue]) {
    assert.ok(!JSON.stringify(value).includes(dir));
  }
});

test('ignores exact repeated events and marks conflicting repeated IDs and malformed lines incomplete', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.answer();
  h.rows.push(structuredClone(h.rows[1]));
  await write(root, h.rows);
  const repeated = await measureHistories([root]);
  assert.equal(repeated.status, 'complete');
  assert.equal(repeated.totals.answers, 1);
  h.rows.push({ ...h.rows[1], message: { ...h.rows[1].message, usage: { input: 999, output: 1 } } });
  await writeFile(root, h.rows.map(row => JSON.stringify(row)).join('\n') + '\n{\n');
  const conflict = await measureHistories([root]);
  assert.equal(conflict.status, 'partial');
  assert.equal(conflict.totals.answers, null);
  assert.equal(conflict.completeness.knownCounts.answers, 1);
  assert.equal(conflict.histories[0].issues.malformedRows, 2);
});

test('flags task ID reuse and does not attribute new work to the completed task', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.flow('same');
  h.answer([h.call('finish', 'flow_task', { action: 'finish' })]);
  h.result('finish', 'flow_task', 'completion_pending', false);
  h.flow('same', 'review', { stopped: true, stopStatus: 'completed', completionEvidence: {} });
  h.flow(null);
  h.flow('same', 'implement');
  h.answer();
  await write(root, h.rows);
  const value = await measureHistories([root]);
  assert.equal(value.totals.answers, 2);
  assert.equal(value.totals.ambiguousTaskEvents, 1);
  assert.equal(value.histories[0].tasks[0].totals.answers, 1);
  assert.equal(value.histories[0].unattributed.answers, 1);
});

test('checks evidence schema and keeps unmatched acceptance visibly unknown', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.flow('one');
  h.answer();
  await write(root, h.rows);
  const value = await measureHistories([root], { evidence: [{ history: 0, task: 2, accepted: true }] });
  assert.equal(value.status, 'partial');
  assert.equal(value.completeness.unmatchedEvidence, 1);
  assert.equal(value.histories[0].tasks[0].evidence.accepted, null);
  await assert.rejects(() => measureHistories([root], { evidence: [{ history: 0, task: 1, accepted: 'yes' }] }));
  await assert.rejects(() => measureHistories([root], { evidence: [{
    history: 0, task: 1, incidents: { quota: -1 },
  }] }));
  await assert.rejects(() => measureHistories([root], { evidence: [
    { history: 0, task: 1 }, { history: 0, task: 1 },
  ] }));
  assert.equal((await measureHistories([])).status, 'no-data');
});

test('marks overflow unknown instead of reporting an imprecise token sum', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.flow('one');
  h.answer([], { usage: { input: Number.MAX_SAFE_INTEGER, output: 1, cacheRead: 0, cacheWrite: 0 } });
  h.answer([], { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
  await write(root, h.rows);
  const value = await measureHistories([root]);
  assert.equal(value.totals.input, null);
  assert.equal(value.completeness.missingUsage.input, 1);
  assert.equal(value.completeness.knownUsage.input, Number.MAX_SAFE_INTEGER);
});

test('does not trust events preceding a session header', async t => {
  const dir = await temporary(t);
  const root = path.join(dir, 'root.jsonl');
  const h = history('one');
  h.answer();
  await write(root, [h.rows[1], h.rows[0]]);
  const value = await measureHistories([root]);
  assert.equal(value.status, 'partial');
  assert.equal(value.histories[0].status, 'invalid-history');
  assert.equal(value.totals.answers, null);
});
