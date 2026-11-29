/** Safe bridge from OMP 19.3 UsageReport[] to the policy engine's quota snapshots.
 * Source contract: can1357/oh-my-pi@f2e65d97, packages/ai/src/usage.ts.
 * Provider credentials, raw responses, emails and arbitrary metadata never leave this module.
 */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const instant = value => finite(value) && value >= 0 && value <= 8.64e15 ? new Date(value).toISOString() : undefined;
const standardWindow = value => /^(?:\d+(?:\.\d+)?(?:m|h|d|w|mo)|monthly|primary|secondary)$/.test(value ?? '');
const credentialIds = report => [...new Set([
  report.metadata?.credentialId,
  ...(Array.isArray(report.metadata?.credentialIds) ? report.metadata.credentialIds : []),
].filter(value => Number.isSafeInteger(value) && value >= 0))];

function identityMatches(report, binding) {
  if (report.provider !== binding.provider) return false;
  if (binding.source !== undefined && report.metadata?.source !== binding.source) return false;
  if (binding.credentialId !== undefined && !credentialIds(report).includes(binding.credentialId)) return false;
  if (binding.accountId !== undefined) {
    const ids = new Set([
      report.metadata?.accountId,
      ...report.limits.map(limit => limit?.scope?.accountId),
    ].filter(text));
    // Missing attribution and mixed-account aggregate reports are not the selected account.
    if (ids.size !== 1 || !ids.has(binding.accountId)) return false;
  }
  return true;
}

function mappingFor(limit, binding, poolModels, report) {
  const windowId = limit.window?.id ?? limit.scope?.windowId;
  const explicit = binding.windows?.filter(mapping =>
    (mapping.limitId === undefined || mapping.limitId === limit.id) &&
    (mapping.windowId === undefined || mapping.windowId === windowId));
  if (explicit?.length) return explicit.length === 1 ? { ...explicit[0], known: true } : { known: false };
  if (binding.windows) return { known: false };

  const provider = binding.provider;
  if (provider === 'kimi-code' || provider === 'kimi-code-global') {
    // The host exposes both monthly rows as UsageLimit. It does not establish
    // that monthly-code is merely a breakdown. Keep it binding conservatively;
    // only an explicit, verified local mapping may label it nonblocking.
    if (['limit_month_total', 'limit_month_code', '5h', '7d'].includes(windowId)) return { id: windowId, known: true };
  }
  if (provider === 'zai') {
    if (/^zai:features:zread:/.test(limit.id)) return { id: limit.id, blocking: false, known: true };
    if (/^zai:(credits|tokens|requests):/.test(limit.id) && standardWindow(windowId)) return { id: limit.id, known: true };
  }
  if (provider === 'alibaba-token-plan' && ['credits:5h', 'credits:7d', 'credits:monthly'].includes(limit.id)) {
    return { id: windowId, known: true };
  }
  if (provider === 'openai-codex') {
    // Extra meters cannot be mapped from a feature nickname to physical models safely.
    // Supply an explicit windows mapping for Spark/other dedicated meters.
    if (['openai-codex:primary', 'openai-codex:secondary'].includes(limit.id) && standardWindow(windowId)) {
      const ordinary = poolModels.filter(model => model.quotaScope === 'plan').map(model => model.id);
      return ordinary.length ? { id: limit.id, known: true, modelIds: ordinary } : { known: false };
    }
    if (limit.id === 'openai-codex:spend-cap' && report.limits.some(item =>
      record(item) && ['openai-codex:primary', 'openai-codex:secondary'].includes(item.id))) {
      // Mirrors codexGatingLimits: spend-cap is display-only beside plan windows.
      return { id: limit.id, blocking: false, known: true };
    }
  }
  return { known: false };
}

