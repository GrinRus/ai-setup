import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

let networkAttempts = 0;
globalThis.fetch = async () => { networkAttempts++; throw new Error('Network forbidden in native restart smoke'); };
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
const { runSubprocess } = await import('@oh-my-pi/pi-coding-agent/task/executor');
const root = process.env.AI_SETUP_REPO_ROOT!;
const local = (file: string) => import(pathToFileURL(join(root, 'src', file)).href);
const { registerFlowExtension, NATIVE_HINT_QUARANTINE } = await local('omp-adapter.mjs');
const { validateConfig } = await local('config.mjs');
const state = await local('state.mjs');
const { attachProject } = await local('project.mjs');
const { listProjectTasks } = await local('task-store.mjs');

// check-omp-host runs two separate Bun processes in the same disposable root.
// Only the first may create it. The second must find the exact saved session.
const drop = process.argv[2] === '--drop';
assert.ok(drop || process.argv[2] === '--reopen');
const scratch = process.env.AI_SETUP_PROBE_ROOT!;
if (drop) await mkdir(scratch, { mode: 0o700 });
const base = await realpath(scratch);
const cwd = join(base, 'project');
const directory = join(base, 'state');
process.env.AI_SETUP_STATE_DIR = directory;
const pendingWrite = process.argv.includes('--pending-write');
const divergentWrite = process.argv.includes('--divergent-write');
assert.ok(!divergentWrite || pendingWrite);
const automatic = process.argv.includes('--automatic') || pendingWrite;
const { createJournal, inspectCrash } = await local('operation-journal.mjs');
const journalFile = automatic ? (drop ? await createJournal(cwd) : await readFile(join(base, 'journal'), 'utf8')) : undefined;
if (automatic && drop) await writeFile(join(base, 'journal'), journalFile!);
const sessions = join(base, 'sessions');
const artifactsDir = join(base, 'children');
const inventory = join(cwd, 'inventory.json');
const receipt = join(cwd, 'receipt.txt');
const marker = join(base, 'after-write.json');
if (drop) {
  execFileSync('git', ['init', '-q', cwd]);
  await attachProject(cwd, { apply: true });
  await mkdir(sessions);
  await mkdir(artifactsDir);
  await writeFile(inventory, '{"amount":41}\n');
  execFileSync('git', ['add', 'inventory.json'], { cwd });
}
const snapshot = await state.readState(directory);
const original = snapshot.projects[cwd];
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const journalRows = async () => {
  const contents = await readFile(journalFile!, 'utf8');
  assert.ok(contents.endsWith('\n'), 'The journal must contain complete records');
  const [header, ...records] = contents.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(header.version, 1);
  let previous = sha(JSON.stringify(header));
  for (const [index, row] of records.entries()) {
    const { digest, ...body } = row;
    assert.equal(body.sequence, index + 1);
    assert.equal(body.previous, previous);
    assert.equal(digest, sha(JSON.stringify(body)));
    previous = digest;
  }
  assert.equal(await readFile(journalFile! + '.head', 'utf8'), previous);
  return { contents, records };
};
if (pendingWrite && !drop) {
  // This is a separate process. Check the disk before creating an OMP session
  // or issuing a model request, exactly where the launcher's gate runs.
  const written = JSON.parse(await readFile(marker, 'utf8'));
  assert.equal(original.pid, written.pid);
  assert.equal(original.operationJournal, journalFile);
  assert.deepEqual(written.childStates, ['started']);
  const { contents, records } = await journalRows();
  const intent = records.at(-1);
  assert.equal(intent.type, 'begin');
  assert.equal(intent.tool, 'write');
  assert.equal(intent.actor, 'worker');
  assert.deepEqual(intent.files.map((entry: string[]) => entry[0]), ['inventory.json']);
  assert.equal(intent.id, written.id);
  assert.equal(records.filter((row: any) => row.type === 'done' && row.id === intent.id).length, 0);
  const contentsAfterRestart = await readFile(inventory, 'utf8');
  const metadataAfterRestart = await stat(inventory, { bigint: true });
  assert.deepEqual(JSON.parse(contentsAfterRestart), { amount: 48 });
  assert.equal(sha(contentsAfterRestart), written.hash);
  assert.equal(intent.expected, 'sha256:' + written.hash);
  assert.equal(String(metadataAfterRestart.ino), written.inode);
  assert.equal(String(metadataAfterRestart.size), written.size);
  assert.equal(String(metadataAfterRestart.mtimeNs), written.mtime);
  assert.equal(String(metadataAfterRestart.ctimeNs), written.ctime);
  await assert.rejects(readFile(receipt), { code: 'ENOENT' });
  assert.equal(networkAttempts, 0);
  if (divergentWrite) {
    // Simulate an unrelated change after the crash. The actual bytes match
    // neither the original state nor the pending write's expected result.
    await writeFile(inventory, '{"amount":49}\n');
    const changed = await stat(inventory, { bigint: true });
    await assert.rejects(inspectCrash({ root: cwd, pid: original.pid, journal: journalFile }),
      /unconfirmed write/u);
    assert.deepEqual(await state.readState(directory), snapshot);
    assert.equal(await readFile(journalFile!, 'utf8'), contents);
    assert.equal(await readFile(inventory, 'utf8'), '{"amount":49}\n');
    const after = await stat(inventory, { bigint: true });
    assert.deepEqual([after.ino, after.size, after.mtimeNs, after.ctimeNs],
      [changed.ino, changed.size, changed.mtimeNs, changed.ctimeNs]);
    await assert.rejects(readFile(receipt), { code: 'ENOENT' });
    assert.equal(networkAttempts, 0);
    console.log(JSON.stringify({ nativeUnconfirmedConflict: 'passed', pending: 'write',
      recovery: 'blocked', modelCalls: 0, networkAttempts }));
    process.exit(0);
  }
}
let recoveryTicket: string | undefined;
if (automatic && !drop) {
  const inspected = await inspectCrash({ root: cwd, pid: original.pid, journal: journalFile });
  assert.equal(inspected.sessionPath, original.sessionPath);
  if (pendingWrite) assert.notEqual(inspected.evidence, undefined);
  recoveryTicket = JSON.stringify({ pid: original.pid, revision: inspected.revision, evidence: inspected.evidence });
}
const manager = drop ? SessionManager.create(cwd, sessions)
  : await SessionManager.open(original.sessionPath, sessions, undefined, { throwIfMissing: true });
