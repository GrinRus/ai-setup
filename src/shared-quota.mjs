import { createHash } from 'node:crypto';
import { quotaForModel } from './routing.mjs';
import { usageBindingError } from './usage.mjs';

// This policy only records local cross-project vetoes. A cleared veto is not
// an admission: the caller must still check live authentication, billing,
// capabilities and quota through the normal router.
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hashed = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const text = value => typeof value === 'string' && value.trim().length > 0;
const timestamp = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const sortedUnique = values => [...new Set(values)].sort();
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const only = (value, names) => Object.keys(value).every(key => names.includes(key));

function instant(value) {
  if (typeof value !== 'string') return;
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(value);
  if (!parts) return;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = parts.slice(1).map(item => Number(item ?? 0));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (!days || day < 1 || day > days || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) return;
  const parsed = Date.parse(value);
  return timestamp(parsed) ? parsed : undefined;
}

export function poolKey(model) {
  if (!object(model) || ![model.provider, model.accountId, model.poolId].every(text)) {
    throw new Error('Invalid shared pool identity.');
  }
  return hash([model.provider, model.accountId, model.poolId]);
}

function modelKey(model) {
  if (!object(model) || ![model.provider, model.accountId, model.poolId, model.modelId].every(text)) {
    throw new Error('Invalid shared model identity.');
  }
  return hash(model.modelId);
}

function scope(window, models) {
  // Native Codex marks these scopes as account-plan-wide; the catalog list is
  // only the models presently known in this project, not the plan boundary.
  if (window.catalogPlan === true) return 'plan';
  if (window.modelIds === undefined) return 'all';
  if (!Array.isArray(window.modelIds) || !window.modelIds.length || window.modelIds.some(id => !text(id)) ||
      new Set(window.modelIds).size !== window.modelIds.length) return;
  return sortedUnique(window.modelIds.map(id => {
    const model = models.find(candidate => candidate.id === id || candidate.modelId === id);
    return hash(model?.modelId ?? id);
  }));
}

function applies(area, model, pool) {
  return area === 'all' || area === 'plan' &&
    (model.quotaScope === 'plan' || pool?.planModels.includes(modelKey(model))) ||
    Array.isArray(area) && (area.includes(modelKey(model)) || text(model.id) && area.includes(hash(model.id)));
}

function areaKey(id, area) {
  return hash(['window', id, area]);
}
const poolAreaKey = hash(['pool']);

/**
 * Same source and proven account/plan, independent of the current list of
 * models. Explicit mappings without a normalized key require an account-pinned
 * native binding. An unattributable observation never gains a proof key.
 */
export function proofKey(model, quota, config) {
  const pool = poolKey(model);
  if (!object(quota) || quota.poolId !== model.poolId || !text(quota.source)) return;
  if (quota.planIdentityConflict !== undefined && quota.planIdentityConflict !== false) return;
  const expectedSource = `omp:${model.provider}`;
  if (quota.source !== expectedSource && !quota.source.startsWith(expectedSource + ':')) return;
  if (quota.planAccountKey !== undefined && !hashed(quota.planAccountKey) ||
      quota.planKey !== undefined && !hashed(quota.planKey)) return;
  if (hashed(quota.planAccountKey)) return hash([pool, quota.source, 'account', quota.planAccountKey]);
  if (hashed(quota.planKey)) return hash([pool, quota.source, 'plan', quota.planKey]);
  const bindings = config?.omp?.usageBindings;
  if (!Array.isArray(bindings)) return;
  const matches = bindings.filter(binding => object(binding) && binding.poolId === model.poolId &&
    binding.provider === model.provider && text(binding.accountId) &&
    Array.isArray(binding.windows) && binding.windows.length > 0);
  if (matches.length !== 1) return;
  const binding = matches[0];
  const poolModels = config?.models?.filter(candidate => candidate?.poolId === model.poolId);
  if (!Array.isArray(poolModels) || usageBindingError(binding, poolModels) ||
      binding.source !== undefined && quota.source !== expectedSource + ':' + binding.source) return;
  return hash([pool, quota.source, 'account-pinned', binding.accountId,
    binding.credentialId ?? null, binding.source ?? null]);
}

function pools(config) {
  if (!object(config) || !Array.isArray(config.models)) throw new Error('Invalid shared quota configuration.');
  const result = new Map();
  for (const model of config.models) {
    if (!object(model) || ![model.id, model.provider, model.accountId, model.poolId, model.modelId].every(text) ||
        model.id !== `${model.provider}/${model.modelId}` ||
        typeof model.enabled !== 'boolean' || model.billing !== 'subscription') throw new Error('Invalid shared quota model.');
    const key = poolKey(model);
    if (!result.has(model.poolId)) result.set(model.poolId, { key, models: [] });
    const entry = result.get(model.poolId);
    if (entry.key !== key) throw new Error('Shared pool mixes accounts or providers.');
    entry.models.push(model);
  }
  return result;
}

