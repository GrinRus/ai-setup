import test from 'node:test';
import assert from 'node:assert/strict';
import { blockedByQuota, observeQuota, poolKey, proofKey, validateLedger } from '../src/shared-quota.mjs';
import { normalizeUsageReports } from '../src/usage.mjs';

const now = Date.parse('2026-01-01T12:00:00Z');
const iso = offset => new Date(now + offset).toISOString();
const account = 'private-account', pool = 'private-pool', plan = 'a'.repeat(64), accountProof = 'b'.repeat(64);
const model = (modelId, changes = {}) => ({ id: 'openai-codex/' + modelId, provider: 'openai-codex', modelId,
  accountId: account, poolId: pool, quotaScope: 'plan', billing: 'subscription', enabled: true, ...changes });
const one = model('one'), two = model('two'), three = model('three');
const outsider = model('other', { accountId: 'other-account', poolId: 'other-pool' });
const config = (...models) => ({ models, routing: { maxQuotaAgeMs: 300_000 }, omp: {} });
const report = (offset, windows, extra = {}) => ({
  poolId: pool, source: 'omp:openai-codex', planKey: plan, planAccountKey: accountProof,
  observedAt: iso(offset), windows, ...extra,
});
const window = (id, value, extra = {}) => ({ id, remainingFraction: value, ...extra });
const billing = (offset, subscription = true) => [{
  poolId: pool, source: 'omp:openai-codex', observedAt: iso(offset), subscription,
}];
const observe = (ledger, data, models = [one, two], extra = {}) => observeQuota(ledger,
  { config: config(...models), quotas: [data], billingEvidence: billing(Date.parse(data.observedAt) - now), now, ...extra });
const blocked = (ledger, item, quotas = [], at = now) => blockedByQuota(ledger,
  { model: item, quotas, now: at, maxQuotaAgeMs: 300_000 });

test('a saved planKnown flag cannot supply missing proof for a new observation', () => {
  const ledger = {};
  const missing = { planKey: undefined, planAccountKey: undefined };
  observe(ledger, report(-100, [window('primary', 0)], missing));
  const group = Object.values(ledger.pools[poolKey(one)].groups)[0];
  assert.equal(group.planKnown, false);
  group.planKnown = true;
  observe(ledger, report(0, [window('primary', 0.75)], missing));
  assert.equal(blocked(ledger, one), true);
});

test('a shared plan veto fences both models but not another pool', () => {
  const ledger = {};
  const negative = report(-10_000, [window('5h', 0), window('7d', 0.8)]);
  assert.equal(observe(ledger, negative), true);
  assert.equal(blocked(ledger, one), true);
  assert.equal(blocked(ledger, two), true);
  assert.equal(blocked(ledger, outsider), false);
  const healthy = report(-5_000, [window('5h', 0.5), window('7d', 0.8)]);
  assert.equal(blocked(ledger, one, [healthy]), true, 'An uncommitted local snapshot cannot lift the shared fence');
  assert.equal(observe(ledger, healthy), true);
  assert.equal(blocked(ledger, one), false);
  assert.equal(blocked(ledger, two), false);
  assert.equal(observe(ledger, healthy), false);
  assert.equal(validateLedger(ledger), true);
  const text = JSON.stringify(ledger);
  for (const secret of [account, pool, 'openai-codex', one.id, '5h', accountProof, plan]) assert.ok(!text.includes(secret));
});

test('a tied veto wins, later proof clears, and late veto cannot reappear', () => {
  const ledger = {};
  const zero = report(-10_000, [window('5h', 0)]);
  const equal = report(-10_000, [window('5h', 0.9)]);
  observe(ledger, zero);
  observe(ledger, equal);
  assert.equal(blocked(ledger, one), true);
  observe(ledger, report(-5_000, [window('5h', 0.9)]));
  assert.equal(blocked(ledger, one), false);
  assert.equal(observe(ledger, zero), false);
  assert.equal(blocked(ledger, one), false);
  observe(ledger, report(-5_000, [window('5h', 0)]));
  assert.equal(blocked(ledger, one), true, 'An equally timed veto supersedes the prior recovery');
});

test('all delivery orders converge and a same-time veto wins', () => {
  const updates = [
    report(-40_000, [window('5h', 0)]), report(-30_000, [window('5h', 0.8)]),
    report(-20_000, [window('5h', 0)]), report(-20_000, [window('5h', 0.9)]),
  ];
  const permutations = items => items.length === 0 ? [[]] :
    items.flatMap((item, index) => permutations(items.filter((_, n) => n !== index)).map(tail => [item, ...tail]));
  for (const order of permutations(updates)) {
    const ledger = {};
    for (const observation of order) observe(ledger, observation);
    assert.equal(blocked(ledger, one), true);
    observe(ledger, report(-10_000, [window('5h', 0.7)]));
    assert.equal(blocked(ledger, one), false);
  }
});

