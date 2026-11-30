import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network forbidden in native routing smoke'); };
const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
const { AuthStorage } = await import('@oh-my-pi/pi-ai');
const { createMockModel } = await import('@oh-my-pi/pi-ai/providers/mock');
const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
const { Settings, findScopedSettings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
const { createSkillDescriptionCompressor } = await import('@oh-my-pi/pi-coding-agent/extensibility/skill-descriptions');
const { runSubprocess } = await import('@oh-my-pi/pi-coding-agent/task/executor');
const root = process.env.AI_SETUP_REPO_ROOT!;
const local = (file: string) => import(pathToFileURL(join(root, 'src', file)).href);
const { registerFlowExtension, NATIVE_HINT_QUARANTINE } = await local('omp-adapter.mjs');
const { validateConfig } = await local('config.mjs');
const state = await local('state.mjs');
// Match loadProjectContext's canonical-root contract. On macOS /var is an
// alias of /private/var, while durable project ownership is keyed by realpath.
const cwd = await realpath(await mkdtemp(join(tmpdir(), 'omp-routing-smoke-')));
const directory = join(cwd, 'runtime');
const models = ['planner', 'worker', 'reviewer'].map(id => createMockModel({ id, handler: { content: [`${id} completed`] } }));
const hintModel = createMockModel({ id: 'unconfigured-helper', handler: { content: ['This helper must never run.'] } });
const nativeModels = [...models, hintModel];
const authStorage = await AuthStorage.create(':memory:');
await authStorage.credentials.set('mock', {
  type: 'oauth', access: 'mock-not-a-credential', refresh: 'mock-no-refresh', expires: Date.now() + 86_400_000,
});
const settings = Settings.isolated({ 'retry.modelFallback': false, 'lsp.enabled': false,
  'task.workerThreads': 0, 'providers.cacheWarming': 'off', 'task.isolation.mode': 'none', 'mcp.evalNamespaces': true });
// Mirror the launcher's pre-construction overlay, including non-interactive
// sessions whose hint work starts before session_start.
settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
const registry = new ModelRegistry(authStorage, join(cwd, 'models.yml'), { settings, ignoreLocalModelConfig: true });
registry.registerProvider('mock', {
  api: 'mock-routing-smoke', baseUrl: 'https://mock.invalid',
  oauth: {
    name: 'Mock fixture', login: async () => { throw new Error('No real login'); },
    refreshToken: async () => { throw new Error('No real refresh'); }, getApiKey: value => value.access,
  },
  models: nativeModels.map(model => ({ id: model.id, name: model.name, reasoning: false, input: ['text'],
    cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens })),
  streamSimple: (model, context, options) => nativeModels.find(item => item.id === model.id)!.stream(model, context, options),
});
const config = validateConfig({ schemaVersion: 1, models: models.map((model, index) => ({
  id: `mock/${model.id}`, provider: 'mock', modelId: model.id, physicalModel: model.id,
  accountId: 'mock', poolId: model.id, billing: 'subscription', enabled: true,
  tier: index === 1 ? 'standard' : 'strong', capabilities: ['code', 'tools'],
})), stages: { plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] } } });
const starts: { kind: string; id: string }[] = [];
const lifecycleEvents: { status: string }[] = [];
const runtimeErrors: unknown[] = [];
const skill = {
  name: 'routing-fixture', description: 'Inspect the deterministic fixture source, retain all of its recorded exclusions, and return a compact result without broadening the assigned work or changing its files.',
  filePath: join(cwd, 'ROUTING_SKILL.md'), baseDir: cwd, source: 'fixture',
};
await writeFile(skill.filePath, '# Routing fixture\n\nPreserve every recorded exclusion. Read the fixture catalogue only.\n');
const mcpFixture = {
  name: 'mcp__routing_fixture_lookup', label: 'Routing fixture lookup', loadMode: 'essential' as const,
  description: 'Inspect the deterministic routing fixture catalogue and return its recorded result.',
  mcpServerName: 'routing_fixture', mcpToolName: 'lookup',
  parameters: { type: 'object' as const, properties: {} },
  execute: async () => ({ content: [{ type: 'text' as const, text: 'fixture' }] }),
};
const factory = (pi: any) => {
  pi.on('before_agent_start', (_event: any, ctx: any) => { starts.push({ kind: ctx.agent.kind, id: ctx.agent.id }); });
  pi.events.on('task:subagent:lifecycle', (event: any) => { lifecycleEvents.push(event); });
  registerFlowExtension(pi, {
    initialWork: 'feature',
    lookup, getSettingsScope: () => findScopedSettings(), loadConfig: async () => config,
    loadContext: async () => ({ root: cwd, active: { id: 'TASK-1' }, context: 'Mock task. Approach agreed. Follow the scripted fixture only.' }),
    readUsage: async () => ({ quotas: [], diagnostics: [] }),
    lifecycle: {
      beforeStart: (_ctx: any, details: any) => state.claimProject({ directory, ...details }),
      afterStage: (_ctx: any, details: any) => state.transitionProject({ directory, ...details }),
      beginStop: (_ctx: any, details: any) => state.beginStopProject({ directory, ...details }),
      endStop: (_ctx: any, details: any) => state.finishStopProject({ directory, ...details }),
      readState: () => state.readState(directory),
      resume: (_ctx: any, details: any) => state.resumeProject({ directory, ...details }),
    },
  });
};
const { session, eventBus } = await createAgentSession({
  cwd, agentDir: join(cwd, 'agent'), settings, model: registry.find('mock', 'planner'), modelRegistry: registry, authStorage,
  getApiKey: async () => 'mock-not-a-credential', sessionManager: SessionManager.inMemory(cwd),
  extensions: [factory], disableExtensionDiscovery: true, enableMCP: false, noContextFiles: true,
  toolNames: ['write', 'eval'], mcpTools: [mcpFixture], skills: [skill], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [],
  cacheWarming: 'off', deferHintCompression: false, autoTitle: false,
});
const compressor = createSkillDescriptionCompressor(registry, settings, { getCostGate: () => session.costGate });
try {
  await initializeExtensions(session, {
    reportSendError: (_action, error) => { throw error; }, reportRuntimeError: error => { runtimeErrors.push(error); },
  });
  assert.equal(session.skills[0].description, skill.description);
  assert.ok(session.renderedSkills[0].description.length < skill.description.length);
  assert.match((await session.buildUserSkillPrompt(skill, { args: 'Inspect the fixture.' })).message, /Preserve every recorded exclusion/);
  assert.ok(session.getAllToolNames().includes(mcpFixture.name));
  assert.ok(session.getAdvertisedEvalPreludes().some(prelude => prelude.name === 'routing_fixture'));
  await session.prompt('Return one word.');
  assert.equal(models[0].calls.length, 1);
  assert.equal(session.model?.id, 'planner');
  await session.prompt('/flow-stage implement');
  assert.equal(session.model?.id, 'worker');
  await session.prompt('Return another word.');
  assert.equal(models[1].calls.length, 1);
  assert.equal((await state.readState(directory)).projects[cwd].workAssessment.risk, 'medium');
  settings.overrideModelRoles({ smol: `mock/${hintModel.id}`, tiny: `mock/${hintModel.id}` });
  lookup('retry.fallbackChains')!.override(settings, { ...lookup('retry.fallbackChains')!.get(settings), smol: [`mock/${hintModel.id}`] });
  assert.equal(compressor.modelKey(), undefined, 'Successful phase routing must keep native hints quarantined.');
  await assert.rejects(compressor.compress('routing-fixture', skill.description, 'Compress the fixture.'), /No smol or tiny model available/);

  // Use the native in-process executor and inherited prepared extensions. With
  // no artifactsDir OMP chooses its supported in-memory session storage. This
  // exercises child policy/dispatch; disk-backed task-tool storage is a separate
  // live acceptance gate, not silently substituted or claimed by this check.
  const results = await Promise.all([0, 1].map(async index => {
    const route = await session.extensionRunner!.emitBeforeSubagentSpawn({ type: 'before_subagent_spawn',
      agent: 'smoke-child', invocationKind: 'task', patterns: ['mock/worker'], parentToolCallId: 'native-memory-call', itemIndex: index });
    assert.notEqual(route?.block, true);
    assert.deepEqual(route?.model, ['mock/worker']);
    return runSubprocess({ cwd,
      agent: { name: 'smoke-child', source: 'bundled', description: 'Native memory fixture', systemPrompt: 'Return one word.', tools: [] },
      task: 'Return CHILD_COMPLETE.', index, id: `SmokeChild${index}`, parentToolCallId: 'native-memory-call',
      modelOverride: route?.model, parentActiveModelPattern: 'mock/worker', settings, modelRegistry: registry, authStorage,
      getApiKey: async () => 'mock-not-a-credential', preloadedPreparedExtensions: session.preparedExtensions,
      eventBus, subagentEventBus: eventBus, enableMCP: false, enableLsp: false, enableIrc: false, noContextFiles: true,
      contextFiles: [], skills: [], rules: [], promptTemplates: [], maxRuntimeMs: 4000,
    });
  }));
  assert.ok(results.every(result => result.exitCode === 0), JSON.stringify(results.map(result => ({
    id: result.id, exitCode: result.exitCode, error: result.error, stderr: result.stderr,
  }))));
  assert.equal(models[1].calls.length, 3, 'The main worker and both native children must dispatch');
  assert.equal(starts.filter(event => event.kind === 'sub').length, 2);
  assert.equal(lifecycleEvents.filter(event => event.status === 'started').length, 2);
  assert.equal(lifecycleEvents.filter(event => event.status === 'completed').length, 2);
  assert.equal(compressor.modelKey(), undefined);
  assert.equal(hintModel.calls.length, 0);
  await session.prompt('/flow-stage review');
  assert.equal(session.model?.id, 'reviewer', 'Independent review excludes every previously admitted planner/worker fallback.');

  // The phase barrier must release after the children finish. A phase change
  // and a write generated together by the old model must never execute as one
  // tool batch, even though both tools are individually allowed in the host.
  await session.prompt('/flow-stage plan');
  assert.equal(session.model?.id, 'planner');
  const effect = join(cwd, 'mixed-phase-effect.txt');
  models[0].push({ content: [
    { type: 'toolCall', id: 'phase-switch', name: 'flow_stage', arguments: { stage: 'implement' } },
    { type: 'toolCall', id: 'old-model-write', name: 'write', arguments: { path: effect, content: 'must never be written' } },
  ] });
  await session.prompt('Execute the scripted mixed-phase batch.');
  await assert.rejects(readFile(effect), { code: 'ENOENT' });
  assert.equal(models[0].calls.length, 2);
  assert.equal(models[1].calls.length, 3);
  assert.equal(session.model?.id, 'planner');
} finally {
  await session.dispose();
  assert.equal(compressor.modelKey(), undefined);
  assert.equal(hintModel.calls.length, 0);
  authStorage.close();
  await rm(cwd, { recursive: true, force: true });
}
// The host can report a shutdown-hook failure without rejecting dispose().
// Assert after teardown as well so a swallowed host error cannot pass the check.
assert.deepEqual(runtimeErrors, []);
assert.equal(networkAttempts, 0);
console.log(JSON.stringify({ nativeRouting: 'passed', mainDispatches: 3, modelTransition: 'planner -> worker -> reviewer -> planner',
  memoryChildren: 2, childDispatches: 2, childStorage: 'in-memory', mixedPhaseBatch: 'blocked', nativeHintCalls: hintModel.calls.length,
  skillsAndMcp: 'preserved', classifiedWork: 'feature', independentReview: 'passed', networkAttempts }));
// The pinned host keeps idle background timers after disposal. Only leave here
// after every assertion and awaited cleanup succeeded; never exit in finally.
process.exit(0);
