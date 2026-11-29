import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network forbidden in policy-abort smoke'); };

const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
const { AuthStorage } = await import('@oh-my-pi/pi-ai');
const { createMockModel, registerMockApi } = await import('@oh-my-pi/pi-ai/providers/mock');
const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
const { Settings, findScopedSettings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
const root = process.env.AI_SETUP_REPO_ROOT!;
const { registerFlowExtension } = await import(pathToFileURL(join(root, 'src', 'omp-adapter.mjs')).href);
const { validateConfig } = await import(pathToFileURL(join(root, 'src', 'config.mjs')).href);
registerMockApi();
const cwd = await mkdtemp(join(tmpdir(), 'omp-policy-smoke-'));

try {
  for (const scenario of ['control', 'config-error', 'no-active', 'hanging-config', 'connect-only']) {
    const authStorage = await AuthStorage.create(':memory:');
    authStorage.keys.setRuntime('mock', 'mock-not-a-credential');
    const settings = Settings.isolated({ 'retry.modelFallback': false, 'lsp.enabled': false,
      'task.workerThreads': 0, 'providers.cacheWarming': 'off' });
    const registry = new ModelRegistry(authStorage, join(cwd, 'models.yml'), { settings, ignoreLocalModelConfig: true });
    const model = createMockModel({ id: `no-network-${scenario}`, handler: { content: ['mock completed'] } });
    let dispatches = 0;
    let hookCalls = 0;
    let contextReads = 0;
    let releaseConfig: (() => void) | undefined;
    const pendingConfig = new Promise<void>(resolve => { releaseConfig = resolve; });
    const config = validateConfig({ schemaVersion: 1, models: [] });
    const extensions = scenario === 'control' ? [] : [(pi: any) => {
      registerFlowExtension(pi, {
        lookup, getSettingsScope: () => findScopedSettings(),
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
    const { session } = await createAgentSession({
      cwd, agentDir: join(cwd, 'agent'), settings, model, modelRegistry: registry, authStorage,
      getApiKey: async () => 'mock-not-a-credential',
      sessionManager: SessionManager.inMemory(cwd), extensions, disableExtensionDiscovery: true,
      enableMCP: false, noContextFiles: true, toolNames: [], skills: [], rules: [], contextFiles: [],
      promptTemplates: [], slashCommands: [], spawns: '', cacheWarming: 'off',
      deferHintCompression: true, autoTitle: false, onFirstChatDispatch: () => { dispatches++; },
    });
    try {
      // Native RPC/print and child execution bind these actions too. Without
      // runtime initialization a standalone SDK context's abort is a no-op.
      await initializeExtensions(session, {
        reportSendError: (_action, error) => { throw error; },
        reportRuntimeError: error => { throw new Error(error.error); },
      });
      await session.prompt('Return one word.');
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
      if (scenario === 'connect-only') assert.equal(hookCalls, 0);
      else if (scenario !== 'control') assert.ok(hookCalls > 0);
      console.log(JSON.stringify({ scenario, hookCalls, dispatches, modelCalls: model.calls.length, networkAttempts }));
    } finally {
      await session.dispose();
      authStorage.close();
    }
  }
  assert.equal(networkAttempts, 0);
} finally {
  await rm(cwd, { recursive: true, force: true });
}