function normalizedWindow(limit, mapping) {
  const window = { id: text(mapping.id) ? mapping.id : `unmapped:${text(limit.id) ? limit.id : 'limit'}` };
  if (mapping.blocking === false) window.blocking = false;
  if (mapping.modelIds) window.modelIds = [...mapping.modelIds];
  if (!mapping.known) {
    // A new meter name does not establish healthy capacity. An explicitly
    // account-wide native cap can nevertheless establish exhaustion; retaining
    // that evidence prevents allowUnknown from reopening a depleted resource.
    const scope = limit.scope;
    if (scope?.shared === true && !scope.modelId && !scope.tier && !scope.projectId && !scope.orgId &&
        confirmedExhaustion(limit)) {
      window.remainingFraction = 0;
      const resetAt = instant(limit.window?.resetsAt);
      if (resetAt) window.resetAt = resetAt;
    }
    return window;
  }
  const resetAt = instant(limit.window?.resetsAt);
  if (resetAt) window.resetAt = resetAt;
  const amount = record(limit.amount) ? limit.amount : {};
  const fractions = [];
  if (finite(amount.remainingFraction) && amount.remainingFraction >= 0 && amount.remainingFraction <= 1) fractions.push(amount.remainingFraction);
  if (finite(amount.usedFraction) && amount.usedFraction >= 0) fractions.push(Math.max(0, 1 - amount.usedFraction));
  if (finite(amount.used) && amount.used >= 0 && finite(amount.limit) && amount.limit >= 0) {
    fractions.push(amount.limit === 0 ? 0 : Math.max(0, 1 - amount.used / amount.limit));
    window.used = amount.used;
    window.limit = amount.limit;
  } else if (finite(amount.remaining) && amount.remaining >= 0 && finite(amount.limit) && amount.limit > 0) {
    fractions.push(Math.min(1, amount.remaining / amount.limit));
  } else if (amount.unit === 'percent' && finite(amount.used) && amount.used >= 0) {
    fractions.push(Math.max(0, 1 - amount.used / 100));
  }
  if (limit.status === 'exhausted') fractions.push(0);
  if (fractions.length) window.remainingFraction = Math.min(...fractions);
  return window;
}

function confirmedExhaustion(limit) {
  const amount = record(limit.amount) ? limit.amount : {};
  for (const key of ['used', 'limit', 'remaining', 'usedFraction', 'remainingFraction']) {
    if (amount[key] !== undefined && (!finite(amount[key]) || amount[key] < 0)) return false;
  }
  if (amount.remainingFraction !== undefined && amount.remainingFraction > 1) return false;
  return limit.status === 'exhausted' || amount.remainingFraction === 0 || amount.remaining === 0 ||
    finite(amount.usedFraction) && amount.usedFraction >= 1 ||
    finite(amount.used) && finite(amount.limit) && amount.used >= amount.limit;
}

/**
 * bindings: [{poolId, provider, accountId? or credentialId?, source?,
 *   windows?: [{id, limitId? or windowId?, modelIds?, blocking?}]}].
 * Identity bindings belong in the local profile, never the public example.
 */
