/** Safe bridge from OMP 19.3 UsageReport[] to the policy engine's quota snapshots.
 * Source contract: can1357/oh-my-pi@f2e65d97, packages/ai/src/usage.ts.
 * Provider credentials, raw responses, emails and arbitrary metadata never leave this module.
 */
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const instant = value => finite(value) && value >= 0 && value <= 8.64e15 ? new Date(value).toISOString() : undefined;
const standardWindow = value => /^(?:\d+(?:\.\d+)?(?:m|h|d|w|mo)|monthly|primary|secondary)$/.test(value ?? '');
const validCredentialId = Number.isSafeInteger;
const credentialIds = report => [...new Set([
  report.metadata?.credentialId,
  ...(Array.isArray(report.metadata?.credentialIds) ? report.metadata.credentialIds : []),
].filter(validCredentialId))];

/** Validate local attribution before allowUnknown can turn a typo into permission. */
export function usageBindingError(binding, poolModels) {
  if (!record(binding) || !text(binding.poolId) || !text(binding.provider)) return 'Missing pool/provider identity.';
  if (!Array.isArray(poolModels) || !poolModels.length || poolModels.some(model =>
    !record(model) || model.poolId !== binding.poolId || model.provider !== binding.provider)) return 'Unknown or mixed provider pool.';
  if (new Set(poolModels.map(model => model.accountId)).size !== 1) return 'Mixed account pool.';
  if (binding.accountId !== undefined && !text(binding.accountId)) return 'Invalid native account identity.';
  if (binding.credentialId !== undefined && !validCredentialId(binding.credentialId)) return 'Invalid native credential identity.';
  if (binding.accountId === undefined && binding.credentialId === undefined) return 'A native account or credential identity is required.';
  if (binding.source !== undefined && !text(binding.source)) return 'Invalid native source.';
  if (binding.windows === undefined) return undefined;
  if (!Array.isArray(binding.windows) || !binding.windows.length) return 'Expected windows must be a nonempty array.';
  const ids = new Set();
  for (const [index, mapping] of binding.windows.entries()) {
    if (!record(mapping) || !text(mapping.id) ||
      (mapping.limitId !== undefined && !text(mapping.limitId)) ||
      (mapping.windowId !== undefined && !text(mapping.windowId)) ||
      (mapping.limitId === undefined && mapping.windowId === undefined)) return 'Each window needs an ID and a native selector.';
    if (ids.has(mapping.id)) return 'Window IDs must be unique within a pool.';
    ids.add(mapping.id);
    if (mapping.blocking !== undefined && typeof mapping.blocking !== 'boolean') return 'Invalid window blocking flag.';
    if (mapping.modelIds !== undefined && (!Array.isArray(mapping.modelIds) || !mapping.modelIds.length ||
      mapping.modelIds.some(id => !text(id) || !poolModels.some(model => model.id === id)) ||
      new Set(mapping.modelIds).size !== mapping.modelIds.length)) return 'Window model scope must identify models in the same pool.';
    if (binding.windows.slice(0, index).some(previous =>
      (previous.limitId === undefined || mapping.limitId === undefined || previous.limitId === mapping.limitId) &&
      (previous.windowId === undefined || mapping.windowId === undefined || previous.windowId === mapping.windowId))) {
      return 'Native window selectors overlap.';
    }
  }
  return undefined;
}

function identityMatches(report, binding) {
  if (report.provider !== binding.provider) return false;
  if (binding.source !== undefined && report.metadata?.source !== binding.source) return false;
  if (binding.credentialId !== undefined && !credentialIds(report).includes(binding.credentialId)) return false;
  const accountIds = [report.metadata?.accountId, ...report.limits.map(limit => limit?.scope?.accountId)]
    .filter(value => value !== undefined);
  if (accountIds.some(value => !text(value))) return false;
  const ids = new Set(accountIds);
  // A credential ID cannot make a mixed-account aggregate attributable.
  if (ids.size > 1 || binding.accountId !== undefined && (ids.size !== 1 || !ids.has(binding.accountId))) return false;
  return true;
}

