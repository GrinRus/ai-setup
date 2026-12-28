import test from 'node:test';
import assert from 'node:assert/strict';
import { selectModel } from '../src/routing.mjs';

const NOW = Date.parse('2026-11-29T12:00:00Z');
const at = offset => new Date(NOW + offset).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
function model(id, overrides = {}) {
  return {
    id: `example/${id}`, provider: 'example', modelId: id,
    accountId: 'test-account', poolId: `pool-${id}`,
    tier: 'standard', capabilities: ['code', 'tools'],
    billing: 'subscription', enabled: true, physicalModel: id,
    contextTokens: 128_000, ...overrides,
  };
}
function quota(poolId, windows, overrides = {}) {
  return { poolId, observedAt: at(-MINUTE), source: 'test-fixture', windows, ...overrides };
}
function window(id = '5h', fraction = 0.5, resetOffset = HOUR) {
  return { id, remainingFraction: fraction, resetAt: at(resetOffset) };
}
function route(models, quotas = [], request = {}, policy = {}) {
  return selectModel({ models, quotas, request, policy, now: NOW });
}

test('quality, tools, context, explicit enablement and subscription billing gate quota ranking', () => {
  const models = [
    model('weak', { tier: 'economy' }),
    model('no-tools', { capabilities: ['code'] }),
    model('small-context', { contextTokens: 4096 }),
    model('payg', { billing: 'api' }),
    model('disabled', { enabled: false }),
    model('good'),
  ];
  const result = route(models, [], { minTier: 'standard', requiredCapabilities: ['tools'], minContextTokens: 8192 });
  assert.equal(result.selected.id, 'example/good');
  assert.equal(result.candidates[0].quotaStatus, 'unknown');
  assert.equal(result.rejected.length, 5);
});

test('ranks headroom before earlier reset; maxTier can reserve stronger models', () => {
  const models = [model('soon'), model('room'), model('strong', { tier: 'strong' })];
  const quotas = [
    quota('pool-soon', [window('5h', 0.2, MINUTE)]),
    quota('pool-room', [window('5h', 0.8, HOUR)]),
    quota('pool-strong', [window('5h', 1, HOUR)]),
  ];
  assert.equal(route(models, quotas).selected.id, 'example/strong');
  assert.equal(route(models, quotas, { maxTier: 'standard' }).selected.id, 'example/room');
  quotas[1].windows[0].remainingFraction = 0.2;
  assert.equal(route(models, quotas, { maxTier: 'standard' }).selected.id, 'example/soon');
});

test('economy preference only breaks ties after known quota, headroom and reset time', () => {
  const models = [model('a-standard'), model('z-economy', { tier: 'economy' })];
  const request = { minTier: 'economy', maxTier: 'standard', preferEconomy: true };
  const standard = quota('pool-a-standard', [window('5h', 0.5, HOUR)]);
  const economy = quota('pool-z-economy', [window('5h', 0.5, HOUR)]);
  assert.equal(route(models, [standard], request).selected.id, 'example/a-standard', 'known quota precedes economy');
  economy.windows[0].remainingFraction = 0.4;
  assert.equal(route(models, [standard, economy], request).selected.id, 'example/a-standard', 'headroom precedes economy');
  economy.windows[0].remainingFraction = 0.5;
  economy.windows[0].resetAt = at(2 * HOUR);
  assert.equal(route(models, [standard, economy], request).selected.id, 'example/a-standard', 'earlier reset precedes economy');
  economy.windows[0].resetAt = at(HOUR);
  assert.equal(route(models, [standard, economy], request).selected.id, 'example/z-economy', 'economy breaks the final tie');
  assert.equal(route(models, [standard, economy]).selected.id, 'example/a-standard', 'legacy ranking is unchanged');
  assert.equal(route(models, [], request).selected.id, 'example/z-economy', 'equally unknown quota is still a tie');
  assert.equal(route(models, [standard, economy], { ...request, samePhase: true, previousModelId: 'example/a-standard' }).selected.id,
    'example/a-standard', 'an eligible same-phase model remains stable');
  const malformed = route(models, [], { ...request, preferEconomy: 'yes' });
  assert.equal(malformed.status, 'blocked');
  assert.match(malformed.reason, /preferEconomy/);
});

