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
const { resolveJudge } = await import('@oh-my-pi/pi-coding-agent/judgment');
const { createMockModel } = await import('@oh-my-pi/pi-ai/providers/mock');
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

// OMP clears registrations by extension source when it prepares a child.
// Exercise the real loader and native settings with a fresh queue per session.
const previousMode = process.env.AI_SETUP_CONNECT_ONLY;
try {
  process.env.AI_SETUP_CONNECT_ONLY = '0';
  const managed = await loadExtensions([join(root, 'extensions', 'omp', 'index.ts')], process.cwd());
  assert.deepEqual(managed.errors, []);
  const starts = managed.extensions[0].handlers.get('session_start')!;
  assert.equal(starts.length, extension.handlers.get('session_start')!.length + 1);
  const registrations = managed.runtime.pendingProviderRegistrations;
  for (const [kind, enabled, retries, provider, expected] of [
    ['main', false, 3, 'openai-codex', true],
    ['sub', false, 3, 'openai-codex', true],
    ['sub', true, 0, 'openai-codex', true],
    ['main', true, 3, 'openai-codex', false],
    ['sub', false, 0, 'mock', false],
  ] as const) {
    const settings = Settings.isolated({ 'retry.enabled': enabled, 'retry.maxRetries': retries });
    registrations.length = 0;
    await withActiveSettings(settings, () => starts[0]({ type: 'session_start' } as any,
      { agent: { kind }, models: { list: () => [{ provider }] } } as any));
    assert.equal(registrations.length, Number(expected));
    if (expected) {
      assert.equal(registrations[0].name, 'openai-codex');
      assert.equal(typeof registrations[0].config.stream, 'function');
    }
    settings.cancelPendingSaves();
  }
} finally {
  if (previousMode === undefined) delete process.env.AI_SETUP_CONNECT_ONLY;
  else process.env.AI_SETUP_CONNECT_ONLY = previousMode;
}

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
    modelRoles: { default: 'fixture/foreground', smol: 'payg/smol', tiny: 'payg/tiny', judge: 'mock/unconfigured-judge', slow: 'fixture/slow' },
    retry: { fallbackChains: { smol: ['payg/fallback'], judge: ['mock/unconfigured-judge'], default: ['fixture/foreground'] } },
  }));
  await writeFile(policyFile, JSON.stringify(NATIVE_HINT_QUARANTINE));
  const launchSettings = await Settings.loadReadOnly({ cwd: overlayRoot, agentDir: join(overlayRoot, 'agent'), configFiles: [userFile, policyFile] });
  assert.equal(launchSettings.getModelRole('smol'), 'default');
  assert.equal(launchSettings.getModelRole('tiny'), 'default');
  assert.equal(launchSettings.getModelRole('judge'), 'default');
  assert.equal(launchSettings.getModelRole('default'), 'fixture/foreground');
  assert.equal(launchSettings.getModelRole('slow'), 'fixture/slow');
  assert.deepEqual(lookup('retry.fallbackChains')!.get(launchSettings), { smol: [], tiny: [], judge: [], default: ['fixture/foreground'] });
  // The host's judge resolver appends the current session model if the role
  // has no candidates. Exercise that real resolver with a hostile judge in
  // the available catalog, including the case where the current key is absent.
  const active = createMockModel({ id: 'admitted', handler: { content: ['unused'] } });
  const unsafe = createMockModel({ id: 'unconfigured-judge', handler: { content: ['unused'] } });
  const requested: string[] = [];
  let available = true;
  const registry = {
    getAvailable: () => [unsafe, active],
    getApiKey: async model => { requested.push(`${model.provider}/${model.id}`); return available ? 'fixture-key' : undefined; },
    resolver: () => () => 'fixture-key',
  };
  const judge = resolveJudge({ settings: launchSettings, registry, sessionModel: active, purpose: 'fixture' });
  await judge.withCandidate(async () => true);
  assert.deepEqual(requested, ['mock/admitted']);
  requested.length = 0;
  available = false;
  await assert.rejects(judge.withCandidate(async () => true), /no API key|every judge candidate failed/);
  assert.deepEqual(requested, ['mock/admitted']);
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
  schemaValidation: 'passed', settingsScope: 'passed', nativeHintOverlay: 'passed', codexRetryScope: 'passed', networkAttempts,
}));
