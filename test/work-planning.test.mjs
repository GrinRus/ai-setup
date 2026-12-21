import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, buildRequest } from '../src/config.mjs';
import { selectModel } from '../src/routing.mjs';
import { assessWorkChange, allowedWorkPresets, normalizeWorkAssessment, deriveWorkPlan, buildWorkRequest, mergeDiscussionAssessment,
  reserveIndependentReviewer, WORK_LEVELS, WORK_PRESETS, WORK_TYPES } from '../src/work-planning.mjs';

const config = extra => validateConfig({ schemaVersion: 1, models: [], ...extra });
const simple = extra => ({ type: 'implementation', complexity: 'low', risk: 'low', uncertainty: 'low', ...extra });
const model = (id, tier, extra = {}) => ({
  id: `test/${id}`, provider: 'test', modelId: id, accountId: 'fixture', poolId: `pool-${id}`,
  tier, enabled: true, billing: 'subscription', capabilities: ['code', 'tools'], physicalModel: id,
  ...extra,
});

test('work presets are explicit assessments; missing or misspelled risk never means low risk', () => {
  for (const [name, expected] of Object.entries(WORK_PRESETS)) {
    const assessment = normalizeWorkAssessment(name);
    assert.deepEqual(assessment, expected);
    assert.notEqual(assessment, expected);
    assert.deepEqual(normalizeWorkAssessment(assessment), assessment);
  }
  for (const input of [undefined, null, [], '', 'fast', {}, simple({ risk: undefined }), simple({ uncertainty: 'unknown' }),
    { ...simple(), riskLevel: 'high' }, simple({ complexity: 'easy' })]) {
    assert.throws(() => normalizeWorkAssessment(input));
  }
  for (const input of [simple({ requiredCapabilities: 'code' }), simple({ requiredCapabilities: [''] }),
    simple({ minContextTokens: 0 }), simple({ minContextTokens: 3.5 })]) {
    assert.throws(() => normalizeWorkAssessment(input));
  }
});

test('preset guidance and the actual reassessment rule agree for every level and retain explicit requirements', () => {
  const assessments = [undefined, ...WORK_TYPES.flatMap(type => WORK_LEVELS.flatMap(complexity =>
    WORK_LEVELS.flatMap(risk => WORK_LEVELS.map(uncertainty =>
      normalizeWorkAssessment({ type, complexity, risk, uncertainty, requiredCapabilities: ['vision'], minContextTokens: 64000 })))))];
  for (const current of assessments) {
    const snapshot = structuredClone(current);
    const { unchanged, requiresReason } = allowedWorkPresets(current);
    assert.equal(new Set([...unchanged, ...requiresReason]).size, unchanged.length + requiresReason.length);
    for (const preset of Object.keys(WORK_PRESETS)) {
      let accepted, acceptedWithoutReason;
      try { accepted = assessWorkChange(current, { work: preset, reason: 'Evidence supports the assignment.' }).assessment; }
      catch { /* The same restriction must make the preset absent from the hint. */ }
      try { assessWorkChange(current, { work: preset }); acceptedWithoutReason = true; }
      catch { acceptedWithoutReason = false; }
      assert.equal(unchanged.includes(preset), acceptedWithoutReason, `${JSON.stringify(current)} / ${preset}`);
      assert.equal(unchanged.includes(preset) || requiresReason.includes(preset), Boolean(accepted),
        `${JSON.stringify(current)} / ${preset}`);
      if (accepted && current) {
        assert.deepEqual(accepted.requiredCapabilities, ['vision']);
        assert.equal(accepted.minContextTokens, 64000);
        assert.ok(WORK_LEVELS.indexOf(accepted.complexity) >= WORK_LEVELS.indexOf(current.complexity));
        assert.ok(WORK_LEVELS.indexOf(accepted.risk) >= WORK_LEVELS.indexOf(current.risk));
      }
    }
    assert.deepEqual(current, snapshot);
  }
  const feature = normalizeWorkAssessment('feature');
  assert.deepEqual(allowedWorkPresets(feature), {
    unchanged: ['feature'], requiresReason: ['investigate', 'design', 'high-risk'],
  });
  assert.throws(() => assessWorkChange(feature, { work: 'quick', reason: 'Save quota.' }), /cannot lower/);
  assert.throws(() => assessWorkChange(feature, { work: 'design' }), /evidence/);
  assert.equal(assessWorkChange(feature, { work: 'quick', operator: true }).assessment.risk, 'low');
  const uncertain = { ...feature, uncertainty: 'high' };
  assert.equal(assessWorkChange(uncertain, { work: 'feature', reason: 'The cause is now known.' }).assessment.uncertainty, 'low');
});