test('equivalent used and remaining counters defer to reset and then economy', () => {
  const models = [model('a'), model('z', { tier: 'economy' })];
  for (const [used, limit, remaining] of [[80, 100, 0.2], [94, 100, 0.06], [9999, 10000, 0.0001], [99999, 100000, 0.00001]]) {
    const standard = quota('pool-a', [window('5h', remaining, HOUR)]);
    const economy = quota('pool-z', [{ id: '5h', used, limit, resetAt: at(MINUTE) }]);
    assert.equal(route(models, [standard, economy]).selected.id, 'example/z', 'earlier reset');
    economy.windows[0].resetAt = at(HOUR);
    assert.equal(route(models, [standard, economy], { preferEconomy: true }).selected.id, 'example/z', 'economy');
    assert.equal(route(models, [standard, economy]).selected.id, 'example/a', 'catalog order');
  }
});

test('equivalent limiting windows use the slowest reset within and across simultaneous snapshots', () => {
  const short = window('5h', 1 - 0.8, MINUTE);
  const day = window('day', 0.2, 12 * HOUR);
  for (const quotas of [
    [quota('pool-a', [short, day])],
    [quota('pool-a', [short]), quota('pool-a', [day])],
  ]) {
    const [candidate] = route([model('a')], quotas).candidates;
    assert.equal(candidate.resetAt, day.resetAt);
    assert.equal(candidate.remainingFraction, short.remainingFraction, 'keep the raw minimum for reporting');
  }
});

test('tiny positive balances remain ordered ahead of exact exhaustion regardless of catalog order', () => {
  const models = [model('a', { tier: 'economy' }), model('b'), model('c'), model('empty')];
  const quotas = [1e-20, 2e-20, 3e-20, 0].map((value, i) => quota(models[i].poolId, [window('5h', value)]));
  for (const order of [models, [...models].reverse(), [models[1], models[2], models[0], models[3]]]) {
    const result = route(order, quotas, { preferEconomy: true });
    assert.deepEqual(result.candidates.map(candidate => candidate.model.modelId), ['c', 'b', 'a']);
    assert.deepEqual(result.rejected.map(item => item.modelId), ['example/empty']);
  }
});

test('month exhaustion blocks even if the short window is almost unused', () => {
  const result = route([model('a')], [quota('pool-a', [window('5h', 0.99), window('month', 0, 24 * HOUR)])]);
  assert.equal(result.status, 'waiting');
  assert.equal(result.selected, null);
  assert.equal(result.retryAt, at(24 * HOUR));
  assert.match(result.rejected[0].reasons.join(' '), /month: confirmed exhausted/);
});

test('all exhausted windows must recover; informational detail is not another cap', () => {
  const models = [model('a')];
  const quotas = [quota('pool-a', [window('5h', 0, HOUR), window('month', 0, 24 * HOUR)])];
  assert.equal(route(models, quotas).retryAt, at(24 * HOUR));
  const detail = { ...window('month-code-detail', 0), blocking: false };
  const available = route(models, [quota('pool-a', [window('month-total', 0.4), detail])]);
  assert.equal(available.status, 'selected');
  assert.equal(available.candidates[0].remainingFraction, 0.4);
});

test('models sharing a pool share the same hard limits, without invented model capacity', () => {
  const models = [model('a', { poolId: 'shared' }), model('b', { poolId: 'shared' }), model('other')];
  const quotas = [quota('shared', [window('week', 0, HOUR)]), quota('pool-other', [window('week', 0.1)])];
  const result = route(models, quotas);
  assert.equal(result.selected.id, 'example/other');
  assert.deepEqual(result.rejected.map(item => item.modelId), ['example/a', 'example/b']);
});

test('model-scoped hard limits do not block unrelated models in the same account', () => {
  const models = [model('a', { poolId: 'shared' }), model('b', { poolId: 'shared' })];
  const quotas = [quota('shared', [window('account', 0.4), { ...window('model-a', 0), modelIds: ['example/a'] }])];
  assert.equal(route(models, quotas).selected.id, 'example/b');
});

