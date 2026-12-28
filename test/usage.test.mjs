import test from 'node:test';
import assert from 'node:assert/strict';
import { invalidateNativeUsage, normalizeUsageReports, readAdmissionUsage, readNativeUsage, usageInventory } from '../src/usage.mjs';
import { selectModel } from '../src/routing.mjs';

const time = Date.parse('2026-11-29T12:00:00Z');
const model = (provider, poolId = 'plan') => ({
  id: `${provider}/model`, modelId: 'model', provider, accountId: 'local-account', poolId,
  billing: 'subscription', enabled: true, tier: 'standard', capabilities: ['code', 'tools'],
});
const limit = (provider, windowId, usedFraction, extra = {}) => ({
  id: `${provider}:${windowId}`, scope: { provider, accountId: 'account-a', windowId },
  window: { id: windowId, resetsAt: time + 3_600_000 }, amount: { unit: 'percent', usedFraction }, ...extra,
});
const report = (provider, limits, extra = {}) => ({
  provider, fetchedAt: time, limits, metadata: { credentialId: 7, accountId: 'account-a' }, ...extra,
});

test('adding a Codex plan model keeps shared coverage without clearing an exhausted or missing gate', () => {
  const provider = 'openai-codex';
  const writer = { ...model(provider), quotaScope: 'plan' };
  const reviewer = { ...writer, id: `${provider}/review`, modelId: 'review' };
  const models = [writer, reviewer];
  const binding = { poolId: 'plan', provider, credentialId: 7 };
  const snapshot = (catalog, used, at, override = {}) => normalizeUsageReports([report(provider, [
    limit(provider, '7d', used, { id: 'openai-codex:primary' }),
  ], { fetchedAt: at, metadata: { credentialId: 7, allowed: true, limitReached: false },
    raw: { rate_limit: { allowed: true, limit_reached: false } } })],
  { models: catalog, bindings: [{ ...binding, ...override }] }).quotas[0];
  const before = snapshot([writer], 0.3, time - 600_000);
  const after = snapshot(models, 0.5, time);
  const route = (old, current) => selectModel({ models: [writer], now: time, quotas: [old, current], policy: { allowUnknown: false } });
  assert.equal(route(before, after).candidates[0]?.remainingFraction, 0.5);
  const legacy = { ...before, windows: before.windows.map(({ catalogPlan, ...window }) => window) };
  assert.equal(route(legacy, after).candidates[0]?.remainingFraction, 0.5);
  assert.equal(route(snapshot([writer], 1, time - 1000), after).status, 'waiting');
  assert.equal(route(before, snapshot(models, 0.5, time - 500_000)).status, 'waiting');
  assert.equal(route(before, { ...after, source: 'other' }).status, 'waiting');
  assert.equal(route(before, { ...after, windows: after.windows.slice(0, 1) }).status, 'waiting');
  assert.equal(route(snapshot(models, 0.3, time - 1000), snapshot([writer], 0.5, time)).status, 'waiting');
  const mapped = (catalog, at) => snapshot(catalog, 0.5, at, { windows: [
    { id: 'openai-codex:primary', limitId: 'openai-codex:primary', modelIds: catalog.map(item => item.id) },
  ] });
  assert.equal(route(before, mapped(models, time)).status, 'waiting');
  assert.equal(route(mapped([writer], time - 1000), after).status, 'waiting');
});

test('account identity distinguishes changed accounts and pinned credentials without depending on the catalog', () => {
  const provider = 'openai-codex';
  const writer = { ...model(provider), quotaScope: 'plan' };
  const reviewer = { ...writer, id: `${provider}/review`, modelId: 'review' };
  const nativeReport = accountId => report(provider, [limit(provider, '5h', 0.1, {
    id: `${provider}:primary`, scope: { provider, accountId, windowId: '5h' },
  })], { metadata: { credentialId: 7, accountId } });
  const snapshot = (catalog, sample, binding) => normalizeUsageReports([sample], { models: catalog, bindings: [binding] }).quotas[0];
  const credentialBinding = { poolId: 'plan', provider, credentialId: 7 };
  const first = snapshot([writer], nativeReport('account-a'), credentialBinding);
  const expanded = snapshot([writer, reviewer], nativeReport('account-a'), credentialBinding);
  const changed = snapshot([writer, reviewer], nativeReport('account-b'), credentialBinding);
  assert.match(first.planAccountKey, /^[a-f0-9]{64}$/);
  assert.notEqual(first.planKey, expanded.planKey, 'planKey still binds the catalog');
  assert.equal(first.planAccountKey, expanded.planAccountKey);
  assert.notEqual(first.planAccountKey, changed.planAccountKey);
  const spent = nativeReport('account-a');
  spent.limits[0].amount.usedFraction = 1;
  spent.fetchedAt = time - 2000;
  for (const allowUnknown of [false, true]) {
    assert.equal(selectModel({ models: [writer], now: time, policy: { allowUnknown },
      quotas: [snapshot([writer], spent, credentialBinding), changed] }).status, 'waiting');
  }

  const explicit = { poolId: 'plan', provider, accountId: 'account-a', windows: [
    { id: 'five-hours', limitId: `${provider}:primary` },
  ] };
  const withOptionalCredential = snapshot([writer], nativeReport('account-a'), explicit);
  const withoutCredential = nativeReport('account-a');
  delete withoutCredential.metadata.credentialId;
  assert.equal(snapshot([writer], withoutCredential, explicit).planAccountKey, withOptionalCredential.planAccountKey);
  assert.equal(withOptionalCredential.planKey, undefined, 'explicit mappings do not bridge plan windows');
  const pinned = snapshot([writer], nativeReport('account-a'), { ...explicit, credentialId: 7 });
  assert.notEqual(pinned.planAccountKey, withOptionalCredential.planAccountKey);
  assert.equal(snapshot([writer], nativeReport('account-a'), { ...explicit, accountId: undefined, credentialId: 7 }).planAccountKey, undefined);

  const otherProvider = 'kimi-code-global';
  const otherModel = model(otherProvider);
  const otherBinding = { poolId: 'plan', provider: otherProvider, accountId: 'account-a' };
  const otherReport = report(otherProvider, [limit(otherProvider, '5h', 0.1)], { metadata: { accountId: 'account-a' } });
  assert.match(snapshot([otherModel], otherReport, otherBinding).planAccountKey, /^[a-f0-9]{64}$/);
  assert.equal(normalizeUsageReports([otherReport, otherReport], { models: [otherModel], bindings: [otherBinding] }).quotas[0].planAccountKey, undefined);
});

