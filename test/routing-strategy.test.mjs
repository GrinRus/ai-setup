import test from 'node:test';
import assert from 'node:assert/strict';
import { selectModel } from '../src/routing.mjs';
import { rankEligible, validateStrategy } from '../src/routing-strategy.mjs';
import { reserveIndependentReviewer } from '../src/work-planning.mjs';

const now = Date.parse('2026-12-28T12:00:00Z');
const model = (name, tier, overrides = {}) => ({
  id: `example/${name}`, modelId: name, provider: 'example', accountId: 'account', poolId: 'shared',
  tier, physicalModel: name, enabled: true, billing: 'subscription', capabilities: ['code', 'tools'], ...overrides,
});
const strong = model('a-strong', 'strong');
const standard = model('z-standard', 'standard');
const quota = (poolId = 'shared', remainingFraction = 0.6) => ({
  poolId, observedAt: new Date(now - 1000).toISOString(), source: 'fixture',
  windows: [{ id: 'five-hours', remainingFraction, resetAt: new Date(now + 60000).toISOString() }],
});
const route = (models, strategy, request = {}, quotas = [quota()], policy = {}) => selectModel({
  models, quotas, now, request, policy: { allowUnknown: false, ...policy, ...(strategy ? { strategy } : {}) },
});
const ids = result => result.candidates.map(item => item.model.id);

test('baseline preserves the legacy router result and identifies known physical variants', () => {
  const models = [strong, standard];
  const request = { requiredCapabilities: ['tools'], preferEconomy: true };
  const legacy = route(models, undefined, request);
  const result = route(models, { name: 'baseline' }, request);
  const { strategy, ...decision } = result;
  assert.deepEqual(decision, legacy);
  assert.deepEqual(strategy, {
    name: 'baseline', version: 1, mode: 'active', parameters: {}, reason: 'Retain the baseline order.',
    baseline: ids(legacy), proposed: ids(legacy), chain: ids(legacy), physicalVariants: 2, unknownPhysicalCandidates: 0,
  });
  const aliased = route([strong, { ...standard, physicalModel: strong.physicalModel }], { name: 'baseline' });
  assert.equal(aliased.strategy.physicalVariants, 1);
  assert.equal(route([strong, { ...standard, physicalModel: undefined }], { name: 'baseline' }).strategy.unknownPhysicalCandidates, 1);
});

test('economy and balanced use declared tier only inside equally available peers', () => {
  const models = [strong, standard];
  assert.equal(route(models, { name: 'baseline' }).selected.id, strong.id);
  const economy = route(models, { name: 'economy' });
  assert.equal(economy.selected.id, standard.id);
  assert.deepEqual(economy.strategy.baseline, [strong.id, standard.id]);
  assert.deepEqual(economy.strategy.chain, [standard.id, strong.id]);
  assert.match(economy.strategy.reason, /cost hypothesis; actual cost is unknown/);
  assert.equal(route(models, { name: 'balanced' }, { kind: 'lookup' }).selected.id, standard.id);
  assert.equal(route(models, { name: 'balanced' }, { kind: 'analysis', preferEconomy: true }).selected.id, strong.id);
  assert.equal(route(models, { name: 'quality' }, { kind: 'analysis', preferEconomy: true }).selected.id, strong.id);
  assert.equal(route(models, { name: 'balanced' }).selected.id, strong.id);
  assert.equal(route(models, { name: 'quality' }).selected.id, strong.id);
  assert.equal(route(models, { name: 'adaptive' }).selected.id, strong.id);
});

test('shadow reports the proposal without changing the model or the fallback chain', () => {
  const request = { kind: 'analysis', preferEconomy: true };
  const baseline = route([strong, standard], { name: 'baseline' }, request);
  const shadow = route([strong, standard], { name: 'balanced', mode: 'shadow' }, request);
  assert.equal(shadow.selected.id, baseline.selected.id);
  assert.deepEqual(ids(shadow), ids(baseline));
  assert.deepEqual(shadow.strategy.baseline, [standard.id, strong.id]);
  assert.deepEqual(shadow.strategy.proposed, [strong.id, standard.id]);
  assert.deepEqual(shadow.strategy.chain, [standard.id, strong.id]);
  assert.equal(shadow.strategy.mode, 'shadow');
});

test('strategy cannot outrank quota evidence, fallback tiers, pool boundaries or retained same-phase work', () => {
  const models = [strong, standard];
  const sticky = route(models, { name: 'economy' }, { samePhase: true, previousModelId: strong.id });
  assert.equal(sticky.selected.id, strong.id);
  assert.equal(sticky.strategy.chain[0], strong.id);
  assert.equal(route(models, { name: 'balanced' }, { kind: 'analysis', fallbackTier: 'strong' }).selected.id, standard.id);

  const otherPool = { ...standard, poolId: 'other' };
  assert.equal(route([strong, otherPool], { name: 'economy' }, {}, [quota(), quota('other', 0.8)]).selected.id, otherPool.id);
  assert.equal(route([strong, otherPool], { name: 'economy' }, {}, [quota(), quota('other', 0.4)]).selected.id, strong.id);
  assert.equal(route([strong, otherPool], { name: 'economy' }, {}, [quota()]).selected.id, strong.id);
  assert.equal(route([strong, otherPool], { name: 'economy' }, {}, [quota()], { allowUnknown: true }).selected.id, strong.id);
  assert.equal(route([strong, otherPool], { name: 'economy' }, {}, [quota('shared', 0), quota('other')]).selected.id, otherPool.id);
});