test('unknown and stale quotas remain visibly unknown, with known models preferred', () => {
  const models = [model('a-unknown'), model('b-stale'), model('c-known')];
  const quotas = [
    quota('pool-b-stale', [window('5h', 1)], { observedAt: at(-10 * MINUTE) }),
    quota('pool-c-known', [window('5h', 0.01)]),
  ];
  const result = route(models, quotas);
  assert.equal(result.selected.id, 'example/c-known');
  for (const candidate of result.candidates.slice(1)) {
    assert.equal(candidate.quotaStatus, 'unknown');
    assert.equal(candidate.remainingFraction, undefined);
  }
  assert.equal(route([models[0]], [], {}, { allowUnknown: false }).status, 'waiting');
});

test('confirmed exhausted quota stays blocked when stale, then becomes unknown after reset', () => {
  const models = [model('a')];
  const stillBlocked = quota('pool-a', [window('month', 0, HOUR)], { observedAt: at(-10 * MINUTE) });
  assert.equal(route(models, [stillBlocked]).status, 'waiting');
  const resetPassed = quota('pool-a', [window('month', 0, -MINUTE)], { observedAt: at(-10 * MINUTE) });
  const result = route(models, [resetPassed]);
  assert.equal(result.status, 'selected');
  assert.equal(result.candidates[0].quotaStatus, 'unknown');
  assert.equal(result.candidates[0].remainingFraction, undefined);
});

test('an old healthy snapshot cannot reopen an active exhaustion observation', () => {
  const models = [model('a')];
  const healthy = quota('pool-a', [window('5h', 1)], { observedAt: at(-3 * MINUTE) });
  const exhausted = quota('pool-a', [window('5h', 0)], { observedAt: at(-2 * MINUTE) });
  assert.equal(route(models, [healthy, exhausted]).status, 'waiting');
  assert.equal(route(models, [exhausted, healthy]).status, 'waiting');
});

test('a known plan change cannot reopen a shared pool, even when unknown quota is allowed', () => {
  const models = [model('a')];
  const scope = ['example/a'];
  const planWindow = fraction => ({ ...window('openai-codex:primary', fraction), modelIds: scope, catalogPlan: true });
  const old = quota('pool-a', [planWindow(0)], { observedAt: at(-2 * MINUTE), planKey: 'old', planAccountKey: 'account-a' });
  const same = quota('pool-a', [planWindow(0.9)], { planKey: 'old', planAccountKey: 'account-a' });
  const changed = { ...same, planKey: 'new', planAccountKey: 'account-b' };
  assert.equal(route(models, [old, same], {}, { allowUnknown: false }).status, 'selected');
  for (const allowUnknown of [false, true]) {
    assert.equal(route(models, [old, changed], {}, { allowUnknown }).status, 'waiting');
    assert.equal(route(models, [{ ...old, windows: [planWindow(0.5)] }, changed], {}, { allowUnknown }).status, 'waiting');
    // An older session can still prove a change using equal catalog scopes.
    const { planAccountKey: ignoredOld, ...oldSession } = old;
    const { planAccountKey: ignoredNew, ...newSession } = changed;
    assert.equal(route(models, [oldSession, newSession], {}, { allowUnknown }).status, 'waiting');
    // A changed account is detected even if the catalog was also expanded.
    const expanded = { ...changed, windows: [{ ...planWindow(0.9), modelIds: [...scope, 'example/b'] }] };
    assert.equal(route(models, [old, expanded], {}, { allowUnknown }).status, 'waiting');
  }
});

test('missing plan identities retain legacy behavior and another pool has its own identity', () => {
  const models = [model('a'), model('b')];
  const old = quota('pool-a', [window('5h', 0)], { observedAt: at(-2 * MINUTE) });
  const recovered = quota('pool-a', [window('5h', 0.9)]);
  assert.equal(route([models[0]], [old, recovered], {}, { allowUnknown: false }).status, 'selected');
  assert.equal(route([models[0]], [{ ...old, planKey: 'legacy' }, recovered], {}, { allowUnknown: false }).status, 'selected');
  const unaffected = quota('pool-b', [window('5h', 0.8)], { planAccountKey: 'another-pool' });
  assert.equal(route(models, [{ ...old, planAccountKey: 'pool-a' }, unaffected], {}, { allowUnknown: false }).selected.id, 'example/b');
});

