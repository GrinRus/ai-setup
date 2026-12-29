import { rankEligible } from './routing-strategy.mjs';

const readOnly = new Set(['read', 'grep', 'glob', 'ls', 'find']);
const control = new Set(['task', 'flow_stage', 'flow_task']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validTools = tools => Array.isArray(tools) && tools.every(name =>
  typeof name === 'string' && /^[a-z][a-z0-9_-]*$/u.test(name) && !control.has(name));

function validProfile(item, ids) {
  return object(item) && Object.keys(item).every(k =>
    ['kind', 'model', 'tools', 'write', 'minContextTokens', 'requiredCapabilities'].includes(k))
    && ['lookup', 'analysis', 'change'].includes(item.kind)
    && (item.model === undefined || ids.has(item.model))
    && validTools(item.tools) && typeof item.write === 'boolean'
    && (item.write || item.tools.every(tool => readOnly.has(tool)))
    && (item.minContextTokens === undefined || Number.isSafeInteger(item.minContextTokens) && item.minContextTokens > 0)
    && (item.requiredCapabilities === undefined || Array.isArray(item.requiredCapabilities)
      && item.requiredCapabilities.every(c => typeof c === 'string' && c.trim()));
}

export function validateWorkerPolicy({ singleTaskBatch: batch, workerProfiles: profiles }, ids) {
  if (batch !== undefined) {
    // Preserve the original indexed tools and explicitly pinned item formats.
    const valid = item => validTools(item) || object(item) && ids.has(item.model) && validTools(item.tools)
      && Object.keys(item).every(k => k === 'model' || k === 'tools') || validProfile(item, ids);
    if (!Array.isArray(batch) || !batch.length || !batch.every(valid)) throw new Error('Invalid singleTaskBatch item or tool limits.');
  }
  if (profiles === undefined) return;
  if (batch !== undefined || !object(profiles) || !Object.keys(profiles).length
    || Object.entries(profiles).some(([key, item]) => !/^[A-Za-z][A-Za-z0-9]{0,47}$/u.test(key) || !validProfile(item, ids))) {
    throw new Error('workerProfiles needs named work requirements, tool and write limits, and no singleTaskBatch.');
  }
}

// OMP's spawn event has a tool call ID and index but does not carry the
// validated task input. Capture the selected profile before the native call.
// Do not guess from agent labels, model-generated prose or lifecycle order.
export function bindWorkerProfiles(profiles, input) {
  const items = input?.tasks ?? [input];
  if (!Array.isArray(items) || !items.length) throw new Error('Missing native task items.');
  return items.map(item => {
    const name = typeof item?.name === 'string' ? item.name.split('-', 1)[0] : '';
    if (!Object.hasOwn(profiles, name)) throw new Error('Task name must start with an allowed worker profile.');
    const profile = profiles[name];
    const tools = item.tools === undefined ? profile.tools : item.tools;
    if (!validTools(tools) || tools.some(tool => !profile.tools.includes(tool))) {
      throw new Error('Requested tools exceed the selected worker profile.');
    }
    if (item.model !== undefined && (typeof item.model !== 'string' || !item.model.trim() ||
      profile.model !== undefined && item.model !== profile.model)) {
      throw new Error('Requested model conflicts with the worker profile.');
    }
    return { ...profile, tools: [...tools], ...(item.model !== undefined ? { model: item.model } : {}) };
  });
}

// Never introduce a model that the parent did not already admit, including
// the reviewer excluded from a native writer chain. Recheck requirements when
// the native child restores its session and before every provider request.
export function workerRequest(request, spec) {
  if (!spec?.kind) return request;
  const minContextTokens = Math.max(request.minContextTokens ?? 0, spec.minContextTokens ?? 0);
  return { ...request, kind: spec.kind,
    requiredCapabilities: [...new Set([...(request.requiredCapabilities ?? []), ...(spec.requiredCapabilities ?? [])])],
    ...(minContextTokens ? { minContextTokens } : {}) };
}

export function assignWorker(evaluation, item, admission) {
  const spec = Array.isArray(item) ? { tools: item } : item;
  const { config, decision, request, requestedStage } = evaluation;
  const constrained = Boolean(spec?.kind || config.routing.strategy);
  if (constrained && (!admission || admission.stage !== requestedStage)) {
    return { block: true, reason: 'Missing parent admission for this phase.' };
  }
  const writes = spec?.write === true || spec?.tools?.some(name => !readOnly.has(name));
  if (spec?.kind && writes && (requestedStage === 'review' || evaluation.mutatingToolsBlocked || admission.mutatingToolsBlocked)) {
    return { block: true, reason: 'This phase cannot delegate potentially mutating tools.' };
  }
  const { samePhase, previousModelId, ...needs } = workerRequest(request, spec);
  const options = decision.candidates.filter(({ model }) =>
    (!constrained || admission.modelIds.includes(model.id))
    && (!spec?.model || model.id === spec.model)
    && (!needs.minContextTokens || model.contextTokens >= needs.minContextTokens)
    && needs.requiredCapabilities.every(capability => model.capabilities.includes(capability)));
  if (!options.length) return { block: true, reason: 'The configured worker model is not eligible for this assignment.' };
  const order = decision.strategy?.baseline;
  if (order) options.sort((a, b) => order.indexOf(a.model.id) - order.indexOf(b.model.id));
  const policy = config.routing.strategy ?? (spec?.kind ? { name: 'baseline' } : undefined);
  const { candidates, strategy } = rankEligible(options, needs, policy);
  return { models: candidates.map(c => c.model.id), candidates, strategy, writes,
    ...(spec?.kind ? { requirements: structuredClone(spec) } : {}),
    ...(spec?.tools ? { allowedTools: [...spec.tools] } : {}) };
}
