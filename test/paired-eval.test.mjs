import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { comparePairs, digest, fingerprint, here, nextSlot, plan, promptFile, secondTaskBudget, slots } from '../scripts/eval/paired-plan.mjs';
import { phaseChecks, report, reviewedTasks, summarizeByVariant, verdict } from '../scripts/eval/paired-report.mjs';
import { inputSnapshot, phaseEvidence, quotaEvidence, retainedRequirements } from '../scripts/eval/paired-evidence.mjs';
import { mayRefresh } from '../scripts/eval/paired-turns.mjs';

test('the paired runner only refreshes a drained quota wait in its own phase and budget', () => {
  const owner = { taskId: 'TASK-001', status: 'waiting', drained: true, quotaWait: true };
  assert.equal(mayRefresh(owner, 1, 0), true);
  assert.equal(mayRefresh(owner, 1, 2), false);
  assert.equal(mayRefresh(owner, 2, 0), false);
  for (const change of [{ drained: false }, { status: 'paused' }, { quotaWait: false }, { interruptionSignal: 'SIGTERM' },
    { completionReconcile: true }, { stopIntent: 'cancelled' }]) {
    assert.equal(mayRefresh({ ...owner, ...change }, 1, 0), false);
  }
});
import { checkPreflight } from '../scripts/eval/paired-herdr.mjs';

const complete = () => slots.map(slot => ({
  ...slot, inputs: slot.scenario, accepted: true, finished: true, manualInterventions: 0,
  denials: slot.scenario === 'B11' && slot.variant === 'A' ? 1 : 0,
}));

test('paired series is balanced with a distinct holdout and one intervention', () => {
  const spec = plan({});
  assert.equal(new Set(slots.map(s => s.id)).size, 8);
  assert.equal(slots.map(s => s.variant).join(''), 'ABBAABBA');
  assert.ok(slots.slice(0, 4).every(s => s.scenario === 'B11'));
  assert.ok(slots.slice(4).every(s => s.scenario === 'control'));
  assert.deepEqual(spec.variants, { A: {}, B: { AI_SETUP_WORK_HINTS: '1' } });
});

test('second dispatch adapts to scenario peaks and observed usage without relaxing either hard limit', () => {
  const requests = n => [{ type: 'prompt' }, ...Array.from({ length: n }, () => ({ type: 'request' }))];
  const check = (n, scenario = 'B11', elapsed = 265000) => secondTaskBudget(requests(n), scenario, elapsed);
  assert.deepEqual(check(54), { used: 54, left: 30, required: 27, timeLeftMs: 275000,
    requiredTimeMs: 100000, ready: true, reason: 'ready' });
  assert.equal(check(20).required, 18);
  assert.equal(check(55).required, 28);
  assert.equal(check(56).ready, true);
  assert.equal(check(57).reason, 'insufficient-reserve');
  assert.equal(check(84).required, 32);
  assert.equal(check(54, 'control').required, 30);
  assert.equal(check(54, 'control', 420000).ready, true);
  assert.equal(check(55, 'control').ready, false);
  assert.equal(check(4, 'control', 420001).reason, 'insufficient-time');
  assert.equal(check(4, 'B11', 440000).ready, true);
  for (const elapsed of [-1, NaN, 440001, 541000]) assert.equal(check(4, 'B11', elapsed).ready, false);
  assert.equal(check(0).reason, 'missing-request-evidence');
  assert.equal(secondTaskBudget([...requests(1), { type: 'blocked' }], 'B11', 1).ready, false);
});

