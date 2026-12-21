import test from 'node:test';
import assert from 'node:assert/strict';
import { validateConfig, buildRequest, DEFAULT_STAGES } from '../src/config.mjs';

const model = {
  id: 'test/model', provider: 'test', modelId: 'model', accountId: 'local', poolId: 'test-local',
  tier: 'standard', capabilities: ['code', 'tools'], billing: 'subscription', enabled: true,
};

test('profile defaults are explicit without inventing a catalog', () => {
  const config = validateConfig({ schemaVersion: 1, models: [] });
  assert.equal(config.models.length, 0);
  assert.deepEqual(config.stages, {});
  assert.equal(config.routing.allowUnknown, true);
  assert.equal(buildRequest(config, 'implement').maxTier, 'standard');
  assert.equal(buildRequest(config, 'escalate').minTier, 'strong');
  assert.equal(config.omp.fallbackOn, 'any');
  for (const stage of Object.keys(DEFAULT_STAGES)) {
    assert.deepEqual(buildRequest(config, stage), { ...DEFAULT_STAGES[stage], stage });
  }
});

test('normalized stage policy preserves explicit settings without materializing legacy defaults', () => {
  const stages = { research: { minTier: 'strong', requiredCapabilities: ['code'], minContextTokens: 64_000 } };
  const config = validateConfig({ schemaVersion: 1, models: [], stages });
  assert.deepEqual(config.stages, stages);
  assert.notEqual(config.stages, stages);
  assert.deepEqual(validateConfig(config), config);
  assert.deepEqual(buildRequest(config, 'research'), { ...stages.research, stage: 'research' });
  assert.deepEqual(buildRequest(config, 'plan'), { ...DEFAULT_STAGES.plan, stage: 'plan' });
  assert.throws(() => buildRequest(config, 'toString'), /Unknown stage/);
});

test('native runtime settings reject invalid shapes and fallback policies', () => {
  assert.throws(() => validateConfig({ schemaVersion: 1, models: [], omp: 'global' }), /must be an object/);
  assert.throws(() => validateConfig({ schemaVersion: 1, models: [], omp: { fallbackOn: 'whatever' } }), /fallbackOn/);
  assert.throws(() => validateConfig({ schemaVersion: 1, models: [], omp: { waitForUsageReset: 'yes' } }), /boolean/);
  const withBatch = singleTaskBatch => validateConfig({ schemaVersion: 1, models: [], omp: { singleTaskBatch } });
  assert.deepEqual(withBatch([['read'], []]).omp.singleTaskBatch, [['read'], []]);
  for (const invalid of [true, [], [null], ['read'], [['task']], [['flow_stage']], [['flow_task']], [['']]]) {
    assert.throws(() => withBatch(invalid), /singleTaskBatch/);
  }
});

test('a pinned task item needs a configured model and the usual explicit tool limits', () => {
  const withItem = item => validateConfig({ schemaVersion: 1, models: [model], omp: { singleTaskBatch: [['read'], item] } });
  const item = { model: model.id, tools: [] };
  assert.deepEqual(withItem(item).omp.singleTaskBatch[1], item);
  for (const invalid of [{ model: model.id }, { tools: [] }, { ...item, model: 'test/other' },
    { ...item, tools: ['task'] }, { ...item, fallback: true }]) assert.throws(() => withItem(invalid), /singleTaskBatch/);
});

test('unsupported stages fail before CLI or host startup while the seven known stages remain configurable', () => {
  assert.throws(() => validateConfig({ schemaVersion: 1, models: [], stages: {
    architecture: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] },
  } }), /Unsupported stage/);
  const config = validateConfig({ schemaVersion: 1, models: [], stages: {
    research: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] },
  } });
  assert.equal(buildRequest(config, 'research').minTier, 'strong');
});

test('extra trusted extensions use only explicit absolute paths in the local profile', () => {
  for (const value of ['extension.ts', ['', '/valid.ts'], ['relative.ts'], '/valid.ts']) {
    assert.throws(() => validateConfig({ schemaVersion: 1, models: [], omp: { trustedExtensions: value } }), /absolute file paths/);
  }
  const config = validateConfig({ schemaVersion: 1, models: [], omp: { trustedExtensions: ['/absolute/observer/index.ts'] } });
  assert.deepEqual(config.omp.trustedExtensions, ['/absolute/observer/index.ts']);
  assert.deepEqual(validateConfig({ schemaVersion: 1, models: [] }).omp.trustedExtensions, []);
});

