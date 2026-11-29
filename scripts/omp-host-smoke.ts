import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network forbidden in host-load smoke'); };

const { loadExtensions } = await import('@oh-my-pi/pi-coding-agent/extensibility/extensions');
const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
const { Settings, withActiveSettings, findScopedSettings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
const root = process.env.AI_SETUP_REPO_ROOT!;
const { nativeFallbackChains } = await import(pathToFileURL(join(root, 'src', 'omp-adapter.mjs')).href);
const loaded = await loadExtensions([join(root, 'extensions', 'omp', 'index.ts')], process.cwd());
assert.deepEqual(loaded.errors, []);
assert.equal(loaded.extensions.length, 1);
const extension = loaded.extensions[0];
const tool = extension.tools.get('flow_stage')?.definition;
assert.ok(tool);
assert.equal(tool.parameters.safeParse({ stage: 'implement' }).success, true);
assert.equal(tool.parameters.safeParse({ stage: 'invalid' }).success, false);

const scope = Settings.isolated();
const values = {
  'retry.fallbackChains': nativeFallbackChains(['test/a', 'test/b']),
  'retry.modelFallback': true,
  'retry.usageAwareFallback': true,
  'retry.fallbackOn': 'any',
  'retry.rateLimitWalksChain': true,
  'retry.waitForUsageReset': true,
  'task.workerThreads': 0,
  'contextPromotion.enabled': false,
  'prewalk.auto': 'off',
  'task.autoParallel': 'off',
  'mcp.evalNamespaces': false,
};
withActiveSettings(scope, () => {
  assert.equal(findScopedSettings(), scope);
  for (const [id, value] of Object.entries(values)) {
    const setting = lookup(id)!;
    assert.ok(setting, `Setting exists: ${id}`);
    for (const method of ['get', 'override', 'provenance', 'clearOverride']) assert.equal(typeof setting[method], 'function');
    const saved = setting.get(scope);
    setting.override(scope, value);
    assert.deepEqual(setting.get(scope), value);
    assert.equal(setting.provenance(scope), 'runtime');
    setting.clearOverride(scope);
    assert.deepEqual(setting.get(scope), saved);
  }
});
assert.equal(networkAttempts, 0);
console.log(JSON.stringify({
  loaded: loaded.extensions.length, errors: loaded.errors, label: extension.label,
  tools: [...extension.tools.keys()], commands: [...extension.commands.keys()], events: [...extension.handlers.keys()],
  schemaValidation: 'passed', settingsScope: 'passed', networkAttempts,
}));
