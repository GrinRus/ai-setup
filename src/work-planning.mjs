/**
 * Explicit work assessment -> model requirements. This policy performs no I/O,
 * infers neither risk nor model quality, and allocates no imaginary quota.
 */
import { buildRequest, DEFAULT_STAGES } from './config.mjs';

const TIERS = ['economy', 'standard', 'strong'];
export const WORK_TYPES = Object.freeze(['routine', 'implementation', 'diagnosis', 'research', 'design']);
export const WORK_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const WORK_PRESETS = Object.freeze({
  quick: Object.freeze({ type: 'routine', complexity: 'low', risk: 'low', uncertainty: 'low' }),
  feature: Object.freeze({ type: 'implementation', complexity: 'medium', risk: 'medium', uncertainty: 'low' }),
  investigate: Object.freeze({ type: 'diagnosis', complexity: 'medium', risk: 'medium', uncertainty: 'high' }),
  design: Object.freeze({ type: 'design', complexity: 'high', risk: 'medium', uncertainty: 'high' }),
  'high-risk': Object.freeze({ type: 'implementation', complexity: 'high', risk: 'high', uncertainty: 'high' }),
});

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const strings = value => Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim());
const higher = (a, b) => TIERS[Math.max(TIERS.indexOf(a), TIERS.indexOf(b))];
const lower = (a, b) => TIERS[Math.min(TIERS.indexOf(a), TIERS.indexOf(b))];
const unique = values => [...new Set(values)];

// Review reservation may only remove writers. Keep the proposed pre-reserve
// ordering for diagnostics, while reporting the actual chain and physical
// choice count after the exclusion (including an empty blocked result).
function restrictedStrategy(decision, candidates) {
  if (!object(decision?.strategy)) return {};
  const knownPhysical = candidates.map(candidate => candidate.model.physicalModel)
    .filter(value => typeof value === 'string' && value.trim());
  return { strategy: {
    ...structuredClone(decision.strategy), chain: candidates.map(candidate => candidate.model.id),
    physicalVariants: new Set(knownPhysical).size, unknownPhysicalCandidates: candidates.length - knownPhysical.length,
  } };
}

/** Missing assessments never silently become a low-risk task. */
export function normalizeWorkAssessment(input) {
  if (typeof input === 'string') {
    if (!Object.hasOwn(WORK_PRESETS, input)) throw new Error(`Unknown work preset: ${input}`);
    return { ...WORK_PRESETS[input] };
  }
  if (!object(input)) throw new Error('Work assessment must be an object or a named preset');
  const keys = new Set(['type', 'complexity', 'risk', 'uncertainty', 'requiredCapabilities', 'minContextTokens']);
  for (const key of Object.keys(input)) {
    if (!keys.has(key)) throw new Error(`Unknown work assessment field: ${key}`);
  }
  if (!WORK_TYPES.includes(input.type)) throw new Error(`Work type must be one of: ${WORK_TYPES.join(', ')}`);
  for (const key of ['complexity', 'risk', 'uncertainty']) {
    if (!WORK_LEVELS.includes(input[key])) throw new Error(`Work ${key} must be explicitly low, medium or high`);
  }
  if (input.requiredCapabilities !== undefined && !strings(input.requiredCapabilities)) {
    throw new Error('Work requiredCapabilities must be an array of non-empty strings');
  }
  if (input.minContextTokens !== undefined && (!Number.isSafeInteger(input.minContextTokens) || input.minContextTokens <= 0)) {
    throw new Error('Work minContextTokens must be a positive integer');
  }
  return {
    type: input.type, complexity: input.complexity, risk: input.risk, uncertainty: input.uncertainty,
    ...(input.requiredCapabilities !== undefined ? { requiredCapabilities: unique(input.requiredCapabilities) } : {}),
    ...(input.minContextTokens !== undefined ? { minContextTokens: input.minContextTokens } : {}),
  };
}

/**
 * Assess a prospective coordinator change before state or routing is touched.
 * The helper is also used to explain which presets satisfy the same rule.
 * Capability and context requirements survive a preset reassessment.
 */
