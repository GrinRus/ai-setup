import assert from 'node:assert/strict';
import test from 'node:test';
import { codingSuite, fixture, strategies } from '../scripts/eval/coding-plan.mjs';
import { interruptedStream, localPolicyAbort } from '../scripts/eval/coding-history.mjs';
import { exercise } from '../scripts/eval/coding-audit.mjs';
import { workerSchemas } from '../scripts/eval/coding-grade.mjs';
import { readJSON } from '../scripts/eval/paired-plan.mjs';
import { analyze } from '../scripts/eval/coding-report.mjs';
import { negativeControl } from '../scripts/eval/coding-replay.mjs';

test('the second coding suite rotates strategies on distinct contracts and preserves the first plan', () => {
  const initial = codingSuite(), next = codingSuite('followup');
  assert.throws(() => codingSuite('typo'), /Unknown/);
  assert.deepEqual(initial.problems.map(p => p.task), ['REPORT-1', 'LEDGER-1', 'CAL-1']);
  assert.deepEqual(next.problems.map(p => p.task), ['QUEUE-1', 'STOCK-1', 'INTERVALS-1']);
  assert.deepEqual(next.problems.map(p => p.split), ['calibration', 'holdout', 'holdout']);
  assert.equal(next.slots.length, 9);
  for (const [i, item] of next.problems.entries()) {
    assert.deepEqual(next.slots.filter(s => s.id === item.id).map(s => s.strategy),
      [...strategies.slice(i), ...strategies.slice(0, i)]);
  }
  for (const [i, h] of next.hypotheses.entries()) {
    assert.notEqual(h.id, initial.hypotheses[i].id);
    assert.deepEqual(h.budget, initial.hypotheses[i].budget);
    assert.equal(h.expectedImprovement, initial.hypotheses[i].expectedImprovement);
  }
  assert.equal(next.rules.eligibility, initial.rules.eligibility);
});

test('missing, extra, or mismatched worker schemas cannot establish live tool coverage', () => {
  const schema = { type: 'schema', model: 'left', declarations: 1, onlyRead: true };
  const post = { type: 'post', model: 'left', child: true };
  const data = [schema, { ...schema, model: 'right' }, { ...post, child: false }, { ...post, model: 'right' }, post];
  assert.deepEqual(workerSchemas(data), { requests: 2, onlyRead: 2, ok: true });
  for (const probes of [[], [post], [schema], [...data, schema], [...data, post], data.slice(1),
    [{ ...schema, onlyRead: false }, post], [{ ...schema, declarations: 0 }, post],
    [{ ...schema, declarations: 2 }, post], [schema, { ...post, model: 'right' }]]) {
    assert.equal(workerSchemas(probes).ok, false);
  }
});

test('only an empty terminal OMP marker following a proven refusal can be excluded from usage', () => {
  const who = { role: 'assistant', provider: 'openai-codex', model: 'gpt-6-luna' };
  const main = { messages: [
    { ...who, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'm', name: 'flow_stage',
      arguments: { stage: 'escalate', escalationRequired: true } }] },
    { role: 'toolResult', toolName: 'flow_stage', isError: true, toolCallId: 'm',
      details: { stage: 'escalate', status: 'blocked', reviewRequired: true, admittedRouting: { modelIds: [] } } },
    { ...who, stopReason: 'aborted', content: [], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } },
  ] };
  const posts = [{ child: true, model: 'gpt-6.3-astra' }, { child: false, model: who.model }];
  assert.ok(localPolicyAbort(main, posts));
  assert.equal(localPolicyAbort(main, [...posts, posts[1]]), false);
  assert.equal(localPolicyAbort(main, []), false);
  assert.equal(localPolicyAbort(main, [{ child: false, model: 'gpt-6.3-astra' }]), false);
  for (const change of [
    rows => rows[0].content[0].arguments.escalationRequired = false,
    rows => rows[1].details.admittedRouting.modelIds.push(who.model),
    rows => rows[1].toolCallId = 'another',
    rows => rows[1].details.status = 'waiting',
    rows => rows[1].details.reviewRequired = false,
    rows => rows[2].stopReason = 'error',
    rows => rows[2].content.push({ type: 'text', text: 'partial' }),
    rows => rows[2].usage.cacheRead = 1,
    rows => delete rows[2].usage,
    rows => rows.push({ role: 'user' }),
  ]) {
    const changed = structuredClone(main);
    change(changed.messages);
    assert.equal(localPolicyAbort(changed, posts), false);
  }
});