test('a historical reset needs an observation after the reset before claiming capacity', () => {
  const models = [model('a')];
  const exhausted = quota('pool-a', [window('month', 0, -MINUTE)], { observedAt: at(-4 * MINUTE) });
  const preResetHealthy = quota('pool-a', [window('month', 0.8)], { observedAt: at(-5 * MINUTE) });
  const result = route(models, [exhausted, preResetHealthy]);
  assert.equal(result.candidates[0].quotaStatus, 'unknown');
  assert.equal(result.candidates[0].remainingFraction, undefined);
  const refreshed = quota('pool-a', [window('month', 0.9)], { observedAt: at(-30_000) });
  assert.equal(route(models, [exhausted, refreshed]).candidates[0].quotaStatus, 'known');
});

test('only a newer healthy observation of the exhausted window and scope can recover it', () => {
  const models = [model('a')];
  const exhausted = quota('pool-a', [{ id: 'month', remainingFraction: 0 }], { observedAt: at(-2 * MINUTE) });
  const anotherWindow = quota('pool-a', [window('5h', 0.9)]);
  assert.equal(route(models, [exhausted, anotherWindow]).status, 'waiting');
  const otherSource = quota('pool-a', [window('month', 0.9)], { source: 'different-source' });
  assert.equal(route(models, [exhausted, otherSource]).status, 'waiting');
  const scoped = quota('pool-a', [{ ...window('month', 0.9), modelIds: ['example/a'] }]);
  assert.equal(route(models, [exhausted, scoped]).status, 'waiting');
  const recovered = quota('pool-a', [window('month', 0.9)]);
  assert.equal(route(models, [exhausted, recovered]).status, 'selected');
});

test('an authoritative refill can recover a window before its previous predicted reset', () => {
  const models = [model('a')];
  const exhausted = quota('pool-a', [window('5h', 0, HOUR)], { observedAt: at(-2 * MINUTE) });
  const refill = quota('pool-a', [window('5h', 0.9, 2 * HOUR)]);
  const result = route(models, [exhausted, refill]);
  assert.equal(result.status, 'selected');
  assert.equal(result.candidates[0].remainingFraction, 0.9);
  assert.equal(result.candidates[0].resetAt, at(2 * HOUR));
});

test('a superseded exhaustion does not return when the later positive observation becomes stale', () => {
  const models = [model('a')];
  const exhausted = quota('pool-a', [window('5h', 0)], { observedAt: at(-15 * MINUTE) });
  const refill = quota('pool-a', [window('5h', 0.9)], { observedAt: at(-10 * MINUTE) });
  const result = route(models, [exhausted, refill]);
  assert.equal(result.status, 'selected');
  assert.equal(result.candidates[0].quotaStatus, 'unknown');
  assert.equal(result.candidates[0].remainingFraction, undefined);
});

test('a missing previously observed cap does not become an apparently complete healthy balance', () => {
  const models = [model('a')];
  const older = quota('pool-a', [window('month', 0.01)], { observedAt: at(-2 * MINUTE) });
  const partial = quota('pool-a', [window('5h', 0.9)]);
  const result = route(models, [older, partial]);
  assert.equal(result.candidates[0].quotaStatus, 'unknown');
  assert.equal(result.candidates[0].remainingFraction, undefined);
});

test('a cached view can share a timestamp with a full subscription report but cannot clear a hard limit', () => {
  const models = [model('a')];
  const cached = quota('pool-a', [window('primary', 0.4), { id: 'meter:chat', exhausted: false }]);
  const full = quota('pool-a', [...cached.windows, { id: 'subscription:chat', exhausted: false }]);
  const strict = snapshots => route(models, snapshots, {}, { allowUnknown: false });
  for (const snapshots of [[cached, full], [full, cached]]) {
    assert.equal(strict(snapshots).candidates[0].quotaStatus, 'known');
  }
  const newer = { ...cached, observedAt: at(-MINUTE + 1) };
  assert.equal(strict([full, newer]).status, 'waiting');
  const exhausted = quota('pool-a', [...cached.windows, { id: 'subscription:chat', exhausted: true }]);
  assert.equal(strict([full, cached, exhausted]).status, 'waiting');
  assert.equal(strict([exhausted, newer]).status, 'waiting');
});