export function normalizeUsageReports(reports, { models = [], bindings = [] } = {}) {
  const quotas = [];
  const diagnostics = [];
  const billingEvidence = [];
  if (!Array.isArray(reports)) return { quotas, diagnostics: [{ code: 'usage-unavailable' }] };
  if (!Array.isArray(bindings)) return { quotas, diagnostics: [{ code: 'invalid-bindings' }] };
  const pools = new Map();
  for (const model of models) {
    if (!pools.has(model.poolId)) pools.set(model.poolId, []);
    pools.get(model.poolId).push(model);
  }
  for (const [poolId, poolModels] of pools) {
    const matches = bindings.filter(binding => record(binding) && binding.poolId === poolId);
    if (matches.length !== 1) {
      diagnostics.push({ poolId, code: matches.length ? 'ambiguous-binding' : 'unbound-pool' });
      continue;
    }
    const binding = matches[0];
    const validIdentity = text(binding.accountId) || Number.isSafeInteger(binding.credentialId) && binding.credentialId >= 0;
    const validWindows = binding.windows === undefined || Array.isArray(binding.windows) && binding.windows.every(mapping =>
      record(mapping) && text(mapping.id) && (text(mapping.limitId) || text(mapping.windowId)) &&
      (mapping.modelIds === undefined || Array.isArray(mapping.modelIds) && mapping.modelIds.every(id => poolModels.some(model => model.id === id))) &&
      (mapping.blocking === undefined || typeof mapping.blocking === 'boolean'));
    if (!validIdentity || !validWindows || poolModels.some(model => model.provider !== binding.provider) ||
        (binding.source !== undefined && !text(binding.source))) {
      diagnostics.push({ poolId, code: 'invalid-binding' });
      continue;
    }
    const matching = reports.filter(report => record(report) && Array.isArray(report.limits) && identityMatches(report, binding));
    if (!matching.length) {
      diagnostics.push({ poolId, code: 'no-attributed-report' });
      continue;
    }
    for (const report of matching) {
      const observedAt = instant(report.fetchedAt);
      if (!observedAt) {
        diagnostics.push({ poolId, code: 'invalid-observation-time' });
        continue;
      }
      const windows = [];
      const hasPlanWindow = report.limits.some(limit =>
        record(limit) && ['openai-codex:primary', 'openai-codex:secondary'].includes(limit.id) &&
        limit.scope?.provider === binding.provider &&
        (!binding.accountId || !limit.scope?.accountId || limit.scope.accountId === binding.accountId));
      if (binding.provider === 'openai-codex') {
        if (hasPlanWindow) {
          // Emitted only after exact pool/source/account binding above. A native
          // provider's generic hasSubscription flag is not affirmative evidence.
          billingEvidence.push({ poolId, observedAt, source: 'omp:openai-codex', subscription: true });
        } else if (report.limits.some(limit => record(limit) && limit.id === 'openai-codex:spend-cap')) {
          diagnostics.push({ poolId, code: 'non-subscription-meter' });
          billingEvidence.push({ poolId, observedAt, source: 'omp:openai-codex', subscription: false });
        }
      }
      for (const limit of report.limits) {
        if (!record(limit) || !record(limit.scope) || limit.scope.provider !== binding.provider ||
            (binding.accountId && limit.scope.accountId && limit.scope.accountId !== binding.accountId)) {
          windows.push({ id: 'unmapped:scope' });
          diagnostics.push({ poolId, code: 'unknown-limit-scope' });
          continue;
        }
        const mapping = mappingFor(limit, binding, poolModels, report);
        // A generic account mapping must not turn a model-scoped meter into an account cap.
        if (limit.scope.modelId && !mapping.modelIds) {
          mapping.known = false;
          delete mapping.blocking;
        }
        const window = normalizedWindow(limit, mapping);
        if (!mapping.known) diagnostics.push({ poolId, code: 'unmapped-limit', limitId: text(limit.id) ? limit.id : 'unknown' });
        windows.push(window);
      }
      // An explicit mapping declares an expected applicable cap. A partial report
      // must not make a missing monthly/week window look like an unlimited plan.
      for (const mapping of binding.windows ?? []) {
        if (mapping.blocking === false) continue;
        const present = report.limits.some(limit =>
          record(limit) && (mapping.limitId === undefined || mapping.limitId === limit.id) &&
          (mapping.windowId === undefined || mapping.windowId === (limit.window?.id ?? limit.scope?.windowId)));
        if (!present) {
          windows.push({ id: mapping.id, ...(mapping.modelIds ? { modelIds: [...mapping.modelIds] } : {}) });
          diagnostics.push({ poolId, code: 'missing-expected-window', limitId: mapping.id });
        }
      }
      quotas.push({ poolId, observedAt, source: `omp:${binding.provider}`, windows });
    }
  }
  return { quotas, diagnostics, billingEvidence };
}

/** Fetch through the host's authenticated usage service; failures stay unknown. */
export async function readNativeUsage(ctx, { models = [], bindings = [], signal } = {}) {
  const usage = ctx?.modelRegistry?.authStorage?.usage;
  if (typeof usage?.reports !== 'function') return { quotas: [], diagnostics: [{ code: 'usage-api-unavailable' }] };
  try {
    signal?.throwIfAborted();
    const reports = await usage.reports({ signal });
    signal?.throwIfAborted();
    return normalizeUsageReports(reports, { models, bindings });
  } catch (error) {
    if (signal?.aborted) throw error;
    // Do not return provider error text: it may contain a credential-bearing URL.
    return { quotas: [], diagnostics: [{ code: 'usage-fetch-failed' }] };
  }
}

/** Minimal local discovery data for binding a pool; never includes arbitrary metadata. */
export function usageInventory(reports) {
  if (!Array.isArray(reports)) return [];
  return reports.filter(report => record(report) && text(report.provider) && Array.isArray(report.limits)).map(report => {
    const credentialId = report.metadata?.credentialId;
    const mergedIds = credentialIds(report);
    const accountIds = [...new Set([report.metadata?.accountId, ...report.limits.map(limit => limit?.scope?.accountId)].filter(text))];
    return {
      provider: report.provider,
      ...(Number.isSafeInteger(credentialId) ? { credentialId } : {}),
      ...(mergedIds.length > 1 ? { credentialIds: mergedIds } : {}),
      ...(accountIds.length === 1 ? { accountId: accountIds[0] } : {}),
      ...(text(report.metadata?.source) && /^[a-z0-9-]+$/.test(report.metadata.source) ? { source: report.metadata.source } : {}),
      windows: report.limits.filter(record).map(limit => ({
        limitId: limit.id,
        ...(text(limit.window?.id) ? { windowId: limit.window.id } : {}),
        ...(text(limit.scope?.modelId) ? { modelId: limit.scope.modelId } : {}),
        ...(text(limit.scope?.tier) ? { tier: limit.scope.tier } : {}),
      })),
    };
  });
}