test('one batch with conflicting native accounts cannot clear a prior veto', () => {
  const provider = 'openai-codex';
  const writer = { ...model(provider), quotaScope: 'plan' };
  const bindings = [{ poolId: 'plan', provider, credentialId: 7 }];
  const snapshot = (accountId, used, age) => report(provider, [limit(provider, '5h', used, {
    id: `${provider}:primary`, scope: { provider, accountId, windowId: '5h' },
  })], { fetchedAt: time - age, metadata: { credentialId: 7, accountId } });
  const normalize = samples => normalizeUsageReports(samples, { models: [writer], bindings }).quotas;
  const old = normalize([snapshot('a', 1, 2000)]);
  const conflicting = normalize([snapshot('a', 0.1, 1000), snapshot('b', 0.1, 1000)]);
  assert.ok(conflicting.every(item => item.planIdentityConflict === true));
  const duplicates = normalize([snapshot('a', 0.1, 1000), snapshot('a', 0.1, 1000)]);
  assert.ok(duplicates.every(item => item.planIdentityConflict === undefined));
  for (const allowUnknown of [false, true]) {
    const decide = quotas => selectModel({ models: [writer], quotas, policy: { allowUnknown }, now: time }).status;
    assert.equal(decide([...old, ...conflicting]), 'waiting');
    assert.equal(decide([...old, ...duplicates]), 'selected');
  }
});

test('native counters preserve the final available request and its reset tie', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  const { quotas } = normalizeUsageReports([report(provider, [
    limit(provider, '5h', undefined, { amount: { unit: 'requests', used: 99999, limit: 100000 } }),
    limit(provider, '7d', undefined, { amount: { unit: 'requests', remaining: 1, limit: 100000 },
      window: { id: '7d', resetsAt: time + 86400000 } }),
  ])], options);
  assert.equal(quotas[0].windows[0].remainingFraction, 0.00001);
  const [candidate] = selectModel({ models, quotas, now: time }).candidates;
  assert.equal(candidate.resetAt, new Date(time + 86400000).toISOString());
});

test('Kimi conservatively includes both monthly rows until their semantics are explicitly verified', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const result = normalizeUsageReports([report(provider, [
    limit(provider, '5h', 0.2), limit(provider, '7d', 0.3),
    limit(provider, 'limit_month_total', 0.3), limit(provider, 'limit_month_code', 1),
  ])], { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] });
  assert.equal(result.quotas[0].windows.length, 4);
  assert.notEqual(result.quotas[0].windows.at(-1).blocking, false);
  assert.equal(selectModel({ models, quotas: result.quotas, now: time }).status, 'waiting');
});

test('one malformed native row does not erase another row proving exhaustion', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const result = normalizeUsageReports([report(provider, [null, limit(provider, 'limit_month_total', 1)])], {
    models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }],
  });
  assert.equal(selectModel({ models, quotas: result.quotas, now: time }).status, 'waiting');
  assert.ok(result.diagnostics.some(item => item.code === 'unknown-limit-scope'));
});

test('a Codex credit-only meter is not represented as a known healthy subscription', () => {
  const provider = 'openai-codex';
  const result = normalizeUsageReports([report(provider, [limit(provider, 'spend-cap', 0.1, { id: 'openai-codex:spend-cap' })])], {
    models: [model(provider)], bindings: [{ poolId: 'plan', provider, credentialId: 7 }],
  });
  assert.ok(result.diagnostics.some(item => item.code === 'non-subscription-meter'));
  assert.equal(result.quotas[0].windows[0].remainingFraction, undefined);
  assert.deepEqual(result.billingEvidence, [{ poolId: 'plan', observedAt: new Date(time).toISOString(), source: 'omp:openai-codex', subscription: false }]);
});