test('new fresh capacity clears undated exhaustion but preserves another dated hard cap', () => {
  const models = [model('a')];
  const undated = { id: '5h', remainingFraction: 0 };
  const previous = quota('pool-a', [undated], { observedAt: at(-2 * MINUTE) });
  const fresh = quota('pool-a', [window('5h', 0.5)]);
  assert.equal(route(models, [previous, fresh]).status, 'selected');
  previous.windows.push(window('month', 0, 24 * HOUR));
  const result = route(models, [previous, fresh]);
  assert.equal(result.status, 'waiting');
  assert.equal(result.retryAt, at(24 * HOUR));
});

test('quota reset timestamps already past at observation do not authorize retry', () => {
  const result = route([model('a')], [quota('pool-a', [window('5h', 0, -10 * MINUTE)])]);
  assert.equal(result.status, 'waiting');
  assert.equal(result.retryAt, undefined);
});

test('unknown retry timing in one exhausted window does not invent a wake-up time', () => {
  const result = route([model('a')], [quota('pool-a', [window('5h', 0), { id: 'month', remainingFraction: 0 }])]);
  assert.equal(result.status, 'waiting');
  assert.equal(result.retryAt, undefined);
});

test('pool exhaustion also applies without a detailed window report', () => {
  const result = route([model('a')], [quota('pool-a', [], { exhausted: true, retryAt: at(HOUR) })]);
  assert.equal(result.status, 'waiting');
  assert.equal(result.retryAt, at(HOUR));
});

test('same-phase stability prevents churn but cannot retain an exhausted or weak model', () => {
  const models = [model('a'), model('b')];
  const quotas = [quota('pool-a', [window('5h', 0.1)]), quota('pool-b', [window('5h', 0.9)])];
  const request = { samePhase: true, previousModelId: 'example/a' };
  assert.equal(route(models, quotas, request).selected.id, 'example/a');
  quotas[0].windows[0].remainingFraction = 0;
  assert.equal(route(models, quotas, request).selected.id, 'example/b');
  models[0].tier = 'economy';
  assert.equal(route(models, [], { ...request, minTier: 'standard' }).selected.id, 'example/b');
});

test('independent review excludes aliases of the same physical model', () => {
  const models = [
    model('original', { physicalModel: 'physical-a' }),
    model('alias', { physicalModel: 'physical-a' }),
    model('unidentified', { physicalModel: undefined }),
    model('reviewer'),
  ];
  const result = route(models, [], { excludePhysicalModels: ['physical-a'] });
  assert.equal(result.selected.id, 'example/reviewer');
  assert.equal(result.rejected.length, 3);
});

test('quality/config blockage is distinct from resource waiting', () => {
  assert.equal(route([model('a', { tier: 'economy' })], [], { minTier: 'strong' }).status, 'blocked');
  assert.equal(route([], []).status, 'blocked');
  const models = [model('a'), model('b')];
  const quotas = [quota('pool-a', [window('5h', 0, HOUR)]), quota('pool-b', [window('5h', 0, 2 * HOUR)])];
  const result = route(models, quotas);
  assert.equal(result.status, 'waiting');
  assert.equal(result.retryAt, at(HOUR));
});

test('malformed snapshots cannot silently become healthy or a full quota', () => {
  const snapshots = [
    quota('pool-a', [{ id: '5h', remainingFraction: 2 }]),
    quota('pool-a', [{ id: '5h', remainingFraction: 0.5, resetAt: 'tomorrow' }]),
    quota('pool-a', [{ id: '5h', used: '2', limit: 10 }]),
    quota('pool-a', [window()], { observedAt: at(MINUTE) }),
    quota('pool-a', [window()], { source: '' }),
  ];
  for (const snapshot of snapshots) {
    const result = route([model('a')], [snapshot]);
    assert.equal(result.candidates[0].quotaStatus, 'unknown');
    assert.equal(result.candidates[0].remainingFraction, undefined);
    assert.equal(route([model('a')], [snapshot], {}, { allowUnknown: false }).status, 'waiting');
  }
});

