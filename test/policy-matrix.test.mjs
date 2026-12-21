import test from 'node:test';
import assert from 'node:assert/strict';
import { selectModel } from '../src/routing.mjs';
import { buildWorkRequest, deriveWorkPlan, reserveIndependentReviewer, WORK_LEVELS, WORK_TYPES } from '../src/work-planning.mjs';
import { nativeFallbackChains, nativeSubscriptionCatalog } from '../src/omp-adapter.mjs';

// These are deterministic, offline policy tests; they do not prove that the
// native host or a subscription provider is connected or has available quota.
const NOW = Date.parse('2026-12-01T12:00:00Z');
const MINUTE = 60_000;
const at = offset => new Date(NOW + offset).toISOString();
const model = (id, tier, extra = {}) => ({
  id: `test/${id}`, provider: 'test', modelId: id, accountId: 'account', poolId: `pool-${id}`,
  tier, enabled: true, billing: 'subscription', capabilities: ['code', 'tools'], physicalModel: id, ...extra,
});
const snapshot = (poolId, windows, extra = {}) => ({
  poolId, windows, source: 'matrix', observedAt: at(-MINUTE), ...extra,
});
const route = (models, quotas, request = {}, policy = {}) => selectModel({ models, quotas, request, policy, now: NOW });
const tiers = ['economy', 'standard', 'strong'];
const stages = ['plan', 'research', 'routine', 'implement', 'verify', 'review', 'escalate'];

// 5 work types × 3 levels each for complexity/risk/uncertainty × 7 stages ×
// 4 quota policies = 3,780 routing decisions, not 3,780 separate node tests.
test('all work assessments retain their stage floor and capabilities under quota scarcity', () => {
  const models = tiers.map(tier => model(tier, tier));
  models.push(model('no-tools', 'strong', { capabilities: ['code'] }));
  models.push(model('payg', 'strong', { billing: 'api' }));
  const cases = [
    { name: 'known', quota: 0.5, allowUnknown: true, expected: 'selected' },
    { name: 'exhausted', quota: 0, allowUnknown: true, expected: 'waiting' },
    { name: 'unknown-allowed', quota: undefined, allowUnknown: true, expected: 'selected' },
    { name: 'unknown-denied', quota: undefined, allowUnknown: false, expected: 'waiting' },
  ];
  let decisions = 0;
  for (const type of WORK_TYPES) for (const complexity of WORK_LEVELS) for (const risk of WORK_LEVELS) for (const uncertainty of WORK_LEVELS) {
    const assessment = { type, complexity, risk, uncertainty };
    const plan = deriveWorkPlan(assessment);
    for (const stage of stages) for (const scenario of cases) {
      const description = JSON.stringify({ assessment, stage, scenario: scenario.name });
      const request = buildWorkRequest({}, stage, assessment);
      const quotas = scenario.quota === undefined ? [] : models.map(item => snapshot(item.poolId, [
        { id: 'week', remainingFraction: scenario.quota, resetAt: at(MINUTE) },
      ]));
      const decision = route(models, quotas, request, { allowUnknown: scenario.allowUnknown });
      decisions++;
      assert.equal(decision.status, scenario.expected, description);
      const allowed = tiers.filter(tier => tiers.indexOf(tier) >= tiers.indexOf(plan.stages[stage].minTier) &&
        tiers.indexOf(tier) <= tiers.indexOf(plan.stages[stage].maxTier));
      if (scenario.expected === 'selected') {
        assert.equal(decision.selected.tier, allowed[0], description);
        assert.deepEqual(decision.candidates.map(item => item.model.tier), allowed, description);
        assert.ok(decision.candidates.every(item => item.quotaStatus === (scenario.quota === undefined ? 'unknown' : 'known')), description);
      } else {
        assert.equal(decision.selected, null, description);
        assert.deepEqual(decision.candidates, [], description);
      }
      assert.ok(decision.rejected.some(item => item.modelId === 'test/no-tools'), description);
      assert.ok(decision.rejected.some(item => item.modelId === 'test/payg'), description);
      if (stage === 'review' || stage === 'escalate') assert.equal(plan.stages[stage].minTier, 'strong', description);
    }
  }
  assert.equal(decisions, 3780);
});