test('positive subscription billing evidence requires plan windows from the explicitly bound account', () => {
  const provider = 'openai-codex';
  const input = report(provider, [limit(provider, '5h', 0.2, { id: 'openai-codex:primary' })]);
  const options = { models: [model(provider)], bindings: [{ poolId: 'plan', provider, accountId: 'account-a' }] };
  const positive = normalizeUsageReports([input], options);
  assert.deepEqual(positive.billingEvidence, [{ poolId: 'plan', observedAt: new Date(time).toISOString(), source: 'omp:openai-codex', subscription: true }]);
  assert.deepEqual(normalizeUsageReports([input], { ...options, bindings: [{ poolId: 'plan', provider, accountId: 'different' }] }).billingEvidence, []);
  assert.deepEqual(normalizeUsageReports([report(provider, [], { metadata: { accountId: 'account-a', subscriptionPlan: 'Pro' } })], options).billingEvidence, []);
});

test('a Qwen monthly-only plan is a real hard cap; shared models do not multiply it', () => {
  const provider = 'alibaba-token-plan';
  const models = [model(provider), { ...model(provider), id: `${provider}/other`, modelId: 'other' }];
  const result = normalizeUsageReports([report(provider, [
    limit(provider, 'monthly', 0.8, { id: 'credits:monthly' }),
  ], { metadata: { credentialId: 7, accountId: 'account-a', source: 'qwencloud-console' } })], {
    models, bindings: [{ poolId: 'plan', provider, accountId: 'account-a', source: 'qwencloud-console' }],
  });
  assert.equal(result.quotas.length, 1);
  const decision = selectModel({ models, quotas: result.quotas, now: time });
  assert.equal(decision.candidates.length, 2);
  assert.ok(decision.candidates.every(candidate => Math.abs(candidate.remainingFraction - 0.2) < 1e-9));
});

test('another account, unattributed report, mixed account aggregate and wrong source stay unknown', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const binding = { poolId: 'plan', provider, accountId: 'account-a' };
  for (const input of [
    report(provider, [limit(provider, '5h', 0, { scope: { provider, accountId: 'account-b' } })], { metadata: { accountId: 'account-b' } }),
    report(provider, [limit(provider, '5h', 0, { scope: { provider } })], { metadata: {} }),
    report(provider, [limit(provider, '5h', 0), limit(provider, '7d', 0, { scope: { provider, accountId: 'account-b' } })]),
  ]) assert.deepEqual(normalizeUsageReports([input], { models, bindings: [binding] }).quotas, []);
  assert.deepEqual(normalizeUsageReports([report(provider, [limit(provider, '5h', 0)])], {
    models, bindings: [{ ...binding, source: 'different-console' }],
  }).quotas, []);
  assert.deepEqual(normalizeUsageReports([report(provider, [limit(provider, '5h', 0)])], {
    models, bindings: [{ poolId: 'plan', provider }],
  }).quotas, []);
});

test('native merged credential IDs preserve an attributed exhaustion and safe discovery', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const input = report(provider, [limit(provider, '5h', 1, { status: 'exhausted' })], {
    metadata: { credentialId: 9, credentialIds: [9, 7, 'PRIVATE'], accountId: 'account-a', source: 'native' },
  });
  const binding = { poolId: 'plan', provider, credentialId: 7, accountId: 'account-a', source: 'native' };
  const result = normalizeUsageReports([input], { models, bindings: [binding] });
  assert.equal(result.quotas.length, 1);
  assert.equal(selectModel({ models, quotas: result.quotas, now: time }).status, 'waiting');
  assert.deepEqual(usageInventory([input])[0].credentialIds, [9, 7]);
  assert.ok(!JSON.stringify(usageInventory([input])).includes('PRIVATE'));
  for (const changed of [{ credentialId: 8 }, { accountId: 'account-b' }, { source: 'wrong' }]) {
    assert.deepEqual(normalizeUsageReports([input], { models, bindings: [{ ...binding, ...changed }] }).quotas, []);
  }
});

test('an unknown account-wide meter preserves confirmed exhaustion without inventing healthy capacity', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  const scope = { provider, accountId: 'account-a', shared: true };
  const exhausted = limit(provider, 'new-native-cap', 1, { scope, status: 'exhausted' });
  const result = normalizeUsageReports([report(provider, [exhausted])], options);
  assert.equal(result.quotas[0].windows[0].remainingFraction, 0);
  assert.equal(selectModel({ models, quotas: result.quotas, now: time }).status, 'waiting');
  for (const input of [
    limit(provider, 'new-native-cap', 0.2, { scope }),
    { ...exhausted, scope: { ...scope, modelId: 'ambiguous-model' } },
    { ...exhausted, amount: { unit: 'percent', usedFraction: '1' } },
  ]) {
    const unknown = normalizeUsageReports([report(provider, [input])], options);
    assert.equal(unknown.quotas[0].windows[0].remainingFraction, undefined);
    assert.equal(selectModel({ models, quotas: unknown.quotas, now: time }).candidates[0].quotaStatus, 'unknown');
  }
  const informational = normalizeUsageReports([report(provider, [limit(provider, '5h', 0.2), exhausted])], {
    ...options, bindings: [{ ...options.bindings[0], windows: [
      { id: 'burst', windowId: '5h' }, { id: 'feature', windowId: 'new-native-cap', blocking: false },
    ] }],
  });
  assert.equal(informational.quotas[0].windows[1].blocking, false);
  assert.equal(selectModel({ models, quotas: informational.quotas, now: time }).candidates[0].quotaStatus, 'known');
});

test('an unrecognized window stays unknown even when its numeric counter looks healthy', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const result = normalizeUsageReports([report(provider, [limit(provider, '5h', 0.1), limit(provider, 'new-plan-cap', 0.1)])], {
    models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }],
  });
  assert.equal(result.quotas[0].windows[1].remainingFraction, undefined);
  const decision = selectModel({ models, quotas: result.quotas, now: time });
  assert.equal(decision.candidates[0].quotaStatus, 'unknown');
});