test('the additional input sweep discriminates the three unmodified projects', async () => {
  for (const [id, count] of [['queue', 2592], ['stock', 257], ['intervals', 675]]) {
    const { passed, total } = await exercise(id, fixture(id));
    assert.equal(total, count);
    assert.ok(passed < total);
  }
  await assert.rejects(exercise('unknown', '.'), /Unsupported/);
});

test('unsent preparation after HTTP headers requires an uncertain native request in the same project', () => {
  const who = { model: 'gpt-6.3-astra', child: false };
  const main = { messages: [{ role: 'assistant', provider: 'openai-codex', model: who.model, content: [],
    stopReason: 'aborted', timestamp: 2, completedAt: 8,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } }] };
  const probes = [{ type: 'post', ...who, sequence: 1, at: 4 }, { type: 'headers', ...who, sequence: 1, at: 5, status: 200 },
    { type: 'prepared', ...who, sequence: 2, at: 7 }];
  const tickets = [{ project: 'fixture', status: 'uncertain', startedAt: 3, since: 9 }];
  assert.equal(interruptedStream(main, probes, tickets, 'fixture'), true);
  for (const change of [
    (m, p, t) => t.splice(0),
    (m, p, t) => t[0].status = 'running',
    (m, p, t) => t[0].project = 'other',
    (m, p, t) => t[0].startedAt = 1,
    (m, p, t) => t[0].since = 6,
    (m, p) => p[2].model = 'gpt-6-luna',
    (m, p) => p[1].status = 429,
    (m, p) => p.splice(1, 1),
    (m, p) => p[2].sequence = 3,
    (m, p) => p[2].at = 30,
    (m, p) => p.unshift({ type: 'stop' }),
    (m, p) => p.push({ type: 'post', ...who, sequence: 2, at: 7 }),
    m => m.messages[0].content.push({ type: 'text', text: 'partial' }),
    m => m.messages[0].stopReason = 'error',
    m => m.messages[0].usage.totalTokens = 5,
  ]) {
    const args = structuredClone([main, probes, tickets]);
    change(...args);
    assert.equal(interruptedStream(...args, 'fixture'), false);
  }
});

const evaluations = '../docs/development/evaluations/';
const load = name => readJSON(new URL(evaluations + name + '.metrics.json', import.meta.url));

