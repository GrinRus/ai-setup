/**
 * Subscription-only stage routing. This module performs no I/O or provider calls.
 * Model quality is supplied by the user's catalog, never inferred from a brand.
 */

import { rankEligible, validateStrategy } from './routing-strategy.mjs';

const TIERS = { economy: 0, standard: 1, strong: 2 };
const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000;
const string = value => typeof value === 'string' && value.trim().length > 0;
const strings = value => Array.isArray(value) && value.every(string);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const unique = values => [...new Set(values)];
const iso = milliseconds => new Date(milliseconds).toISOString();

function instant(value) {
  if (!string(value)) return undefined;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!parts) return undefined;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = parts.slice(1).map(value => Number(value ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!days || day < 1 || day > days || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function requestError(request, policy, now) {
  if (!object(request) || !object(policy)) return 'Request and policy must be objects.';
  if (!Number.isFinite(now)) return 'The routing clock must be a finite timestamp.';
  for (const key of ['minTier', 'maxTier', 'fallbackTier']) {
    if (request[key] !== undefined && (!string(request[key]) || !Object.hasOwn(TIERS, request[key]))) return `Unknown ${key}.`;
  }
  if (TIERS[request.minTier ?? 'economy'] > TIERS[request.maxTier ?? 'strong']) return 'minTier exceeds maxTier.';
  for (const key of ['requiredCapabilities', 'excludeModelIds', 'excludePhysicalModels']) {
    if (request[key] !== undefined && !strings(request[key])) return `${key} must be an array of nonempty strings.`;
  }
  if (request.minContextTokens !== undefined && (!Number.isSafeInteger(request.minContextTokens) || request.minContextTokens < 1)) {
    return 'minContextTokens must be a positive integer.';
  }
  if (request.samePhase !== undefined && typeof request.samePhase !== 'boolean') return 'samePhase must be boolean.';
  if (request.preferEconomy !== undefined && typeof request.preferEconomy !== 'boolean') return 'preferEconomy must be boolean.';
  if (request.previousModelId !== undefined && !string(request.previousModelId)) return 'previousModelId must be a nonempty string.';
  if (policy.allowUnknown !== undefined && typeof policy.allowUnknown !== 'boolean') return 'allowUnknown must be boolean.';
  if (policy.maxQuotaAgeMs !== undefined && (!Number.isFinite(policy.maxQuotaAgeMs) || policy.maxQuotaAgeMs < 0)) {
    return 'maxQuotaAgeMs must be a nonnegative finite number.';
  }
  return undefined;
}

function modelErrors(model, request, duplicateIds, ambiguousPools) {
  if (!object(model)) return ['Model must be an object.'];
  const errors = [];
  for (const key of ['id', 'provider', 'modelId', 'accountId', 'poolId']) {
    if (!string(model[key])) errors.push(`Missing or invalid ${key}.`);
  }
  if (duplicateIds.has(model.id)) errors.push('Duplicate catalog ID; model identity is ambiguous.');
  if (ambiguousPools.has(model.poolId)) errors.push('Shared pool mixes provider/account identities.');
  if (model.enabled !== true) errors.push('Model is not explicitly enabled.');
  if (model.billing !== 'subscription') errors.push('Only subscription billing is allowed.');
  if (!Object.hasOwn(TIERS, model.tier)) errors.push('Unknown model tier.');
  else if (TIERS[model.tier] < TIERS[request.minTier ?? 'economy']) errors.push('Model is below the required capability tier.');
  else if (TIERS[model.tier] > TIERS[request.maxTier ?? 'strong']) errors.push('Model is above the allowed tier for this stage.');
  if (!strings(model.capabilities)) errors.push('Model capabilities must be explicit.');
  else for (const capability of request.requiredCapabilities ?? []) {
    if (!model.capabilities.includes(capability)) errors.push(`Missing required capability: ${capability}.`);
  }
  if (request.minContextTokens !== undefined && (!Number.isSafeInteger(model.contextTokens) || model.contextTokens < request.minContextTokens)) {
    errors.push('Insufficient or unknown context capacity.');
  }
  if ((request.excludeModelIds ?? []).includes(model.id)) errors.push('Model is explicitly excluded for this stage.');
  if (model.physicalModel !== undefined && !string(model.physicalModel)) errors.push('Invalid physical model identity.');
  if ((request.excludePhysicalModels ?? []).length && !string(model.physicalModel)) {
    errors.push('Physical model identity is required to establish independent review.');
  }
  if ((request.excludePhysicalModels ?? []).includes(model.physicalModel ?? model.id)) {
    errors.push('Physical model is excluded; an independent model is required.');
  }
  return errors;
}

// Multiple counters may describe the same hard window. Use the most restrictive
// valid value, and expose malformed/contradictory metadata instead of hiding it.
function remaining(window) {
  const values = [];
  const errors = [];
  if (window.remainingFraction !== undefined) {
    if (Number.isFinite(window.remainingFraction) && window.remainingFraction >= 0 && window.remainingFraction <= 1) {
      values.push(window.remainingFraction);
    } else errors.push('Invalid remainingFraction.');
  }
  if (window.used !== undefined || window.limit !== undefined) {
    if (Number.isFinite(window.used) && window.used >= 0 && Number.isFinite(window.limit) && window.limit >= 0) {
      values.push(window.limit === 0 ? 0 : Math.max(0, window.limit - window.used) / window.limit);
    } else errors.push('Invalid used/limit counters.');
  }
  if (values.length > 1 && Math.max(...values) - Math.min(...values) > 0.000001) errors.push('Quota counters disagree.');
  return { fraction: values.length ? Math.min(...values) : undefined, errors };
}

// A used ratio (1 - 0.8) and a direct balance (0.2) can differ by roundoff.
// Twelve significant digits cover ordinary percent counters down to 0.01%
// without rounding tiny balances to zero. A per-value key keeps ties transitive.
// Report raw fractions and check exhaustion before applying this ranking key.
const headroomKey = fraction => fraction === undefined ? -1 : Number(fraction.toPrecision(12));

function bottleneck(entries) {
  const fractions = entries.flatMap(entry => entry.fraction === undefined ? [] : [entry.fraction]);
  if (!fractions.length) return {};
  const fraction = Math.min(...fractions);
  const key = headroomKey(fraction);
  const limiting = entries.filter(entry => headroomKey(entry.fraction) === key);
  // Tied hard limits only all recover once the slowest limiting window resets.
  const reset = limiting.every(entry => entry.reset !== undefined)
    ? Math.max(...limiting.map(entry => entry.reset)) : undefined;
  return { fraction, reset };
}

function inspectSnapshot(snapshot, model, now, maxAge) {
  const observed = instant(snapshot.observedAt);
  const reasons = [];
  const expiredResets = [];
  const blockingResets = [];
  const knownWindows = [];
  const exhaustedWindows = [];
  const positiveWindows = [];
  const applicableWindows = [];
  let expiredWindow = false;
  let unknown = false;
  let blocked = false;
  let applicable = 0;
  const validObservation = observed !== undefined && observed <= now;
  const fresh = validObservation && now - observed <= maxAge;
  if (!validObservation) reasons.push('Quota observation time is missing, invalid, or in the future.');
  else if (!fresh) reasons.push('Quota observation is stale.');
  if (!fresh) unknown = true;
  if (!string(snapshot.source)) {
    unknown = true;
    reasons.push('Quota source is not identified.');
  }

  const windowKey = (id, modelIds) => JSON.stringify([snapshot.source, id, modelIds ? unique(modelIds).sort() : null]);

  function exhaustion(resetValue, label, key) {
    if (!validObservation) return;
    const reset = instant(resetValue);
    const expired = reset !== undefined && reset > observed && reset <= now;
    exhaustedWindows.push({ key, observed, expired, reset: reset !== undefined && reset > now ? reset : undefined,
      reason: `${label}: confirmed exhausted.` });
    if (expired) {
      expiredWindow = true;
      expiredResets.push(reset);
      unknown = true;
      reasons.push(`${label}: reset time passed; a new observation is required.`);
    } else {
      blocked = true;
      // A reset already in the past when observed is not a usable wake-up time.
      blockingResets.push(reset !== undefined && reset > now ? reset : undefined);
      reasons.push(`${label}: confirmed exhausted.`);
    }
  }

  if (snapshot.exhausted === true) exhaustion(snapshot.retryAt, 'Pool', windowKey('$pool'));
  else if (snapshot.exhausted === false && validObservation && string(snapshot.source)) {
    positiveWindows.push({ key: windowKey('$pool'), observed });
  }
  else if (snapshot.exhausted !== undefined && snapshot.exhausted !== false) {
    unknown = true;
    reasons.push('Invalid pool exhaustion marker.');
  }

  if (!Array.isArray(snapshot.windows)) {
    unknown = true;
    reasons.push('Quota windows are missing or malformed.');
  } else for (const window of snapshot.windows) {
    if (!object(window) || !string(window.id)) {
      unknown = true;
      reasons.push('Malformed quota window.');
      continue;
    }
    if (window.blocking === false) continue;
    if (window.blocking !== undefined && window.blocking !== true) {
      unknown = true;
      reasons.push(`${window.id}: invalid blocking flag.`);
      continue;
    }
    if (window.modelIds !== undefined) {
      if (!strings(window.modelIds)) {
        unknown = true;
        reasons.push(`${window.id}: malformed model scope.`);
        continue;
      }
      if (!window.modelIds.includes(model.id) && !window.modelIds.includes(model.modelId)) continue;
    }
    applicable++;
    const key = windowKey(window.id, window.modelIds);
    applicableWindows.push({ key, source: snapshot.source, id: window.id,
      modelIds: window.modelIds, catalogPlan: window.catalogPlan });
    const { fraction, errors } = remaining(window);
    // A native recheck can return partial data. The original observation
    // time limits both the validity and the ability to clear an older veto.
    const windowAt = window.observedAt === undefined ? observed : instant(window.observedAt);
    if (window.observedAt !== undefined && !(windowAt <= observed && windowAt <= now && now - windowAt <= maxAge)) {
      expiredWindow = true;
      errors.push('Retained observation is stale or has an invalid timestamp.');
    }
    if (window.exhausted !== undefined && typeof window.exhausted !== 'boolean') errors.push('Invalid window exhaustion marker.');
    if (errors.length) {
      unknown = true;
      reasons.push(...errors.map(error => `${window.id}: ${error}`));
    }
    if (fraction === 0 || window.exhausted === true) {
      exhaustion(window.resetAt, window.id, key);
      continue;
    }
    const reset = instant(window.resetAt);
    if (window.resetAt !== undefined && reset === undefined) {
      unknown = true;
      reasons.push(`${window.id}: invalid reset time.`);
    }
    if (reset !== undefined && reset <= now) {
      unknown = true;
      expiredWindow = true;
      if (validObservation && observed < reset) expiredResets.push(reset);
      reasons.push(`${window.id}: reset time passed; a new observation is required.`);
    }
    if (fraction === undefined && window.exhausted !== false) {
      unknown = true;
      reasons.push(`${window.id}: remaining quota is unknown.`);
    } else if (fraction !== undefined && fresh && !errors.length && (window.resetAt === undefined || (reset !== undefined && reset > now))) {
      knownWindows.push({ fraction, reset });
    }
    // A later authoritative observation supersedes an older exhaustion of this
    // exact window. Once that observation ages, availability becomes unknown;
    // the superseded exhaustion must not come back to life.
    if (validObservation && string(snapshot.source) && (fraction > 0 || window.exhausted === false) && !errors.length &&
        (window.resetAt === undefined || (reset !== undefined && reset > windowAt))) {
      positiveWindows.push({ key, observed: windowAt });
    }
  }
  if (!applicable && snapshot.exhausted !== true) {
    unknown = true;
    reasons.push('No applicable hard quota windows are known.');
  }
  if (applicable && !blocked && !knownWindows.length && !unknown) {
    unknown = true;
    reasons.push('No numeric remaining capacity is known for the applicable quota gates.');
  }
  const { fraction, reset } = bottleneck(knownWindows);
  const retry = blocked && blockingResets.every(value => value !== undefined)
    ? Math.max(...blockingResets) : undefined;
  return {
    state: blocked ? 'blocked' : unknown ? 'unknown' : 'known',
    observed, fraction, reset, retry, expiredResets, blockingResets, reasons,
    exhaustedWindows, positiveWindows, applicableWindows, expiredWindow,
  };
}

// Legacy plan keys include the plan catalog. Equal scope lets us identify a
// changed account from those keys; a catalog expansion alone does not.
function catalogScope(snapshot) {
  const ids = new Set(['openai-codex:primary', 'openai-codex:secondary',
    'openai-codex:meter:chat', 'openai-codex:subscription:chat']);
  const scopes = unique((Array.isArray(snapshot.windows) ? snapshot.windows : [])
    .filter(window => object(window) && ids.has(window.id) && window.catalogPlan !== false &&
      strings(window.modelIds) && window.modelIds.length)
    .map(window => JSON.stringify(unique(window.modelIds).sort())));
  return scopes.length === 1 ? scopes[0] : undefined;
}

export function quotaForModel(model, quotas, now, maxAge) {
  if (!Array.isArray(quotas)) return { state: 'unknown', reasons: ['Quota snapshot collection is malformed.'] };
  const matching = quotas.filter(snapshot => object(snapshot) && snapshot.poolId === model.poolId);
  if (!matching.length) return { state: 'unknown', reasons: ['No quota observation for this shared pool.'] };
  // A pool name is a local credential slot, not proof that the underlying
  // subscription stayed the same. A known identity change is a hard veto even
  // when unknown usage is otherwise permitted.
  const attributed = matching.filter(snapshot => {
    const observed = instant(snapshot.observedAt);
    return string(snapshot.source) && observed !== undefined && observed <= now;
  });
  const accounts = new Set(attributed.filter(snapshot => string(snapshot.planAccountKey)).map(snapshot => snapshot.planAccountKey));
  const plansByScope = new Map();
  for (const snapshot of attributed) {
    const scope = catalogScope(snapshot);
    if (!scope || !string(snapshot.planKey)) continue;
    if (!plansByScope.has(scope)) plansByScope.set(scope, new Set());
    plansByScope.get(scope).add(snapshot.planKey);
  }
  if (attributed.some(snapshot => snapshot.planIdentityConflict === true) || accounts.size > 1 ||
      [...plansByScope.values()].some(plans => plans.size > 1)) {
    return { state: 'blocked', reasons: ['Quota plan identity changed within this shared pool; attribution must be resolved.'] };
  }
  const reports = matching.map(snapshot => inspectSnapshot(snapshot, model, now, maxAge));
  const valid = reports.filter(report => report.observed !== undefined && report.observed <= now);
  if (!valid.length) return { state: 'unknown', reasons: unique(reports.flatMap(report => report.reasons)) };
  const latestAt = Math.max(...valid.map(report => report.observed));
  const latest = valid.filter(report => report.observed === latestAt);
  const exhausted = valid.flatMap(report => report.exhaustedWindows);
  const latestRecovery = new Map();
  const latestExhaustion = new Map();
  for (const recovery of valid.flatMap(report => report.positiveWindows)) {
    latestRecovery.set(recovery.key, Math.max(latestRecovery.get(recovery.key) ?? -Infinity, recovery.observed));
  }
  for (const exhaustion of exhausted) {
    latestExhaustion.set(exhaustion.key, Math.max(latestExhaustion.get(exhaustion.key) ?? -Infinity, exhaustion.observed));
  }
  const unresolved = exhausted.filter(exhaustion =>
    !(latestRecovery.get(exhaustion.key) > exhaustion.observed) &&
    // A later exhausted observation can refine a reset estimate too. Otherwise
    // an initial missing deadline would survive every subsequent known reset.
    latestExhaustion.get(exhaustion.key) === exhaustion.observed);
  const historyBlockers = unresolved.filter(window => !window.expired);
  if (historyBlockers.length) {
    const retry = historyBlockers.every(window => window.reset !== undefined)
      ? Math.max(...historyBlockers.map(window => window.reset)) : undefined;
    return { state: 'blocked', retry, reasons: unique(historyBlockers.map(window => window.reason)) };
  }
  // A reset or an observation of a different window is not evidence that this
  // window recovered. Missing historic caps also prevent a complete balance.
  const crossedHistoricalReset = unresolved.some(window => window.expired);
  const currentWindows = latest.flatMap(report => report.applicableWindows);
  const latestKeys = new Set(currentWindows.map(window => window.key));
  // A larger catalog can still cover every original member of a shared plan.
  // Old sessions predate the flag. Only the current native mapping can
  // establish expansion, and a known explicit binding requires an exact match.
  // Recovery from exhaustion above always requires the exact original scope.
  const covers = previous => latestKeys.has(previous.key) || currentWindows.some(current =>
    current.catalogPlan === true && (previous.catalogPlan === true || previous.catalogPlan === undefined) &&
    current.source === previous.source && current.id === previous.id &&
    previous.modelIds?.length > 0 && current.modelIds?.length > previous.modelIds.length &&
    previous.modelIds.every(id => current.modelIds.includes(id)));
  const missingHistoricalWindow = valid.some(report => report.applicableWindows.some(window => !covers(window)));
  const unknown = latest.some(report => report.state !== 'known') || valid.length !== reports.length || crossedHistoricalReset || missingHistoricalWindow;
  const { fraction, reset } = bottleneck(latest);
  const reasons = latest.flatMap(report => report.reasons);
  if (valid.length !== reports.length) reasons.push('Some quota observations have unusable timestamps.');
  if (crossedHistoricalReset) reasons.push('A previously exhausted window has no newer recovery observation after its reset; refresh required.');
  if (missingHistoricalWindow) reasons.push('A previously observed hard window is absent from the latest report; its current capacity is unknown.');
  if (!unknown) reasons.push('All applicable hard quota windows have known remaining capacity.');
  // A partial or crossed-reset snapshot cannot establish the pool's current
  // bottleneck. Keep its explanation, but do not display a misleading balance.
  return {
    state: unknown ? 'unknown' : 'known',
    ...(missingHistoricalWindow ? { missingHistoricalWindow: true } : {}),
    ...(latest.some(r => r.expiredWindow) ? { expiredWindow: true } : {}),
    fraction: unknown ? undefined : fraction,
    reset: unknown ? undefined : reset,
    reasons: unique(reasons),
  };
}

/**
 * A deterministic heuristic, not an estimate of how many tasks a quota can buy:
 * eligible quality -> known quota -> primary before fallback tier -> greatest bottleneck headroom -> earlier
 * bottleneck reset -> optional economy tie-break -> catalog ID. Same-phase
 * stickiness prevents model churn. Economy never outranks quota evidence.
 * Returns eligible fallback candidates in that order; shared pools are never
 * added together. Exhausted models are rejected even when observations are old.
 */
export function selectModel({ models, quotas = [], request = {}, policy = {}, now = Date.now(), sharedBlocked = [] } = {}) {
  const fail = reason => ({ status: 'blocked', selected: null, candidates: [], rejected: [], reason });
  const error = requestError(request, policy, now);
  if (error) return fail(error);
  if (!Array.isArray(models)) return fail('Models must be an explicit catalog array.');
  const ids = models.filter(object).map(model => model.id);
  let strategy;
  try { strategy = validateStrategy(policy.strategy); }
  catch (error) { return fail(error.message); }
  const duplicateIds = new Set(ids.filter((id, index) => ids.indexOf(id) !== index));
  const identities = new Map();
  const ambiguousPools = new Set();
  for (const model of models.filter(object)) {
    const identity = JSON.stringify([model.provider, model.accountId]);
    if (identities.has(model.poolId) && identities.get(model.poolId) !== identity) ambiguousPools.add(model.poolId);
    identities.set(model.poolId, identity);
  }
  const rejected = [];
  const candidates = [];
  const waiting = [];
  const maxAge = policy.maxQuotaAgeMs ?? DEFAULT_MAX_AGE_MS;
  for (const model of models) {
    const errors = modelErrors(model, request, duplicateIds, ambiguousPools);
    if (errors.length) {
      rejected.push({ modelId: string(model?.id) ? model.id : '<invalid-model>', reasons: errors });
      continue;
    }
    const local = quotaForModel(model, quotas, now, maxAge);
    const quota = sharedBlocked.includes(model.id) && local.state !== 'blocked'
      ? { state: 'blocked', reasons: ['Another session observed an unresolved limit for this subscription.'] }
      : local;
    if (quota.state === 'blocked' || (quota.state === 'unknown' && policy.allowUnknown === false)) {
      const reasons = [...quota.reasons];
      if (quota.state === 'unknown') reasons.push('Policy disallows running with unknown quota.');
      rejected.push({ modelId: model.id, reasons, quotaStatus: quota.state });
      waiting.push(quota);
      continue;
    }
    candidates.push({
      model,
      quotaStatus: quota.state,
      ...(quota.fraction !== undefined ? { remainingFraction: quota.fraction } : {}),
      ...(quota.reset !== undefined ? { resetAt: iso(quota.reset) } : {}),
      reasons: quota.reasons,
    });
  }
  const isFallback = candidate => candidate.model.tier === request.fallbackTier;
  candidates.sort((a, b) => {
    const known = Number(b.quotaStatus === 'known') - Number(a.quotaStatus === 'known');
    if (known) return known;
    if (request.fallbackTier) {
      const fallback = Number(isFallback(a)) - Number(isFallback(b));
      if (fallback) return fallback;
    }
    const headroom = headroomKey(b.remainingFraction) - headroomKey(a.remainingFraction);
    if (headroom) return headroom;
    const resetA = a.resetAt === undefined ? Infinity : instant(a.resetAt);
    const resetB = b.resetAt === undefined ? Infinity : instant(b.resetAt);
    if (resetA !== resetB) return resetA < resetB ? -1 : 1;
    if (request.preferEconomy) {
      const tier = TIERS[a.model.tier] - TIERS[b.model.tier];
      if (tier) return tier;
    }
    return a.model.id < b.model.id ? -1 : a.model.id > b.model.id ? 1 : 0;
  });
  let sticky = false;
  if (request.samePhase && request.previousModelId) {
    const previous = candidates.findIndex(candidate => candidate.model.id === request.previousModelId);
    // A native fallback is temporary. Keep peers stable but return to the
    // primary group on the next admission when usable quota comes back.
    const peer = previous >= 0 && candidates[previous].quotaStatus === candidates[0].quotaStatus
      && isFallback(candidates[previous]) === isFallback(candidates[0]);
    if (previous >= 0 && (!request.fallbackTier || peer)) {
      const [candidate] = candidates.splice(previous, 1);
      candidate.reasons = [...candidate.reasons, 'Retained the eligible model within the same phase.'];
      candidates.unshift(candidate);
      sticky = true;
    }
  }
  const ranked = strategy ? rankEligible(candidates, request, strategy) : { candidates };
  if (ranked.candidates.length) return {
    status: 'selected', selected: ranked.candidates[0].model, candidates: ranked.candidates, rejected,
    ...(ranked.strategy ? { strategy: ranked.strategy } : {}),
    reason: sticky ? 'Retained the eligible model within the same phase.' :
      ranked.strategy?.mode === 'active' && ranked.strategy.baseline.some((id, index) => id !== ranked.strategy.chain[index])
        ? ranked.strategy.reason : request.fallbackTier
      ? `Preferred known quota, then primary tiers before ${request.fallbackTier} fallback, then headroom and reset time.`
      : request.preferEconomy
        ? 'Selected by quota evidence, headroom and reset time among capable subscription models; economy tier breaks ties.'
        : 'Selected by quota headroom and reset time among capable subscription models.',
  };
  const retries = waiting.flatMap(quota => quota.retry === undefined ? [] : [quota.retry]);
  return {
    status: waiting.length ? 'waiting' : 'blocked', selected: null, candidates, rejected,
    ...(ranked.strategy ? { strategy: ranked.strategy } : {}),
    reason: waiting.length ? 'Capable models are waiting for quota recovery or usable quota data.' : 'No enabled subscription model meets this stage’s requirements.',
    ...(retries.length ? { retryAt: iso(Math.min(...retries)) } : {}),
  };
}
