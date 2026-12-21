import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network forbidden in native recovery probe'); };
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
// Copy this maintainer-only script into the pinned OMP runtime and execute with
// Bun plus AI_SETUP_REPO_ROOT. AI_SETUP_PROBE_ROOT optionally selects a fresh
// external output directory. All authentication and model identities are fixtures.
const base = process.env.AI_SETUP_PROBE_ROOT ?? await mkdtemp(join(tmpdir(), 'ai-setup-native-recovery-'));
await mkdir(base, { recursive: true });
await mkdir(join(base, 'project'));
await mkdir(join(base, 'agent'));
process.env.PI_CODING_AGENT_DIR = join(base, 'agent');
await writeFile(join(base, 'project', 'formatter.mjs'), 'export const normalizeLabel = value => value;\n');
await writeFile(join(base, 'project', 'check.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { normalizeLabel } from './formatter.mjs';\ntest('trim and lowercase', () => assert.equal(normalizeLabel('  HELLO '), 'hello'));\n");
const { createToolMetrics } = await import(pathToFileURL(join(root, 'scripts', 'eval', 'tool-metrics.mjs')).href);
const metrics = createToolMetrics();
const local = (file: string) => import(pathToFileURL(join(root, 'src', file)).href);
const { registerFlowExtension, NATIVE_HINT_QUARANTINE } = await local('omp-adapter.mjs');
const { validateConfig } = await local('config.mjs');
const state = await local('state.mjs');
const { attachProject } = await local('project.mjs');
const { listProjectTasks } = await local('task-store.mjs');
const cwd = await realpath(join(base, 'project'));
const directory = join(base, 'state');
execFileSync('git', ['init', '-q', cwd]);
await attachProject(cwd, { apply: true });
const queues: any[][] = [[], [], []];
const models = ['planner', 'worker', 'reviewer'].map((id, index) => createMockModel({ id, handler: (context: any) => {
  metrics.observeMessages(context.messages);
  const response = queues[index].shift() ?? { content: [`${id} scripted probe checkpoint`] };
  metrics.acceptResponse(response.content);
  return response;
} }));
const authStorage = await AuthStorage.create(':memory:');
await authStorage.credentials.set('mock', { type: 'oauth', access: 'probe-fixture-not-a-credential', refresh: 'no-refresh', expires: Date.now() + 86_400_000 });
const settings = Settings.isolated({ 'retry.modelFallback': false, 'lsp.enabled': false,
  'task.workerThreads': 0, 'providers.cacheWarming': 'off', 'task.isolation.mode': 'none' });
settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
const registry = new ModelRegistry(authStorage, join(base, 'models.yml'), { settings, ignoreLocalModelConfig: true });
registry.registerProvider('mock', { api: 'recovery-native-probe', baseUrl: 'https://mock.invalid',
  oauth: { name: 'Probe fixture', login: async () => { throw new Error('No login'); }, refreshToken: async () => { throw new Error('No refresh'); }, getApiKey: (value: any) => value.access },
  models: models.map(model => ({ id: model.id, name: model.name, reasoning: false, input: ['text'], cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens })),
  streamSimple: (model: any, context: any, options: any) => models.find(item => item.id === model.id)!.stream(model, context, options),
});
const config = validateConfig({ schemaVersion: 1, models: models.map((model, index) => ({
  id: `mock/${model.id}`, provider: 'mock', modelId: model.id, physicalModel: `simulated-${model.id}`,
  accountId: 'probe', poolId: model.id, billing: 'subscription', enabled: true,
  tier: index === 1 ? 'standard' : 'strong', capabilities: ['code', 'tools'],
})), stages: { plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] } } });
const results: any[] = [], transitions: any[] = [], terminal: any[] = [], runtimeErrors: string[] = [];
let adapter: any, mainContext: any;
const factory = (pi: any) => {
  pi.on('before_agent_start', (_event: any, ctx: any) => { if (ctx.agent.kind === 'main') mainContext = ctx; });
  adapter = registerFlowExtension(pi, {
    lookup, getSettingsScope: () => findScopedSettings(), loadConfig: async () => config,
    inspectNativeProcesses: (id: string) => listLeftoverProcesses(id, heldShellProcesses(id), []),
    readUsage: async () => ({ quotas: [], diagnostics: [] }),
    lifecycle: {
      beforeStart: (_ctx: any, details: any) => state.claimProject({ directory, ...details }),
      afterStage: async (_ctx: any, details: any) => { transitions.push({ stage: details.stage, status: details.status }); return state.transitionProject({ directory, ...details }); },
      beginStop: (_ctx: any, details: any) => state.beginStopProject({ directory, ...details }),
      endStop: (_ctx: any, details: any) => state.finishStopProject({ directory, ...details }),
      readState: () => state.readState(directory),
      resume: (_ctx: any, details: any) => state.resumeProject({ directory, ...details }),
    },
  });
  pi.on('tool_result', (event: any) => { results.push(event); });
  pi.on('agent_end', (event: any) => {
    metrics.observeMessages(event.messages);
    if (!event.willContinue && !event.awaitingAsyncWork) terminal.push([...event.messages].reverse().find((message: any) => message.role === 'assistant'));
  });
};
const manager = SessionManager.inMemory(cwd);
const { session } = await createAgentSession({
  cwd, agentDir: join(base, 'agent'), settings, model: registry.find('mock', 'planner'), modelRegistry: registry, authStorage,
  getApiKey: async () => 'probe-fixture-not-a-credential', sessionManager: manager,
  extensions: [factory], disableExtensionDiscovery: true, enableMCP: false, enableLsp: false, enableIrc: false,
  noContextFiles: true, toolNames: ['read', 'write', 'bash'],
  skills: [], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [], spawns: '',
  cacheWarming: 'off', deferHintCompression: false, autoTitle: false,
});
let seq = 0;
const call = (model: number, name: string, args: any) => queues[model].push({ content: [{ type: 'toolCall', id: `probe-${++seq}`, name, arguments: args }] });
const invariant = async (task: string) => {
  assert.equal((await listProjectTasks(cwd)).activeTaskId, task);
  assert.notEqual((await state.readState(directory)).projects[cwd].status, 'completed');
  assert.equal(adapter.status(mainContext).completionPending, false);
};
try {
  await initializeExtensions(session, { reportSendError: (_action: any, error: any) => { runtimeErrors.push(String(error)); }, reportRuntimeError: (error: any) => { runtimeErrors.push(String(error)); } });
  call(0, 'flow_task', { action: 'activate', title: 'Native recovery probe', body: 'Agreed probe: recover from native command failure; review feedback returns to implementation; finish only after checks.', work: 'feature' });
  await session.prompt('Activate the agreed probe task.');
  const task = (await listProjectTasks(cwd)).activeTaskId;
  assert.ok(task);
  const command = 'node --test check.mjs';
  call(0, 'flow_stage', { stage: 'verify', checks: [command] });
  await session.prompt('Run the baseline check to observe the known formatter bug.');
  assert.equal(session.model?.id, 'worker');
  call(1, 'bash', { command });
  await session.prompt('Execute the baseline check; its failure is recoverable and does not finish the task.');
  const failingCheck = results.findLast(result => result.toolName === 'bash');
  assert.equal(failingCheck.isError, true);
  assert.match(JSON.stringify(failingCheck.content), /ERR_ASSERTION|AssertionError|not ok/);
  assert.equal(adapter.status(mainContext).status, 'selected');
  assert.equal(terminal.at(-1)?.stopReason, 'stop');
  await invariant(task);
  call(1, 'flow_stage', { stage: 'implement' });
  await session.prompt('Return to implementation after the failed check.');
  call(1, 'write', { path: 'formatter.mjs', content: "export const normalizeLabel = value => value.trim().toLowerCase();\n" });
  await session.prompt('Implement the first correction.');
  call(1, 'flow_stage', { stage: 'verify', checks: [command] });
  await session.prompt('Select verify.');
  call(1, 'bash', { command });
  await session.prompt('Verify the first correction.');
  assert.equal(results.findLast(result => result.toolName === 'bash').isError, false);
  call(1, 'flow_stage', { stage: 'review' });
  await session.prompt('Select independent review.');
  assert.equal(session.model?.id, 'reviewer');
  const original = await readFile(join(cwd, 'formatter.mjs'), 'utf8');
  const writesBeforeBlock = results.filter(result => result.toolName === 'write').length;
  call(2, 'write', { path: 'formatter.mjs', content: 'must not be written\n' });
  await session.prompt('Exercise the rejected direct repair during independent review.');
  assert.equal(await readFile(join(cwd, 'formatter.mjs'), 'utf8'), original);
  assert.equal(results.filter(result => result.toolName === 'write').length, writesBeforeBlock, 'Policy block does not execute the write tool');
  const blockedWrite = models[2].calls.at(-1)!.context.messages.findLast((message: any) => message.role === 'toolResult' && message.toolName === 'write');
  assert.equal(blockedWrite?.isError, true);
  assert.match(JSON.stringify(blockedWrite.content), /Independent review reports findings/);
  assert.equal(adapter.status(mainContext).stage, 'review');
  await invariant(task);
  call(2, 'flow_task', { action: 'update', progress: 'Review found repeated whitespace is not normalized. Return to implement, add regression, then verify and review again. This is scripted fixture feedback.' });
  await session.prompt('Record the review finding in the current task.');
  call(2, 'flow_stage', { stage: 'implement' });
  await session.prompt('Return to implementation for the review finding.');
  assert.equal(session.model?.id, 'worker');
  await invariant(task);
  call(1, 'write', { path: 'formatter.mjs', content: "export const normalizeLabel = value => value.trim().toLowerCase().replace(/\\s+/gu, ' ');\n" });
  await session.prompt('Fix repeated whitespace.');
  call(1, 'write', { path: 'check.mjs', content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { normalizeLabel } from './formatter.mjs';\ntest('trim and lowercase', () => assert.equal(normalizeLabel('  HELLO '), 'hello'));\ntest('repeat whitespace', () => assert.equal(normalizeLabel('  HELLO \\t  WORLD '), 'hello world'));\n" });
  await session.prompt('Add the regression check.');
  call(1, 'flow_stage', { stage: 'verify', checks: [command] });
  await session.prompt('Verify again after the correction.');
  call(1, 'bash', { command });
  await session.prompt('Execute the final two checks.');
  assert.equal(results.findLast(result => result.toolName === 'bash').isError, false);
  call(1, 'flow_stage', { stage: 'review' });
  await session.prompt('Repeat independent review.');
  assert.equal(session.model?.id, 'reviewer');
  assert.equal(adapter.status(mainContext).taskId, task);
  assert.deepEqual(adapter.status(mainContext).authorPhysicalModels.sort(), ['simulated-planner', 'simulated-worker']);
  call(2, 'flow_task', { action: 'finish', progress: 'Scripted native recovery probe passed: native command failure preserved task, direct review write blocked, review finding corrected and both checks passed.' });
  await session.prompt('Finish with the checked probe report.');
  // The card moves before the owner can commit completion. The native
  // agent_end handler can still be writing state after prompt() returns.
  for (let attempt = 0; attempt < 200; attempt++) {
    const owner = (await state.readState(directory)).projects[cwd];
    if (owner?.status === 'completed' && owner.drained === true) break;
    await delay(5);
  }
  assert.equal((await listProjectTasks(cwd)).activeTaskId, null);
  const completed = (await state.readState(directory)).projects[cwd];
  assert.equal(completed.status, 'completed');
  assert.equal(completed.drained, true);
  assert.equal(networkAttempts, 0);
  assert.deepEqual(runtimeErrors, []);
  const history = manager.getEntries().filter((entry: any) => entry.type === 'message').map((entry: any) => entry.message);
  metrics.observeMessages(history);
  assert.equal(metrics.snapshot().attemptedToolCalls, seq);
  assert.equal(metrics.snapshot().reportedToolErrors, 2, 'The failed command and policy-denied write both reached real model history.');
  const restoredMetrics = createToolMetrics(history);
  restoredMetrics.observeMessages(history);
  assert.equal(restoredMetrics.snapshot().attemptedToolCalls, 0);
  assert.equal(restoredMetrics.snapshot().reportedToolErrors, 0);
  assert.equal(restoredMetrics.snapshot().toolMetricsBaselineCallIds, seq);
  const summary = { status: 'passed', nativeRuntime: 'OMP19.3.0', method: 'scripted native probe, not adaptive coding eval',
    checks: { commandFailureRecovered: true, directReviewWriteBlocked: true, taskIdentityPreserved: true, feedbackLoop: 'review -> implement -> verify -> review', prematureFinish: false, nativeDrained: true },
    modelCalls: Object.fromEntries(models.map(model => [model.id, model.calls.length])), toolCalls: results.length,
    expectedToolErrors: results.filter(result => result.isError).map(result => result.toolName), policyBlockedTools: ['write'],
    ...metrics.snapshot(), restoredMetrics: restoredMetrics.snapshot(),
    finalProjectTests: 2, networkAttempts, runtimeErrors, transitions,
    limitations: ['Scripted answers and simulated physical identities.', 'No subscription/provider inference.', 'Supported in-memory SessionManager; disk-backed sessions not tested.'] };
  await writeFile(join(base, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  await writeFile(join(base, 'tool-results.json'), JSON.stringify(results, null, 2) + '\n');
  console.log(JSON.stringify({ ...summary, outputDirectory: base }));
} finally {
  await session.dispose(); authStorage.close();
}
process.exit(0);
