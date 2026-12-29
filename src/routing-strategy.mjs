/**
 * Versioned ordering of candidates that have already passed admission.
 * This module does not add candidates, infer subscription costs, or read usage.
 */

const TIERS = { economy: 0, standard: 1, strong: 2 };
const NAMES = new Set(['baseline', 'economy', 'balanced', 'quality', 'adaptive']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' && value.trim().length > 0;
const headroomKey = fraction => fraction === undefined ? -1 : Number(fraction.toPrecision(12));

/** Validate and normalize a strategy before it is used or persisted in a profile. */
export function validateStrategy(strategy) {
  if (strategy === undefined) return undefined;
  if (!object(strategy)) throw new Error('Routing strategy must be an object.');
  if (Object.keys(strategy).some(key => !['name', 'version', 'mode', 'parameters'].includes(key))) {
    throw new Error('Routing strategy contains an unsupported field.');
  }
  if (!NAMES.has(strategy.name)) throw new Error('Unknown routing strategy name.');
  const version = strategy.version === undefined ? 1 : strategy.version;
  if (version !== 1) throw new Error('Unsupported routing strategy version.');
  const mode = strategy.mode === undefined ? 'active' : strategy.mode;
  if (!['active', 'shadow'].includes(mode)) throw new Error('Routing strategy mode must be active or shadow.');
  const parameters = strategy.parameters === undefined ? {} : strategy.parameters;
  if (!object(parameters) || Object.keys(parameters).length) throw new Error('Routing strategy version 1 has no configurable parameters.');
  return { name: strategy.name, version, mode, parameters: {} };
}

const identifier = candidate => candidate.model.id;

/**
 * Reorder only equal-quota, equal-fallback peers in the same subscription pool.
 * The supplied order is the baseline. This allows callers to rank a subset of a
 * parent's already-admitted chain without accidentally expanding that chain.
 * Same-phase retention remains ahead of every strategy.
 */
export function rankEligible(candidates, request = {}, strategy) {
  const selected = validateStrategy(strategy);
  if (!Array.isArray(candidates)) throw new Error('Eligible candidates must be an array.');
  if (!object(request)) throw new Error('Routing request must be an object.');
  if (candidates.some(candidate => !object(candidate) || !object(candidate.model) ||
      !string(candidate.model.id) || !string(candidate.model.poolId) || !Object.hasOwn(TIERS, candidate.model.tier) ||
      !['known', 'unknown'].includes(candidate.quotaStatus) ||
      (candidate.remainingFraction !== undefined && (!Number.isFinite(candidate.remainingFraction) || candidate.remainingFraction < 0 || candidate.remainingFraction > 1)) ||
      (candidate.resetAt !== undefined && !string(candidate.resetAt)))) {
    throw new Error('Malformed eligible candidate.');
  }
  const ids = candidates.map(identifier);
  if (new Set(ids).size !== ids.length) throw new Error('Eligible candidate identities must be unique.');
  const baseline = [...candidates];
  if (!selected) return { candidates: baseline, strategy: undefined };

  let tierDirection = 0;
  let reason;
  if (selected.name === 'economy') {
    tierDirection = 1;
    reason = 'Among equally available peers in the same pool, prefer the lower declared tier as a cost hypothesis; actual cost is unknown.';
  } else if (selected.name === 'balanced' && request.kind === 'lookup') {
    tierDirection = 1;
    reason = 'For lookup work, prefer the lower declared tier among equally available peers in the same pool.';
  } else if (selected.name === 'balanced' && request.kind === 'analysis') {
    tierDirection = -1;
    reason = 'For analysis work, prefer the higher declared tier among equally available peers in the same pool.';
  } else if (selected.name === 'quality' && request.kind === 'analysis') {
    tierDirection = -1;
    reason = 'For analysis work, prefer the higher declared tier among equally available peers in the same pool; outcome quality remains unmeasured.';
  } else if (selected.name === 'adaptive') {
    reason = 'No validated adaptive policy is configured; retain the baseline order.';
  } else if (selected.name === 'baseline') {
    reason = 'Retain the baseline order.';
  } else {
    reason = 'No supported work signal is available; retain the baseline order.';
  }

  const proposed = [...baseline];
  const retained = request.samePhase === true && string(request.previousModelId) &&
    identifier(proposed[0] ?? { model: {} }) === request.previousModelId;
  const groupKey = candidate => JSON.stringify([
    candidate.quotaStatus, candidate.model.poolId,
    Boolean(request.fallbackTier && candidate.model.tier === request.fallbackTier),
    headroomKey(candidate.remainingFraction), candidate.resetAt ?? null,
  ]);
  if (tierDirection) {
    // Restrict sorting to contiguous peer groups so candidates from a distinct
    // pool, fallback tier, quota state, balance or reset keep their positions.
    let start = retained ? 1 : 0;
    while (start < proposed.length) {
      const key = groupKey(proposed[start]);
      let end = start + 1;
      while (end < proposed.length && groupKey(proposed[end]) === key) end++;
      const group = proposed.slice(start, end);
      group.sort((a, b) => tierDirection * (TIERS[a.model.tier] - TIERS[b.model.tier]));
      proposed.splice(start, group.length, ...group);
      start = end;
    }
  }
  const chain = selected.mode === 'shadow' ? baseline : proposed;
  const physical = new Set(baseline.map(candidate => candidate.model.physicalModel).filter(string));
  const unknownPhysical = baseline.filter(candidate => !string(candidate.model.physicalModel)).length;
  return {
    candidates: chain,
    strategy: {
      ...selected, reason,
      baseline: baseline.map(identifier), proposed: proposed.map(identifier), chain: chain.map(identifier),
      physicalVariants: physical.size, unknownPhysicalCandidates: unknownPhysical,
    },
  };
}
