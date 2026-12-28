import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { usageBindingError } from './usage.mjs';
import { requestMode } from './request-policy.mjs';

const tiers = ['economy', 'standard', 'strong'];
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requiredString = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label} must be a non-empty string`);
};

export const DEFAULT_STAGES = {
  plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] },
  research: { minTier: 'standard', maxTier: 'standard', requiredCapabilities: ['code', 'tools'] },
  routine: { minTier: 'economy', maxTier: 'economy', requiredCapabilities: ['code', 'tools'] },
  implement: { minTier: 'standard', maxTier: 'standard', requiredCapabilities: ['code', 'tools'] },
  verify: { minTier: 'economy', maxTier: 'standard', requiredCapabilities: ['code', 'tools'] },
  review: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] },
  escalate: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] },
};

export function validateConfig(input) {
  if (!isObject(input) || input.schemaVersion !== 1) throw new Error('Config schemaVersion must be 1');
  if (!Array.isArray(input.models)) throw new Error('Config models must be an array');
  for (const key of ['routing', 'stages', 'omp']) {
    if (input[key] !== undefined && !isObject(input[key])) throw new Error(`Config ${key} must be an object`);
  }
  const config = structuredClone(input);
  const ids = new Set();
  const pools = new Map();
  for (const model of config.models) {
    if (!isObject(model)) throw new Error('Each configured model must be an object');
    for (const key of ['id', 'provider', 'modelId', 'accountId', 'poolId', 'tier']) {
      requiredString(model[key], `Model ${key}`);
    }
    if (model.id !== `${model.provider}/${model.modelId}`) throw new Error(`Model ${model.id}: id must equal provider/modelId`);
    if (ids.has(model.id)) throw new Error(`Duplicate model id: ${model.id}`);
    ids.add(model.id);
    if (!tiers.includes(model.tier)) throw new Error(`Unknown tier for ${model.id}`);
    if (model.billing !== 'subscription') throw new Error(`Only subscription resources are allowed: ${model.id}`);
    if (typeof model.enabled !== 'boolean') throw new Error(`Model ${model.id} needs explicit enabled: true or false`);
    if (!Array.isArray(model.capabilities) || model.capabilities.some(x => typeof x !== 'string' || !x.trim())) {
      throw new Error(`Model ${model.id} needs a capabilities array`);
    }
    if (model.contextTokens !== undefined && (!Number.isSafeInteger(model.contextTokens) || model.contextTokens <= 0)) {
      throw new Error(`Model ${model.id}: contextTokens must be a positive integer`);
    }
    if (model.physicalModel !== undefined) requiredString(model.physicalModel, `Model ${model.id} physicalModel`);
    const identity = `${model.provider}\0${model.accountId}`;
    if (pools.has(model.poolId) && pools.get(model.poolId) !== identity) {
      throw new Error(`Pool ${model.poolId} mixes provider/account identities`);
    }
    pools.set(model.poolId, identity);
  }
  // Keep explicit policy separate from defaults. Task-aware planning can then
  // distinguish a user's quality floor from the legacy stage recommendation.
  config.stages = config.stages ?? {};
  for (const [name, stage] of Object.entries(config.stages)) {
    if (!Object.hasOwn(DEFAULT_STAGES, name)) throw new Error(`Unsupported stage: ${name}`);
    if (!/^[a-z][a-z0-9_-]*$/.test(name) || !isObject(stage)) throw new Error(`Invalid stage: ${name}`);
    if (!tiers.includes(stage.minTier) || (stage.maxTier !== undefined && !tiers.includes(stage.maxTier))) throw new Error(`Invalid tier in stage ${name}`);
    if (stage.maxTier !== undefined && tiers.indexOf(stage.maxTier) < tiers.indexOf(stage.minTier)) throw new Error(`Invalid tier range in stage ${name}`);
    if (!Array.isArray(stage.requiredCapabilities) || stage.requiredCapabilities.some(x => typeof x !== 'string' || !x.trim())) {
      throw new Error(`Stage ${name} needs requiredCapabilities`);
    }
    if (stage.minContextTokens !== undefined && (!Number.isSafeInteger(stage.minContextTokens) || stage.minContextTokens <= 0)) {
      throw new Error(`Stage ${name}: minContextTokens must be a positive integer`);
    }
  }
  config.routing = { maxQuotaAgeMs: 300_000, allowUnknown: true, ...config.routing };
  if (!Number.isFinite(config.routing.maxQuotaAgeMs) || config.routing.maxQuotaAgeMs < 0) throw new Error('maxQuotaAgeMs must be non-negative');
  if (typeof config.routing.allowUnknown !== 'boolean') throw new Error('allowUnknown must be a boolean');
  const capacity = config.routing.maxConcurrentRequestsPerPool;
  if (capacity !== undefined && (!Number.isSafeInteger(capacity) || capacity < 1)) {
    throw new Error('maxConcurrentRequestsPerPool must be a positive integer');
  }
  config.omp = { fallbackOn: 'any', trustedExtensions: [], ...config.omp };
  requestMode(config.omp);
  if (!['any', 'usage-limit', 'except-usage-limit'].includes(config.omp.fallbackOn)) throw new Error('Invalid native fallbackOn policy');
  if (config.omp.waitForUsageReset !== undefined && typeof config.omp.waitForUsageReset !== 'boolean') throw new Error('waitForUsageReset must be a boolean');
  // An optional one-shot delegation contract, indexed like the native task
  // batch. An empty tool list means a text-only answer for that item.
  // An optional model can only narrow the phase's eligible candidates.
  const batch = config.omp.singleTaskBatch;
  if (batch !== undefined && (!Array.isArray(batch) || !batch.length || batch.some(item => {
    if (isObject(item) && (!ids.has(item.model) || Object.keys(item).some(key => !['model', 'tools'].includes(key)))) return true;
    const tools = isObject(item) ? item.tools : item;
    return !Array.isArray(tools) || tools.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9_-]*$/u.test(name) ||
      ['task', 'flow_stage', 'flow_task'].includes(name));
  }))) {
    throw new Error('singleTaskBatch requires a tool list or { model, tools } with a configured model id for each worker, without delegation or flow controls');
  }
  if (!Array.isArray(config.omp.trustedExtensions) || config.omp.trustedExtensions.some(value =>
    typeof value !== 'string' || !value.trim() || !isAbsolute(value))) throw new Error('trustedExtensions must contain absolute file paths');
  if (config.omp.usageBindings !== undefined) {
    if (!Array.isArray(config.omp.usageBindings)) throw new Error('OMP usage bindings must be an array');
    const boundPools = new Set();
    for (const binding of config.omp.usageBindings) {
      const error = usageBindingError(binding, config.models.filter(model => model.poolId === binding?.poolId));
      if (error) throw new Error(`Invalid OMP usage binding: ${error}`);
      if (boundPools.has(binding.poolId)) throw new Error('OMP usage bindings must identify each pool only once');
      boundPools.add(binding.poolId);
    }
  }
  delete config.revision;
  config.revision = createHash('sha256').update(JSON.stringify(config)).digest('hex');
  return config;
}

export async function loadConfig(filePath = process.env.AI_SETUP_CONFIG) {
  if (!filePath) throw new Error('Set AI_SETUP_CONFIG to your local profile; start with config/profile.example.json');
  return validateConfig(JSON.parse(await readFile(filePath, 'utf8')));
}

export function buildRequest(config, stage, overrides = {}) {
  if (!Object.hasOwn(DEFAULT_STAGES, stage)) throw new Error(`Unknown stage: ${stage}`);
  const definition = config.stages?.[stage] ?? DEFAULT_STAGES[stage];
  if (!isObject(overrides)) throw new Error('Stage overrides must be an object');
  const request = { ...structuredClone(definition), ...overrides, stage };
  if (!tiers.includes(request.minTier) || (request.maxTier !== undefined && !tiers.includes(request.maxTier))) throw new Error('Invalid requested tier');
  if (tiers.indexOf(request.minTier) < tiers.indexOf(definition.minTier)) throw new Error(`Cannot lower the quality floor of ${stage}`);
  if (overrides.requiredCapabilities !== undefined && (!Array.isArray(overrides.requiredCapabilities) || overrides.requiredCapabilities.some(x => typeof x !== 'string' || !x.trim()))) {
    throw new Error('Requested capabilities must be an array of non-empty strings');
  }
  if (request.minContextTokens !== undefined && (!Number.isSafeInteger(request.minContextTokens) || request.minContextTokens <= 0)) {
    throw new Error('Requested minContextTokens must be a positive integer');
  }
  if (definition.minContextTokens !== undefined && (request.minContextTokens === undefined || request.minContextTokens < definition.minContextTokens)) {
    throw new Error(`Cannot lower the context floor of ${stage}`);
  }
  // A stage can demand extra tools; it cannot silently discard its base capabilities.
  request.requiredCapabilities = [...new Set([...definition.requiredCapabilities, ...(overrides.requiredCapabilities ?? [])])];
  if (request.maxTier !== undefined && tiers.indexOf(request.maxTier) < tiers.indexOf(request.minTier)) throw new Error('Invalid requested tier range; use escalate for a stronger model');
  return request;
}