test('cold discussion merge preserves every stage floor and review across all pairs of work types and levels', () => {
  assert.deepEqual(mergeDiscussionAssessment('high-risk', 'quick'), WORK_PRESETS['high-risk']);
  assert.deepEqual(mergeDiscussionAssessment('quick', 'high-risk'), WORK_PRESETS['high-risk']);
  const tiers = ['economy', 'standard', 'strong'];
  const plans = WORK_LEVELS.flatMap(risk => WORK_LEVELS.flatMap(complexity => WORK_LEVELS.flatMap(uncertainty =>
    WORK_TYPES.map(type => deriveWorkPlan({ type, complexity, risk, uncertainty })))));
  for (const prior of plans) for (const launch of plans) {
    const merged = deriveWorkPlan(mergeDiscussionAssessment(prior.assessment, launch.assessment));
    for (const input of [prior, launch]) {
      if (input.reviewRequired) assert.equal(merged.reviewRequired, true);
      for (const [name, stage] of Object.entries(input.stages)) {
        assert.ok(tiers.indexOf(merged.stages[name].minTier) >= tiers.indexOf(stage.minTier), name);
      }
    }
  }
});

test('task types distribute planning, implementation and verification instead of always using strong then standard', () => {
  const quick = deriveWorkPlan('quick');
  for (const stage of ['plan', 'research', 'routine', 'implement', 'verify']) {
    assert.equal(quick.stages[stage].minTier, 'economy', stage);
    assert.equal(quick.stages[stage].maxTier, 'standard', stage);
  }
  assert.equal(quick.reviewRequired, false);
  const smallFeature = deriveWorkPlan(simple());
  assert.equal(smallFeature.stages.plan.minTier, 'economy');
  assert.equal(smallFeature.stages.implement.minTier, 'standard');
  const diagnosis = deriveWorkPlan(simple({ type: 'diagnosis' }));
  assert.equal(diagnosis.stages.plan.minTier, 'standard');
  assert.equal(diagnosis.stages.verify.minTier, 'standard');
  const research = deriveWorkPlan(simple({ type: 'research' }));
  assert.equal(research.stages.plan.minTier, 'economy');
  assert.equal(research.stages.research.minTier, 'standard');
  const design = deriveWorkPlan('design');
  assert.equal(design.stages.plan.minTier, 'strong');
  assert.equal(design.stages.implement.minTier, 'strong');
  assert.equal(design.reviewRequired, true);
});

test('material risk demands standard changes and independent strong review', () => {
  const plan = deriveWorkPlan('feature');
  for (const stage of ['plan', 'routine', 'implement', 'verify']) {
    assert.equal(plan.stages[stage].minTier, 'standard', stage);
    assert.equal(plan.stages[stage].maxTier, 'standard', stage);
  }
  assert.equal(plan.reviewRequired, true);
  assert.equal(plan.stages.review.minTier, 'strong');
  assert.match(plan.stages.review.rationale.join(' '), /physical author/);
});

test('complexity, high risk and unresolved uncertainty cannot be bypassed through routine or overrides', () => {
  for (const assessment of [simple({ complexity: 'high' }), simple({ risk: 'high' }), simple({ uncertainty: 'high' })]) {
    const plan = deriveWorkPlan(assessment);
    assert.equal(plan.reviewRequired, true);
    for (const stage of ['plan', 'routine', 'implement']) {
      assert.equal(plan.stages[stage].minTier, 'strong', stage);
      assert.throws(() => buildWorkRequest(config(), stage, assessment, { minTier: 'economy' }), /quality floor/);
      assert.throws(() => buildWorkRequest(config(), stage, assessment, { maxTier: 'standard' }), /tier range/);
    }
  }
  const investigation = deriveWorkPlan('investigate');
  assert.equal(investigation.stages.research.minTier, 'strong');
  assert.equal(investigation.stages.implement.minTier, 'strong');
  assert.equal(deriveWorkPlan('quick').stages.implement.minTier, 'economy', 'a separately assessed safe task has its own floor');
  assert.equal(deriveWorkPlan(simple({ uncertainty: 'low' })).stages.implement.minTier, 'standard', 'resolved uncertainty requires explicit reassessment');
});