// 4 quota states for each of Economy and Standard × 2 unknown policies ×
// 3 previous models × 2 phase flags × 2 catalog orders = 384 decisions.
test('economy preference, scarce headroom and phase continuity compose without widening the tier cap', () => {
  const economy = model('economy', 'economy');
  const standard = model('standard', 'standard');
  const strong = model('strong', 'strong');
  const models = [economy, standard, strong];
  const states = ['high', 'low', 'unknown', 'exhausted'];
  const fractions = { high: 0.8, low: 0.2, exhausted: 0 };
  const request = buildWorkRequest({}, 'implement', 'quick');
  let decisions = 0;
  for (const economical of states) for (const ordinary of states) for (const allowUnknown of [false, true]) {
    for (const previous of [undefined, economy.id, standard.id]) for (const samePhase of [false, true]) {
      const byId = new Map([[economy.id, economical], [standard.id, ordinary]]);
      const quotas = [economy, standard].flatMap(item => byId.get(item.id) === 'unknown' ? [] : [
        snapshot(item.poolId, [{ id: 'week', remainingFraction: fractions[byId.get(item.id)], resetAt: at(MINUTE) }]),
      ]);
      quotas.push(snapshot(strong.poolId, [{ id: 'week', remainingFraction: 1, resetAt: at(MINUTE) }]));
      const eligible = [economy, standard].filter(item => byId.get(item.id) !== 'exhausted' &&
        (allowUnknown || byId.get(item.id) !== 'unknown'));
      const ordered = [...eligible].sort((a, b) => {
        const score = item => byId.get(item.id) === 'unknown' ? -1 : fractions[byId.get(item.id)];
        return score(b) - score(a) || tiers.indexOf(a.tier) - tiers.indexOf(b.tier);
      });
      if (samePhase && ordered.some(item => item.id === previous)) {
        ordered.unshift(...ordered.splice(ordered.findIndex(item => item.id === previous), 1));
      }
      for (const catalog of [models, [...models].reverse()]) {
        const description = JSON.stringify({ economical, ordinary, allowUnknown, previous, samePhase, reversed: catalog[0] === strong });
        const decision = route(catalog, quotas, { ...request, samePhase, ...(previous ? { previousModelId: previous } : {}) }, { allowUnknown });
        decisions++;
        assert.equal(decision.status, ordered.length ? 'selected' : 'waiting', description);
        assert.deepEqual(decision.candidates.map(item => item.model.id), ordered.map(item => item.id), description);
        assert.equal(decision.selected?.id, ordered[0]?.id, description);
        assert.ok(decision.rejected.some(item => item.modelId === strong.id), description);
      }
    }
  }
  assert.equal(decisions, 384);
});

// 4 states for each of two shared windows and a Standard-only window ×
// 2 unknown policies × 3 models = 384 individual routing decisions.
test('all shared and model-specific windows apply independently to every tier', () => {
  const models = tiers.map(tier => model(tier, tier, { poolId: 'shared' }));
  const states = ['healthy', 'exhausted', 'expired', 'unknown'];
  const makeWindow = (id, state, extra = {}) => ({ id, ...extra,
    ...(state === 'healthy' ? { remainingFraction: id === 'week' ? 0.2 : 0.7, resetAt: at(MINUTE) } : {}),
    ...(state === 'exhausted' ? { remainingFraction: 0, resetAt: at(2 * MINUTE) } : {}),
    ...(state === 'expired' ? { remainingFraction: 0, resetAt: at(-30_000) } : {}),
  });
  let decisions = 0;
  for (const short of states) for (const week of states) for (const scoped of states) for (const allowUnknown of [false, true]) {
    const quotas = [snapshot('shared', [makeWindow('short', short), makeWindow('week', week),
      makeWindow('standard-only', scoped, { modelIds: ['test/standard'] })])];
    for (const item of models) {
      const applicable = [short, week, ...(item.tier === 'standard' ? [scoped] : [])];
      const status = applicable.includes('exhausted') ? 'waiting'
        : applicable.some(value => value !== 'healthy') ? (allowUnknown ? 'selected' : 'waiting') : 'selected';
      const description = JSON.stringify({ short, week, scoped, allowUnknown, tier: item.tier });
      const decision = route([item], quotas, {}, { allowUnknown });
      decisions++;
      assert.equal(decision.status, status, description);
      if (status === 'selected') {
        const candidate = decision.candidates[0];
        const known = applicable.every(value => value === 'healthy');
        assert.equal(candidate.quotaStatus, known ? 'known' : 'unknown', description);
        assert.equal(candidate.remainingFraction, known ? 0.2 : undefined, description);
      } else if (applicable.includes('exhausted')) {
        assert.equal(decision.retryAt, at(2 * MINUTE), description);
      }
    }
  }
  assert.equal(decisions, 384);
});