test('a missing explicitly expected monthly window is unknown, not unlimited', () => {
  const provider = 'alibaba-token-plan';
  const models = [model(provider)];
  const result = normalizeUsageReports([report(provider, [limit(provider, '5h', 0.1, { id: 'credits:5h' })])], {
    models, bindings: [{ poolId: 'plan', provider, credentialId: 7, windows: [
      { id: 'burst', limitId: 'credits:5h' }, { id: 'monthly', limitId: 'credits:monthly' },
    ] }],
  });
  assert.equal(result.quotas[0].windows.at(-1).id, 'monthly');
  assert.equal(selectModel({ models, quotas: result.quotas, now: time }).candidates[0].quotaStatus, 'unknown');
});

test('Codex plan and an additional model meter require an explicit model scope', () => {
  const provider = 'openai-codex';
  const models = [{ ...model(provider), quotaScope: 'plan' }, { ...model(provider), id: `${provider}/spark`, modelId: 'spark' }];
  const input = report(provider, [
    limit(provider, '5h', 0.2, { id: 'openai-codex:primary' }),
    limit(provider, '5h', 1, { id: 'openai-codex:spark:primary', scope: { provider, accountId: 'account-a', modelId: 'feature-codename' } }),
  ]);
  const result = normalizeUsageReports([input], { models, bindings: [{ poolId: 'plan', provider, credentialId: 7, windows: [
    { id: 'plan-5h', limitId: 'openai-codex:primary', modelIds: [models[0].id] },
    { id: 'spark-5h', limitId: 'openai-codex:spark:primary', modelIds: [models[1].id] },
  ] }] });
  const decision = selectModel({ models, quotas: result.quotas, now: time });
  assert.equal(decision.selected.id, models[0].id);
  assert.ok(decision.rejected.some(rejected => rejected.modelId === models[1].id));
});

test('subscription exhaustion remains exhausted when provider status permits credit overage', () => {
  const provider = 'openai-codex';
  const models = [{ ...model(provider), quotaScope: 'plan' }];
  const result = normalizeUsageReports([report(provider, [limit(provider, '5h', 1, { id: 'openai-codex:primary', status: 'warning' })])], {
    models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }],
  });
  assert.equal(selectModel({ models, quotas: result.quotas, now: time }).status, 'waiting');
});

test('operator refresh invalidates each bound active subscription once and respects cancellation', async () => {
  const models = [model('a'), model('a', 'other'), { ...model('b'), enabled: false }, model('unbound'), model('c')];
  const usageBindings = models.filter(m => m.provider !== 'unbound').map(({ provider, poolId }) => ({ provider, poolId }));
  const config = { models, omp: { usageBindings } };
  const calls = [];
  const usage = { invalidate: async provider => { calls.push(provider); } };
  const ctx = { modelRegistry: { authStorage: { usage } } };
  const controller = new AbortController();
  await invalidateNativeUsage(ctx, config, controller.signal);
  assert.deepEqual(calls, ['a', 'c']);
  usage.invalidate = async provider => { calls.push(provider); controller.abort(); };
  await assert.rejects(invalidateNativeUsage(ctx, config, controller.signal), { name: 'AbortError' });
  assert.deepEqual(calls, ['a', 'c', 'a']);
  await assert.rejects(invalidateNativeUsage({}, config, new AbortController().signal), /No native subscription/);
});

test('usage service errors are unknown and never leak credential-bearing error text', async () => {
  const ctx = { modelRegistry: { authStorage: { usage: { reports: async () => { throw new Error('secret_token=do-not-print'); } } } } };
  const result = await readNativeUsage(ctx);
  assert.deepEqual(result, { quotas: [], diagnostics: [{ code: 'usage-fetch-failed' }] });
  assert.ok(!JSON.stringify(result).includes('secret'));
  assert.deepEqual(await readNativeUsage({}), { quotas: [], diagnostics: [{ code: 'usage-api-unavailable' }] });
});

function cachedHost({ age = 310000, spent = false, secondary = false, mode, chat, requireSecondary = false, expired } = {}) {
  const provider = 'openai-codex';
  const writer = { ...model(provider), quotaScope: 'plan' };
  const models = [writer, { ...writer, id: provider + '/reviewer', modelId: 'reviewer' }];
  const config = { models, routing: { maxQuotaAgeMs: 300000, allowUnknown: false },
    omp: { usageBindings: [{ provider, poolId: 'plan', credentialId: 7 }] } };
  if (requireSecondary) config.omp.usageBindings[0].windows = ['primary', 'secondary']
    .map(id => ({ id, limitId: provider + ':' + id, modelIds: models.map(m => m.id) }));
  const control = new AbortController();
  const calls = [];
  const initial = report(provider, [limit(provider, 'primary', spent ? 1 : 0.1),
    ...(secondary ? [limit(provider, 'secondary', 0.2)] : [])], { fetchedAt: time - age });
  if (expired) initial.limits.find(item => item.window.id === expired).window.resetsAt = time - 1000;
  const current = report(provider, [limit(provider, 'primary', 0.2),
    ...(mode === 'complete' ? [limit(provider, 'secondary', 0.3)] : [])]);
  for (const sample of [initial, current]) {
    if (chat) Object.assign(sample.metadata, { allowed: true, limitReached: false });
    if (chat === 'with-plan') sample.raw = { rate_limit: { allowed: true, limit_reached: false } };
  }
  const usage = {
    async reports(options) {
      calls.push(['reports', options.provider, options.baseUrlResolver(provider)]);
      if (!options.provider || mode === 'cached') return [initial];
      if (mode === 'failed') throw new Error('sensitive credential');
      if (mode === 'wrong-account') return [{ ...current, metadata: { credentialId: 8 } }];
      return [current];
    },
    async invalidate(id, signal) {
      calls.push(['invalidate', id]);
      if (mode === 'abort') control.abort();
      if (mode === 'invalidator-failed') throw new Error('sensitive credential');
      signal.throwIfAborted();
    },
  };
  const ctx = { modelRegistry: { authStorage: { usage }, getProviderBaseUrl(id) { return 'catalog/' + id; } } };
  return {
    calls, read: (history = []) => readAdmissionUsage(ctx, { config, history, catalog: models,
      now: () => time, signal: control.signal }),
    decision: ({ quotas }) => selectModel({ models, quotas, now: time, policy: config.routing }).status,
  };
}