test('scarce or unknown quota cannot promote a cheap model into high-risk writing or its fallback', () => {
  const models = [model('cheap', 'economy'), model('ordinary', 'standard'), model('expert', 'strong')];
  const now = Date.parse('2026-11-30T12:00:00Z');
  const quotas = [{ poolId: 'pool-expert', source: 'fixture', observedAt: new Date(now).toISOString(),
    windows: [{ id: 'monthly', remainingFraction: 0, resetAt: new Date(now + 60_000).toISOString() }] }];
  for (const stage of ['routine', 'implement']) {
    const request = buildWorkRequest(config(), stage, 'high-risk');
    const waiting = selectModel({ models, quotas, request, now });
    assert.equal(waiting.status, 'waiting');
    assert.equal(waiting.selected, null);
    assert.deepEqual(waiting.candidates, []);
    assert.equal(waiting.retryAt, new Date(now + 60_000).toISOString());
    const uncertain = selectModel({ models, request, now });
    assert.deepEqual(uncertain.candidates.map(item => item.model.id), ['test/expert']);
    assert.equal(uncertain.candidates[0].quotaStatus, 'unknown');
    assert.equal(uncertain.candidates[0].remainingFraction, undefined);
  }
});

test('explicit user floors and caps survive task planning and conflicts fail visibly', () => {
  const strongPlan = config({ stages: { plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] } } });
  assert.equal(buildWorkRequest(strongPlan, 'plan', 'quick').minTier, 'strong');
  assert.equal(buildWorkRequest(strongPlan, 'plan', 'quick').maxTier, 'strong');
  const cheapCap = config({ stages: { implement: { minTier: 'economy', maxTier: 'economy', requiredCapabilities: ['code'] } } });
  assert.equal(buildWorkRequest(cheapCap, 'implement', 'quick').maxTier, 'economy');
  assert.throws(() => buildWorkRequest(cheapCap, 'implement', 'feature'), /requires standard.*configured cap is economy/);
  assert.throws(() => buildWorkRequest(cheapCap, 'implement', 'high-risk'), /requires strong.*configured cap is economy/);
  const cheapReview = config({ stages: { review: { minTier: 'economy', requiredCapabilities: ['code'] } } });
  assert.equal(buildWorkRequest(cheapReview, 'review', 'feature').minTier, 'strong');
  assert.throws(() => buildWorkRequest(config(), 'implement', 'quick', { maxTier: 'strong' }), /tier cap/);
  assert.throws(() => buildWorkRequest(config(), 'implement', 'quick', { maxTier: undefined }), /tier cap/);
  assert.throws(() => buildWorkRequest(config(), 'unknown', 'quick'), /Unknown stage/);
});

test('task and user capabilities and context are additive, immutable and cannot be weakened by an override', () => {
  const assessment = simple({ requiredCapabilities: ['vision', 'vision'], minContextTokens: 64_000 });
  const local = config({ stages: { implement: { minTier: 'standard', requiredCapabilities: ['repository'], minContextTokens: 128_000 } } });
  const originals = structuredClone({ assessment, local });
  const overrides = { requiredCapabilities: ['tests'], excludePhysicalModels: ['author'], previousModelId: 'test/previous', samePhase: true };
  const request = buildWorkRequest(local, 'implement', assessment, overrides);
  assert.deepEqual(request.requiredCapabilities, ['code', 'tools', 'vision', 'repository', 'tests']);
  assert.equal(request.minContextTokens, 128_000);
  assert.deepEqual(request.excludePhysicalModels, ['author']);
  assert.equal(request.previousModelId, 'test/previous');
  assert.equal(request.samePhase, true);
  assert.equal(request.preferEconomy, true);
  assert.deepEqual({ assessment, local }, originals);
  assert.throws(() => buildWorkRequest(local, 'implement', assessment, { minContextTokens: 64_000 }), /context floor/);
  assert.throws(() => buildWorkRequest(local, 'implement', assessment, { minContextTokens: undefined }), /context floor/);
  const noUser = buildWorkRequest(config(), 'implement', assessment);
  assert.equal(noUser.minContextTokens, 64_000);
  assert.deepEqual(noUser.requiredCapabilities, ['code', 'tools', 'vision']);
});