function mappingFor(limit, binding, poolModels, report) {
  const windowId = limit.window?.id ?? limit.scope?.windowId;
  const explicit = binding.windows?.filter(mapping =>
    (mapping.limitId === undefined || mapping.limitId === limit.id) &&
    (mapping.windowId === undefined || mapping.windowId === windowId));
  if (explicit?.length) return explicit.length === 1 ? { ...explicit[0], known: true, explicit: true } : { known: false };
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

function scopedMapping(limit, binding, poolModels, report) {
  const mapping = mappingFor(limit, binding, poolModels, report);
  const scope = limit.scope;
  const malformed = !text(limit.id) || !record(scope) || scope.provider !== binding.provider ||
    ['accountId', 'modelId', 'tier', 'projectId', 'orgId', 'windowId', 'sharedGroup'].some(key => scope[key] !== undefined && !text(scope[key])) ||
    scope.shared !== undefined && typeof scope.shared !== 'boolean' ||
    limit.window !== undefined && (!record(limit.window) || !text(limit.window.id)) ||
    scope.windowId !== undefined && limit.window?.id !== undefined && scope.windowId !== limit.window.id;
  const restricted = ['modelId', 'tier', 'projectId', 'orgId'].some(key => scope?.[key] !== undefined);
  // Built-in names describe account meters only. A different native scope
  // needs a verified explicit mapping; feature-only informational rows are exempt.
  if (malformed || mapping.blocking !== false && restricted && !mapping.explicit ||
      scope?.modelId && !mapping.modelIds) {
    mapping.known = false;
    delete mapping.blocking;
  }
  return mapping;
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
  const { fraction, invalid } = nativeRemaining(limit);
  const invalidReset = limit.window?.resetsAt !== undefined && resetAt === undefined;
  // Do not drop a bad field and let its healthy sibling clear historic exhaustion.
  // A valid zero counter still proves exhaustion even beside contradictory data.
  if (fraction === 0 || fraction !== undefined && !invalid && !invalidReset) window.remainingFraction = fraction;
  return window;
}

function nativeRemaining(limit) {
  const amount = record(limit.amount) ? limit.amount : {};
  const fractions = [];
  let invalid = !record(limit.amount) || !['percent', 'tokens', 'requests', 'credits', 'usd', 'minutes', 'bytes', 'unknown'].includes(amount.unit);
  for (const key of ['used', 'limit', 'usedFraction', 'remainingFraction']) {
    if (amount[key] !== undefined && (!finite(amount[key]) || amount[key] < 0)) invalid = true;
  }
  if (amount.remaining !== undefined && !finite(amount.remaining)) invalid = true;
  if (amount.remainingFraction !== undefined && amount.remainingFraction > 1) invalid = true;
  if (finite(amount.remainingFraction) && amount.remainingFraction >= 0 && amount.remainingFraction <= 1) fractions.push(amount.remainingFraction);
  if (finite(amount.usedFraction) && amount.usedFraction >= 0) fractions.push(Math.max(0, 1 - amount.usedFraction));
  if (finite(amount.used) && amount.used >= 0 && finite(amount.limit) && amount.limit >= 0) {
    fractions.push(amount.limit === 0 ? 0 : Math.max(0, amount.limit - amount.used) / amount.limit);
  }
  // remaining can be negative after overrun; it is independent of used/limit.
  if (finite(amount.remaining)) {
    if (amount.remaining <= 0) fractions.push(0);
    else if (finite(amount.limit) && amount.limit > 0) {
      if (amount.remaining > amount.limit) invalid = true;
      fractions.push(Math.min(1, amount.remaining / amount.limit));
    }
  }
  if (amount.unit === 'percent' && finite(amount.used) && amount.used >= 0 && amount.limit === undefined) {
    fractions.push(Math.max(0, 100 - amount.used) / 100);
  }
  if (limit.status !== undefined && !['ok', 'warning', 'exhausted'].includes(limit.status)) invalid = true;
  if (limit.status === 'exhausted') fractions.push(0);
  if (fractions.length > 1 && Math.max(...fractions) - Math.min(...fractions) > 0.000001) invalid = true;
  return { fraction: fractions.length ? Math.min(...fractions) : undefined, invalid };
}

function confirmedExhaustion(limit) {
  const amount = record(limit.amount) ? limit.amount : {};
  if (amount.remainingFraction === 0 || finite(amount.remaining) && amount.remaining <= 0 ||
      finite(amount.usedFraction) && amount.usedFraction >= 1 ||
      finite(amount.used) && amount.used >= 0 && finite(amount.limit) && amount.limit >= 0 && amount.used >= amount.limit) return true;
  // A valid zero counter survives a disagreeing sibling. A status-only verdict
  // on an unfamiliar meter still requires well-formed supporting metadata.
  const malformed = ['used', 'limit', 'usedFraction', 'remainingFraction'].some(key =>
    amount[key] !== undefined && (!finite(amount[key]) || amount[key] < 0)) ||
    amount.remaining !== undefined && !finite(amount.remaining) || amount.remainingFraction > 1;
  return record(limit.amount) && !malformed && limit.status === 'exhausted';
}

function codexMeterWindows(report, binding, poolModels) {
  if (binding.provider !== 'openai-codex') return [];
  const scopes = new Map([['chat', new Set(poolModels.filter(model => model.quotaScope === 'plan').map(model => model.id))]]);
  // The native parser can retain a dedicated meter verdict even when that
  // response omits its numeric windows. Explicit limit IDs still bind its scope.
  for (const mapping of binding.windows ?? []) {
    const match = /^openai-codex:(?:(.+):)?(?:primary|secondary)$/.exec(mapping.limitId ?? '');
    if (!match || mapping.blocking === false || !mapping.modelIds) continue;
    const meter = match[1] ?? 'chat';
    if (!scopes.has(meter)) scopes.set(meter, new Set());
    for (const id of mapping.modelIds) scopes.get(meter).add(id);
  }
  for (const limit of report.limits) {
    if (!record(limit) || limit.scope?.provider !== binding.provider) continue;
    const match = /^openai-codex:(?:(.+):)?(?:primary|secondary)$/.exec(limit.id);
    if (!match) continue;
    const meter = match[1] ?? 'chat';
    const mapping = scopedMapping(limit, binding, poolModels, report);
    if (!mapping.known || mapping.blocking === false || meter !== 'chat' && !mapping.modelIds) continue;
    if (!scopes.has(meter)) scopes.set(meter, new Set());
    for (const id of mapping.modelIds ?? poolModels.map(model => model.id)) scopes.get(meter).add(id);
  }
  const windows = [];
  for (const [meter, modelIds] of scopes) {
    if (!modelIds.size) continue;
    const meterStates = report.metadata?.meterStates;
    const state = meterStates?.[meter];
    const states = [state, ...(meter === 'chat' ? [report.metadata] : [])].filter(record);
    // Native credit overage can rewrite the chat verdict to healthy. When the
    // local report retains its raw plan verdict, preserve only its two booleans.
    const raw = meter === 'chat' && record(report.raw?.rate_limit) ? report.raw.rate_limit : undefined;
    const exhausted = states.some(item => item.limitReached === true);
    const malformed = meterStates !== undefined && !record(meterStates) || state !== undefined && !record(state) ||
      states.some(item => ['allowed', 'limitReached'].some(key => item[key] !== undefined && typeof item[key] !== 'boolean'));
    const recovered = !malformed && !states.some(item => item.allowed === false) &&
      states.some(item => item.allowed === true && item.limitReached === false);
    if (exhausted || recovered) windows.push({ id: `openai-codex:meter:${meter}`, modelIds: [...modelIds].sort(), exhausted });
    else if (malformed || states.some(item => item.allowed === false)) {
      windows.push({ id: `openai-codex:meter:${meter}`, modelIds: [...modelIds].sort() });
    }
    if (raw) {
      const invalid = ['allowed', 'limit_reached'].some(key => raw[key] !== undefined && typeof raw[key] !== 'boolean');
      const depleted = raw.limit_reached === true;
      const available = !invalid && raw.allowed === true && raw.limit_reached === false;
      // A broker may omit raw entirely; its overage-adjusted serving metadata
      // must not clear this independent proof of subscription exhaustion.
      if (depleted || available) windows.push({ id: 'openai-codex:subscription:chat', modelIds: [...modelIds].sort(), exhausted: depleted });
      else if (invalid || raw.allowed === false) windows.push({ id: 'openai-codex:subscription:chat', modelIds: [...modelIds].sort() });
    }
  }
  return windows;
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
  if (!Array.isArray(models) || models.some(model => !record(model) || !text(model.poolId))) {
    return { quotas, diagnostics: [{ code: 'invalid-models' }], billingEvidence };
  }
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
    if (usageBindingError(binding, poolModels)) {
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
        const mapping = scopedMapping(limit, binding, poolModels, report);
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
      windows.push(...codexMeterWindows(report, binding, poolModels));
      const nativeSource = report.metadata?.source;
      const validSource = nativeSource === undefined || text(nativeSource) && /^[a-z0-9-]+$/.test(nativeSource);
      if (!validSource) diagnostics.push({ poolId, code: 'invalid-report-source' });
      quotas.push({ poolId, observedAt, source: validSource ? `omp:${binding.provider}${nativeSource ? `:${nativeSource}` : ''}` : '', windows });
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