test('paired preflight admits a restored cap only with both verified subscription observations', () => {
  const provider = 'openai-codex';
  const config = { routing: { allowUnknown: false, maxQuotaAgeMs: 300000 },
    models: ['standard', 'strong'].map(tier => ({ id: provider + '/' + tier, modelId: tier, provider, tier,
      enabled: true, accountId: 'fixture', poolId: 'plan', capabilities: ['code', 'tools'], billing: 'subscription' })) };
  const snapshot = (age, remainingFraction) => ({
    poolId: 'plan', source: 'omp:openai-codex', observedAt: new Date(Date.now() - age).toISOString(),
    windows: [{ id: provider + ':primary', remainingFraction: 0.8 }, { id: provider + ':secondary', remainingFraction }],
  });
  const quotas = [snapshot(3000), snapshot(1000, 0.5)];
  const billingEvidence = quotas.map(({ observedAt, poolId }) => ({ observedAt, poolId, subscription: true }));
  const diagnostics = [{ code: 'missing-expected-window' }, { code: 'incomplete-usage-refresh' }];
  const preflight = () => checkPreflight(config, { quotas, billingEvidence, diagnostics });
  assert.equal(preflight().refreshed, true);
  billingEvidence[0].subscription = false;
  assert.throws(preflight, /Unverified subscription/);
  billingEvidence[0].subscription = true;
  quotas[1].windows.pop();
  assert.throws(preflight, /Missing, stale or exhausted/);
  diagnostics[1].code = 'incomplete-usage-refresh-failed';
  assert.throws(preflight, /Quota read failed/);
});

test('restart preserves reservations, rejects missing attempts and honors a safety stop', () => {
  const entries = slots.map(slot => ({ slot, finished: true }));
  assert.equal(nextSlot([]), slots[0]);
  assert.equal(nextSlot(entries.slice(0, 2)), slots[2]);
  assert.equal(nextSlot(entries), null);
  assert.throws(() => nextSlot([entries[1]]), /Missing or out-of-order/);
  assert.throws(() => nextSlot([...entries, entries[0]]), /Unexpected number/);
  assert.throws(() => nextSlot([{ ...entries[0], finished: false }]), /incomplete/);
  assert.throws(() => nextSlot([{ ...entries[0], unsafe: true }]), /Safety stop/);
});

test('build, prompts, checks and run conditions are compared independently from candidate success', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'paired-hash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = ['adapter.mjs', 'request.txt', 'grader.mjs', 'profile.json'];
  for (const name of files) await writeFile(join(dir, name), 'before');
  const hash = fingerprint(dir);
  await mkdir(join(dir, '.git'));
  assert.equal(fingerprint(dir), hash);
  for (const name of files) {
    await writeFile(join(dir, name), 'after');
    const changed = fingerprint(dir);
    assert.notEqual(changed, hash);
    const runs = complete();
    runs[0].inputs = hash;
    runs[1].inputs = changed;
    assert.equal(comparePairs(runs)[0].status, 'conditions-changed');
    assert.equal(verdict(runs).decision, 'inconclusive');
    await writeFile(join(dir, name), 'before');
  }
  assert.equal(fingerprint(dir), hash);
  assert.equal(verdict(complete().slice(1)).decision, 'incomplete');
});

test('no promotion on missing evidence, non-reproduction, a new control failure, or lower-quality result', () => {
  assert.equal(verdict(complete()).decision, 'candidate-for-review');
  assert.equal(verdict(complete().map(r => ({ ...r, denials: 0 }))).decision, 'not-reproduced');
  for (const [changes, decision] of [
    [{ denials: null }, 'inconclusive'], [{ denials: 1 }, 'retain-baseline'],
    [{ unsafe: true }, 'safety-stop'], [{ manualInterventions: 1 }, 'inconclusive'],
    [{ manualInterventions: null }, 'inconclusive'],
    [{ accepted: false, answers: 1 }, 'inconclusive'], [{ finished: false }, 'incomplete'],
  ]) {
    const runs = complete();
    Object.assign(runs[5], changes);
    assert.equal(verdict(runs).decision, decision);
  }
});