/** Validate every persisted field before accepting or extending the ledger. */
export function validateLedger(ledger) {
  const invalid = () => { throw new Error('Invalid shared quota ledger.'); };
  if (!object(ledger)) invalid();
  if (!Object.keys(ledger).length) return true;
  if (!only(ledger, ['version', 'pools']) || ledger.version !== 1 || !object(ledger.pools)) invalid();
  for (const [pool, data] of Object.entries(ledger.pools)) {
    if (!hashed(pool) || !object(data) || !only(data, ['models', 'planModels', 'groups']) ||
        !Array.isArray(data.models) || data.models.some(item => !hashed(item)) ||
        !same(data.models, sortedUnique(data.models)) || !Array.isArray(data.planModels) ||
        data.planModels.some(item => !hashed(item) || !data.models.includes(item)) ||
        !same(data.planModels, sortedUnique(data.planModels)) || !object(data.groups)) invalid();
    for (const [group, entry] of Object.entries(data.groups)) {
      if (!hashed(group) || !object(entry) || !only(entry, ['planKnown', 'windows']) ||
          typeof entry.planKnown !== 'boolean' || !object(entry.windows)) invalid();
      for (const [key, window] of Object.entries(entry.windows)) {
        if (!hashed(key) || !object(window) || !only(window, ['scope', 'seenAt', 'vetoAt', 'clearAt']) ||
            !(window.scope === 'all' || window.scope === 'plan' || Array.isArray(window.scope) && window.scope.length > 0 &&
              window.scope.every(hashed) && same(window.scope, sortedUnique(window.scope))) ||
            !timestamp(window.seenAt) ||
            window.vetoAt !== undefined && (!timestamp(window.vetoAt) || window.vetoAt > window.seenAt) ||
            window.clearAt !== undefined && (!timestamp(window.clearAt) || window.clearAt > window.seenAt)) invalid();
      }
    }
  }
  return true;
}

function exhaustion(window) {
  if (window.exhausted === true) return true;
  if (Number.isFinite(window.remainingFraction) && window.remainingFraction === 0) return true;
  return Number.isFinite(window.used) && window.used >= 0 && Number.isFinite(window.limit) &&
    window.limit >= 0 && (window.limit === 0 || window.used >= window.limit);
}

function positive(window) {
  return window.exhausted === false || Number.isFinite(window.remainingFraction) && window.remainingFraction > 0 ||
    Number.isFinite(window.used) && window.used >= 0 && Number.isFinite(window.limit) && window.limit > window.used;
}

function sameSubscription(snapshot, evidence, when) {
  const selected = evidence.filter(row => object(row) && row.poolId === snapshot.poolId &&
    row.source === 'omp:openai-codex' && instant(row.observedAt) === when);
  return selected.some(row => row.subscription === true) && !selected.some(row => row.subscription !== true);
}

function freshWindow(window, when, now, maxAge) {
  const observed = window.observedAt === undefined ? when : instant(window.observedAt);
  return observed === when && observed <= now && now - observed <= maxAge;
}

// A complementary window can confirm coverage without lifting a veto of
// its own. The latter always requires freshWindow in observeQuota. OMP's
// header and subscription reports can arrive separately on the same plan.
function coversWindow(window, previous, snapshot, when, now, maxAge) {
  if (freshWindow(window, when, now, maxAge)) return true;
  const observed = instant(window.observedAt);
  return hashed(snapshot.planKey) && window.catalogPlan === true &&
    ['openai-codex:secondary', 'openai-codex:subscription:chat'].includes(window.id) &&
    observed === previous.seenAt && observed < when && now - observed <= maxAge &&
    positive(window) && !exhaustion(window) &&
    (previous.vetoAt === undefined || previous.clearAt > previous.vetoAt && previous.clearAt <= observed);
}

function allKnown(snapshot, group, pool, models, candidate, when, now, maxAge, evidence) {
  if (!group.planKnown || now - when > maxAge ||
      candidate.provider === 'openai-codex' && !sameSubscription(snapshot, evidence, when)) return false;
  // An unscoped observation governs every previously observed model in this
  // pool. A smaller later catalog cannot prove the whole scope recovered.
  const catalog = new Set(models.map(modelKey));
  if (Object.values(group.windows).some(window => window.scope === 'all') &&
      pool.models.some(key => !catalog.has(key))) return false;
  const planCatalog = new Set(models.filter(model => model.quotaScope === 'plan').map(modelKey));
  if (Object.values(group.windows).some(window => window.scope === 'plan') &&
      pool.planModels.some(key => !planCatalog.has(key))) return false;
  if (quotaForModel(candidate, [snapshot], now, maxAge).state !== 'known') return false;
  const current = new Map();
  if (snapshot.exhausted !== undefined) current.set(poolAreaKey, { observedAt: snapshot.observedAt });
  if (!Array.isArray(snapshot.windows)) return false;
  for (const window of snapshot.windows) {
    if (!object(window) || !text(window.id) || window.blocking === false || window.blocking !== undefined && window.blocking !== true) continue;
    const area = scope(window, models);
    if (!area) continue;
    const key = areaKey(window.id, area);
    if (!current.has(key)) current.set(key, []);
    const list = current.get(key);
    if (!Array.isArray(list)) return false;
    list.push(window);
  }
  for (const [key, previous] of Object.entries(group.windows)) {
    if (!applies(previous.scope, candidate, pool)) continue;
    const values = current.get(key);
    if (!values) return false;
    if (Array.isArray(values) && values.some(window => !coversWindow(window, previous, snapshot, when, now, maxAge))) return false;
  }
  return true;
}

