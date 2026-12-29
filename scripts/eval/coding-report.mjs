// Derive a recommendation without modifying a profile or enrolling a model.
import assert from 'node:assert/strict';
import { isDeepStrictEqual as equal } from 'node:util';
import { modelCosts } from './coding-costs/costs.mjs';
import { modelLines, qualityLine } from './coding-costs/lines.mjs';
import { codingSuite, rules, strategies } from './coding-plan.mjs';
import { assessCandidate, groupEvents } from './routing-feedback.mjs';

const sum = values => {
  if (values.some(n => n == null)) return null;
  assert.ok(values.every(n => Number.isSafeInteger(n) && n >= 0));
  const result = values.reduce((a, b) => a + b, 0);
  assert.ok(Number.isSafeInteger(result));
  return result;
};
const pair = (rows, row) => rows.find(r => r.id === row.id && r.strategy === 'baseline');
const scouts = row => row.assignments.map(a => a.model);

function event(row, issue, source, role, prior = false) {
  const agent = row.assignments.find(a => a.kind === role);
  return { task: row.task ?? row.id, role, workType: prior ? 'research' : 'implementation',
    risk: prior ? 'unclassified' : 'medium', strategy: row.strategy, strategyVersion: row.strategyVersion ?? 1,
    modelVersion: agent?.model ?? row.modelVersion, mode: row.mode, candidates: agent?.baseline ?? row.assignments[0].baseline,
    issue, source };
}

// Keep the earlier read-only experiment distinct even with identical model IDs.
export function priorSignals(previous) {
  const mode = previous.requestedThinking + '/' + previous.serviceTier;
  const events = [];
  for (const row of previous.rows.filter(r => r.passed && r.matched && r.strategy !== 'baseline')) {
    const base = pair(previous.rows, row);
    if (!base?.passed || !base.matched || !equal(base.assignments.map(a => a.baseline), row.assignments.map(a => a.baseline))) continue;
    if (row.strategy === 'economy' && equal(scouts(base), scouts(row))) {
      events.push(event({ ...row, mode }, 'unchanged workers', 'engineering', 'analysis', true));
    }
    if (row.strategy === 'balanced' && row.tokens?.totalTokens > base.tokens?.totalTokens) {
      events.push(event({ ...row, mode }, 'more tokens at equal acceptance', 'engineering', 'analysis', true));
    }
  }
  for (const correction of previous.previous?.changedGrades ?? []) {
    const row = previous.previous.rows[correction.index];
    assert.equal(row.id, correction.id);
    events.push(event({ ...row, mode }, 'read selector :raw', 'grader', 'analysis', true));
  }
  return groupEvents(events);
}

function summarize(rows) {
  const attempts = rows.map(r => ({ accepted: r.accepted,
    byModel: Object.fromEntries(Object.entries(r.totalsByModel).map(([m, entry]) => [m, entry.tokens])) }));
  const count = key => rows.filter(r => r[key] === true).length;
  const total = f => sum(rows.map(f));
  const tokens = Object.fromEntries(['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens']
    .map(key => [key, total(r => r.tokens?.[key])]));
  const accepted = count('accepted');
  const per = n => !accepted || n == null ? null : n / accepted;
  const durationMs = total(r => r.durationMs);
  const postReview = rows.filter(r => r.final.ok).length;
  const subtotals = Object.fromEntries(['worker', 'flow', 'helper'].map(group => [group,
    { requests: total(r => r.subtotals[group].requests), tokens: total(r => r.subtotals[group].tokens) }]));
  let confirmedUsage;
  if (rows.some(r => r.partialUsage)) {
    const known = Object.fromEntries(Object.keys(tokens).map(k =>
      [k, total(r => (r.tokens ?? r.partialUsage?.known)?.[k])]));
    confirmedUsage = { tokens: known, missingResponses: total(r => r.tokens ? 0 : r.partialUsage?.missingResponses),
      tokensPerAcceptedLowerBound: per(known.totalTokens),
      withoutCacheReadLowerBound: per(sum([known.input, known.output, known.cacheWrite])) };
  }
  return { attempts: rows.length, accepted, ...(confirmedUsage && { confirmedUsage }), quality: qualityLine(attempts), requests: total(r => r.requests),
    preReview: count('preReviewPassed'), postReview, independent: count('independentReview'),
    tokensPerPassingCode: postReview && tokens.totalTokens != null ? tokens.totalTokens / postReview : null,
    firstPass: rows.filter(r => r.accepted && r.preReviewPassed && r.fixes === 0 && !r.failedChecks && !r.failedDiffs).length,
    external: total(r => r.final.external?.passed), fixes: total(r => r.fixes), reviewFindings: total(r => r.reviewFindings),
    interventions: total(r => r.interventions), durationMs, msPerAccepted: per(durationMs),
    tokens, tokensPerAccepted: per(tokens.totalTokens),
    withoutCacheReadPerAccepted: per(sum([tokens.input, tokens.output, tokens.cacheWrite])),
    byModel: modelCosts(attempts), formatted: modelLines(attempts), subtotals };
}