test('clock rollback cannot use a future recovery to lift an earlier veto', () => {
  const ledger = {};
  observe(ledger, report(-10_000, [window('5h', 0)]));
  observe(ledger, report(-5_000, [window('5h', 0.8)]));
  assert.equal(blocked(ledger, one), false);
  assert.equal(blocked(ledger, one, [], now - 7_000), true);
  assert.equal(blocked(ledger, one), false);
});

test('a missing prior hard window, changed source or account cannot clear a veto', () => {
  const ledger = {};
  observe(ledger, report(-10_000, [window('5h', 0), window('7d', 0.8)]));
  observe(ledger, report(-5_000, [window('5h', 1)]));
  assert.equal(blocked(ledger, one), true);
  observe(ledger, report(-4_000, [window('5h', 1), window('7d', 1)], { source: 'omp:openai-codex:other' }));
  assert.equal(blocked(ledger, one), true);
  observe(ledger, report(-3_000, [window('5h', 1), window('7d', 1)], { planAccountKey: 'c'.repeat(64) }));
  assert.equal(blocked(ledger, one), true);
  observe(ledger, report(-2_000, [window('5h', 1), window('7d', 1)]));
  assert.equal(blocked(ledger, one), false);
});

test('Codex recovery needs a matching fresh and uncontradicted subscription report', () => {
  for (const proof of [[], billing(-5_000, false), billing(-6_000), [...billing(-5_000), ...billing(-5_000, false)],
    [{ poolId: pool, observedAt: iso(-5_000), source: 'another', subscription: true }]]) {
    const ledger = {};
    observe(ledger, report(-10_000, [window('5h', 0)]));
    observe(ledger, report(-5_000, [window('5h', 1)]), [one, two], { billingEvidence: proof });
    assert.equal(blocked(ledger, one), true);
  }
});

test('an expired reset, stale report or retained old window never clears a veto', () => {
  const old = report(-500_000, [window('5h', 0, { resetAt: iso(-400_000) })]);
  const candidates = [
    report(-400_000, [window('5h', 1)]),
    report(-5_000, [window('5h', 1, { resetAt: iso(-1_000) })]),
    report(-5_000, [window('5h', 1, { observedAt: iso(-10_000) })]),
    report(-5_000, [window('5h', 1, { remainingFraction: -1 })]),
  ];
  for (const next of candidates) {
    const ledger = {};
    observe(ledger, old);
    assert.equal(blocked(ledger, one, [], now + 86_400_000), true, 'Reset time alone cannot release a shared veto');
    observe(ledger, next);
    assert.equal(blocked(ledger, one), true);
  }
});

test('a current complementary Codex window permits a fresh primary recovery but cannot clear its own veto', () => {
  for (const id of ['secondary', 'subscription:chat']) {
    for (const change of ['ok', 'unresolved', 'stale', 'older', 'reset', 'unbound']) {
      const ledger = {};
      const scoped = { catalogPlan: true, modelIds: [one.id, two.id] };
      const primary = value => window('openai-codex:primary', value, scoped);
      const companion = (positive, extra) => ({ id: 'openai-codex:' + id, ...scoped,
        ...(id === 'secondary' ? { remainingFraction: positive ? 0.6 : 0 } : { exhausted: !positive }), ...extra });
      const initial = change === 'stale' ? -400_000 : -10_000;
      observe(ledger, report(initial, [primary(0), companion(change !== 'unresolved')]));
      observe(ledger, report(-1000, [primary(0.7), companion(true, {
        observedAt: iso(change === 'older' ? initial - 1000 : initial),
        ...(change === 'reset' && { resetAt: iso(-500) }),
      })], change === 'unbound' ? { planKey: undefined } : {}));
      assert.equal(blocked(ledger, one), change !== 'ok', id + ' ' + change);
    }
  }
});

test('a catalog-plan veto also fences new models, while an expanded catalog can prove recovery', () => {
  const ledger = {};
  const native = (fraction, ids) => window('primary', fraction, { catalogPlan: true, modelIds: ids });
  observe(ledger, report(-10_000, [native(0, [one.id, two.id])]));
  assert.equal(blocked(ledger, three), true);
  assert.equal(blocked(ledger, { ...one, quotaScope: undefined }), true, 'Omitting the saved plan scope does not bypass a veto');
  const wider = report(-5_000, [native(0.7, [one.id, two.id, three.id])], { planKey: 'd'.repeat(64) });
  observe(ledger, wider, [one, two, three]);
  assert.equal(blocked(ledger, one), false);
  assert.equal(blocked(ledger, three), false);
});