const models = ['planner', 'worker', 'reviewer'].map(id => createMockModel({ id, handler: { content: [`${id} completed`] } }));
const authStorage = await AuthStorage.create(':memory:');
await authStorage.credentials.set('mock', {
  type: 'oauth', access: 'mock-not-a-credential', refresh: 'mock-no-refresh', expires: Date.now() + 86_400_000,
});
const settings = Settings.isolated({ 'retry.modelFallback': false, 'lsp.enabled': false,
  'task.workerThreads': 0, 'providers.cacheWarming': 'off', 'task.isolation.mode': 'none' });
// Mirror the launcher's pre-construction overlay, including non-interactive
// sessions whose hint work starts before session_start.
settings.overrideModelRoles(NATIVE_HINT_QUARANTINE.modelRoles);
lookup('retry.fallbackChains')!.override(settings, NATIVE_HINT_QUARANTINE.retry.fallbackChains);
const registry = new ModelRegistry(authStorage, join(base, 'models.yml'), { settings, ignoreLocalModelConfig: true });
registry.registerProvider('mock', {
  api: 'mock-restart-smoke', baseUrl: 'https://mock.invalid',
  oauth: {
    name: 'Mock fixture', login: async () => { throw new Error('No real login'); },
    refreshToken: async () => { throw new Error('No real refresh'); }, getApiKey: value => value.access,
  },
  models: models.map(model => ({ id: model.id, name: model.name, reasoning: false, input: ['text'],
    cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens })),
  streamSimple: (model, context, options) => models.find(item => item.id === model.id)!.stream(model, context, options),
});
const config = validateConfig({ schemaVersion: 1, models: models.map((model, index) => ({
  id: `mock/${model.id}`, provider: 'mock', modelId: model.id, physicalModel: model.id,
  accountId: 'mock', poolId: model.id, billing: 'subscription', enabled: true,
  tier: index === 1 ? 'standard' : 'strong', capabilities: ['code', 'tools'],
})), stages: { plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] } } });
const childStates: string[] = [];
const runtimeErrors: unknown[] = [];
const calls = () => models.reduce((sum, model) => sum + model.calls.length, 0);
const factory = (pi: any) => {
  pi.events.on('task:subagent:lifecycle', (event: any) => childStates.push(event.status));
  const crashAfterWrite = async (event: any, ctx: any) => {
    if (!drop || ctx.agent.kind !== 'sub' || event.toolName !== 'write' || event.isError) return;
    const owner = (await state.readState(directory)).projects[cwd];
    assert.equal(owner.pid, process.pid);
    assert.equal(owner.status, 'running');
    assert.equal(owner.stage, 'implement');
    assert.equal(owner.sessionPath, manager.getSessionFile());
    assert.equal(networkAttempts, 0);
    const changed = await readFile(inventory, 'utf8');
    assert.deepEqual(JSON.parse(changed), { amount: 48 });
    const modified = await stat(inventory, { bigint: true });
    let id;
    if (pendingWrite) {
      const { records } = await journalRows();
      const intent = records.at(-1);
      assert.equal(intent.type, 'begin');
      assert.match(intent.attempt, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu);
      id = sha(JSON.stringify(['worker', intent.attempt, event.toolCallId]));
      assert.equal(intent.id, id);
      assert.equal(intent.tool, 'write');
      assert.equal(intent.actor, 'worker');
      assert.deepEqual(intent.files.map((entry: string[]) => entry[0]), ['inventory.json']);
      const baseline = execFileSync('git', ['show', ':inventory.json'], { cwd, encoding: 'utf8' });
      assert.equal(JSON.parse(baseline).amount, 41);
      assert.ok(intent.files[0][1].endsWith(':sha256:' + sha(baseline)));
      assert.equal(intent.expected, 'sha256:' + sha(changed));
      assert.equal(records.filter((row: any) => row.type === 'done' && row.id === id).length, 0);
    }
    // The parent and its in-process OMP child vanish before result delivery.
    await writeFile(marker, JSON.stringify({ pid: process.pid, childStates, id, hash: sha(changed),
      inode: String(modified.ino), size: String(modified.size),
      mtime: String(modified.mtimeNs), ctime: String(modified.ctimeNs) }));
    process.kill(process.pid, 'SIGKILL');
  };
  // OMP runs result handlers in registration order. This hook observes the
  // completed write before ai-setup can persist its confirmation.
  if (pendingWrite) pi.on('tool_result', crashAfterWrite);
  registerFlowExtension(pi, {
    journalFile, recoveryTicket,
    initialWork: 'feature', lookup, getSettingsScope: () => findScopedSettings(), loadConfig: async () => config,
    inspectNativeProcesses: (id: string) => listLeftoverProcesses(id, heldShellProcesses(id), []),
    readUsage: async () => ({ diagnostics: [], quotas: models.map((model, index) => ({
      poolId: model.id, source: 'omp:restart-synthetic', observedAt: new Date().toISOString(),
      windows: [{ id: 'session', remainingFraction: 0.9 - index / 10, resetAt: new Date(Date.now() + 60_000).toISOString() }],
    })) }),
    lifecycle: {
      beforeStart: (_ctx: any, details: any) => state.claimProject({ directory, ...details }),
      afterStage: (_ctx: any, details: any) => state.transitionProject({ directory, ...details }),
      beginStop: (_ctx: any, details: any) => state.beginStopProject({ directory, ...details }),
      endStop: (_ctx: any, details: any) => state.finishStopProject({ directory, ...details }),
      readState: () => state.readState(directory),
      resume: (_ctx: any, details: any) => state.resumeProject({ directory, ...details }),
    },
  });
  if (!pendingWrite) pi.on('tool_result', crashAfterWrite);
};
const { session, eventBus } = await createAgentSession({
  cwd, agentDir: join(base, 'agent'), settings, model: registry.find('mock', 'planner'), modelRegistry: registry,
  authStorage, getApiKey: async () => 'mock-not-a-credential', sessionManager: manager, extensions: [factory],
  disableExtensionDiscovery: true, enableMCP: false, noContextFiles: true, toolNames: ['write'],
  skills: [], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [],
  cacheWarming: 'off', deferHintCompression: true, autoTitle: false,
});
await initializeExtensions(session, {
  reportSendError: (_action, error) => { throw error; }, reportRuntimeError: error => { runtimeErrors.push(error); },
});
if (drop) {
  await session.prompt('Discuss a small feature.');
  models[0].push({ content: [{ type: 'toolCall', id: 'activate', name: 'flow_task', arguments: {
    action: 'activate', title: 'Receive a shipment', work: 'feature',
    body: 'Agreed scope. Apply +7 to the initial stock of 41 once, then create a receipt.',
  } }] });
  await session.prompt('Create the agreed task.');
  assert.ok((await listProjectTasks(cwd)).activeTaskId);
  models[0].push({ content: [{ type: 'toolCall', name: 'flow_stage', id: 'move', arguments: { stage: 'implement' } }] });
  await session.prompt('Start implementation.');
  assert.equal(session.model?.id, 'worker');
  const route = await session.extensionRunner!.emitBeforeSubagentSpawn({ type: 'before_subagent_spawn',
    agent: 'smoke-child', invocationKind: 'task', patterns: ['mock/worker'], parentToolCallId: 'native-child-call', itemIndex: 0 });
  assert.deepEqual(route?.model, ['mock/worker']);
  models[1].push({ content: [{ type: 'toolCall', id: 'shipment', name: 'write',
    arguments: { path: inventory, content: '{"amount":48}\n' } }] });
  await runSubprocess({ cwd, artifactsDir,
    agent: { name: 'smoke-child', source: 'bundled', description: 'Fixture', systemPrompt: 'Apply the shipment.', tools: ['write'] },
    task: 'Write the approved stock then create a receipt.', index: 0, id: 'InterruptedChild', parentToolCallId: 'native-child-call',
    modelOverride: route?.model, parentActiveModelPattern: 'mock/worker', settings, modelRegistry: registry, authStorage,
    getApiKey: async () => 'mock-not-a-credential', preloadedPreparedExtensions: session.preparedExtensions,
    eventBus, subagentEventBus: eventBus, enableMCP: false, enableLsp: false, enableIrc: false, noContextFiles: true,
    contextFiles: [], skills: [], rules: [], promptTemplates: [], maxRuntimeMs: 5000,
  });
  throw new Error('Coordinator survived the intended crash point');
}