test('overrun or contradictory counters preserve an observed hard exhaustion', () => {
  const windows = [
    { id: 'month', used: 11, limit: 10, resetAt: at(HOUR) },
    { id: 'month', used: 10, limit: 10, remainingFraction: 0.9, resetAt: at(HOUR) },
    { id: 'month', used: 0, limit: 0, resetAt: at(HOUR) },
  ];
  for (const hardWindow of windows) assert.equal(route([model('a')], [quota('pool-a', [hardWindow])]).status, 'waiting');
});

test('catalog ambiguity and malformed requests fail closed', () => {
  assert.equal(route([model('a'), model('a')]).status, 'blocked');
  assert.equal(route([model('a')], [], { minTier: 'super' }).status, 'blocked');
  assert.equal(route([model('a')], [], { fallbackTier: 'super' }).status, 'blocked');
  assert.equal(route([model('a')], [], { fallbackTier: ['strong'] }).status, 'blocked');
  assert.equal(route([model('a')], [], { minTier: 'strong', maxTier: 'economy' }).status, 'blocked');
  assert.equal(route([model('a')], [], {}, { maxQuotaAgeMs: -1 }).status, 'blocked');
  assert.equal(route([null, 'bad', model('a', { poolId: '' })]).status, 'blocked');
});

test('routing does not mutate inputs and results are JSON serializable', () => {
  const models = [model('a'), model('b')];
  const quotas = [quota('pool-a', [window('month', 0.2), window('5h', 0.2, 2 * HOUR)])];
  const request = { previousModelId: 'example/b', samePhase: true };
  const before = structuredClone({ models, quotas, request });
  const result = route(models, quotas, request);
  assert.deepEqual({ models, quotas, request }, before);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  const known = result.candidates.find(candidate => candidate.model.id === 'example/a');
  assert.equal(known.resetAt, at(2 * HOUR));
});

test('a newer observation of the same exhausted cap updates its reset without requiring a refill first', () => {
  const models = [model('a')];
  const undated = quota('pool-a', [{ id: 'month', remainingFraction: 0 }], { observedAt: at(-4 * MINUTE) });
  const learnedReset = quota('pool-a', [window('month', 0, -MINUTE)], { observedAt: at(-2 * MINUTE) });
  for (const observations of [[undated, learnedReset], [learnedReset, undated]]) {
    const decision = route(models, observations);
    assert.equal(decision.status, 'selected');
    assert.equal(decision.candidates[0].quotaStatus, 'unknown');
  }
  const upcomingReset = quota('pool-a', [window('month', 0, HOUR)]);
  assert.equal(route(models, [undated, upcomingReset]).retryAt, at(HOUR));
  const anotherCap = quota('pool-a', [{ id: 'week', remainingFraction: 0 }]);
  assert.equal(route(models, [undated, learnedReset, anotherCap]).status, 'waiting');
});

test('an impossible calendar date cannot be accepted as a recovery observation', () => {
  const models = [model('a')];
  const invalid = quota('pool-a', [window('month', 0.9)], { observedAt: '2026-02-30T12:00:00Z' });
  assert.equal(route(models, [invalid], {}, { maxQuotaAgeMs: 365 * 24 * HOUR }).candidates[0].quotaStatus, 'unknown');
});

test('a shared pool cannot borrow capacity across conflicting configured accounts', () => {
  const models = [model('a', { poolId: 'shared' }), model('b', { poolId: 'shared', accountId: 'different-account' })];
  const decision = route(models, [quota('shared', [window('month', 0.9)])]);
  assert.equal(decision.status, 'blocked');
  assert.equal(decision.candidates.length, 0);
  assert.ok(decision.rejected.every(item => item.reasons.some(reason => /identit/.test(reason))));
});
