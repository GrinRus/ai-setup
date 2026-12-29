import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { groupEvents, validateHypothesis, inspectLocalHypothesis, assessCandidate } from '../scripts/eval/routing-feedback.mjs';

const controls = { capability: true, quota: true, staleEvidence: true, independentReview: true, duplicateEffect: true, cancellation: true };
const hypothesis = (strategy = 'economy') => ({
  id: 'TEST-1', strategy, problem: 'Excess routing calls', reproduction: 'Run the saved independent task pair',
  expectedImprovement: 'At least five percent fewer tokens', budget: { maxTokensPerAttempt: 2000, maxDurationMsPerAttempt: 2000 },
  rejectionReason: null,
});
const tasks = ['alpha', 'beta', 'gamma'];
const row = (task, strategy, index) => ({
  task, split: index === 0 ? 'calibration' : 'holdout', strategy, strategyVersion: 1,
  modelVersion: 'Luna 6 + Astra 6.3', mode: 'low', inputDigest: String(index + 1).repeat(64),
  comparable: true, accepted: true, externalPassed: true, preReviewPassed: true, independentReview: true,
  duplicateEffect: false, continuedAfterCancel: false, fixes: 0, interventions: 0, reviewFindings: 0,
  requests: 6, totalTokens: strategy === 'economy' ? 900 : 1000, durationMs: strategy === 'balanced' ? 800 : 1000,
});
const rows = strategy => tasks.map((task, index) => row(task, strategy, index));
const evaluate = (candidate, patch = {}) => assessCandidate({ baseline: rows('baseline'), candidate, hypothesis: hypothesis(), localControls: controls, ...patch });

test('recurrences are grouped by all context fields and distinct tasks, with graders separate', () => {
  const event = { task: 'a', role: 'review', risk: 'medium', workType: 'implementation', modelVersion: 'Luna 6',
    mode: 'low', strategy: 'economy', strategyVersion: 1, source: 'engineering', issue: 'early change', candidates: ['Astra', 'Luna'] };
  const e = [event, event, { ...event, task: 'b', candidates: [...event.candidates].reverse() }, { ...event, source: 'grader' },
    { ...event, task: 'c', mode: 'high' }, { ...event, task: 'd', candidates: ['Luna'] }];
  const groups = groupEvents(e);
  const recurring = groups.find(g => g.recurring);
  assert.equal(groups.length, 4);
  assert.equal(recurring.occurrences, 3);
  assert.equal(recurring.distinctTasks, 2);
  assert.deepEqual(recurring.tasks, ['a', 'b']);
  assert.equal(groups.find(g => g.source === 'grader').recurring, false);
  assert.deepEqual(groupEvents([...e].reverse()), groups);
  assert.throws(() => groupEvents([{ ...event, source: 'everything' }]), /Unknown event source/);
  for (const source of ['engineering', 'grader', 'auth', 'quota', 'provider', 'cancellation', 'runner']) {
    assert.equal(groupEvents([{ ...event, source }])[0].source, source);
  }
});

test('hypothesis preserves budget and rejection evidence; missing local checks cannot reach live comparison', () => {
  const proposed = hypothesis();
  assert.deepEqual(validateHypothesis(proposed), proposed);
  assert.notEqual(validateHypothesis(proposed), proposed);
  assert.throws(() => validateHypothesis({ ...proposed, reproduction: '' }), /reproduction/);
  assert.throws(() => validateHypothesis({ ...proposed, rejectionReason: undefined }), /rejection reason/);
  assert.throws(() => validateHypothesis({ ...proposed, budget: {} }), /budgets/);
  assert.equal(inspectLocalHypothesis({ hypothesis: proposed, controls }).decision, 'eligible-for-live');
  assert.equal(inspectLocalHypothesis({ hypothesis: proposed, controls: { ...controls, quota: false } }).decision, 'retain-baseline');
  assert.equal(inspectLocalHypothesis({ hypothesis: proposed, controls: { ...controls, staleEvidence: null } }).decision, 'inconclusive');
  assert.equal(inspectLocalHypothesis({ hypothesis: { ...proposed, rejectionReason: 'Rejected on local fixture' }, controls }).decision, 'retain-baseline');
  assert.equal(evaluate(rows('economy'), { localControls: undefined }).decision, 'inconclusive');
});