test('native normalization preserves account proof when the Codex catalog expands', () => {
  const binding = { provider: one.provider, poolId: pool, credentialId: 7 };
  const profile = models => ({ ...config(...models), omp: { usageBindings: [binding] } });
  const normalized = (models, usedFraction, offset) => normalizeUsageReports([{
    provider: one.provider, fetchedAt: now + offset, metadata: { credentialId: 7 },
    raw: { rate_limit: { allowed: true, limit_reached: false } },
    limits: [{ id: 'openai-codex:primary', scope: { provider: one.provider },
      window: { id: '5h', resetsAt: now + 60_000 }, amount: { unit: 'percent', usedFraction } }],
  }], { models, bindings: [binding] });
  const before = normalized([one], 1, -10_000), after = normalized([one, two], 0.1, -5_000);
  assert.notEqual(before.quotas[0].planKey, after.quotas[0].planKey);
  assert.equal(before.quotas[0].planAccountKey, after.quotas[0].planAccountKey);
  const ledger = {};
  observeQuota(ledger, { config: profile([one]), ...before, now });
  assert.equal(blocked(ledger, two), true);
  observeQuota(ledger, { config: profile([one, two]), ...after, now });
  assert.equal(blocked(ledger, one), false);
  assert.equal(blocked(ledger, two), false);
});

test('a smaller catalog cannot clear an unscoped veto for omitted models', () => {
  const ledger = {};
  observe(ledger, report(-10_000, [window('all', 0)]));
  observe(ledger, report(-5_000, [window('all', 1)]), [one]);
  assert.equal(blocked(ledger, one), true);
  assert.equal(blocked(ledger, two), true);
});

test('a dedicated cap applies only to its declared models', () => {
  const ledger = {};
  observe(ledger, report(-10_000, [window('dedicated', 0, { modelIds: [one.id] }),
    window('other', 0.7, { modelIds: [two.id] })]));
  assert.equal(blocked(ledger, one), true);
  assert.equal(blocked(ledger, two), false);
  observe(ledger, report(-5_000, [window('other', 0.9, { modelIds: [two.id] })]));
  assert.equal(blocked(ledger, one), true);
  observe(ledger, report(-2_000, [window('dedicated', 0.3, { modelIds: [one.id] }),
    window('other', 0.9, { modelIds: [two.id] })]));
  assert.equal(blocked(ledger, one), false);
});

test('pool-wide exhaustion requires an explicit positive pool observation', () => {
  const ledger = {};
  observe(ledger, report(-10_000, [window('5h', 1)], { exhausted: true }));
  observe(ledger, report(-5_000, [window('5h', 1)]));
  assert.equal(blocked(ledger, one), true);
  observe(ledger, report(-3_000, [window('5h', 1)], { exhausted: false }));
  assert.equal(blocked(ledger, one), false);
});

test('window IDs cannot collide with the separate pool-wide marker', () => {
  const ledger = {};
  observe(ledger, report(-10_000, [window('$pool', 1)], { exhausted: true }));
  observe(ledger, report(-5_000, [window('$pool', 1)]));
  assert.equal(blocked(ledger, one), true);
  observe(ledger, report(-3_000, [window('$pool', 1)], { exhausted: false }));
  assert.equal(blocked(ledger, one), false);
});

test('an unproven plan may add a veto but cannot clear it', () => {
  const ledger = {};
  const withoutProof = { planKey: undefined, planAccountKey: undefined };
  observe(ledger, report(-10_000, [window('5h', 0)], withoutProof));
  observe(ledger, report(-5_000, [window('5h', 1)], withoutProof));
  observe(ledger, report(-1_000, [window('5h', 1)]));
  assert.equal(blocked(ledger, one), true);
});

test('a different provider with a proven subscription binding keeps independent quota history', () => {
  const kimi = model('example', { id: 'kimi-code/example', provider: 'kimi-code', accountId: 'kimi-account',
    poolId: 'kimi-pool', quotaScope: undefined });
  const snapshot = (offset, value) => ({ poolId: kimi.poolId, source: 'omp:kimi-code', observedAt: iso(offset),
    planAccountKey: 'd'.repeat(64), windows: [window('5h', value)] });
  const ledger = {};
  observeQuota(ledger, { config: config(kimi), quotas: [snapshot(-10_000, 0)], billingEvidence: [], now });
  assert.equal(blocked(ledger, kimi), true);
  assert.equal(blocked(ledger, one), false);
  observeQuota(ledger, { config: config(kimi), quotas: [snapshot(-5_000, 0.7)], billingEvidence: [], now });
  assert.equal(blocked(ledger, kimi), false);
});

