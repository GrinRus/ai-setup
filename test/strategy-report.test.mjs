import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { plan } from '../scripts/eval/strategy-benchmark.mjs';
import { summarize } from '../scripts/eval/strategy-report.mjs';

const luna = 'openai-codex/gpt-6-luna';
const astra = 'openai-codex/gpt-6.3-astra';
const known = { input: 100, output: 10, cacheRead: 900, cacheWrite: 5, totalTokens: 1015 };
const assignment = (kind, change = false) => ({
  kind, model: change ? astra : luna, physicalVariants: 2,
  baseline: [luna, astra], chain: change ? [astra, luna] : [luna, astra],
});
const makeRows = () => plan.map(({ id, strategy }) => ({
  id, strategy, passed: true, workers: [true, true], coordinator: true, overlap: true,
  ms: 100, requests: 3, tokens: { ...known },
  assignments: [assignment('lookup'), assignment('analysis', strategy === 'balanced')],
}));

function mutate(index, change) {
  const rows = makeRows();
  change(rows[index]);
  return rows;
}

test('all planned attempts contribute to each strategy and successful work divides full spend', () => {
  const rows = makeRows();
  const failed = rows.find(row => row.strategy === 'economy');
  failed.passed = false;
  failed.workers[1] = false;
  failed.coordinator = false;
  failed.overlap = false;
  const summary = summarize(rows);
  assert.deepEqual(Object.keys(summary), ['baseline', 'economy', 'balanced']);
  assert.equal(summary.economy.attempts, 3);
  assert.equal(summary.economy.accepted, 2);
  assert.deepEqual(summary.economy.quality, { workers: { lookup: 3, analysis: 2 }, bothWorkers: 2, coordinator: 2, acceptedRate: 2 / 3 });
  assert.equal(summary.economy.overlap, 2);
  assert.equal(summary.economy.requests, 9);
  assert.equal(summary.economy.ms, 300);
  assert.deepEqual(summary.economy.tokens.exact, { input: 300, output: 30, cacheRead: 2700, cacheWrite: 15, totalTokens: 3045 });
  assert.equal(summary.economy.tokens.withoutCacheRead, 345);
  assert.equal(summary.economy.tokens.knownWithoutCacheRead, 345);
  assert.equal(summary.economy.tokensPerAccepted, 1522.5);
  assert.equal(summary.economy.withoutCacheReadPerAccepted, 172.5);
  assert.equal(summary.economy.msPerAccepted, 150);
  assert.equal(summary.baseline.assignments.withMultiplePhysicalModels, 6);
  assert.equal(summary.baseline.assignments.chainChanged, 0);
  assert.equal(summary.balanced.assignments.withMultiplePhysicalModels, 6);
  assert.equal(summary.balanced.assignments.chainChanged, 3);
  assert.equal(summary.balanced.assignments.primaryChanged, 3);
  assert.equal(summary.balanced.assignments.observedModelDiffers, 3);
});

test('unknown usage remains unknown even on failed work and known totals stay explicit', () => {
  const rows = makeRows();
  const failed = rows.find(row => row.strategy === 'baseline');
  failed.passed = false;
  failed.workers = [true, false];
  failed.coordinator = false;
  failed.tokens = null;
  failed.assignments = [{ kind: 'lookup', model: null }];
  const baseline = summarize(rows).baseline;
  assert.equal(baseline.accepted, 2);
  assert.equal(baseline.requests, 9);
  assert.equal(baseline.tokens.unknownAttempts, 1);
  assert.deepEqual(baseline.tokens.exact, { input: null, output: null, cacheRead: null, cacheWrite: null, totalTokens: null });
  assert.deepEqual(baseline.tokens.known, { input: 200, output: 20, cacheRead: 1800, cacheWrite: 10, totalTokens: 2030 });
  assert.equal(baseline.tokens.withoutCacheRead, null);
  assert.equal(baseline.tokens.knownWithoutCacheRead, 230);
  assert.equal(baseline.tokensPerAccepted, null);
  assert.equal(baseline.withoutCacheReadPerAccepted, null);
  assert.equal(baseline.msPerAccepted, 150);
  assert.equal(baseline.assignments.present, 5);
  assert.equal(baseline.assignments.missing, 1);
  assert.equal(baseline.assignments.unknownModel, 1);
  assert.equal(baseline.assignments.unknownPhysicalVariants, 1);
  assert.equal(baseline.assignments.chainComparisonUnavailable, 1);
  assert.equal(baseline.assignments.modelComparisonUnavailable, 1);
});