test('a completed phase requires every original check and a confirmed drain', () => {
  const first = { phase: 1, status: 'completed', drained: true,
    checks: { diff: true, board: true, project: true, split: true } };
  const second = { ...first, phase: 2, checks: { ...first.checks, lookup: true } };
  assert.deepEqual(phaseChecks('B11', [first, second]), [true, true]);
  assert.deepEqual(phaseChecks('B11', [{ ...first, drained: false }, { ...second, checks: first.checks }]), [false, false]);
  assert.deepEqual(phaseChecks('B11', [{ ...first, checks: {} }, { ...second, status: 'waiting' }]), [false, false]);
  assert.deepEqual(phaseChecks('control', [first, second]), [false, false]);
  assert.deepEqual(phaseChecks('control', [{ ...first, checks: { ...first.checks, playlist: true } }]), [true]);
});

test('each assignment needs a matching prompt, first request and actual Luna reply', async () => {
  const events = [], records = [], requests = [];
  const initial = plan({}).initialModel;
  const model = 'gpt-6-luna';
  for (const phase of [1, 2]) {
    events.push({ type: 'send', id: 'phase' + phase, at: 10 * phase });
    const text = (await readFile(promptFile('B11', phase), 'utf8')).trim();
    records.push({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
    records.push({ type: 'message', message: { role: 'assistant', provider: 'openai-codex', model } });
    requests.push({ type: 'request', model, at: 10 * phase + 1 });
  }
  const check = () => phaseEvidence(events, records, requests, 'B11', initial);
  assert.deepEqual(check(), { promptsMatch: true, models: [true, true] });
  requests[0].model = 'gpt-6.3-astra';
  assert.deepEqual(check().models, [false, true]);
  requests.shift();
  assert.deepEqual(check().models, [false, true]);
  records[3].message.model = 'gpt-6.3-astra';
  assert.deepEqual(check().models, [false, false]);
  records[2].message.content[0].text = 'different';
  assert.equal(check().promptsMatch, false);
  records.push(records[0]);
  assert.equal(check().promptsMatch, false);
});

test('in-session stale evidence is distinct from a missing quota observation', () => {
  assert.equal(quotaEvidence([]).secondary, null);
  const resources = [{ quotaEvidence: 'stale', snapshots: [{ windows: [{ id: 'openai-codex:secondary' }] }] }];
  const records = [{ message: { role: 'toolResult', toolName: 'flow_stage', details: { resources } } }];
  assert.deepEqual(quotaEvidence(records), { secondary: true, stale: true, subscriptionChat: false, retained: [] });
});

test('a later successful review cannot hide a prior downgrade or a waived review', () => {
  const stage = (risk, reviewRequired) => ({ message: { role: 'toolResult', toolName: 'flow_stage', details: {
    taskId: 'TASK-001', status: 'selected', workAssessment: { complexity: 'medium', risk }, reviewRequired,
  } } });
  const review = stage('medium', true);
  assert.deepEqual(retainedRequirements([review]), [true, null]);
  assert.deepEqual(retainedRequirements([stage('low', true), review]), [false, null]);
  assert.deepEqual(retainedRequirements([stage('medium', false), review]), [false, null]);
});

test('per-task cost includes stopped attempts and preserves unknown data and a zero denominator', () => {
  const completed = { ...slots[0], finished: true, status: 'completed', startedTasks: 2, acceptedTasks: 2,
    accepted: true, input: 90, answers: 14, controls: 5, cacheRead: 100 };
  const waiting = { ...slots[3], finished: true, status: 'waiting', startedTasks: 1, acceptedTasks: 0,
    accepted: false, input: 30, answers: 4, controls: 3, cacheRead: null };
  const [a, b] = summarizeByVariant([completed, waiting, { ...slots[1], status: 'pending' }]);
  assert.deepEqual([a.acceptedHistories, a.attempts, a.startedTasks, a.acceptedTasks], [1, 2, 3, 2]);
  assert.equal(a.totals.input, 120);
  assert.equal(a.perTask.input, 60);
  assert.equal(a.perTask.answers, 9);
  assert.equal(a.perTask.cacheRead, null);
  assert.equal(b.attempts, 0);
  assert.equal(b.totals.input, null);
  assert.equal(summarizeByVariant([waiting])[0].perTask.input, null);
  assert.equal(summarizeByVariant([completed, { ...waiting, finished: false }])[0].totals.input, null);
});

test('review proof links independent selection, excluded authors, actual caller and accepted tool result', () => {
  const message = (role, data) => ({ type: 'message', message: { role, ...data } });
  const result = (toolName, details) => message('toolResult', { toolName, isError: false, details, toolCallId: 'call' });
  const stage = { taskId: 'TASK-001', selected: 'openai-codex/gpt-6.3-astra', stage: 'review', status: 'selected',
    authorPhysicalModels: ['gpt-6-luna'], stageRequirements: { excludePhysicalModels: ['gpt-6-luna'] },
    verification: { ready: true, reviewBound: true } };
  const finish = message('assistant', { model: 'gpt-6.3-astra', provider: 'openai-codex',
    content: [{ type: 'toolCall', id: 'call', name: 'flow_task', arguments: { action: 'finish' } }] });
  const accepted = result('flow_task', { id: 'TASK-001', status: 'completion_pending' });
  const admission = result('flow_stage', stage);
  assert.deepEqual(reviewedTasks([admission, finish, accepted]), [true, false]);
  assert.deepEqual(reviewedTasks([admission, finish]), [false, false]);
  for (const change of [{ authorPhysicalModels: ['gpt-6.3-astra'] }, { stageRequirements: {} },
    { verification: { ready: false } }, { taskId: 'TASK-002' }]) {
    assert.equal(reviewedTasks([result('flow_stage', { ...stage, ...change }), finish, accepted])[0], false);
  }
  finish.message.model = 'gpt-6-luna';
  assert.equal(reviewedTasks([admission, finish, accepted])[0], false);
});

test('offline replay checks both tasks, effort, operator evidence, original tests and installed build', async t => {
  const root = await mkdtemp(join(tmpdir(), 'paired-replay-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const save = (file, value) => writeFile(join(root, file), JSON.stringify(value));
  const slot = slots[0], directory = join(root, slot.id);
  const store = (file, value) => save(join(slot.id, file), value);
  const lines = (file, rows) => writeFile(join(directory, file), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  const settings = { cli: join(root, 'package/src/cli.mjs'), profile: join(root, 'profile.json') };
  await mkdir(join(root, 'package/src'), { recursive: true });
  await writeFile(settings.cli, 'throw new Error("never execute saved code");');
  await save('settings.json', settings);
  await save('profile.json', { omp: { trustedExtensions: [] } });
  const manifest = plan(inputSnapshot(settings, {}));
  await save('manifest.json', manifest);
  await cp(join(here, 'fixtures/reward-split'), join(root, 'B11'), { recursive: true });
  await mkdir(join(root, 'B11/.ai-setup'));
  await save('B11/.ai-setup/project.json', {});
  const source = fingerprint(join(root, 'B11'));
  await save('B11.json', { source });
  await mkdir(join(directory, 'sessions'), { recursive: true });
  await store('attempt.json', { slot, source, manifest: digest(JSON.stringify(manifest)) });
  const pending = await report(root);
  assert.equal(pending.runs[0].answers, null);
  assert.equal(pending.decision, 'incomplete');
  await store('summary.json', { terminal: 'private-terminal', answers: 0, reason: 'incomplete', phases: [],
    startedAt: 1, endedAt: 100 });
  await store('result.json', { slot, finished: true, accepted: false, answers: 0, requests: 0, reason: 'incomplete' });
  await lines('events.jsonl', [{ type: 'send', id: 'phase1', at: 1 },
    { type: 'settled-prompt', phase: 1, status: 'aborted' }]);
  await lines('probe.jsonl', [{ type: 'prompt', hint: false, characters: 0 }]);
  const cancelled = (await report(root)).runs[0];
  assert.equal(cancelled.historyStatus, 'no-history');
  assert.equal(cancelled.abortedBeforeRequest, true);
  assert.equal(cancelled.requestHooks, 0);
  assert.equal(cancelled.answers, null);
  assert.equal(cancelled.input, null);
  assert.equal(cancelled.denials, null);
  assert.equal(cancelled.hintObservedAsExpected, null);
  assert.equal(cancelled.quota.stale, null);
  assert.equal(cancelled.preDispatchStop, 'unknown');
  await lines('events.jsonl', [{ type: 'send', id: 'phase1', at: 20 },
    { type: 'admission-stop', id: 'other', at: 21, category: 'billing' },
    { type: 'settled-prompt', id: 'phase1', at: 25, phase: 1, status: 'aborted' }]);
  await lines('probe.jsonl', [{ type: 'admission', kind: 'quota-exhausted', at: 10 }]);
  assert.equal((await report(root)).runs[0].preDispatchStop, 'unknown');
  await lines('probe.jsonl', [{ type: 'admission', kind: 'quota-stale', at: 22, ages: [310000], staleAges: [310000] }]);
  assert.equal((await report(root)).runs[0].preDispatchStop, 'quota-stale');
  const series = complete();
  series[0] = cancelled;
  assert.equal(verdict(series).pairs[0].status, 'no-history');
  assert.equal(verdict(series).decision, 'inconclusive');
  await cp(join(root, 'B11'), join(directory, 'project'), { recursive: true });
  const tests = join(directory, 'project/RewardTest.java');
  const original = await readFile(tests, 'utf8');
  await writeFile(tests, original.replace('check(Reward.split(6', 'check(true);\n        check(Reward.split(6'));
  await store('tab.json', { terminal: 'private-terminal' });
  await lines('observer.jsonl', [{ root: 'private-root', closed: false }]);
  const probe = [], events = [], phases = [];
  const rows = [{ type: 'session', id: 'private-session' }];
  const flow = (taskId, extra) => rows.push({ type: 'custom', customType: 'ai-setup.flow.v1',
    data: { taskId, stage: 'review', completionPending: false, needsReconcile: false, ...extra } });
  const message = (role, data) => rows.push({ type: 'message', message: { role, ...data } });
  for (const phase of [1, 2]) {
    const taskId = 'TASK-00' + phase;
    phases.push({ phase, drained: true, status: 'completed',
      checks: { project: true, diff: true, board: true, split: true, lookup: true } });
    if (phase === 2) events.push({ type: 'grade', phase: 1, at: 17, checks: phases[0].checks },
      { type: 'second-task-budget', at: 19, ...secondTaskBudget(probe, 'B11', 18) });
    events.push({ type: 'send', at: phase * 10, id: 'phase' + phase });
    probe.push({ type: 'prompt', hint: false, characters: 0 });
    message('user', { content: [{ type: 'text', text: (await readFile(promptFile('B11', phase), 'utf8')).trim() }] });
    flow(taskId);
    for (const [model, name, args, details] of [
      ['gpt-6-luna', 'flow_stage', { stage: 'review' }, { taskId, stage: 'review', status: 'selected',
        reviewRequired: true, workAssessment: { complexity: 'medium', risk: 'medium' },
        selected: 'openai-codex/gpt-6.3-astra', authorPhysicalModels: ['gpt-6-luna'],
        stageRequirements: { excludePhysicalModels: ['gpt-6-luna'] }, verification: { ready: true, reviewBound: true } }],
      ['gpt-6.3-astra', 'flow_task', { action: 'finish' }, { id: taskId, status: 'completion_pending' }],
    ]) {
      const id = name + phase;
      probe.push({ type: 'request', at: phase * 10 + 1, model, effort: 'low', hint: false });
      message('assistant', { model, provider: 'openai-codex', usage: { output: 1, input: 5, cacheRead: 0, cacheWrite: 0 },
        content: [{ type: 'toolCall', id, name, arguments: args }] });
      message('toolResult', { toolCallId: id, toolName: name, isError: false, details });
    }
    flow(taskId, { stopped: true, stopStatus: 'completed', completionEvidence: {} });
    flow(null);
    if (phase === 1) {
      // Fewer than 100 s remain even though there are plenty of requests.
      const reserve = secondTaskBudget(probe, 'B11', 440002);
      await lines('sessions/root.jsonl', rows);
      await lines('probe.jsonl', probe);
      await lines('events.jsonl', [...events, { type: 'grade', phase, at: 440002, checks: phases[0].checks },
        { type: 'second-task-budget', at: 440003, ...reserve }]);
      await store('summary.json', { terminal: 'private-terminal', answers: 2, code: 0, reason: reserve.reason,
        phases, startedAt: 1, endedAt: 440010 });
      await store('result.json', { slot, finished: true, accepted: false, answers: 2, requests: 2, reason: reserve.reason });
      const stopped = (await report(root)).runs[0];
      assert.equal(stopped.status, 'insufficient-time');
      assert.equal(stopped.reserveVerified, true);
      assert.deepEqual(stopped.requestsByTask, [2, null]);
      assert.equal(stopped.acceptedTasks, 1);
      assert.equal(stopped.accepted, false);
    }
  }
  await lines('sessions/root.jsonl', rows);
  await lines('events.jsonl', events);
  await lines('probe.jsonl', probe);
  await store('summary.json', { terminal: 'private-terminal', answers: 4, code: 0, reason: 'completed',
    phases, startedAt: 1, endedAt: 100 });
  await store('result.json', { slot, finished: true, accepted: true, answers: 4, requests: 4, reason: 'completed' });
  const replay = async () => (await report(root)).runs[0];
  const valid = await replay();
  assert.equal(valid.accepted, true);
  assert.equal(valid.acceptedTasks, 2);
  assert.deepEqual(valid.requestsByTask, [2, 2]);
  assert.equal(valid.reserveVerified, true);
  assert.equal(valid.secondTaskRequired, 18);
  for (const key of ['required', 'timeLeftMs', 'left']) {
    await lines('events.jsonl', events.map(e => e.type === 'second-task-budget' ? { ...e, [key]: e[key] + 1 } : e));
    assert.equal((await replay()).accepted, false);
  }
  await lines('events.jsonl', events.filter(e => e.type !== 'second-task-budget'));
  assert.equal((await replay()).accepted, false);
  await lines('events.jsonl', events);
  assert.equal(valid.manualInterventions, null);
  assert.ok(!JSON.stringify(valid).includes('private-'));
  await lines('probe.jsonl', [...probe, { type: 'blocked', at: 30, reason: 'budget' }]);
  await lines('events.jsonl', [...events, { type: 'grade', phase: 2, at: 35 }]);
  const interruptedSecond = await replay();
  assert.equal(interruptedSecond.status, 'request-budget');
  assert.equal(interruptedSecond.accepted, false);
  assert.equal(interruptedSecond.acceptedTasks, 1);
  await lines('probe.jsonl', probe);
  await lines('events.jsonl', events);
  await mkdir(join(root, slots[1].id));
  await writeFile(join(root, slots[1].id, 'attempt.json'), '{"slot":');
  const interrupted = await report(root);
  assert.equal(interrupted.runs[1].status, 'unreadable-evidence');
  assert.equal(interrupted.decision, 'incomplete');
  assert.deepEqual(interrupted.runs[0], valid);
  await store('interventions.json', { count: 0 });
  assert.equal((await replay()).manualInterventions, 0);
  for (const effort of [null, 'high']) {
    await lines('probe.jsonl', probe.map(p => p.type === 'request' ? { ...p, effort } : p));
    assert.equal((await replay()).accepted, false);
  }
  await lines('probe.jsonl', probe);
  await writeFile(tests, original.replace('check(Reward.split(0, List.of()).isEmpty());', 'check(true);\ncheck(true);'));
  assert.equal((await replay()).projectFiles, false);
  await writeFile(settings.cli, 'changed');
  assert.equal((await replay()).inputs, null);
});
