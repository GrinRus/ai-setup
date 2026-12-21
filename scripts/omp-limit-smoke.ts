import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Only this in-process fetch may answer; no sockets or provider accounts are used.
let unexpectedNetwork = 0;
globalThis.fetch = async () => { unexpectedNetwork++; throw new Error('Network forbidden in native limit smoke'); };
const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
const { AuthStorage } = await import('@oh-my-pi/pi-ai');
const { streamOpenAICompletions } = await import('@oh-my-pi/pi-ai/providers/openai-completions');
const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
const { Settings, findScopedSettings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
const { heldShellProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/bash-executor');
const { listLeftoverProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/session-processes');
const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
const local = (file: string) => import(pathToFileURL(join(process.env.AI_SETUP_REPO_ROOT!, 'src', file)).href);
const { registerFlowExtension, NATIVE_HINT_QUARANTINE } = await local('omp-adapter.mjs');
const { validateConfig } = await local('config.mjs');
const { attachProject } = await local('project.mjs');
const { saveProjectTask, listProjectTasks } = await local('task-store.mjs');
const state = await local('state.mjs');

const base = await realpath(await mkdtemp(join(tmpdir(), 'omp-limit-smoke-')));
const ids = ['primary', 'fallback', 'ineligible'];
const providers = ids.map(id => `limit-${id}`);
const config = validateConfig({
  schemaVersion: 1,
  models: ids.map((id, i) => ({ id: `${providers[i]}/${id}`, provider: providers[i], modelId: id,
    physicalModel: id, accountId: id, poolId: id, billing: 'subscription', enabled: true,
    tier: i === 2 ? 'standard' : 'strong', capabilities: ['code', 'tools'] })),
  stages: { plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] } },
});
const results: Record<string, unknown> = {};
// Hold provider responses fixed while varying OMP's fallback policy. The
// extra Standard model is always healthy but never qualifies for this plan.
const cases = [
  { scenario: 'fallback', error: 'quota', policy: 'any', expected: 'fallback' },
  { scenario: 'fallback-usage-only', error: 'quota', policy: 'usage-limit', expected: 'fallback' },
  { scenario: 'quota-no-switch', error: 'quota', policy: 'except-usage-limit', expected: 'stop-error' },
  { scenario: 'exhaustion', error: 'quota', policy: 'any', expected: 'both-errors' },
  { scenario: 'throttle', error: 'rate', policy: 'any', expected: 'fallback' },
  { scenario: 'throttle-usage-only', error: 'rate', policy: 'usage-limit', expected: 'stop-error' },
  { scenario: 'throttle-except-usage', error: 'rate', policy: 'except-usage-limit', expected: 'fallback' },
  // The next five cases keep one Strong and allow a single same-model retry.
  { scenario: 'quota-hard-stop', error: 'quota', policy: 'any', expected: 'stop-error', single: true },
  { scenario: 'window-wait', error: 'window', policy: 'any', expected: 'same-model', single: true },
  { scenario: 'throttle-retry', error: 'rate', policy: 'any', expected: 'same-model', single: true },
  { scenario: 'throttle-persistent', error: 'rate', policy: 'any', expected: 'both-errors', single: true },
  { scenario: 'cancel-wait', error: 'window', policy: 'any', expected: 'cancel-retry', single: true },
  { scenario: 'auth', error: 'auth', policy: 'any', expected: 'both-errors' },
  { scenario: 'auth-usage-only', error: 'auth', policy: 'usage-limit', expected: 'stop-error' },
  { scenario: 'server', error: 'service', policy: 'any', expected: 'fallback' },
  { scenario: 'interrupt', error: 'stream', policy: 'any', expected: 'stop-error' },
] as const;
const failuresByKind = {
  window: [429, 'usage_limit_reached', 'You have hit your usage limit. Try again in 1 second.'],
  quota: [429, 'insufficient_quota', 'Subscription quota exhausted'],
  rate: [429, 'rate_limit_exceeded', 'Rate limit reached for requests per minute'],
  auth: [401, 'invalid_api_key', 'Invalid fixture authentication'],
  service: [503, 'server_error', 'Fixture service unavailable'],
} as const;
try {
  for (const item of cases) {
    const { scenario, error, policy, expected } = item;
    const single = 'single' in item && item.single;
    const retrySeconds = single ? 1 : 60;
    const scenarioConfig = validateConfig({
      ...config, omp: { ...config.omp, fallbackOn: policy, waitForUsageReset: single },
    });
    const cwd = join(base, `project-${scenario}`);
    const directory = join(base, `state-${scenario}`);
    execFileSync('git', ['init', '-q', cwd]);
    await attachProject(cwd, { apply: true });
    const task = await saveProjectTask(cwd, { title: 'Limit fixture', body: 'Agreed scope: one controlled offline request.', section: 'Сейчас' });
    const baseline = await listProjectTasks(cwd);
    const attempts: string[] = [];
    const sentAt: number[] = [];
    let clock = Date.now();
    let exhausted = false;
    let renewed = false;
    const blocked = (i: number) => (single && i === 1) || (exhausted && i < 2 && !(renewed && i === 0));
    const readUsage = async () => ({ diagnostics: [], quotas: ids.map((poolId, i) => ({
      poolId, source: 'omp:limit-smoke-synthetic', observedAt: new Date(clock).toISOString(),
      windows: [{ id: 'session', resetAt: new Date(clock + 60_000).toISOString(),
        remainingFraction: blocked(i) ? 0 : i === 0 ? 0.9 : 0.8 }],
    })) });
    const events: any[] = [];
    const runtimeErrors: unknown[] = [];
    let interruptedStream: ReadableStreamDefaultController<Uint8Array> | undefined;
    let partialSeen = false;
    const auth = await AuthStorage.create(':memory:');
    const settings = Settings.isolated({ 'retry.enabled': true, 'retry.maxRetries': single ? 1 : 0, 'retry.baseDelayMs': 1,
      'retry.maxDelayMs': single ? 2000 : 10, 'retry.waitForUsageReset': single, 'lsp.enabled': false,
      'task.workerThreads': 0, 'providers.cacheWarming': 'off', 'task.isolation.mode': 'none' });
    settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
    lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
    const registry = new ModelRegistry(auth, join(base, `models-${scenario}.yml`), { settings, ignoreLocalModelConfig: true });
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      assert.equal(url.protocol, 'https:');
      assert.equal(url.hostname, 'fixture.invalid');
      assert.equal(url.pathname, '/v1/chat/completions');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer fixture-not-a-credential');
      const body = JSON.parse(String(init?.body));
      assert.ok(ids.includes(body.model));
      attempts.push(body.model);
      sentAt.push(performance.now());
      assert.ok(attempts.length <= 8, 'Native retries must remain bounded');
      if (error === 'stream') {
        const first = `data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0,
          delta: { role: 'assistant', content: 'partial fixture output' }, finish_reason: null }] })}\n\n`;
        return new Response(new ReadableStream({ start(controller) {
          interruptedStream = controller;
          controller.enqueue(new TextEncoder().encode(first));
        } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      const available = ((renewed || (single && scenario !== 'throttle-persistent' && attempts.length === 2)) && body.model === 'primary') ||
        (scenario !== 'exhaustion' && error !== 'auth' && body.model === 'fallback');
      if (!available) {
        const [status, code, message] = failuresByKind[error];
        return new Response(JSON.stringify({ error: { message, code } }), { status,
          headers: { 'content-type': 'application/json', 'x-should-retry': 'false',
            ...(status === 429 ? { 'retry-after': String(retrySeconds) } : {}) } });
      }
      return new Response(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'fixture completed' }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i], provider = providers[i];
      await auth.credentials.set(provider, { type: 'oauth', access: 'fixture-not-a-credential', refresh: 'fixture-no-refresh', expires: Date.now() + 60_000 });
      registry.registerProvider(provider, {
        api: 'limit-openai-fixture', baseUrl: 'https://fixture.invalid/v1',
        oauth: { name: 'Offline fixture', login: async () => { throw new Error('No login'); },
          refreshToken: async () => { throw new Error('No refresh'); }, getApiKey: value => value.access },
        models: [{ id, name: id, reasoning: false, input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }],
        // Use OMP's actual OpenAI HTTP parser while bounding transport retries.
        streamSimple: (model, context, options) => streamOpenAICompletions(model, context,
          { ...options, maxHttpAttempts: 1, fetch: fakeFetch }),
      });
    }
    let adapter: any, context: any;
    const factory = (pi: any) => {
      pi.on('before_agent_start', (_event: any, ctx: any) => { if (ctx.agent.kind === 'main') context = ctx; });
      adapter = registerFlowExtension(pi, { lookup, getSettingsScope: () => findScopedSettings(),
        inspectNativeProcesses: (id: string) => listLeftoverProcesses(id, heldShellProcesses(id), []),
        loadConfig: async () => scenarioConfig, now: () => clock, readUsage,
        lifecycle: {
          beforeStart: (_ctx: any, details: any) => state.claimProject({ directory, ...details }),
          afterStage: (_ctx: any, details: any) => state.transitionProject({ directory, ...details }),
          beginStop: (_ctx: any, details: any) => state.beginStopProject({ directory, ...details }),
          endStop: (_ctx: any, details: any) => state.finishStopProject({ directory, ...details }),
          readState: () => state.readState(directory),
          resume: (_ctx: any, details: any) => state.resumeProject({ directory, ...details }),
        } });
    };
    const { session } = await createAgentSession({ cwd, agentDir: join(base, `agent-${scenario}`), settings,
      model: registry.find(providers[0], ids[0]), modelRegistry: registry, authStorage: auth,
      getApiKey: async () => 'fixture-not-a-credential', sessionManager: SessionManager.inMemory(cwd),
      extensions: [factory], disableExtensionDiscovery: true, enableMCP: false, noContextFiles: true,
      toolNames: [], skills: [], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [],
      cacheWarming: 'off', deferHintCompression: true, autoTitle: false });
    session.subscribe(event => {
      events.push(event);
      if (scenario === 'cancel-wait' && event.type === 'auto_retry_start') {
        // Abort only retry sleep, once the native session owns its timer.
        setTimeout(() => session.abortRetry(), 5);
      }
      if (scenario === 'interrupt' && event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta'
        && event.assistantMessageEvent.delta === 'partial fixture output') {
        partialSeen = true;
        interruptedStream?.error(new Error('fixture stream interrupted'));
        interruptedStream = undefined;
      }
    });
    try {
      await initializeExtensions(session, { reportSendError: (_action, error) => { throw error; },
        reportRuntimeError: error => { runtimeErrors.push(error); } });
      await session.prompt('Return a short fixture answer.');
      const messages = session.messages.filter(message => message.role === 'assistant');
      const last = messages.at(-1);
      const status = adapter.status(context);
      assert.equal(status.status, 'selected');
      const tasks = await listProjectTasks(cwd);
      assert.equal(tasks.activeTaskId, task.id);
      assert.deepEqual(tasks.activeTask, baseline.activeTask, 'The same task contract survives recovery');
      assert.equal(status.completionPending, false);
      const owner = (await state.readState(directory)).projects[cwd];
      assert.equal(owner.taskId, task.id);
      assert.equal(owner.ownerId, session.sessionManager.getSessionId());
      assert.equal(owner.status, 'running');
      assert.equal(owner.stage, 'plan');
      const failures = events.filter(event => event.type === 'message_end' && event.message?.role === 'assistant'
        && event.message.stopReason === 'error').map(event => event.message);
      const retries = events.filter(event => event.type === 'auto_retry_start');
      const endRetry = events.find(event => event.type === 'auto_retry_end');
      const cancelled = expected === 'cancel-retry';
      const expectedAttempts = expected === 'stop-error' || cancelled ? ['primary'] : ['primary', single ? 'primary' : 'fallback'];
      assert.deepEqual(attempts, expectedAttempts, scenario);
      assert.equal(retries.length, cancelled ? 1 : expectedAttempts.length - 1, scenario);
      if (single && retries.length) {
        assert.equal(retries[0].delayMs, 1000, 'Same-model retry honors provider delay');
        if (!cancelled) assert.ok(sentAt[1] - sentAt[0] >= 950, 'Retry was actually delayed');
      } else if (retries.length) assert.equal(retries[0].delayMs, 0, 'An eligible fallback is used immediately');
      if (error === 'stream') {
        assert.equal(partialSeen, true);
        assert.equal(last?.stopReason, 'error');
        assert.match(last?.errorMessage ?? '', /fixture stream interrupted/u);
        assert.equal(last?.errorStatus, undefined);
        assert.ok(last?.content.some(part => part.type === 'text' && part.text === 'partial fixture output'));
      } else {
        const [statusCode] = failuresByKind[error];
        assert.deepEqual(failures.map(message => message.errorStatus),
          expected === 'both-errors' ? [statusCode, statusCode] : [statusCode], scenario);
        if (statusCode === 429) for (const failure of failures) {
          assert.ok(failure.errorMessage.includes('retry-after-ms=' + retrySeconds * 1000), 'Retry-After reaches native session recovery');
        }
        if (cancelled) {
          assert.equal(endRetry?.success, false);
          assert.equal(endRetry?.finalError, 'Retry cancelled');
          assert.notEqual(last?.stopReason, 'stop');
        } else if (expected === 'fallback' || expected === 'same-model') {
          assert.equal(last?.stopReason, 'stop');
          assert.ok(last?.content.some(part => part.type === 'text' && part.text.includes('fixture completed')));
        } else {
          assert.equal(last?.stopReason, 'error');
          assert.equal(last?.errorStatus, statusCode);
          if (scenario === 'quota-hard-stop') assert.equal(endRetry?.finalError, last?.errorMessage);
        }
      }
      results[scenario] = { attempts: [...attempts], observedErrorStatuses: failures.map(message => message.errorStatus ?? null),
        terminal: cancelled ? 'cancelled-retry' : last?.stopReason, errorStatus: last?.errorStatus ?? null, fallbackOn: policy,
        retryEvents: retries.length, delayMs: retries[0]?.delayMs ?? null, waitForUsageReset: single,
        sessionMaxRetries: single ? 1 : 0, activeTaskAndOwner: 'preserved' };
      if (scenario === 'exhaustion') {
        // HTTP failure alone did not establish the scope of the exhausted windows.
        // Only a new usage snapshot at the next admission supplies that evidence.
        clock++;
        exhausted = true;
        await session.prompt('Continue only if eligible capacity remains.');
        assert.deepEqual(attempts, ['primary', 'fallback'], 'No dispatch while both capable models are exhausted');
        assert.equal(adapter.status(context).status, 'waiting');
        assert.equal((await state.readState(directory)).projects[cwd].status, 'waiting');
        clock += 60_001;
        renewed = true;
        await session.prompt('Retry the same plan with fresh usage.');
        assert.deepEqual(attempts, ['primary', 'fallback', 'primary']);
        assert.equal(session.messages.findLast(message => message.role === 'assistant')?.stopReason, 'stop');
        const resumed = (await state.readState(directory)).projects[cwd];
        assert.equal(resumed.status, 'running');
        assert.equal(resumed.ownerId, owner.ownerId);
        assert.equal(resumed.stage, owner.stage);
        assert.deepEqual(await listProjectTasks(cwd), baseline);
        results.afterExhaustion = { afterHttp: owner.status, withZeroUsage: 'waiting',
          callsWhileWaiting: 0, afterFreshUsage: resumed.status, recoveredModel: attempts.at(-1) };
      }
    } finally { await session.dispose(); auth.close(); }
    assert.deepEqual(runtimeErrors, []);
  }
} finally { await rm(base, { recursive: true, force: true }); }
assert.equal(unexpectedNetwork, 0);
console.log(JSON.stringify({ nativeHttpLimits: 'passed', cases: cases.length, transportMaxAttempts: 1,
  policy: 'synthetic quota admission and plan floor; native session handles fallback', scenarios: results, unexpectedNetwork }));
process.exit(0);