test('task-aware selection reserves strong tiers without inventing quota or changing legacy stage-only behavior', () => {
  const local = config();
  assert.equal(buildRequest(local, 'plan').minTier, 'strong');
  assert.equal(buildWorkRequest(local, 'plan', 'quick').minTier, 'economy');
  const models = [model('expert', 'strong'), model('ordinary', 'standard'), model('cheap', 'economy')];
  const result = selectModel({ models, request: buildWorkRequest(local, 'plan', 'quick') });
  assert.equal(result.selected.id, 'test/cheap');
  assert.deepEqual(result.candidates.map(item => item.model.id), ['test/cheap', 'test/ordinary']);
  assert.ok(result.candidates.every(item => item.quotaStatus === 'unknown'));
  const plan = deriveWorkPlan('quick');
  assert.equal(plan.reserve.mode, 'qualitative');
  assert.equal(plan.reserve.quantity, null);
  assert.match(plan.reserve.guidance, /does not reserve a physical reviewer/);
  assert.equal(plan.scarcity.preserveQualityFloor, true);
  assert.equal(plan.scarcity.action, 'continue-independent-simple-work-or-wait');
  assert.equal(plan.escalation.afterMeaningfulFailures, 2);
  assert.equal(plan.escalation.automatic, false);
  assert.equal(plan.escalation.stage, 'escalate');
});

function reserveFixture(models, extra = {}) {
  const now = Date.parse('2026-11-30T12:00:00Z');
  const reviewRequest = { minTier: 'strong', requiredCapabilities: ['code', 'tools'], excludePhysicalModels: extra.authors ?? [] };
  return {
    writeDecision: selectModel({ models, request: { minTier: 'standard' }, now }),
    reviewDecision: selectModel({ models, request: reviewRequest, quotas: extra.quotas ?? [], policy: extra.policy ?? {}, now }),
    reviewCapabilityDecision: selectModel({ models, request: reviewRequest, quotas: [], policy: { ...extra.policy, allowUnknown: true }, now }),
    authorPhysicalModels: extra.authors ?? [],
  };
}

test('independent review reservation excludes an entire physical family and unknown writer identities from native fallback', () => {
  const models = [model('a-writer', 'strong'), model('b-reviewer', 'strong', { physicalModel: 'review-family' }),
    model('c-review-alias', 'strong', { physicalModel: 'review-family' }), model('d-writer', 'strong'),
    model('e-unknown', 'strong', { physicalModel: undefined })];
  const input = reserveFixture(models);
  const original = structuredClone(input);
  const result = reserveIndependentReviewer(input);
  assert.equal(result.status, 'selected');
  assert.equal(result.writeDecision.selected.id, 'test/a-writer');
  assert.deepEqual(result.writeDecision.candidates.map(item => item.model.id), ['test/a-writer', 'test/d-writer']);
  assert.equal(result.reviewReserve.physicalModel, 'review-family');
  assert.equal(result.reviewReserve.availability, 'selected');
  assert.equal(result.reviewReserve.quotaStatus, 'unknown');
  assert.equal(result.reviewReserve.capacityReserved, false);
  assert.deepEqual(result.excludedWriteCandidates.map(item => item.modelId), ['test/b-reviewer', 'test/c-review-alias', 'test/e-unknown']);
  assert.match(result.writeDecision.rejected.find(item => item.modelId === 'test/c-review-alias').reasons.join(' '), /reserved for independent review/);
  assert.match(result.writeDecision.rejected.find(item => item.modelId === 'test/e-unknown').reasons.join(' '), /identity is unknown/);
  assert.deepEqual(input, original);
  result.writeDecision.candidates[0].model.id = 'mutated';
  assert.deepEqual(input, original);
});