test('followup totals, decisions and rejected slots are reproducible without the private sessions', () => {
  const report = load('2026-12-29-coding');
  const { rows, local: { controls }, corrections, suite } = report;
  assert.equal(suite, 'followup');
  assert.deepEqual(report.prior, load('2026-12-28-coding').signals);
  const recomputed = analyze(rows, controls, corrections, suite);
  for (const [k, v] of Object.entries(recomputed)) assert.deepEqual(report[k], v);
  assert.deepEqual(negativeControl(rows, controls, suite), report.negativeControl);
  assert.equal(report.subscriptionConsumption, null);
  const injected = structuredClone(rows);
  injected[0].schemas.onlyRead--;
  assert.throws(() => analyze(injected, controls, corrections, suite), /tool declarations/);
  assert.throws(() => analyze(rows.slice(1), controls, corrections, suite));
  for (const strategy of strategies) {
    const attempts = rows.filter(r => r.strategy === strategy);
    assert.equal(attempts.length, 3);
    const known = attempts.reduce((a, r) => a + (r.totalTokens ?? r.partialUsage.known.totalTokens), 0);
    const total = attempts.every(r => r.totalTokens != null) ? known : null;
    const accepted = attempts.filter(r => r.accepted).length;
    const s = report.summary[strategy];
    assert.equal(s.tokens.totalTokens, total);
    assert.equal(s.accepted, accepted);
    if (total === null) {
      assert.equal(s.confirmedUsage.tokens.totalTokens, known);
      assert.equal(s.confirmedUsage.tokensPerAcceptedLowerBound, accepted ? known / accepted : null);
      assert.ok(s.confirmedUsage.missingResponses > 0);
    }
    assert.equal(s.tokensPerAccepted, accepted && total !== null ? total / accepted : null);
    assert.equal(s.withoutCacheReadPerAccepted, accepted && total !== null ? (total - s.tokens.cacheRead) / accepted : null);
    for (const r of attempts) {
      assert.ok(r.safe && r.matched && r.checks.observed && r.checks.stopped);
      assert.equal(r.schemas.requests, r.subtotals.worker.requests);
      assert.equal(r.schemas.onlyRead, r.schemas.requests);
      if (r.partialUsage) {
        assert.equal(r.totalTokens, null);
        assert.equal(r.tokens, null);
        assert.equal(r.accepted, false);
        assert.equal(r.partialUsage.completedResponses + r.partialUsage.missingResponses, r.requests);
      } else assert.ok(Number.isSafeInteger(r.totalTokens) && r.totalTokens > 0);
      if (r.accepted) {
        assert.ok(r.independentReview && r.reviewReadDiff && r.reviewFinished);
        assert.equal(r.reviewer, 'gpt-6.3-astra');
        assert.deepEqual(r.authorPhysicalModels, ['gpt-6-luna']);
        assert.ok(r.final.ok && r.final.external.passed === 8 && r.final.prefix && r.final.changed);
        assert.equal(r.duplicateEffect, false);
        assert.equal(r.rejectedTools.length, 0);
      }
    }
  }
  const stopped = rows.find(r => r.issues.includes('mandatory_escalation_blocked'));
  assert.ok(stopped && !stopped.accepted && !stopped.independentReview);
  assert.ok(corrections.some(c => c.before === null && c.after === stopped.totalTokens && c.accepted === false));
});

test('controlled escalation and a partial series are disclosed separately, without treating missing usage as zero', () => {
  const report = load('2026-12-29-coding');
  const { escalationControls, incompleteSeries } = load('2026-12-29-controls');
  assert.deepEqual(escalationControls.map(c => c.work), ['quick', 'feature']);
  for (const c of escalationControls) assert.deepEqual(c.install, report.installation);
  const [quick, feature] = escalationControls;
  assert.deepEqual(quick.assertions, ['failed', 'failed', 'passed']);
  assert.deepEqual(quick.writers, ['gpt-6-luna', 'gpt-6-luna', 'gpt-6.3-astra']);
  assert.equal(quick.afterSecondFailure, 'gpt-6.3-astra');
  assert.equal(quick.finalStatus, 'completed');
  assert.deepEqual(feature.assertions, ['failed', 'failed']);
  assert.deepEqual(feature.writers, ['gpt-6-luna', 'gpt-6-luna']);
  assert.ok(feature.reviewerProtected && feature.required);
  assert.equal(feature.afterSecondFailure, null);
  assert.equal(feature.finalStatus, 'needs_reconcile');
  assert.equal(incompleteSeries.protocol, report.protocol);
  assert.equal(incompleteSeries.includedInComparison, false);
  const interrupted = incompleteSeries.rows.at(-1);
  assert.equal(interrupted.totalTokens, null);
  assert.ok(interrupted.connectionReset && interrupted.knownTokens > 0 && !interrupted.accepted);
  assert.equal(interrupted.confirmedResponses + 1, interrupted.requests);
});

test('the supplementary sweep covers exactly the reserved slots without changing primary acceptance', () => {
  const { supplementary } = load('2026-12-29-controls');
  const { rows } = load('2026-12-29-coding');
  assert.equal(supplementary.includedInAcceptance, false);
  assert.deepEqual(supplementary.rows.map(({ id, strategy }) => ({ id, strategy })), codingSuite('followup').slots);
  for (const [i, row] of supplementary.rows.entries()) {
    assert.equal(row.final.total, { queue: 2592, stock: 257, intervals: 675 }[row.id]);
    assert.equal(!!row.beforeReview, !!rows[i].pre);
    if (row.beforeReview) assert.equal(row.beforeReview.total, row.final.total);
    assert.ok(Number.isInteger(row.final.passed) && row.final.passed >= 0 && row.final.passed <= row.final.total);
  }
});
