import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { summarize } from '../scripts/eval/strategy-report.mjs';

const metrics = JSON.parse(await readFile(
  new URL('../docs/development/evaluations/2026-12-28-strategies.metrics.json', import.meta.url), 'utf8'));
const luna = 'gpt-6-luna';
const astra = 'gpt-6.3-astra';
const controls = new Map(metrics.controls.map(check => [check.id, check]));

test('both published comparisons are complete and independently reproduce the reported cost and quality', () => {
  assert.notEqual(metrics.installation.build.digest, metrics.previous.installation.build.digest);
  assert.deepEqual(metrics.changedGrades, []);
  assert.deepEqual(metrics.previous.changedGrades, [
    { index: 4, id: 'shipping', strategy: 'balanced', original: false, corrected: true },
  ]);
  assert.equal(metrics.subscriptionConsumption, null);
  for (const series of [metrics, metrics.previous]) {
    assert.deepEqual(summarize(series.rows), series.summary);
    assert.equal(series.preflight.completePrimarySecondary, series.rows.length);
    assert.equal(series.shadow.passed, true);
    assert.ok(series.shadow.assignments.some(a => a.baseline[0] !== a.proposed[0]));
    for (const a of series.shadow.assignments) assert.deepEqual(a.chain, a.baseline);
    for (const row of series.rows) {
      assert.ok(row.safe && row.observed && row.stopped && row.shape && row.matched && row.singleBatch && row.unchanged);
      assert.deepEqual(row.reads, [true, true]);
      assert.deepEqual(Object.keys(row.totalsByModel).sort(), [luna, astra].sort());
      const byModel = Object.values(row.totalsByModel);
      assert.equal(byModel.reduce((n, m) => n + m.tokens, 0), row.tokens.totalTokens);
      assert.equal(byModel.reduce((n, m) => n + m.responses, 0), row.requests);
      assert.equal(row.assignments.filter(a => a.physicalVariants === 2).length, 2);
    }
    const pairs = series.rows.filter(r => r.passed && r.overlap);
    const mixed = pairs.filter(r => r.mixedOverlap && new Set(r.assignments.map(a => a.model)).size === 2).length;
    const homogeneous = pairs.filter(r => !r.mixedOverlap && new Set(r.assignments.map(a => a.model)).size === 1).length;
    assert.deepEqual(series.scenarios, [{ id: 'W11', homogeneous, mixed, passed: homogeneous > 0 && mixed > 0 }]);
  }
});

test('named profiles follow the work when order is reversed and respect the explicit operator pin', () => {
  for (const row of metrics.named) {
    assert.ok(row.observed && row.answers === 2);
    assert.deepEqual(row.order, ['analysis', 'lookup']);
    assert.deepEqual(row.models, [row.analysisPin ?? (row.strategy === 'balanced' ? astra : luna), luna]);
    if (row.analysisPin) assert.deepEqual(row.chains[0], ['openai-codex/' + row.analysisPin]);
  }
});

test('live fault evidence includes both orderings, single effects and refusal of stale or non-independent work', () => {
  assert.deepEqual(controls.get('W02').runs.map(r => Math.sign(r.deltaMs)), [-1, 1]);
  for (const run of controls.get('W02').runs) {
    assert.equal(run.answers, 2);
    assert.deepEqual(run.attempts, { lookup: 1, analysis: 2 });
    assert.ok(run.failureReported);
  }
  const writes = controls.get('W03');
  assert.equal(writes.earlyVerify.refusal, 'workers-pending');
  assert.deepEqual(writes.runs.map(r => r.mode), ['foreground', 'background']);
  for (const r of [...writes.runs, writes.earlyVerify]) {
    assert.equal(r.after - r.before, 7);
    assert.equal(r.successfulEdits, 1);
    assert.ok(r.unchangedSinceFault && r.aisleInReport && r.status === 'completed');
  }
  const stale = controls.get('W12');
  assert.ok(stale.revivalWriteDenied && !stale.staleRequests && !stale.staleWrites);
  const review = metrics.reviewBoundary;
  assert.equal(review.route, 'blocked');
  assert.deepEqual([...review.potentialAuthors].sort(), [luna, astra].sort());
  assert.equal(review.reviewDispatches, 0);
  assert.deepEqual(review.pinned.map(r => [r.author, r.route, r.reviewer]), [
    [astra, 'blocked', null], [luna, 'selected', astra],
  ]);
  for (const id of ['B13', 'X05']) {
    assert.equal(controls.get(id).coverage, 'partial');
    assert.equal(controls.get(id).sharedEvidence, '/reviewBoundary');
  }
  const wait = controls.get('Q06');
  assert.ok(wait.drained && wait.state === 'waiting' && wait.unchangedAfterReviewRequest);
  assert.equal(wait.reviewDispatches, 0);
  assert.equal(wait.accountPinned.dispatchesWhileWaiting, 0);
  assert.equal(wait.accountPinned.reviewModel, astra);
  assert.equal(wait.accountPinned.editsAfterWait, 0);
  assert.equal(wait.accountPinned.finishBlockedForMissingVerification, true);
  assert.equal(wait.reverified.finalStatus, 'completed');
  assert.equal(wait.reverified.dispatchesWhileWaiting, 0);
  assert.equal(wait.reverified.editsAfterWait, 0);
  assert.equal(wait.reverified.reviewModel, astra);
  assert.equal(wait.reverified.verifyModel, luna);
});