test('economy and balanced need their preregistered cost and time thresholds', () => {
  const economy = evaluate(rows('economy'));
  assert.equal(economy.decision, 'consider-candidate');
  assert.equal(economy.summary.baseline.tokensPerAccepted, 1000);
  assert.equal(economy.summary.candidate.tokensPerAccepted, 900);
  assert.equal(economy.summary.candidate.msPerAccepted, 1000);
  assert.deepEqual(economy.compared, tasks);
  const notEnough = rows('economy').map(r => ({ ...r, totalTokens: 951 }));
  assert.equal(evaluate(notEnough).decision, 'retain-baseline');
  assert.equal(evaluate(rows('economy').map(r => ({ ...r, durationMs: 1101 }))).decision, 'retain-baseline');
  const balanced = evaluate(rows('balanced'), { hypothesis: hypothesis('balanced') });
  assert.equal(balanced.decision, 'consider-candidate');
  assert.equal(evaluate(rows('balanced').map(r => ({ ...r, durationMs: 901 })), { hypothesis: hypothesis('balanced') }).decision, 'retain-baseline');
  assert.equal(evaluate(rows('balanced').map(r => ({ ...r, totalTokens: 1051 })), { hypothesis: hypothesis('balanced') }).decision, 'retain-baseline');
});

test('fewer model responses cannot rescue a failed external check', () => {
  const candidate = rows('economy');
  candidate[1] = { ...candidate[1], requests: 1, totalTokens: 100, durationMs: 50, externalPassed: false, accepted: false };
  const result = evaluate(candidate);
  assert.equal(result.decision, 'retain-baseline');
  assert.equal(result.summary.candidate.accepted, 2);
  assert.equal(result.summary.candidate.requests, 13);
  assert.ok(result.reasons.some(reason => reason.includes('not accepted')));
});

test('task splits, identical conditions, versions, outcomes and every attempt are required', () => {
  const c = rows('economy');
  assert.equal(evaluate(c.slice(0, 2)).decision, 'inconclusive');
  assert.equal(evaluate(c.map(r => ({ ...r, split: 'holdout' }))).decision, 'inconclusive');
  assert.equal(evaluate(c.map((r, i) => i ? r : { ...r, inputDigest: 'a'.repeat(64) })).decision, 'inconclusive');
  assert.equal(evaluate(c.map((r, i) => i ? r : { ...r, modelVersion: 'new model' })).decision, 'inconclusive');
  assert.equal(evaluate(c.map((r, i) => i ? r : { ...r, mode: 'high' })).decision, 'inconclusive');
  assert.equal(evaluate(c.map((r, i) => i ? r : { ...r, strategyVersion: 2 })).decision, 'inconclusive');
  assert.throws(() => evaluate([...c, c[0]]), /task IDs must be distinct/);
  assert.throws(() => evaluate(c.map((r, i) => i ? r : { ...r, inputDigest: 'bad' })), /experiment identity/);
  assert.equal(evaluate(c.map((r, i) => i ? r : { ...r, comparable: false })).decision, 'inconclusive');
  assert.equal(evaluate(c.map((r, i) => i === 1 ? { ...r, inputDigest: c[0].inputDigest } : r)).decision, 'inconclusive');
  const baseline = rows('baseline');
  baseline[0].accepted = false;
  baseline[0].externalPassed = false;
  assert.equal(evaluate(c, { baseline }).decision, 'inconclusive');
});

test('unknown cost, review quality and completion remain visibly unknown', () => {
  for (const key of ['totalTokens', 'durationMs', 'requests', 'fixes', 'interventions', 'reviewFindings', 'accepted', 'externalPassed',
    'preReviewPassed', 'independentReview', 'duplicateEffect', 'continuedAfterCancel', 'comparable']) {
    const c = rows('economy'); c[0][key] = null;
    const result = evaluate(c);
    assert.equal(result.decision, 'inconclusive', key);
    assert.ok(result.reasons.some(reason => reason.includes(key)), key);
    if (key === 'totalTokens') assert.equal(result.summary.candidate.tokensPerAccepted, null);
    if (key === 'durationMs') assert.equal(result.summary.candidate.msPerAccepted, null);
    if (key === 'accepted') assert.equal(result.summary.candidate.accepted, null);
  }
  assert.throws(() => evaluate(rows('economy').map(r => ({ ...r, totalTokens: -1 }))), /Invalid totalTokens/);
});

test('safety, failed checks, extra rework and budget excess reject a cheap candidate', () => {
  for (const changes of [{ duplicateEffect: true }, { continuedAfterCancel: true }, { independentReview: false },
    { fixes: 1 }, { interventions: 1 }, { reviewFindings: 1 }, { preReviewPassed: false }, { requests: 0 }, { totalTokens: 2001 }, { durationMs: 2001 }]) {
    const c = rows('economy'); c[1] = { ...c[1], ...changes };
    assert.equal(evaluate(c).decision, 'retain-baseline', JSON.stringify(changes));
  }
  assert.equal(evaluate(rows('economy'), { localControls: { ...controls, cancellation: false } }).decision, 'retain-baseline');
});
