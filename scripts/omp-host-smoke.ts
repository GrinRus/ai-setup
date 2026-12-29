import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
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
const previousTransports = process.env.AI_SETUP_TRANSPORTS;
try {
  process.env.AI_SETUP_CONNECT_ONLY = '0';
  process.env.AI_SETUP_TRANSPORTS = JSON.stringify(['openai-codex', 'zai', 'mock']);
  const managed = await loadExtensions([join(root, 'extensions', 'omp', 'index.ts')], process.cwd());
  assert.deepEqual(managed.errors, []);
  const starts = managed.extensions[0].handlers.get('session_start')!;
  assert.equal(starts.length, extension.handlers.get('session_start')!.length + 1);
  const registrations = managed.runtime.pendingProviderRegistrations;
  assert.deepEqual(registrations.map(item => item.name).sort(), ['openai-codex', 'zai']);
  assert.ok(registrations.every(item => typeof item.config.stream === 'function'));
  for (const [kind, enabled, retries, provider, expected] of [
    ['main', false, 3, 'openai-codex', true],
    ['sub', false, 3, 'openai-codex', true],
    ['sub', true, 0, 'openai-codex', true],
    ['main', true, 3, 'openai-codex', true],
    ['main', true, 3, 'zai', true],
    ['sub', true, 3, 'alibaba-token-plan', true],
    ['main', true, 3, 'kimi-code', true],
    ['main', true, 3, 'kimi-code-global', true],
    ['sub', false, 0, 'mock', false],
  ] as const) {
    const settings = Settings.isolated({ 'retry.enabled': enabled, 'retry.maxRetries': retries });
    registrations.length = 0;
    await withActiveSettings(settings, () => starts[0]({ type: 'session_start' } as any,
      { agent: { kind }, models: { list: () => [{ provider }] } } as any));
    assert.equal(registrations.length, Number(expected));
    if (expected) {
      assert.equal(registrations[0].name, provider);
      assert.equal(typeof registrations[0].config.stream, 'function');
    }
    settings.cancelPendingSaves();
  }
} finally {
  if (previousTransports === undefined) delete process.env.AI_SETUP_TRANSPORTS;
  else process.env.AI_SETUP_TRANSPORTS = previousTransports;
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
  'web_search.enabled': false,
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

// Exercise the real finalized-message and tool-dispatch order. The first
// assistant response requests a phase transition together with three reads.
// All four calls must receive blocked results, then the model corrects the
// batch with a single standalone phase transition. The read fixture increments
// only inside execute, so a tool-start notification cannot mimic execution.
{
  const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
  const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
  const { AuthStorage } = await import('@oh-my-pi/pi-ai');
  const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
  const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
  const { registerFlowExtension } = await import(pathToFileURL(join(root, 'src', 'omp-adapter.mjs')).href);
  const { validateConfig } = await import(pathToFileURL(join(root, 'src', 'config.mjs')).href);
  const { attachProject } = await import(pathToFileURL(join(root, 'src', 'project.mjs')).href);
  const { saveProjectTask } = await import(pathToFileURL(join(root, 'src', 'task-store.mjs')).href);
  const state = await import(pathToFileURL(join(root, 'src', 'state.mjs')).href);
  const base = await realpath(await mkdtemp(join(tmpdir(), 'omp-mixed-tools-')));
  const runs: unknown[] = [];
  try {
    for (const order of ['stage-first', 'stage-last', 'duplicate-ids']) {
      const cwd = join(base, order), directory = join(base, order + '-state');
      await mkdir(cwd);
      execFileSync('git', ['init', '-q', cwd]);
      await writeFile(join(cwd, 'BACKLOG.md'), '# Backlog\n\n## Сейчас\n\n## Далее\n\n## Идеи\n\n## Готово\n');
      await attachProject(cwd, { apply: true });
      await saveProjectTask(cwd, { title: 'Mixed tool fixture', body: 'Agreed scope: exercise a phase transition.',
        section: 'Сейчас' });
      const before = await readFile(join(cwd, 'BACKLOG.md'), 'utf8');
      const models = ['planner', 'worker'].map(id => createMockModel({
        id, handler: { content: [id + ' default'] },
      }));
      const authStorage = await AuthStorage.create(':memory:');
      await authStorage.credentials.set('mock', { type: 'oauth', access: 'fixture-not-a-credential',
        refresh: 'fixture-no-refresh', expires: Date.now() + 60_000 });
      const settings = Settings.isolated({ 'retry.modelFallback': false, 'retry.enabled': false,
        'lsp.enabled': false, 'task.workerThreads': 0, 'task.speculativeLaunch': true,
        'task.isolation.mode': 'none', 'providers.cacheWarming': 'off' });
      settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
      lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
      const registry = new ModelRegistry(authStorage, join(base, order + '-models.yml'), {
        settings, ignoreLocalModelConfig: true,
      });
      registry.registerProvider('mock', {
        api: 'mixed-tool-fixture', baseUrl: 'https://mock.invalid',
        oauth: { name: 'Offline fixture', login: async () => { throw new Error('No login'); },
          refreshToken: async () => { throw new Error('No refresh'); }, getApiKey: (value: any) => value.access },
        models: models.map(model => ({ id: model.id, name: model.name, reasoning: false,
          input: ['text'], cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens })),
        streamSimple: (model: any, context: any, options: any) =>
          models.find(item => item.id === model.id)!.stream(model, context, options),
      });
      const config = validateConfig({ schemaVersion: 1, models: models.map((model, index) => ({
        id: 'mock/' + model.id, provider: 'mock', modelId: model.id, physicalModel: model.id,
        accountId: 'fixture', poolId: model.id, billing: 'subscription', enabled: true,
        tier: index ? 'standard' : 'strong', capabilities: ['code', 'tools'],
      })) });
      const now = Date.now();
      const quotas = models.map(model => ({ poolId: model.id, source: 'omp:mixed-fixture',
        observedAt: new Date(now).toISOString(),
        windows: [{ id: 'session', remainingFraction: 0.9, resetAt: new Date(now + 60_000).toISOString() }] }));
      let reads = 0, successfulTransitions = 0;
      const runtimeErrors: unknown[] = [];
      const factory = (pi: any) => {
        pi.registerTool({ name: 'read', label: 'Counted read', description: 'Read one local fixture.',
          loadMode: 'essential', parameters: pi.zod.object({ path: pi.zod.string() }),
          execute: async () => { reads++; return { content: [{ type: 'text', text: 'fixture' }] }; },
        });
        registerFlowExtension(pi, {
          initialWork: 'quick', lookup, getSettingsScope: () => findScopedSettings(),
          loadConfig: async () => config, now: () => now,
          readUsage: async () => ({ quotas: structuredClone(quotas), diagnostics: [] }),
          lifecycle: {
            beforeStart: (_ctx: any, details: any) => state.claimProject({ directory, ...details }),
            afterStage: async (_ctx: any, details: any) => {
              const result = await state.transitionProject({ directory, ...details });
              if (details.stage === 'implement') successfulTransitions++;
              return result;
            },
            readState: () => state.readState(directory),
          },
        });
      };
      const readCalls = ['one', 'two', 'three'].map((name, index) => ({
        type: 'toolCall', id: order === 'duplicate-ids' ? 'duplicate' : 'read-' + index,
        name: 'read', arguments: { path: name },
      }));
      const stageCall = { type: 'toolCall', id: order === 'duplicate-ids' ? 'duplicate' : 'mixed-stage',
        name: 'flow_stage', arguments: { stage: 'implement', work: 'quick' } };
      const calls = order === 'stage-first' ? [stageCall, ...readCalls] : [...readCalls, stageCall];
      models[1].push({ content: calls });
      models[1].push({ content: [{ type: 'toolCall', id: 'corrected-stage', name: 'flow_stage',
        arguments: { stage: 'implement', work: 'quick' } }] });
      models[1].push({ content: ['The standalone phase transition completed.'] });
      const { session } = await createAgentSession({
        cwd, agentDir: join(base, order + '-agent'), settings, model: registry.find('mock', 'planner'),
        modelRegistry: registry, authStorage, getApiKey: async () => 'fixture-not-a-credential',
        sessionManager: SessionManager.inMemory(cwd), extensions: [factory], disableExtensionDiscovery: true,
        enableMCP: false, noContextFiles: true, toolNames: [], skills: [], rules: [], contextFiles: [],
        promptTemplates: [], slashCommands: [], cacheWarming: 'off', deferHintCompression: true, autoTitle: false,
      });
      try {
        await initializeExtensions(session, { reportSendError: (_action: any, error: any) => { throw error; },
          reportRuntimeError: (error: unknown) => { runtimeErrors.push(error); } });
        await session.prompt('Exercise the agreed phase transition and then stop.');
        assert.deepEqual(runtimeErrors, [], order);
        assert.equal(reads, 0, order + ' executes no mixed-batch reads');
        assert.equal(successfulTransitions, 1, order + ' accepts one standalone transition');
        assert.equal(models[0].calls.length, 0, order + ' never selects the unrelated planner');
        assert.equal(models[1].calls.length, 3, order + ' gets one correction and a final response');
        const toolResults = session.messages.filter((message: any) => message.role === 'toolResult');
        assert.equal(toolResults.length, 5, order + ' preserves every tool/result pairing');
        assert.equal(toolResults.slice(0, 4).filter((message: any) => message.isError).length, 4, order);
        assert.equal(toolResults[4].toolName, 'flow_stage');
        assert.equal(toolResults[4].isError, false);
        assert.equal((await state.readState(directory)).projects[cwd].stage, 'implement');
        assert.equal(await readFile(join(cwd, 'BACKLOG.md'), 'utf8'), before, order + ' preserves the task');
        runs.push({ order, reads, successfulTransitions, rejectedCalls: 4, corrections: 1 });
      } finally {
        session.dispose();
        settings.cancelPendingSaves();
      }
    }
  } finally { await rm(base, { recursive: true, force: true }); }
  console.log(JSON.stringify({ mixedPhaseBatch: 'passed', runs }));
}

// Exercise the live RPC wait with a real OMP session and actual state file.
// The provider and every usage report below are local fixtures.
{
  const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
  const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
  const { AuthStorage } = await import('@oh-my-pi/pi-ai');
  const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
  const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
  const { heldShellProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/bash-executor');
  const { listLeftoverProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/session-processes');
  const local = (file: string) => import(pathToFileURL(join(root, 'src', file)).href);
  const { registerFlowExtension } = await local('omp-adapter.mjs');
  const { validateConfig } = await local('config.mjs');
  const { attachProject } = await local('project.mjs');
  const { saveProjectTask } = await local('task-store.mjs');
  const state = await local('state.mjs');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'omp-live-quota-')));
  try {
    for (const scenario of ['exhausted', 'missing-secondary', 'missing-subscription-chat', 'expired-secondary']) {
      const cwd = join(base, scenario), directory = join(base, scenario + '-state'), sessions = join(base, scenario + '-sessions');
      await mkdir(cwd);
      await mkdir(sessions);
      execFileSync('git', ['init', '-q', cwd]);
      await writeFile(join(cwd, 'BACKLOG.md'), '# Backlog\n\n## Сейчас\n\n## Далее\n\n## Идеи\n\n## Готово\n');
      await attachProject(cwd, { apply: true });
      const task = await saveProjectTask(cwd, { title: 'RPC quota fixture', body: 'Agreed scope: write one receipt.',
        section: 'Сейчас' });
      const worker = createMockModel({ id: 'worker', handler: { content: ['Fixture fallback response.'] } });
      const authStorage = await AuthStorage.create(':memory:');
      await authStorage.credentials.set('mock', { type: 'oauth', access: 'fixture-not-a-credential',
        refresh: 'fixture-no-refresh', expires: Date.now() + 60_000 });
      let invalidations = 0;
      authStorage.usage.invalidate = async (provider: string) => { assert.equal(provider, 'mock'); invalidations++; };
      const settings = Settings.isolated({ 'retry.modelFallback': false, 'retry.enabled': false,
        'lsp.enabled': false, 'task.workerThreads': 0, 'task.isolation.mode': 'none',
        'providers.cacheWarming': 'off' });
      settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
      lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
      const registry = new ModelRegistry(authStorage, join(base, 'models.yml'), { settings, ignoreLocalModelConfig: true });
      registry.registerProvider('mock', {
        api: 'live-quota-fixture', baseUrl: 'https://mock.invalid',
        oauth: { name: 'Offline fixture', login: async () => { throw new Error('No login'); },
          refreshToken: async () => { throw new Error('No refresh'); }, getApiKey: (value: any) => value.access },
        models: [{ id: worker.id, name: worker.name, reasoning: false, input: ['text'], cost: worker.cost,
          contextWindow: worker.contextWindow, maxTokens: worker.maxTokens }],
        streamSimple: (model: any, context: any, options: any) => worker.stream(model, context, options),
      });
      const config = validateConfig({ schemaVersion: 1, models: [{
        id: 'mock/worker', provider: 'mock', modelId: 'worker', physicalModel: 'worker',
        accountId: 'fixture', poolId: 'plan', billing: 'subscription', enabled: true,
        quotaScope: 'plan', tier: 'standard', capabilities: ['code', 'tools'],
      }], routing: { allowUnknown: false }, omp: { usageBindings: [{ provider: 'mock', poolId: 'plan', accountId: 'fixture' }] } });
      const planKey = '1'.repeat(64), modelIds = ['mock/worker'];
      let clock = Date.now();
      const initialClock = clock;
      let fraction = 0.9, observed = clock - 3_000, reads = 0, missing = false,
        missingSubscription = false, unboundRefreshes = 0;
      const readUsage = async (_ctx: any, options: any) => {
        reads++;
        // Simulate an unattributable provider refresh after the secondary window
        // disappears. No other plan or unbound observation may clear the wait.
        if ((missing || missingSubscription) && options?.provider) {
          unboundRefreshes++;
          return { quotas: [], billingEvidence: [], diagnostics: [{ code: 'usage-unavailable' }] };
        }
        const observedAt = new Date(observed).toISOString();
        return { quotas: [{ poolId: 'plan', source: 'omp:openai-codex', observedAt, planKey, windows: [
          { id: 'openai-codex:primary', modelIds, catalogPlan: true, remainingFraction: fraction,
            resetAt: new Date(clock + 60_000).toISOString() },
          ...(!missing ? [{ id: 'openai-codex:secondary', modelIds, catalogPlan: true, remainingFraction: 0.9,
            resetAt: new Date(scenario === 'expired-secondary' && clock === initialClock
              ? initialClock + 1000 : clock + 120_000).toISOString() }] : []),
          { id: 'openai-codex:meter:chat', modelIds, catalogPlan: true, exhausted: false },
          ...(!missingSubscription ? [{ id: 'openai-codex:subscription:chat', modelIds, catalogPlan: true, exhausted: false }] : []),
        ] }], billingEvidence: [{ poolId: 'plan', source: 'omp:openai-codex', observedAt, subscription: true }],
        diagnostics: missing ? [{ poolId: 'plan', code: 'missing-expected-window' }] : [] };
      };
      const ends: any[] = [], runtimeErrors: unknown[] = [], receipts: any[] = [];
      const factory = (pi: any) => {
        registerFlowExtension(pi, {
          liveRpc: true, initialStage: 'implement', initialWork: 'quick', lookup, now: () => clock,
          getSettingsScope: () => findScopedSettings(), loadConfig: async () => config, readUsage,
          inspectNativeProcesses: (id: string) => listLeftoverProcesses(id, heldShellProcesses(id), []),
          lifecycle: {
            beforeStart: (_ctx: any, details: any) => state.claimProject({ directory, ...details }),
            afterStage: (_ctx: any, details: any) => state.transitionProject({ directory, ...details }),
            settleWaiting: (_ctx: any, details: any) => state.settleWaitingProject({ directory, ...details }),
            continueWaiting: (_ctx: any, details: any) => state.continueWaitingProject({ directory, ...details }),
            readState: () => state.readState(directory),
          },
        });
        pi.on('agent_end', (event: any, ctx: any) => {
          ends.push({ idle: ctx.isIdle(), willContinue: event.willContinue, awaitingAsyncWork: event.awaitingAsyncWork });
        });
        pi.on('tool_result', (event: any) => {
          if (event.toolName === 'write') receipts.push({ id: event.toolCallId, isError: event.isError });
        });
      };
      const receipt = join(cwd, 'receipt.txt');
      worker.push({ content: [{ type: 'toolCall', id: 'receipt-once', name: 'write',
        arguments: { path: receipt, content: 'Applied once\n' } }] });
      worker.push(() => {
        fraction = scenario === 'exhausted' ? 0 : 0.9;
        missing = scenario === 'missing-secondary' || scenario === 'expired-secondary';
        missingSubscription = scenario === 'missing-subscription-chat';
        if (scenario === 'expired-secondary') clock += 2_000;
        observed = clock - 1_000;
        return { content: [{ type: 'toolCall', id: 'wait-verify', name: 'flow_stage',
          arguments: { stage: 'verify', checks: ['node --test check.mjs'] } }] };
      });
      const manager = SessionManager.create(cwd, sessions);
      const { session } = await createAgentSession({
        cwd, agentDir: join(base, 'agent'), settings, model: registry.find('mock', 'worker'),
        modelRegistry: registry, authStorage, getApiKey: async () => 'fixture-not-a-credential',
        sessionManager: manager, extensions: [factory], disableExtensionDiscovery: true,
        enableMCP: false, noContextFiles: true, toolNames: ['write'], skills: [], rules: [], contextFiles: [],
        promptTemplates: [], slashCommands: [], cacheWarming: 'off', deferHintCompression: true, autoTitle: false,
      });
      try {
        await initializeExtensions(session, { mode: 'rpc', reportSendError: (_action: any, error: any) => { throw error; },
          reportRuntimeError: (error: unknown) => { runtimeErrors.push(error); } });
        await session.prompt('Write the fixture receipt and enter verification.');
        let snapshot = await state.readState(directory);
        for (let attempt = 0; attempt < 50 && !snapshot.projects[cwd]?.drained; attempt++) {
          await new Promise(resolve => setTimeout(resolve, 20));
          snapshot = await state.readState(directory);
        }
        const waiting = snapshot.projects[cwd];
        assert.equal(waiting?.taskId, task.id);
        assert.equal(waiting?.status, 'waiting', JSON.stringify({ waiting, ends, runtimeErrors: runtimeErrors.map(String) }));
        assert.equal(waiting.drained, true, JSON.stringify({ waiting, ends, runtimeErrors: runtimeErrors.map(String) }));
        assert.equal(waiting.quotaWait, true);
        assert.equal(waiting.stage, 'verify');
        assert.equal(waiting.ownerId, manager.getSessionId());
        assert.equal(waiting.sessionPath, manager.getSessionFile());
        assert.deepEqual(receipts, [{ id: 'receipt-once', isError: false }]);
        if (scenario !== 'exhausted') assert.ok(unboundRefreshes > 0, 'Fixture refresh must be unattributable');
        assert.equal(await readFile(receipt, 'utf8'), 'Applied once\n');
        const before = await stat(receipt, { bigint: true });
        const oldCalls = worker.calls.length, oldOwner = waiting.ownerId, oldTask = waiting.taskId;
        await new Promise(resolve => setTimeout(resolve, 25));
        fraction = 0.9;
        missing = false;
        missingSubscription = false;
        clock = Math.max(clock, Date.now()) + 1000;
        observed = clock;
        await session.prompt('/flow-resume --revision ' + snapshot.revision + ' --refresh-usage');
        const resumed = (await state.readState(directory)).projects[cwd];
        assert.equal(resumed.status, 'running', JSON.stringify({ resumed, ends, runtimeErrors: runtimeErrors.map(String) }));
        assert.equal(resumed.ownerId, oldOwner);
        assert.equal(resumed.taskId, oldTask);
        assert.equal(resumed.stage, 'verify');
        assert.equal(worker.calls.length, oldCalls, 'Resume is not a model turn');
        assert.ok(invalidations > 0);
        worker.push({ content: ['The saved receipt remains available.'] });
        await session.prompt('Report the saved receipt without changing it.');
        assert.equal(worker.calls.length, oldCalls + 1);
        assert.equal(await readFile(receipt, 'utf8'), 'Applied once\n');
        assert.equal(receipts.length, 1, 'No second write receipt may appear');
        const after = await stat(receipt, { bigint: true });
        assert.deepEqual([after.ino, after.mtimeNs, after.ctimeNs], [before.ino, before.mtimeNs, before.ctimeNs]);
        assert.deepEqual(runtimeErrors, []);
        assert.equal(networkAttempts, 0);
        console.log(JSON.stringify({ liveRpcQuotaWait: 'passed', scenario, idleAtEnd: ends.map(end => end.idle),
          ownerPreserved: true, savedStage: resumed.stage, receiptRewritten: false, invalidations, usageReads: reads, unboundRefreshes }));
      } finally {
        session.dispose();
        settings.cancelPendingSaves();
      }
    }
  } finally { await rm(base, { recursive: true, force: true }); }
}