const written = JSON.parse(await readFile(marker, 'utf8'));
assert.equal(original.pid, written.pid);
assert.deepEqual(written.childStates, ['started']);
assert.deepEqual(state.recoveryCandidates(snapshot).map(item => item.action), ['reconcile']);
assert.equal(manager.getSessionId(), original.ownerId);
assert.equal((await listProjectTasks(cwd)).activeTaskId, original.taskId);
const baseline = JSON.parse(execFileSync('git', ['show', ':inventory.json'], { cwd, encoding: 'utf8' }));
const inspect = async () => {
  const contents = await readFile(inventory, 'utf8');
  const metadata = await stat(inventory, { bigint: true });
  assert.deepEqual(JSON.parse(contents), { amount: baseline.amount + 7 });
  assert.equal(sha(contents), written.hash);
  assert.deepEqual([String(metadata.ino), String(metadata.size), String(metadata.mtimeNs), String(metadata.ctimeNs)],
    [written.inode, written.size, written.mtime, written.ctime]);
};
await inspect();
await assert.rejects(readFile(receipt), { code: 'ENOENT' });
if (automatic) {
  // The model deliberately asks to apply the shipment a second time with
  // a new tool call ID and different bytes. The runtime must veto it.
  models[1].push({ content: [{ type: 'toolCall', id: 'repeat', name: 'write',
    arguments: { path: inventory, content: '{"amount":55}\n' } }] });
  await session.prompt((await local('restart-args.mjs')).RECOVERY_PROMPT);
  assert.equal(calls(), 2);
  assert.ok(session.messages.some((m: any) => m.role === 'toolResult' && m.toolCallId === 'repeat'
    && m.isError && JSON.stringify(m.content).includes('Already applied')));
  assert.ok(JSON.stringify(models[1].calls[0].context.systemPrompt).includes('Verified recovery'));
  await inspect();
  if (pendingWrite) {
    const { records } = await journalRows();
    const recovered = records.filter((row: any) => row.type === 'done' && row.id === written.id);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].reconciled, true);
    assert.deepEqual(recovered[0].files.map((entry: string[]) => entry[0]), ['inventory.json']);
    assert.ok(recovered[0].files[0][1].endsWith(':sha256:' + written.hash));
    assert.ok(records.indexOf(recovered[0]) < records.findIndex((row: any) => row.type === 'recovery'));
  }
} else {
  await session.prompt('Continue the same operation.');
  assert.equal(calls(), 0);
  assert.deepEqual(await state.readState(directory), snapshot);
  const resume = '/flow-resume --revision ' + snapshot.revision;
  await session.prompt(resume);
  assert.equal(calls(), 0);
  assert.deepEqual(await state.readState(directory), snapshot);
  await session.prompt(resume + ' --reconciled');
  assert.equal(calls(), 0);
}
const resumed = (await state.readState(directory)).projects[cwd];
assert.equal(resumed.pid, process.pid);
assert.equal(resumed.ownerId, original.ownerId);
assert.equal(resumed.taskId, original.taskId);
assert.equal(resumed.stage, 'implement');
assert.equal(resumed.status, 'running');
assert.ok(resumed.reconciledAt);
models[1].push({ content: [{ type: 'toolCall', id: 'receipt', name: 'write',
  arguments: { path: receipt, content: 'Applied once\n' } }] });
await session.prompt('Stock already applied. Write only the missing receipt.');
assert.equal(await readFile(receipt, 'utf8'), 'Applied once\n');
await inspect();
assert.equal((await listProjectTasks(cwd)).activeTaskId, original.taskId);
assert.equal(models[1].calls.length, automatic ? 4 : 2);
assert.equal(calls(), models[1].calls.length);
await session.prompt('/flow-pause');
const paused = (await state.readState(directory)).projects[cwd];
assert.equal(paused.status, 'paused');
assert.equal(paused.drained, true);
await session.dispose();
authStorage.close();
assert.equal(networkAttempts, 0);
assert.deepEqual(runtimeErrors, []);
console.log(JSON.stringify({ ...(pendingWrite ? { nativeUnconfirmedRestart: 'passed' } : { nativeCoordinatorRestart: 'passed' }),
  childWrite: 'preserved', unconfirmedDispatches: 0, resumedStage: resumed.stage, explicitReconciliation: !automatic,
  repeatedWrite: automatic ? 'blocked' : 'not-attempted', receipt: 'written', networkAttempts }));
process.exit(0);
