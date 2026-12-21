import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network forbidden in native routing smoke'); };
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
const { createSkillDescriptionCompressor } = await import('@oh-my-pi/pi-coding-agent/extensibility/skill-descriptions');
const { runSubprocess } = await import('@oh-my-pi/pi-coding-agent/task/executor');
const root = process.env.AI_SETUP_REPO_ROOT!;
const local = (file: string) => import(pathToFileURL(join(root, 'src', file)).href);
const { registerFlowExtension, NATIVE_HINT_QUARANTINE } = await local('omp-adapter.mjs');
const { validateConfig } = await local('config.mjs');
const state = await local('state.mjs');
const { attachProject } = await local('project.mjs');
const { listProjectTasks } = await local('task-store.mjs');
// Match loadProjectContext's canonical-root contract. On macOS /var is an
// alias of /private/var, while durable project ownership is keyed by realpath.
const base = await realpath(await mkdtemp(join(tmpdir(), 'omp-routing-smoke-')));
const artifactsDir = process.argv.includes('--disk-children') ? join(base, 'children') : undefined;
const cwd = join(base, 'project');
const directory = join(base, 'runtime');
execFileSync('git', ['init', '-q', cwd]);
await attachProject(cwd, { apply: true });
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
const registry = new ModelRegistry(authStorage, join(base, 'models.yml'), { settings, ignoreLocalModelConfig: true });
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
const admissions: { kind: string; ages: number[] }[] = [];
const lifecycleEvents: { status: string }[] = [];
const runtimeErrors: unknown[] = [];
const terminalAnswers: string[] = [];
const stageResults: any[] = [];
let mainAdapter: any, mainContext: any;
let quotaClock = Date.now();
let quotas: any[] = [];
const observeQuotas = (fractions: Record<string, number>) => {
  quotaClock++;
  quotas = Object.entries(fractions).map(([poolId, remainingFraction]) => ({
    poolId, source: 'omp:routing-smoke-synthetic', observedAt: new Date(quotaClock).toISOString(),
    windows: [{ id: 'session', remainingFraction, resetAt: new Date(quotaClock + 60_000).toISOString() }],
  }));
};
const handoff = (context: any) => {
  const text = (item: any) => typeof item.content === 'string' ? item.content : item.content?.map((part: any) => part.text ?? '').join('\n') ?? '';
  const message = context.messages.findLast((item: any) => item.role === 'developer' && text(item).includes('# ai-setup runtime handoff'));
  assert.ok(message, 'A successful tool transition must update the next native request within the same user turn');
  assert.doesNotMatch(text(message), /UNTRUSTED_(?:TITLE|BODY)/);
  const state = JSON.parse(text(message).match(/Runtime state: (\{[^\n]+\})/u)?.[1] ?? 'null');
  const system = Array.isArray(context.systemPrompt) ? context.systemPrompt.join('\n') : context.systemPrompt;
  assert.equal(state.snapshotId, system.match(/Runtime snapshot ID: ([a-f0-9-]+)/u)?.[1], 'The handoff belongs to this user turn, not historical context');
  return state;
};
const skill = {
  name: 'routing-fixture', description: 'Inspect the deterministic fixture source, retain all of its recorded exclusions, and return a compact result without broadening the assigned work or changing its files.',
  filePath: join(cwd, 'ROUTING_SKILL.md'), baseDir: cwd, source: 'fixture',
};
await writeFile(skill.filePath, '# Routing fixture\n\nPreserve every recorded exclusion. Read the fixture catalogue only.\n');
await writeFile(join(cwd, 'routing.test.mjs'), `import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
assert.match(await readFile('ROUTING_SKILL.md', 'utf8'), /Preserve every recorded exclusion/);
`);
const mcpFixture = {
  name: 'mcp__routing_fixture_lookup', label: 'Routing fixture lookup', loadMode: 'essential' as const,
  description: 'Inspect the deterministic routing fixture catalogue and return its recorded result.',
  mcpServerName: 'routing_fixture', mcpToolName: 'lookup',
  parameters: { type: 'object' as const, properties: {} },
  execute: async () => ({ content: [{ type: 'text' as const, text: 'fixture' }] }),
};
const factory = (pi: any) => {
  let adapter: any;
  pi.on('before_agent_start', (_event: any, ctx: any) => {
    starts.push({ kind: ctx.agent.kind, id: ctx.agent.id });
    if (ctx.agent.kind === 'main') { mainAdapter = adapter; mainContext = ctx; }
  });
  pi.events.on('task:subagent:lifecycle', (event: any) => { lifecycleEvents.push(event); });
  pi.events.on('ai-setup:admission', (event: any) => { admissions.push(event); });
  adapter = registerFlowExtension(pi, {
    initialWork: 'feature',
    lookup, getSettingsScope: () => findScopedSettings(), loadConfig: async () => config,
    inspectNativeProcesses: (id: string) => listLeftoverProcesses(id, heldShellProcesses(id), []),
    now: () => quotaClock, readUsage: async () => ({ quotas: structuredClone(quotas), diagnostics: [] }),
    lifecycle: {
      beforeStart: (_ctx: any, details: any) => state.claimProject({ directory, ...details }),
      afterStage: (_ctx: any, details: any) => state.transitionProject({ directory, ...details }),
      beginStop: (_ctx: any, details: any) => state.beginStopProject({ directory, ...details }),
      endStop: (_ctx: any, details: any) => state.finishStopProject({ directory, ...details }),
      readState: () => state.readState(directory),
      resume: (_ctx: any, details: any) => state.resumeProject({ directory, ...details }),
    },
  });
  pi.on('tool_result', (event: any) => { if (event.toolName === 'flow_stage') stageResults.push(event.details); });
  pi.on('agent_end', (event: any, ctx: any) => {
    if (ctx.agent.kind === 'main' && !event.willContinue && !event.awaitingAsyncWork) {
      terminalAnswers.push([...event.messages].reverse().find((message: any) => message.role === 'assistant')?.stopReason ?? 'missing');
    }
  });
};
const { session, eventBus } = await createAgentSession({
  cwd, agentDir: join(base, 'agent'), settings, model: registry.find('mock', 'planner'), modelRegistry: registry, authStorage,
  getApiKey: async () => 'mock-not-a-credential', sessionManager: SessionManager.inMemory(cwd),
  extensions: [factory], disableExtensionDiscovery: true, enableMCP: false, noContextFiles: true,
  toolNames: ['write', 'eval', 'bash'], mcpTools: [mcpFixture], skills: [skill], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [],
  cacheWarming: 'off', deferHintCompression: false, autoTitle: false,
});
const compressor = createSkillDescriptionCompressor(registry, settings, { getCostGate: () => session.costGate });
const closeAfterReport = process.argv.includes('--close-after-report');
let disposed = false;
try {
  await initializeExtensions(session, {
    reportSendError: (_action, error) => { throw error; }, reportRuntimeError: error => { runtimeErrors.push(error); },
  });
  assert.equal(session.skills[0].description, skill.description);
  assert.ok(session.renderedSkills[0].description.length < skill.description.length);
  assert.match((await session.buildUserSkillPrompt(skill, { args: 'Inspect the fixture.' })).message, /Preserve every recorded exclusion/);
  assert.ok(session.getAllToolNames().includes(mcpFixture.name));
  assert.ok(session.getAdvertisedEvalPreludes().some(prelude => prelude.name === 'routing_fixture'));
  observeQuotas({ planner: 0, worker: 0.8, reviewer: 0 });
  await session.prompt('Discuss the feature when a capable planning model becomes available.');
  assert.equal(mainAdapter.status(mainContext).status, 'waiting');
  assert.equal(mainAdapter.status(mainContext).mode, 'intake');
  assert.equal(admissions.at(-1)?.kind, 'quota-exhausted');
  assert.deepEqual(admissions.at(-1)?.ages, [0, 0]);
  assert.equal(models.reduce((total, model) => total + model.calls.length, 0), 0, 'Quota admission stops before the first dispatch.');
  assert.equal((await state.readState(directory)).projects[cwd], undefined);
  assert.equal((await listProjectTasks(cwd)).activeTaskId, null);
  observeQuotas({ planner: 0.95, worker: 0.8, reviewer: 0.7 });
  await session.prompt('Discuss a small feature; do not make a task card by hand.');
  assert.equal(admissions.at(-1)?.kind, 'selected');
  assert.equal((await state.readState(directory)).projects[cwd], undefined, 'Discussion does not acquire task ownership.');
  assert.equal((await listProjectTasks(cwd)).activeTaskId, null);
  const intakeEffect = join(cwd, 'intake-write-effect.txt');
  models[0].push({ content: [{ type: 'toolCall', id: 'intake-write', name: 'write', arguments: { path: intakeEffect, content: 'must not be written' } }] });
  await session.prompt('Exercise the rejected intake write.');
  await assert.rejects(readFile(intakeEffect), { code: 'ENOENT' });
  assert.equal((await state.readState(directory)).projects[cwd], undefined);
  // Two tool calls in successive model replies to a single prompt. An early
  // execution phase must be declined without aborting the native agent loop.
  models[0].push({ content: [{ type: 'toolCall', id: 'premature-routine', name: 'flow_stage', arguments: { stage: 'routine' } }] });
  models[0].push({ content: [{ type: 'toolCall', id: 'chat-activation', name: 'flow_task', arguments: {
    action: 'activate', title: 'Native chat feature UNTRUSTED_TITLE', body: 'Result: checked fixture.\nApproach agreed in the conversation. Follow the scripted fixture only. UNTRUSTED_BODY', work: 'feature',
  } }] });
  await session.prompt('Activate the agreed feature yourself and keep its bookkeeping.');
  assert.equal(stageResults.at(-1)?.status, 'blocked');
  assert.match(stageResults.at(-1).reason, /flow_task.*activate/);
  const nativeTask = (await listProjectTasks(cwd)).activeTaskId;
  assert.ok(nativeTask);
  const activatedContext = models[0].calls.at(-1)!.context;
  for (const name of ['flow_task', 'flow_stage']) {
    assert.equal(activatedContext.tools?.find(tool => tool.name === name)?.strict, false,
      `OMP must preserve explicit strict: false on ${name} in the provider context`);
  }
  assert.equal(handoff(activatedContext).taskId, nativeTask);
  assert.equal(handoff(activatedContext).mode, 'work');
  assert.equal(handoff(activatedContext).assessment.complexity, 'medium');
  assert.equal((await state.readState(directory)).projects[cwd].taskId, nativeTask);
  const plannerSetupCalls = models[0].calls.length;
  await session.prompt('Return one word.');
  assert.equal(models[0].calls.length, plannerSetupCalls + 1);
  assert.equal(session.model?.id, 'planner');
  models[0].push({ content: [{ type: 'toolCall', id: 'tool-implementation-stage', name: 'flow_stage', arguments: { stage: 'implement' } }] });
  await session.prompt('Select implementation and return another word in the same user turn.');
  assert.equal(session.model?.id, 'worker');
  assert.equal(models[1].calls.length, 1);
  assert.equal(handoff(models[1].calls.at(-1)!.context).stage, 'implement');
  assert.equal(handoff(models[1].calls.at(-1)!.context).taskId, nativeTask);
  assert.equal((await state.readState(directory)).projects[cwd].workAssessment.risk, 'medium');
  // The planner is unavailable. The remaining strong model must stay
  // independent even when an optional escalation is requested by the worker.
  observeQuotas({ planner: 0, worker: 0.8, reviewer: 0.7 });
  models[1].push({ content: [{ type: 'toolCall', id: 'optional-escalation', name: 'flow_stage', arguments: { stage: 'escalate' } }] });
  await session.prompt('Try the optional transition and continue the current assignment if declined.');
  assert.equal(stageResults.at(-1)?.code, 'reviewer-conflict');
  assert.equal(stageResults.at(-1)?.continued, true);
  assert.equal(stageResults.at(-1)?.status, 'blocked');
  assert.equal(session.model?.id, 'worker');
  assert.equal(handoff(models[1].calls.at(-1)!.context).stage, 'implement');
  assert.equal(models[1].calls.length, 3);
  assert.equal((await state.readState(directory)).projects[cwd].status, 'running');
  observeQuotas({ planner: 0.95, worker: 0.8, reviewer: 0.7 });
  settings.overrideModelRoles({ smol: `mock/${hintModel.id}`, tiny: `mock/${hintModel.id}` });
  lookup('retry.fallbackChains')!.override(settings, { ...lookup('retry.fallbackChains')!.get(settings), smol: [`mock/${hintModel.id}`] });
  assert.equal(compressor.modelKey(), undefined, 'Successful phase routing must keep native hints quarantined.');
  await assert.rejects(compressor.compress('routing-fixture', skill.description, 'Compress the fixture.'), /No smol or tiny model available/);

  // Only --disk-children supplies the native executor with a directory for
  // child histories. The coordinator always stays in memory.
  if (artifactsDir) await mkdir(artifactsDir);
  const childIds = ['SmokeChild0', 'SmokeChild1'];
  const results = await Promise.all(childIds.map(async (id, index) => {
    const route = await session.extensionRunner!.emitBeforeSubagentSpawn({ type: 'before_subagent_spawn',
      agent: 'smoke-child', invocationKind: 'task', patterns: ['mock/worker'], parentToolCallId: 'native-child-call', itemIndex: index });
    assert.notEqual(route?.block, true);
    assert.deepEqual(route?.model, ['mock/worker']);
    return runSubprocess({ cwd, artifactsDir,
      agent: { name: 'smoke-child', source: 'bundled', description: 'Native child fixture', systemPrompt: 'Return one word.', tools: [] },
      task: 'Return CHILD_COMPLETE.', index, id, parentToolCallId: 'native-child-call',
      modelOverride: route?.model, parentActiveModelPattern: 'mock/worker', settings, modelRegistry: registry, authStorage,
      getApiKey: async () => 'mock-not-a-credential', preloadedPreparedExtensions: session.preparedExtensions,
      eventBus, subagentEventBus: eventBus, enableMCP: false, enableLsp: false, enableIrc: false, noContextFiles: true,
      contextFiles: [], skills: [], rules: [], promptTemplates: [], maxRuntimeMs: 4000,
    });
  }));
  assert.ok(results.every(result => result.exitCode === 0), JSON.stringify(results.map(result => ({
    id: result.id, exitCode: result.exitCode, error: result.error, stderr: result.stderr,
  }))));
  assert.equal(models[1].calls.length, 5, 'The main worker and both native children must dispatch');
  assert.equal(starts.filter(event => event.kind === 'sub').length, 2);
  assert.equal(lifecycleEvents.filter(event => event.status === 'started').length, 2);
  assert.equal(lifecycleEvents.filter(event => event.status === 'completed').length, 2);
  assert.equal(mainAdapter.status(mainContext).admittedRouting.escalationDeclined, true,
    'Dispatching and settling the children must preserve the previous refusal in this phase.');
  if (artifactsDir) {
    for (const id of childIds) {
      const history = await readFile(join(artifactsDir, `${id}.jsonl`), 'utf8');
      const messages = history.trim().split('\n').map(line => JSON.parse(line).message);
      const answer = messages.findLast(message => message?.role === 'assistant');
      assert.equal(answer?.model, 'worker', `Expected a saved worker response for ${id}`);
      assert.equal(answer.stopReason, 'stop', `Unfinished response for ${id}`);
      assert.ok(answer.content.some((part: { text?: string }) => part.text === 'worker completed'), `Missing reply for ${id}`);
    }
  }
  assert.equal(compressor.modelKey(), undefined);
  assert.equal(hintModel.calls.length, 0);
  observeQuotas({ planner: 0.95, worker: 0.8, reviewer: 0 });
  models[1].push({ content: [{ type: 'toolCall', id: 'tool-review-stage', name: 'flow_stage', arguments: { stage: 'review' } }] });
  await session.prompt('Select independent review; wait if its resource is exhausted.');
  assert.equal(stageResults.at(-1).status, 'waiting', 'The native tool signal cancellation must not erase the committed quota decision.');
  assert.match(stageResults.at(-1).reason, /quota recovery/);
  assert.equal(mainAdapter.status(mainContext).status, 'waiting');
  assert.equal(mainAdapter.status(mainContext).stage, 'review');
  assert.equal((await state.readState(directory)).projects[cwd].status, 'waiting');
  assert.equal((await state.readState(directory)).projects[cwd].stage, 'review');
  assert.equal(models[2].calls.length, 0);
  assert.deepEqual(lookup('retry.fallbackChains')!.get(settings).default, []);
  const waitingCounts = models.map(model => model.calls.length);
  await session.prompt('Continue the same review only if its resource is available.');
  assert.deepEqual(models.map(model => model.calls.length), waitingCounts, 'Waiting admission dispatches neither the reviewer nor a weak fallback.');
  assert.equal(mainAdapter.status(mainContext).status, 'waiting');
  quotaClock += 60_001;
  observeQuotas({ planner: 0.95, worker: 0.8, reviewer: 0.7 });
  models[2].push({ content: [{ type: 'toolCall', id: 'tool-review-recovered', name: 'flow_stage', arguments: { stage: 'review' } }] });
  await session.prompt('Continue this same task after fresh quota recovery; confirm review and return a word.');
  assert.equal(session.model?.id, 'reviewer', 'Independent review excludes every previously admitted planner/worker fallback.');
  assert.equal(handoff(models[2].calls.at(-1)!.context).stage, 'review');
  assert.equal(handoff(models[2].calls.at(-1)!.context).taskId, nativeTask);
  assert.equal((await listProjectTasks(cwd)).activeTaskId, nativeTask);
  assert.equal((await state.readState(directory)).projects[cwd].status, 'running');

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
  assert.equal(models[0].calls.length, plannerSetupCalls + 3);
  assert.equal(models[1].calls.length, 6);
  assert.equal(session.model?.id, 'planner');

  const command = 'node --test routing.test.mjs';
  models[0].push({ content: [{ type: 'toolCall', id: 'verify-stage', name: 'flow_stage', arguments: { stage: 'verify', checks: [command] } }] });
  models[1].push({ content: [{ type: 'toolCall', id: 'verify-routing', name: 'bash', arguments: { command } }] });
  await session.prompt('Verify that the fixture still records its exclusions.');
  assert.equal(session.model?.id, 'worker');
  const check = models[1].calls.at(-1)!.context.messages.findLast((item: any) => item.role === 'toolResult' && item.toolName === 'bash');
  assert.equal(check?.isError, false);
  await session.prompt('/flow-stage review');
  assert.equal(session.model?.id, 'reviewer');
  const endsBeforeAbort = terminalAnswers.length;
  models[2].push({ content: [{ type: 'toolCall', id: 'interrupted-finish', name: 'flow_task', arguments: {
    action: 'finish', progress: 'Prepared result; the following report is deliberately aborted.',
  } }] });
  models[2].push({ content: [], stopReason: 'aborted' });
  await session.prompt('Exercise an interrupted final report.');
  for (let attempt = 0; attempt < 200 && terminalAnswers.length === endsBeforeAbort; attempt++) await delay(5);
  assert.equal(terminalAnswers.at(-1), 'aborted');
  assert.equal(handoff(models[2].calls.at(-1)!.context).completionPending, true);
  const interrupted = await listProjectTasks(cwd);
  assert.equal(interrupted.activeTaskId, nativeTask, 'An aborted answer cannot complete its task.');
  assert.doesNotMatch(interrupted.activeTask.body, /deliberately aborted/);
  assert.notEqual((await state.readState(directory)).projects[cwd].status, 'completed');

  await session.prompt('/flow-stage review');
  models[2].push({ content: [{ type: 'toolCall', id: 'checked-finish', name: 'flow_task', arguments: {
    action: 'finish', progress: 'Checked fixture: native routing and both children passed; independent review complete.',
  } }] });
  await session.prompt('Record the checked result and return the final report.');
  if (closeAfterReport) {
    // OMP print mode disposes the session as soon as the prompt returns.
    await session.dispose();
    disposed = true;
  } else {
    // Completion publishes the task card before finalizing runtime state.
    // Wait for both sides instead of treating the intermediate card write as
    // proof that ownership has already been released.
    for (let attempt = 0; attempt < 200; attempt++) {
      const task = await listProjectTasks(cwd);
      const owner = (await state.readState(directory)).projects[cwd];
      if (task.activeTaskId === null && owner?.status === 'completed' && owner.drained === true) break;
      await delay(5);
    }
  }
  assert.equal((await state.readState(directory)).projects[cwd].status, 'completed');
  assert.equal((await state.readState(directory)).projects[cwd].drained, true);
  const finished = await listProjectTasks(cwd);
  assert.equal(finished.activeTaskId, null);
  assert.equal(finished.tasks.find((task: any) => task.id === nativeTask).section, 'Готово');
  assert.equal(hintModel.calls.length, 0);
  if (!closeAfterReport) {
    await session.prompt('Discuss a future idea without activating it.');
    assert.equal((await listProjectTasks(cwd)).activeTaskId, null, 'The same chat returns to discussion without starting the next task.');
    assert.equal((await state.readState(directory)).projects[cwd].status, 'completed');
  }
} finally {
  if (!disposed) await session.dispose();
  assert.equal(compressor.modelKey(), undefined);
  assert.equal(hintModel.calls.length, 0);
  authStorage.close();
  await rm(base, { recursive: true, force: true });
}
// The host can report a shutdown-hook failure without rejecting dispose().
// Assert after teardown as well so a swallowed host error cannot pass the check.
assert.deepEqual(runtimeErrors, []);
assert.equal(networkAttempts, 0);
console.log(JSON.stringify({ nativeRouting: 'passed', preDispatchStop: 'quota-exhausted', routineBeforeActivation: 'recovered in same turn',
  optionalEscalation: 'declined with writer and reviewer preserved',
  mainDispatches: models.reduce((total, model) => total + model.calls.length, 0) - 2,
  modelTransition: 'intake -> planner -> worker -> reviewer -> planner -> worker -> reviewer' +
    (closeAfterReport ? '' : ' -> intake'), closeAfterReport,
  memoryChildren: artifactsDir ? 0 : 2, diskChildren: artifactsDir ? 2 : 0, childDispatches: 2,
  childStorage: artifactsDir ? 'disk' : 'in-memory', mixedPhaseBatch: 'blocked', nativeHintCalls: hintModel.calls.length,
  skillsAndMcp: 'preserved', classifiedWork: 'feature', independentReview: 'passed', chatActivation: 'passed', sameTurnStateHandoff: 'passed',
  intakeWrites: 'blocked', interruptedFinish: 'blocked', terminalFinish: 'passed',
  syntheticQuota: { intakeAdmission: 'zero dispatch', toolStop: 'waiting preserved', demandingPhase: 'review retained',
    depletedAdmission: 'zero dispatch', recovery: 'fresh snapshot; same task reviewer' }, networkAttempts }));
// The pinned host keeps idle background timers after disposal. Only leave here
// after every assertion and awaited cleanup succeeded; never exit in finally.
process.exit(0);