test('one recheck of an expired OMP snapshot covers both models and uses the CLI endpoint', async () => {
  const host = cachedHost();
  const result = await host.read();
  assert.deepEqual(host.calls, [['reports', undefined, 'catalog/openai-codex'], ['invalidate', 'openai-codex'],
    ['reports', 'openai-codex', 'catalog/openai-codex']]);
  assert.equal(result.quotas.length, 2);
  assert.equal(result.diagnostics.at(-1).ageMs, 310000);
  assert.equal(host.decision(result), 'selected');
  const next = cachedHost();
  await next.read(result.quotas);
  assert.equal(next.calls.length, 1, 'a newer known sample already exists in this session');
});

test('never refresh fresh or exhausted quota and never ignore a missing window after refresh', async () => {
  for (const [options, expected, length] of [[{ age: 300000 }, 'selected', 1], [{ spent: true }, 'waiting', 1],
    [{ secondary: true }, 'waiting', 3]]) {
    const host = cachedHost(options);
    assert.equal(host.decision(await host.read()), expected);
    assert.equal(host.calls.length, length);
  }
});

test('a passed reset refreshes only once and still requires every applicable window', async () => {
  for (const [options, expected] of [
    [{ age: 2000, expired: 'primary', mode: 'complete' }, 'selected'],
    [{ age: 2000, expired: 'primary', spent: true, mode: 'complete' }, 'selected'],
    [{ age: 2000, expired: 'secondary', secondary: true, mode: 'complete' }, 'selected'],
    [{ age: 2000, expired: 'secondary', secondary: true, mode: 'partial' }, 'waiting'],
    [{ age: 2000, expired: 'secondary', secondary: true, mode: 'cached' }, 'waiting'],
  ]) {
    const host = cachedHost(options);
    const result = await host.read();
    assert.equal(host.calls.length, 3, JSON.stringify(options));
    assert.equal(host.decision(result), expected, JSON.stringify(options));
  }
});

test('stale or unattributed retries and failed refreshes stay unknown, cancellation stops the second read', async () => {
  for (const mode of ['cached', 'wrong-account', 'failed', 'invalidator-failed']) {
    const host = cachedHost({ mode });
    const result = await host.read();
    assert.equal(host.decision(result), 'waiting');
    assert.equal(result.diagnostics.at(-1).code, mode === 'cached' ? 'stale-usage-refresh' : 'stale-usage-refresh-failed');
    assert.ok(!JSON.stringify(result).includes('sensitive'));
    assert.ok(host.calls.length <= 3);
  }
  const stopped = cachedHost({ mode: 'abort' });
  await assert.rejects(stopped.read(), { name: 'AbortError' });
  assert.equal(stopped.calls.length, 2);
});

test('a configured window missing on the first observation is refreshed without needing history', async () => {
  for (const [mode, expected] of [['complete', 'selected'], ['cached', 'waiting']]) {
    const host = cachedHost({ age: 1000, requireSecondary: true, mode });
    const result = await host.read();
    assert.equal(host.calls.length, 3);
    assert.equal(host.decision(result), expected);
    assert.equal(result.diagnostics.at(-1).code, 'incomplete-usage-refresh');
  }
});

test('a new chat verdict cannot replace a missing secondary window, one retry must restore both', async () => {
  const prior = await cachedHost({ age: 10000, secondary: true, chat: 'meter' }).read();
  const windowNames = q => q.windows.map(w => w.id.replace('openai-codex:', '')).sort();
  assert.deepEqual(windowNames(prior.quotas[0]), ['meter:chat', 'primary', 'secondary']);
  for (const [mode, expected] of [['complete', 'selected'], ['cached', 'waiting'], ['failed', 'waiting']]) {
    const host = cachedHost({ age: 1000, mode, chat: 'with-plan' });
    const result = await host.read(prior.quotas);
    assert.deepEqual(windowNames(result.quotas[0]), ['meter:chat', 'primary', 'subscription:chat']);
    if (mode === 'complete') assert.deepEqual(windowNames(result.quotas[1]), ['meter:chat', 'primary', 'secondary', 'subscription:chat']);
    assert.equal(host.calls.length, 3);
    assert.ok(result.diagnostics.some(d => d.code.startsWith('incomplete-usage-refresh') && d.ageMs === 1000));
    assert.equal(host.decision({ quotas: [...prior.quotas, ...result.quotas] }), expected);
  }
  const spent = structuredClone(prior.quotas);
  spent[0].windows.find(w => w.id.endsWith(':secondary')).remainingFraction = 0;
  const veto = cachedHost({ age: 1000, mode: 'complete', chat: 'with-plan' });
  const result = await veto.read(spent);
  assert.equal(veto.calls.length, 1, 'a missing exhausted window is still binding');
  assert.equal(veto.decision({ quotas: [...spent, ...result.quotas] }), 'waiting');
});

