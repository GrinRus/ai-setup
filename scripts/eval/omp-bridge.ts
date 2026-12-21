import assert from 'node:assert/strict';
import { appendFile, lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// This is an adaptive manual model bridge, not a subscription transport test.
// The responder sees each actual OMP request and returns its next decision.
let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Provider/network fetch is disabled in this evaluator'); };
const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
const { AuthStorage } = await import('@oh-my-pi/pi-ai');
const { createMockModel } = await import('@oh-my-pi/pi-ai/providers/mock');
const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
const { Settings, findScopedSettings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
const { lookup } = await import('@oh-my-pi/pi-coding-agent/config/registry');
const { heldShellProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/bash-executor');
const { listLeftoverProcesses } = await import('@oh-my-pi/pi-coding-agent/exec/session-processes');
const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
const root = process.env.AI_SETUP_REPO_ROOT!;
const outcomePath = join(root, 'scripts', 'eval', 'outcome.mjs');
const { isExpectedResourceWait, runPromptSequence } = await import(pathToFileURL(outcomePath).href);
const toolMetricsPath = join(root, 'scripts', 'eval', 'tool-metrics.mjs');
const { createToolMetrics } = await import(pathToFileURL(toolMetricsPath).href);
const local = (file: string) => import(pathToFileURL(join(root, 'src', file)).href);
const { registerFlowExtension, NATIVE_HINT_QUARANTINE } = await local('omp-adapter.mjs');
const { validateConfig } = await local('config.mjs');
const state = await local('state.mjs');
const { attachProject } = await local('project.mjs');
const { listProjectTasks } = await local('task-store.mjs');
const cfg = JSON.parse(await readFile(process.env.AI_SETUP_EVAL_CONFIG!, 'utf8'));
const sourceHashes = {
  adapterSha256: createHash('sha256').update(await readFile(join(root, 'src', 'omp-adapter.mjs'))).digest('hex'),
  routingSha256: createHash('sha256').update(await readFile(join(root, 'src', 'routing.mjs'))).digest('hex'),
  workPlanningSha256: createHash('sha256').update(await readFile(join(root, 'src', 'work-planning.mjs'))).digest('hex'),
  bridgeSha256: createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).digest('hex'),
  outcomeSha256: createHash('sha256').update(await readFile(outcomePath)).digest('hex'),
  toolMetricsSha256: createHash('sha256').update(await readFile(toolMetricsPath)).digest('hex'),
  launcherSha256: cfg.launcherSha256,
};
const cwd = await realpath(cfg.project);
const output = await realpath(cfg.output);
const runId = randomUUID();
const startedAt = Date.now();
const maxDispatches = cfg.maxDispatches ?? 40;
const responseTimeoutMs = cfg.responseTimeoutMs ?? 600_000;
const totalTimeoutMs = cfg.totalTimeoutMs ?? 2_700_000;
assert.ok(Number.isInteger(maxDispatches) && maxDispatches > 0 && maxDispatches <= 40, 'maxDispatches must be 1..40');
assert.ok(Number.isInteger(responseTimeoutMs) && responseTimeoutMs >= 1000 && responseTimeoutMs <= totalTimeoutMs);
const messages: string[] = cfg.messages ?? [cfg.message];
assert.ok(Array.isArray(messages) && messages.length > 0 && messages.every(message => typeof message === 'string' && message.trim()));
const allowedCommands: string[] = cfg.allowedCommands ?? ['node --test', 'npm test', 'git diff', 'git diff --check', 'git status --short'];
assert.ok(Array.isArray(allowedCommands) && allowedCommands.every(command => typeof command === 'string' && command.trim()));
const catalogue: { id: string; tier: string }[] = cfg.catalog ?? [
  { id: 'planner', tier: 'strong' }, { id: 'worker', tier: 'standard' }, { id: 'reviewer', tier: 'strong' },
];
assert.ok(Array.isArray(catalogue) && catalogue.length > 0 && catalogue.length <= 8, 'catalog must contain 1..8 logical fixture models');
assert.ok(catalogue.every(model => model && typeof model.id === 'string' && /^[a-z][a-z0-9-]{0,40}$/u.test(model.id)
  && ['economy', 'standard', 'strong'].includes(model.tier)), 'catalog entries require a simple id and a valid tier');
assert.equal(new Set(catalogue.map(model => model.id)).size, catalogue.length, 'catalog IDs must be unique');
// Start on Strong when present to exercise the router's first switch. OMP
// only needs a bootstrap model, even for a Standard-only discussion.
const initialModel = catalogue.find(model => model.tier === 'strong')?.id ?? catalogue[0]!.id;
const requests = join(output, 'requests'), responses = join(output, 'responses');
await mkdir(requests, { recursive: true, mode: 0o700 });
await mkdir(responses, { recursive: true, mode: 0o700 });
try { await lstat(join(output, 'status.json')); throw new Error('Use a fresh output directory for each run'); }
catch (error: any) { if (error.code !== 'ENOENT') throw error; }
const atomic = async (path: string, value: unknown) => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(temporary, path);
};
let logTail = Promise.resolve();
const log = (event: unknown) => { logTail = logTail.then(() => appendFile(join(output, 'events.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), event })}\n`, { mode: 0o600 })); return logTail; };
let dispatches = 0, toolCalls = 0, blockedTools = 0, toolErrors = 0;
let bridgeWaitMs = 0;
const modelCalls: Record<string, number> = {};
const errors: string[] = [];
const terminalAnswers: any[] = [];
const terminalIssues: { stopReason: string; message: string }[] = [];
let interrupted = false;
let preflightResourceWait = false;
let session: any;
let manager: any;
let toolMetrics = createToolMetrics();
let authStorage: any;
let flowAdapter: any;
let mainContext: any;
let stateDirectory = join(output, 'state');
let flowBeforeTeardown: unknown;
let policyBeforeTeardown: any;
let policyAtLastTransition: any;
let usageRevision: number | undefined;
let usageContents: string | undefined;
let usageReadCount = 0;
const abort = new AbortController();
const requestStop = (reason: string) => {
  interrupted = true;
  abort.abort(new Error(reason));
  void session?.abort?.().catch((error: any) => errors.push(`abort: ${error.message}`));
};
process.on('SIGINT', () => requestStop('SIGINT'));
process.on('SIGTERM', () => requestStop('SIGTERM'));
const deadline = setTimeout(() => requestStop('Evaluation deadline exceeded'), totalTimeoutMs);

async function bridge(modelId: string, context: unknown, options: any) {
  toolMetrics.observeMessages((context as any)?.messages);
  if (dispatches >= maxDispatches) {
    requestStop(`Dispatch limit ${maxDispatches} exceeded`);
    throw new Error(`Dispatch limit ${maxDispatches} exceeded`);
  }
  dispatches++;
  modelCalls[modelId] = (modelCalls[modelId] ?? 0) + 1;
  const requestId = String(dispatches).padStart(4, '0');
  const requestPath = join(requests, `${requestId}.json`), responsePath = join(responses, `${requestId}.json`);
  await atomic(requestPath, { schemaVersion: 1, runId, requestId, logicalModel: modelId,
    transport: 'adaptive-manual-bridge', physicalIdentity: 'simulated-routing-fixture', context });
  await atomic(join(output, 'status.json'), { status: 'awaiting_response', requestId, logicalModel: modelId, requestPath, responsePath });
  await log({ type: 'dispatch', requestId, logicalModel: modelId });
  console.log(JSON.stringify({ status: 'awaiting_response', requestId, logicalModel: modelId, requestPath, responsePath }));
  const waitStart = Date.now();
  while (true) {
    abort.signal.throwIfAborted(); options?.signal?.throwIfAborted();
    if (Date.now() - waitStart > responseTimeoutMs) throw new Error(`Response timeout for ${requestId}`);
    let response: any;
    try { response = JSON.parse(await readFile(responsePath, 'utf8')); }
    catch (error: any) { if (error.code !== 'ENOENT') throw error; await delay(100, undefined, { signal: abort.signal }); continue; }
    assert.equal(response.requestId, requestId, 'Response must name its exact requestId');
    assert.ok(Array.isArray(response.content) && response.content.length <= 20, 'Response content must be an array of up to 20 text/toolCall blocks');
    for (const [index, block] of response.content.entries()) {
      assert.ok(typeof block === 'string' || block && ['text', 'toolCall'].includes(block.type), 'Only text and toolCall responses are accepted');
      if (typeof block !== 'string' && block.type === 'toolCall') {
        assert.ok(typeof block.name === 'string' && block.arguments && typeof block.arguments === 'object' && !Array.isArray(block.arguments));
        // A restored transcript already contains the previous run's calls.
        // Keep identifiers unique across both processes, not only this queue.
        block.id = `eval-${runId}-${requestId}-${index}`;
      }
    }
    assert.ok(response.stopReason === undefined || ['stop', 'toolUse', 'aborted', 'error'].includes(response.stopReason));
    // Count only fully validated responses. Policy may reject an entire
    // accepted batch before its calls reach a hook or persisted history.
    toolMetrics.acceptResponse(response.content);
    bridgeWaitMs += Date.now() - waitStart;
    await log({ type: 'response', requestId, content: response.content, stopReason: response.stopReason });
    return { content: response.content, ...(response.stopReason ? { stopReason: response.stopReason } : {}) };
  }
}

async function assertProjectPath(path: string) {
  const absolute = resolve(cwd, path);
  const rel = relative(cwd, absolute);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.split(sep).includes('.git')) throw new Error('Evaluator permits fixture paths only, outside Git metadata');
  let probe = cwd;
  for (const segment of rel.split(sep).filter(Boolean)) {
    probe = join(probe, segment);
    try { if ((await lstat(probe)).isSymbolicLink()) throw new Error('Evaluator does not follow fixture symlinks'); }
    catch (error: any) { if (error.code === 'ENOENT') break; throw error; }
  }
}

async function readSyntheticUsage() {
  if (cfg.usageFixture === undefined) return { quotas: [], diagnostics: [] };
  const metadata = await lstat(cfg.usageFixture);
  assert.ok(metadata.isFile() && !metadata.isSymbolicLink() && metadata.size <= 131072, 'usageFixture must be a regular JSON file no larger than 128 KiB');
  const contents = await readFile(cfg.usageFixture, 'utf8');
  const fixture = JSON.parse(contents);
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.synthetic, true, 'Quota control must be explicitly synthetic');
  assert.ok(Number.isSafeInteger(fixture.revision) && fixture.revision >= 0, 'Quota fixture revision must be a non-negative integer');
  assert.ok(usageRevision === undefined || fixture.revision >= usageRevision, 'Quota fixture revision cannot move backwards within a run');
  assert.ok(fixture.revision !== usageRevision || contents === usageContents, 'Changed quota fixture contents need a new revision');
  assert.ok(Array.isArray(fixture.quotas) && fixture.quotas.every((quota: any) => quota
    && catalogue.some(model => model.id === quota.poolId) && quota.source === 'eval-synthetic-quota'
    && typeof quota.observedAt === 'string' && Array.isArray(quota.windows)), 'Use normalized synthetic snapshots for configured model pools');
  usageReadCount++;
  if (fixture.revision !== usageRevision) await log({ type: 'synthetic_usage', revision: fixture.revision, quotas: fixture.quotas });
  usageRevision = fixture.revision;
  usageContents = contents;
  return { quotas: fixture.quotas, diagnostics: [{ code: 'synthetic-eval-usage', revision: fixture.revision }] };
}

try {
  await attachProject(cwd, { apply: true });
  const resumed = cfg.resumeSnapshot ? JSON.parse(await readFile(cfg.resumeSnapshot, 'utf8')) : null;
  if (resumed) {
    assert.equal(resumed.schemaVersion, 1);
    assert.equal(resumed.project, cwd, 'A snapshot must belong to this exact fixture project');
    stateDirectory = resumed.stateDirectory;
    assert.ok(isAbsolute(stateDirectory));
  }
  const models = catalogue.map(({ id }) => createMockModel({ id, handler: (context: unknown, options: unknown) => bridge(id, context, options) }));
  authStorage = await AuthStorage.create(':memory:');
  await authStorage.credentials.set('mock', { type: 'oauth', access: 'eval-fixture-not-a-credential', refresh: 'eval-no-refresh', expires: Date.now() + 86_400_000 });
  const settings = Settings.isolated({ 'retry.modelFallback': false, 'lsp.enabled': false,
    'task.workerThreads': 0, 'providers.cacheWarming': 'off', 'task.isolation.mode': 'none' });
  settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
  lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
  const registry = new ModelRegistry(authStorage, join(output, 'models.yml'), { settings, ignoreLocalModelConfig: true });
  registry.registerProvider('mock', { api: 'eval-manual-bridge', baseUrl: 'https://mock.invalid',
    oauth: { name: 'Evaluation fixture', login: async () => { throw new Error('No login'); }, refreshToken: async () => { throw new Error('No refresh'); }, getApiKey: (value: any) => value.access },
    models: models.map(model => ({ id: model.id, name: model.name, reasoning: false, input: ['text'], cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens })),
    streamSimple: (model: any, context: any, options: any) => models.find(item => item.id === model.id)!.stream(model, context, options),
  });
  const policy = validateConfig({ schemaVersion: 1, models: models.map(model => ({
    id: `mock/${model.id}`, provider: 'mock', modelId: model.id, physicalModel: `simulated-${model.id}`,
    accountId: 'eval-fixture', poolId: model.id, billing: 'subscription', enabled: true,
    tier: catalogue.find(entry => entry.id === model.id)!.tier, capabilities: ['code', 'tools'],
  })), ...(cfg.stages !== undefined ? { stages: cfg.stages } : {}) });
  const allowedTools = ['read', 'grep', 'glob', 'write', 'edit', 'bash', 'flow_task', 'flow_stage'];
  const factory = (pi: any) => {
    const rememberMainContext = (_event: any, ctx: any) => { if (ctx.agent.kind === 'main') mainContext = ctx; };
    pi.on('session_start', rememberMainContext);
    pi.on('before_agent_start', rememberMainContext);
    flowAdapter = registerFlowExtension(pi, {
      lookup, getSettingsScope: () => findScopedSettings(), loadConfig: async () => policy,
      inspectNativeProcesses: (id: string) => listLeftoverProcesses(id, heldShellProcesses(id), []),
      readUsage: readSyntheticUsage,
      lifecycle: {
        beforeStart: (_ctx: any, details: any) => state.claimProject({ directory: stateDirectory, ...details }),
        afterStage: async (ctx: any, details: any) => {
          const result = await state.transitionProject({ directory: stateDirectory, ...details });
          // Observe the actual route before applyStage calls ctx.abort(). The
          // native tool signal may then turn the public status into blocked;
          // keep both observations rather than hiding that discrepancy.
          policyAtLastTransition = flowAdapter?.status(ctx);
          await log({ type: 'policy_transition', transition: details, policy: policyAtLastTransition });
          return result;
        },
        beginStop: (_ctx: any, details: any) => state.beginStopProject({ directory: stateDirectory, ...details }),
        endStop: (_ctx: any, details: any) => state.finishStopProject({ directory: stateDirectory, ...details }),
        readState: () => state.readState(stateDirectory),
        resume: (_ctx: any, details: any) => state.resumeProject({ directory: stateDirectory, ...details }),
      },
    });
    pi.on('tool_call', async (event: any) => {
      toolCalls++;
      await log({ type: 'tool_call', name: event.toolName, input: event.input });
      try {
        if (!allowedTools.includes(event.toolName)) throw new Error('Tool is outside this evaluator scope; no subagents or external tools');
        if (typeof event.input?.path === 'string') await assertProjectPath(event.input.path);
        if (event.toolName === 'bash') {
          if (!allowedCommands.includes(event.input.command)) throw new Error(`Evaluator shell commands are limited to: ${allowedCommands.join('; ')}`);
          if (event.input.async || event.input.name || event.input.pty) throw new Error('Evaluator permits finite foreground commands only');
        }
      } catch (error: any) { blockedTools++; await log({ type: 'eval_tool_block', reason: error.message }); return { block: true, reason: error.message }; }
    });
    pi.on('tool_result', (event: any) => {
      if (event.isError) toolErrors++;
      return log({ type: 'tool_result', ...event });
    });
    pi.on('agent_end', async (event: any, ctx: any) => {
      toolMetrics.observeMessages(event.messages);
      await log({ type: 'agent_end', willContinue: event.willContinue, awaitingAsyncWork: event.awaitingAsyncWork });
      if (ctx.agent.kind === 'main' && !event.willContinue && !event.awaitingAsyncWork) {
        const answer = [...event.messages].reverse().find((message: any) => message.role === 'assistant');
        terminalAnswers.push(answer);
        if (!answer || ['error', 'aborted'].includes(answer.stopReason)) terminalIssues.push({
          stopReason: answer?.stopReason ?? 'missing', message: answer?.errorMessage ?? answer?.stopReason ?? 'missing',
        });
      }
    });
  };
  manager = SessionManager.inMemory(cwd);
  if (resumed) manager.restoreState(resumed.manager);
  // Public SessionManager history includes compacted/off-branch IDs too. They
  // belong to the previous run even if a restored request exposes them again.
  toolMetrics = createToolMetrics(manager.getEntries().filter((entry: any) => entry.type === 'message').map((entry: any) => entry.message));
  ({ session } = await createAgentSession({
    cwd, agentDir: process.env.PI_CODING_AGENT_DIR, settings, model: registry.find('mock', initialModel), modelRegistry: registry,
    authStorage, getApiKey: async () => 'eval-fixture-not-a-credential', sessionManager: manager,
    extensions: [factory], disableExtensionDiscovery: true, enableMCP: false, enableLsp: false, enableIrc: false,
    noContextFiles: true, toolNames: allowedTools.filter(name => !name.startsWith('flow_')),
    skills: [], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [], spawns: '',
    cacheWarming: 'off', deferHintCompression: false, autoTitle: false,
    appendSystemPrompt: `Evaluation scope: use the native tools shown for this fixture project only. Network, external applications, unrelated files and subagent spawning are outside this run. Bash commands allowed by the evaluator: ${allowedCommands.join('; ')}. Routing model names and physical identities are simulated; do not claim this is a real multi-provider comparison.`,
  }));
  await initializeExtensions(session, {
    reportSendError: (_action: any, error: any) => { errors.push(String(error)); },
    reportRuntimeError: (error: any) => { errors.push(String(error)); },
  });
  await session.setActiveToolsByName(allowedTools);
  if (cfg.resumeRevision !== undefined) {
    assert.ok(resumed && Number.isInteger(cfg.resumeRevision) && cfg.resumeRevision >= 0);
    await session.prompt(`/flow-resume --revision ${cfg.resumeRevision}${cfg.reconciled === true ? ' --reconciled' : ''}`);
  }
  await runPromptSequence(messages, { terminalIssues, send: async (message: string) => {
    abort.signal.throwIfAborted();
    const terminalCount = terminalAnswers.length;
    const dispatchCount = dispatches;
    await log({ type: 'user_message', message });
    await session.prompt(message);
    if (!message.startsWith('/')) {
      // Admission may stop before the agent loop starts; there is then no
      // assistant message or agent_end to wait for. A saved resource wait with
      // zero new dispatches is a policy outcome, not a missing-host-event bug.
      if (terminalAnswers.length === terminalCount && dispatches === dispatchCount) {
        const admission = flowAdapter?.status(mainContext);
        if (admission?.status === 'waiting') {
          preflightResourceWait = true;
          await log({ type: 'preflight_resource_wait', stage: admission.stage, reason: admission.reason });
          return 'stop';
        }
        if (admission?.status === 'blocked') throw new Error(`Policy blocked before model dispatch: ${admission.reason}`);
      }
      const endDeadline = Date.now() + 5000;
      while (terminalAnswers.length === terminalCount && Date.now() < endDeadline) await delay(25);
      if (terminalAnswers.length === terminalCount) throw new Error('No finalized agent_end observed');
    }
  } });
} catch (error: any) {
  errors.push(error.stack ?? String(error));
} finally {
  clearTimeout(deadline);
  if (session) {
    try {
      flowBeforeTeardown = await state.readState(stateDirectory);
      policyBeforeTeardown = flowAdapter?.status(mainContext);
      const owned = (flowBeforeTeardown as any).projects[cwd];
      if (owned && !['completed', 'paused', 'cancelled'].includes(owned.status)) await session.prompt('/flow-pause');
      await atomic(join(output, 'snapshot.json'), { schemaVersion: 1, storage: 'OMP supported in-memory snapshot',
        project: cwd, stateDirectory, manager: manager.captureState() });
    } catch (error: any) { errors.push(`snapshot/pause: ${error.message}`); }
    // OMP disposal releases in-memory history. Read terminal tool results
    // before that boundary, even when no later model request occurred.
    if (manager) toolMetrics.observeMessages(manager.getEntries().filter((entry: any) => entry.type === 'message').map((entry: any) => entry.message));
    try { await session.dispose(); } catch (error: any) { errors.push(`dispose: ${error.message}`); }
  }
  authStorage?.close();
  await logTail;
  if (networkAttempts) errors.push(`Blocked unexpected network fetch attempts: ${networkAttempts}`);
  const taskBoard = await listProjectTasks(cwd).catch((error: any) => ({ error: error.message }));
  const flow = await state.readState(stateDirectory).catch((error: any) => ({ error: error.message }));
  // Native ctx.abort reports the generic "Interrupted by user" text for a
  // policy stop too. Preserve that diagnostic, but classify from the actual
  // policy state before teardown. Explicit cancellation and infrastructure
  // errors must never be laundered into an expected resource wait.
  const before = (flowBeforeTeardown as any)?.projects?.[cwd];
  const resourceWait = isExpectedResourceWait({ interrupted, errors, policy: policyBeforeTeardown,
    ownership: before, preflightResourceWait, terminalIssues });
  if (!resourceWait) for (const issue of terminalIssues) errors.push(`Terminal assistant result: ${issue.message}`);
  const summary = {
    schemaVersion: 1, runId, transport: 'adaptive-manual-bridge', physicalModels: 'simulated routing identities; decisions supplied by the external live responder',
    sourceHashes,
    logicalCatalog: catalogue, stageOverrides: cfg.stages ?? {}, syntheticUsage: cfg.usageFixture !== undefined, usageReadCount, usageRevision,
    subscriptionsTested: false, nativeSessionStorage: 'in-memory with explicit JSON snapshot', nativeSubagentsTested: false,
    status: resourceWait ? 'waiting' : errors.length || interrupted ? 'failed' : 'finished', project: cwd, dispatches, modelCalls, toolCalls,
    ...toolMetrics.snapshot(),
    evaluatorBlockedTools: blockedTools, toolErrors,
    networkAttempts, elapsedMs: Date.now() - startedAt, bridgeWaitMs, errors, terminalIssues, preflightResourceWait, terminalAnswers,
    taskBoard, flowBeforeTeardown, policyBeforeTeardown, policyAtLastTransition, flow, snapshot: join(output, 'snapshot.json'),
    limitations: ['Provider HTTP and helper inference are disabled; no real quota or billing data.', 'Shell is restricted to the configured commands; this is not an OS network sandbox.', 'Logical reviewer separation does not prove a distinct physical model.'],
  };
  await atomic(join(output, 'summary.json'), summary);
  await atomic(join(output, 'status.json'), { status: summary.status, summary: join(output, 'summary.json'), snapshot: join(output, 'snapshot.json') });
  console.log(JSON.stringify({ status: summary.status, dispatches, modelCalls, errors: errors.length, summary: join(output, 'summary.json') }));
}
// OMP retains idle timers. Exit only after the actual session teardown and report.
process.exit(errors.length || interrupted ? 1 : 0);