export function assessWorkChange(current, { work, reason, operator = false } = {}) {
  if (work === undefined) return { assessment: current };
  const next = normalizeWorkAssessment(work);
  if (current) {
    if (current.requiredCapabilities) next.requiredCapabilities = unique([
      ...current.requiredCapabilities, ...(next.requiredCapabilities ?? []),
    ]);
    if (current.minContextTokens) next.minContextTokens = Math.max(current.minContextTokens, next.minContextTokens ?? 0);
    const weaker = ['complexity', 'risk'].some(key => WORK_LEVELS.indexOf(next[key]) < WORK_LEVELS.indexOf(current[key]));
    if (weaker && !operator) throw new Error('A model cannot lower declared task complexity or risk. Ask the operator to reassess with /flow-work, or keep the stronger floor.');
    if (JSON.stringify(next) !== JSON.stringify(current) && !operator && !(typeof reason === 'string' && reason.trim())) {
      throw new Error('Explain the evidence for a work reassessment in reason; uncertainty may decrease after investigation.');
    }
  }
  if (reason !== undefined && (typeof reason !== 'string' || !reason.trim() || reason.length > 1000)) {
    throw new Error('Work reassessment reason must be a non-empty string of at most 1000 characters.');
  }
  return { assessment: next, reason: reason ?? (operator ? 'Operator selected the work assessment.' : 'Coordinator classified the active task.') };
}

/**
 * Profiles listed here satisfy the assessment change rule only. A phase,
 * model, quota or explicit stage policy can still reject the selection.
 */
export function allowedWorkPresets(current) {
  const unchanged = [];
  const requiresReason = [];
  for (const work of Object.keys(WORK_PRESETS)) {
    try {
      assessWorkChange(current, { work });
      unchanged.push(work);
    } catch {
      try {
        assessWorkChange(current, { work, reason: 'A new task or evidence justifies this assessment.' });
        requiresReason.push(work);
      } catch {
        // A lower complexity/risk preset remains unavailable to the model.
      }
    }
  }
  return { unchanged, requiresReason };
}

/**
 * Every stage remains selectable; this is a requirements plan, not a task graph.
 * Its caller decides which stages the agreed task actually needs.
 */