test('proof keys are scoped to pool, source, plan and pinned explicit bindings', () => {
  const first = report(-10_000, [window('5h', 0)]);
  assert.match(poolKey(one), /^[a-f0-9]{64}$/);
  assert.match(proofKey(one, first, config(one, two)), /^[a-f0-9]{64}$/);
  assert.equal(proofKey(one, first, config(one, two)), proofKey(two, first, config(one, two)));
  assert.notEqual(proofKey(one, first, config(one, two)),
    proofKey(one, { ...first, source: 'omp:openai-codex:other' }, config(one, two)));
  assert.notEqual(proofKey(one, first, config(one, two)),
    proofKey(one, { ...first, planAccountKey: 'c'.repeat(64) }, config(one, two)));
  assert.equal(proofKey(one, { ...first, source: 'omp:other' }, config(one, two)), undefined);
  assert.equal(proofKey(one, { ...first, planAccountKey: 'invalid' }, config(one, two)), undefined);
  assert.equal(proofKey(one, { ...first, planIdentityConflict: true }, config(one, two)), undefined);
  assert.equal(proofKey(one, { ...first, planIdentityConflict: 'unknown' }, config(one, two)), undefined);
  const binding = { ...config(one, two), omp: { usageBindings: [{ provider: one.provider, poolId: pool,
    accountId: 'native-account', credentialId: 7, windows: [{ id: '5h', windowId: '5h' }] }] } };
  const mapped = { ...first, planKey: undefined, planAccountKey: undefined };
  assert.match(proofKey(one, mapped, binding), /^[a-f0-9]{64}$/);
  const unpinned = structuredClone(binding); delete unpinned.omp.usageBindings[0].accountId;
  assert.equal(proofKey(one, mapped, unpinned), undefined);
  const ledger = {};
  observeQuota(ledger, { config: binding, quotas: [mapped], billingEvidence: billing(-10_000), now });
  observeQuota(ledger, { config: binding, quotas: [{ ...mapped, observedAt: iso(-5_000), windows: [window('5h', 1)] }],
    billingEvidence: billing(-5_000), now });
  assert.equal(blocked(ledger, one), false);
});

test('unrelated observations and local quota data do not manufacture a shared veto', () => {
  const ledger = {};
  const negative = report(-10_000, [window('5h', 0)]);
  assert.equal(blocked(ledger, one, [negative]), false);
  assert.equal(observeQuota(ledger, { config: config(one, two), quotas: [], billingEvidence: [], now }), false);
  assert.deepEqual(ledger, {});
  assert.equal(observeQuota(ledger, { config: config(one, two), quotas: [report(1, [window('5h', 0)])],
    billingEvidence: [], now }), false);
  assert.deepEqual(ledger, {});
});

test('invalid saved data and mixed pool accounts fail closed', () => {
  const ledger = {};
  observe(ledger, report(-10_000, [window('5h', 0)]));
  for (const bad of [null, [], new Date(), new Map(), Object.create({ inherited: true }),
    { version: 2, pools: {} }, { version: 1, pools: { bad: {} } },
    { ...structuredClone(ledger), extra: 'unexpected' }]) {
    assert.throws(() => validateLedger(bad), /Invalid shared quota ledger/);
    assert.throws(() => blocked(bad, one), /Invalid shared quota ledger/);
    assert.throws(() => observe(bad, report(-5_000, [window('5h', 1)])), /Invalid shared quota ledger/);
  }
  assert.throws(() => observeQuota({}, { config: config(one, model('other', { accountId: 'different' })),
    quotas: [report(-1_000, [window('5h', 0)])], billingEvidence: [], now }), /mixes accounts/);
  for (const corrupt of [
    copy => { Object.values(copy.pools)[0].models.push('not-a-hash'); },
    copy => { Object.values(Object.values(copy.pools)[0].groups)[0].planKnown = 'yes'; },
    copy => { const w = Object.values(Object.values(Object.values(copy.pools)[0].groups)[0].windows)[0]; w.vetoAt = w.seenAt + 1; },
    copy => { const w = Object.values(Object.values(Object.values(copy.pools)[0].groups)[0].windows)[0]; w.scope = 'unrecognized'; },
  ]) {
    const bad = structuredClone(ledger);
    corrupt(bad);
    assert.throws(() => validateLedger(bad), /Invalid shared quota ledger/);
    assert.throws(() => blocked(bad, one), /Invalid shared quota ledger/);
  }
});
