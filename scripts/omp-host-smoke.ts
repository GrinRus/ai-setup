import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network forbidden in host-load smoke'); };

const { loadExtensions } = await import('@oh-my-pi/pi-coding-agent/extensibility/extensions');
const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
const { Settings, withActiveSettings, findScopedSettings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
const root = process.env.AI_SETUP_REPO_ROOT!;
const { nativeFallbackChains, NATIVE_HINT_QUARANTINE } = await import(pathToFileURL(join(root, 'src', 'omp-adapter.mjs')).href);
const loaded = await loadExtensions([join(root, 'extensions', 'omp', 'index.ts')], process.cwd());
assert.deepEqual(loaded.errors, []);
assert.equal(loaded.extensions.length, 1);
const extension = loaded.extensions[0];
const tool = extension.tools.get('flow_stage')?.definition;
assert.ok(tool);
assert.equal(tool.parameters.safeParse({ stage: 'implement' }).success, true);
assert.equal(tool.parameters.safeParse({ stage: 'invalid' }).success, false);
const taskTool = extension.tools.get('flow_task')?.definition;
assert.ok(taskTool);
assert.equal(taskTool.approval, 'write');
assert.equal(taskTool.parameters.safeParse({ action: 'activate', title: 'A feature', body: 'Approach agreed.', work: 'feature' }).success, true);
assert.equal(taskTool.parameters.safeParse({ action: 'finish', progress: 'Checked result.' }).success, true);
assert.equal(taskTool.parameters.safeParse({ action: 'unknown' }).success, false);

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
for (const method of ['getModelRole', 'overrideModelRoles', 'mirrorState', 'onEffectiveChange']) {
  assert.equal(typeof scope[method], 'function', `Pinned native hint guard method: ${method}`);
}
// Exercise the launch overlay loader without opening agent.db or touching a
// user account. Unlike Settings.isolated, this verifies ordered --config files.
const overlayRoot = await realpath(await mkdtemp(join(tmpdir(), 'omp-hint-overlay-')));
try {
  const userFile = join(overlayRoot, 'user.yml');
  const policyFile = join(overlayRoot, 'policy.yml');
  await writeFile(userFile, JSON.stringify({
    modelRoles: { default: 'fixture/foreground', smol: 'payg/smol', tiny: 'payg/tiny', slow: 'fixture/slow' },
    retry: { fallbackChains: { smol: ['payg/fallback'], default: ['fixture/foreground'] } },
  }));
  await writeFile(policyFile, JSON.stringify(NATIVE_HINT_QUARANTINE));
  const launchSettings = await Settings.loadReadOnly({ cwd: overlayRoot, agentDir: join(overlayRoot, 'agent'), configFiles: [userFile, policyFile] });
  assert.equal(launchSettings.getModelRole('smol'), 'default');
  assert.equal(launchSettings.getModelRole('tiny'), 'default');
  assert.equal(launchSettings.getModelRole('default'), 'fixture/foreground');
  assert.equal(launchSettings.getModelRole('slow'), 'fixture/slow');
  assert.deepEqual(lookup('retry.fallbackChains')!.get(launchSettings), { smol: [], tiny: [], default: ['fixture/foreground'] });
  // main.ts applies --smol ?? PI_SMOL_MODEL as a runtime role after overlays.
  // A final explicit --smol default is therefore part of the launcher contract.
  launchSettings.overrideModelRoles({ smol: 'payg/environment-override' });
  assert.equal(launchSettings.getModelRole('smol'), 'payg/environment-override');
  launchSettings.overrideModelRoles({ smol: 'default' });
  assert.equal(launchSettings.getModelRole('smol'), 'default');
  launchSettings.cancelPendingSaves();
} finally {
  await rm(overlayRoot, { recursive: true, force: true });
}
assert.equal(networkAttempts, 0);
console.log(JSON.stringify({
  loaded: loaded.extensions.length, errors: loaded.errors, label: extension.label,
  tools: [...extension.tools.keys()], commands: [...extension.commands.keys()], events: [...extension.handlers.keys()],
  schemaValidation: 'passed', settingsScope: 'passed', nativeHintOverlay: 'passed', networkAttempts,
}));
