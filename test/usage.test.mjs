import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsageReports, readNativeUsage, usageInventory } from '../src/usage.mjs';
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

test('usage service errors are unknown and never leak credential-bearing error text', async () => {
  const ctx = { modelRegistry: { authStorage: { usage: { reports: async () => { throw new Error('secret_token=do-not-print'); } } } } };
  const result = await readNativeUsage(ctx);
  assert.deepEqual(result, { quotas: [], diagnostics: [{ code: 'usage-fetch-failed' }] });
  assert.ok(!JSON.stringify(result).includes('secret'));
  assert.deepEqual(await readNativeUsage({}), { quotas: [], diagnostics: [{ code: 'usage-api-unavailable' }] });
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