test('zero accepted attempts makes all per-accepted ratios unknown', () => {
  const rows = makeRows();
  for (const row of rows.filter(row => row.strategy === 'balanced')) row.passed = false;
  const balanced = summarize(rows).balanced;
  assert.equal(balanced.accepted, 0);
  assert.equal(balanced.quality.acceptedRate, 0);
  assert.equal(balanced.tokens.exact.totalTokens, 3045);
  assert.equal(balanced.tokensPerAccepted, null);
  assert.equal(balanced.withoutCacheReadPerAccepted, null);
  assert.equal(balanced.msPerAccepted, null);
});

test('attempt order, count and identity must exactly match the published plan', () => {
  const rows = makeRows();
  assert.throws(() => summarize(rows.slice(1)), /one attempt/);
  assert.throws(() => summarize([...rows, rows[0]]), /one attempt/);
  const swap = makeRows();
  [swap[0], swap[1]] = [swap[1], swap[0]];
  assert.throws(() => summarize(swap), /order or identity/);
  assert.throws(() => summarize(mutate(0, row => { row.id = 'other'; })), /order or identity/);
});

test('incompatible counts, token arithmetic, and accepted outcomes fail validation', () => {
  assert.throws(() => summarize(mutate(0, row => { row.ms = -1; })), /non-negative integers/);
  assert.throws(() => summarize(mutate(0, row => { row.requests = 0; row.overlap = false; })), /request evidence/);
  assert.throws(() => summarize(mutate(0, row => { row.workers[0] = false; })), /outcomes/);
  assert.throws(() => summarize(mutate(0, row => { row.coordinator = false; })), /outcomes/);
  assert.throws(() => summarize(mutate(0, row => { row.tokens.input = null; })), /non-negative integers/);
  assert.throws(() => summarize(mutate(0, row => { row.tokens.totalTokens++; })), /sum of token components/);
  assert.throws(() => summarize(mutate(0, row => { row.tokens.input = Number.MAX_SAFE_INTEGER; })), /safe integer range/);
  assert.throws(() => summarize(mutate(0, row => { row.passed = false; row.requests = 0; row.overlap = false; })), /without a request/);
  assert.throws(() => summarize(mutate(0, row => { row.passed = false; row.requests = 1; })), /overlap/);
});

test('an accepted attempt needs complete assignments within unchanged eligible sets', () => {
  assert.throws(() => summarize(mutate(0, row => { row.assignments.pop(); })), /lacks a worker assignment/);
  assert.throws(() => summarize(mutate(0, row => { row.assignments[0].model = null; })), /observed worker model/);
  assert.throws(() => summarize(mutate(0, row => { row.assignments[0].model = 'gpt-6-luna'; })), /full model ID/);
  assert.throws(() => summarize(mutate(0, row => { row.assignments[0].chain = [luna]; })), /changed the eligible set/);
  assert.throws(() => summarize(mutate(0, row => { row.assignments[0].model = 'openai-codex/other'; })), /outside its assigned chain/);
  assert.throws(() => summarize(mutate(0, row => { row.assignments[0].physicalVariants = 3; })), /physical model count/);
  assert.throws(() => summarize(mutate(0, row => { row.assignments[0].baseline = [luna, luna]; })), /distinct full model IDs/);
  assert.throws(() => summarize(mutate(0, row => { row.assignments[1].kind = 'lookup'; })), /Duplicate or extra/);
});

test('observed eligible fallback is allowed and is counted separately from a strategy order change', () => {
  const rows = mutate(0, row => { row.assignments[0].model = astra; });
  const result = summarize(rows).baseline.assignments;
  assert.equal(result.chainChanged, 0);
  assert.equal(result.primaryChanged, 0);
  assert.equal(result.observedModelDiffers, 1);
});

test('partial candidate evidence after a failed attempt is not reported as a change in ordering', () => {
  const rows = mutate(0, row => {
    row.passed = false;
    row.assignments[0].chain = [astra];
  });
  const result = summarize(rows).baseline.assignments;
  assert.equal(result.chainChanged, 0);
  assert.equal(result.primaryChanged, 0);
  assert.equal(result.chainComparisonUnavailable, 1);
});