test('tier, capabilities, authors and unavailable quotas remain hard admission gates', () => {
  const models = [strong, standard];
  for (const strategy of ['baseline', 'economy', 'balanced', 'quality', 'adaptive']) {
    const options = { name: strategy };
    const mustBeStrong = route(models, options, { minTier: 'strong', kind: 'lookup' });
    assert.deepEqual(ids(mustBeStrong), [strong.id]);
    const excludeAuthor = route(models, options, { excludePhysicalModels: [strong.physicalModel], kind: 'analysis' });
    assert.deepEqual(ids(excludeAuthor), [standard.id]);
    const blocked = route(models, options, { requiredCapabilities: ['browser'] });
    assert.equal(blocked.status, 'blocked');
    assert.deepEqual(blocked.strategy.chain, []);
    const waiting = route(models, options, {}, [quota('shared', 0)]);
    assert.equal(waiting.status, 'waiting');
    assert.deepEqual(waiting.strategy.proposed, []);
  }
});

test('worker ranking preserves the supplied parent subset and baseline order', () => {
  const shared = { quotaStatus: 'known', remainingFraction: 0.5, resetAt: '2026-12-28T13:00:00.000Z', reasons: [] };
  const candidates = [{ model: standard, ...shared }, { model: strong, ...shared }];
  const snapshot = structuredClone(candidates);
  const result = rankEligible(candidates, { kind: 'analysis' }, { name: 'balanced' });
  assert.deepEqual(result.strategy.baseline, [standard.id, strong.id]);
  assert.deepEqual(result.strategy.chain, [strong.id, standard.id]);
  assert.deepEqual(candidates, snapshot);
  assert.deepEqual(rankEligible(candidates.slice(0, 1), { kind: 'analysis' }, { name: 'balanced' }).strategy.chain, [standard.id]);
  assert.deepEqual(rankEligible(candidates, {}, undefined).candidates, candidates);
  assert.throws(() => rankEligible([candidates[0], candidates[0]], {}, { name: 'economy' }), /unique/);
});

test('independent review reservation reports only the actual writer fallback chain', () => {
  const writeDecision = route([strong, standard], { name: 'economy' });
  const reviewDecision = route([strong, standard], { name: 'baseline' });
  const snapshot = structuredClone(writeDecision);
  const result = reserveIndependentReviewer({ writeDecision, reviewDecision });
  assert.equal(result.status, 'selected');
  assert.deepEqual(result.writeDecision.strategy.baseline, [strong.id, standard.id]);
  assert.deepEqual(result.writeDecision.strategy.proposed, [standard.id, strong.id]);
  assert.deepEqual(result.writeDecision.strategy.chain, [standard.id]);
  assert.equal(result.writeDecision.strategy.physicalVariants, 1);
  assert.equal(result.writeDecision.strategy.unknownPhysicalCandidates, 0);
  assert.equal(result.reviewReserve.physicalModel, strong.physicalModel);
  assert.deepEqual(writeDecision, snapshot);

  const alias = { ...standard, physicalModel: strong.physicalModel };
  const oneFamily = route([strong, alias], { name: 'economy' });
  const blocked = reserveIndependentReviewer({ writeDecision: oneFamily, reviewDecision: oneFamily });
  assert.equal(blocked.status, 'blocked');
  assert.deepEqual(blocked.writeDecision.strategy.baseline, [strong.id, alias.id]);
  assert.deepEqual(blocked.writeDecision.strategy.chain, []);
  assert.equal(blocked.writeDecision.strategy.physicalVariants, 0);
  assert.equal(blocked.writeDecision.strategy.unknownPhysicalCandidates, 0);
});

test('invalid strategy configuration is rejected and the router fails closed', () => {
  assert.equal(validateStrategy(undefined), undefined);
  assert.deepEqual(validateStrategy({ name: 'economy' }), { name: 'economy', version: 1, mode: 'active', parameters: {} });
  for (const strategy of [null, {}, { name: 'new' }, { name: 'baseline', version: 2 }, { name: 'baseline', version: null },
    { name: 'economy', mode: 'auto' }, { name: 'economy', mode: null }, { name: 'economy', parameters: null },
    { name: 'economy', parameters: { unsafe: true } }, { name: 'economy', extra: true }]) {
    assert.throws(() => validateStrategy(strategy));
    const result = selectModel({ models: [strong], quotas: [quota()], policy: { strategy }, now });
    assert.equal(result.status, 'blocked');
    assert.equal(result.selected, null);
  }
});