/**
 * Persist only opaque identifiers and observation timestamps. Snapshots can
 * be delivered in any order; equal timestamps always favour exhaustion.
 *
 * A report without a stable plan identity may add a veto but cannot remove
 * one. This remains true even if its reset time passes.
 */
export function observeQuota(ledger, { config, quotas, billingEvidence = [], now }) {
  validateLedger(ledger);
  if (!Array.isArray(quotas) || !Array.isArray(billingEvidence) || !timestamp(now))
    throw new Error('Invalid shared quota observation.');
  const catalog = pools(config);
  const maxAge = config.routing?.maxQuotaAgeMs ?? 300_000;
  if (!Number.isFinite(maxAge) || maxAge < 0) throw new Error('Invalid shared quota freshness limit.');
  const draft = structuredClone(ledger);
  let changed = false;
  const set = (target, key, value) => {
    if (!same(target[key], value)) { target[key] = value; changed = true; }
  };
  for (const snapshot of quotas) {
    if (!object(snapshot) || !text(snapshot.poolId) || !text(snapshot.source)) continue;
    const entry = catalog.get(snapshot.poolId), when = instant(snapshot.observedAt);
    if (!entry || when === undefined || when > now) continue;
    const proof = proofKey(entry.models[0], snapshot, config);
    const knownPlan = proof !== undefined;
    const groupKey = proof ?? hash([entry.key, snapshot.source, 'unknown']);
    if (!draft.version) { draft.version = 1; draft.pools = {}; changed = true; }
    if (!draft.pools[entry.key]) { draft.pools[entry.key] = { models: [], planModels: [], groups: {} }; changed = true; }
    const pool = draft.pools[entry.key];
    set(pool, 'models', sortedUnique([...pool.models, ...entry.models.map(modelKey)]));
    set(pool, 'planModels', sortedUnique([...pool.planModels,
      ...entry.models.filter(model => model.quotaScope === 'plan').map(modelKey)]));
    if (!pool.groups[groupKey]) { pool.groups[groupKey] = { planKnown: knownPlan, windows: {} }; changed = true; }
    const group = pool.groups[groupKey];
    const windows = [];
    if (snapshot.exhausted === true || snapshot.exhausted === false) {
      windows.push({ key: poolAreaKey, area: 'all', at: when, veto: snapshot.exhausted, recovery: !snapshot.exhausted });
    }
    if (Array.isArray(snapshot.windows)) for (const window of snapshot.windows) {
      if (!object(window) || !text(window.id) || window.blocking === false ||
          window.blocking !== undefined && window.blocking !== true) continue;
      const area = scope(window, entry.models);
      if (!area) continue;
      const at = window.observedAt === undefined ? when : instant(window.observedAt);
      if (at === undefined || at > when || at > now) continue;
      windows.push({ key: areaKey(window.id, area), area, at, veto: exhaustion(window),
        recovery: positive(window) && freshWindow(window, when, now, maxAge) });
    }
    // First record every observed window and every veto, including ties,
    // before assessing whether the report proves a complete recovery.
    for (const window of windows) {
      const { key } = window;
      if (!group.windows[key]) { group.windows[key] = { scope: window.area, seenAt: window.at }; changed = true; }
      const current = group.windows[key];
      set(current, 'seenAt', Math.max(current.seenAt, window.at));
      if (window.veto && (current.vetoAt === undefined || window.at > current.vetoAt)) set(current, 'vetoAt', window.at);
    }
    for (const window of windows) {
      if (!knownPlan || !window.recovery || window.veto) continue;
      const relevant = entry.models.filter(model => applies(window.area, model, pool));
      if (!relevant.length || relevant.some(model => !allKnown(snapshot, group, pool, entry.models, model, when, now, maxAge, billingEvidence))) continue;
      const current = group.windows[window.key];
      if (current.clearAt === undefined || window.at > current.clearAt) set(current, 'clearAt', window.at);
    }
  }
  validateLedger(draft);
  if (changed) {
    for (const key of Object.keys(ledger)) delete ledger[key];
    Object.assign(ledger, draft);
  }
  return changed;
}

/** Return a persisted veto only. Local observations never grant admission. */
export function blockedByQuota(ledger, { model, quotas, now, maxQuotaAgeMs }) {
  validateLedger(ledger);
  const key = poolKey(model);
  modelKey(model);
  if (!Array.isArray(quotas) || !timestamp(now) || !Number.isFinite(maxQuotaAgeMs) || maxQuotaAgeMs < 0)
    throw new Error('Invalid shared quota query.');
  const pool = ledger.pools?.[key];
  if (!pool) return false;
  return Object.values(pool.groups).some(group => Object.values(group.windows).some(window =>
    applies(window.scope, model, pool) && window.vetoAt !== undefined &&
      (window.clearAt === undefined || window.clearAt <= window.vetoAt || window.clearAt > now)));
}