// 3 historical catalog markers × 3 current markers × 2 historical balances.
test('expanding a common plan never clears a prior exhaustion or an explicit binding', () => {
  const a = model('a', 'standard', { poolId: 'shared' });
  const models = [a, model('b', 'strong', { poolId: 'shared' })];
  let decisions = 0;
  for (const before of [undefined, true, false]) for (const after of [undefined, true, false]) for (const exhausted of [false, true]) {
    const old = snapshot('shared', [{ id: 'week', modelIds: ['test/a'], catalogPlan: before,
      remainingFraction: exhausted ? 0 : 0.7, resetAt: at(2 * MINUTE) }], { observedAt: at(-2 * MINUTE) });
    const current = snapshot('shared', [{ id: 'week', modelIds: ['test/a', 'test/b'], catalogPlan: after,
      remainingFraction: 0.5, resetAt: at(2 * MINUTE) }]);
    const description = JSON.stringify({ before, after, exhausted });
    const decision = route(models, [old, current], { excludeModelIds: ['test/b'] }, { allowUnknown: false });
    decisions++;
    const knownExpansion = after === true && before !== false;
    assert.equal(decision.status, !exhausted && knownExpansion ? 'selected' : 'waiting', description);
    if (exhausted) assert.equal(decision.retryAt, at(2 * MINUTE), description);
    if (!exhausted && knownExpansion) assert.equal(decision.candidates[0].remainingFraction, 0.5, description);
  }
  assert.equal(decisions, 18);
});

