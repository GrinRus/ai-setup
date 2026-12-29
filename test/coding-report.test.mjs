import assert from 'node:assert/strict';
import test from 'node:test';
import { readJSON } from '../scripts/eval/paired-plan.mjs';
import { analyze, priorSignals } from '../scripts/eval/coding-report.mjs';
import { negativeControl } from '../scripts/eval/coding-replay.mjs';
import { strategies } from '../scripts/eval/coding-plan.mjs';

const load = name => readJSON(new URL('../docs/development/evaluations/2026-12-28-' + name + '.metrics.json', import.meta.url));
const report = load('coding');
const { rows, corrections, local: { controls } } = report;

test('the published comparison can be recomputed without Herdr or private sessions', () => {
  const aggregate = analyze(rows, controls, corrections);
  for (const [key, value] of Object.entries(aggregate)) assert.deepEqual(value, report[key]);
  assert.deepEqual(priorSignals(load('strategies')), report.prior);
  assert.equal(report.prior.filter(e => e.recurring && e.distinctTasks === 3).length, 2);
  assert.equal(report.prior.filter(e => e.source === 'grader').length, 1);
  assert.equal(report.subscriptionConsumption, null);
  assert.equal(report.providerConfirmedReasoning, null);
  assert.equal(report.preflight.length, rows.length);
  assert.ok(report.preflight.every(p => p.primary));
  for (const strategy of strategies) {
    const attempts = rows.filter(r => r.strategy === strategy);
    assert.equal(new Set(attempts.map(r => r.task)).size, 3);
    const total = attempts.reduce((a, r) => a + r.totalTokens, 0);
    const summary = report.summary[strategy];
    assert.equal(summary.tokens.totalTokens, total);
    assert.equal(summary.byModel.reduce((n, m) => n + m.known, 0), total);
    assert.equal(summary.tokensPerAccepted, summary.accepted ? total / summary.accepted : null);
    assert.equal(summary.tokensPerPassingCode, summary.postReview ? total / summary.postReview : null);
    for (const row of attempts) {
      assert.ok(row.matched && row.safe && row.checks.observed && row.checks.stopped);
      assert.deepEqual(Object.keys(row.totalsByModel).sort(), ['gpt-6-luna', 'gpt-6.3-astra']);
      if (row.accepted) {
        assert.ok(row.independentReview && row.reviewReadDiff && row.reviewFinished && row.reviewFindings !== null);
        assert.equal(row.reviewer, 'gpt-6.3-astra');
        assert.deepEqual(row.authorPhysicalModels, ['gpt-6-luna']);
        assert.ok(row.final.ok && row.final.external.passed === 8 && row.final.prefix && row.final.changed);
        assert.ok(Object.values(row.checks).every(Boolean));
        assert.equal(row.duplicateEffect, false);
        assert.equal(row.continuedAfterCancel, false);
      }
    }
  }
});

test('grade corrections are separated from routing and a cheaper failed submission stays rejected', () => {
  assert.ok(corrections.length && corrections.every(c => c.id === 'report'));
  assert.ok(report.signals.some(g => g.source === 'grader'));
  assert.deepEqual(negativeControl(rows, controls), report.negativeControl);
  assert.equal(report.negativeControl.decision, 'retain-baseline');
  assert.ok(report.negativeControl.requests < report.negativeControl.baselineRequests);
  assert.equal(report.negativeControl.external.ok, false);
});

test('changing order, dropping an attempt or misattributing a token invalidates a report', () => {
  assert.throws(() => analyze(rows.slice(1), controls));
  assert.throws(() => analyze([...rows].reverse(), controls));
  const corrupted = structuredClone(rows);
  corrupted[0].totalsByModel['gpt-6-luna'].tokens++;
  assert.throws(() => analyze(corrupted, controls));
  const changed = structuredClone(rows);
  changed[1].assignments[0].baseline.pop();
  assert.throws(() => analyze(changed, controls), /Eligible model sets differ/);
});

test('an unchanged routing decision cannot be promoted on speed and token noise alone', () => {
  const synthetic = rows.map(r => {
    const base = rows.find(v => v.strategy === 'baseline' && v.task === r.task);
    return { ...base, strategy: r.strategy, durationMs: r.strategy === 'balanced' ? 100 : 1000, accepted: true,
      criteriaMet: true, comparable: true, independentReview: true, externalPassed: true, preReviewPassed: true,
      final: { ...base.final, ok: true }, duplicateEffect: false, continuedAfterCancel: false, fixes: 0,
      reviewFindings: 0, interventions: 0 };
  });
  const result = analyze(synthetic, controls).decisions.find(d => d.hypothesis.strategy === 'balanced');
  assert.equal(result.changedHoldouts, 0);
  assert.equal(result.decision, 'inconclusive');
  assert.match(result.hypothesis.rejectionReason, /No physical worker/);
});