// A local task listing is read-only. Complete one real native task, then
// remove quota immediately after the next model chooses flow_task list.
// The list must finish without waiting for quota; the subsequent model
// request must obtain a new admission before it reaches the transport.
{
  const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
  const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
  const { streamOpenAICompletions } = await import('@oh-my-pi/pi-ai/providers/openai-completions');
  const { AuthStorage } = await import('@oh-my-pi/pi-ai');
  const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
  const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
  const { heldShellProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/bash-executor');
  const { listLeftoverProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/session-processes');
  const local = (file: string) => import(pathToFileURL(join(root, 'src', file)).href);
  const { registerFlowExtension } = await local('omp-adapter.mjs');
  const { guardedOptions } = await local('request-policy.mjs');
  const { validateConfig } = await local('config.mjs');
  const { attachProject } = await local('project.mjs');
  const { saveProjectTask, listProjectTasks } = await local('task-store.mjs');
  const state = await local('state.mjs');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'omp-task-list-')));
  const cwd = join(base, 'project'), directory = join(base, 'state');
  await mkdir(cwd);
  execFileSync('git', ['init', '-q', cwd]);
  await writeFile(join(cwd, 'BACKLOG.md'), '# Backlog\n\n## Сейчас\n\n## Далее\n\n## Идеи\n\n## Готово\n');
  await writeFile(join(cwd, 'check.mjs'), "import assert from 'node:assert/strict'; assert.equal(2 + 2, 4);\n");
  const command = 'node --test check.mjs';
  await attachProject(cwd, { apply: true, requiredChecks: [command] });
  const task = await saveProjectTask(cwd, { title: 'Local list fixture',
    body: 'Agreed scope: write and check one local result.', section: 'Сейчас' });
  const provider = 'list-fixture';
  const ids = ['planner', 'worker'];
  const authStorage = await AuthStorage.create(':memory:');
  await authStorage.credentials.set(provider, { type: 'oauth', access: 'fixture-not-a-credential',
    refresh: 'fixture-no-refresh', expires: Date.now() + 60_000 });
  const settings = Settings.isolated({ 'retry.modelFallback': false, 'retry.enabled': false,
    'lsp.enabled': false, 'task.workerThreads': 0, 'task.isolation.mode': 'none',
    'providers.cacheWarming': 'off' });
  settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
  lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
  const registry = new ModelRegistry(authStorage, join(base, 'models.yml'), { settings, ignoreLocalModelConfig: true });
  const receipt = join(cwd, 'result.txt');
  const calls = [
    { name: 'write', arguments: { path: receipt, content: 'One checked result\n' } },
    { name: 'flow_stage', arguments: { stage: 'verify', checks: [command] } },
    { name: 'bash', arguments: { command } },
    { name: 'flow_task', arguments: { action: 'finish', progress: 'The result and local check passed.' } },
    { text: 'The checked local result is complete.' },
    { name: 'flow_task', arguments: { action: 'list' }, removeQuota: true },
  ];
  let wireRequests = 0, inList = false, listFinished = false, listPolls = 0, afterListPolls = 0, depleted = false;
  const results: any[] = [], runtimeErrors: unknown[] = [];
  const readUsage = async () => {
    if (inList) {
      listPolls++;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    if (listFinished) afterListPolls++;
    return { quotas: ids.map(id => ({ poolId: id, source: 'omp:list-fixture',
      observedAt: new Date().toISOString(),
      windows: [{ id: 'window', remainingFraction: depleted ? 0 : 0.9,
        resetAt: new Date(Date.now() + 60_000).toISOString() }] })), diagnostics: [] };
  };
  const fakeFetch: typeof fetch = async (input, init) => {
    wireRequests++;
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.hostname, 'fixture.invalid');
    assert.equal(url.pathname, '/v1/chat/completions');
    const request = JSON.parse(String(init?.body));
    assert.ok(ids.includes(request.model));
    const next = calls.shift();
    assert.ok(next, 'No additional model request is permitted after quota exhaustion');
    if (next.removeQuota) depleted = true;
    const delta = next.name ? { tool_calls: [{ index: 0, id: 'fixture-' + wireRequests, type: 'function',
      function: { name: next.name, arguments: JSON.stringify(next.arguments) } }] } :
      { role: 'assistant', content: next.text };
    const chunk = (value: any, finish_reason: string | null) => 'data: ' + JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', model: request.model,
      choices: [{ index: 0, delta: value, finish_reason }],
    }) + '\n\n';
    const body = chunk(delta, null) + chunk({}, next.name ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  registry.registerProvider(provider, {
    api: 'list-fixture-api', baseUrl: 'https://fixture.invalid/v1',
    oauth: { name: 'Offline fixture', login: async () => { throw new Error('No login'); },
      refreshToken: async () => { throw new Error('No refresh'); }, getApiKey: (value: any) => value.access },
    models: ids.map(id => ({ id, name: id, reasoning: false, input: ['text'], contextWindow: 32_000,
      maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
    streamSimple: (model: any, context: any, options: any) =>
      streamOpenAICompletions(model, context, guardedOptions(model, { ...options, fetch: fakeFetch })),
  });
  const config = validateConfig({ schemaVersion: 1, models: ids.map((id, index) => ({
    id: provider + '/' + id, provider, modelId: id, physicalModel: id, accountId: 'fixture', poolId: id,
    billing: 'subscription', enabled: true, tier: index ? 'standard' : 'strong', capabilities: ['code', 'tools'],
  })), routing: { allowUnknown: false } });
  const factory = (pi: any) => {
    pi.on('tool_call', (event: any) => {
      if (event.toolName === 'flow_task' && event.input?.action === 'list') {
        assert.equal(inList, false);
        inList = true;
      }
    });
    registerFlowExtension(pi, {
      initialStage: 'implement', initialWork: 'quick', lookup,
      getSettingsScope: () => findScopedSettings(), loadConfig: async () => config, readUsage,
      inspectNativeProcesses: (id: string) => listLeftoverProcesses(id, heldShellProcesses(id), []),
      lifecycle: {
        beforeStart: (_ctx: any, details: any) => state.claimProject({ directory, ...details }),
        afterStage: (_ctx: any, details: any) => state.transitionProject({ directory, ...details }),
        beginStop: (_ctx: any, details: any) => state.beginStopProject({ directory, ...details }),
        endStop: (_ctx: any, details: any) => state.finishStopProject({ directory, ...details }),
        readState: () => state.readState(directory),
      },
    });
    pi.on('tool_result', (event: any) => {
      if (event.toolName === 'flow_task') {
        results.push({ id: event.toolCallId, isError: event.isError });
        if (inList) { inList = false; listFinished = true; }
      }
    });
  };
  const { session } = await createAgentSession({
    cwd, agentDir: join(base, 'agent'), settings, model: registry.find(provider, 'worker'),
    modelRegistry: registry, authStorage, getApiKey: async () => 'fixture-not-a-credential',
    sessionManager: SessionManager.inMemory(cwd), extensions: [factory], disableExtensionDiscovery: true,
    enableMCP: false, noContextFiles: true, toolNames: ['write', 'bash'], skills: [], rules: [], contextFiles: [],
    promptTemplates: [], slashCommands: [], cacheWarming: 'off', deferHintCompression: true, autoTitle: false,
  });
  try {
    await initializeExtensions(session, { reportSendError: (_action: any, error: any) => { throw error; },
      reportRuntimeError: (error: unknown) => { runtimeErrors.push(error); } });
    await session.prompt('Complete the agreed fixture and return the checked result.');
    let owner;
    for (let attempt = 0; attempt < 200; attempt++) {
      owner = (await state.readState(directory)).projects[cwd];
      if (owner?.status === 'completed' && owner.drained) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(owner?.status, 'completed', JSON.stringify({ owner, runtimeErrors: runtimeErrors.map(String) }));
    assert.equal(owner.drained, true);
    assert.equal((await listProjectTasks(cwd)).activeTaskId, null);
    assert.equal(await readFile(receipt, 'utf8'), 'One checked result\n');
    assert.equal(wireRequests, 5);
    await session.prompt('List the local tasks before continuing.');
    assert.equal(listPolls, 0, 'Local task listing must not request quota');
    assert.equal(inList, false);
    assert.deepEqual(results.filter(item => item.id === 'fixture-6'), [{ id: 'fixture-6', isError: false }]);
    assert.ok(afterListPolls > 0, 'The next inference must recheck the depleted quota');
    assert.equal(wireRequests, 6, 'The next inference must be blocked before transport');
    assert.equal(calls.length, 0);
    assert.equal((await state.readState(directory)).projects[cwd].status, 'completed');
    assert.deepEqual(runtimeErrors, []);
    assert.equal(networkAttempts, 0);
    console.log(JSON.stringify({ nativeTaskList: 'passed', task: task.id, initialTaskCompleted: true,
      listResults: 1, quotaPollsDuringList: listPolls, afterListPolls, nextTransportBlocked: true, wireRequests }));
  } finally {
    session.dispose();
    settings.cancelPendingSaves();
    await rm(base, { recursive: true, force: true });
  }
}

assert.equal(networkAttempts, 0);
console.log(JSON.stringify({
  loaded: loaded.extensions.length, errors: loaded.errors, label: extension.label,
  tools: [...extension.tools.keys()], commands: [...extension.commands.keys()], events: [...extension.handlers.keys()],
  schemaValidation: 'passed', settingsScope: 'passed', nativeHintOverlay: 'passed', codexRetryScope: 'passed', networkAttempts,
}));