export function deriveWorkPlan(input) {
  const assessment = normalizeWorkAssessment(input);
  const { type, complexity, risk, uncertainty } = assessment;
  const capabilities = unique(['code', 'tools', ...(assessment.requiredCapabilities ?? [])]);
  const stages = {};
  const rationale = [
    `Explicit assessment: ${type}; complexity ${complexity}, risk ${risk}, uncertainty ${uncertainty}.`,
    'Model suitability is checked before quota evidence, headroom and reset time; economy is only a tie-break.',
  ];
  const standardPlan = ['diagnosis', 'design'].includes(type);
  const standardVerification = ['diagnosis', 'design'].includes(type);
  const initialFloors = {
    plan: standardPlan ? 'standard' : 'economy',
    research: type === 'routine' ? 'economy' : 'standard',
    routine: 'economy',
    implement: type === 'routine' ? 'economy' : 'standard',
    verify: standardVerification ? 'standard' : 'economy',
    review: 'strong',
    escalate: 'strong',
  };
  for (const [stage, floor] of Object.entries(initialFloors)) {
    stages[stage] = {
      minTier: floor, maxTier: floor === 'strong' ? 'strong' : 'standard',
      requiredCapabilities: [...capabilities],
      ...(assessment.minContextTokens !== undefined ? { minContextTokens: assessment.minContextTokens } : {}),
      rationale: [stage === 'review'
        ? 'Independent review uses a strong model and must exclude all known physical author models.'
        : stage === 'escalate' ? 'A stalled approach is reassessed by a strong model.'
          : `${type} work starts ${stage} at ${floor}; ordinary work does not consume strong models.`],
    };
  }
  function raise(names, tier, reason) {
    for (const stage of names) {
      const definition = stages[stage];
      definition.minTier = higher(definition.minTier, tier);
      definition.maxTier = higher(definition.maxTier, definition.minTier);
      definition.rationale.push(reason);
    }
  }
  if (complexity === 'medium') {
    raise(['plan', 'research', 'routine', 'implement'], 'standard', 'Medium complexity requires at least standard reasoning for decisions and changes.');
  } else if (complexity === 'high') {
    raise(['plan', 'routine', 'implement'], 'strong', 'High complexity requires strong reasoning; choosing routine does not lower the change floor.');
    raise(['research', 'verify'], 'standard', 'Complex work requires at least standard research and verification.');
  }
  if (risk === 'medium') {
    raise(['plan', 'routine', 'implement', 'verify'], 'standard', 'Material risk requires a standard floor and independent strong review.');
  } else if (risk === 'high') {
    raise(['plan', 'routine', 'implement'], 'strong', 'High risk requires a strong decision and change floor that scarce quota cannot lower.');
    raise(['research', 'verify'], 'standard', 'High-risk work requires at least standard research and verification.');
    stages.verify.maxTier = 'strong';
  }
  if (uncertainty === 'medium') {
    raise(['plan', 'research', 'routine', 'implement'], 'standard', 'Unresolved uncertainty requires at least standard reasoning before changes.');
  } else if (uncertainty === 'high') {
    raise(['plan', 'research', 'routine', 'implement'], 'strong', 'High uncertainty requires strong investigation; cheap changes require an explicit reassessment or a separately scoped safe task.');
    raise(['verify'], 'standard', 'Verification must examine the unresolved assumptions.');
  }
  const uncertainChange = uncertainty === 'high' && ['routine', 'implementation', 'diagnosis'].includes(type);
  const reviewRequired = risk !== 'low' || complexity === 'high' || uncertainChange;
  rationale.push(reviewRequired
    ? 'A substantial, risky or unresolved change requires independent strong review before completion.'
    : 'Independent review is optional for this explicitly small, low-risk assessment; project rules may still require it.');
  return {
    schemaVersion: 1, assessment, stages, reviewRequired, rationale,
    reserve: {
      mode: 'qualitative', protectedTier: 'strong', forStages: ['review', 'escalate'], quantity: null,
      guidance: 'Cap ordinary stages at standard to preserve strong resources for demanding work, review and escalation. This does not reserve a physical reviewer: an independent physical model must also stay outside every writing fallback chain. No quota quantity or percentage is reserved or guaranteed, including when writer and reviewer share a pool.',
    },
    scarcity: {
      action: 'continue-independent-simple-work-or-wait',
      preserveQualityFloor: true,
      guidance: 'If no suitable model is available, continue only a separately assessed independent simple task that does not depend on the blocked decision; otherwise wait. Unknown quota remains unknown and a reset requires fresh evidence.',
    },
    escalation: {
      afterMeaningfulFailures: 2, stage: 'escalate', automatic: true,
      guidance: 'Automatically escalate after two confirmed failures of the same check following distinct code changes. Explicitly escalate other substantive stalls. Tool errors, cancellation, authentication and quota exhaustion are not a count of failed engineering attempts.',
    },
  };
}

// A cold discussion can carry requirements from both a checkpoint and the
// current launch. Work type also affects floors and review, even for equal
// complexity/risk/uncertainty. Keep the stricter type when one covers both.
export function mergeDiscussionAssessment(saved, launch) {
  const next = normalizeWorkAssessment(launch);
  if (!saved) return next;
  const prior = normalizeWorkAssessment(saved);
  let raisedByPrior = false;
  for (const key of ['complexity', 'risk', 'uncertainty']) {
    if (WORK_LEVELS.indexOf(prior[key]) > WORK_LEVELS.indexOf(next[key])) {
      next[key] = prior[key];
      raisedByPrior = true;
    }
  }
  if (prior.minContextTokens) next.minContextTokens = Math.max(next.minContextTokens ?? 0, prior.minContextTokens);
  if (prior.requiredCapabilities) next.requiredCapabilities = unique([...prior.requiredCapabilities, ...(next.requiredCapabilities ?? [])]);
  if (prior.type === next.type) return next;

  const restored = { ...next, type: prior.type };
  const covers = (plan, other) => (!other.reviewRequired || plan.reviewRequired)
    && Object.entries(other.stages).every(([stage, { minTier }]) => higher(plan.stages[stage].minTier, minTier) === plan.stages[stage].minTier);
  const launchPlan = deriveWorkPlan(next);
  const savedPlan = deriveWorkPlan(restored);
  if (raisedByPrior && covers(savedPlan, launchPlan)) return restored;
  if (covers(launchPlan, savedPlan)) return next;
  if (covers(savedPlan, launchPlan)) return restored;
  throw new Error('Conflicting discussion requirements. Reconcile the launch assessment and saved work type.');
}