test('a suitable reviewer may be reserved while quota is exhausted without blocking independent available writing', () => {
  const models = [model('writer', 'standard'), model('reviewer', 'strong')];
  const input = reserveFixture(models, { quotas: [{
    poolId: 'pool-reviewer', observedAt: '2026-11-30T12:00:00Z', source: 'fixture',
    windows: [{ id: 'monthly', remainingFraction: 0, resetAt: '2026-12-01T12:00:00Z' }],
  }] });
  assert.equal(input.reviewDecision.status, 'waiting');
  const result = reserveIndependentReviewer(input);
  assert.equal(result.status, 'selected');
  assert.equal(result.writeDecision.selected.id, 'test/writer');
  assert.equal(result.reviewReserve.physicalModel, 'reviewer');
  assert.equal(result.reviewReserve.availability, 'waiting');
  assert.equal(result.reviewReserve.quotaStatus, 'unknown');
  assert.equal(result.reviewReserve.capacityReserved, false);
  assert.deepEqual(result.writeDecision.candidates.map(item => item.model.id), ['test/writer']);
});

test('reviewer reservation also tolerates explicitly disallowed unknown review quota while exposing that limit', () => {
  const input = reserveFixture([model('writer', 'standard'), model('reviewer', 'strong')], { policy: { allowUnknown: false } });
  assert.equal(input.reviewDecision.status, 'waiting');
  const result = reserveIndependentReviewer(input);
  assert.equal(result.status, 'selected');
  assert.equal(result.reviewReserve.availability, 'waiting');
  assert.equal(result.reviewReserve.quotaStatus, 'unknown');
});

test('when the only currently available reviewer would also be the writer, a distinct capable family can wait', () => {
  const models = [model('a-writer', 'strong'), model('b-reviewer', 'strong')];
  const input = reserveFixture(models, { quotas: [{
    poolId: 'pool-b-reviewer', observedAt: '2026-11-30T12:00:00Z', source: 'fixture',
    windows: [{ id: 'monthly', remainingFraction: 0, resetAt: '2026-12-01T12:00:00Z' }],
  }] });
  // Use the same live quota evidence on writing too: only a-writer is usable.
  input.writeDecision = structuredClone(input.reviewDecision);
  assert.equal(input.reviewDecision.status, 'selected');
  const result = reserveIndependentReviewer(input);
  assert.equal(result.status, 'selected');
  assert.equal(result.writeDecision.selected.id, 'test/a-writer');
  assert.equal(result.reviewReserve.physicalModel, 'b-reviewer');
  assert.equal(result.reviewReserve.availability, 'waiting');
  assert.equal(result.reviewReserve.liveReviewStatus, 'selected');
});

test('one physical family, unknown authorship and exhausted writing cannot be disguised as independent review', () => {
  const oneFamily = reserveFixture([model('a', 'strong', { physicalModel: 'one' }), model('b', 'strong', { physicalModel: 'one' })]);
  const blocked = reserveIndependentReviewer(oneFamily);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.writeDecision.status, 'blocked');
  assert.equal(blocked.writeDecision.selected, null);
  assert.deepEqual(blocked.writeDecision.candidates, []);
  assert.match(blocked.reason, /No structurally independent/);
  const unknownAuthor = reserveIndependentReviewer({ ...reserveFixture([model('a', 'strong'), model('b', 'strong')]), authorProvenanceUnknown: true });
  assert.equal(unknownAuthor.status, 'blocked');
  assert.match(unknownAuthor.reason, /Author physical model identity is unknown/);
  const allAuthors = reserveIndependentReviewer(reserveFixture([model('a', 'strong'), model('b', 'strong')], { authors: ['a', 'b'] }));
  assert.equal(allAuthors.status, 'blocked');
  const unavailable = { status: 'waiting', selected: null, candidates: [], rejected: [], reason: 'Quota exhausted.', retryAt: '2026-12-01T12:00:00Z' };
  const waiting = reserveIndependentReviewer({ ...reserveFixture([model('a', 'strong'), model('b', 'strong')]), writeDecision: unavailable });
  assert.equal(waiting.status, 'waiting');
  assert.equal(waiting.writeDecision.retryAt, unavailable.retryAt);
  assert.deepEqual(waiting.writeDecision.candidates, []);
});

test('reserved physical independence does not claim separate quota when models share a subscription pool', () => {
  const result = reserveIndependentReviewer(reserveFixture([
    model('writer', 'standard', { poolId: 'shared' }), model('reviewer', 'strong', { poolId: 'shared' }),
  ]));
  assert.equal(result.status, 'selected');
  assert.equal(result.reviewReserve.sharesPoolWithWriters, true);
  assert.equal(result.reviewReserve.scope, 'author-exclusion');
  assert.equal(result.reviewReserve.capacityReserved, false);
});