test('a Codex recheck can combine fresh complementary windows without renewing them', async () => {
  const prior = await cachedHost({ age: 290000, secondary: true, chat: 'with-plan' }).read();
  prior.quotas[0].windows.find(w => w.id.endsWith(':secondary')).remainingFraction = 0.1;
  const host = cachedHost({ age: 1000, chat: 'meter' });
  const result = await host.read(prior.quotas);
  const quotas = [...prior.quotas, ...result.quotas];
  const retained = quotas.at(-1).windows.filter(w => w.observedAt);
  assert.deepEqual(retained.map(w => w.id), ['openai-codex:secondary', 'openai-codex:subscription:chat']);
  assert.ok(retained.every(w => w.observedAt === prior.quotas[0].observedAt));
  assert.equal(result.diagnostics.filter(d => d.code === 'retained-plan-window').length, 2);
  const models = [{ ...model('openai-codex'), quotaScope: 'plan' }];
  const route = delta => selectModel({ models, quotas, now: time + delta,
    policy: { maxQuotaAgeMs: 300000, allowUnknown: false } });
  assert.equal(route(10000).candidates[0]?.remainingFraction, 0.1);
  assert.equal(route(10001).status, 'waiting');
  const spent = structuredClone(prior.quotas[0]);
  spent.observedAt = new Date(time - 5000).toISOString();
  spent.windows.find(w => w.id.endsWith(':secondary')).remainingFraction = 0;
  assert.equal(host.decision({ quotas: [...quotas, spent] }), 'waiting', 'an older observation cannot clear an intervening veto');
});

test('no bridging over a changed binding, ambiguous balance, expired observation or crossed reset', async () => {
  for (const change of ['binding', 'old-session', 'scope', 'source', 'tie', 'expired', 'reset', 'malformed', 'stale-copy']) {
    const { quotas } = await cachedHost({ age: 10000, secondary: true, chat: 'meter' }).read();
    const previous = quotas[0];
    const cap = previous.windows.find(w => w.id.endsWith(':secondary'));
    if (change === 'binding') previous.planKey = 'other';
    if (change === 'old-session') delete previous.planKey;
    if (change === 'scope') cap.modelIds.push('other');
    if (change === 'source') previous.source = 'other';
    if (change === 'tie') {
      quotas.push(structuredClone(previous));
      cap.remainingFraction = 0.4;
    }
    if (change === 'expired') previous.observedAt = new Date(time - 300001).toISOString();
    if (change === 'reset') cap.resetAt = new Date(time - 2000).toISOString();
    if (change === 'malformed') delete cap.remainingFraction;
    if (change === 'stale-copy') cap.observedAt = new Date(time - 300001).toISOString();
    const host = cachedHost({ age: 1000, chat: 'meter' });
    const result = await host.read(quotas);
    assert.equal(host.decision({ quotas: [...quotas, ...result.quotas] }), 'waiting', change);
    assert.ok(!result.diagnostics.some(d => d.code === 'retained-plan-window'), change);
  }
});

test('normalized snapshots and discovery contain no raw responses, cookies, email or tokens', () => {
  const provider = 'kimi-code-global';
  const input = report(provider, [limit(provider, '5h', 0.1)], {
    metadata: { credentialId: 7, accountId: 'account-a', email: 'PRIVATE_EMAIL', token: 'PRIVATE_TOKEN', endpoint: 'PRIVATE_URL' },
    raw: { Cookie: 'PRIVATE_COOKIE' },
  });
  const normalized = normalizeUsageReports([input], {
    models: [model(provider)], bindings: [{ poolId: 'plan', provider, credentialId: 7 }],
  });
  assert.ok(!JSON.stringify([normalized, usageInventory([input])]).includes('PRIVATE_'));
  assert.equal(usageInventory([input])[0].credentialId, 7);
});

test('every native counter can establish exhaustion, including remaining beside used/limit', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  for (const amount of [
    { unit: 'tokens', used: 10, limit: 100, remaining: 0 },
    { unit: 'tokens', used: 10, limit: 100, remaining: -1 },
    { unit: 'tokens', remaining: 0 },
    { unit: 'percent', usedFraction: 0.1, remainingFraction: 0 },
  ]) {
    const normalized = normalizeUsageReports([report(provider, [limit(provider, '5h', 0.1, { amount })])], options);
    assert.equal(selectModel({ models, quotas: normalized.quotas, now: time }).status, 'waiting', JSON.stringify(amount));
  }
});