// Only an unclassified discussion gets the lighter default. An existing task
// without an assessment still uses the conservative stage-only policy.
export function buildStageRequest(config, stage, { intake = false, assessment } = {}, overrides = {}) {
  if (assessment !== undefined) return buildWorkRequest(config, stage, assessment, overrides);
  if (!intake || stage !== 'plan' || config.stages?.plan) return buildRequest(config, stage, overrides);
  const plan = { ...DEFAULT_STAGES.plan, minTier: 'standard' };
  return { ...buildRequest({ stages: { plan } }, stage, overrides), fallbackTier: 'strong' };
}

/**
 * Task floors are mandatory. Explicit user floors and caps are also mandatory;
 * only the ordinary-stage default cap may rise to meet a user's stronger floor.
 * Legacy buildRequest callers keep their original stage-only policy.
 */
export function buildWorkRequest(config, stage, input, overrides = {}) {
  const plan = deriveWorkPlan(input);
  if (!Object.hasOwn(DEFAULT_STAGES, stage)) throw new Error(`Unknown stage: ${stage}`);
  if (!object(overrides)) throw new Error('Work request overrides must be an object');
  const task = plan.stages[stage];
  const configured = config.stages?.[stage];
  // Reuse stage validation and immutable capabilities/context floors instead of
  // introducing a second shape for user policy or router requests.
  const user = configured ? buildRequest(config, stage) : undefined;
  const minTier = higher(task.minTier, user?.minTier ?? task.minTier);
  const preferredCap = higher(task.maxTier, minTier);
  const maxTier = lower(preferredCap, user?.maxTier ?? 'strong');
  if (TIERS.indexOf(minTier) > TIERS.indexOf(maxTier)) {
    throw new Error(`Work ${stage} requires ${minTier}, but its configured cap is ${maxTier}; change the explicit policy or reassess the task, never silently lower its quality floor`);
  }
  if (Object.hasOwn(overrides, 'maxTier') &&
    (!TIERS.includes(overrides.maxTier) || TIERS.indexOf(overrides.maxTier) > TIERS.indexOf(maxTier))) {
    throw new Error(`Cannot remove or raise the work ${stage} tier cap of ${maxTier}; use an explicit policy or escalation`);
  }
  const context = Math.max(task.minContextTokens ?? 0, user?.minContextTokens ?? 0);
  const definition = {
    minTier, maxTier,
    requiredCapabilities: unique([...task.requiredCapabilities, ...(user?.requiredCapabilities ?? [])]),
    ...(context ? { minContextTokens: context } : {}),
  };
  const request = buildRequest({ stages: { [stage]: definition } }, stage, overrides);
  request.preferEconomy = true;
  return request;
}

/**
 * Preserve one eligible physical reviewer outside the entire native writing
 * fallback chain. Inputs must be router decisions from the same authenticated,
 * subscription-filtered catalog. The capability decision may ignore quota, but
 * must retain every other review requirement and author exclusion.
 *
 * This reserves authorship independence only. Shared pools, future availability
 * and unknown quota prevent any promise of remaining review capacity.
 */
