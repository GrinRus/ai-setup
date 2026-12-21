import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network forbidden in native usage smoke'); };

const { openaiCodexUsageProvider, parseCodexRateLimitHeaders } = await import('@oh-my-pi/pi-ai/usage/openai-codex');
const root = process.env.AI_SETUP_REPO_ROOT;
assert.ok(root, 'AI_SETUP_REPO_ROOT must identify the repository under test');
const { normalizeUsageReports, readAdmissionUsage } = await import(pathToFileURL(join(root, 'src', 'usage.mjs')).href);
const { selectModel } = await import(pathToFileURL(join(root, 'src', 'routing.mjs')).href);

// Fictional catalog/account identities test the pinned parser contract only.
// No auth store, saved credentials, real provider models or inference is used.
const provider = 'openai-codex';
const model = {
  id: `${provider}/fixture`, provider, modelId: 'fixture', accountId: 'local-fixture', poolId: 'fixture-plan',
  billing: 'subscription', enabled: true, tier: 'strong', capabilities: ['code', 'tools'], quotaScope: 'plan',
};
const options = { models: [model], bindings: [{ poolId: model.poolId, provider, accountId: 'fixture-account' }] };
const rawMarker = 'RAW_PROVIDER_FIXTURE_MUST_NOT_LEAK';
const credential = 'FIXTURE_NOT_A_REAL_CREDENTIAL';
const scenarios = ['healthy-plan', 'rejected-plan', 'rejected-plan-credit-overage'];
let fixtureRequests = 0;

for (const scenario of scenarios) {
  const exhausted = scenario !== 'healthy-plan';
  const creditOverage = scenario === 'rejected-plan-credit-overage';
  const paths: string[] = [];
  const report = await openaiCodexUsageProvider.fetchUsage({
    provider, credential: { type: 'oauth', accessToken: credential, accountId: 'fixture-account' },
  }, {
    fetch: async input => {
      fixtureRequests++;
      const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
      paths.push(path);
      if (path.endsWith('/accounts/verified_access')) return Response.json({ programs: [] });
      assert.ok(path.endsWith('/wham/usage'), `Unexpected native fixture request: ${path}`);
      return Response.json({
        plan_type: 'plus', privateFixture: rawMarker,
        rate_limit: {
          allowed: !exhausted, limit_reached: exhausted,
          primary_window: { used_percent: 20, limit_window_seconds: 18_000, reset_after_seconds: 3600 },
        },
        ...(creditOverage ? { credits: { has_credits: true, unlimited: true } } : {}),
      });
    },
  });
  assert.ok(report, `Native report exists: ${scenario}`);
  assert.equal(paths.length, 2, 'Only the two stubbed usage/entitlement endpoints are expected');
  assert.equal(paths.filter(path => path.endsWith('/wham/usage')).length, 1);
  assert.equal(report.limits[0]?.status, 'ok', 'The native counter may lag an authoritative rejection');
  assert.equal(report.metadata?.allowed, creditOverage || !exhausted);
  assert.equal(report.metadata?.limitReached, exhausted && !creditOverage);

  const normalized = normalizeUsageReports([report], options);
  const persisted = JSON.parse(JSON.stringify(normalized.quotas));
  const now = report.fetchedAt + 2;
  const decision = selectModel({ models: [model], quotas: persisted, now });
  assert.equal(decision.status, exhausted ? 'waiting' : 'selected', scenario);
  if (!exhausted) {
    assert.equal(decision.candidates[0]?.quotaStatus, 'known');
    assert.equal(decision.candidates[0]?.remainingFraction, 0.8);
    // Keep the native report shape, inject only its observation time and
    // the local cache boundary. No usage endpoint or real auth store.
    let invalidations = 0;
    const usage = {
      reports: async () => [invalidations ? report : { ...report, fetchedAt: now - 310000 }],
      invalidate: async (target: string) => { assert.equal(target, provider); invalidations++; },
    };
    const routing = { maxQuotaAgeMs: 300000, allowUnknown: false };
    const refreshed = await readAdmissionUsage({ modelRegistry: { authStorage: { usage } } }, {
      config: { models: options.models, omp: { usageBindings: options.bindings }, routing }, catalog: options.models,
      signal: new AbortController().signal, now: () => now, history: [],
    });
    assert.equal(invalidations, 1);
    assert.equal(refreshed.quotas.length, 2);
    assert.equal(selectModel({ models: [model], quotas: refreshed.quotas, now, policy: routing }).status, 'selected');

    // OMP can learn a second window from a response, then return a full
    // usage report without that row. Its old timestamp must still expire.
    const header = parseCodexRateLimitHeaders({ 'x-codex-secondary-used-percent': '85' }, now - 299000);
    assert.ok(header);
    const prior = normalizeUsageReports([{ ...report, limits: [...report.limits, ...header.limits],
      fetchedAt: header.fetchedAt }], options);
    const partial = { ...report, fetchedAt: now - 1 };
    const service = { reports: async ({ provider: scoped }: { provider?: string }) => [scoped ? { ...report, fetchedAt: now } : partial],
      invalidate: async (target: string) => assert.equal(target, provider) };
    const rechecked = await readAdmissionUsage({ modelRegistry: { authStorage: { usage: service } } }, {
      config: { models: options.models, omp: { usageBindings: options.bindings }, routing }, catalog: options.models,
      signal: new AbortController().signal, now: () => now, history: prior.quotas,
    });
    const retained = rechecked.quotas.at(-1).windows.find((w: { id: string }) => w.id === 'openai-codex:secondary');
    assert.equal(retained.observedAt, prior.quotas[0].observedAt);
    const select = (time: number) => selectModel({ models: [model], quotas: [...prior.quotas, ...rechecked.quotas], now: time, policy: routing });
    assert.ok(Math.abs(select(now).candidates[0].remainingFraction - 0.15) < 1e-8);
    assert.equal(select(now + 1001).status, 'waiting');
  }
  const output = JSON.stringify(normalized);
  assert.ok(!output.includes(rawMarker) && !output.includes(credential), 'Raw responses and credentials must not escape normalization');
  assert.ok(!Object.hasOwn(normalized.quotas[0], 'raw'));

  if (creditOverage) {
    // Native broker reports omit raw. Their serving metadata must not erase
    // the subscription exhaustion already recorded from the complete report.
    const withoutRaw = { ...report, fetchedAt: report.fetchedAt + 1, raw: undefined };
    const partial = normalizeUsageReports([withoutRaw], options);
    assert.equal(selectModel({ models: [model], quotas: [...persisted, ...partial.quotas], now }).status, 'waiting');
  }
}

assert.equal(networkAttempts, 0);
console.log(JSON.stringify({ nativeUsage: 'passed', scenarios, staleRefresh: 'passed', secondaryExpiry: 'passed', fixtureRequests, networkAttempts }));