test('malformed or contradictory positive native rows cannot claim capacity or recover an exhaustion', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  const exhausted = normalizeUsageReports([report(provider, [limit(provider, '5h', 1)], { fetchedAt: time - 60_000 })], options).quotas;
  for (const extra of [
    { amount: { unit: 'percent', usedFraction: 0.1, remainingFraction: 'invalid' } },
    { amount: { unit: 'tokens', used: 10, limit: 100, remaining: 20 } },
    { amount: { unit: 'percent', usedFraction: 0.1, remainingFraction: 0.2 } },
    { window: { id: '5h', resetsAt: 'invalid' } },
    { status: 'invalid' },
  ]) {
    const normalized = normalizeUsageReports([report(provider, [limit(provider, '5h', 0.1, extra)])], options);
    const fresh = selectModel({ models, quotas: normalized.quotas, now: time });
    assert.equal(fresh.candidates[0].quotaStatus, 'unknown', JSON.stringify(extra));
    assert.equal(fresh.candidates[0].remainingFraction, undefined);
    assert.equal(selectModel({ models, quotas: [...exhausted, ...normalized.quotas], now: time }).status, 'waiting');
  }
});

test('credential-only attribution rejects a report whose own account identities disagree', () => {
  const provider = 'kimi-code-global';
  const input = report(provider, [limit(provider, '5h', 0.1, {
    scope: { provider, accountId: 'different-account', shared: true },
  })]);
  const result = normalizeUsageReports([input], {
    models: [model(provider)], bindings: [{ poolId: 'plan', provider, credentialId: 7 }],
  });
  assert.deepEqual(result.quotas, []);
  assert.deepEqual(result.billingEvidence, []);
  assert.ok(result.diagnostics.some(item => item.code === 'no-attributed-report'));
});

test('Codex authoritative plan exhaustion survives positive counters and only its own gate can recover it', () => {
  const provider = 'openai-codex';
  const models = [{ ...model(provider), quotaScope: 'plan' }];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  const plan = limit(provider, '5h', 0.2, { id: 'openai-codex:primary' });
  const metadata = { credentialId: 7, accountId: 'account-a', allowed: false, limitReached: true };
  const depleted = normalizeUsageReports([report(provider, [plan], { fetchedAt: time - 60_000, metadata })], options);
  assert.equal(selectModel({ models, quotas: depleted.quotas, now: time }).status, 'waiting');
  const partial = normalizeUsageReports([report(provider, [plan])], options);
  assert.equal(selectModel({ models, quotas: [...depleted.quotas, ...partial.quotas], now: time }).status, 'waiting');
  const recovered = normalizeUsageReports([report(provider, [plan], {
    metadata: { ...metadata, allowed: true, limitReached: false },
  })], options);
  const decision = selectModel({ models, quotas: [...depleted.quotas, ...recovered.quotas], now: time });
  assert.equal(decision.candidates[0].quotaStatus, 'known');
  assert.equal(decision.candidates[0].remainingFraction, 0.8);
});

test('Codex credit-overage metadata cannot erase the raw plan exhaustion when the native report retains it', () => {
  const provider = 'openai-codex';
  const models = [{ ...model(provider), quotaScope: 'plan' }];
  const input = report(provider, [limit(provider, '5h', 0.2, { id: 'openai-codex:primary' })], {
    metadata: { credentialId: 7, accountId: 'account-a', allowed: true, limitReached: false },
    raw: { rate_limit: { allowed: false, limit_reached: true }, credentials: 'PRIVATE_RAW' },
  });
  const result = normalizeUsageReports([input], { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] });
  assert.equal(selectModel({ models, quotas: result.quotas, now: time }).status, 'waiting');
  assert.ok(!JSON.stringify(result).includes('PRIVATE_RAW'));
});

test('Codex dedicated-meter metadata blocks only the explicitly mapped models', () => {
  const provider = 'openai-codex';
  const models = [{ ...model(provider), quotaScope: 'plan' }, { ...model(provider), id: `${provider}/separate`, modelId: 'separate' }];
  const input = report(provider, [
    limit(provider, '5h', 0.2, { id: 'openai-codex:primary' }),
    limit(provider, '5h', 0.2, { id: 'openai-codex:spark:primary', scope: { provider, modelId: 'feature-codename', tier: 'spark' } }),
  ], { metadata: { credentialId: 7, accountId: 'account-a', meterStates: { spark: { allowed: false, limitReached: true } } } });
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7, windows: [
    { id: 'ordinary', limitId: 'openai-codex:primary', modelIds: [models[0].id] },
    { id: 'separate', limitId: 'openai-codex:spark:primary', modelIds: [models[1].id] },
  ] }] };
  const result = normalizeUsageReports([input], options);
  const decision = selectModel({ models, quotas: result.quotas, now: time });
  assert.equal(decision.selected.id, models[0].id);
  assert.ok(decision.rejected.some(item => item.modelId === models[1].id));
  const missingNumericMeter = normalizeUsageReports([{ ...input, limits: [input.limits[0]] }], options);
  const partialDecision = selectModel({ models, quotas: missingNumericMeter.quotas, now: time });
  assert.equal(partialDecision.selected.id, models[0].id);
  assert.ok(partialDecision.rejected.some(item => item.modelId === models[1].id));
});

test('a non-exhausted Codex verdict without numeric windows is still unknown capacity', () => {
  const provider = 'openai-codex';
  const models = [{ ...model(provider), quotaScope: 'plan' }];
  const input = report(provider, [], { metadata: { credentialId: 7, accountId: 'account-a', allowed: true, limitReached: false } });
  const result = normalizeUsageReports([input], { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] });
  const candidate = selectModel({ models, quotas: result.quotas, now: time }).candidates[0];
  assert.equal(candidate.quotaStatus, 'unknown');
  assert.equal(candidate.remainingFraction, undefined);
});