// 2 pool arrangements × 4 reviewer quota states × 2 unknown policies ×
// 4 author sets = 64 reservation decisions. Exhaustion is model-scoped so a
// shared plan can still have an independently usable writer.
test('review reservation protects physical aliases while reporting shared quota honestly', () => {
  let decisions = 0;
  for (const shared of [false, true]) for (const quotaState of ['known', 'exhausted', 'expired', 'unknown']) {
    for (const allowUnknown of [false, true]) for (const authors of [[], ['writer-family'], ['review-family'], ['writer-family', 'review-family']]) {
      const writerPool = 'writer-pool';
      const reviewPool = shared ? writerPool : 'review-pool';
      const models = [
        model('a-writer', 'strong', { poolId: writerPool, physicalModel: 'writer-family' }),
        model('b-writer-alias', 'strong', { poolId: writerPool, physicalModel: 'writer-family' }),
        model('c-reviewer', 'strong', { poolId: reviewPool, physicalModel: 'review-family' }),
        model('d-review-alias', 'strong', { poolId: reviewPool, physicalModel: 'review-family' }),
        model('e-unidentified', 'strong', { poolId: writerPool, physicalModel: undefined }),
      ];
      const reviewerWindow = { id: 'reviewer', modelIds: ['test/c-reviewer', 'test/d-review-alias'],
        ...(quotaState === 'known' ? { remainingFraction: 0.5, resetAt: at(MINUTE) } : {}),
        ...(quotaState === 'exhausted' ? { remainingFraction: 0, resetAt: at(MINUTE) } : {}),
        ...(quotaState === 'expired' ? { remainingFraction: 0, resetAt: at(-30_000) } : {}),
      };
      const common = { id: 'common', remainingFraction: 0.5, resetAt: at(MINUTE) };
      const quotas = shared ? [snapshot(writerPool, [common, reviewerWindow])] : [
        snapshot(writerPool, [common]), snapshot(reviewPool, [common, reviewerWindow]),
      ];
      const reviewRequest = buildWorkRequest({}, 'review', 'high-risk', { excludePhysicalModels: authors });
      const writeRequest = buildWorkRequest({}, 'implement', 'high-risk');
      const write = route(models, quotas, writeRequest, { allowUnknown });
      const review = route(models, quotas, reviewRequest, { allowUnknown });
      const capability = route(models, [], reviewRequest, { allowUnknown: true });
      const reservation = reserveIndependentReviewer({ writeDecision: write, reviewDecision: review,
        reviewCapabilityDecision: capability, authorPhysicalModels: authors });
      decisions++;
      const writers = write.candidates.filter(item => item.model.physicalModel);
      const reviewers = capability.candidates.filter(item => item.model.physicalModel && !authors.includes(item.model.physicalModel));
      const pairExists = writers.some(writer => reviewers.some(reviewer => writer.model.physicalModel !== reviewer.model.physicalModel));
      const description = JSON.stringify({ shared, quotaState, allowUnknown, authors });
      assert.equal(reservation.status, pairExists ? 'selected' : 'blocked', description);
      if (!pairExists) continue;
      const reserve = reservation.reviewReserve;
      assert.equal(reserve.capacityReserved, false, description);
      assert.equal(reserve.scope, 'author-exclusion', description);
      assert.ok(!authors.includes(reserve.physicalModel), description);
      assert.ok(reservation.writeDecision.candidates.length > 0, description);
      assert.ok(reservation.writeDecision.candidates.every(item => item.model.physicalModel &&
        item.model.physicalModel !== reserve.physicalModel), description);
      assert.equal(reserve.sharesPoolWithWriters, reservation.writeDecision.candidates.some(item => item.model.poolId ===
        models.find(candidate => candidate.id === reserve.modelId).poolId), description);
      const liveIndependent = review.candidates.some(item => item.model.physicalModel === reserve.physicalModel);
      assert.equal(reserve.availability, liveIndependent ? 'selected' : 'waiting', description);
      if (!liveIndependent) assert.equal(reserve.quotaStatus, 'unknown', description);
    }
  }
  assert.equal(decisions, 64);
});

// 5 native key-source kinds × 2 concrete flags × 2 subscription flags ×
// 2 phases = 40 admissions; this checks the provider guard, not live OMP.
test('native eligibility and fallback never admit an unverified subscription provider', () => {
  let decisions = 0;
  for (const kind of ['oauth', 'api_key', 'runtime', 'config', 'env']) for (const concrete of [false, true]) {
    for (const subscription of [false, true]) for (const stage of ['plan', 'review']) {
      const weak = model('weak', 'standard', { provider: 'safe', id: 'safe/weak' });
      const strong = model('strong', 'strong', { provider: 'candidate', id: 'candidate/strong' });
      const authStorage = {
        keys: { source: provider => provider === 'safe' ? { kind: 'oauth', concrete: true } : { kind, concrete } },
        credentials: { hasSubscription: provider => provider === 'safe' || subscription },
      };
      const eligible = nativeSubscriptionCatalog({ modelRegistry: { authStorage } }, [weak, strong]);
      const allowed = ['oauth', 'api_key'].includes(kind) && concrete && subscription;
      const request = buildWorkRequest({}, stage, 'quick');
      const decision = route(eligible.models, [], request);
      decisions++;
      const description = JSON.stringify({ kind, concrete, subscription, stage });
      assert.equal(decision.status, stage === 'review' && !allowed ? 'blocked' : 'selected', description);
      if (decision.status === 'selected') assert.equal(decision.selected.id, stage === 'review' ? strong.id : weak.id, description);
      assert.equal(eligible.models.some(item => item.id === strong.id), allowed, description);
      const ids = decision.candidates.map(item => item.model.id);
      const chains = nativeFallbackChains(ids);
      assert.deepEqual(chains.default, ids, description);
      assert.deepEqual(chains.smol, [], description);
      assert.deepEqual(chains.tiny, [], description);
      assert.deepEqual(chains.judge, [], description);
      assert.ok(Object.values(chains).flat().every(id => eligible.models.some(item => item.id === id)), description);
    }
  }
  assert.equal(decisions, 40);
});