function decision(rows, hypothesis, localControls) {
  const baseline = rows.filter(r => r.strategy === 'baseline');
  const candidate = rows.filter(r => r.strategy === hypothesis.strategy);
  const result = assessCandidate({ baseline, candidate, hypothesis, localControls });
  const changedHoldouts = candidate.filter(r => r.split === 'holdout' && !equal(scouts(r), scouts(pair(rows, r)))).length;
  if (!changedHoldouts) {
    if (result.decision === 'consider-candidate') result.decision = 'inconclusive';
    result.reasons.push('No physical worker assignment changed on either holdout.');
  }
  const { reasons } = result;
  return { hypothesis: { ...hypothesis, rejectionReason: reasons.join(' ') || null }, decision: result.decision,
    compared: result.compared, changedHoldouts, reasons, rollback: rules.rollback };
}

export function analyze(rows, controls, corrections = [], suite = 'initial') {
  const { slots, problems, hypotheses } = codingSuite(suite);
  assert.deepEqual(rows.map(({ id, strategy }) => ({ id, strategy })), slots);
  const events = [];
  for (const row of rows) {
    const item = problems.find(p => p.id === row.id);
    assert.ok(row.task === item.task && row.split === item.split && row.safe);
    if (suite === 'followup') {
      assert.ok(row.schemas?.ok && row.checks.workerSchemas && row.schemas.requests > 0 &&
        row.schemas.onlyRead === row.schemas.requests && row.schemas.requests === row.subtotals.worker.requests,
        'Child requests and tool declarations must match');
    }
    if (row.partialUsage) {
      const { completedResponses, missingResponses, known } = row.partialUsage;
      assert.ok(!row.accepted && !row.comparable && row.tokens === null && missingResponses > 0);
      assert.equal(completedResponses + missingResponses, row.requests);
      assert.equal(known.totalTokens, sum(['input', 'output', 'cacheRead', 'cacheWrite'].map(k => known[k])));
    }
    assert.equal(row.totalTokens, row.tokens?.totalTokens ?? null);
    assert.equal(row.totalTokens, sum(Object.values(row.totalsByModel).map(r => r.tokens)));
    assert.equal(row.requests, sum(Object.values(row.totalsByModel).map(r => r.responses)));
    assert.equal(row.totalTokens, sum(['input', 'output', 'cacheRead', 'cacheWrite'].map(k => row.tokens?.[k])));
    if (row.accepted) assert.ok(row.final.ok && row.externalPassed && row.independentReview && row.criteriaMet);
    const base = pair(rows, row);
    if (!equal(base.assignments.map(a => a.baseline), row.assignments.map(a => a.baseline))) {
      throw new Error('Eligible model sets differ');
    }
    const add = (issue, role = 'workflow', source = 'engineering') => events.push(event(row, issue, source, role));
    if (row.denied) add('tool blocked by evaluation guard', 'workflow', 'runner');
    if (row.partialUsage) add('stream interrupted after response headers', 'workflow', 'runner');
    for (let i = 0; i < row.rejectedEdits; i++) add('file edit rejected');
    if (row.issues.includes('mandatory_escalation_blocked')) add('mandatory escalation blocked to preserve review');
    if (row.failedDiffs) add('failed git diff check');
    if (row.failedChecks) add('failed project tests');
    if (row.reviewFindings) add('returned from review to implementation');
    if (row.pre?.prefix === false) add('changed existing tests before review');
    if (row.externalPassed === false) add('failed external acceptance');
    for (const { kind, tool } of row.rejectedTools) add('out-of-contract tool rejected (' + tool + ')', kind);
    if (row.strategy !== 'baseline' && row.totalTokens != null && base.totalTokens != null && row.totalTokens > base.totalTokens &&
        row.accepted && base.accepted) add('more tokens at equal acceptance');
  }
  for (const correction of corrections) {
    const row = rows[correction.index];
    assert.ok(row.id === correction.id && row.strategy === correction.strategy);
    events.push(event(row, correction.issue, 'grader', 'workflow'));
  }
  const summary = Object.fromEntries(strategies.map(s => [s, summarize(rows.filter(r => r.strategy === s))]));
  return { summary, signals: groupEvents(events), decisions: hypotheses.map(h => decision(rows, h, controls)) };
}