export function reserveIndependentReviewer({
  writeDecision, reviewDecision, reviewCapabilityDecision,
  authorPhysicalModels = [], authorProvenanceUnknown = false,
} = {}) {
  const decisions = [writeDecision, reviewDecision, ...(reviewCapabilityDecision === undefined ? [] : [reviewCapabilityDecision])];
  const valid = decision => object(decision) && ['selected', 'waiting', 'blocked'].includes(decision.status)
    && Array.isArray(decision.candidates) && (decision.rejected === undefined || Array.isArray(decision.rejected));
  const fail = (reason, status = 'blocked', source = writeDecision) => ({
    status,
    writeDecision: { ...(object(source) ? structuredClone(source) : {}), status, selected: null, candidates: [],
      rejected: Array.isArray(source?.rejected) ? structuredClone(source.rejected) : [], reason,
      ...restrictedStrategy(source, []) },
    reviewReserve: null, excludedWriteCandidates: [], reason,
  });
  if (decisions.some(decision => !valid(decision))) return fail('Independent review reservation needs valid routing decisions.');
  if (!strings(authorPhysicalModels) || typeof authorProvenanceUnknown !== 'boolean') {
    return fail('Independent review reservation needs explicit physical author identities.');
  }
  if (authorProvenanceUnknown) return fail('Author physical model identity is unknown; an independent reviewer cannot be reserved.');
  if (writeDecision.status !== 'selected') return fail(writeDecision.reason ?? 'The writing stage is unavailable.', writeDecision.status);
  const identity = candidate => typeof candidate?.model?.physicalModel === 'string' && candidate.model.physicalModel.trim()
    ? candidate.model.physicalModel : undefined;
  const authors = new Set(authorPhysicalModels);
  const writers = writeDecision.candidates.filter(candidate => identity(candidate));
  const reviewers = decision => decision?.status === 'selected'
    ? decision.candidates.filter(candidate => identity(candidate) && !authors.has(identity(candidate))) : [];
  const findPair = candidates => {
    for (const writer of writers) {
      const reviewer = candidates.find(candidate => identity(candidate) !== identity(writer));
      if (reviewer) return { writer, reviewer };
    }
    return undefined;
  };
  const livePair = findPair(reviewers(reviewDecision));
  const pair = livePair ?? findPair(reviewers(reviewCapabilityDecision));
  if (!pair) {
    const denied = fail('No structurally independent writer/reviewer pair has known physical identities; configure another suitable subscription model or revise the explicit work plan.');
    // A selected writer would consume the only independent reviewer. Missing
    // provenance, capability, auth and quota failures are different outcomes.
    if (writers.length === writeDecision.candidates.length && writers.length && reviewers(reviewDecision).length) {
      denied.writeDecision.code = 'reviewer-conflict';
    }
    return denied;
  }
  const reserved = identity(pair.reviewer);
  const retained = [];
  const excludedWriteCandidates = [];
  for (const candidate of writeDecision.candidates) {
    const physicalModel = identity(candidate);
    if (!physicalModel || physicalModel === reserved) {
      excludedWriteCandidates.push({ modelId: candidate.model?.id ?? '<invalid-model>', reasons: [physicalModel
        ? `Physical model ${reserved} is reserved for independent review and excluded from every writing fallback.`
        : 'Physical model identity is unknown; writing cannot preserve independent review provenance.'] });
    } else retained.push(structuredClone(candidate));
  }
  const availability = livePair ? 'selected' : reviewDecision.status === 'selected' ? 'waiting' : reviewDecision.status;
  const reviewReserve = {
    modelId: pair.reviewer.model.id, physicalModel: reserved,
    quotaStatus: livePair ? pair.reviewer.quotaStatus ?? 'unknown' : 'unknown', availability,
    liveReviewStatus: reviewDecision.status,
    scope: 'author-exclusion', capacityReserved: false,
    sharesPoolWithWriters: retained.some(candidate => candidate.model.poolId === pair.reviewer.model.poolId),
  };
  const reason = livePair
    ? 'A suitable independent physical reviewer is excluded from the writing fallback; quota capacity is not reserved.'
    : 'A suitable independent physical reviewer is excluded from the writing fallback, but its quota availability is unconfirmed; review must wait or refresh evidence when required.';
  return {
    status: 'selected',
    writeDecision: {
      ...structuredClone(writeDecision), status: 'selected', selected: retained[0].model, candidates: retained,
      rejected: [...structuredClone(writeDecision.rejected ?? []), ...structuredClone(excludedWriteCandidates)],
      reason: `${writeDecision.reason ?? 'Selected a capable writing model.'} ${reason}`,
      ...restrictedStrategy(writeDecision, retained),
    },
    reviewReserve, excludedWriteCandidates, reason,
  };
}
