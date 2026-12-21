import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

let nativeJudgeAttempts = 0;
let unexpectedNetworkAttempts = 0;
globalThis.fetch = async input => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  // Native typesafe judgment also retries its built-in endpoint. Both are
  // intercepted here and can never reach a network transport or an account.
  if (['mock.invalid', 'api.typesafe.ai'].includes(url.hostname)) nativeJudgeAttempts++;
  else unexpectedNetworkAttempts++;
  throw new Error('Network forbidden in policy-abort smoke');
};

const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
const { AuthStorage } = await import('@oh-my-pi/pi-ai');
const { createMockModel, registerMockApi } = await import('@oh-my-pi/pi-ai/providers/mock');
const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
const { Settings, findScopedSettings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
const { heldShellProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/bash-executor');
const { listLeftoverProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/session-processes');
const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
const { createSkillDescriptionCompressor } = await import('@oh-my-pi/pi-coding-agent/extensibility/skill-descriptions');
const { parseArgs } = await import('@oh-my-pi/pi-coding-agent/cli/args');
const { extractProfileFlags } = await import('@oh-my-pi/pi-coding-agent/cli/profile-bootstrap');
const { PROFILE_BOOTSTRAP_BOUNDARY_ARG } = await import('@oh-my-pi/pi-coding-agent/cli/flag-tables');
const root = process.env.AI_SETUP_REPO_ROOT!;
const { registerFlowExtension, NATIVE_HINT_QUARANTINE } = await import(pathToFileURL(join(root, 'src', 'omp-adapter.mjs')).href);
const { validateConfig } = await import(pathToFileURL(join(root, 'src', 'config.mjs')).href);
registerMockApi();
assert.equal(PROFILE_BOOTSTRAP_BOUNDARY_ARG, '--omp-profile-boundary');
const guardedConfig = '/fixture/helper-guard.json';
const guardArgs = [PROFILE_BOOTSTRAP_BOUNDARY_ARG, '--config', guardedConfig, '--smol', 'default'];
// Native string flags consume a flag-looking successor. Without the pinned
// parser boundary, a dangling --system-prompt swallows our --config entirely.
assert.equal(parseArgs(['--system-prompt', ...guardArgs.slice(1)]).config, undefined);
for (const option of ['--system-prompt', '--model', '--provider', '--config']) {
  const bootstrap = extractProfileFlags([option, ...guardArgs, '--', '--preset literal message']);
  const parsed = parseArgs(bootstrap.argv);
  assert.deepEqual(parsed.config, [guardedConfig], `${option} must not consume the policy overlay.`);
  assert.equal(parsed.smol, 'default');
  assert.deepEqual(parsed.messages, ['--preset literal message']);
  // This pinned parser silently omits a missing string value. The boundary
  // preserves that native behavior; it is not a separate argv validator.
  assert.deepEqual(parsed.invalidFlagValues, []);
}
const normalBootstrap = extractProfileFlags(['--profile', 'fixture-profile', '--config', '/fixture/user.yml',
  '--model', 'mock/foreground', '--provider', 'mock', '--system-prompt', 'Fixture instructions.', ...guardArgs,
  '--', '--smol literal message']);
const normalArgs = parseArgs(normalBootstrap.argv);
assert.equal(normalBootstrap.profile, 'fixture-profile');
assert.deepEqual(normalArgs.config, ['/fixture/user.yml', guardedConfig]);
assert.equal(normalArgs.model, 'mock/foreground');
assert.equal(normalArgs.provider, 'mock');
assert.equal(normalArgs.systemPrompt, 'Fixture instructions.');
assert.equal(normalArgs.smol, 'default');
assert.deepEqual(normalArgs.messages, ['--smol literal message']);
assert.throws(() => extractProfileFlags(['--profile', ...guardArgs]), /requires a profile name/);
const cwd = await realpath(await mkdtemp(join(tmpdir(), 'omp-policy-smoke-')));
const skill = {
  name: 'fixture-skill', description: 'Use this fixture skill to inspect a deterministic local catalogue, describe its entries, and retain every explicit exclusion in the complete source instructions.',
  filePath: join(cwd, 'FIXTURE_SKILL.md'), baseDir: cwd, source: 'fixture',
};
await writeFile(skill.filePath, '# Fixture skill\n\nRead the fixture catalogue. Preserve every recorded exclusion.\n');

try {
  for (const scenario of ['control', 'config-error', 'empty-profile', 'hanging-config', 'connect-only', 'launcher-overlay']) {
    const judgeAttemptsBefore = nativeJudgeAttempts;
    const authStorage = await AuthStorage.create(':memory:');
    authStorage.keys.setRuntime('mock', 'mock-not-a-credential');
    const settings = Settings.isolated({ 'retry.modelFallback': false, 'lsp.enabled': false,
      'task.workerThreads': 0, 'providers.cacheWarming': 'off',
      'prewalk.auto': 'on', 'task.autoParallel': 'on', 'mcp.evalNamespaces': true });
    const registry = new ModelRegistry(authStorage, join(cwd, 'models.yml'), { settings, ignoreLocalModelConfig: true });
    const model = createMockModel({ id: `no-network-${scenario}`, handler: { content: ['mock completed'] } });
    const hintModel = createMockModel({ id: `hint-${scenario}`, handler: { content: ['A compact routing hint.'] } });
    registry.registerProvider('mock', {
      api: 'mock-policy-hints', baseUrl: 'https://mock.invalid', apiKey: 'mock-not-a-credential',
      models: [hintModel].map(value => ({ id: value.id, name: value.name, reasoning: false, input: ['text'],
        cost: value.cost, contextWindow: value.contextWindow, maxTokens: value.maxTokens })),
      streamSimple: (selected, context, options) => hintModel.stream(selected, context, options),
    });
    settings.setModelRole('smol', `mock/${hintModel.id}`);
    settings.setModelRole('tiny', `mock/${hintModel.id}`);
    if (scenario === 'launcher-overlay') {
      // The supported launcher supplies these before createAgentSession;
      // standalone SDK construction without them can precede session_start.
      settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
      lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
    }
    // A real native judge protocol is necessary: a plain chat mock does not
    // activate auto-parallel/prewalk and would miss the before-hook requests.
    registry.registerProvider('typesafe', {
      api: 'typesafe', baseUrl: 'https://mock.invalid', apiKey: 'mock-not-a-credential',
      models: [{ id: 'fixture-judge', name: 'Fixture judge', reasoning: false, input: ['text'],
        cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens }],
    });
    settings.setModelRole('judge', 'typesafe/fixture-judge');
    let dispatches = 0;
    let hookCalls = 0;
    let contextReads = 0;
    const runtimeErrors: unknown[] = [];
    let releaseConfig: (() => void) | undefined;
    const pendingConfig = new Promise<void>(resolve => { releaseConfig = resolve; });
    const config = validateConfig({ schemaVersion: 1, models: [] });
    const extensions = scenario === 'control' ? [] : [(pi: any) => {
      registerFlowExtension(pi, {
        lookup, getSettingsScope: () => findScopedSettings(),
        inspectNativeProcesses: (id: string) => listLeftoverProcesses(id, heldShellProcesses(id), []),
        preflightTimeoutMs: 50,
        connectOnly: scenario === 'connect-only',
        loadConfig: async () => {
          hookCalls++;
          if (scenario === 'config-error') throw new Error('Deliberate policy configuration failure');
          if (scenario === 'hanging-config') await pendingConfig;
          return config;
        },
        loadContext: async () => {
          contextReads++;
          return { root: cwd, active: null, context: 'No active backlog task.' };
        },
        readUsage: async () => ({ quotas: [], diagnostics: [] }),
      });
    }];
    const mcpFixture = {
      name: 'mcp__fixture_lookup', label: 'Fixture lookup', loadMode: 'essential' as const,
      description: 'Inspect the fixture catalogue and return its recorded result.',
      mcpServerName: 'fixture', mcpToolName: 'lookup',
      parameters: { type: 'object' as const, properties: {} },
      execute: async () => ({ content: [{ type: 'text' as const, text: 'fixture' }] }),
    };
    const { session } = await createAgentSession({
      cwd, agentDir: join(cwd, 'agent'), settings, model, modelRegistry: registry, authStorage,
      getApiKey: async () => 'mock-not-a-credential',
      sessionManager: SessionManager.inMemory(cwd), extensions, disableExtensionDiscovery: true,
      // Inject native MCP proxy tools without discovering or contacting a server.
      enableMCP: false, mcpTools: [mcpFixture], skipPythonPreflight: true, noContextFiles: true,
      // Native CLI --no-skills + --tools read is the diagnostic launch surface.
      // No eval tool means no namespace hints can be queued before initialization.
      toolNames: scenario === 'connect-only' ? ['read'] : ['task', 'eval'],
      skills: scenario === 'connect-only' ? [] : [skill], rules: [], contextFiles: [],
      promptTemplates: [], slashCommands: [], spawns: '', cacheWarming: 'off',
      deferHintCompression: !['connect-only', 'launcher-overlay'].includes(scenario), autoTitle: false, onFirstChatDispatch: () => { dispatches++; },
    });
    const compressor = createSkillDescriptionCompressor(registry, settings, { getCostGate: () => session.costGate });
    try {
      assert.ok(session.getAllToolNames().includes(mcpFixture.name), 'The native MCP fixture must be registered.');
      if (scenario !== 'connect-only') {
        assert.equal(session.skills[0].description, skill.description, 'Complete skill instructions and descriptions stay available.');
        assert.ok(session.renderedSkills[0].description.length < skill.description.length, 'Native bounded previews remain usable.');
        assert.match((await session.buildUserSkillPrompt(skill, { args: 'Inspect the fixture.' })).message, /Preserve every recorded exclusion/);
        assert.ok(session.getAdvertisedEvalPreludes().some(prelude => prelude.name === 'fixture'),
          'Working sessions retain the real MCP namespace hint.');
      }
      if (scenario === 'control') {
        assert.ok(session.getAdvertisedEvalPreludes().some(prelude => prelude.name === 'fixture'),
          'The control must expose the actual native MCP namespace hint.');
        // A positive native compressor control proves that the registered
        // auxiliary model is callable; this smoke does not mute its transport.
        const attempt = () => compressor.compress('fixture', 'A long routing description.', 'Compress the fixture description.');
        assert.equal(await attempt(), 'A compact routing hint.');
        assert.equal(hintModel.calls.length, 1);
        settings.setModelRole('smol', 'mock/missing-helper');
        lookup('retry.fallbackChains')!.override(settings, { smol: [] });
        assert.equal(await attempt(), 'A compact routing hint.', 'A missing smol still reaches the configured tiny fallback.');
        assert.equal(hintModel.calls.length, 2);
        settings.setModelRole('smol', `mock/${hintModel.id}`);
      }
      if (scenario === 'connect-only') {
        assert.equal(session.skills.length, 0);
        assert.deepEqual(session.getAdvertisedEvalPreludes(), []);
        assert.equal(hintModel.calls.length, 0);
      }
      // Native RPC/print and child execution bind these actions too. Without
      // runtime initialization a standalone SDK context's abort is a no-op.
      await initializeExtensions(session, {
        reportSendError: (_action, error) => { throw error; },
        reportRuntimeError: error => { runtimeErrors.push(error); },
      });
      if (scenario !== 'control') {
        // The CLI starts deferred skill/MCP hint work after session_start,
        // before the first prompt's before_agent_start policy hook. Keep the
        // native compressor callable so this catches an unsafe smol escape.
        session.startHintCompression();
        await assert.rejects(compressor.compress('fixture', 'A long routing description.', 'Compress the fixture description.'),
          /No smol or tiny model available/);
        assert.equal(hintModel.calls.length, 0, 'Unadmitted startup hints must never reach the configured native helper.');
        // These writes and the next resolution share one synchronous stack.
        // A microtask listener would leave a race for a native helper request.
        settings.overrideModelRoles({ smol: `mock/${hintModel.id}`, tiny: `mock/${hintModel.id}` });
        lookup('retry.fallbackChains')!.override(settings, { smol: [`mock/${hintModel.id}`] });
        assert.equal(compressor.modelKey(), undefined, 'Runtime edits cannot reopen guarded hint inference.');
      }
      assert.equal(lookup('task.autoParallel')!.get(settings), scenario === 'control' ? 'on' : 'off');
      assert.equal(lookup('prewalk.auto')!.get(settings), scenario === 'control' ? 'on' : 'off');
      if (scenario === 'connect-only') {
        assert.equal(lookup('mcp.evalNamespaces')!.get(settings), false);
        assert.equal(session.skills.length, 0);
        assert.deepEqual(session.getAdvertisedEvalPreludes(), []);
      }
      await session.prompt('Design a thorough implementation plan for these independent engineering tasks.\n'
        + '- Inspect database migrations and propose a safe indexing change.\n'
        + '- Audit the frontend rendering pipeline and fix the slow table.');
      if (scenario === 'hanging-config') {
        // A late policy read cannot resume side effects after the handler's own
        // deadline; the host's much longer timeout must never skip the guard.
        const readsAtDeadline = contextReads;
        releaseConfig!();
        await delay(25);
        assert.equal(contextReads, readsAtDeadline);
      }
      assert.equal(dispatches, scenario === 'control' ? 1 : 0);
      assert.equal(model.calls.length, scenario === 'control' ? 1 : 0);
      assert.equal(hintModel.calls.length, scenario === 'control' ? 2 : 0);
      if (scenario === 'connect-only') assert.equal(hookCalls, 0);
      else if (scenario !== 'control') assert.ok(hookCalls > 0);
      const judgeAttempts = nativeJudgeAttempts - judgeAttemptsBefore;
      if (scenario === 'control') assert.ok(judgeAttempts >= 2, 'The control must exercise both native judge paths (including native retries).');
      else assert.equal(judgeAttempts, 0);
      console.log(JSON.stringify({ scenario, hookCalls, dispatches, modelCalls: model.calls.length,
        nativeJudgeAttempts: judgeAttempts, nativeHintCalls: hintModel.calls.length, unexpectedNetworkAttempts }));
    } finally {
      await session.dispose();
      if (scenario !== 'control') {
        assert.equal(compressor.modelKey(), undefined, 'Shutdown must leave queued native hint work quarantined.');
        await assert.rejects(compressor.compress('fixture', 'Queued description.', 'Compress after shutdown.'), /No smol or tiny model available/);
        assert.equal(hintModel.calls.length, 0);
      }
      authStorage.close();
    }
    // Native dispose can catch a shutdown hook error after reporting it.
    assert.deepEqual(runtimeErrors, []);
  }
  assert.equal(unexpectedNetworkAttempts, 0);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