test('a report without raw plan evidence cannot recover a stored raw subscription exhaustion', () => {
  const provider = 'openai-codex';
  const models = [{ ...model(provider), quotaScope: 'plan' }];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  const healthy = report(provider, [limit(provider, '5h', 0.2, { id: 'openai-codex:primary' })], {
    metadata: { credentialId: 7, accountId: 'account-a', allowed: true, limitReached: false },
  });
  const exhausted = normalizeUsageReports([{ ...healthy, fetchedAt: time - 60_000,
    raw: { rate_limit: { allowed: false, limit_reached: true } },
  }], options).quotas;
  // JSON round-trip models persistence and restoration, rather than in-memory references.
  const stored = JSON.parse(JSON.stringify(exhausted));
  const withoutRaw = normalizeUsageReports([healthy], options).quotas;
  assert.equal(selectModel({ models, quotas: [...stored, ...withoutRaw], now: time }).status, 'waiting');
  const recovered = normalizeUsageReports([{ ...healthy, raw: { rate_limit: { allowed: true, limit_reached: false } } }], options).quotas;
  assert.equal(selectModel({ models, quotas: [...stored, ...recovered], now: time }).candidates[0].quotaStatus, 'known');
});

test('malformed, future or missing scoped meter recovery never clears persisted exhaustion', () => {
  const provider = 'openai-codex';
  const models = [{ ...model(provider), quotaScope: 'plan' }];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  const row = limit(provider, '5h', 0.2, { id: 'openai-codex:primary' });
  const identity = { credentialId: 7, accountId: 'account-a' };
  const stored = JSON.parse(JSON.stringify(normalizeUsageReports([report(provider, [row], {
    fetchedAt: time - 60_000, metadata: { ...identity, allowed: false, limitReached: true },
  })], options).quotas));
  for (const extra of [
    { metadata: { ...identity, allowed: true, limitReached: 'false' } },
    { metadata: { ...identity, allowed: 'true', limitReached: false } },
    { metadata: { ...identity, allowed: true, limitReached: false, meterStates: { chat: 'invalid' } } },
    { metadata: { ...identity, allowed: true, limitReached: false, meterStates: 'invalid' } },
    { metadata: { ...identity, allowed: true, limitReached: false, meterStates: { chat: { allowed: false, limitReached: false } } } },
    { metadata: { ...identity, allowed: true, limitReached: false }, fetchedAt: time + 60_000 },
    { metadata: { ...identity, allowed: true, limitReached: false }, fetchedAt: 'invalid' },
    { metadata: identity },
  ]) {
    const newer = normalizeUsageReports([report(provider, [row], extra)], options).quotas;
    assert.equal(selectModel({ models, quotas: [...stored, ...newer], now: time }).status, 'waiting', JSON.stringify(extra));
  }
});

test('signed native hybrid-broker credential IDs remain attributable and discoverable', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const input = report(provider, [limit(provider, '5h', 1)], { metadata: { credentialId: -7 } });
  const result = normalizeUsageReports([input], { models, bindings: [{ poolId: 'plan', provider, credentialId: -7 }] });
  assert.equal(selectModel({ models, quotas: result.quotas, now: time }).status, 'waiting');
  assert.equal(usageInventory([input])[0].credentialId, -7);
});

test('native sources remain distinct when recovering stored quota evidence', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  const before = normalizeUsageReports([report(provider, [limit(provider, '5h', 1)], {
    fetchedAt: time - 60_000, metadata: { credentialId: 7, source: 'ratelimit-headers' },
  })], options).quotas;
  const anotherSource = normalizeUsageReports([report(provider, [limit(provider, '5h', 0.2)])], options).quotas;
  assert.notEqual(before[0].source, anotherSource[0].source);
  assert.equal(selectModel({ models, quotas: [...before, ...anotherSource], now: time }).status, 'waiting');
});

test('native tier, project and organization scopes cannot masquerade as known account-wide windows', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  const options = { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] };
  for (const scope of [{ tier: 'separate' }, { projectId: 'separate' }, { orgId: 'separate' }, { windowId: 'different-window' }]) {
    const result = normalizeUsageReports([report(provider, [limit(provider, '5h', 0.2, {
      scope: { provider, shared: true, ...scope },
    })])], options);
    assert.equal(selectModel({ models, quotas: result.quotas, now: time }).candidates[0].quotaStatus, 'unknown');
  }
});

test('an unmapped shared cap retains a valid zero even beside contradictory or malformed positive fields', () => {
  const provider = 'kimi-code-global';
  const models = [model(provider)];
  for (const amount of [
    { unit: 'requests', used: 10, limit: 100, remaining: 0 },
    { unit: 'requests', usedFraction: 'invalid', remaining: 0 },
    { unit: 'requests', used: 101, limit: 100, remainingFraction: 0.8 },
  ]) {
    const input = report(provider, [limit(provider, 'new-cap', 0.2, { amount, scope: { provider, shared: true } })]);
    const result = normalizeUsageReports([input], { models, bindings: [{ poolId: 'plan', provider, credentialId: 7 }] });
    assert.equal(selectModel({ models, quotas: result.quotas, now: time }).status, 'waiting');
  }
});