test('PAYG and ambiguous pool identities cannot enter the profile', () => {
  assert.throws(() => validateConfig({ schemaVersion: 1, models: [{ ...model, billing: 'payg' }] }), /subscription/);
  assert.throws(() => validateConfig({ schemaVersion: 1, models: [model, { ...model, id: 'test/other', modelId: 'other', accountId: 'other' }] }), /identities/);
});

test('a stage cannot silently lower its quality or required capabilities', () => {
  const config = validateConfig({ schemaVersion: 1, models: [model] });
  assert.throws(() => buildRequest(config, 'review', { minTier: 'economy' }), /quality floor/);
  assert.deepEqual(buildRequest(config, 'review', { requiredCapabilities: ['vision'] }).requiredCapabilities, ['code', 'tools', 'vision']);
});

test('policy revision changes when a configured model changes', () => {
  const a = validateConfig({ schemaVersion: 1, models: [model] });
  const b = validateConfig({ schemaVersion: 1, models: [{ ...model, enabled: false }] });
  assert.notEqual(a.revision, b.revision);
  assert.deepEqual(a, validateConfig(a));
});

test('a configured context floor cannot be removed or lowered by stage overrides', () => {
  const config = validateConfig({
    schemaVersion: 1, models: [model],
    stages: { research: { minTier: 'standard', requiredCapabilities: ['code'], minContextTokens: 64_000 } },
  });
  assert.throws(() => buildRequest(config, 'research', { minContextTokens: 1024 }), /context floor/);
  assert.throws(() => buildRequest(config, 'research', { minContextTokens: undefined }), /context floor/);
  assert.equal(buildRequest(config, 'research', { minContextTokens: 128_000 }).minContextTokens, 128_000);
  assert.equal(buildRequest(config, 'research').minContextTokens, 64_000);
});

test('malformed quality and context settings fail at configuration, not mid-execution', () => {
  const base = { minTier: 'standard', requiredCapabilities: ['code'] };
  for (const extra of [{ maxTier: '' }, { maxTier: null }, { minContextTokens: 0 }, { minContextTokens: 1.5 }, { requiredCapabilities: [''] }]) {
    assert.throws(() => validateConfig({ schemaVersion: 1, models: [model], stages: { research: { ...base, ...extra } } }));
  }
  const config = validateConfig({ schemaVersion: 1, models: [model] });
  assert.throws(() => buildRequest(config, 'review', { maxTier: '' }), /tier/);
  assert.throws(() => buildRequest(config, 'review', { requiredCapabilities: 'vision' }), /capabilities/);
  assert.throws(() => buildRequest(config, 'review', { minContextTokens: -1 }), /minContextTokens/);
});

test('invalid usage bindings fail at profile load instead of silently authorizing unknown quota', () => {
  const binding = { poolId: model.poolId, provider: model.provider, credentialId: 7 };
  for (const usageBindings of [
    'invalid', [null], [{ ...binding, credentialId: 1.5 }], [{ ...binding, accountId: '' }],
    [{ ...binding, provider: 'different' }], [{ ...binding, poolId: 'missing-pool' }], [binding, binding],
    [{ ...binding, windows: [] }],
    [{ ...binding, windows: [{ id: 'month', windowId: 'monthly', modelIds: [] }] }],
    [{ ...binding, windows: [{ id: 'same', windowId: '5h' }, { id: 'same', windowId: 'monthly' }] }],
    [{ ...binding, windows: [{ id: 'month', windowId: 'monthly', modelIds: ['different/model'] }] }],
    [{ ...binding, windows: [{ id: 'a', windowId: '5h' }, { id: 'b', windowId: '5h' }] }],
  ]) {
    assert.throws(() => validateConfig({ schemaVersion: 1, models: [model], omp: { usageBindings } }), /usage binding/i, JSON.stringify(usageBindings));
  }
  const config = validateConfig({ schemaVersion: 1, models: [model], omp: { usageBindings: [binding] } });
  assert.deepEqual(config.omp.usageBindings, [binding]);
  assert.equal(validateConfig({ schemaVersion: 1, models: [model], omp: {
    usageBindings: [{ ...binding, credentialId: -7 }],
  } }).omp.usageBindings[0].credentialId, -7);
});
