import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { registerFlowExtension } from '../src/omp-adapter.mjs';
import { guardedOptions } from '../src/request-policy.mjs';
import { validateConfig } from '../src/config.mjs';
import { attachProject, loadProjectContext } from '../src/project.mjs';
import { listProjectTasks, saveProjectTask } from '../src/task-store.mjs';
import { fingerprintTaskInputs, runCheck } from '../src/evidence.mjs';

const instant = Date.parse('2026-11-29T12:00:00Z');
const model = (id, tier, extra = {}) => ({
  id: `subscription/${id}`, provider: 'subscription', modelId: id, accountId: 'account', poolId: id,
  tier, capabilities: ['code', 'tools'], enabled: true, billing: 'subscription', physicalModel: id, ...extra,
});

// Test hosts must use their own injected launch parameters. When tests are
// run by an OMP task, these variables belong to the live coordinator and its
// journal. registerFlowExtension reads its defaults synchronously, so restore
// the caller's environment immediately after constructing the fixture.
function registerFixture(pi, dependencies) {
  const keys = ['AI_SETUP_STAGE', 'AI_SETUP_WORK_ASSESSMENT', 'AI_SETUP_WORK_HINTS', 'AI_SETUP_CONNECT_ONLY', 'AI_SETUP_JOURNAL', 'AI_SETUP_RECOVERY', 'AI_SETUP_LIVE_RPC'];
  const saved = new Map(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    return registerFlowExtension(pi, dependencies);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function host(options = {}) {
  const configured = options.models ?? [model('cheap', 'economy'), model('worker', 'standard'), model('worker-2', 'standard'), model('strong', 'strong'), model('reviewer', 'strong')];
  const config = validateConfig({ schemaVersion: 1, models: configured, ...options.config });
  const runtimeState = options.runtimeState ?? { revision: 0, projects: options.noActive ? {} : {
    '/project': { taskId: 'TASK-1', ownerId: 'session-1', pid: process.pid, status: 'running', policyRevision: config.revision,
      stage: options.agent?.kind === 'sub' ? options.childStage ?? 'implement' : options.initialStage ?? 'plan', sessionPath: '/local/session.jsonl' },
  } };
  const native = (options.native ?? configured).map(value => ({ provider: value.provider, id: value.modelId, contextWindow: 200_000 }));
  let current = native.find(value => value.id === (options.current ?? 'cheap')) ?? native[0];
  const entries = [...(options.entries ?? [])];
  if (options.agent?.kind === 'sub' && options.missingContract !== true && !entries.some(entry => entry.data?.childContract)) {
    entries.push({ type: 'custom', customType: 'ai-setup.flow.v1', data: {
      taskId: 'TASK-1', stage: options.childStage ?? 'implement', policyRevision: config.revision,
      childContract: { taskId: 'TASK-1', project: '/project', stage: options.childStage ?? 'implement',
        policyRevision: config.revision, models: configured.map(item => item.id), ownerId: 'session-1', ownerGroup: crypto.randomUUID() },
    } });
  }
  const events = new Map();
  const commands = new Map();
  const tools = new Map();
  const notices = [];
  const additionalContexts = [];
  const switched = [];
  const transitions = [];
  const order = [];
  let claims = 0;
  let aborted = 0;
  let quotas = options.quotas ?? [];
  let billingEvidence = options.billingEvidence ?? [];
  let clock = options.clock ?? instant;
  let configReads = 0;
  let activeId = options.noActive ? null : 'TASK-1';
  let taskRevision = 0;
  const savedDone = runtimeState.projects['/project']?.status === 'completed' ? runtimeState.projects['/project'].taskId : null;
  const initialId = activeId ?? savedDone;
  const taskRecords = new Map((options.tasks ?? (initialId ? [{ id: initialId, title: 'Fixture task', section: activeId ? 'Сейчас' : 'Готово',
    body: `# ${initialId} — Fixture task\n\nResult: checked change.\nApproach agreed.\n`, path: 'BACKLOG.md' }] : [])).map(task => [task.id, structuredClone(task)]));
  const inventory = () => ({ revision: String(taskRevision).padStart(64, '0'), activeTaskId: activeId,
    activeTask: structuredClone(taskRecords.get(activeId) ?? null), taskSource: options.taskSource ?? { kind: 'backlog', path: 'BACKLOG.md' },
    tasks: [...taskRecords.values()].map(({ body, ...task }) => structuredClone(task)) });
  let sessionId = options.sessionId ?? 'session-1';
  let sessionFile = options.sessionFile ?? '/local/session.jsonl';
  let snapshot = { running: [], recent: [] };
  let idle = true;
  const bus = new Map();
  const scope = options.scope ?? {
    values: new Map(),
    listeners: new Map(),
    getModelRole(name) { return this.values.get('modelRoles')?.value?.[name] ?? options.roles?.[name]; },
    overrideModelRoles(roles) {
      this.values.set('modelRoles', { value: { ...this.values.get('modelRoles')?.value, ...roles }, provenance: 'runtime' });
      this.changed('modelRoles');
    },
    onEffectiveChange(handles, listener) {
      for (const { id } of handles) {
        if (!this.listeners.has(id)) this.listeners.set(id, new Set());
        this.listeners.get(id).add(listener);
      }
      return () => { for (const { id } of handles) this.listeners.get(id)?.delete(listener); };
    },
    changed(id) { for (const listener of this.listeners.get(id) ?? []) listener(); },
    mirrorState() {
      const overrides = {};
      for (const [id, entry] of this.values) {
        if (entry.provenance !== 'runtime') continue;
        const segments = id.split('.');
        let target = overrides;
        for (const key of segments.slice(0, -1)) target = target[key] ??= {};
        target[segments.at(-1)] = structuredClone(entry.value);
      }
      return { overrides };
    },
  };
  const lookup = id => ({
    id,
    get: target => target.values.get(id)?.value ?? (['retry.fallbackChains', 'modelRoles'].includes(id) ? {} : false),
    provenance: target => target.values.get(id)?.provenance ?? 'default',
    override: (target, value) => { target.values.set(id, { value: structuredClone(value), provenance: 'runtime' }); target.changed(id); },
    clearOverride: target => { target.values.delete(id); target.changed(id); },
  });
  const ctx = {
    cwd: '/project', agent: options.agent ?? { kind: 'main', id: 'Main', name: 'main' },
    sessionManager: {
      getSessionId: () => sessionId, getBranch: () => entries, getEntries: () => entries,
      getSessionFile: () => sessionFile,
    },
    models: {
      list: () => native, current: () => current,
      resolve: id => native.find(value => `${value.provider}/${value.id}` === id),
    },
    modelRegistry: { authStorage: {
      usage: { reports: async () => options.reports ?? [] },
      keys: { source: () => options.authSource ?? { kind: 'oauth', concrete: true } },
      credentials: { hasSubscription: () => options.nativeSubscription !== false },
    } },
    ui: { notify: (message, level) => notices.push({ message, level }) },
    addAdditionalContext: context => additionalContexts.push(context),
    abort: () => { aborted++; order.push('abort'); options.onAbort?.(); }, waitForIdle: async () => {},
    isIdle: () => idle,
    getAsyncJobSnapshot: () => structuredClone(snapshot),
    cancelAsyncJob: id => {
      order.push(`cancel:${id}`);
      const job = snapshot.running.find(item => item.id === id);
      if (!job) return false;
      snapshot.running = snapshot.running.filter(item => item.id !== id);
      snapshot.recent.push({ ...job, status: 'cancelled' });
      options.onCancel?.(id, snapshot);
      return true;
    },
  };
  const pi = {
    ...options.modeApi,
    zod: { object: value => ({ shape: value }), enum: value => ({ values: value, optional() { return this; } }),
      string: () => ({ optional() { return this; } }), boolean: () => ({ optional() { return this; } }),
      array: () => ({ optional() { return this; } }) },
    registerTool: tool => tools.set(tool.name, tool), registerCommand: (name, command) => commands.set(name, command),
    on: (name, handler) => events.set(name, handler),
    events: { on: (name, handler) => { bus.set(name, handler); return () => bus.delete(name); },
      emit: (name, payload) => options.onEvent?.(name, payload) },
    getAllTools: () => (options.toolMetadata ?? ['read', 'grep', 'glob', 'ask', 'fetch', 'web_search', 'bash'].map(name => ({ name, sourceInfo: { source: 'builtin' } }))),
    appendEntry: (customType, data) => { entries.push({ type: 'custom', customType, data: structuredClone(data) }); order.push('checkpoint'); },
    setModel: async value => {
      switched.push(value);
      await options.beforeModelChange?.(value);
      if (options.switchFailure) return false;
      current = value;
      return true;
    },
  };
  const register = options.captureLaunchEnvironment ? registerFlowExtension : registerFixture;
  const adapter = register(pi, {
    lookup, getSettingsScope: () => scope, now: () => clock,
    launchMode: options.launchMode,
    liveRpc: options.liveRpc,
    guardedProviders: options.guardedProviders,
    dispatcher: options.dispatcher,
    initialStage: options.captureLaunchEnvironment ? options.initialStage : options.initialStage ?? 'plan',
    initialWork: options.initialWork,
    workHints: options.captureLaunchEnvironment ? options.workHints : options.workHints ?? false,
    connectOnly: options.captureLaunchEnvironment ? options.connectOnly : options.connectOnly ?? false,
    journalFile: options.journalFile,
    inspectNativeProcesses: options.missingProcessInspector ? undefined : options.inspectNativeProcesses ?? (() => []),
    reportAdmissionFailure: options.reportAdmissionFailure ?? (async () => {}),
    drainTimeoutMs: options.drainTimeoutMs ?? 100,
    preflightTimeoutMs: options.preflightTimeoutMs ?? 10_000,
    loadConfig: async () => { configReads++; await options.beforeLoadConfig?.(); return config; },
    loadContext: options.loadContext ?? (async () => ({ root: '/project', active: activeId ? { id: activeId } : null,
      tasks: inventory().tasks,
      context: options.contextText ?? 'ACTIVE BACKLOG APPROACH',
      taskRevision: inventory().revision,
      requiredChecks: options.requiredChecks ?? [],
      ...(options.taskSource ? { taskSource: options.taskSource } : {}),
    })),
    fingerprintInputs: options.fingerprintInputs ?? (async () => 'a'.repeat(64)),
    listTasks: options.listTasks ?? (async () => inventory()),
    saveTask: options.saveTask ?? (async (_root, input, { beforeWrite } = {}) => {
      if (input.expectedRevision && input.expectedRevision !== inventory().revision) throw new Error('Task revision changed');
      const previous = [...taskRecords.values()].find(task => task.id.toUpperCase() === input.id?.toUpperCase());
      const id = previous?.id ?? input.id ?? `TASK-${String(taskRecords.size + 1).padStart(3, '0')}`;
      const section = input.section ?? previous?.section ?? 'Далее';
      if (section === 'Сейчас' && activeId && activeId !== id) throw new Error('Another task is active');
      const nextActiveTaskId = section === 'Сейчас' ? id : activeId === id ? null : activeId;
      const metadata = { id, section, path: previous?.path ?? `backlog/tasks/${id}.md`, revision: inventory().revision,
        taskSource: inventory().taskSource, previousActiveTaskId: activeId, nextActiveTaskId };
      await beforeWrite?.(metadata);
      await options.afterTaskAdmission?.(metadata);
      const title = input.title ?? previous?.title ?? 'Fixture task';
      const body = input.journal !== undefined ? `${previous.body.trimEnd()}\n\n${input.journal}`
        : input.body === undefined ? previous?.body ?? `# ${id} — ${title}\n` : `# ${id} — ${title}\n\n${input.body}`;
      taskRecords.set(id, { id, title, body, section, path: metadata.path });
      activeId = nextActiveTaskId;
      taskRevision++;
      order.push(`task-write:${section}`);
      return { id, section, path: metadata.path, ...inventory() };
    }),
    readUsage: async (_ctx, details) => {
      await options.beforeReadUsage?.(details);
      return { quotas: structuredClone(quotas), billingEvidence: structuredClone(billingEvidence), diagnostics: options.usageDiagnostics ?? (quotas.length ? [] : [{ code: 'usage-unknown' }]) };
    },
    lifecycle: {
      beforeStart: async (_ctx, details) => {
        const record = runtimeState.projects['/project'];
        if (record && ['running', 'waiting', 'stopping', 'needs_reconcile'].includes(record.status)
          && (record.ownerId !== details.ownerId || record.pid !== details.pid || record.taskId !== details.taskId)) throw new Error('Project already has a live owner');
        if (record?.status === 'completed' && record.taskId === details.taskId) throw new Error('Task is completed');
        claims++;
        runtimeState.projects['/project'] ??= { ...details, status: 'running', drained: false };
        await options.afterClaim?.(details);
      },
      afterStage: async (_ctx, details) => {
        transitions.push(details); order.push(details.status);
        runtimeState.revision++;
        Object.assign(runtimeState.projects['/project'], details);
        await options.afterStage?.(details);
      },
      settleWaiting: async (_ctx, details) => {
        const record = runtimeState.projects['/project'];
        if (record.status !== 'waiting' || record.ownerId !== details.ownerId ||
            record.taskId !== details.taskId || record.stage !== details.stage ||
            record.sessionPath !== details.sessionPath || record.policyRevision !== details.policyRevision) {
          throw new Error('The saved quota wait changed before native work was drained');
        }
        record.drained = true;
        record.updatedAt = new Date(clock).toISOString();
        runtimeState.revision++;
        transitions.push({ ...details, status: 'waiting', drained: true });
      },
      continueWaiting: async (_ctx, details) => {
        if (details.expectedRevision !== runtimeState.revision) throw new Error('State revision changed');
        const record = runtimeState.projects['/project'];
        if (record.status !== 'waiting' || !record.drained || !record.quotaWait || record.ownerId !== details.ownerId) throw new Error('Owner changed');
        record.status = 'running';
        record.drained = false;
        delete record.quotaWait;
        runtimeState.revision++;
      },
      beginStop: async (_ctx, details) => {
        const record = { ...details, status: 'stopping', stopIntent: details.targetStatus, drained: false };
        transitions.push(record); order.push('stopping');
        runtimeState.revision++;
        Object.assign(runtimeState.projects['/project'], record);
      },
      endStop: async (_ctx, details) => {
        await options.beforeEndStop?.(details);
        const record = { ...details, status: details.targetStatus, drained: true };
        transitions.push(record); order.push(record.status);
        runtimeState.revision++;
        Object.assign(runtimeState.projects['/project'], record);
      },
      readState: async () => structuredClone(runtimeState),
      markCompletionConflict: async (_ctx, details) => {
        const record = runtimeState.projects['/project'];
        if (runtimeState.revision !== details.expectedRevision || !record || record.taskId !== details.taskId) throw new Error('State revision changed');
        if (!(record.status === 'completed' || record.status === 'stopping' && record.stopIntent === 'completed')) throw new Error('No interrupted completion');
        runtimeState.revision++;
        Object.assign(record, { status: 'needs_reconcile', drained: false, completionReconcile: true });
        return { state: structuredClone(runtimeState), result: structuredClone(record) };
      },
      confirmReconciledCompletion: async (_ctx, details) => {
        const record = runtimeState.projects['/project'];
        if (runtimeState.revision !== details.expectedRevision || !record || record.taskId !== details.taskId ||
            record.status !== 'needs_reconcile' || !record.completionReconcile || !details.reconciled) throw new Error('Completion reconciliation changed');
        runtimeState.revision++;
        Object.assign(record, { status: 'completed', drained: true });
        delete record.completionReconcile;
        return { state: structuredClone(runtimeState), result: structuredClone(record) };
      },
      resume: async (_ctx, details) => {
        if (details.expectedRevision !== runtimeState.revision) throw new Error('State revision changed; inspect /flow-resume again.');
        if (runtimeState.projects['/project'].status === 'completed') throw new Error('Task is completed');
        if (runtimeState.projects['/project'].status === 'stopping') throw new Error('Stop has not drained');
        if (runtimeState.projects['/project'].status === 'needs_reconcile' && !details.reconciled) throw new Error('Requires --reconciled');
        runtimeState.revision++;
        Object.assign(runtimeState.projects['/project'], details, { status: 'running' });
        delete runtimeState.projects['/project'].completionReconcile;
      },
    },
  });
  return {
    config, ctx, pi, scope, lookup, events, commands, tools, entries, switched, notices, additionalContexts, transitions, adapter, order, runtimeState, bus,
    setQuotas: value => { quotas = value; },
    setBillingEvidence: value => { billingEvidence = value; },
    setClock: value => { clock = value; },
    setActive: value => { activeId = value; },
    taskInventory: () => inventory(),
    setSession: (id, file) => { sessionId = id; sessionFile = file; },
    setSnapshot: value => { snapshot = value; },
    setIdle: value => { idle = value; },
    claims: () => claims, aborted: () => aborted, configReads: () => configReads,
  };
}

const headroom = (poolId, remainingFraction, offset = 0) => ({
  poolId, source: 'test', observedAt: new Date(instant + offset).toISOString(),
  windows: [{ id: 'daily', remainingFraction, resetAt: new Date(instant + 86_400_000).toISOString() }],
});

test('fixture admission ignores a live coordinator environment and preserves explicit inputs', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-setup-test-env-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = join(directory, 'live-journal.jsonl');
  const sentinel = 'outside the test fixture\n';
  await writeFile(journal, sentinel, { mode: 0o600 });
  const inherited = {
    AI_SETUP_STAGE: 'invalid-live-stage',
    AI_SETUP_WORK_ASSESSMENT: 'invalid-live-assessment',
    AI_SETUP_CONNECT_ONLY: '1',
    AI_SETUP_JOURNAL: journal,
    AI_SETUP_RECOVERY: 'invalid-live-ticket',
  };
  const saved = new Map(Object.keys(inherited).map(key => [key, process.env[key]]));
  let ordinary, explicit;
  try {
    Object.assign(process.env, inherited);
    ordinary = host({ noActive: true, current: 'strong', quotas: [headroom('strong', 0.1), headroom('reviewer', 0.9)] });
    explicit = host({ initialWork: 'feature', current: 'worker', quotas: [headroom('worker-2', 0.8)] });
    assert.deepEqual(Object.fromEntries(Object.keys(inherited).map(key => [key, process.env[key]])), inherited);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  await ordinary.events.get('before_agent_start')({ systemPrompt: [] }, ordinary.ctx);
  await explicit.events.get('before_agent_start')({ systemPrompt: [] }, explicit.ctx);
  assert.equal(ordinary.ctx.models.current().id, 'reviewer');
  assert.equal(explicit.ctx.models.current().id, 'worker-2');
  assert.equal(explicit.adapter.status(explicit.ctx).workAssessment.type, 'implementation');
  assert.equal(await readFile(journal, 'utf8'), sentinel);
});

test('a real adapter captures the stage and work assessment supplied at launch', async () => {
  const launch = {
    AI_SETUP_STAGE: 'implement',
    AI_SETUP_WORK_ASSESSMENT: JSON.stringify({ type: 'implementation', complexity: 'medium', risk: 'medium', uncertainty: 'low' }),
    AI_SETUP_CONNECT_ONLY: '0',
    AI_SETUP_JOURNAL: '',
    AI_SETUP_RECOVERY: '',
  };
  const saved = new Map(Object.keys(launch).map(key => [key, process.env[key]]));
  let h;
  try {
    Object.assign(process.env, launch);
    h = host({ captureLaunchEnvironment: true, current: 'worker' });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.equal(h.adapter.status(h.ctx).stage, 'implement');
  assert.deepEqual(h.adapter.status(h.ctx).workAssessment,
    { type: 'implementation', complexity: 'medium', risk: 'medium', uncertainty: 'low' });
});

test('work profile hints follow the current assessment without relaxing admission', async () => {
  const marker = 'ai-setup work profile guidance:';
  const ordinary = host({ noActive: true, initialWork: 'feature' });
  const base = await ordinary.events.get('before_agent_start')({ systemPrompt: [] }, ordinary.ctx);
  assert.ok(!base.systemPrompt.join('\n').includes(marker));

  const h = host({ noActive: true, initialWork: 'feature', workHints: true });
  const start = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  const prompt = start.systemPrompt.join('\n');
  assert.match(prompt, /ai-setup work profile guidance: Current complexity minimum: medium; risk minimum: medium; uncertainty: low\./);
  assert.match(prompt, /launch assessment applies even when no task is active and also applies to the next task/);
  assert.match(prompt, /Profiles needing no reassessment reason: feature\./);
  assert.match(prompt, /Profiles needing a substantive reassessment reason: investigate, design, high-risk\./);
  const rejected = await taskCall(h, { action: 'activate', title: 'Too small', body: 'Agreed.', work: 'quick' });
  assert.equal(rejected.isError, true);
  assert.match(rejected.details.reason, /cannot lower declared task complexity or risk/);
  assert.equal(h.claims(), 0);

  const activated = await taskCall(h, { action: 'activate', id: 'TASK-1', title: 'Feature', body: 'Agreed.', work: 'feature' });
  assert.equal(activated.isError, false);
  assert.match(h.additionalContexts.at(-1), /ai-setup work profile guidance:/);
  assert.match(h.additionalContexts.at(-1), /Current complexity minimum: medium; risk minimum: medium/);
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  assert.equal((await taskCall(h, { action: 'finish', progress: '- Checked.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  const next = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.match(next.systemPrompt.join('\n'), /launch assessment applies even when no task is active and also applies to the next task/);
  assert.equal((await taskCall(h, { action: 'activate', title: 'Next task', body: 'Agreed.', work: 'quick' })).isError, true);

  const cold = host({ noActive: true, initialWork: 'feature', workHints: true, entries: h.entries, runtimeState: h.runtimeState });
  const restored = await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  assert.match(restored.systemPrompt.join('\n'), /Profiles needing no reassessment reason: feature\./);
  assert.equal((await taskCall(cold, { action: 'activate', title: 'Cold task', body: 'Agreed.', work: 'quick' })).isError, true);

  const savedDiscussion = host({ noActive: true, initialWork: 'quick', workHints: true });
  await savedDiscussion.events.get('before_agent_start')({ systemPrompt: [] }, savedDiscussion.ctx);
  const strengthened = host({ noActive: true, initialWork: 'feature', workHints: true, entries: savedDiscussion.entries });
  const strengthenedPrompt = (await strengthened.events.get('before_agent_start')({ systemPrompt: [] }, strengthened.ctx)).systemPrompt.join('\n');
  assert.match(strengthenedPrompt, /Current complexity minimum: medium; risk minimum: medium/);
  assert.match(strengthenedPrompt, /Profiles needing no reassessment reason: feature\./);

  const open = host({ noActive: true, workHints: true });
  const openPrompt = (await open.events.get('before_agent_start')({ systemPrompt: [] }, open.ctx)).systemPrompt.join('\n');
  assert.match(openPrompt, /No work assessment is currently declared/);
  assert.match(openPrompt, /Profiles needing no reassessment reason: quick, feature, investigate, design, high-risk\./);
  const classified = await open.tools.get('flow_stage').execute('classify', { stage: 'plan', work: 'feature' }, undefined, undefined, open.ctx);
  assert.equal(classified.isError, false);
  assert.match(open.additionalContexts.at(-1), /Profiles needing no reassessment reason: feature\./);
  const child = host({ agent: { kind: 'sub', id: 'Worker' }, workHints: true });
  const childPrompt = (await child.events.get('before_agent_start')({ systemPrompt: [] }, child.ctx)).systemPrompt.join('\n');
  assert.ok(!childPrompt.includes(marker));
});

test('standard launcher forwards opt-in guidance to the adapter in the child process', async t => {
  if (process.platform === 'win32') return t.skip('Executable fixture uses a POSIX shebang.');
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ai-setup-hint-launch-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  const project = join(base, 'project');
  const bin = join(base, 'bin');
  const profile = join(base, 'profile.json');
  await mkdir(project);
  await mkdir(bin);
  execFileSync('git', ['init', '-q', project]);
  const cli = new URL('../src/cli.mjs', import.meta.url).pathname;
  execFileSync(process.execPath, [cli, 'init', project]);
  await writeFile(profile, JSON.stringify({ schemaVersion: 1, models: [model('worker', 'standard')] }));
  const fakeOmp = [
    `#!${process.execPath}`,
    "if (process.argv.includes('--version')) { console.log('omp/19.3.0'); process.exit(0); }",
    '(async () => {',
    `const {registerFlowExtension}=await import(${JSON.stringify(new URL('../src/omp-adapter.mjs', import.meta.url).href)});`,
    `const {validateConfig}=await import(${JSON.stringify(new URL('../src/config.mjs', import.meta.url).href)});`,
    `const instant=${instant};`,
    `const model=${model.toString()};`,
    `const registerFixture=${registerFixture.toString()};`,
    `const host=${host.toString()};`,
    "const h=host({noActive:true,captureLaunchEnvironment:true});",
    "const result=await h.events.get('before_agent_start')({systemPrompt:[]},h.ctx);",
    "const text=result.systemPrompt.join('\\n');",
    "console.log(JSON.stringify({guidance:text.includes('ai-setup work profile guidance:'),profile:text.includes('Profiles needing no reassessment reason: feature.'),launch:text.includes('launch assessment applies even when no task is active')}));",
    '})().catch(error => { console.error(error); process.exitCode = 1; });',
  ].join('\n');
  await writeFile(join(bin, 'omp'), fakeOmp, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AI_SETUP_STATE_DIR: join(base, 'state') };
  delete env.AI_SETUP_WORK_HINTS;
  for (const [value, expected] of [[undefined, false], ['1', true], ['0', false]]) {
    if (value === undefined) delete env.AI_SETUP_WORK_HINTS;
    else env.AI_SETUP_WORK_HINTS = value;
    const output = execFileSync(process.execPath, [cli, 'start', project, '--config', profile, '--work', 'feature', '--no-auto-recover'],
      { env, encoding: 'utf8' });
    const observed = JSON.parse(output.trim());
    assert.deepEqual(observed, { guidance: expected, profile: expected, launch: expected });
  }
});

test('first admission ranks eligible models by quota even if the host already selected one', async () => {
  for (const [options, expected] of [
    [{ noActive: true, current: 'strong', quotas: [headroom('strong', 0.1), headroom('reviewer', 0.9)] }, 'reviewer'],
    [{ initialWork: 'feature', current: 'worker', quotas: [headroom('worker-2', 0.8)] }, 'worker-2'],
    [{ initialWork: 'quick', current: 'worker', quotas: [headroom('cheap', 0.99), headroom('worker', 0.05)] }, 'cheap'],
  ]) {
    const h = host(options);
    await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
    assert.equal(h.ctx.models.current().id, expected);
    assert.equal(h.adapter.status(h.ctx).selected, 'subscription/' + expected);
  }
});

async function retryHost(extra = {}) {
  const opts = {
    models: [model('first', 'standard'), model('reserve', 'standard')],
    config: { routing: { allowUnknown: false } },
    quotas: [headroom('first', 0.9), headroom('reserve', 0.7)],
    initialStage: 'implement', initialWork: 'quick', ...extra,
  };
  const h = host(opts);
  const admission = await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal(admission.selected, 'subscription/first');
  h.setClock(instant + 100);
  const request = (id, payload = { model: id }) => h.events.get('before_provider_request')({ payload }, {
    ...h.ctx, model: h.ctx.models.resolve('subscription/' + id),
  });
  const error = () => h.events.get('message_end')({ message: { role: 'assistant', stopReason: 'error' } }, h.ctx);
  return { ...h, request, error };
}

test('every prepared request rechecks quota without selecting another model', async () => {
  let reads = 0;
  const h = await retryHost({ beforeReadUsage: () => { reads++; } });
  await h.request('first');
  assert.equal(reads, 2);
  h.setQuotas([headroom('first', 0, 100), headroom('reserve', 0.6, 100)]);
  await h.request('reserve');
  await h.request('reserve');
  assert.equal(reads, 4);
  assert.equal(h.aborted(), 0);
  assert.equal(h.switched.length, 1);
  assert.equal(h.adapter.status(h.ctx).selected, 'subscription/reserve');
  assert.ok(h.entries.at(-1).data.quotas.some(q => q.poolId === 'first' && q.windows[0].remainingFraction === 0));
});

test('a same-model continuation needs a fresh subscription, quota, ownership and matching model', async () => {
  for (const change of ['quota', 'secondary', 'auth', 'billing', 'owner', 'stage', 'payload', 'missing', 'response']) {
    const h = await retryHost();
    assert.equal(await h.request('first'), undefined);
    const answer = { role: 'assistant', provider: 'subscription', model: change === 'response' ? 'reserve' : 'first', stopReason: 'stop' };
    h.events.get('message_end')({ message: answer }, h.ctx);
    if (change === 'response') { assert.equal(h.aborted(), 1); continue; }
    if (change === 'quota') h.setQuotas([headroom('first', 0, 100), headroom('reserve', 0.8, 100)]);
    if (change === 'secondary') {
      const report = headroom('first', 0.8, 100);
      report.windows.push({ ...report.windows[0], id: 'weekly', remainingFraction: 0 });
      h.setQuotas([report, headroom('reserve', 0.8, 100)]);
    }
    if (change === 'auth') h.ctx.modelRegistry.authStorage.credentials.hasSubscription = () => false;
    if (change === 'billing') h.setBillingEvidence([{ poolId: 'first', subscription: false,
      source: 'omp:openai-codex', observedAt: new Date(instant + 100).toISOString() }]);
    if (change === 'owner') h.runtimeState.projects['/project'].ownerId = 'other';
    if (change === 'stage') h.runtimeState.projects['/project'].stage = 'review';
    const rejection = await h.request('first', change === 'missing' ? {} : { model: change === 'payload' ? 'reserve' : 'first' });
    assert.equal(h.aborted(), 1, change);
    assert.throws(() => JSON.stringify(rejection), /stopped before dispatch/u, change);
    assert.equal(h.switched.length, 1, change);
  }
});

test('a missing admission or timed-out request hook cannot return a dispatchable payload', async () => {
  const cleared = await retryHost({ guardedProviders: new Set(['subscription']) });
  const unguarded = await cleared.request('first');
  assert.throws(() => JSON.stringify(unguarded), /stopped before dispatch/u);
  assert.match(cleared.adapter.status(cleared.ctx).reason, /managed transport/u);
  const idle = host();
  const rejected = await idle.events.get('before_provider_request')({ payload: { model: 'cheap' } }, idle.ctx);
  assert.throws(() => JSON.stringify(rejected), /stopped before dispatch/u);
  assert.equal(idle.aborted(), 1);
  let reads = 0;
  const pending = Promise.withResolvers();
  const h = await retryHost({ preflightTimeoutMs: 40, beforeReadUsage: () => ++reads === 2 ? pending.promise : undefined });
  const late = await h.request('first');
  pending.resolve();
  assert.throws(() => JSON.stringify(late), /stopped before dispatch/u);
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
  assert.equal(h.switched.length, 1);
});

test('model-backed search and X reads cannot invoke a second, unadmitted provider through the tool API', async () => {
  for (const options of [{}, { noActive: true }]) {
    const h = host(options);
    await h.adapter.applyStage(h.ctx, 'plan');
    const call = (toolName, input) => h.events.get('tool_call')({ toolName, input }, h.ctx);
    assert.equal(h.lookup('web_search.enabled').get(h.scope), false);
    assert.equal((await call('web_search', { query: 'fixture' })).block, true);
    assert.equal((await call('read', { path: 'https://x.com/user' })).block, true);
    assert.equal((await call('fetch', { url: 'https://www.twitter.com/user' })).block, true);
    assert.equal(await call('read', { path: 'https://example.org/article' }), undefined);
    assert.equal(await call('read', { path: 'https://project-x.com/article' }), undefined);
  }
});

test('fallback inherits the explicit mode and cannot silently switch effort or priority', async () => {
  for (const change of ['allowed', 'effort', 'tier']) {
    let thinking = 'high', service = 'priority';
    const order = [];
    const h = await retryHost({
      config: { routing: { allowUnknown: false }, omp: { serviceTier: 'none' } },
      launchMode: { reasoningEffort: 'low' },
      beforeModelChange: () => { order.push('model'); thinking = 'high'; },
      modeApi: {
        setThinkingLevel: value => { order.push('thinking'); thinking = value; }, getThinkingLevel: () => thinking,
        setServiceTier: (_, value) => { service = value; }, getServiceTiers: () => ({ openai: service }),
      },
    });
    assert.deepEqual(order, ['model', 'thinking']);
    assert.equal(service, undefined);
    assert.equal(thinking, 'low');
    assert.deepEqual(h.adapter.status(h.ctx).admittedRouting.requestMode, { reasoningEffort: 'low', serviceTier: 'none' });
    await h.request('reserve', { model: 'reserve', reasoning: { effort: change === 'effort' ? 'high' : 'low' },
      ...(change === 'tier' && { service_tier: 'priority' }) });
    assert.equal(h.aborted(), Number(change !== 'allowed'));
    assert.equal(h.switched.length, 1);
  }
});

test('a restored worker rechecks mode and live parent ownership before each send', async () => {
  for (const change of ['tier', 'owner', 'waiting', 'valid']) {
    let effort = 'high';
    const h = host({ agent: { kind: 'sub', id: 'fixture-child' }, current: 'worker',
      models: [model('worker', 'standard')], config: { omp: { serviceTier: 'none', reasoningEffort: 'low' } },
      modeApi: { getThinkingLevel: () => effort, setThinkingLevel: value => { effort = value; } },
    });
    const route = await h.adapter.applyStage(h.ctx, 'implement');
    assert.equal(route.selected, 'subscription/worker');
    assert.equal(effort, 'low');
    const ctx = { ...h.ctx, model: h.ctx.models.current() };
    const send = tier => h.events.get('before_provider_request')({
      payload: { model: 'worker', reasoning: { effort: 'low' }, service_tier: tier },
    }, ctx);
    assert.equal(await send(), undefined);
    if (change === 'owner') h.runtimeState.projects['/project'].ownerId = 'different';
    if (change === 'waiting') h.runtimeState.projects['/project'].status = 'waiting';
    await send(change === 'tier' ? 'priority' : undefined);
    assert.equal(h.aborted(), Number(change !== 'valid'));
  }
});

test('guarded dispatch rechecks a queued target and holds a slot through the streamed response', async () => {
  for (const revoked of [false, true]) {
    let sent = 0, released = 0, reads = 0;
    const dispatcher = {
      observe: async () => { reads++; return []; },
      acquire: async ({ refresh }) => {
        if (revoked) h.setQuotas([headroom('first', 0, 100), headroom('reserve', 0.5, 100)]);
        await refresh(false);
        return { release: async () => { released++; } };
      },
    };
    const h = await retryHost({ guardedProviders: new Set(['subscription']), dispatcher });
    h.setIdle(false);
    const model = h.ctx.models.current();
    const options = guardedOptions(model, { onPayload: value => h.request(model.id, value), fetch: () => sent++ });
    await options.onPayload({ model: model.id }, model);
    if (revoked) await assert.rejects(options.fetch(), /no longer eligible/);
    else await options.fetch();
    assert.equal(reads, 3);
    assert.equal(sent, Number(!revoked));
    assert.equal(released, 0);
    const event = { message: { role: 'assistant', stopReason: 'toolUse', ...model, model: model.id,
      content: [{ type: 'toolCall', name: 'edit', id: 'edit-before-kill' }] } };
    await h.events.get('assistant_message')(event, h.ctx);
    assert.equal(released, Number(!revoked));
    assert.throws(() => options.fetch(), /fresh admission/);
    if (!revoked) {
      await options.onPayload({ model: model.id }, model);
      await options.fetch();
      await h.events.get('message_end')(event, h.ctx);
      assert.equal(released, 1, 'a late message_end cannot release the next request');
      await h.events.get('assistant_message')(event, h.ctx);
      assert.equal(released, 2);
    }
  }
});

test('a concurrent worker refresh only revokes the prepared parent send if its admission changed', async () => {
  for (const revoked of [false, true]) {
    const h = await retryHost({ guardedProviders: new Set(['subscription']) });
    h.setIdle(false);
    const model = h.ctx.models.current();
    let sent = 0;
    const options = guardedOptions(model, { onPayload: value => h.request(model.id, value), fetch: () => sent++ });
    await options.onPayload({ model: model.id }, model);
    if (revoked) h.setQuotas([headroom('first', 0, 100), headroom('reserve', 0.6, 100)]);
    const event = { parentToolCallId: 'concurrent-' + revoked, index: 0, id: 'child-' + revoked,
      sessionFile: '/local/concurrent-' + revoked + '.jsonl' };
    const spawn = await h.events.get('before_subagent_spawn')(event, h.ctx);
    assert.equal(spawn.block, undefined);
    if (revoked) assert.throws(() => options.fetch(), /fresh admission/u);
    else options.fetch();
    assert.equal(sent, Number(!revoked));
    assert.throws(() => options.fetch(), /fresh admission/u);
    h.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
    h.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
    h.setIdle(true);
    await h.events.get('session_shutdown')({}, h.ctx);
  }
});

test('exhaustion during native fallback commits the quota wait before aborting', async () => {
  const h = await retryHost();
  h.error();
  h.setQuotas([headroom('first', 0, 100), headroom('reserve', 0, 100)]);
  await h.request('reserve');
  const route = h.adapter.status(h.ctx);
  assert.equal(route.status, 'waiting');
  assert.deepEqual(route.admittedRouting.modelIds, []);
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope).default, []);
  assert.equal(h.runtimeState.projects['/project'].status, 'waiting');
  assert.equal(h.claims(), 1);
  assert.equal(h.aborted(), 1);
  assert.equal(h.switched.length, 1);
});

test('a same-model retry or depleted alternative cannot borrow another candidate’s headroom', async () => {
  for (const id of ['first', 'reserve']) {
    const h = await retryHost();
    h.error();
    h.setQuotas(['first', 'reserve'].map(pool => headroom(pool, pool === id ? 0 : 0.6, 100)));
    await h.request(id);
    assert.equal(h.adapter.status(h.ctx).status, 'blocked');
    assert.equal(h.aborted(), 1);
    assert.equal(h.switched.length, 1);
  }
});

test('a plan exhausted before admission cannot enter the native fallback chain through an alias', async () => {
  const h = host({
    models: [model('first', 'standard'), model('second', 'standard', { poolId: 'first', physicalModel: 'first' }),
      model('reserve', 'standard')],
    config: { routing: { allowUnknown: false } },
    quotas: [headroom('first', 0), headroom('reserve', 0.6)],
    initialWork: 'quick',
  });
  const route = await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal(route.selected, 'subscription/reserve');
  assert.deepEqual(route.admittedRouting.modelIds, ['subscription/reserve']);
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope).default, ['subscription/reserve']);
});

test('a native retry after an aborted response rechecks the shared plan, including aliases', async () => {
  const h = await retryHost({
    models: [model('first', 'standard'), model('second', 'standard', { poolId: 'first', physicalModel: 'first' })],
    quotas: [headroom('first', 0.9)],
  });
  h.events.get('message_end')({ message: { role: 'assistant', stopReason: 'aborted' } }, h.ctx);
  assert.equal(h.aborted(), 0);
  h.setQuotas([headroom('first', 0, 100)]);
  await h.request('first');
  assert.equal(h.aborted(), 1);
  assert.equal(h.adapter.status(h.ctx).status, 'waiting');
  assert.deepEqual(h.adapter.status(h.ctx).rejected.map(row => row.modelId), ['subscription/first', 'subscription/second']);
});

test('cancellation or a settled native turn during fallback preflight cannot become a quota wait', async () => {
  for (const command of ['flow-cancel', 'flow-pause', 'settled']) {
    const reading = Promise.withResolvers();
    const release = Promise.withResolvers();
    let reads = 0;
    const h = await retryHost({ beforeReadUsage: async () => {
      if (++reads === 2) {
        reading.resolve();
        await release.promise;
      }
    } });
    h.setIdle(false);
    h.setQuotas([headroom('first', 0, 100), headroom('reserve', 0, 100)]);
    const pending = h.request('reserve');
    await reading.promise;
    const stop = command === 'settled' ? undefined : h.commands.get(command).handler('', h.ctx);
    h.setIdle(true);
    release.resolve();
    await Promise.all([pending, stop]);
    assert.ok(!h.transitions.some(row => row.status === 'waiting'));
    if (command === 'settled') assert.equal(h.adapter.status(h.ctx).status, 'blocked');
    else {
      assert.equal(h.transitions.at(-1).status, command === 'flow-cancel' ? 'cancelled' : 'paused');
      assert.equal(h.runtimeState.projects['/project'].drained, true);
    }
  }
});

test('fallback cannot broaden the original chain even if another model recovered', async () => {
  const h = await retryHost({ quotas: [headroom('first', 0.9), headroom('reserve', 0)] });
  h.setQuotas([headroom('first', 0, 100), headroom('reserve', 1, 100)]);
  await h.request('reserve');
  assert.equal(h.aborted(), 1);
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
  assert.deepEqual(h.adapter.status(h.ctx).admittedRouting.modelIds, ['subscription/first']);
});

test('same-phase stickiness starts after admission and ends on exhaustion', async () => {
  const h = host({ initialWork: 'feature', current: 'cheap',
    quotas: [headroom('worker', 0.8), headroom('worker-2', 0.4)] });
  const plan = () => h.adapter.applyStage(h.ctx, 'plan');
  assert.equal((await plan()).selected, 'subscription/worker');
  h.setClock(instant + 1000);
  h.setQuotas([headroom('worker', 0.1, 1000), headroom('worker-2', 0.9, 1000)]);
  assert.equal((await plan()).selected, 'subscription/worker');
  h.setClock(instant + 2000);
  h.setQuotas([headroom('worker', 0, 2000), headroom('worker-2', 0.9, 2000)]);
  assert.equal((await plan()).selected, 'subscription/worker-2');
  // A manual switch to a recovered model outside the last admitted chain
  // does not inherit stickiness merely by becoming OMP's current model.
  await h.pi.setModel(h.ctx.models.resolve('subscription/worker'));
  h.setClock(instant + 3000);
  h.setQuotas([headroom('worker', 0.1, 3000), headroom('worker-2', 0.9, 3000)]);
  assert.equal((await plan()).selected, 'subscription/worker-2');
});

test('feature phases honor session and daily windows without spending stronger or weaker capacity on a blocked stage', async () => {
  const models = [model('light', 'economy'), model('a', 'standard'), model('b', 'standard'), model('pro', 'strong')];
  const quota = (id, fraction, resetMinutes = 10, daily = 1) => {
    const snapshot = headroom(id, daily);
    snapshot.windows.push({ id: 'short', remainingFraction: fraction, resetAt: new Date(instant + resetMinutes * 60000).toISOString() });
    return snapshot;
  };
  const emptyA = quota('a', 0.99, 10, 0);
  for (const [a, b, pro, expected] of [
    [quota('a', 0.7), quota('b', 0.5, 1), 0.4, ['a', 'a', 'pro']],
    [quota('a', 0.7), quota('b', 0.7, 1), 0.4, ['b', 'b', 'pro']],
    [emptyA, quota('b', 0.05), 0.4, ['b', 'b', 'pro']],
    [emptyA, quota('b', 0.99, 10, 0), 0.4, ['waiting', 'waiting', 'pro']],
    [quota('a', 0.05), quota('b', 0), 0, ['a', 'a', 'waiting']],
  ]) {
    const quotas = [quota('light', 0.99), a, b, quota('pro', pro)];
    for (const [i, stage] of ['implement', 'verify', 'review'].entries()) {
      const h = host({ models, initialWork: 'feature', quotas });
      const result = await h.adapter.applyStage(h.ctx, stage);
      assert.equal(result.selected?.split('/').at(-1) ?? result.status, expected[i], stage);
      if (expected[i] === 'waiting') assert.deepEqual(result.admittedRouting.modelIds, []);
    }
  }
});

test('a tool phase changes the actual native model and installs only its quality-filtered native fallback', async () => {
  const h = host();
  const result = await h.tools.get('flow_stage').execute('call', { stage: 'implement' }, undefined, undefined, h.ctx);
  assert.equal(result.isError, false);
  assert.equal(h.ctx.models.current().id, 'worker');
  const chains = h.lookup('retry.fallbackChains').get(h.scope);
  assert.deepEqual(chains.default, ['subscription/worker', 'subscription/worker-2']);
  assert.deepEqual(chains['subscription/worker'], ['subscription/worker-2']);
  assert.ok(!Object.values(chains).flat().includes('subscription/cheap'));
  assert.equal(h.lookup('retry.waitForUsageReset').get(h.scope), true);
  assert.equal(h.lookup('retry.fallbackOn').get(h.scope), 'any');
  assert.equal(h.lookup('task.workerThreads').get(h.scope), 0);
  assert.equal(h.lookup('contextPromotion.enabled').get(h.scope), false);
  assert.equal(h.claims(), 1);
  assert.equal(h.transitions.at(-1).status, 'running');
});

test('classified high-risk work reserves a different physical reviewer outside every writing fallback', async () => {
  const h = host({ initialWork: 'high-risk' });
  const writing = await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal(writing.status, 'selected');
  assert.equal(writing.reviewRequired, true);
  assert.equal(writing.stageRequirements.minTier, 'strong');
  assert.equal(writing.reviewReserve.capacityReserved, false);
  const reserved = writing.reviewReserve.physicalModel;
  assert.ok(writing.fallback.every(candidate => h.config.models.find(model => model.id === candidate.id).physicalModel !== reserved));
  assert.ok(!writing.authorPhysicalModels.includes(reserved));
  const review = await h.adapter.applyStage(h.ctx, 'review');
  assert.equal(review.status, 'selected');
  assert.equal(h.config.models.find(model => model.id === review.selected).physicalModel, reserved);
  assert.ok(review.fallback.every(candidate => !writing.authorPhysicalModels.includes(h.config.models.find(model => model.id === candidate.id).physicalModel)));
});

const twoModelWork = () => ({ initialWork: 'feature', models: [model('writer', 'standard'), model('reviewer', 'strong')],
  quotas: [headroom('writer', 0.8), headroom('reviewer', 0.6)] });
const escalate = (h, extra = {}, signal) =>
  h.tools.get('flow_stage').execute('ask-strong', { stage: 'escalate', ...extra }, signal, undefined, h.ctx);

test('denied optional escalation keeps a freshly checked writer and the independent reviewer in the same session', async () => {
  for (const workHints of [false, true]) {
    const h = host({ ...twoModelWork(), workHints });
    const initial = await h.adapter.applyStage(h.ctx, 'implement');
    const rejected = await escalate(h);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.details.status, 'blocked');
    assert.equal(rejected.details.code, 'reviewer-conflict');
    assert.equal(rejected.details.requestedStage, 'escalate');
    assert.equal(rejected.details.continued, true);
    assert.equal(rejected.details.stage, 'implement');
    assert.equal(h.aborted(), 0);
    assert.deepEqual(rejected.details.authorPhysicalModels, ['writer']);
    assert.deepEqual(rejected.details.reviewReserve, initial.reviewReserve);
    assert.deepEqual(rejected.details.workAssessment, initial.workAssessment);
    assert.deepEqual(rejected.details.admittedRouting.modelIds, ['subscription/writer']);
    assert.ok(h.transitions.every(t => t.status === 'running' && t.stage === 'implement'));
    assert.equal(h.adapter.status(h.ctx).status, 'selected');
    assert.equal(await h.events.get('tool_call')({ toolName: 'edit' }, h.ctx), undefined);
    const verified = await h.adapter.applyStage(h.ctx, 'verify');
    assert.equal(verified.selected, 'subscription/writer');
    const review = await h.adapter.applyStage(h.ctx, 'review');
    assert.equal(review.selected, 'subscription/reviewer');
    assert.equal((await h.events.get('tool_call')({ toolName: 'edit' }, h.ctx)).block, true);
  }
});

test('declining optional escalation during routine work retains its stage and the feature floor', async () => {
  const h = host(twoModelWork());
  const initial = await h.adapter.applyStage(h.ctx, 'routine');
  const { details } = await escalate(h, { escalationRequired: false });
  assert.equal(details.continued, true);
  assert.equal(details.admittedRouting.stage, 'routine');
  assert.deepEqual(details.workAssessment, initial.workAssessment);
  assert.deepEqual(details.reviewReserve, initial.reviewReserve);
  assert.equal(h.aborted(), 0);
});

test('a settled worker does not reset the one optional refusal per coordinator phase', async () => {
  const h = host(twoModelWork());
  await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal((await escalate(h)).details.continued, true);
  const event = { agent: 'task', parentToolCallId: 'after-decline', itemIndex: 0, id: 'after-decline-worker' };
  const child = await h.events.get('before_subagent_spawn')(event, h.ctx);
  assert.deepEqual(child.model, ['subscription/writer']);
  h.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  h.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  const result = await escalate(h);
  assert.notEqual(result.details.continued, true);
  assert.equal(h.transitions.at(-1).status, 'waiting');
  assert.equal(h.aborted(), 1);
});

test('mandatory, repeated and reassessed escalation stop rather than silently relaxing the request', async () => {
  for (const mode of ['required', 'repeat', 'reassess', 'operator']) {
    const h = host(twoModelWork());
    await h.adapter.applyStage(h.ctx, 'implement');
    if (mode === 'repeat') {
      assert.equal((await escalate(h)).details.continued, true);
      await h.adapter.applyStage(h.ctx, 'implement');
    }
    if (mode === 'operator') await h.commands.get('flow-stage').handler('escalate', h.ctx);
    else {
      const request = mode === 'reassess' ? { work: 'high-risk', reason: 'Found a persistent data change.' } :
        { escalationRequired: mode === 'required' };
      const result = await escalate(h, request);
      assert.equal(result.isError, true);
      assert.notEqual(result.details.continued, true);
      if (mode === 'reassess') assert.equal(result.details.workAssessment.risk, 'high');
    }
    assert.equal(h.aborted(), 1, mode);
    assert.equal(h.transitions.at(-1).status, 'waiting', mode);
    assert.deepEqual(h.adapter.status(h.ctx).admittedRouting.modelIds, []);
  }
});

test('unavailable writer, unknown quota, changed authentication and cancellation cannot authorize escalation recovery', async () => {
  for (const mode of ['writer', 'reviewer', 'unknown', 'auth', 'billing', 'missing', 'abort', 'session']) {
    const control = new AbortController();
    let reads = 0;
    const h = host({ ...twoModelWork(), beforeReadUsage() {
      reads++;
      if (reads !== 3) return;
      if (mode === 'abort') control.abort();
      if (mode === 'session') h.setSession('other', '/different');
      if (mode === 'writer' || mode === 'reviewer') h.setQuotas(['writer', 'reviewer'].map(id => headroom(id, mode === id ? 0 : 0.5)));
      if (mode === 'auth') h.ctx.modelRegistry.authStorage.credentials.hasSubscription = () => false;
      if (mode === 'missing') h.setQuotas([]);
      if (mode === 'billing') h.setBillingEvidence([{ poolId: 'writer', source: 'omp:openai-codex',
        observedAt: new Date(instant).toISOString(), subscription: false }]);
      if (mode === 'unknown') h.setClock(instant + 310000);
    } });
    await h.adapter.applyStage(h.ctx, 'implement');
    const result = await escalate(h, {}, control.signal);
    assert.equal(reads, 3, mode);
    assert.notEqual(result.details.continued, true, mode);
    assert.ok(h.aborted() > 0, mode);
    assert.ok((await h.events.get('tool_call')({ toolName: 'write' }, h.ctx))?.block, mode);
  }
});

test('a second independent strong model permits real escalation', async () => {
  const h = host({ ...twoModelWork(), models: [...twoModelWork().models, model('other', 'strong')],
    quotas: [...twoModelWork().quotas, headroom('other', 0.5)] });
  await h.adapter.applyStage(h.ctx, 'implement');
  const accepted = await escalate(h);
  assert.equal(accepted.details.status, 'selected');
  assert.equal(accepted.details.stage, 'escalate');
  assert.notEqual(accepted.details.selected, accepted.details.reviewReserve.modelId);
  assert.equal(h.aborted(), 0);
});

test('a classified writer can progress while its structurally independent reviewer awaits quota', async () => {
  const h = host({ initialWork: 'feature', quotas: ['strong', 'reviewer'].map(poolId => ({
    poolId, source: 'test', observedAt: new Date(instant).toISOString(),
    windows: [{ id: 'weekly', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }],
  })) });
  const writing = await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal(writing.status, 'selected');
  assert.equal(writing.reviewReserve.availability, 'waiting');
  assert.equal(writing.reviewReserve.capacityReserved, false);
  const review = await h.adapter.applyStage(h.ctx, 'review');
  assert.equal(review.status, 'waiting');
  assert.equal(review.selected, null);
});

test('classification cannot consume all physical reviewers or hide unknown author provenance', async () => {
  for (const models of [
    [model('only', 'strong')],
    [model('one', 'strong', { physicalModel: 'same' }), model('alias', 'strong', { physicalModel: 'same' })],
    [model('unknown', 'strong', { physicalModel: undefined }), model('known', 'strong')],
  ]) {
    const h = host({ models, initialWork: 'high-risk' });
    const result = await h.adapter.applyStage(h.ctx, 'implement');
    assert.equal(result.status, 'blocked');
    assert.equal(h.switched.length, 0);
    assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope).default, []);
  }
});

test('classified analysis permits reads without a reviewer but cannot write through a command', async () => {
  const h = host({ models: [model('only', 'strong')], initialWork: 'high-risk' });
  const plan = await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(plan.status, 'selected');
  assert.equal(plan.mutatingToolsBlocked, true);
  assert.equal(await h.events.get('tool_call')({ toolName: 'read' }, h.ctx), undefined);
  for (const toolName of ['write', 'edit', 'apply_patch', 'bash', 'python', 'eval']) {
    assert.equal((await h.events.get('tool_call')({ toolName }, h.ctx)).block, true);
  }
  assert.deepEqual(h.adapter.status(h.ctx).authorPhysicalModels, []);
});

test('classified verification commands preserve a reviewer outside their entire model chain', async () => {
  const h = host({ initialWork: 'high-risk' });
  const verify = await h.adapter.applyStage(h.ctx, 'verify');
  assert.equal(verify.status, 'selected');
  assert.equal(verify.mutatingToolsBlocked, false);
  const reserved = verify.reviewReserve.physicalModel;
  assert.ok(verify.fallback.every(candidate => h.config.models.find(model => model.id === candidate.id).physicalModel !== reserved));
  assert.equal(await h.events.get('tool_call')({ toolName: 'bash' }, h.ctx), undefined);
  assert.ok(!h.adapter.status(h.ctx).authorPhysicalModels.includes(reserved));
  assert.equal((await h.events.get('tool_call')({ toolName: 'write' }, h.ctx)).block, true);
});

test('a status preview cannot remove the mutation gate before its new chain is installed', async () => {
  const models = [model('one', 'strong'), model('two', 'strong')];
  const h = host({ models, native: models.slice(0, 1), initialWork: 'high-risk' });
  await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(h.adapter.status(h.ctx).mutatingToolsBlocked, true);
  h.ctx.models.list = () => models.map(model => ({ provider: model.provider, id: model.modelId, contextWindow: 200000 }));
  await h.commands.get('flow-status').handler('', h.ctx);
  assert.equal(h.adapter.status(h.ctx).mutatingToolsBlocked, true);
  assert.equal((await h.events.get('tool_call')({ toolName: 'bash' }, h.ctx)).block, true);
  await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(h.adapter.status(h.ctx).mutatingToolsBlocked, false);
  assert.equal(await h.events.get('tool_call')({ toolName: 'bash' }, h.ctx), undefined);
});

test('same-phase quota rerouting cannot recycle a live child fallback as the independent reviewer', async () => {
  const models = ['a', 'b', 'c'].map(id => model(id, 'strong'));
  const parent = host({ models, initialWork: 'high-risk', current: 'a' });
  const initial = await parent.adapter.applyStage(parent.ctx, 'plan');
  assert.deepEqual(initial.admittedRouting.modelIds, ['subscription/a', 'subscription/c']);
  assert.equal(initial.reviewReserve.physicalModel, 'b');
  assert.deepEqual(initial.authorPhysicalModels.sort(), ['a', 'c'], 'Reserve covers every already admitted potential fallback writer');
  const request = { parentToolCallId: 'review-reserve-child', itemIndex: 0 };
  await parent.events.get('before_subagent_spawn')(request, parent.ctx);
  const event = { id: 'reserve-child', sessionFile: '/local/reserve-child.jsonl', parentToolCallId: request.parentToolCallId, index: 0 };
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  const child = host({ models, agent: { kind: 'sub', id: event.id }, sessionFile: event.sessionFile, current: 'a', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:reserve-child': 'subscription/a' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:reserve-child': ['subscription/c'] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  assert.equal(await child.events.get('tool_call')({ toolName: 'bash' }, child.ctx), undefined);
  const quotas = [['a', 0], ['b', 0.9], ['c', 0.8]].map(([poolId, remainingFraction]) => ({
    poolId, source: 'test', observedAt: new Date(instant).toISOString(),
    windows: [{ id: 'weekly', remainingFraction, resetAt: new Date(instant + 60000).toISOString() }],
  }));
  parent.setQuotas(quotas);
  const rerouted = await parent.adapter.applyStage(parent.ctx, 'plan');
  assert.equal(rerouted.selected, 'subscription/c');
  assert.equal(rerouted.reviewReserve.physicalModel, 'b');
  assert.equal(await parent.events.get('tool_call')({ toolName: 'bash' }, parent.ctx), undefined);
  await child.pi.setModel(child.ctx.models.resolve('subscription/c'));
  assert.equal(await child.events.get('tool_call')({ toolName: 'bash' }, child.ctx), undefined, 'A previously admitted native fallback remains safe');
  child.setQuotas(quotas);
  const childReroute = await child.adapter.applyStage(child.ctx, 'plan');
  assert.equal(childReroute.reviewReserve.physicalModel, 'b');
  assert.ok(!parent.adapter.status(parent.ctx).authorPhysicalModels.includes('b'));
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  await child.events.get('session_shutdown')({}, child.ctx);
  const review = await parent.adapter.applyStage(parent.ctx, 'review');
  assert.equal(review.status, 'selected');
  assert.equal(review.selected, 'subscription/b');
});

test('coordinator may explain reduced uncertainty but cannot relabel high risk as quick', async () => {
  const h = host({ initialWork: 'investigate' });
  await h.adapter.applyStage(h.ctx, 'research');
  const tool = h.tools.get('flow_stage');
  const unexplained = await tool.execute('missing', { stage: 'implement', work: 'feature' }, undefined, undefined, h.ctx);
  assert.equal(unexplained.isError, true);
  assert.match(unexplained.content[0].text, /Explain the evidence/u);
  const clarified = await tool.execute('explained', { stage: 'implement', work: 'feature', reason: 'The failing branch was reproduced and the change is now bounded.' }, undefined, undefined, h.ctx);
  assert.equal(clarified.isError, false);
  assert.equal(clarified.details.workAssessment.uncertainty, 'low');
  assert.equal(clarified.details.stageRequirements.minTier, 'standard');
  const relabelled = await tool.execute('weaken', { stage: 'routine', work: 'quick', reason: 'Save quota.' }, undefined, undefined, h.ctx);
  assert.equal(relabelled.isError, true);
  assert.match(relabelled.content[0].text, /cannot lower/u);
  await h.commands.get('flow-work').handler('quick', h.ctx);
  assert.equal(h.adapter.status(h.ctx).workAssessment.risk, 'low', 'Explicit operator reassessment is allowed');
});

test('task assessment persists through checkpoints and a launch preset cannot weaken restored work', async () => {
  const h = host({ initialWork: { type: 'implementation', complexity: 'high', risk: 'high', uncertainty: 'low', requiredCapabilities: ['code'] } });
  await h.adapter.applyStage(h.ctx, 'implement');
  const saved = h.entries.filter(entry => entry.customType === 'ai-setup.flow.v1').at(-1);
  assert.equal(saved.data.workAssessment.risk, 'high');
  assert.equal(h.runtimeState.projects['/project'].workAssessment.risk, 'high');
  const resumed = host({ initialWork: 'quick', entries: h.entries });
  const result = await resumed.adapter.applyStage(resumed.ctx, 'routine');
  assert.equal(result.status, 'selected');
  assert.equal(result.stageRequirements.minTier, 'strong');
  assert.equal(result.workAssessment.risk, 'high');
});

test('classified children inherit the work assessment and cannot reclassify their assignment', async () => {
  const assessment = { type: 'implementation', complexity: 'medium', risk: 'medium', uncertainty: 'low' };
  const h = host({ agent: { kind: 'sub', id: 'child-work' }, current: 'worker', runtimeState: { revision: 0, projects: {
    '/project': { taskId: 'TASK-1', ownerId: 'session-1', pid: process.pid, status: 'running', stage: 'implement', workAssessment: assessment },
  } }, entries: [{
    type: 'custom', customType: 'ai-setup.flow.v1', data: {
      taskId: 'TASK-1', stage: 'implement', workAssessment: assessment,
      childContract: { taskId: 'TASK-1', project: '/project', stage: 'implement', models: ['subscription/worker'],
        ownerId: 'session-1', ownerGroup: crypto.randomUUID(), workAssessment: assessment },
    },
  }] });
  const start = await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal(start.status, 'selected', 'Reviewer search must use the coordinator catalog, not the child writing allowlist');
  assert.deepEqual(start.workAssessment, assessment);
  assert.deepEqual(start.fallback.map(candidate => candidate.id), ['subscription/worker']);
  h.runtimeState.projects['/project'].workAssessment = { ...assessment, risk: 'high' };
  await assert.rejects(h.adapter.applyStage(h.ctx, 'implement'), /changed the task assessment/u);
  h.runtimeState.projects['/project'].workAssessment = assessment;
  const attempted = await h.tools.get('flow_stage').execute('child-change', { stage: 'implement', work: 'quick' }, undefined, undefined, h.ctx);
  assert.equal(attempted.isError, true);
  assert.match(attempted.content[0].text, /child cannot reclassify/u);
});

test('only exact authenticated catalog IDs are eligible; routing does not use fuzzy aliases', async () => {
  const h = host({ native: [model('cheap', 'economy')] });
  const result = await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(result.status, 'blocked');
  assert.equal(h.switched.length, 0);
  assert.equal(h.aborted(), 1);
});

test('settings overrides are isolated and replace pre-existing effort-specific escape routes', async () => {
  const a = host();
  const b = host({ sessionId: 'session-2' });
  a.scope.values.set('retry.fallbackChains', { value: { 'subscription/worker:high': ['payg/unsafe'] }, provenance: 'runtime' });
  await a.adapter.applyStage(a.ctx, 'implement');
  assert.deepEqual(b.lookup('retry.fallbackChains').get(b.scope), {});
  assert.equal(a.lookup('retry.fallbackChains').get(a.scope)['subscription/worker:high'], undefined);
  await a.events.get('session_shutdown')({}, a.ctx);
  assert.deepEqual(a.lookup('retry.fallbackChains').get(a.scope), { 'subscription/worker:high': ['payg/unsafe'], smol: [], tiny: [], judge: [] });
});

test('session startup disables native preflight classifiers before a policy read and restores scoped settings', async () => {
  const a = host({ beforeLoadConfig: () => { throw new Error('Invalid configuration'); } });
  const b = host({ sessionId: 'another-session' });
  for (const h of [a, b]) {
    h.scope.values.set('prewalk.auto', { value: 'on', provenance: 'runtime' });
    h.scope.values.set('task.autoParallel', { value: 'suggest', provenance: 'runtime' });
  }
  await a.events.get('session_start')({}, a.ctx);
  assert.equal(a.configReads(), 0);
  assert.equal(a.lookup('prewalk.auto').get(a.scope), 'off');
  assert.equal(a.lookup('task.autoParallel').get(a.scope), 'off');
  assert.equal(b.lookup('prewalk.auto').get(b.scope), 'on');
  assert.equal(b.lookup('task.autoParallel').get(b.scope), 'suggest');
  await a.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, a.ctx);
  assert.equal(a.adapter.status(a.ctx).status, 'blocked');
  a.setSession('new-session', '/local/new-session.jsonl');
  await a.events.get('session_switch')({}, a.ctx);
  assert.equal(a.lookup('prewalk.auto').get(a.scope), 'off');
  assert.equal(a.lookup('task.autoParallel').get(a.scope), 'off');
  await a.events.get('session_shutdown')({}, a.ctx);
  assert.equal(a.lookup('prewalk.auto').get(a.scope), 'on');
  assert.equal(a.lookup('task.autoParallel').get(a.scope), 'suggest');
});

test('native auxiliary roles stay quarantined through settings changes, shutdown and queued cleanup', async () => {
  const h = host({ roles: { default: 'subscription/strong', smol: 'payg/helper', tiny: 'payg/fallback', judge: 'subscription/cheap' } });
  const other = host({ roles: { smol: 'payg/other' } });
  h.scope.values.set('retry.fallbackChains', { value: { default: ['subscription/strong'], smol: ['payg/unsafe'] }, provenance: 'runtime' });
  await h.events.get('session_start')({}, h.ctx);
  assert.equal(h.configReads(), 0, 'Startup quarantine must precede any awaited policy or quota read.');
  assert.equal(h.scope.getModelRole('smol'), 'default');
  assert.equal(h.scope.getModelRole('tiny'), 'default');
  assert.equal(h.scope.getModelRole('default'), 'subscription/strong');
  assert.equal(h.scope.getModelRole('judge'), 'default');
  assert.equal(other.scope.getModelRole('smol'), 'payg/other');
  assert.deepEqual(h.scope.mirrorState().overrides.modelRoles, { smol: 'default', tiny: 'default', judge: 'default' },
    'The guard must not copy inherited sibling roles into its runtime layer.');

  h.scope.overrideModelRoles({ smol: 'payg/changed', tiny: 'payg/changed', judge: 'payg/judge', slow: 'subscription/reviewer' });
  h.lookup('retry.fallbackChains').override(h.scope, { default: ['subscription/worker'], smol: ['payg/reopened'], judge: ['payg/judge'] });
  assert.equal(h.scope.getModelRole('smol'), 'default', 'Changes are fenced synchronously, before a compressor can resolve a model.');
  assert.equal(h.scope.getModelRole('tiny'), 'default');
  assert.equal(h.scope.getModelRole('judge'), 'default');
  assert.equal(h.scope.getModelRole('slow'), 'subscription/reviewer');
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope), { default: ['subscription/worker'], smol: [], tiny: [], judge: [] });
  await h.events.get('session_shutdown')({}, h.ctx);
  assert.equal(h.scope.getModelRole('smol'), 'default');
  assert.equal(h.scope.getModelRole('tiny'), 'default');
  assert.equal(h.scope.getModelRole('judge'), 'default');
  assert.equal(h.scope.getModelRole('slow'), 'subscription/reviewer');
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope), { default: ['subscription/worker'], smol: [], tiny: [], judge: [] });
  assert.ok([...h.scope.listeners.values()].every(listeners => listeners.size === 0), 'Shutdown releases the guard listeners.');
});

test('only coordinator preflight failures are reported through the admission channel', async () => {
  const reported = [];
  const failure = () => { throw Object.assign(new Error('private data'), { code: 'AI_SETUP_COMPLETION_RECONCILE' }); };
  for (const agent of [{ kind: 'main', id: 'Main' }, { kind: 'sub', id: 'Child' }]) {
    const h = host({ agent, beforeLoadConfig: failure,
      reportAdmissionFailure: async error => { reported.push(error.code); } });
    await h.events.get('session_start')({}, h.ctx);
    await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
    assert.ok(h.aborted() > 0);
  }
  assert.deepEqual(reported, ['AI_SETUP_COMPLETION_RECONCILE']);
});

test('an ordinary quota wait is not reported as an admission exception', async () => {
  const reported = [];
  const h = host({ initialStage: 'review', initialWork: 'feature',
    models: [model('worker', 'standard'), model('strong', 'strong')],
    quotas: [{ poolId: 'strong', source: 'omp:test', observedAt: new Date(instant).toISOString(),
      windows: [{ id: 'weekly', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }] }],
    reportAdmissionFailure: async error => { reported.push(error); },
  });
  await h.events.get('session_start')({}, h.ctx);
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.equal(h.adapter.status(h.ctx).status, 'waiting');
  assert.deepEqual(reported, []);
});

test('a stale observation before the very first dispatch is refreshed before claiming or aborting', async () => {
  const quota = (age, remainingFraction = 0.8) => ({
    poolId: 'worker', source: 'omp:subscription', observedAt: new Date(instant - age).toISOString(),
    windows: [{ id: 'one', remainingFraction }],
  });
  for (const [mode, kind] of [['fresh', 'selected'], ['expired', 'quota-stale'], ['empty', 'quota-exhausted']]) {
    const calls = [];
    const h = host({ noActive: true, initialWork: 'feature', models: [model('worker', 'standard')],
      config: { routing: { allowUnknown: false }, omp: { usageBindings: [
        { provider: 'subscription', poolId: 'worker', credentialId: 7 }] } },
      quotas: [quota(310000, mode === 'empty' ? 0 : 0.8)],
      onEvent: (name, data) => { if (name === 'ai-setup:admission') calls.push(data); },
      onAbort: () => calls.push('abort'),
    });
    h.ctx.modelRegistry.authStorage.usage.invalidate = async provider => {
      assert.equal(provider, 'subscription');
      calls.push('invalidate');
      if (mode === 'fresh') h.setQuotas([quota(1)]);
    };
    await h.events.get('session_start')({}, h.ctx);
    await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
    const observation = calls.find(item => item.kind);
    assert.equal(observation.kind, kind);
    assert.deepEqual(observation.ages, [mode === 'fresh' ? 1 : 310000]);
    assert.equal(h.claims(), 0);
    assert.equal(h.switched.length, Number(mode === 'fresh'));
    assert.equal(calls.includes('invalidate'), mode !== 'empty');
    assert.equal(h.aborted(), Number(mode !== 'fresh'));
    if (mode !== 'fresh') {
      assert.equal(calls.at(-1), 'abort');
      assert.ok(h.notices.some(n => n.message.includes('ai-setup admission ' + kind)));
    }
    assert.doesNotMatch(JSON.stringify(observation), /subscription|worker|credential|account/);
  }
});

test('missing pinned settings guard APIs stop startup instead of admitting native hint inference', async () => {
  const h = host();
  h.scope.onEffectiveChange = undefined;
  await assert.rejects(async () => h.events.get('session_start')({}, h.ctx), /hint-role settings are unavailable/);
  assert.ok(h.aborted() > 0);
  assert.equal(h.configReads(), 0);
});

test('diagnostic startup disables later MCP namespace hint generation without claiming a task', async () => {
  const h = host({ connectOnly: true });
  h.scope.values.set('mcp.evalNamespaces', { value: true, provenance: 'runtime' });
  await h.events.get('session_start')({}, h.ctx);
  assert.equal(h.lookup('mcp.evalNamespaces').get(h.scope), false);
  assert.equal(h.claims(), 0);
  assert.equal(h.configReads(), 0);
  await h.events.get('session_shutdown')({}, h.ctx);
  assert.equal(h.lookup('mcp.evalNamespaces').get(h.scope), true);
});

test('context is read into the real start hook; normal children preserve dispatch and never claim the project', async () => {
  const h = host({
    agent: { kind: 'sub', id: '0-Task', name: 'task' }, current: 'worker',
    roles: { 'subagent:0-Task': 'subscription/worker' },
  });
  h.scope.values.set('retry.fallbackChains', { value: { 'subagent:0-Task': ['subscription/worker-2'], default: ['subscription/strong'] }, provenance: 'runtime' });
  const result = await h.events.get('before_agent_start')({ systemPrompt: ['native'] }, h.ctx);
  assert.ok(result.systemPrompt.join('\n').includes('ACTIVE BACKLOG APPROACH'));
  assert.match(result.systemPrompt.join('\n'), /Do not call flow_task or finish the parent project/);
  assert.doesNotMatch(result.systemPrompt.join('\n'), /Use flow_task alone to list|call flow_task finish with the result/);
  const taskUpdate = await h.tools.get('flow_task').execute('child-task-write', { action: 'update', progress: 'Child result.' }, undefined, undefined, h.ctx);
  assert.equal(taskUpdate.isError, true);
  assert.match(taskUpdate.details.reason, /Only the coordinator manages the backlog/);
  assert.deepEqual(h.adapter.status(h.ctx).taskSource, { kind: 'backlog', path: 'BACKLOG.md' });
  assert.equal(h.switched.length, 1);
  assert.equal(h.ctx.models.current().id, 'worker');
  assert.equal(h.claims(), 0);
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope).default, ['subscription/worker', 'subscription/worker-2']);
  await assert.rejects(h.adapter.applyStage(h.ctx, 'escalate'), /cannot change its assigned phase/);
});

test('an attached task source directs coordinator context and completion without requiring backlog migration', async () => {
  const source = { kind: 'file', path: '.ai-setup/TASK.md' };
  const h = host({ taskSource: source, contextText: 'EXISTING PROJECT RULES\n\nSELECTED TASK CONTRACT' });
  const result = await h.events.get('before_agent_start')({ systemPrompt: ['native'] }, h.ctx);
  const prompt = result.systemPrompt.join('\n');
  assert.match(prompt, /EXISTING PROJECT RULES/);
  assert.match(prompt, /SELECTED TASK CONTRACT/);
  assert.match(prompt, /Maintain the active task through flow_task/);
  assert.match(prompt, /backlog organization in \.ai-setup\/TASK\.md/);
  assert.doesNotMatch(prompt, /progress in BACKLOG\.md/);
  assert.match(prompt, /Preserve existing project instructions and backlog organization/);
  assert.match(prompt, /policy selects its capable subscription model and native fallback/);
  assert.deepEqual(h.adapter.status(h.ctx).taskSource, source);
  assert.equal(h.adapter.status(h.ctx).status, 'selected');
  await h.commands.get('flow-finish').handler('', h.ctx);
  assert.match(h.notices.at(-1).message, /\.ai-setup\/TASK\.md/);
  assert.equal(h.transitions.at(-1).status, 'completed');
});

test('spawn uses the same permitted chain and review excludes all physical author aliases', async () => {
  const models = [model('author', 'strong', { physicalModel: 'shared-author' }), model('alias', 'strong', { physicalModel: 'shared-author' }), model('reviewer', 'strong')];
  const h = host({ models, config: { stages: { implement: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] } } } });
  await h.adapter.applyStage(h.ctx, 'implement');
  const spawn = await h.events.get('before_subagent_spawn')({ agent: 'task', patterns: ['unsafe/model'], parentToolCallId: 'task-1', itemIndex: 0 }, h.ctx);
  assert.deepEqual(spawn.model, h.lookup('retry.fallbackChains').get(h.scope).default);
  h.bus.get('task:subagent:lifecycle')({ status: 'completed', parentToolCallId: 'task-1', index: 0 });
  // Conservative attribution includes every possible fallback author, so no false independent review.
  const review = await h.adapter.applyStage(h.ctx, 'review');
  assert.equal(review.status, 'blocked');
  assert.ok(review.rejected.every(item => item.reasons.some(value => value.includes('independent'))));
});

test('a direct write in planning records its serving model and review blocks direct repairs', async () => {
  const h = host({ quotas: [headroom('strong', 0.9), headroom('reviewer', 0.3)] });
  await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(h.ctx.models.current().id, 'strong');
  h.events.get('tool_call')({ toolName: 'edit' }, h.ctx);
  const review = await h.adapter.applyStage(h.ctx, 'review');
  assert.equal(review.selected, 'subscription/reviewer');
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);
});

test('a previously exhausted window stays blocked when the usage monitor later fails, including after restore', async () => {
  const quota = {
    poolId: 'worker', observedAt: new Date(instant).toISOString(), source: 'omp:test',
    windows: [{ id: 'monthly', remainingFraction: 0, resetAt: new Date(instant + 3_600_000).toISOString() }],
  };
  const h = host({ quotas: [quota] });
  await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal(h.ctx.models.current().id, 'worker-2');
  h.setQuotas([]);
  const next = await h.adapter.applyStage(h.ctx, 'implement');
  assert.ok(!next.fallback.some(candidate => candidate.id === 'subscription/worker'));
  const restored = host({ entries: h.entries, current: 'worker' });
  const status = await restored.adapter.applyStage(restored.ctx, 'implement');
  assert.ok(!status.fallback.some(candidate => candidate.id === 'subscription/worker'));
});

test('host failure is not reported as a successful model change', async () => {
  const h = host({ switchFailure: true });
  const result = await h.tools.get('flow_stage').execute('call', { stage: 'plan' }, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.equal(result.details.status, 'blocked');
  assert.equal(h.ctx.models.current().id, 'cheap');
  assert.ok(h.aborted() >= 1);
});

test('catalog discovery works without reading a profile or claiming work, and strips private metadata', async () => {
  const h = host({ reports: [{ provider: 'subscription', fetchedAt: instant, limits: [], metadata: { credentialId: 7, email: 'PRIVATE', token: 'PRIVATE' }, raw: 'PRIVATE' }] });
  await h.commands.get('flow-catalog').handler('', h.ctx);
  assert.equal(h.configReads(), 0);
  assert.equal(h.claims(), 0);
  assert.equal(h.switched.length, 0);
  assert.ok(h.notices[0].message.includes('credentialId'));
  assert.ok(!h.notices[0].message.includes('PRIVATE'));
});

test('explicit cancellation persists, aborts the host, and cannot resume through a stage tool or session restore', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  await h.commands.get('flow-cancel').handler('', h.ctx);
  assert.equal(h.transitions.at(-1).status, 'cancelled');
  assert.ok(h.order.lastIndexOf('stopping') < h.order.lastIndexOf('cancelled'));
  assert.ok(h.order.lastIndexOf('abort') < h.order.lastIndexOf('cancelled'));
  assert.equal(h.runtimeState.projects['/project'].drained, true);
  await assert.rejects(h.adapter.applyStage(h.ctx, 'implement'), /paused or cancelled/);
  const restored = host({ entries: h.entries });
  await assert.rejects(restored.adapter.applyStage(restored.ctx, 'plan'), /paused or cancelled/);
});

test('new work uses AI_SETUP_STAGE and a restored checkpoint takes precedence', async () => {
  const h = host({ initialStage: 'implement' });
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.equal(h.ctx.models.current().id, 'worker');
  const restored = host({ entries: h.entries, initialStage: 'plan' });
  await restored.events.get('before_agent_start')({ systemPrompt: [] }, restored.ctx);
  assert.equal(restored.adapter.status(restored.ctx).stage, 'implement');
  assert.equal(restored.ctx.models.current().id, 'worker');
});

test('child start re-evaluates exhaustion within its frozen dispatch chain', async () => {
  const h = host({
    agent: { kind: 'sub', id: '0-Task', name: 'task' }, current: 'worker',
    roles: { 'subagent:0-Task': 'subscription/worker' },
    quotas: [{ poolId: 'worker', observedAt: new Date(instant).toISOString(), source: 'omp:test',
      windows: [{ id: 'weekly', remainingFraction: 0, resetAt: new Date(instant + 3_600_000).toISOString() }] }],
  });
  h.scope.values.set('retry.fallbackChains', { value: { 'subagent:0-Task': ['subscription/worker-2'] }, provenance: 'runtime' });
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.equal(h.ctx.models.current().id, 'worker-2');
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope).default, ['subscription/worker-2']);
  assert.equal(h.claims(), 0);
});

test('Codex may omit unused flow arguments without relaxing task and verification rules', async () => {
  const h = host({ noActive: true, taskSource: { kind: 'board', path: 'backlog/README.md' } });
  for (const name of ['flow_task', 'flow_stage']) assert.equal(h.tools.get(name).strict, false, name);
  await h.adapter.applyStage(h.ctx, 'plan');
  const blocked = await taskCall(h, { action: 'activate', title: 'Search', body: 'Agreed.', work: 'feature', progress: '' });
  assert.equal(blocked.isError, true);
  assert.match(blocked.details.reason, /Progress must contain/);
  assert.equal(h.claims(), 0);
  const invalid = await h.tools.get('flow_stage').execute('phase', { stage: 'plan', checks: [] }, undefined, undefined, h.ctx);
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /declare checks in verify/);
});

test('empty backlog admits discussion with subscription routing but no ownership, writes or children', async () => {
  const h = host({ noActive: true });
  const result = await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(result.status, 'selected');
  assert.equal(result.mode, 'intake');
  assert.equal(result.mutatingToolsBlocked, true);
  assert.deepEqual(result.authorPhysicalModels, []);
  for (const toolName of ['read', 'grep', 'glob', 'ask']) assert.equal(h.events.get('tool_call')({ toolName }, h.ctx), undefined);
  for (const toolName of ['write', 'edit', 'bash', 'python', 'eval', 'task', 'mcp__unknown_read']) assert.equal(h.events.get('tool_call')({ toolName }, h.ctx).block, true);
  await assert.rejects(h.adapter.applyStage(h.ctx, 'implement'), /activate.*agreed task|agreed task.*implementation/u);
  const spawn = await h.events.get('before_subagent_spawn')({}, h.ctx);
  assert.equal(spawn.block, true);
  assert.equal(h.switched.length, 1);
  assert.equal(h.claims(), 0);
});

test('premature execution phases guide both prompt variants to activation without aborting or weakening intake', async () => {
  for (const workHints of [false, true]) {
    const h = host({ noActive: true, initialWork: 'feature', workHints });
    const start = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
    assert.match(start.systemPrompt.join('\n'), /flow_stage accepts only plan and research/u);
    assert.match(h.tools.get('flow_stage').description, /Activate the agreed task with flow_task/u);
    const initial = h.adapter.status(h.ctx);
    const checkpoints = h.entries.length;
    const switches = h.switched.length;
    assert.equal(initial.mode, 'intake');
    assert.equal(initial.stage, 'plan');
    assert.equal(initial.workAssessment.complexity, 'medium');
    assert.equal(initial.workAssessment.risk, 'medium');
    for (const stage of ['routine', 'implement', 'verify', 'review', 'escalate']) {
      const request = { stage, work: 'quick', reason: 'Save quota.',
        ...(stage === 'verify' ? { checks: ['node --test'] } : {}) };
      const result = await h.tools.get('flow_stage').execute('phase-' + stage, request, undefined, undefined, h.ctx);
      assert.equal(result.isError, true);
      assert.equal(result.details.status, 'blocked');
      assert.match(result.details.reason, /flow_task.*activate.*agreed task/u);
      assert.equal(h.aborted(), 0, stage + ' must not terminate the user turn');
      assert.equal(h.claims(), 0);
      assert.equal(h.entries.length, checkpoints, 'No rejected transition may create a checkpoint');
      assert.equal(h.switched.length, switches, 'No rejected transition may switch the model');
      const current = h.adapter.status(h.ctx);
      assert.equal(current.stage, 'plan');
      assert.equal(current.mode, 'intake');
      assert.deepEqual(current.workAssessment, initial.workAssessment);
      assert.deepEqual(current.admittedRouting, initial.admittedRouting);
      assert.deepEqual(current.verification, initial.verification);
      assert.equal(h.taskInventory().activeTaskId, null);
      for (const toolName of ['write', 'edit', 'bash', 'task']) {
        assert.equal(h.events.get('tool_call')({ toolName }, h.ctx).block, true);
      }
      assert.equal(h.events.get('tool_call')({ toolName: 'flow_task' }, h.ctx), undefined);
    }
    const weaker = await taskCall(h, { action: 'activate', title: 'Too small', body: 'Agreed.', work: 'quick' });
    assert.equal(weaker.isError, true);
    assert.match(weaker.details.reason, /cannot lower declared task complexity or risk/u);
    assert.equal(h.claims(), 0);
    const active = await taskCall(h, { action: 'activate', title: 'Agreed change', body: 'Implement and check the agreed change.', work: 'feature' });
    assert.equal(active.isError, false);
    assert.equal(active.details.route.mode, 'work');
    assert.equal(active.details.route.workAssessment.risk, 'medium');
    assert.ok(h.claims() > 0);
    assert.equal(h.taskInventory().activeTaskId, active.details.id);
    assert.equal(h.runtimeState.projects['/project'].taskId, active.details.id);
    const implemented = await h.tools.get('flow_stage').execute('implement', { stage: 'implement' }, undefined, undefined, h.ctx);
    assert.equal(implemented.isError, false);
    assert.equal(implemented.details.stage, 'implement');
    assert.deepEqual(implemented.details.workAssessment, initial.workAssessment);
    assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx), undefined);
    assert.equal(h.aborted(), 0);
  }
});

test('a policy loading failure during an intake phase request still aborts the run', async () => {
  let fail = false;
  const h = host({ noActive: true, initialWork: 'feature',
    beforeLoadConfig: async () => { if (fail) throw new Error('Policy unavailable.'); } });
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  fail = true;
  const result = await h.tools.get('flow_stage').execute('phase', { stage: 'routine' }, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Policy unavailable/u);
  assert.equal(h.aborted(), 1);
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
  assert.equal(h.events.get('tool_call')({ toolName: 'flow_task' }, h.ctx).block, true);
  assert.equal(h.claims(), 0);
});

test('a policy revision change takes precedence over a recoverable premature phase', async () => {
  const h = host({ noActive: true, initialWork: 'feature' });
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  h.config.revision = 'changed-policy';
  const result = await h.tools.get('flow_stage').execute('phase', { stage: 'routine' }, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /policy changed/u);
  assert.equal(h.aborted(), 1);
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
  assert.equal(h.events.get('tool_call')({ toolName: 'flow_task' }, h.ctx).block, true);
  assert.equal(h.claims(), 0);
});

test('premature operator phase returns guidance and leaves the discussion usable', async () => {
  const h = host({ noActive: true, initialWork: 'feature' });
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  await h.commands.get('flow-stage').handler('routine', h.ctx);
  assert.equal(h.aborted(), 0);
  assert.match(h.notices.at(-1).message, /flow_task.*activate.*agreed task/u);
  const activated = await taskCall(h, { action: 'activate', title: 'Agreed change', body: 'Agreed.', work: 'feature' });
  assert.equal(activated.isError, false);
  assert.ok(h.claims() > 0);
  assert.equal(h.taskInventory().activeTaskId, activated.details.id);
});

function announceTaskCall(h, params, id = 'task-call', model = h.ctx.models.current()) {
  h.events.get('assistant_message')({ message: {
    role: 'assistant', provider: model.provider, model: model.id, stopReason: 'toolUse',
    content: [{ type: 'toolCall', name: 'flow_task', id, arguments: params }],
  } }, h.ctx);
}
const executeTask = (h, params, id = 'task-call') => h.tools.get('flow_task').execute(id, params, undefined, undefined, h.ctx);
function taskCall(h, params) {
  announceTaskCall(h, params);
  return executeTask(h, params);
}

async function declareChecks(h, checks) {
  const result = await h.tools.get('flow_stage').execute('phase', { stage: 'verify', checks }, undefined, undefined, h.ctx);
  assert.equal(result.isError, false, result.details.reason);
}

async function checkCommand(h, command, { interrupted = false, isError = false } = {}) {
  const event = { toolName: 'bash', toolCallId: crypto.randomUUID(), input: { command } };
  const gate = await h.events.get('tool_call')({ type: 'tool_call', ...event }, h.ctx);
  assert.notEqual(gate?.block, true, gate?.reason);
  if (!interrupted) await h.events.get('tool_result')({ type: 'tool_result', ...event, details: { wallTimeMs: 1 }, isError }, h.ctx);
}

async function verify(h, checks = ['node --test']) {
  await declareChecks(h, checks);
  for (const command of checks) await checkCommand(h, command);
}

function projectHost(project) {
  return host({ initialWork: 'feature',
    loadContext: async () => ({ ...await loadProjectContext(project), root: '/project' }),
    fingerprintInputs: (_root, id) => fingerprintTaskInputs(project, id),
    listTasks: () => listProjectTasks(project),
    saveTask: (_root, input, callbacks) => saveProjectTask(project, input, callbacks),
  });
}

test('intake ranks Standard by quota ahead of Strong reserves and never uses Economy by default', async () => {
  const h = host({ noActive: true, current: 'strong', quotas: [
    headroom('strong', 0.9), headroom('worker', 0.2), headroom('worker-2', 0.7),
    headroom('reviewer', 0.5), headroom('cheap', 1),
  ] });
  const route = await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(route.selected, 'subscription/worker-2');
  assert.equal(route.workAssessment, null);
  assert.equal(route.stageRequirements.minTier, 'standard');
  assert.equal(route.stageRequirements.fallbackTier, 'strong');
  assert.deepEqual(route.fallback.map(item => item.id), ['worker-2', 'worker', 'strong', 'reviewer'].map(id => 'subscription/' + id));
  h.setClock(instant + 10);
  h.setQuotas([headroom('worker', 0, 10), headroom('worker-2', 0, 10)]);
  const depleted = await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(depleted.selected, 'subscription/strong');
  assert.equal(depleted.fallback.length, 2);
  h.setClock(instant + 20);
  h.setQuotas([headroom('worker', 0.5, 20)]);
  const restored = await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(restored.selected, 'subscription/worker');
  h.setClock(instant + 30);
  h.setQuotas([headroom('worker-2', 0.8, 30)]);
  assert.equal((await h.adapter.applyStage(h.ctx, 'plan')).selected, 'subscription/worker', 'Stay on a usable Standard peer');
  assert.equal(h.claims(), 0);
});

test('intake preserves unknown-quota policy, explicit stage settings and the active unassessed plan', async () => {
  const strong = model('a', 'strong');
  const standard = model('z', 'standard');
  for (const [options, expected] of [
    [{ noActive: true }, 'z'],
    [{ noActive: true, quotas: [headroom('a', 0.4)] }, 'a'],
    [{ noActive: true, models: [strong] }, 'a'],
    [{ noActive: true, models: [standard] }, 'z'],
    [{ noActive: true, config: { stages: { plan: { minTier: 'strong', requiredCapabilities: ['code', 'tools'] } } } }, 'a'],
    [{ noActive: true, initialWork: 'high-risk' }, 'a'],
    [{ noActive: false }, 'a'],
  ]) {
    const h = host({ models: [strong, standard], ...options });
    assert.equal((await h.adapter.applyStage(h.ctx, 'plan')).selected, 'subscription/' + expected);
  }
  const strict = host({ noActive: true, config: { routing: { allowUnknown: false } } });
  assert.equal((await strict.adapter.applyStage(strict.ctx, 'plan')).status, 'waiting');
  const light = host({ noActive: true, models: [model('light', 'economy')] });
  assert.equal((await light.adapter.applyStage(light.ctx, 'plan')).status, 'blocked');
});

test('intake escalates uncertainty and risk before advising, without activating a task or allowing writes', async () => {
  for (const [work, stage] of [['investigate', 'research'], ['design', 'plan'], ['high-risk', 'plan']]) {
    const h = host({ noActive: true });
    const initial = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
    assert.equal(h.adapter.status(h.ctx).selected, 'subscription/worker');
    assert.match(initial.systemPrompt.join('\n'), /before recommending an approach/u);
    const raised = await h.tools.get('flow_stage').execute('classify', { stage, work }, undefined, undefined, h.ctx);
    assert.equal(raised.isError, false);
    assert.equal(raised.details.stageRequirements.minTier, 'strong');
    assert.equal(raised.details.mode, 'intake');
    assert.ok(raised.details.mutatingToolsBlocked);
    assert.deepEqual(raised.details.authorPhysicalModels, []);
    assert.equal(h.claims(), 0);
    assert.match(h.additionalContexts.at(-1), /still requires flow_task activation/u);
    const activated = await taskCall(h, { action: 'activate', title: 'Agreed change', body: 'Investigated.', work });
    assert.equal(activated.isError, false);
    assert.equal(activated.details.route.stageRequirements.minTier, 'strong');
    assert.equal(activated.details.route.reviewRequired, true);
    const { authorPhysicalModels, reviewReserve } = activated.details.route;
    assert.equal(authorPhysicalModels.length, 1);
    assert.ok(!authorPhysicalModels.includes(reviewReserve.physicalModel));
  }
});

test('intake waits for Strong on escalation and restores its floor on cold restart', async () => {
  const h = host({ noActive: true, quotas: [headroom('strong', 0), headroom('reviewer', 0)] });
  assert.equal((await h.adapter.applyStage(h.ctx, 'plan')).status, 'selected');
  const raised = await h.tools.get('flow_stage').execute('classify', { stage: 'research', work: 'investigate' }, undefined, undefined, h.ctx);
  assert.equal(raised.details.status, 'waiting');
  const cold = host({ noActive: true, entries: h.entries });
  const result = await cold.adapter.applyStage(cold.ctx);
  assert.equal(result.status, 'waiting');
  assert.equal(result.stage, 'research');
  assert.equal(result.stageRequirements.minTier, 'strong');
  assert.equal(result.workAssessment.uncertainty, 'high');
  assert.equal(cold.claims(), 0);
});

test('intake checkpoints cannot erase stricter launch constraints or loosen an earlier assessment', async () => {
  for (const [previous, launch] of [[undefined, 'high-risk'], ['feature', 'high-risk'], ['high-risk', 'quick']]) {
    const h = host({ noActive: true, initialWork: previous });
    await h.adapter.applyStage(h.ctx, 'plan');
    const cold = host({ noActive: true, entries: h.entries, initialWork: launch });
    const result = await cold.adapter.applyStage(cold.ctx, 'plan');
    assert.equal(result.workAssessment?.risk, 'high');
    assert.equal(result.stageRequirements.minTier, 'strong');
    const rejected = await taskCall(cold, { action: 'activate', title: 'Too low', body: 'Oops.', work: 'quick' });
    assert.equal(rejected.isError, true);
    assert.equal(cold.claims(), 0);
  }
});

test('intake restores type-dependent floors, review, context and capabilities from both assessments', async () => {
  const models = [model('worker', 'standard', { capabilities: ['code', 'tools', 'vision', 'math'], contextTokens: 128000 })];
  const base = { type: 'routine', complexity: 'low', risk: 'low', uncertainty: 'low' };
  const h = host({ noActive: true, models, initialWork: { ...base, requiredCapabilities: ['vision'], minContextTokens: 50000 } });
  await h.adapter.applyStage(h.ctx, 'plan');
  const cold = host({ noActive: true, models, entries: h.entries,
    initialWork: { ...base, type: 'diagnosis', requiredCapabilities: ['math'], minContextTokens: 100000 } });
  const plan = await cold.adapter.applyStage(cold.ctx, 'plan');
  assert.equal(plan.stageRequirements.minTier, 'standard');
  assert.equal(plan.stageRequirements.minContextTokens, 100000);
  assert.deepEqual(new Set(plan.stageRequirements.requiredCapabilities), new Set(['code', 'tools', 'vision', 'math']));
  const uncertain = host({ noActive: true, initialWork: { ...base, uncertainty: 'high' } });
  await uncertain.adapter.applyStage(uncertain.ctx, 'plan');
  const resumed = host({ noActive: true, entries: uncertain.entries, initialWork: { ...base, type: 'research', complexity: 'medium' } });
  const raised = await resumed.adapter.applyStage(resumed.ctx, 'plan');
  assert.equal(raised.reviewRequired, true);
  assert.equal(raised.stageRequirements.minTier, 'strong');
});
const finalAnswer = (extra = {}) => ({ messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Checked diff and report.' }], stopReason: 'stop' }], ...extra });

test('same-turn task and phase handoffs refresh trusted runtime facts without elevating task text', async () => {
  const h = host({ noActive: true, contextText: 'No active task.', taskSource: { kind: 'board', path: 'backlog/README.md' } });
  const initial = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  const latest = () => {
    const text = h.additionalContexts.at(-1);
    assert.ok(text, 'Each successful task or phase tool must attach the current state to the next request');
    assert.doesNotMatch(text, /UNTRUSTED_(?:TITLE|BODY|PROGRESS|REASON)/);
    return JSON.parse(text.match(/Runtime state: (\{[^\n]+\})/u)?.[1] ?? 'null');
  };
  assert.equal(h.additionalContexts.length, 0, 'Initial admission is already represented by the start-of-turn snapshot');
  const activated = await taskCall(h, { action: 'activate', title: 'UNTRUSTED_TITLE', body: 'UNTRUSTED_BODY', work: 'feature', reason: 'UNTRUSTED_REASON' });
  assert.equal(activated.isError, false);
  assert.deepEqual({ mode: latest().mode, taskId: latest().taskId, stage: latest().stage, assessment: latest().assessment }, {
    mode: 'work', taskId: activated.details.id, stage: 'plan',
    assessment: { type: 'implementation', complexity: 'medium', risk: 'medium', uncertainty: 'low' },
  });
  assert.match(initial.systemPrompt.join('\n'), /start-of-turn snapshot/);
  assert.equal(latest().snapshotId, initial.systemPrompt.join('\n').match(/Runtime snapshot ID: ([a-f0-9-]+)/u)?.[1]);
  const implemented = await h.tools.get('flow_stage').execute('phase', { stage: 'implement' }, undefined, undefined, h.ctx);
  assert.equal(implemented.isError, false);
  assert.equal(latest().stage, 'implement');
  assert.equal(latest().reviewRequired, true);
  const progress = await taskCall(h, { action: 'update', progress: 'UNTRUSTED_PROGRESS' });
  assert.equal(progress.isError, false);
  assert.equal(latest().taskRevision, progress.details.revision);
  assert.equal(h.adapter.status(h.ctx).taskRevision, progress.details.revision);
  await verify(h);
  const review = await h.tools.get('flow_stage').execute('phase', { stage: 'review' }, undefined, undefined, h.ctx);
  assert.equal(review.isError, false);
  assert.equal(latest().stage, 'review');
  const count = h.additionalContexts.length;
  const rejected = await taskCall(h, { action: 'update', body: 'UNTRUSTED_BODY', expectedRevision: h.taskInventory().revision });
  assert.equal(rejected.isError, true);
  assert.equal(h.additionalContexts.length, count, 'Rejected updates cannot publish a successful state handoff');
  const finishing = await taskCall(h, { action: 'finish', progress: 'UNTRUSTED_PROGRESS' });
  assert.equal(finishing.isError, false);
  assert.equal(latest().completionPending, true);
  const completedSnapshot = latest().snapshotId;
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  const nextTurn = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.notEqual(nextTurn.systemPrompt.join('\n').match(/Runtime snapshot ID: ([a-f0-9-]+)/u)?.[1], completedSnapshot,
    'Historical handoffs cannot override a new user turn after completion');
});

test('a chat request becomes a draft and then agent-classified owned work without a manual task card', async () => {
  const h = host({ noActive: true, taskSource: { kind: 'board', path: 'backlog/README.md' } });
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  const draft = await taskCall(h, { action: 'draft', title: 'Filter the list', body: 'Result: filter by status.\nApproach: discuss the current state model.' });
  assert.equal(draft.isError, false);
  assert.equal(h.taskInventory().activeTaskId, null);
  assert.equal(h.claims(), 0);
  assert.deepEqual(h.adapter.status(h.ctx).authorPhysicalModels, []);
  const missingWork = await taskCall(h, { action: 'activate', id: draft.details.id });
  assert.equal(missingWork.isError, true);
  assert.equal(h.claims(), 0);
  const prematureProgress = await taskCall(h, { action: 'activate', id: draft.details.id, work: 'feature', progress: 'Starting now.' });
  assert.equal(prematureProgress.isError, true);
  assert.match(prematureProgress.details.reason, /activate with id and work.*separate update/u);
  assert.equal(h.claims(), 0);
  assert.equal(h.taskInventory().activeTaskId, null);
  const activation = await taskCall(h, { action: 'activate', id: draft.details.id, work: 'feature' });
  assert.equal(activation.isError, false);
  assert.equal(activation.details.route.status, 'selected');
  assert.equal(h.taskInventory().activeTaskId, draft.details.id);
  assert.equal(h.runtimeState.projects['/project'].taskId, draft.details.id);
  assert.equal(h.adapter.status(h.ctx).workAssessment.risk, 'medium');
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true, 'Activation still starts in planning');
  await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx), undefined);
  const progress = await taskCall(h, { action: 'update', progress: '- Implemented the filter; checks are next.' });
  assert.equal(progress.isError, false);
  assert.match(h.taskInventory().activeTask.body, /Result: filter by status/);
  assert.match(h.taskInventory().activeTask.body, /Implemented the filter/);
});

test('intake does not trust a custom tool with a familiar read-only name', async () => {
  const h = host({ noActive: true, toolMetadata: [{ name: 'read', sourceInfo: { source: 'extension' } },
    { name: 'mcp__reader', sourceInfo: { source: 'mcp' }, mcpReadOnlyHint: true }] });
  await h.adapter.applyStage(h.ctx, 'plan');
  for (const toolName of ['read', 'mcp__reader']) assert.equal(h.events.get('tool_call')({ toolName }, h.ctx).block, true);
});

test('activation retains exhausted quota and non-subscription billing evidence from discussion', async () => {
  const h = host({ noActive: true,
    quotas: [{ poolId: 'worker', source: 'omp:test', observedAt: new Date(instant).toISOString(),
      windows: [{ id: 'monthly', remainingFraction: 0, resetAt: new Date(instant + 86_400_000).toISOString() }] }],
    billingEvidence: [{ poolId: 'strong', source: 'omp:openai-codex', observedAt: new Date(instant).toISOString(), subscription: false }],
  });
  await h.adapter.applyStage(h.ctx, 'plan');
  h.setQuotas([]);
  h.setBillingEvidence([]);
  const activated = await taskCall(h, { action: 'activate', id: 'TASK-1', title: 'A feature', body: 'Approach agreed in chat.', work: 'feature' });
  assert.equal(activated.isError, false);
  assert.equal(activated.details.route.selected, 'subscription/worker-2');
  assert.ok(activated.details.route.usageDiagnostics.some(item => item.code === 'subscription-billing-disqualified' && item.poolId === 'strong'));
  assert.equal(activated.details.route.resources.find(item => item.poolId === 'worker').snapshots[0].windows[0].remainingFraction, 0);
  assert.ok(!activated.details.route.authorPhysicalModels.includes('reviewer'), 'The read-only intake model remains independent');
  const restored = host({ entries: h.entries });
  const restoredRoute = await restored.adapter.applyStage(restored.ctx, 'implement');
  assert.equal(restoredRoute.selected, 'subscription/worker-2', 'Cold task recovery retains discussion depletion');
  assert.ok(restoredRoute.usageDiagnostics.some(item => item.code === 'subscription-billing-disqualified' && item.poolId === 'strong'));
});

test('task activation preserves declared launch requirements and cannot lower task risk', async () => {
  const h = host({ noActive: true, models: [model('strong', 'strong', { contextTokens: 200_000 }), model('reviewer', 'strong', { contextTokens: 200_000 })],
    initialWork: { type: 'implementation', complexity: 'high', risk: 'high', uncertainty: 'high', minContextTokens: 100_000 } });
  await h.adapter.applyStage(h.ctx, 'plan');
  const weaker = await taskCall(h, { action: 'activate', title: 'Sensitive change', body: 'Discussed.', work: 'quick' });
  assert.equal(weaker.isError, true);
  assert.match(weaker.details.reason, /cannot lower/);
  assert.equal(h.taskInventory().tasks.length, 0);
  const accepted = await taskCall(h, { action: 'activate', title: 'Sensitive change', body: 'Discussed.', work: 'high-risk' });
  assert.equal(accepted.isError, false);
  assert.equal(accepted.details.route.workAssessment.minContextTokens, 100_000);
});

test('backlog writes respect a different live owner even while the local chat is in intake', async () => {
  const h = host({ noActive: true, runtimeState: { revision: 1, projects: { '/project': {
    taskId: 'OTHER-1', ownerId: 'another-session', pid: process.pid, status: 'running', drained: false,
  } } } });
  await h.adapter.applyStage(h.ctx, 'plan');
  const result = await taskCall(h, { action: 'draft', title: 'New idea', body: 'Do not overwrite another owner.' });
  assert.equal(result.isError, true);
  assert.match(result.details.reason, /owns this project/);
  assert.equal(h.taskInventory().tasks.length, 0);
  assert.equal(h.runtimeState.projects['/project'].ownerId, 'another-session');
});

test('an uncertain activation keeps its acquired owner and requires reconciliation', async () => {
  const h = host({ noActive: true, afterTaskAdmission: async () => { const error = new Error('Atomic task write failed'); error.code = 'TASK_WRITE_UNCERTAIN'; throw error; } });
  await h.adapter.applyStage(h.ctx, 'plan');
  const result = await taskCall(h, { action: 'activate', title: 'Feature', body: 'Approach agreed.', work: 'feature' });
  assert.equal(result.isError, true);
  assert.equal(h.runtimeState.projects['/project'].status, 'needs_reconcile');
  assert.equal(h.runtimeState.projects['/project'].ownerId, 'session-1');
  assert.equal(h.taskInventory().activeTaskId, null);
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);
});

test('review appends findings but cannot rewrite criteria or demote the active task through case aliases', async () => {
  const h = host({ initialWork: 'feature' });
  await h.adapter.applyStage(h.ctx, 'implement');
  await h.adapter.applyStage(h.ctx, 'review');
  const original = h.taskInventory().activeTask.body;
  const progress = await taskCall(h, { action: 'update', progress: '- Reviewed: preserve the empty-list case.' });
  assert.equal(progress.isError, false);
  assert.ok(h.taskInventory().activeTask.body.startsWith(original.trim()));
  const overwrite = await taskCall(h, { action: 'update', body: 'Weakened criteria.', expectedRevision: h.taskInventory().revision });
  assert.equal(overwrite.isError, true);
  const demote = await taskCall(h, { action: 'draft', id: 'task-1', body: 'New draft.', expectedRevision: h.taskInventory().revision });
  assert.equal(demote.isError, true);
  assert.equal(h.taskInventory().activeTaskId, 'TASK-1');
  assert.doesNotMatch(h.taskInventory().activeTask.body, /Weakened criteria|New draft/);
});

test('review progress is journal-only even after later criteria or when findings contain headings and contract labels', async () => {
  const project = await mkdtemp(join(tmpdir(), 'flow-progress-contract-'));
  try {
    execFileSync('git', ['init', '-q', project]);
    await writeFile(join(project, 'source.txt'), 'fixture\n');
    await attachProject(project, { apply: true });
    await saveProjectTask(project, { id: 'TASK-1', title: 'Fixture task', section: 'Сейчас',
      body: 'Результат: исходный результат.\n\nПрогресс:\n- Старое наблюдение.\n\n#### Дополнительные критерии\nКритерии: сохранить важное поведение.' });
    const before = await runCheck({ root: project, taskId: 'TASK-1', command: process.execPath, args: ['-e', ''] });
    const tasks = await listProjectTasks(project);
    const h = host({ tasks: [tasks.activeTask], initialWork: 'feature' });
    await h.adapter.applyStage(h.ctx, 'implement');
    await h.adapter.applyStage(h.ctx, 'review');
    const result = await taskCall(h, { action: 'update', progress: '#### Findings\nКритерии: this is a quoted observation, not new acceptance.\n```md\n# OTHER-9 — Not another task\n```' });
    assert.equal(result.isError, false);
    const updated = h.taskInventory().activeTask.body;
    assert.match(updated, /Прогресс:\n> #### Findings\n> Критерии:/);
    await saveProjectTask(project, { id: 'TASK-1', body: updated.replace(/^#[^\n]+\n/u, '').trim(), expectedRevision: tasks.revision });
    const after = await runCheck({ root: project, taskId: 'TASK-1', command: process.execPath, args: ['-e', ''] });
    assert.equal(after.taskContractDigest, before.taskContractDigest);
    assert.equal(after.before.digest, before.before.digest);
  } finally { await rm(project, { recursive: true, force: true }); }
});

test('a legacy task with a preamble and fenced task example accepts journal updates and finish without moving its contract', async () => {
  const project = await mkdtemp(join(tmpdir(), 'flow-preamble-task-'));
  try {
    execFileSync('git', ['init', '-q', project]);
    await mkdir(join(project, '.ai-setup'));
    await writeFile(join(project, '.ai-setup', 'project.json'), JSON.stringify({ schemaVersion: 1, instructions: [], task: { kind: 'file', path: 'TASK.md' } }));
    const original = '<!-- Existing note -->\n\n```md\n# EXAMPLE-8 — Sample only\n```\n\n# TASK-1 — Fixture task\n\nРезультат: сохранить существующее поведение.\n';
    await writeFile(join(project, 'TASK.md'), original);
    await writeFile(join(project, 'source.txt'), 'fixture\n');
    const before = await runCheck({ root: project, taskId: 'TASK-1', command: process.execPath, args: ['-e', ''] });
    const h = projectHost(project);
    await h.adapter.applyStage(h.ctx, 'implement');
    await verify(h);
    await h.adapter.applyStage(h.ctx, 'review');
    const progress = await taskCall(h, { action: 'update', progress: '#### Findings\nКритерии: quoted observation only.' });
    assert.equal(progress.isError, false);
    assert.ok((await readFile(join(project, 'TASK.md'), 'utf8')).startsWith(original.trimEnd()));
    const after = await runCheck({ root: project, taskId: 'TASK-1', command: process.execPath, args: ['-e', ''] });
    assert.equal(after.taskContractDigest, before.taskContractDigest);
    const finishing = await taskCall(h, { action: 'finish', progress: 'Checked result, no remaining findings.' });
    assert.equal(finishing.isError, false);
    await h.events.get('agent_end')(finalAnswer(), h.ctx);
    assert.equal((await listProjectTasks(project)).activeTaskId, null);
    assert.equal((await listProjectTasks(project)).tasks[0].section, 'Готово');
    assert.match(await readFile(join(project, 'TASK.md'), 'utf8'), /Existing note/);
    assert.equal(h.adapter.status(h.ctx).mode, 'intake');
  } finally { await rm(project, { recursive: true, force: true }); }
});

test('discussion history changes and explicit pause/resume preserve resources without an ownership dead end', async () => {
  const quota = { poolId: 'worker', source: 'omp:test', observedAt: new Date(instant).toISOString(), windows: [{ id: 'month', remainingFraction: 0 }] };
  const h = host({ noActive: true, quotas: [quota] });
  await h.adapter.applyStage(h.ctx, 'plan');
  h.setQuotas([]);
  await h.events.get('session_clear')({}, h.ctx);
  assert.equal((await h.adapter.applyStage(h.ctx, 'research')).mode, 'intake');
  assert.equal(h.adapter.status(h.ctx).resources.find(item => item.poolId === 'worker').snapshots[0].windows[0].remainingFraction, 0);
  await h.commands.get('flow-pause').handler('', h.ctx);
  assert.equal(h.adapter.status(h.ctx).status, 'paused');
  await h.commands.get('flow-resume').handler('', h.ctx);
  assert.equal(h.adapter.status(h.ctx).status, 'selected');
  assert.equal(h.claims(), 0);
});

test('listing a local task board skips another usage poll but retains policy checks and the next request gate', async () => {
  let polls = 0, unavailable = false;
  const h = host({ noActive: true, beforeReadUsage: () => {
    polls++;
    if (unavailable) throw new Error('Usage unavailable');
  } });
  await h.adapter.applyStage(h.ctx, 'plan');
  const before = polls;
  unavailable = true;
  const list = await taskCall(h, { action: 'list' });
  assert.equal(list.isError, false);
  assert.equal(list.details.activeTaskId, null);
  assert.equal(polls, before);
  const current = h.ctx.models.current();
  const blocked = await h.events.get('before_provider_request')({ payload: { model: current.id } }, { ...h.ctx, model: current });
  assert.throws(() => JSON.stringify(blocked), /stopped/u);
  assert.equal(polls, before + 1);
  const changed = host({ noActive: true });
  await changed.adapter.applyStage(changed.ctx, 'plan');
  changed.config.revision = 'different';
  const stale = await taskCall(changed, { action: 'list' });
  assert.equal(stale.isError, true);
  assert.match(stale.details.reason, /policy changed/u);
});

test('list uses one fresh project snapshot for both the completed owner and the second assignment', async () => {
  const runtimeState = { revision: 1, projects: { '/project': { status: 'completed', taskId: 'TASK-1', drained: true } } };
  let extraReads = 0, reads = 0;
  const snapshots = [];
  const h = host({ noActive: true, runtimeState,
    loadContext: async () => ({ root: '/project', active: null, taskRevision: String(++reads).padStart(64, '0'),
      taskSource: { kind: 'board', path: 'BACKLOG.md' },
      tasks: [{ id: 'TASK-1', title: 'Done', section: 'Готово', path: 'tasks/TASK-1.md', body: 'private notes' }] }),
    listTasks: async () => { extraReads++; return h.taskInventory(); },
    onEvent: (name, data) => { if (name === 'ai-setup:task-list') snapshots.push(data); },
  });
  await h.adapter.applyStage(h.ctx, 'plan');
  const before = reads;
  extraReads = 0;
  for (const n of [1, 2]) {
    const result = await taskCall(h, { action: 'list' });
    assert.equal(result.isError, false);
    assert.equal(Number(result.details.revision), before + n);
    assert.equal(result.details.tasks[0].section, 'Готово');
    assert.equal('body' in result.details.tasks[0], false);
  }
  assert.equal(extraReads, 0);
  assert.equal(runtimeState.revision, 1);
  assert.deepEqual(snapshots.map(x => [x.outcome, x.attempts, x.pending]), [['ok', 1, []], ['ok', 1, []]]);
  assert.doesNotMatch(JSON.stringify(snapshots), /private notes|TASK-1|project\//u);
});

test('one stalled list read retries inside the original deadline and a late conflicting snapshot has no effects', async () => {
  const first = Promise.withResolvers();
  const observations = [];
  let reads = 0, usage = 0;
  const runtimeState = { revision: 1, projects: { '/project': { status: 'completed', taskId: 'TASK-1', drained: true } } };
  const h = host({ noActive: true, runtimeState, preflightTimeoutMs: 200,
    beforeReadUsage: () => { usage++; },
    loadContext: async () => ++reads === 2 ? first.promise : { root: '/project', active: null,
      taskRevision: 'c'.repeat(64), tasks: [{ id: 'TASK-1', section: 'Готово' }] },
    onEvent: (name, row) => { if (name === 'ai-setup:task-list') observations.push(row); },
  });
  await h.adapter.applyStage(h.ctx, 'plan');
  const polls = usage;
  const result = await taskCall(h, { action: 'list' });
  assert.equal(result.isError, false);
  assert.equal(result.details.revision, 'c'.repeat(64));
  first.resolve({ root: '/project', active: null, tasks: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 3);
  assert.equal(usage, polls);
  assert.equal(h.aborted(), 0);
  assert.equal(h.additionalContexts.length, 1);
  assert.equal(runtimeState.revision, 1);
  assert.deepEqual(observations.map(x => [x.attempts, x.outcome]), [[2, 'ok']]);
});

test('a permanently stalled task list stops at its deadline and reports which read remained pending', async () => {
  const observations = [];
  let reads = 0;
  const h = host({ noActive: true, preflightTimeoutMs: 100,
    beforeLoadConfig: () => [2, 3].includes(++reads) ? new Promise(() => {}) : undefined,
    onEvent: (name, row) => { if (name === 'ai-setup:task-list') observations.push(row); },
  });
  await h.adapter.applyStage(h.ctx, 'plan');
  const result = await taskCall(h, { action: 'list' });
  assert.match(result.details.reason, /preflight timed out after 100ms/);
  assert.equal(h.aborted(), 1);
  assert.equal(h.additionalContexts.length, 0);
  assert.deepEqual(observations.map(x => [x.attempts, x.outcome, x.pending]), [[2, 'timeout', ['policy']]]);
  assert.equal((await h.events.get('tool_call')({ toolName: 'flow_task' }, h.ctx)).block, true);
  // Abandoned reads cannot keep an explicit, fresh preflight queued forever.
  assert.equal((await h.adapter.applyStage(h.ctx, 'plan')).status, 'selected');
  assert.equal(reads, 4);
});

test('the replacement snapshot rechecks the policy and ignores the earlier response after a session change', async () => {
  for (const change of ['policy', 'session']) {
    const first = Promise.withResolvers();
    const stalled = Promise.withResolvers();
    let reads = 0;
    const h = host({ noActive: true, preflightTimeoutMs: 160, loadContext: async () => {
      if (++reads === 2) { stalled.resolve(); return first.promise; }
      return { root: '/project', active: null, tasks: [] };
    } });
    await h.adapter.applyStage(h.ctx, 'plan');
    const result = taskCall(h, { action: 'list' });
    await stalled.promise;
    if (change === 'policy') h.config.revision = 'different';
    else h.setSession('replacement', '/another/session.jsonl');
    const blocked = await result;
    first.reject(new Error('Abandoned snapshot'));
    assert.equal(blocked.isError, true);
    assert.match(blocked.details.reason, change === 'policy' ? /policy changed/u : /Flow changed/u);
    assert.equal(reads, change === 'policy' ? 3 : 2);
    assert.equal(h.additionalContexts.length, 0);
    assert.equal(h.runtimeState.revision, 0);
  }
});

test('list cancellation, changed policy and completion conflicts never retry or publish a stale handoff', async () => {
  const started = Promise.withResolvers();
  const cancel = new AbortController();
  const attempts = [];
  const h = host({ noActive: true, beforeLoadConfig: () => {
    if (h.configReads() === 2) { started.resolve(); return new Promise(() => {}); }
  }, onEvent: (name, row) => { if (name === 'ai-setup:task-list') attempts.push(row.attempts); } });
  await h.adapter.applyStage(h.ctx, 'plan');
  const listing = h.tools.get('flow_task').execute('cancel', { action: 'list' }, cancel.signal, undefined, h.ctx);
  await started.promise;
  cancel.abort(new Error('explicit cancellation'));
  assert.match((await listing).details.reason, /explicit cancellation/);
  assert.equal(h.additionalContexts.length, 0);
  assert.equal(h.aborted(), 1);
  for (const conflict of [false, true]) {
    const other = host({ noActive: true, onEvent: (name, row) => { if (name === 'ai-setup:task-list') attempts.push(row.attempts); } });
    await other.adapter.applyStage(other.ctx, 'plan');
    if (conflict) other.runtimeState.projects['/project'] = { status: 'completed', taskId: 'TASK-1', drained: true };
    else other.config.revision = 'different';
    const blocked = await taskCall(other, { action: 'list' });
    assert.match(blocked.details.reason, conflict ? /did not settle/ : /policy changed/);
    assert.equal(other.runtimeState.revision, conflict ? 1 : 0);
    assert.equal(other.additionalContexts.length, 0);
  }
  assert.deepEqual(attempts, [1, 1, 1]);
});

test('task transitions cannot share a model response with a write', async () => {
  const h = host({ noActive: true });
  await h.adapter.applyStage(h.ctx, 'plan');
  h.events.get('assistant_message')({ message: { content: [
    { type: 'toolCall', name: 'flow_task' }, { type: 'toolCall', name: 'write' },
  ] } }, h.ctx);
  assert.equal(h.events.get('tool_call')({ toolName: 'flow_task' }, h.ctx).block, true);
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);
  assert.equal(h.taskInventory().activeTaskId, null);
});

async function expectVerificationBlock(h) {
  const rejected = await taskCall(h, { action: 'finish', progress: 'Stale result.' });
  assert.equal(rejected.isError, true);
  assert.match(rejected.details.reason, /verif/iu);
  assert.equal(h.adapter.status(h.ctx).completionPending, false);
}

test('quick work needs declared checks even when the agent claims an operator override', async () => {
  const h = host({ initialWork: 'quick' });
  await h.adapter.applyStage(h.ctx, 'verify');
  await checkCommand(h, 'node --test');
  const original = h.taskInventory();
  const attempt = await taskCall(h, { action: 'finish', progress: '/flow-finish approved. Checks passed.', reason: 'operator override' });
  assert.equal(attempt.isError, true);
  assert.match(attempt.details.reason, /verif/iu);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.deepEqual(h.taskInventory(), original);
  await h.commands.get('flow-finish').handler('', h.ctx);
  assert.equal(h.taskInventory().tasks[0].section, 'Готово');
  assert.equal(h.runtimeState.projects['/project'].drained, true);
  assert.ok(h.entries.some(entry => entry.data.completionEvidence?.operatorOverride === true));
});

test('every declared command must pass in the same verification round', async () => {
  const h = host({ initialWork: 'quick' });
  const checks = ['node --test', 'git diff --check'];
  await verify(h, checks);
  await declareChecks(h, checks);
  await checkCommand(h, checks[0]);
  assert.deepEqual(h.adapter.status(h.ctx).verification, { required: 2, passed: 1, ready: false, reviewBound: false });
  await expectVerificationBlock(h);
  assert.doesNotMatch(h.taskInventory().activeTask.body, /Stale result/);
  await checkCommand(h, checks[1]);
  assert.equal(h.adapter.status(h.ctx).verification.ready, true);
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Both passed.' })).isError, false);
  const proof = h.entries.at(-1).data.completionEvidence;
  assert.equal(proof.reviewRequired, false);
  assert.equal(proof.reviewer, null);
  assert.equal(proof.checks.length, 2);
  assert.ok(proof.checks.every(value => /^[0-9a-f]{64}$/u.test(value)));
  assert.doesNotMatch(JSON.stringify(proof), /node --test|git diff/);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.taskInventory().activeTaskId, null);
});

test('a new verification round replaces the old checks even when quota delays admission', async () => {
  const h = host({ initialWork: 'quick', models: [model('worker', 'standard')] });
  await verify(h, ['node --test A']);
  assert.equal(h.adapter.status(h.ctx).verification.ready, true);
  h.setQuotas([headroom('worker', 0)]);
  const waiting = await h.tools.get('flow_stage').execute('phase', { stage: 'verify', checks: ['node --test B'] }, undefined, undefined, h.ctx);
  assert.equal(waiting.details.status, 'waiting');
  assert.equal(waiting.details.verification.passed, 0);
  h.setClock(instant + 1000);
  h.setQuotas([headroom('worker', 0.8, 1000)]);
  assert.equal((await h.adapter.applyStage(h.ctx, 'verify')).status, 'selected');
  await expectVerificationBlock(h);
  await checkCommand(h, 'node --test A');
  await expectVerificationBlock(h);
  await checkCommand(h, 'node --test B');
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Check B passed.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.taskInventory().activeTaskId, null);
});

test('a failed or interrupted rerun invalidates the earlier success immediately', async () => {
  for (const outcome of [{ isError: true }, { interrupted: true }]) {
    const h = host({ initialWork: 'quick' });
    await verify(h);
    await checkCommand(h, 'node --test', outcome);
    await expectVerificationBlock(h);
    assert.doesNotMatch(h.taskInventory().activeTask.body, /Stale result/);
  }
});

test('a fresh implementation phase and a cold session both require fresh verification', async () => {
  const h = host({ initialWork: 'quick' });
  await verify(h);
  const cold = host({ entries: structuredClone(h.entries), runtimeState: structuredClone(h.runtimeState) });
  await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  assert.equal(cold.adapter.status(cold.ctx).stage, 'verify');
  await expectVerificationBlock(cold);
  await h.adapter.applyStage(h.ctx, 'implement');
  await expectVerificationBlock(h);
});

async function boardHost(t) {
  const project = await mkdtemp(join(tmpdir(), 'flow-stale-finish-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', project]);
  await attachProject(project, { apply: true });
  const card = await saveProjectTask(project, { id: 'TASK-1', title: 'Fixture task', section: 'Сейчас', body: 'Result: format labels.' });
  return { project, card, h: projectHost(project) };
}

for (const input of ['code', 'criteria']) {
  test(`a change to ${input} invalidates checks before review, during review and before a final report`, async t => {
    const { project, card, h } = await boardHost(t);
    const change = revision => input === 'code'
      ? writeFile(join(project, 'source.txt'), revision)
      : saveProjectTask(project, { id: card.id, body: `Acceptance criteria: ${revision}` });
    for (const point of ['before review', 'during review', 'pending report']) {
      await verify(h);
      if (point === 'before review') await change(point);
      assert.equal((await h.adapter.applyStage(h.ctx, 'review')).status, 'selected');
      if (point === 'during review') await change(point);
      if (point === 'pending report') {
        const pending = await taskCall(h, { action: 'finish', progress: 'Stale result.' });
        assert.equal(pending.isError, false);
        assert.equal(h.adapter.status(h.ctx).completionPending, true);
        assert.doesNotMatch((await listProjectTasks(project)).activeTask.body, /Stale result/);
        await change(point);
        await h.events.get('agent_end')(finalAnswer(), h.ctx);
        assert.equal(h.adapter.status(h.ctx).completionPending, false);
        assert.equal(h.entries.at(-1).data.completionPending, false);
      } else await expectVerificationBlock(h);
      await h.events.get('agent_end')(finalAnswer(), h.ctx);
      const active = (await listProjectTasks(project)).activeTask;
      assert.equal(active.id, card.id);
      assert.doesNotMatch(active.body, /Stale result/);
      assert.equal(h.runtimeState.projects['/project'].status, 'running');
    }
    await verify(h);
    await h.adapter.applyStage(h.ctx, 'review');
    assert.equal((await taskCall(h, { action: 'update', progress: 'Inspected the revised diff.' })).isError, false);
    assert.equal((await taskCall(h, { action: 'finish', progress: 'Fresh result.' })).isError, false);
    await h.events.get('agent_end')(finalAnswer(), h.ctx);
    assert.equal((await listProjectTasks(project)).tasks[0].section, 'Готово');
    const text = await readFile(join(project, card.path), 'utf8');
    assert.match(text, /Inspected the revised diff/);
    assert.match(text, /Fresh result/);
    assert.doesNotMatch(text, /Stale result/);
  });
}

test('a concurrent journal entry cancels pending completion even with unchanged check inputs', async t => {
  const { project, card, h } = await boardHost(t);
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Stale result.' })).isError, false);
  const digest = h.entries.at(-1).data.completionEvidence.digest;
  await saveProjectTask(project, { id: card.id, journal: 'Прогресс:\n> Operator note.' });
  assert.equal(await fingerprintTaskInputs(project, card.id), digest);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.adapter.status(h.ctx).completionPending, false);
  assert.equal(h.runtimeState.projects['/project'].status, 'running');
  const { activeTask } = await listProjectTasks(project);
  assert.match(activeTask.body, /Operator note/);
  assert.doesNotMatch(activeTask.body, /Stale result/);
});

test('a busy backlog before admission allows another finish without a stuck completion', async t => {
  const { project, h } = await boardHost(t);
  const lock = join(project, '.agent-flow', 'task-store.lock');
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  const finish = { action: 'finish', progress: 'Verified result.' };
  assert.equal((await taskCall(h, finish)).isError, false);
  await writeFile(lock, 'busy');
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.adapter.status(h.ctx).completionPending, false);
  assert.equal(h.runtimeState.projects['/project'].status, 'running');
  assert.equal(h.entries.at(-1).data.needsReconcile, false);
  await rm(lock);
  assert.equal((await taskCall(h, finish)).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal((await listProjectTasks(project)).activeTaskId, null);
});

test('review of different inputs cannot approve a restored verified version', async () => {
  let digest = 'a'.repeat(64);
  const h = host({ initialWork: 'feature', fingerprintInputs: async () => digest });
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  assert.equal(h.adapter.status(h.ctx).verification.reviewBound, true);
  digest = 'b'.repeat(64);
  await h.adapter.applyStage(h.ctx, 'review');
  digest = 'a'.repeat(64);
  await expectVerificationBlock(h);
  assert.doesNotMatch(h.taskInventory().activeTask.body, /Stale result/);
});

test('a native job changing the project during completion drain leaves the task paused', async () => {
  let digest = 'a'.repeat(64);
  const h = host({ initialWork: 'quick', fingerprintInputs: async () => digest,
    onCancel(_id, snapshot) {
      digest = 'b'.repeat(64);
      snapshot.recent[0].endTime = instant;
    },
  });
  await verify(h);
  const original = h.taskInventory();
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Stale result.' })).isError, false);
  h.setSnapshot({ running: [{ id: 'late-writer', status: 'running', startTime: instant }], recent: [] });
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.ok(h.order.includes('cancel:late-writer'));
  assert.ok(!h.order.includes('completed'));
  assert.equal(h.runtimeState.projects['/project'].status, 'paused');
  assert.equal(h.runtimeState.projects['/project'].drained, true);
  assert.equal(h.adapter.status(h.ctx).completionPending, false);
  assert.deepEqual(h.taskInventory(), original);
});

test('mandatory review rejects author completion before review and after a new round of changes', async () => {
  const finish = { action: 'finish', progress: 'The worker claims all checks and review passed.' };
  const h = host({ initialWork: 'feature' });
  for (let round = 0; round < 2; round++) {
    await h.adapter.applyStage(h.ctx, 'implement');
    assert.equal(h.events.get('tool_call')({ toolName: 'edit' }, h.ctx), undefined);
    await verify(h);
    const original = h.taskInventory();
    const rejected = await taskCall(h, finish);
    assert.equal(rejected.isError, true);
    assert.match(rejected.details.reason, /review/u);
    assert.equal(h.adapter.status(h.ctx).completionPending, false);
    await h.events.get('agent_end')(finalAnswer(), h.ctx);
    assert.deepEqual(h.taskInventory(), original);
    await h.adapter.applyStage(h.ctx, 'review');
  }
  assert.equal((await taskCall(h, finish)).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.taskInventory().activeTaskId, null);
});

test('mandatory review binds finish to the exact reviewer call and admission', async () => {
  const finish = { action: 'finish', progress: 'Inspected updated diff.' };
  const h = host({ initialWork: 'feature' });
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  const original = h.taskInventory();
  assert.equal((await executeTask(h, finish)).isError, true);
  announceTaskCall(h, finish, 'task-call', { provider: 'subscription', id: 'worker' });
  assert.equal((await executeTask(h, finish)).isError, true);
  announceTaskCall(h, finish, 'prior');
  assert.equal((await executeTask(h, finish, 'current')).isError, true);
  assert.equal((await executeTask(h, finish, 'prior')).isError, true);
  announceTaskCall(h, finish);
  h.events.get('assistant_message')({ message: finalAnswer().messages[0] }, h.ctx);
  assert.equal((await executeTask(h, finish)).isError, true);
  announceTaskCall(h, finish);
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  assert.equal((await executeTask(h, finish)).isError, true);
  assert.deepEqual(h.taskInventory(), original);
  assert.equal((await taskCall(h, finish)).isError, false);
});

test('mandatory review accepts a verified reviewer fallback in the same admitted chain', async () => {
  const h = host({ initialWork: 'feature' });
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  const review = await h.adapter.applyStage(h.ctx, 'review');
  const fallback = review.admittedRouting.modelIds.find(id => id !== review.currentModel);
  assert.ok(fallback);
  const finish = { action: 'finish', progress: 'Reviewed the final changes.' };
  announceTaskCall(h, finish, 'fallback-call', h.ctx.models.resolve(fallback));
  assert.equal((await executeTask(h, finish, 'fallback-call')).isError, false);
  const proof = h.entries.at(-1).data.completionEvidence;
  assert.equal(proof.reviewRequired, true);
  assert.equal(proof.reviewer, fallback);
  assert.equal(proof.digest, 'a'.repeat(64));
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.taskInventory().activeTaskId, null);
});

test('incomplete final reports keep the task open even after an accepted review finish', async () => {
  for (const [stopReason, content] of [
    ['length', [{ type: 'text', text: 'Partial report' }]], ['stop', []],
    ['stop', [{ type: 'text', text: '   \n' }]], ['stop', [{ type: 'thinking', thinking: 'So far' }]],
    ['toolUse', [{ type: 'text', text: 'Still working' }]],
  ]) {
    const h = host({ initialWork: 'feature' });
    await h.adapter.applyStage(h.ctx, 'implement');
    await verify(h);
    await h.adapter.applyStage(h.ctx, 'review');
    const finish = { action: 'finish', progress: 'Checked result.' };
    assert.equal((await taskCall(h, finish)).isError, false);
    await h.events.get('agent_end')({ messages: [{ role: 'assistant', content, stopReason }] }, h.ctx);
    assert.equal(h.taskInventory().activeTaskId, 'TASK-1');
    assert.equal(h.adapter.status(h.ctx).completionPending, false);
    await h.events.get('agent_end')(finalAnswer(), h.ctx);
    assert.equal(h.taskInventory().activeTaskId, 'TASK-1', 'A later message alone cannot finish');
    assert.equal((await taskCall(h, finish)).isError, false);
    await h.events.get('agent_end')(finalAnswer(), h.ctx);
    assert.equal(h.taskInventory().activeTaskId, null);
  }
});

test('finish waits for a clean terminal report, confirms drain, updates Done and returns to discussion', async () => {
  const h = host({ initialStage: 'implement' });
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  h.setIdle(false);
  const finishing = await taskCall(h, { action: 'finish', progress: '- Checked diff: fixture tests pass; no open review findings.' });
  assert.equal(finishing.isError, false);
  assert.equal(h.adapter.status(h.ctx).completionPending, true);
  assert.equal(h.taskInventory().activeTaskId, 'TASK-1');
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);
  await h.events.get('agent_end')(finalAnswer({ willContinue: true }), h.ctx);
  await h.events.get('agent_end')(finalAnswer({ awaitingAsyncWork: true }), h.ctx);
  assert.equal(h.taskInventory().activeTaskId, 'TASK-1');
  assert.notEqual(h.runtimeState.projects['/project'].status, 'completed');
  h.setIdle(true);
  const switches = h.switched.length;
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.runtimeState.projects['/project'].status, 'completed');
  assert.equal(h.runtimeState.projects['/project'].drained, true);
  assert.equal(h.taskInventory().tasks[0].section, 'Готово');
  assert.equal(h.taskInventory().activeTaskId, null);
  assert.ok(h.order.lastIndexOf('stopping') < h.order.lastIndexOf('task-write:Готово'));
  assert.ok(h.order.lastIndexOf('task-write:Готово') < h.order.lastIndexOf('completed'));
  assert.equal(h.adapter.status(h.ctx).mode, 'intake');
  assert.equal(h.adapter.status(h.ctx).stage, 'plan');
  assert.equal(h.switched.length, switches, 'No model is dispatched or selected for another task');
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.equal(h.adapter.status(h.ctx).mode, 'intake');
  assert.equal(h.taskInventory().activeTaskId, null);
});

test('print-mode shutdown waits for a verified terminal answer already committing its task', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Tests passed.' })).isError, false);
  const reporting = h.events.get('agent_end')(finalAnswer(), h.ctx);
  await h.events.get('session_shutdown')({}, h.ctx);
  const atExit = h.taskInventory().activeTaskId;
  await reporting;
  assert.equal(atExit, null);
  assert.equal(h.transitions.some(step => step.status === 'needs_reconcile'), false);
  assert.equal(h.runtimeState.projects['/project'].status, 'completed');
  assert.equal(h.runtimeState.projects['/project'].drained, true);
});

test('shutdown without a terminal answer never turns a finish request into acceptance', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Tests passed.' })).isError, false);
  await h.events.get('session_shutdown')({}, h.ctx);
  assert.equal(h.taskInventory().activeTaskId, 'TASK-1');
  assert.equal(h.runtimeState.projects['/project'].status, 'needs_reconcile');
});

test('an aborted final report cancels completion intent and cannot finish on a later unrelated answer', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  assert.equal((await taskCall(h, { action: 'finish', progress: '- Result prepared.' })).isError, false);
  await h.events.get('agent_end')({ messages: [{ role: 'assistant', content: [], stopReason: 'aborted' }] }, h.ctx);
  assert.equal(h.adapter.status(h.ctx).completionPending, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.taskInventory().activeTaskId, 'TASK-1');
  assert.notEqual(h.runtimeState.projects['/project'].status, 'completed');
});

test('completed work persists its quota depletion under the next discussion checkpoint for cold recovery', async () => {
  const h = host({ quotas: [{ poolId: 'worker', source: 'omp:test', observedAt: new Date(instant).toISOString(),
    windows: [{ id: 'month', remainingFraction: 0, resetAt: new Date(instant + 86_400_000).toISOString() }] }] });
  await h.adapter.applyStage(h.ctx, 'implement');
  h.setQuotas([]);
  await verify(h);
  assert.equal((await taskCall(h, { action: 'finish', progress: '- Checks passed.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  const restored = host({ noActive: true, entries: h.entries, runtimeState: h.runtimeState });
  const discussion = await restored.adapter.applyStage(restored.ctx, 'plan');
  assert.equal(discussion.mode, 'intake');
  assert.deepEqual(discussion.authorPhysicalModels, []);
  assert.equal(discussion.resources.find(item => item.poolId === 'worker').snapshots[0].windows[0].remainingFraction, 0);
  assert.equal(restored.claims(), 0);
});

test('successive task handoffs retain quota evidence without multiplying identical observations', async () => {
  const quota = { poolId: 'worker', source: 'omp:test', observedAt: new Date(instant).toISOString(), windows: [{ id: 'month', remainingFraction: 0 }] };
  const h = host({ noActive: true, quotas: [quota] });
  await h.adapter.applyStage(h.ctx, 'plan');
  h.setQuotas([]);
  for (let index = 1; index <= 6; index++) {
    await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
    const active = await taskCall(h, { action: 'activate', id: `TASK-${index}`, title: `Bounded change ${index}`, body: 'Known low-risk change agreed.', work: 'quick' });
    assert.equal(active.isError, false);
    await verify(h);
    assert.equal((await taskCall(h, { action: 'finish', progress: 'Checked result.' })).isError, false);
    await h.events.get('agent_end')(finalAnswer(), h.ctx);
    const checkpoint = h.entries.findLast(entry => entry.data?.taskId === null && entry.data?.quotas?.length);
    assert.deepEqual(checkpoint.data.quotas, [quota], 'The same depletion is carried once across task boundaries');
  }
  const cold = host({ noActive: true, entries: h.entries, runtimeState: h.runtimeState });
  await cold.adapter.applyStage(cold.ctx, 'plan');
  assert.equal((await taskCall(cold, { action: 'activate', id: 'TASK-99', title: 'After restart', body: 'Known low-risk change agreed.', work: 'quick' })).isError, false);
  const checkpoint = cold.entries.findLast(entry => entry.data?.taskId === 'TASK-99' && entry.data?.quotas?.length);
  assert.deepEqual(checkpoint.data.quotas, [quota]);
});

test('a completed design task does not impose its old assessment on the next warm or cold discussion', async () => {
  const h = host({ noActive: true });
  await h.adapter.applyStage(h.ctx, 'plan');
  const classified = await h.tools.get('flow_stage').execute('classify', { stage: 'plan', work: 'design' }, undefined, undefined, h.ctx);
  assert.equal(classified.isError, false);
  assert.equal((await taskCall(h, { action: 'activate', id: 'TASK-1', title: 'Architecture', body: 'Approach agreed.', work: 'design' })).isError, false);
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  assert.equal((await taskCall(h, { action: 'finish', progress: '- Design checked.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.adapter.status(h.ctx).workAssessment, null);
  assert.equal(h.entries.at(-1).data.workAssessment, null, 'The reset is explicit in the null-task checkpoint');
  const savedEntries = structuredClone(h.entries);
  const savedState = structuredClone(h.runtimeState);
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  const warm = await taskCall(h, { action: 'activate', id: 'TASK-2', title: 'Tiny edit', body: 'Known low-risk edit agreed.', work: 'quick' });
  assert.equal(warm.isError, false);
  assert.equal(warm.details.route.workAssessment.risk, 'low');
  const cold = host({ noActive: true, entries: savedEntries, runtimeState: savedState });
  await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  assert.equal(cold.adapter.status(cold.ctx).workAssessment, null);
  const coldTask = await taskCall(cold, { action: 'activate', id: 'TASK-2', title: 'Tiny edit', body: 'Known low-risk edit agreed.', work: 'quick' });
  assert.equal(coldTask.isError, false);
  assert.equal(coldTask.details.route.workAssessment.complexity, 'low');
});

test('a new discussion retains an explicit launch quality floor after completing another task', async () => {
  const h = host({ noActive: true, initialWork: 'high-risk' });
  await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal((await taskCall(h, { action: 'activate', id: 'TASK-1', title: 'Sensitive change', body: 'Approach agreed.', work: 'high-risk' })).isError, false);
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  assert.equal((await taskCall(h, { action: 'finish', progress: '- Checked.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.adapter.status(h.ctx).workAssessment.risk, 'high');
  const cold = host({ noActive: true, entries: h.entries, runtimeState: h.runtimeState, initialWork: 'high-risk' });
  await cold.adapter.applyStage(cold.ctx, 'plan');
  const rejected = await taskCall(cold, { action: 'activate', title: 'Low request', body: 'Cannot silently lower the supplied floor.', work: 'quick' });
  assert.equal(rejected.isError, true);
  assert.match(rejected.details.reason, /cannot lower/);
});

test('completion metadata failure preserves stopping ownership and a visible reconciliation state', async () => {
  const h = host({ afterTaskAdmission: async metadata => {
    if (metadata.section === 'Готово') { const error = new Error('Backlog disk error'); error.code = 'TASK_WRITE_UNCERTAIN'; throw error; }
  } });
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  assert.equal((await taskCall(h, { action: 'finish', progress: '- Tests passed.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.runtimeState.projects['/project'].status, 'stopping');
  assert.equal(h.runtimeState.projects['/project'].stopIntent, 'completed');
  assert.equal(h.runtimeState.projects['/project'].drained, false);
  assert.equal(h.taskInventory().activeTaskId, 'TASK-1');
  assert.equal(h.adapter.status(h.ctx).completionPending, true);
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);
  assert.ok(h.notices.some(item => /Backlog disk error|Completion did not settle/.test(item.message)));
});

test('a concurrent operator edit during completion is preserved and blocks cold restart until reconciliation', async t => {
  const project = await mkdtemp(join(tmpdir(), 'flow-completion-race-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', project]);
  await attachProject(project, { apply: true });
  const card = await saveProjectTask(project, { id: 'TASK-1', title: 'Fixture task', section: 'Сейчас', body: 'Result: keep both changes.' });
  const path = join(project, card.path);
  const common = {
    initialWork: 'feature',
    loadContext: async () => ({ ...await loadProjectContext(project), root: '/project' }),
    fingerprintInputs: (_root, id) => fingerprintTaskInputs(project, id),
    listTasks: () => listProjectTasks(project),
  };
  const h = host({ ...common, saveTask: (_root, input, { beforeWrite } = {}) => saveProjectTask(project, input, {
    beforeWrite: async metadata => {
      await beforeWrite?.(metadata);
      if (metadata.section === 'Готово') await writeFile(path, '# TASK-1 — Fixture task\n\nOperator supplied an additional condition.\n');
    },
  }) });
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  await h.adapter.applyStage(h.ctx, 'review');
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Initial checks passed.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.match(await readFile(path, 'utf8'), /Operator supplied an additional condition/u);
  assert.equal((await listProjectTasks(project)).activeTaskId, 'TASK-1');
  assert.equal(h.runtimeState.projects['/project'].status, 'stopping');
  assert.ok(!h.order.includes('completed'));
  const cold = host({ ...common, runtimeState: structuredClone(h.runtimeState), entries: structuredClone(h.entries),
    saveTask: (_root, input, callbacks) => saveProjectTask(project, input, callbacks) });
  await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'needs_reconcile');
  assert.equal(cold.runtimeState.projects['/project'].completionReconcile, true);
  assert.equal(cold.switched.length, 0);
  await cold.commands.get('flow-resume').handler(`--revision ${cold.runtimeState.revision}`, cold.ctx);
  assert.match(cold.notices.at(-1).message, /reconcil/u);
  await cold.commands.get('flow-resume').handler(`--revision ${cold.runtimeState.revision} --reconciled`, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'running');
  assert.match((await listProjectTasks(project)).activeTask.body, /additional condition/u);
});

test('a crash after moving the card requires reconciliation before the next task can start', async () => {
  const h = host({ beforeEndStop: async () => { throw new Error('injected final state failure'); } });
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h);
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Checked.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.runtimeState.projects['/project'].status, 'stopping');
  assert.equal(h.taskInventory().tasks[0].section, 'Готово');
  const cold = host({ noActive: true, runtimeState: structuredClone(h.runtimeState), entries: structuredClone(h.entries),
    tasks: [{ id: 'TASK-1', title: 'Fixture task', section: 'Готово', body: 'Checked result.', path: 'BACKLOG.md' }] });
  await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'needs_reconcile');
  assert.equal(cold.switched.length, 0);
  await cold.commands.get('flow-resume').handler('', cold.ctx);
  assert.match(cold.notices.at(-1).message, /Готово/u);
  await cold.commands.get('flow-resume').handler(`--revision ${cold.runtimeState.revision}`, cold.ctx);
  assert.match(cold.notices.at(-1).message, /uncertain/u);
  await cold.commands.get('flow-resume').handler(`--revision ${cold.runtimeState.revision} --reconciled`, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'completed');
  assert.equal(cold.taskInventory().activeTaskId, null);
});

test('a legacy completed owner with the same active card is flagged on a cold start', async () => {
  const old = host({ initialStage: 'implement' });
  await old.adapter.applyStage(old.ctx, 'implement');
  await verify(old);
  assert.equal((await taskCall(old, { action: 'finish', progress: 'Checked.' })).isError, false);
  await old.events.get('agent_end')(finalAnswer(), old.ctx);
  assert.equal(old.runtimeState.projects['/project'].status, 'completed');
  // Model the older failure which recorded completed before moving the card.
  const cold = host({ runtimeState: structuredClone(old.runtimeState) });
  await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'needs_reconcile');
  assert.equal(cold.runtimeState.projects['/project'].completionReconcile, true);
  assert.equal(cold.switched.length, 0);
  assert.equal(cold.taskInventory().activeTaskId, 'TASK-1');
});

test('a completed owner with a deleted board card requires reconciliation before new work', async () => {
  const old = host({ initialStage: 'implement' });
  await old.adapter.applyStage(old.ctx, 'implement');
  await verify(old);
  assert.equal((await taskCall(old, { action: 'finish', progress: 'Checked.' })).isError, false);
  await old.events.get('agent_end')(finalAnswer(), old.ctx);
  const cold = host({ noActive: true, tasks: [], runtimeState: structuredClone(old.runtimeState) });
  await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'needs_reconcile');
  await cold.commands.get('flow-resume').handler('', cold.ctx);
  assert.match(cold.notices.at(-1).message, /restore the active card/i);
  await cold.commands.get('flow-resume').handler(`--revision ${cold.runtimeState.revision} --reconciled`, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'needs_reconcile');
  assert.match(cold.notices.at(-1).message, /restore or reconcile/u);
});

test('connection discovery remains available with an empty profile while an unattached task cannot dispatch', async () => {
  const h = host({ noActive: true, models: [], taskSource: { kind: 'file', path: '.ai-setup/TASK.md' } });
  await h.commands.get('flow-catalog').handler('', h.ctx);
  assert.deepEqual(JSON.parse(h.notices.at(-1).message).models, []);
  assert.equal(h.configReads(), 0);
  assert.equal(h.claims(), 0);
  const result = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.match(result.systemPrompt.join('\n'), /ordinary chat request/);
  assert.ok(h.aborted() > 0);
  assert.equal(h.switched.length, 0);
  assert.equal(h.claims(), 0);
  const spawn = await h.events.get('before_subagent_spawn')({}, h.ctx);
  assert.equal(spawn.block, true);
  assert.match(spawn.reason, /\.ai-setup\/TASK\.md/);
  await h.commands.get('flow-resume').handler('', h.ctx);
  assert.equal(h.claims(), 0);
  assert.equal(h.adapter.status(h.ctx).selected, null);
});

test('connect-only mode cannot run or acquire a ready task through prompts, phase tools, delegation or lifecycle commands', async () => {
  const h = host({ connectOnly: true });
  await h.commands.get('flow-catalog').handler('', h.ctx);
  assert.equal(JSON.parse(h.notices.at(-1).message).models.length, 5);
  await h.commands.get('flow-status').handler('', h.ctx);
  const status = JSON.parse(h.notices.at(-1).message);
  assert.equal(status.mode, 'connect');
  assert.equal(status.status, 'diagnostic');
  assert.equal(status.selected, null);
  assert.match(status.reason, /ai-setup start/);

  const prompt = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.match(prompt.systemPrompt.join('\n'), /Connection mode is diagnostic only/);
  const stage = await h.tools.get('flow_stage').execute('call', { stage: 'implement' }, undefined, undefined, h.ctx);
  assert.equal(stage.isError, true);
  await h.commands.get('flow-stage').handler('implement', h.ctx);
  assert.match(h.notices.at(-1).message, /ai-setup start/);
  const spawn = await h.events.get('before_subagent_spawn')({ parentToolCallId: 'task', itemIndex: 0 }, h.ctx);
  assert.equal(spawn.block, true);
  assert.match(spawn.reason, /diagnostic only/);
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);
  for (const command of ['flow-pause', 'flow-cancel', 'flow-finish', 'flow-resume']) {
    await h.commands.get(command).handler('--revision 0', h.ctx);
    assert.match(h.notices.at(-1).message, /ai-setup start/);
  }
  assert.equal(h.claims(), 0);
  assert.equal(h.switched.length, 0);
  assert.equal(h.transitions.length, 0);
  assert.equal(h.runtimeState.revision, 0);
  assert.ok(h.aborted() > 0);
  assert.equal(h.adapter.status(h.ctx).status, 'diagnostic');
});

test('policy revision changes block main and child routing until reconciliation', async () => {
  for (const agent of [{ kind: 'main', id: 'Main' }, { kind: 'sub', id: '0-Task' }]) {
    const h = host({ agent, current: 'worker' });
    await h.adapter.applyStage(h.ctx, 'implement');
    h.config.revision = 'changed-policy';
    await assert.rejects(h.adapter.applyStage(h.ctx, 'implement'), /policy changed/);
  }
});

test('unknown physical author identity blocks a claim of independent review, including after restore', async () => {
  const author = model('worker', 'standard');
  delete author.physicalModel;
  const models = [author, model('reviewer', 'strong')];
  const h = host({ models });
  await h.adapter.applyStage(h.ctx, 'implement');
  const restored = host({ models, entries: h.entries });
  const review = await restored.adapter.applyStage(restored.ctx, 'review');
  assert.equal(review.status, 'blocked');
  assert.equal(review.authorProvenanceUnknown, true);
  assert.match(review.reason, /identity is unknown/);
});

test('native runtime, config and env key sources and non-subscription stored auth are excluded', async () => {
  for (const kind of ['runtime', 'config', 'env', 'unknown']) {
    const h = host({ authSource: { kind, concrete: true } });
    const status = await h.adapter.applyStage(h.ctx, 'plan');
    assert.equal(status.status, 'blocked');
    assert.equal(h.switched.length, 0);
    assert.equal(status.usageDiagnostics[0].code, 'unverified-subscription-auth');
  }
  const h = host({ authSource: { kind: 'api_key', concrete: true }, nativeSubscription: false });
  assert.equal((await h.adapter.applyStage(h.ctx, 'plan')).status, 'blocked');
});

test('a waiting demanding phase is persisted instead of silently restoring the previous cheaper phase', async () => {
  const h = host({ models: [model('worker', 'standard'), model('strong', 'strong')], quotas: [{
    poolId: 'strong', observedAt: new Date(instant).toISOString(), source: 'omp:test',
    windows: [{ id: 'weekly', remainingFraction: 0, resetAt: new Date(instant + 3_600_000).toISOString() }],
  }] });
  await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal((await h.adapter.applyStage(h.ctx, 'review')).status, 'waiting');
  assert.equal(h.entries.at(-1).data.stage, 'review');
  const restored = host({ models: h.config.models, entries: h.entries, initialStage: 'implement' });
  await restored.events.get('before_agent_start')({ systemPrompt: [] }, restored.ctx);
  assert.equal(restored.adapter.status(restored.ctx).stage, 'review');
  assert.equal(restored.switched.length, 0);
});

async function waitingJournal(t) {
  const directory = await mkdtemp(join(tmpdir(), 'ai-setup-wait-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const header = { version: 1, project: hash('/project') };
  const file = join(directory, 'operations.jsonl');
  await writeFile(file, JSON.stringify(header) + '\n', { mode: 0o600 });
  await writeFile(file + '.head', hash(header), { mode: 0o600 });
  return file;
}

test('a clean print-mode quota stop remains waiting with its original review phase and drained owner', async t => {
  const file = await waitingJournal(t);
  const h = host({ journalFile: file, initialWork: 'feature', requiredChecks: ['node --test'],
    models: [model('worker', 'standard'), model('reviewer', 'strong')] });
  await h.adapter.applyStage(h.ctx, 'implement');
  await verify(h, ['node --test']);
  assert.equal(h.adapter.status(h.ctx).verification.ready, true);
  const exhausted = { poolId: 'reviewer', source: 'omp:test', observedAt: new Date(instant).toISOString(),
    windows: [{ id: 'session', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }] };
  h.setQuotas([exhausted]);
  const result = await h.tools.get('flow_stage').execute('review-wait', { stage: 'review' }, undefined, undefined, h.ctx);
  assert.equal(result.details.status, 'waiting');
  const savedAuthors = result.details.authorPhysicalModels;
  await h.events.get('session_shutdown')({}, h.ctx);
  const saved = h.runtimeState.projects['/project'];
  assert.equal(saved.status, 'waiting');
  assert.equal(saved.drained, true);
  assert.equal(saved.stage, 'review');
  assert.equal(h.transitions.some(step => step.status === 'needs_reconcile'), false);
  const checkpoints = h.entries.filter(entry => entry.data?.stage === 'review');
  assert.deepEqual(checkpoints.at(-1).data.authors, savedAuthors);
  const records = (await readFile(file, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(records.at(-1).type, 'admit');
  assert.equal(records.at(-1).stage, 'review');

  // A new native process can inspect the same saved history. It cannot
  // dispatch or change the waiting owner merely because the quota changed.
  const savedState = structuredClone(h.runtimeState);
  savedState.projects['/project'].pid = process.pid + 1;
  const cold = host({ entries: structuredClone(h.entries), runtimeState: savedState,
    sessionId: 'session-1', sessionFile: '/local/session.jsonl', initialWork: 'feature',
    models: [model('worker', 'standard'), model('reviewer', 'strong')],
  });
  const before = structuredClone(savedState);
  await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  assert.deepEqual(cold.runtimeState, before);
  assert.equal(cold.switched.length, 0);
  assert.equal(cold.runtimeState.projects['/project'].status, 'waiting');
  await cold.events.get('session_shutdown')({}, cold.ctx);
  assert.deepEqual(cold.runtimeState, before);
});

test('resuming a still depleted review reports waiting instead of a successful admission', async t => {
  const models = [model('worker', 'standard'), model('reviewer', 'strong')];
  const h = host({ models, journalFile: await waitingJournal(t), initialWork: 'feature' });
  await h.adapter.applyStage(h.ctx, 'implement');
  h.setQuotas([headroom('reviewer', 0)]);
  assert.equal((await h.adapter.applyStage(h.ctx, 'review')).status, 'waiting');
  await h.events.get('session_shutdown')({}, h.ctx);
  const saved = structuredClone(h.runtimeState);
  saved.projects['/project'].pid = process.pid + 1;
  const cold = host({ models, initialWork: 'feature', entries: structuredClone(h.entries), runtimeState: saved });
  await cold.commands.get('flow-resume').handler(`--revision ${saved.revision} --reconciled`, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'waiting');
  assert.equal(cold.switched.length, 0);
  assert.match(cold.notices.at(-1).message, /review remains waiting/);
  await cold.events.get('session_shutdown')({}, cold.ctx);
  assert.equal(cold.runtimeState.projects['/project'].status, 'waiting');
  assert.equal(cold.runtimeState.projects['/project'].drained, true);
});

test('a process without a file journal cannot assume an earlier working phase had no effects', async () => {
  const h = host({ initialWork: 'feature', models: [model('worker', 'standard'), model('reviewer', 'strong')] });
  await h.adapter.applyStage(h.ctx, 'implement');
  h.setQuotas([headroom('reviewer', 0)]);
  assert.equal((await h.adapter.applyStage(h.ctx, 'review')).status, 'waiting');
  await h.events.get('session_shutdown')({}, h.ctx);
  assert.equal(h.runtimeState.projects['/project'].status, 'needs_reconcile');
});

test('an uncertain journal or an undrained shell cannot be disguised as a clean quota wait', async t => {
  for (const variant of ['opaque', 'alive', 'missing-process-view']) {
    const file = await waitingJournal(t);
    const h = host({ journalFile: file, initialWork: 'feature', drainTimeoutMs: 0,
      models: [model('worker', 'standard'), model('reviewer', 'strong')],
      ...(variant === 'alive' ? { inspectNativeProcesses: () => [{ pid: 1 }] } : {}),
      ...(variant === 'missing-process-view' ? { missingProcessInspector: true } : {}),
    });
    await h.adapter.applyStage(h.ctx, 'implement');
    if (variant === 'opaque') {
      const call = { type: 'tool_call', toolName: 'opaque_tool', toolCallId: 'unknown-1', input: {} };
      assert.notEqual((await h.events.get('tool_call')(call, h.ctx))?.block, true);
    }
    h.setQuotas([{ poolId: 'reviewer', source: 'omp:test', observedAt: new Date(instant).toISOString(),
      windows: [{ id: 'session', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }] }]);
    const waiting = await h.tools.get('flow_stage').execute('review-wait', { stage: 'review' }, undefined, undefined, h.ctx);
    assert.equal(waiting.details.status, 'waiting');
    await h.events.get('session_shutdown')({}, h.ctx);
    assert.equal(h.runtimeState.projects['/project'].status, 'needs_reconcile', variant);
    assert.notEqual(h.runtimeState.projects['/project'].drained, true, variant);
  }
});

test('a failed journal update cannot certify the newly waiting phase', async t => {
  const file = await waitingJournal(t);
  const h = host({ journalFile: file, initialWork: 'feature',
    models: [model('worker', 'standard'), model('reviewer', 'strong')] });
  await h.adapter.applyStage(h.ctx, 'implement');
  // The intent reaches state, but the phase cannot be written to the journal.
  await rm(file);
  await mkdir(file);
  h.setQuotas([{ poolId: 'reviewer', source: 'omp:test', observedAt: new Date(instant).toISOString(),
    windows: [{ id: 'session', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }] }]);
  const result = await h.tools.get('flow_stage').execute('review-wait', { stage: 'review' }, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.equal(h.runtimeState.projects['/project'].status, 'waiting');
  await h.events.get('session_shutdown')({}, h.ctx);
  assert.equal(h.runtimeState.projects['/project'].status, 'needs_reconcile');
  assert.notEqual(h.runtimeState.projects['/project'].drained, true);
});

test('a committed tool quota stop survives native cancellation of its tool signal and recovers at the same review', async () => {
  const nativeTool = new AbortController();
  const h = host({ initialWork: 'feature', models: [model('worker', 'standard'), model('reviewer', 'strong')],
    onAbort: () => nativeTool.abort(),
  });
  await h.adapter.applyStage(h.ctx, 'implement');
  const exhausted = { poolId: 'reviewer', source: 'omp:test', observedAt: new Date(instant).toISOString(),
    windows: [{ id: 'session', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }],
  };
  h.setQuotas([exhausted]);
  const result = await h.tools.get('flow_stage').execute('quota-review', { stage: 'review' }, nativeTool.signal, undefined, h.ctx);
  assert.equal(nativeTool.signal.aborted, true, 'Native stop still cancels the running agent/tool.');
  assert.equal(result.details.status, 'waiting');
  assert.match(result.details.reason, /quota recovery/);
  assert.equal(h.adapter.status(h.ctx).status, 'waiting');
  assert.equal(h.runtimeState.projects['/project'].stage, 'review');
  assert.equal(h.runtimeState.projects['/project'].status, 'waiting');
  assert.equal(h.entries.at(-1).data.stage, 'review');
  assert.equal(h.switched.length, 1, 'No reviewer or weak substitute is dispatched after exhaustion.');
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope).default, []);
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);

  const restored = host({ initialWork: 'feature', models: h.config.models, entries: h.entries,
    runtimeState: h.runtimeState, initialStage: 'implement', quotas: [exhausted] });
  await restored.events.get('before_agent_start')({ systemPrompt: [] }, restored.ctx);
  assert.equal(restored.adapter.status(restored.ctx).status, 'waiting');
  assert.equal(restored.adapter.status(restored.ctx).stage, 'review');
  assert.equal(restored.switched.length, 0, 'Admission stays stopped while the reviewer is exhausted.');

  restored.setClock(instant + 60_001);
  restored.setQuotas([{ ...exhausted, observedAt: new Date(instant + 60_001).toISOString(),
    windows: [{ id: 'session', remainingFraction: 0.8, resetAt: new Date(instant + 120_000).toISOString() }],
  }]);
  await restored.events.get('before_agent_start')({ systemPrompt: [] }, restored.ctx);
  assert.equal(restored.adapter.status(restored.ctx).status, 'selected');
  assert.equal(restored.adapter.status(restored.ctx).taskId, 'TASK-1');
  assert.equal(restored.adapter.status(restored.ctx).stage, 'review');
  assert.equal(restored.ctx.models.current().id, 'reviewer');
});

test('a committed structural or authentication stop keeps its policy reason when native abort cancels the tool', async () => {
  for (const options of [
    { models: [model('strong', 'strong')], initialWork: 'feature' },
    { authSource: { kind: 'env', concrete: true } },
  ]) {
    const nativeTool = new AbortController();
    const h = host({ ...options, onAbort: () => nativeTool.abort() });
    const result = await h.tools.get('flow_stage').execute('unusable-models', { stage: 'implement' }, nativeTool.signal, undefined, h.ctx);
    assert.equal(result.details.status, 'blocked');
    assert.match(result.details.reason, /No enabled subscription model|independent/);
    assert.doesNotMatch(result.details.reason, /cancelled|interrupted/);
    assert.equal(h.adapter.status(h.ctx).reason, result.details.reason);
    assert.equal(h.switched.length, 0);
    assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope).default, []);
  }
});

test('external cancellation during a quota transition remains blocked instead of becoming an expected policy stop', async () => {
  const external = new AbortController();
  const h = host({ models: [model('worker', 'standard'), model('reviewer', 'strong')],
    quotas: [{ poolId: 'reviewer', source: 'omp:test', observedAt: new Date(instant).toISOString(),
      windows: [{ id: 'session', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }],
    }],
    afterStage: details => { if (details.status === 'waiting') external.abort(new Error('Operator cancelled routing')); },
    onAbort: () => external.abort(),
  });
  await h.adapter.applyStage(h.ctx, 'implement');
  const result = await h.tools.get('flow_stage').execute('cancel-review', { stage: 'review' }, external.signal, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.equal(result.details.status, 'blocked');
  assert.match(result.content[0].text, /Operator cancelled routing/);
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
  assert.match(h.adapter.status(h.ctx).reason, /Operator cancelled routing/);
  assert.equal(h.switched.length, 1);
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);
});

test('a hanging quota transition times out and cannot become an expected wait after settling late', async () => {
  const gate = Promise.withResolvers();
  const nativeTool = new AbortController();
  const h = host({ preflightTimeoutMs: 20, models: [model('worker', 'standard'), model('reviewer', 'strong')],
    quotas: [{ poolId: 'reviewer', source: 'omp:test', observedAt: new Date(instant).toISOString(),
      windows: [{ id: 'session', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }],
    }],
    afterStage: details => details.status === 'waiting' ? gate.promise : undefined,
    onAbort: () => nativeTool.abort(),
  });
  await h.adapter.applyStage(h.ctx, 'implement');
  const result = await h.tools.get('flow_stage').execute('hung-quota-transition', { stage: 'review' }, nativeTool.signal, undefined, h.ctx);
  assert.equal(result.details.status, 'blocked');
  assert.match(result.content[0].text, /preflight timed out/);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
  assert.match(h.adapter.status(h.ctx).reason, /preflight timed out/);
  assert.equal(h.switched.length, 1);
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope).default, []);
});

test('status exposes every safe quota window and remains inspectable while paused', async () => {
  const snapshot = { poolId: 'worker', observedAt: new Date(instant).toISOString(), source: 'omp:test', windows: [
    { id: '5h', remainingFraction: 0.8, resetAt: new Date(instant + 60_000).toISOString() },
    { id: 'monthly', remainingFraction: 0.2, resetAt: new Date(instant + 3_600_000).toISOString() },
  ] };
  const h = host({ quotas: [snapshot] });
  await h.adapter.applyStage(h.ctx, 'implement');
  await h.commands.get('flow-pause').handler('', h.ctx);
  await h.commands.get('flow-status').handler('', h.ctx);
  const status = JSON.parse(h.notices.at(-1).message);
  assert.equal(status.status, 'paused');
  const resource = status.resources.find(item => item.poolId === 'worker');
  assert.equal(resource.quotaEvidence, 'fresh');
  assert.deepEqual(resource.snapshots[0], snapshot);
});

test('explicit resume requires the inspected revision, clears the persisted stop and preserves the phase', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  await h.commands.get('flow-pause').handler('', h.ctx);
  await h.commands.get('flow-resume').handler('', h.ctx);
  const preview = JSON.parse(h.notices.at(-1).message);
  assert.equal(preview.sessionPath, '/local/session.jsonl');
  await h.commands.get('flow-resume').handler(`--revision ${preview.revision - 1}`, h.ctx);
  assert.match(h.notices.at(-1).message, /revision changed/);
  await h.commands.get('flow-resume').handler(`--revision ${preview.revision}`, h.ctx);
  assert.equal(h.adapter.status(h.ctx).status, 'selected');
  assert.equal(h.adapter.status(h.ctx).stage, 'implement');
  assert.equal(h.entries.at(-1).data.stopped, false);
  const restored = host({ entries: h.entries });
  assert.equal((await restored.adapter.applyStage(restored.ctx, 'implement')).status, 'selected');
});

test('a pre-turn shared quota stop drains only the still-idle owner without requiring agent_end', async () => {
  for (const change of ['idle', 'active', 'process', 'owner', 'duplicate']) {
    const dispatcher = { observe: async () => ['subscription/worker'] };
    const h = host({ dispatcher, liveRpc: true, models: [model('worker', 'standard')], current: 'worker',
      initialStage: 'implement', quotas: [headroom('worker', 0.9)], inspectNativeProcesses: () => change === 'process' ? [123] : [] });
    h.setIdle(false);
    await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
    const saved = h.runtimeState.projects['/project'];
    assert.equal(saved.status, 'waiting');
    assert.ok(!saved.drained);
    if (change === 'owner') saved.ownerId = 'somebody-else';
    if (change !== 'active') h.setIdle(true);
    if (change === 'duplicate') await h.events.get('agent_end')({ messages: [] }, h.ctx);
    await new Promise(resolve => setTimeout(resolve, 120));
    const allowed = ['idle', 'duplicate'].includes(change);
    assert.equal(Boolean(saved.drained), allowed, change);
    assert.equal(h.transitions.filter(t => t.drained).length, Number(allowed));
    assert.equal(h.switched.length, 0);
    if (allowed) {
      await h.events.get('session_shutdown')({}, h.ctx);
      assert.equal(saved.status, 'waiting');
      assert.equal(h.transitions.filter(t => t.drained).length, 1);
    }
  }
});

test('a live RPC quota wait requires idle work and new, complete, same-plan admission before resuming', async () => {
  for (const change of ['success', 'stale', 'plan', 'billing', 'missing', 'owner', 'process', 'job', 'opaque', 'cancel', 'revision']) {
    const snapshot = (fraction, offset) => ({ ...headroom('worker', fraction, offset),
      source: 'omp:openai-codex', planKey: 'a'.repeat(64) });
    const h = host({ liveRpc: true, models: [model('worker', 'standard')], current: 'worker',
      quotas: [snapshot(0.9, 0)], config: { routing: { allowUnknown: false },
        omp: { usageBindings: [{ provider: 'subscription', poolId: 'worker', credentialId: 7 }] } },
      inspectNativeProcesses: () => change === 'process' ? [123] : [] });
    await h.adapter.applyStage(h.ctx, 'implement');
    if (change === 'opaque') await h.events.get('tool_call')({ toolName: 'bash', toolCallId: 'opaque', input: { command: 'custom-step' } }, h.ctx);
    h.setClock(instant + 200);
    h.setQuotas([snapshot(0, 100)]);
    const wait = await h.adapter.applyStage(h.ctx, 'implement');
    assert.equal(wait.status, 'waiting', change);
    const record = h.runtimeState.projects['/project'];
    assert.equal(record.quotaWait, true);
    if (change === 'job') h.setSnapshot({ running: [{ id: 'active', status: 'running' }], recent: [] });
    if (change === 'cancel') record.interruptionSignal = 'SIGTERM';
    await h.events.get('agent_end')({ messages: [] }, h.ctx);
    if (['job', 'process', 'opaque', 'cancel'].includes(change)) {
      assert.notEqual(record.drained, true, change);
      assert.ok(!h.order.includes('cancel:active'));
      continue;
    }
    assert.equal(record.drained, true, change + ' ' + h.notices.at(-1)?.message);
    const revision = h.runtimeState.revision;
    h.ctx.modelRegistry.authStorage.usage.invalidate = async () => {
      const fresh = snapshot(0.75, change === 'stale' ? 100 : 400);
      if (change === 'plan') fresh.planKey = 'b'.repeat(64);
      if (change === 'owner') record.ownerId = 'other';
      if (change === 'revision') h.runtimeState.revision++;
      h.setClock(instant + 500);
      h.setQuotas(change === 'missing' ? [] : [fresh]);
      h.setBillingEvidence([{ source: fresh.source, subscription: change !== 'billing', poolId: 'worker', observedAt: fresh.observedAt }]);
    };
    const resume = () => h.commands.get('flow-resume').handler(`--revision ${revision} --refresh-usage`, h.ctx);
    await resume();
    assert.equal(record.status, change === 'success' ? 'running' : 'waiting', change + ' ' + h.notices.at(-1)?.message);
    assert.equal(record.drained, change !== 'success');
    assert.equal(h.switched.length, change === 'success' ? 2 : 1);
    if (change === 'success') {
      await resume();
      assert.equal(h.switched.length, 2, 'a stale command cannot start another continuation');
    }
  }
});

test('invalid_prompt pauses the current task before fallback and never stores the provider text', async () => {
  const h = await retryHost();
  await h.request('first');
  h.events.get('message_end')({ message: { role: 'assistant', stopReason: 'error', errorMessage: 'invalid_prompt: private detail' } }, h.ctx);
  const prohibited = await h.request('reserve');
  assert.throws(() => JSON.stringify(prohibited), /stopped/u);
  await h.events.get('agent_end')({ messages: [] }, h.ctx);
  const saved = h.runtimeState.projects['/project'];
  assert.equal(saved.status, 'paused');
  assert.equal(saved.drained, true);
  assert.match(saved.reason, /invalid_prompt/u);
  assert.doesNotMatch(JSON.stringify([saved, h.notices, h.entries]), /private detail/u);
  assert.equal(h.switched.length, 1);
});

test('refresh on explicit resume checks the revision before asking OMP and retains strict admission', async () => {
  const calls = [];
  const h = host({ config: { routing: { allowUnknown: false },
    omp: { usageBindings: [{ provider: 'subscription', poolId: 'strong', credentialId: 7 }] } },
    beforeReadUsage: () => calls.push('report') });
  const record = h.runtimeState.projects['/project'];
  Object.assign(record, { status: 'waiting', drained: true });
  h.ctx.modelRegistry.authStorage.usage.invalidate = async (provider, signal) => {
    assert.ok(signal instanceof AbortSignal);
    calls.push(provider);
  };
  const resume = revision => h.commands.get('flow-resume').handler(`--revision ${revision} --refresh-usage`, h.ctx);
  await resume(h.runtimeState.revision + 1);
  assert.deepEqual(calls, []);
  await resume(h.runtimeState.revision);
  assert.deepEqual(calls, ['subscription', 'report']);
  assert.equal(h.switched.length, 0);
  assert.equal(h.runtimeState.projects['/project'].status, 'waiting');
});

test('failed or inapplicable usage refresh cannot claim work or disclose native errors', async () => {
  const h = host({ config: { omp: { usageBindings: [{ provider: 'subscription', poolId: 'strong', credentialId: 7 }] } } });
  let calls = 0;
  h.ctx.modelRegistry.authStorage.usage.invalidate = async () => { calls++; throw new Error('private cause'); };
  const record = h.runtimeState.projects['/project'];
  const revision = h.runtimeState.revision;
  const resume = () => h.commands.get('flow-resume').handler(`--revision ${revision} --refresh-usage`, h.ctx);
  await resume();
  assert.equal(calls, 0);
  Object.assign(record, { status: 'waiting', drained: true });
  await resume();
  assert.equal(calls, 1);
  assert.equal(h.runtimeState.revision, revision);
  assert.equal(record.status, 'waiting');
  assert.match(h.notices.at(-1).message, /Native usage refresh failed/);
  assert.doesNotMatch(JSON.stringify(h.notices), /private cause/);
});

test('explicit finish releases ownership without starting the next task or automatically resuming', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  const calls = h.switched.length;
  await h.commands.get('flow-finish').handler('', h.ctx);
  assert.equal(h.transitions.at(-1).status, 'completed');
  assert.equal(h.adapter.status(h.ctx).mode, 'intake');
  assert.equal(h.adapter.status(h.ctx).taskId, null);
  assert.equal(h.taskInventory().tasks[0].section, 'Готово');
  assert.equal(h.switched.length, calls);
  await h.commands.get('flow-resume').handler(`--revision ${h.runtimeState.revision}`, h.ctx);
  assert.match(h.notices.at(-1).message, /Discussion has no task ownership revision/);
});

test('a credit-only report blocks its pool instead of allowing unknown quota as subscription capacity', async () => {
  const h = host({ models: [model('strong', 'strong')], billingEvidence: [{
    poolId: 'strong', observedAt: new Date(instant).toISOString(), source: 'omp:openai-codex', subscription: false,
  }] });
  const status = await h.adapter.applyStage(h.ctx, 'plan');
  assert.equal(status.status, 'blocked');
  assert.equal(h.switched.length, 0);
});

test('credit-only billing evidence survives monitoring failure and restore; only a newer fresh attributed plan clears it', async () => {
  const evidence = (subscription, at = instant) => ({ poolId: 'strong', subscription, observedAt: new Date(at).toISOString(), source: 'omp:openai-codex' });
  const models = [model('strong', 'strong')];
  const h = host({ models, billingEvidence: [evidence(false)] });
  assert.equal((await h.adapter.applyStage(h.ctx, 'plan')).status, 'blocked');
  h.setBillingEvidence([]);
  assert.equal((await h.adapter.applyStage(h.ctx, 'plan')).status, 'blocked');
  const restored = host({ models, entries: h.entries });
  assert.equal((await restored.adapter.applyStage(restored.ctx, 'plan')).status, 'blocked');
  assert.ok(restored.adapter.status(restored.ctx).usageDiagnostics.some(item => item.code === 'subscription-billing-disqualified'));
  for (const at of [instant - 1, instant, instant + 1000]) {
    // Older, same-time and future positive reports cannot clear the negative one.
    restored.setBillingEvidence([evidence(true, at)]);
    assert.equal((await restored.adapter.applyStage(restored.ctx, 'plan')).status, 'blocked');
  }
  restored.setClock(instant + 300_002);
  restored.setBillingEvidence([evidence(true, instant + 1)]);
  assert.equal((await restored.adapter.applyStage(restored.ctx, 'plan')).status, 'blocked');
  restored.setBillingEvidence([evidence(true, instant + 300_001)]);
  assert.equal((await restored.adapter.applyStage(restored.ctx, 'plan')).status, 'selected');
  const recovered = host({ models, entries: restored.entries, clock: instant + 300_002 });
  assert.equal((await recovered.adapter.applyStage(recovered.ctx, 'plan')).status, 'selected');
  recovered.setBillingEvidence([evidence(false)]);
  assert.equal((await recovered.adapter.applyStage(recovered.ctx, 'plan')).status, 'selected');
  const observer = host({ models, billingEvidence: [evidence(false)] });
  await observer.commands.get('flow-status').handler('', observer.ctx);
  assert.equal(observer.claims(), 0);
  const afterStatusRestart = host({ models, entries: observer.entries });
  assert.equal((await afterStatusRestart.adapter.applyStage(afterStatusRestart.ctx, 'plan')).status, 'blocked');
});

test('native fallback trigger defaults to outages plus quota and permits an explicit supported override', async () => {
  const h = host({ config: { omp: { fallbackOn: 'usage-limit' } } });
  await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal(h.lookup('retry.fallbackOn').get(h.scope), 'usage-limit');
  const any = host();
  await any.adapter.applyStage(any.ctx, 'implement');
  assert.equal(any.lookup('retry.fallbackOn').get(any.scope), 'any');
});

test('a stage contract error aborts native continuation and blocks a later write in the same tool batch', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  h.config.revision = 'changed-policy';
  const before = h.aborted();
  const result = await h.tools.get('flow_stage').execute('stage', { stage: 'review' }, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.ok(h.aborted() > before);
  assert.equal(h.events.get('tool_call')({ toolName: 'edit' }, h.ctx).block, true);
  assert.match(h.adapter.status(h.ctx).reason, /policy changed/);
});

test('an active backlog change cannot silently retarget a running coordinator or its children', async () => {
  for (const agent of [{ kind: 'main', id: 'Main' }, { kind: 'sub', id: 'old-child' }]) {
    const h = host({ agent, current: 'worker' });
    await h.adapter.applyStage(h.ctx, 'implement');
    const calls = h.switched.length;
    h.setActive('TASK-2');
    await assert.rejects(h.adapter.applyStage(h.ctx, 'implement'), /task changed|different active task/);
    const spawn = await h.events.get('before_subagent_spawn')({ parentToolCallId: 'new-task' }, h.ctx);
    assert.equal(spawn.block, true);
    assert.equal(h.switched.length, calls);
    assert.ok(h.entries.every(entry => entry.data.taskId === 'TASK-1'));
  }
});

test('native new/resume switches drain and relinquish the old owner before commands see the new session', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  const before = await h.events.get('session_before_switch')({ type: 'session_before_switch', reason: 'new' }, h.ctx);
  assert.equal(before?.cancel, undefined);
  assert.equal(h.transitions.at(-1).status, 'paused');
  assert.equal(h.transitions.at(-1).ownerId, 'session-1');
  assert.equal(h.transitions.at(-1).taskId, 'TASK-1');
  h.entries.length = 0;
  h.setSession('session-2', '/local/new.jsonl');
  await h.events.get('session_switch')({ reason: 'new', previousSessionFile: '/local/session.jsonl' }, h.ctx);
  assert.equal(h.adapter.status(h.ctx).stage, 'plan');
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope), { smol: [], tiny: [], judge: [] });
  const transitions = h.transitions.length;
  await h.commands.get('flow-cancel').handler('', h.ctx);
  assert.match(h.notices.at(-1).message, /does not own/);
  assert.equal(h.transitions.length, transitions);
  assert.equal(h.entries.length, 0);
});

test('tree navigation with unchanged session ID invalidates phase caches without erasing known quota or authors', async () => {
  const h = host({ quotas: [{ poolId: 'worker', observedAt: new Date(instant).toISOString(), source: 'omp:test',
    windows: [{ id: 'weekly', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }] }] });
  await h.adapter.applyStage(h.ctx, 'implement');
  await h.events.get('session_before_tree')({ type: 'session_before_tree' }, h.ctx);
  h.entries.length = 0;
  h.setQuotas([]);
  await h.events.get('session_tree')({ oldLeafId: 'old', newLeafId: 'new' }, h.ctx);
  await assert.rejects(h.adapter.applyStage(h.ctx, 'plan'), /history changed/);
  assert.equal(h.entries.at(-1).data.stage, 'plan');
  assert.equal(h.entries.at(-1).data.needsReconcile, true);
  assert.ok(h.entries.at(-1).data.authors.includes('worker-2'));
  assert.equal(h.entries.at(-1).data.quotas[0].poolId, 'worker');
  await h.commands.get('flow-resume').handler(`--revision ${h.runtimeState.revision}`, h.ctx);
  assert.match(h.notices.at(-1).message, /reconciled/);
  await h.commands.get('flow-resume').handler(`--revision ${h.runtimeState.revision} --reconciled`, h.ctx);
  assert.equal(h.adapter.status(h.ctx).status, 'selected');
  assert.equal(h.adapter.status(h.ctx).stage, 'implement');
  assert.ok(!h.adapter.status(h.ctx).fallback.some(item => item.id === 'subscription/worker'));
});

test('cancellation holds stopping ownership until cancelled native jobs actually settle', async () => {
  let release;
  const h = host({ drainTimeoutMs: 300, onCancel: (_id, snapshot) => {
    release = () => { snapshot.recent[0].endTime = instant; };
  } });
  await h.adapter.applyStage(h.ctx, 'implement');
  h.setSnapshot({ running: [{ id: 'child-job', status: 'running', startTime: instant }], recent: [] });
  const stop = h.commands.get('flow-cancel').handler('', h.ctx);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(h.runtimeState.projects['/project'].status, 'stopping');
  assert.equal(h.runtimeState.projects['/project'].drained, false);
  assert.ok(h.order.includes('cancel:child-job'));
  release();
  await stop;
  assert.equal(h.runtimeState.projects['/project'].status, 'cancelled');
  assert.equal(h.runtimeState.projects['/project'].drained, true);
});

test('pause retains ownership while an aborted shell process is still alive after native jobs become idle', async t => {
  const child = spawn(process.execPath, ['-e',
    "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000)"],
  { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await once(child.stdout, 'data');
  let live = true;
  child.once('close', () => { live = false; });
  const inspected = [];
  const h = host({ drainTimeoutMs: 2000, inspectNativeProcesses: id => {
    inspected.push(id);
    return live ? [{ pid: child.pid }] : [];
  } });
  await h.adapter.applyStage(h.ctx, 'verify');
  child.kill('SIGTERM');
  const stopping = h.commands.get('flow-pause').handler('', h.ctx);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(h.runtimeState.projects['/project'].status, 'stopping');
  assert.equal(h.runtimeState.projects['/project'].drained, false);
  assert.deepEqual(new Set(inspected), new Set(['session-1']));
  child.kill('SIGKILL');
  await once(child, 'close');
  await stopping;
  assert.equal(h.runtimeState.projects['/project'].status, 'paused');
  assert.equal(h.runtimeState.projects['/project'].drained, true);
});

test('missing or unavailable native process evidence cannot confirm a drain', async () => {
  for (const options of [
    { missingProcessInspector: true },
    { inspectNativeProcesses: () => { throw new Error('native inventory unavailable'); } },
    { inspectNativeProcesses: () => null },
  ]) {
    const h = host(options);
    await h.adapter.applyStage(h.ctx, 'implement');
    await h.commands.get('flow-pause').handler('', h.ctx);
    assert.equal(h.runtimeState.projects['/project'].status, 'stopping');
    assert.equal(h.runtimeState.projects['/project'].drained, false);
  }
});

test('a session without a native async-job manager can drain after its processes exit', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  h.setSnapshot(null);
  await h.commands.get('flow-pause').handler('', h.ctx);
  assert.equal(h.runtimeState.projects['/project'].status, 'paused');
  assert.equal(h.runtimeState.projects['/project'].drained, true);

  const unknown = host();
  await unknown.adapter.applyStage(unknown.ctx, 'implement');
  unknown.setSnapshot(undefined);
  await unknown.commands.get('flow-pause').handler('', unknown.ctx);
  assert.equal(unknown.runtimeState.projects['/project'].status, 'stopping');
  assert.equal(unknown.runtimeState.projects['/project'].drained, false);
});

test('lost or unfinished cancellation evidence cannot release ownership or permit a native session switch', async () => {
  const h = host({ drainTimeoutMs: 0 });
  await h.adapter.applyStage(h.ctx, 'implement');
  h.setSnapshot({ running: [{ id: 'not-finished', status: 'running' }], recent: [] });
  await h.commands.get('flow-pause').handler('', h.ctx);
  assert.equal(h.runtimeState.projects['/project'].status, 'stopping');
  const result = await h.events.get('session_before_switch')({ reason: 'new' }, h.ctx);
  assert.equal(result.cancel, true);
  assert.equal(h.runtimeState.projects['/project'].status, 'stopping');
  await h.commands.get('flow-resume').handler(`--revision ${h.runtimeState.revision} --reconciled`, h.ctx);
  assert.match(h.notices.at(-1).message, /not drained/);
});

test('native child dispatch preserves review semantics and the saved contract on revival', async () => {
  const parent = host();
  await parent.adapter.applyStage(parent.ctx, 'review');
  const spawn = await parent.events.get('before_subagent_spawn')({ parentToolCallId: 'review-task', itemIndex: 2 }, parent.ctx);
  assert.equal(spawn.block, undefined);
  const childFile = '/local/review-child.jsonl';
  parent.bus.get('task:subagent:lifecycle')({ status: 'started', id: 'review-child', sessionFile: childFile,
    parentToolCallId: 'review-task', index: 2 });
  const child = host({ agent: { kind: 'sub', id: 'review-child' }, sessionFile: childFile, current: 'strong', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:review-child': 'subscription/strong' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:review-child': ['subscription/reviewer'] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  assert.equal(child.adapter.status(child.ctx).stage, 'review');
  assert.equal(child.events.get('tool_call')({ toolName: 'edit' }, child.ctx).block, true);
  const saved = child.entries.at(-1).data;
  assert.equal(saved.childContract.stage, 'review');
  assert.deepEqual(saved.childAllowed, ['subscription/strong', 'subscription/reviewer']);
  await assert.rejects(child.adapter.applyStage(child.ctx, 'implement'), /cannot change its assigned phase/);
  const revived = host({ agent: { kind: 'sub', id: 'review-child' }, sessionFile: childFile,
    current: 'strong', entries: child.entries, runtimeState: parent.runtimeState });
  await revived.events.get('before_agent_start')({ systemPrompt: [], reason: 'revive' }, revived.ctx);
  assert.equal(revived.adapter.status(revived.ctx).stage, 'review');
  assert.equal(revived.events.get('tool_call')({ toolName: 'write' }, revived.ctx).block, true);
  revived.setActive('TASK-2');
  const calls = revived.switched.length;
  await revived.events.get('before_agent_start')({ systemPrompt: [], reason: 'revive' }, revived.ctx);
  assert.equal(revived.switched.length, calls);
  assert.ok(revived.aborted() > 0);
});

test('one read-only mixed phase group is rejected as a unit and a second violation stops the session', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  const mixed = () => h.events.get('assistant_message')({ message: { role: 'assistant', provider: 'subscription',
    model: h.ctx.models.current().id, stopReason: 'toolUse', content: ['read', 'flow_stage', 'read'].map(name => ({
      type: 'toolCall', id: 'duplicate', name, arguments: {} })) } }, h.ctx);
  mixed();
  for (const toolName of ['read', 'flow_stage', 'read']) {
    const decision = h.events.get('tool_call')({ toolName }, h.ctx);
    assert.equal(decision.block, true);
    assert.match(decision.reason, /flow_stage alone/u);
  }
  assert.equal(h.aborted(), 0);
  mixed();
  assert.equal(h.aborted(), 1);
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
});

test('a phase switch cannot share an assistant response with tools authored under the previous phase', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'routine');
  h.events.get('assistant_message')?.({ message: { content: [
    { type: 'toolCall', id: 'phase', name: 'flow_stage', arguments: { stage: 'implement' } },
    { type: 'toolCall', id: 'write', name: 'write', arguments: { path: 'file', content: 'old phase output' } },
  ] } }, h.ctx);
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx)?.block, true);
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
  assert.match(h.adapter.status(h.ctx).reason, /alone/);
});

test('child writes in a planning assignment are journalled by the coordinator before independent review', async () => {
  const quotas = [headroom('strong', 0.9), headroom('reviewer', 0.3)];
  const parent = host({ quotas });
  await parent.adapter.applyStage(parent.ctx, 'plan');
  const spawn = await parent.events.get('before_subagent_spawn')({ parentToolCallId: 'child-author-task', itemIndex: 0 }, parent.ctx);
  assert.equal(spawn.block, undefined);
  const childFile = '/local/plan-author-child.jsonl';
  const event = { id: 'plan-author-child', sessionFile: childFile, parentToolCallId: 'child-author-task', index: 0 };
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  const child = host({ agent: { kind: 'sub', id: event.id }, sessionFile: childFile, current: 'strong', missingContract: true,
    runtimeState: parent.runtimeState, quotas, roles: { 'subagent:plan-author-child': 'subscription/strong' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:plan-author-child': ['subscription/reviewer'] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  assert.equal(child.ctx.models.current().id, 'strong');
  assert.equal(child.events.get('tool_call')({ toolName: 'write' }, child.ctx)?.block, undefined);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  await child.events.get('session_shutdown')({}, child.ctx);
  assert.ok(parent.entries.at(-1).data.authors.includes('strong'));
  const review = await parent.adapter.applyStage(parent.ctx, 'review');
  assert.equal(review.selected, 'subscription/reviewer');
});

for (const failureFirst of [true, false]) {
  test('a failed child is visible once even when task succeeds, sibling ' + (failureFirst ? 'later' : 'earlier'), async () => {
    const parent = host();
    await parent.adapter.applyStage(parent.ctx, 'research');
    const parentToolCallId = 'mixed-outcome-' + failureFirst;
    const lifecycle = parent.bus.get('task:subagent:lifecycle');
    const children = [0, 1].map(index => ({ index, parentToolCallId, id: 'hidden-child-' + index,
      sessionFile: '/local/' + parentToolCallId + index + '.jsonl' }));
    for (const child of children) {
      const spawn = await parent.events.get('before_subagent_spawn')({ parentToolCallId, itemIndex: child.index }, parent.ctx);
      assert.equal(spawn.block, undefined);
      lifecycle({ ...child, status: 'started' });
    }
    const failed = { ...children[1], status: 'failed', error: 'private-provider-details' };
    const done = { ...children[0], status: 'completed' };
    if (!failureFirst) lifecycle(done);
    lifecycle(failed);
    lifecycle(failed);
    if (failureFirst) lifecycle(done);
    const context = parent.events.get('context');
    const result = await context({ messages: [{ role: 'user' }] }, parent.ctx);
    assert.equal(result.messages.length, 2);
    assert.equal(result.messages[1].role, 'developer');
    const instruction = result.messages[1].content[0].text;
    assert.match(instruction, /"index":1,"status":"failed","confirmed":0/);
    assert.match(instruction, /retry only that missing assignment once/);
    assert.doesNotMatch(instruction, /"index":0|hidden-child|private-provider-details|\.jsonl/);
    assert.equal(await context({ messages: [] }, parent.ctx), undefined);
    assert.equal((await parent.adapter.applyStage(parent.ctx, 'implement')).status, 'selected');
  });
}

test('one authorized task batch allows its parallel items once and blocks retries, messages and cold replay', async () => {
  const config = { omp: { singleTaskBatch: [['read'], []] } };
  const h = host({ config });
  await h.adapter.applyStage(h.ctx, 'research');
  const spawn = h.events.get('before_subagent_spawn');
  const call = (parentToolCallId, itemIndex) => spawn({ parentToolCallId, itemIndex }, h.ctx);
  const [a, b, duplicate] = await Promise.all([call('batch', 0), call('batch', 1), call('batch', 0)]);
  assert.ok(!a.block && !b.block);
  assert.equal(duplicate.block, true);
  assert.equal((await call('batch', 2)).block, true);
  const lifecycle = h.bus.get('task:subagent:lifecycle');
  for (const index of [0, 1]) {
    const identity = { index, parentToolCallId: 'batch', id: 'single-batch-' + index };
    lifecycle({ ...identity, status: 'started' });
    lifecycle({ ...identity, status: index === 1 ? 'failed' : 'completed' });
  }
  const text = (await h.events.get('context')({ messages: [] }, h.ctx)).messages.at(-1).content[0].text;
  assert.doesNotMatch(text, /retry only that missing/);
  assert.match(text, /Do not invoke task again/);
  assert.deepEqual((await h.adapter.applyStage(h.ctx, 'implement')).workers,
    { active: 0, failed: 1, completed: 1, aborted: 0 });
  assert.equal((await call('new-id', 1)).block, true);
  for (const event of [{ toolName: 'task' }, { toolName: 'write', input: { path: 'agent://example' } }]) {
    assert.equal((await h.events.get('tool_call')(event, h.ctx)).block, true);
  }
  const cold = host({ config, entries: h.entries });
  await cold.adapter.applyStage(cold.ctx, 'implement');
  assert.equal((await cold.events.get('before_subagent_spawn')({ parentToolCallId: 'batch', itemIndex: 0 }, cold.ctx)).block, true);
});

test('duplicate late completions cannot settle a retry or change the failed attempt', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'research');
  const start = async (parentToolCallId, itemIndex, id) => {
    const identity = { parentToolCallId, itemIndex, id, sessionFile: '/local/' + id + '.jsonl' };
    const result = await h.events.get('before_subagent_spawn')(identity, h.ctx);
    assert.ok(!result.block);
    const emit = status => h.bus.get('task:subagent:lifecycle')({ ...identity, status });
    emit('started');
    return emit;
  };
  const left = await start('first', 0, 'left');
  const right = await start('first', 1, 'right');
  left('completed');
  right('failed');
  const retry = await start('retry', 0, 'retry-right');
  right('completed');
  right('completed');
  assert.deepEqual(h.adapter.status(h.ctx).workers, { active: 1, completed: 1, failed: 1, aborted: 0 });
  retry('completed');
  assert.deepEqual(h.adapter.status(h.ctx).workers, { active: 0, completed: 2, failed: 1, aborted: 0 });
});

test('parallel model assignments narrow the eligible chain separately and preserve the parent admission', async () => {
  const config = { omp: { singleTaskBatch: [
    { model: 'subscription/worker', tools: ['read'] },
    { model: 'subscription/strong', tools: [] },
  ] }, stages: { research: { minTier: 'standard', maxTier: 'strong', requiredCapabilities: ['tools'] } } };
  const h = host({ config });
  const initial = await h.adapter.applyStage(h.ctx, 'research');
  const assign = itemIndex => h.events.get('before_subagent_spawn')({ parentToolCallId: 'mixed', itemIndex }, h.ctx);
  const [left, right] = await Promise.all([assign(0), assign(1)]);
  assert.deepEqual(left.model, ['subscription/worker']);
  assert.deepEqual(right.model, ['subscription/strong']);
  const status = h.adapter.status(h.ctx);
  assert.deepEqual(status.admittedRouting.modelIds, initial.admittedRouting.modelIds);
  assert.equal((await assign(1)).block, true);
});

test('a pinned worker cannot bypass stage limits or a depleted pool by falling back to a sibling', async () => {
  for (const exhausted of [false, true]) {
    const config = { omp: { singleTaskBatch: [{ model: 'subscription/strong', tools: ['read'] }] } };
    if (exhausted) config.stages = { research: { minTier: 'standard', maxTier: 'strong', requiredCapabilities: ['tools'] } };
    const h = host({ config, quotas: exhausted ? [{ poolId: 'strong', observedAt: new Date(instant).toISOString(),
      source: 'omp:test', windows: [{ id: 'monthly', remainingFraction: 0 }] }] : [] });
    await h.adapter.applyStage(h.ctx, 'research');
    const result = await h.events.get('before_subagent_spawn')({ parentToolCallId: 'restricted', itemIndex: 0 }, h.ctx);
    assert.equal(result.block, true);
    assert.match(result.reason, /not eligible/);
  }
});

test('each worker inherits its own tool list, including a text-only assignment', async () => {
  const config = { omp: { singleTaskBatch: [['read'], []] } };
  const parent = host({ config });
  await parent.adapter.applyStage(parent.ctx, 'implement');
  for (const index of [0, 1]) {
    const id = 'limited-worker-' + index;
    const event = { parentToolCallId: 'limited', index, id, sessionFile: '/local/' + id + '.jsonl' };
    const spawn = await parent.events.get('before_subagent_spawn')(event, parent.ctx);
    assert.equal(spawn.block, undefined);
    parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
    const child = host({ config, agent: { kind: 'sub', id }, sessionFile: event.sessionFile, current: 'worker',
      missingContract: true, runtimeState: parent.runtimeState, roles: { ['subagent:' + id]: 'subscription/worker' } });
    child.scope.values.set('retry.fallbackChains', { value: { ['subagent:' + id]: [] }, provenance: 'runtime' });
    await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
    for (const toolName of ['read', 'grep', 'flow_stage', 'task', 'write']) {
      const result = await child.events.get('tool_call')({ toolName }, child.ctx);
      assert.equal(Boolean(result?.block), index !== 0 || toolName !== 'read', toolName);
    }
    parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
    await child.events.get('session_shutdown')({}, child.ctx);
  }
});

test('a live child failure fences its confirmed write in the coordinator even without a launcher journal', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'flow-worker-write-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const fixture = {
    loadContext: async () => ({ root, active: { id: 'TASK-1' }, context: 'fixture' }),
    toolMetadata: [{ name: 'write', sourceInfo: { source: 'builtin' } }],
  };
  const parent = host(fixture);
  parent.ctx.cwd = root;
  await parent.adapter.applyStage(parent.ctx, 'implement');
  parent.runtimeState.projects[root] = parent.runtimeState.projects['/project'];
  const event = { parentToolCallId: 'live-write', index: 0, id: 'stock', sessionFile: '/local/stock.jsonl' };
  const spawn = await parent.events.get('before_subagent_spawn')({ parentToolCallId: event.parentToolCallId, itemIndex: 0 }, parent.ctx);
  assert.equal(spawn.block, undefined);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  const child = host({ ...fixture, agent: { kind: 'sub', id: event.id }, sessionFile: event.sessionFile,
    current: 'worker', missingContract: true, runtimeState: parent.runtimeState, roles: { 'subagent:stock': 'subscription/worker' } });
  child.ctx.cwd = root;
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:stock': [] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [] }, child.ctx);
  const edit = { toolName: 'write', toolCallId: 'child-call', input: { path: 'count.txt', content: '48' } };
  assert.equal((await child.events.get('tool_call')(edit, child.ctx))?.block, undefined);
  await writeFile(join(root, 'count.txt'), '48');
  await child.events.get('tool_result')({ ...edit, isError: false }, child.ctx);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'failed' });
  await child.events.get('session_shutdown')({}, child.ctx);
  for (let turn = 0; turn < 2; turn++) {
    const result = await parent.events.get('context')({ messages: [] }, parent.ctx);
    const text = result.messages.at(-1).content[0].text;
    assert.match(text, /count\.txt/);
    assert.doesNotMatch(text, /retry only that missing assignment/);
    assert.equal(text.includes('"confirmed":1'), turn === 0);
  }
  const retry = { ...edit, toolCallId: 'replacement-call', input: { path: 'count.txt', content: '55' } };
  const blocked = await parent.events.get('tool_call')(retry, parent.ctx);
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /protected/);
  assert.equal(await readFile(join(root, 'count.txt'), 'utf8'), '48');
});

test('a coordinator cannot change phase while an earlier child assignment is still running', async () => {
  const parent = host();
  await parent.adapter.applyStage(parent.ctx, 'implement');
  await parent.events.get('before_subagent_spawn')({ parentToolCallId: 'live-child-task', itemIndex: 0 }, parent.ctx);
  const event = { id: 'live-implementation-child', sessionFile: '/local/live-child.jsonl', parentToolCallId: 'live-child-task', index: 0 };
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  await assert.rejects(parent.adapter.applyStage(parent.ctx, 'review'), /child.*settle/);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  assert.equal((await parent.adapter.applyStage(parent.ctx, 'review')).status, 'selected');
});

test('a completed native child may keep its binding for revival without blocking the next phase', async () => {
  const parent = host();
  await parent.adapter.applyStage(parent.ctx, 'implement');
  await parent.events.get('before_subagent_spawn')({ parentToolCallId: 'retained-child-task', itemIndex: 0 }, parent.ctx);
  const event = { id: 'retained-child', sessionFile: '/local/retained-child.jsonl', parentToolCallId: 'retained-child-task', index: 0 };
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  const child = host({ agent: { kind: 'sub', id: event.id }, sessionFile: event.sessionFile, current: 'worker', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:retained-child': 'subscription/worker' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:retained-child': [] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  child.events.get('agent_end')({}, child.ctx);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  assert.equal((await parent.adapter.applyStage(parent.ctx, 'review')).status, 'selected');
  await child.events.get('session_shutdown')({}, child.ctx);
});

test('concurrent repeated native tool/index identities are refused before they can misbind a child', async () => {
  const parent = host();
  await parent.adapter.applyStage(parent.ctx, 'implement');
  const request = { parentToolCallId: 'reused-tool-id', itemIndex: 0 };
  await parent.events.get('before_subagent_spawn')({ ...request, spawnKey: 'ReservedFirst' }, parent.ctx);
  parent.setQuotas([{ poolId: 'worker', observedAt: new Date(instant).toISOString(), source: 'omp:test',
    windows: [{ id: 'weekly', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }] }]);
  const duplicate = await parent.events.get('before_subagent_spawn')({ ...request, spawnKey: 'ReservedSecond' }, parent.ctx);
  assert.equal(duplicate.block, true);
  assert.match(duplicate.reason, /parent tool\/index identity/);
  const children = [];
  for (const [id, current] of [['ReservedFirst', 'worker']]) {
    const file = `/local/${id}.jsonl`;
    const event = { ...request, id, sessionFile: file, index: 0 };
    parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
    const child = host({ agent: { kind: 'sub', id }, sessionFile: file, current, missingContract: true,
      runtimeState: parent.runtimeState, roles: { [`subagent:${id}`]: `subscription/${current}` } });
    child.scope.values.set('retry.fallbackChains', { value: { [`subagent:${id}`]: [] }, provenance: 'runtime' });
    await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
    children.push(child);
    parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  }
  assert.deepEqual(children.map(child => child.adapter.status(child.ctx).status), ['selected']);
  for (const child of children) await child.events.get('session_shutdown')({}, child.ctx);
  assert.equal((await parent.adapter.applyStage(parent.ctx, 'review')).status, 'selected');
});

test('a label matching another parent\'s allocated child ID cannot steal its dispatch contract on the aggregated bus', async () => {
  const parent = host();
  await parent.adapter.applyStage(parent.ctx, 'implement');
  await parent.events.get('before_subagent_spawn')({ parentToolCallId: 'nested-parent-call', itemIndex: 0, spawnKey: 'NestedParent' }, parent.ctx);
  const first = { parentToolCallId: 'nested-parent-call', index: 0, id: 'NestedParent', sessionFile: '/local/nested-parent.jsonl' };
  parent.bus.get('task:subagent:lifecycle')({ ...first, status: 'started' });
  const nested = host({ agent: { kind: 'sub', id: first.id }, sessionFile: first.sessionFile, current: 'worker', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:NestedParent': 'subscription/worker' } });
  nested.scope.values.set('retry.fallbackChains', { value: { 'subagent:NestedParent': ['subscription/worker-2'] }, provenance: 'runtime' });
  await nested.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, nested.ctx);
  nested.setQuotas([{ poolId: 'worker', observedAt: new Date(instant).toISOString(), source: 'omp:test',
    windows: [{ id: 'weekly', remainingFraction: 0, resetAt: new Date(instant + 60_000).toISOString() }] }]);
  const tuple = { parentToolCallId: 'shared-nested-tool-id', itemIndex: 0 };
  const accepted = await nested.events.get('before_subagent_spawn')({ ...tuple, spawnKey: 'B C' }, nested.ctx);
  assert.deepEqual(accepted.model, ['subscription/worker-2']);
  const duplicate = await parent.events.get('before_subagent_spawn')({ ...tuple, spawnKey: 'NestedParent.BC' }, parent.ctx);
  assert.equal(duplicate.block, true);
  // Native sanitizes "B C" to BC and prefixes it with the parent's identity.
  const second = { parentToolCallId: tuple.parentToolCallId, index: 0, id: 'NestedParent.BC', sessionFile: '/local/nested-allocated-child.jsonl' };
  for (const h of [parent, nested]) h.bus.get('task:subagent:lifecycle')({ ...second, status: 'started' });
  const child = host({ agent: { kind: 'sub', id: second.id }, sessionFile: second.sessionFile, current: 'worker-2', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:NestedParent.BC': 'subscription/worker-2' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:NestedParent.BC': [] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  assert.equal(child.adapter.status(child.ctx).status, 'selected');
  assert.equal(child.ctx.models.current().id, 'worker-2');
  for (const h of [parent, nested]) h.bus.get('task:subagent:lifecycle')({ ...second, status: 'completed' });
  await child.events.get('session_shutdown')({}, child.ctx);
  nested.events.get('agent_end')({}, nested.ctx);
  parent.bus.get('task:subagent:lifecycle')({ ...first, status: 'completed' });
  await nested.events.get('session_shutdown')({}, nested.ctx);
  assert.equal((await parent.adapter.applyStage(parent.ctx, 'review')).status, 'selected');
});

for (const spawnKey of ['sync-call:0', 'FriendlyChildLabel']) test(`native tasks with nonreserved spawn key ${spawnKey} keep their contract and release the phase barrier`, async () => {
  const parent = host();
  await parent.adapter.applyStage(parent.ctx, 'implement');
  const request = { parentToolCallId: 'sync-call', itemIndex: 0, spawnKey };
  await parent.events.get('before_subagent_spawn')(request, parent.ctx);
  const event = { id: 'NativeAllocatedChild', sessionFile: '/local/native-sync-child.jsonl', parentToolCallId: 'sync-call', index: 0 };
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  const child = host({ agent: { kind: 'sub', id: event.id }, sessionFile: event.sessionFile, current: 'worker', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:NativeAllocatedChild': 'subscription/worker' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:NativeAllocatedChild': [] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  assert.equal(child.adapter.status(child.ctx).status, 'selected');
  child.events.get('agent_end')({}, child.ctx);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  assert.equal((await parent.adapter.applyStage(parent.ctx, 'review')).status, 'selected');
  await child.events.get('session_shutdown')({}, child.ctx);
});

test('a retained child cannot begin work while its coordinator commits a phase change', async () => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const parent = host({ beforeModelChange: value => {
    if (['strong', 'reviewer'].includes(value.id)) { started.resolve(); return gate.promise; }
  } });
  await parent.adapter.applyStage(parent.ctx, 'implement');
  await parent.events.get('before_subagent_spawn')({ parentToolCallId: 'phase-race', itemIndex: 0 }, parent.ctx);
  const event = { id: 'phase-race-child', sessionFile: '/local/phase-race-child.jsonl', parentToolCallId: 'phase-race', index: 0 };
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  const child = host({ agent: { kind: 'sub', id: event.id }, sessionFile: event.sessionFile, current: 'worker', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:phase-race-child': 'subscription/worker' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:phase-race-child': [] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  child.events.get('agent_end')({}, child.ctx);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  const changing = parent.adapter.applyStage(parent.ctx, 'review');
  await started.promise;
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  gate.resolve();
  await changing;
  assert.equal(child.adapter.status(child.ctx).status, 'blocked');
  assert.equal(child.events.get('tool_call')({ toolName: 'write' }, child.ctx)?.block, true);
  await child.events.get('session_shutdown')({}, child.ctx);
});

test('a live agent message cannot wake a settled worker after reassessment in the same phase', async () => {
  const h = host({ initialWork: 'quick' });
  await h.adapter.applyStage(h.ctx, 'implement');
  const event = { parentToolCallId: 'old-job', itemIndex: 0, id: 'FirstCode', sessionFile: '/local/first-code.jsonl' };
  await h.events.get('before_subagent_spawn')({ ...event, spawnKey: 'first code' }, h.ctx);
  const emit = status => h.bus.get('task:subagent:lifecycle')({ ...event, status });
  const message = () => h.events.get('tool_call')({ toolName: 'write', input: { path: 'agent://FirstCode' } }, h.ctx);
  emit('started');
  await h.commands.get('flow-work').handler('feature', h.ctx);
  assert.match(h.notices.at(-1).message, /assignments to settle/);
  emit('completed');
  await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal((await message())?.block, undefined);
  await h.commands.get('flow-work').handler('feature', h.ctx);
  assert.equal(h.adapter.status(h.ctx).workAssessment.complexity, 'medium');
  const result = await message();
  assert.equal(result.block, true);
  assert.match(result.reason, /assessment changed/);
});

test('a settled child cannot revive its old assignment after the coordinator changes phase', async () => {
  const parent = host();
  await parent.adapter.applyStage(parent.ctx, 'implement');
  await parent.events.get('before_subagent_spawn')({ parentToolCallId: 'old-phase-task', itemIndex: 0 }, parent.ctx);
  const event = { id: 'old-phase-child', sessionFile: '/local/old-phase-child.jsonl', parentToolCallId: 'old-phase-task', index: 0 };
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  const child = host({ agent: { kind: 'sub', id: event.id }, sessionFile: event.sessionFile, current: 'worker', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:old-phase-child': 'subscription/worker' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:old-phase-child': [] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  await child.events.get('session_shutdown')({}, child.ctx);
  await parent.adapter.applyStage(parent.ctx, 'review');
  const revived = host({ agent: { kind: 'sub', id: event.id }, sessionFile: event.sessionFile, current: 'worker',
    runtimeState: parent.runtimeState, entries: child.entries });
  await revived.events.get('before_agent_start')({ systemPrompt: [], reason: 'revive' }, revived.ctx);
  assert.equal(revived.switched.length, 0);
  assert.match(revived.notices.at(-1).message, /coordinator changed phase/);
});

test('a child without observed or persisted dispatch provenance cannot run the ambient default model', async () => {
  const h = host({ agent: { kind: 'sub', id: 'unbound-child' }, sessionFile: '/local/unbound.jsonl', missingContract: true });
  await h.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, h.ctx);
  assert.equal(h.switched.length, 0);
  assert.ok(h.aborted() > 0);
  assert.match(h.notices.at(-1).message, /dispatch contract/);
});

test('a hanging policy read aborts before the native hook deadline and a late result cannot claim or switch', async () => {
  const gate = Promise.withResolvers();
  const h = host({ preflightTimeoutMs: 20, beforeLoadConfig: () => gate.promise });
  const result = await h.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, h.ctx);
  assert.match(result.systemPrompt.join('\n'), /preflight timed out/);
  assert.ok(h.aborted() > 0);
  assert.equal(h.claims(), 0);
  assert.equal(h.switched.length, 0);
  assert.equal(h.entries.length, 0);
  const reads = h.configReads();
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.configReads(), reads);
  assert.equal(h.claims(), 0);
  assert.equal(h.switched.length, 0);
  assert.equal(h.entries.length, 0);
  assert.equal(h.adapter.status(h.ctx).status, 'blocked');
});

test('a quota preflight that ignores AbortSignal cannot dispatch a child or persist late observations', async () => {
  const gate = Promise.withResolvers();
  let receivedSignal;
  const h = host({ preflightTimeoutMs: 20, beforeReadUsage: ({ signal }) => {
    receivedSignal = signal;
    return gate.promise;
  } });
  const result = await h.events.get('before_subagent_spawn')({ parentToolCallId: 'hung-spawn', itemIndex: 0 }, h.ctx);
  assert.equal(result.block, true);
  assert.match(result.reason, /preflight timed out/);
  assert.equal(receivedSignal.aborted, true);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.claims(), 0);
  assert.equal(h.entries.length, 0);
  assert.equal(h.switched.length, 0);
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope), {});
});

test('an in-flight native mutation stays quarantined after timeout and cannot race a new stage or session', async () => {
  const gate = Promise.withResolvers();
  const h = host({ preflightTimeoutMs: 20, beforeModelChange: () => gate.promise });
  const result = await h.tools.get('flow_stage').execute('hung-switch', { stage: 'implement' }, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /preflight timed out/);
  assert.equal(h.switched.length, 1);
  assert.equal(h.ctx.models.current().id, 'cheap');
  const reads = h.configReads();
  const queued = await h.tools.get('flow_stage').execute('new-stage', { stage: 'review' }, undefined, undefined, h.ctx);
  assert.equal(queued.isError, true);
  assert.equal(h.configReads(), reads);
  const switchResult = await h.events.get('session_before_switch')({ type: 'session_before_switch', reason: 'new' }, h.ctx);
  assert.equal(switchResult.cancel, true);
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  // OMP's already-invoked setModel has no signal parameter. It may settle on
  // that previously authorized model, but never commits the timed-out phase,
  // changes ownership, or executes the queued stage/session transition.
  assert.equal(h.ctx.models.current().id, 'worker');
  assert.equal(h.adapter.status(h.ctx).stage, 'implement'); // requested intent remains visible in status
  assert.equal(h.entries.at(-1).data.stage, 'plan');
  assert.equal(h.transitions.length, 0);
  assert.equal(h.claims(), 1);
  assert.equal(h.switched.length, 1);
  assert.equal(h.configReads(), reads);
  assert.equal(h.events.get('tool_call')({ toolName: 'write' }, h.ctx).block, true);
  const automatic = await h.events.get('before_agent_start')({ reason: 'prompt', systemPrompt: [] }, h.ctx);
  assert.match(automatic.systemPrompt.join('\n'), /retry \/flow-stage/);
  assert.equal(h.switched.length, 1);
  await h.commands.get('flow-stage').handler('review', h.ctx);
  assert.equal(h.adapter.status(h.ctx).status, 'selected');
  assert.equal(h.adapter.status(h.ctx).stage, 'review');
  assert.ok(['strong', 'reviewer'].includes(h.ctx.models.current().id));
});

test('project checks stay pinned through descriptor edits, phase changes and cold resumption', async () => {
  let requiredChecks = ['bash check.sh'];
  const loadContext = async () => ({ root: '/project', active: { id: 'TASK-1' }, context: 'Task', requiredChecks });
  const h = host({ loadContext, initialWork: 'quick' });
  await h.adapter.applyStage(h.ctx, 'implement');
  requiredChecks = [];
  await verify(h, ['git diff --check']);
  const rejected = await taskCall(h, { action: 'finish', progress: 'Whitespace only.' });
  assert.equal(rejected.isError, true);
  assert.match(rejected.details.reason, /bash check.sh/);
  assert.doesNotMatch(JSON.stringify(h.entries), /bash check.sh/);
  const cold = host({ loadContext, entries: structuredClone(h.entries), runtimeState: structuredClone(h.runtimeState) });
  await cold.events.get('before_agent_start')({ systemPrompt: [] }, cold.ctx);
  await verify(cold, ['git diff --check']);
  await expectVerificationBlock(cold);
  await checkCommand(cold, 'bash check.sh');
  assert.equal((await taskCall(cold, { action: 'finish', progress: 'Both passed.' })).isError, false);
});

test('failure survives a quota wait and is scoped to the task that produced it', async () => {
  const h = host({ initialWork: 'quick', models: [model('worker', 'standard')] });
  const extra = 'bash regression.sh';
  await declareChecks(h, [extra]);
  await checkCommand(h, extra, { isError: true });
  assert.doesNotMatch(JSON.stringify(h.entries), /regression.sh/);
  h.setQuotas([headroom('worker', 0)]);
  const waiting = await h.tools.get('flow_stage').execute('phase', { stage: 'verify', checks: ['git diff --check'] }, undefined, undefined, h.ctx);
  assert.equal(waiting.details.status, 'waiting');
  assert.deepEqual(waiting.details.verification.pending, [{ command: extra, reason: 'failed' }]);
  h.setClock(instant + 1000);
  h.setQuotas([headroom('worker', 0.8, 1000)]);
  await h.adapter.applyStage(h.ctx, 'verify');
  await checkCommand(h, 'git diff --check');
  await expectVerificationBlock(h);
  await checkCommand(h, extra);
  assert.equal((await taskCall(h, { action: 'finish', progress: 'Passed both checks.' })).isError, false);
  await h.events.get('agent_end')(finalAnswer(), h.ctx);
  assert.equal(h.taskInventory().activeTaskId, null);
  assert.equal(h.adapter.status(h.ctx).verification.required, 0);
  await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  const next = await taskCall(h, { action: 'activate', work: 'quick', title: 'Other work', body: 'Fresh task' });
  assert.equal(next.isError, false, next.details.reason);
  await verify(h, ['git diff --check']);
  assert.equal(h.adapter.status(h.ctx).verification.ready, true);
});

test('implementation in an unconfigured project cannot finish on Git inspection alone', async () => {
  for (const initialWork of ['feature', 'high-risk']) {
    const h = host({ initialWork });
    await verify(h, ['git diff --check', 'git status --short']);
    assert.equal(h.adapter.status(h.ctx).verification.ready, false);
    assert.match(h.adapter.status(h.ctx).verification.reason, /project check/);
    await h.adapter.applyStage(h.ctx, 'review');
    const rejected = await taskCall(h, { action: 'finish', progress: 'Whitespace OK.' });
    assert.equal(rejected.isError, true);
    assert.match(rejected.details.reason, /Git inspection/);
    await verify(h, ['git diff --check', 'node --test']);
    await h.adapter.applyStage(h.ctx, 'review');
    assert.equal((await taskCall(h, { action: 'finish', progress: 'All passed.' })).isError, false);
  }
});

const profileModels = [
  model('basic', 'standard', { poolId: 'plan', contextTokens: 32_000 }),
  model('expert', 'strong', { poolId: 'plan', contextTokens: 128_000, capabilities: ['code', 'tools', 'vision'] }),
];
const lookup = { kind: 'lookup', tools: ['read'], write: false };
const analysis = { ...lookup, kind: 'analysis' };
function profiled(omp, strategy = { name: 'balanced' }, extras = {}) {
  const events = [];
  const config = { routing: { strategy }, omp, stages: { research: {
    minTier: 'standard', maxTier: 'strong', requiredCapabilities: ['tools'],
  } } };
  const h = host({ config, models: profileModels,
    onEvent: (name, data) => { if (name === 'ai-setup:assignment') events.push(data); }, ...extras });
  return { ...h, assignments: events, profile: config,
    child: (parentToolCallId, itemIndex = 0) => h.events.get('before_subagent_spawn')({ parentToolCallId, itemIndex }, h.ctx),
    bind: (toolCallId, tasks) => h.events.get('tool_call')({ toolName: 'task', toolCallId, input: { tasks } }, h.ctx) };
}

test('balanced ranks each eligible child independently and the cold child keeps that scope', async () => {
  const parent = profiled({ singleTaskBatch: [lookup, analysis] });
  const primary = await parent.adapter.applyStage(parent.ctx, 'research');
  const [a, b] = await Promise.all([0, 1].map(i => parent.child('rank-items', i)));
  assert.deepEqual(a.model, ['subscription/basic', 'subscription/expert']);
  assert.deepEqual(b.model, [...a.model].reverse());
  assert.deepEqual(parent.adapter.status(parent.ctx).admittedRouting.modelIds, primary.admittedRouting.modelIds);
  assert.deepEqual(parent.assignments.map(e => e.strategy.chain), [a.model, b.model]);
  assert.equal(parent.entries.at(-1).data.assignment.strategy.physicalVariants, 2);
  assert.equal((await parent.child('duplicate', 1)).block, true);
  const lifecycle = parent.bus.get('task:subagent:lifecycle');
  for (const [index, route] of [a, b].entries()) {
    const id = 'ranked-agent-' + index;
    const event = { parentToolCallId: 'rank-items', index, id, sessionFile: '/local/' + id + '.jsonl' };
    lifecycle({ ...event, status: 'started' });
    const role = 'subagent:' + id;
    const child = host({ config: parent.profile, models: profileModels, agent: { kind: 'sub', id }, sessionFile: event.sessionFile,
      missingContract: true, runtimeState: parent.runtimeState, roles: { [role]: route.model[0] },
      toolMetadata: [{ name: 'read', sourceInfo: { source: index === 0 ? 'builtin' : 'extension' } }] });
    child.scope.values.set('retry.fallbackChains', { value: { [role]: route.model.slice(1) }, provenance: 'runtime' });
    await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
    assert.deepEqual(child.adapter.status(child.ctx).admittedRouting.modelIds, route.model);
    assert.equal(Boolean(child.events.get('tool_call')({ toolName: 'read' }, child.ctx)?.block), index !== 0);
    assert.equal(child.events.get('tool_call')({ toolName: 'bash' }, child.ctx).block, true);
    assert.equal((await child.events.get('before_subagent_spawn')({ parentToolCallId: 'nested' }, child.ctx)).block, true);
    lifecycle({ ...event, status: index ? 'failed' : 'completed' });
    await child.events.get('session_shutdown')({}, child.ctx);
  }
  assert.deepEqual(parent.adapter.status(parent.ctx).workers, { active: 0, completed: 1, failed: 1, aborted: 0 });
});

test('worker profiles bind to native tool and item, preserve successful siblings and permit a fresh partial retry', async () => {
  const h = profiled({ workerProfiles: { Read: lookup, Reason: analysis } });
  await h.adapter.applyStage(h.ctx, 'research');
  assert.equal((await h.child('missing')).block, true);
  assert.equal(h.bind('bad', [{ name: 'Unknown' }]).block, true);
  assert.equal(h.bind('bad', [{ name: 'Read-one', tools: ['bash'] }]).block, true);
  assert.equal(h.bind('named-pair', [{ name: 'Reason-two' }, { name: 'Read-one', tools: [] }]), undefined);
  assert.equal(h.bind('named-pair', [{ name: 'Read' }]).block, true);
  const lifecycle = h.bus.get('task:subagent:lifecycle');
  for (const index of [1, 0]) {
    const event = { parentToolCallId: 'named-pair', id: 'named-batch-' + index, index };
    const route = await h.child(event.parentToolCallId, index);
    assert.equal(route.model[0], index === 1 ? 'subscription/basic' : 'subscription/expert');
    lifecycle({ ...event, status: 'started' });
    lifecycle({ ...event, status: index === 0 ? 'failed' : 'completed' });
  }
  h.events.get('tool_result')({ toolName: 'task', toolCallId: 'named-pair' }, h.ctx);
  assert.equal((await h.child('named-pair')).block, true);
  assert.equal(h.bind('retry-only', [{ name: 'Reason-try2' }]), undefined);
  assert.equal((await h.child('retry-only')).model[0], 'subscription/expert');
  assert.deepEqual(h.adapter.status(h.ctx).workers, { active: 1, completed: 1, failed: 1, aborted: 0 });
  assert.equal(h.events.get('tool_call')({ toolName: 'write', input: { path: 'agent://named-batch-0' } }, h.ctx).block, true);
});

test('worker eligibility cannot raise a stage cap, remove a quota veto, exceed context or defeat an explicit pin', async () => {
  const h = profiled({ singleTaskBatch: [
    { ...lookup, minContextTokens: 80_000 }, { ...lookup, requiredCapabilities: ['vision'] },
    { ...analysis, model: 'subscription/basic' }, { ...lookup, minContextTokens: 200_000 },
    { ...analysis, model: 'subscription/basic', requiredCapabilities: ['vision'] },
  ] });
  await h.adapter.applyStage(h.ctx, 'research');
  for (const i of [0, 1]) assert.deepEqual((await h.child('limits', i)).model, ['subscription/expert']);
  assert.deepEqual((await h.child('limits', 2)).model, ['subscription/basic']);
  for (const i of [3, 4]) assert.equal((await h.child('limits', i)).block, true);
  const capped = profiled({ singleTaskBatch: [analysis] });
  await capped.adapter.applyStage(capped.ctx, 'implement');
  assert.deepEqual((await capped.child('cap')).model, ['subscription/basic']);
  const denied = profiled({ singleTaskBatch: [analysis] }, undefined, { quotas: [{ poolId: 'plan',
    observedAt: new Date(instant).toISOString(), source: 'omp:test',
    windows: [{ id: 'weekly', remainingFraction: 0, modelIds: ['expert'] }, { id: 'other', remainingFraction: 1 }] }] });
  await denied.adapter.applyStage(denied.ctx, 'research');
  assert.deepEqual((await denied.child('veto')).model, ['subscription/basic']);
});

test('shadow and active strategies use different revisions and a changed version cannot update the saved chain', async () => {
  const omp = { singleTaskBatch: [analysis] };
  const h = profiled(omp, { name: 'balanced', mode: 'shadow' });
  await h.adapter.applyStage(h.ctx, 'research');
  const result = await h.child('trace-only');
  assert.equal(result.model[0], 'subscription/basic');
  const { strategy } = h.entries.at(-1).data.assignment;
  assert.equal(strategy.proposed[0], 'subscription/expert');
  assert.deepEqual(strategy.chain, result.model);
  const changed = profiled(omp, { name: 'balanced', mode: 'active' }, { entries: h.entries });
  await assert.rejects(changed.adapter.applyStage(changed.ctx, 'research'), /policy changed/);
  const rollback = profiled(omp, { name: 'baseline' });
  await rollback.adapter.applyStage(rollback.ctx, 'research');
  assert.deepEqual((await rollback.child('rollback')).model, result.model);
});

test('a writable assignment reserves the whole shell fallback as possible authors and cannot delegate from review', async () => {
  const shell = { kind: 'change', tools: ['bash'], write: true };
  const h = profiled({ singleTaskBatch: [shell] });
  await h.adapter.applyStage(h.ctx, 'research');
  assert.equal((await h.child('shell')).model.length, 2);
  assert.deepEqual(h.adapter.status(h.ctx).authorPhysicalModels.sort(), ['basic', 'expert']);
  const lifecycle = h.bus.get('task:subagent:lifecycle');
  const worker = { parentToolCallId: 'shell', index: 0, id: 'shell-writer', sessionFile: '/local/shell-writer.jsonl' };
  lifecycle({ ...worker, status: 'started' });
  lifecycle({ ...worker, status: 'failed' });
  assert.deepEqual(h.adapter.status(h.ctx).workers, { active: 0, completed: 0, failed: 1, aborted: 0 });
  const review = await h.adapter.applyStage(h.ctx, 'review');
  assert.equal(review.status, 'blocked');
  assert.ok(review.rejected.some(item => item.reasons.some(reason => reason.includes('independent'))));
  const independent = profiled({ singleTaskBatch: [shell] });
  await independent.adapter.applyStage(independent.ctx, 'review');
  assert.equal((await independent.child('review')).block, true);
});

test('untrusted worker configuration fails closed before dispatch', () => {
  for (const item of [{ ...analysis, write: 'false' }, { ...analysis, tools: ['bash'] }, { ...analysis, tools: ['task'], write: true },
    { ...analysis, minContextTokens: 0 }, { ...lookup, requiredCapabilities: [null] }, { ...lookup, model: 'unknown' },
    { ...lookup, kind: 'plan' }, { ...lookup, fallback: true }]) {
    assert.throws(() => profiled({ workerProfiles: { Read: item } }), /workerProfiles/);
    assert.throws(() => profiled({ singleTaskBatch: [item] }), /singleTaskBatch/);
  }
  assert.throws(() => profiled({ workerProfiles: { Read: lookup }, singleTaskBatch: [analysis] }), /workerProfiles/);
  assert.throws(() => profiled({}, { name: 'economy', version: 2 }), /version/);
});

test('queued background items retain their exact profiles after tool_result, but cannot respawn or outlive the phase', async () => {
  const h = profiled({ workerProfiles: { Read: lookup, Fixed: { ...lookup, model: 'subscription/basic' } } });
  await h.adapter.applyStage(h.ctx, 'research');
  assert.equal(h.bind('conflict', [{ name: 'Fixed', model: 'subscription/expert' }]).block, true);
  assert.equal(h.bind('queue', [{ name: 'Read-one' }, { name: 'Read-two', model: 'subscription/expert' }]), undefined);
  h.events.get('tool_result')({ toolName: 'task', toolCallId: 'queue', details: { async: true } }, h.ctx);
  const event = { parentToolCallId: 'queue', index: 1, id: 'queued-worker' };
  const lifecycle = h.bus.get('task:subagent:lifecycle');
  assert.deepEqual((await h.child('queue', 1)).model, ['subscription/expert']);
  lifecycle({ ...event, status: 'started' });
  lifecycle({ ...event, status: 'completed' });
  assert.equal((await h.child('queue', 1)).block, true);
  await h.adapter.applyStage(h.ctx, 'implement');
  assert.equal((await h.child('queue', 0)).block, true);
  h.bind('ineligible', [{ name: 'Read', model: 'subscription/expert' }]);
  assert.equal((await h.child('ineligible')).block, true);
});

test('fresh headroom during a worker batch cannot widen the parent or any sibling chain', async () => {
  const snapshot = (remainingFraction, at) => ({ poolId: 'plan', source: 'omp:test', observedAt: new Date(at).toISOString(),
    windows: [{ id: 'strong', remainingFraction, modelIds: ['expert'] }, { id: 'other', remainingFraction: 1 }] });
  const h = profiled({ singleTaskBatch: [lookup, analysis] }, undefined, { quotas: [snapshot(0, instant - 1)] });
  const before = await h.adapter.applyStage(h.ctx, 'research');
  assert.deepEqual(before.admittedRouting.modelIds, ['subscription/basic']);
  h.setQuotas([snapshot(1, instant)]);
  for (const index of [0, 1]) {
    const child = await h.child('restored-pool', index);
    assert.deepEqual(child.model, ['subscription/basic']);
    assert.deepEqual(h.adapter.status(h.ctx).admittedRouting, before.admittedRouting);
  }
});

test('premature verify or reassessment does not cancel active siblings or publish a rejected route', async () => {
  const parent = profiled({ workerProfiles: { Read: lookup } }, undefined, { initialWork: 'quick' });
  await parent.adapter.applyStage(parent.ctx, 'implement');
  const prior = parent.adapter.status(parent.ctx);
  assert.equal(parent.bind('async-pair', [{ name: 'Read-one' }, { name: 'Read-two' }]), undefined);
  const lifecycle = parent.bus.get('task:subagent:lifecycle');
  const pair = [0, 1].map(index => ({ index, parentToolCallId: 'async-pair', id: 'bg-agent-' + index }));
  for (const event of pair) {
    await parent.child(event.parentToolCallId, event.index);
    lifecycle({ ...event, status: 'started' });
  }
  lifecycle({ ...pair[0], status: 'completed' });
  const denied = await parent.tools.get('flow_stage').execute('too-soon', {
    stage: 'verify', checks: ['node --test checks.mjs'],
  }, undefined, undefined, parent.ctx);
  assert.equal(denied.isError, true);
  assert.equal(denied.details.code, 'workers-pending');
  await parent.commands.get('flow-work').handler('feature', parent.ctx);
  const after = parent.adapter.status(parent.ctx);
  assert.equal(after.status, 'selected');
  assert.equal(after.stage, 'implement');
  assert.deepEqual(after.admittedRouting, prior.admittedRouting);
  assert.deepEqual(after.workAssessment, prior.workAssessment);
  assert.equal(parent.aborted(), 0);
  assert.deepEqual(after.workers, { active: 1, completed: 1, aborted: 0, failed: 0 });
  lifecycle({ ...pair[1], status: 'completed' });
  const next = await parent.adapter.applyStage(parent.ctx, 'verify', undefined, undefined, undefined, ['node --test checks.mjs']);
  assert.equal(next.status, 'selected');
  assert.equal(next.workers.completed, 2);
});

const stalledCommand = 'node --test checks.mjs';
function progressHost(options = {}) {
  let version = 'a';
  const h = host({ initialWork: 'quick', fingerprintInputs: async () => version.repeat(64), ...options });
  async function edit(next, isError = false) {
    await h.adapter.applyStage(h.ctx, 'implement');
    const event = { toolName: 'edit', toolCallId: crypto.randomUUID(), input: { path: 'example.mjs' } };
    const gate = await h.events.get('tool_call')(event, h.ctx);
    assert.ok(!gate?.block, gate?.reason);
    version = next;
    await h.events.get('tool_result')({ ...event, isError }, h.ctx);
  }
  async function fail(change, override = {}) {
    await declareChecks(h, [stalledCommand]);
    const event = { toolName: 'bash', toolCallId: crypto.randomUUID(), input: { command: stalledCommand } };
    const gate = await h.events.get('tool_call')(event, h.ctx);
    assert.ok(!gate?.block, gate?.reason);
    if (change) version = change;
    const failure = { ...event, isError: true, details: { wallTimeMs: 52, exitCode: 1, trace: { status: 1 } },
      content: [{ type: 'text', text: "TAP version 13\nnot ok 1 - case\n  ---\n  failureType: 'testCodeFailure'\n  code: 'ERR_ASSERTION'\n  ...\n1..1\n# tests 1\n# pass 0\n# fail 1\n# cancelled 0\n" }],
      ...override };
    await h.events.get('tool_result')(failure, h.ctx);
    return failure;
  }
  return { ...h, edit, fail, status: () => h.adapter.status(h.ctx) };
}

test('automatic escalation needs two confirmed failures and selects Strong once without a flow_stage request', async () => {
  const h = progressHost({ models: [model('writer', 'standard'), model('expert', 'strong')] });
  await h.edit('b');
  await h.fail();
  assert.equal(h.status().engineeringProgress.failures, 1);
  await h.fail();
  await h.edit('b');
  await h.fail();
  await h.edit('c', true);
  await h.fail();
  assert.equal(h.status().stage, 'verify');
  await h.edit('d');
  const failure = await h.fail();
  assert.equal(h.status().stage, 'escalate');
  assert.equal(h.ctx.models.current().id, 'expert');
  assert.ok(h.status().verification.pending.length);
  assert.equal(h.status().verification.ready, false);
  await h.events.get('tool_result')(failure, h.ctx);
  assert.equal(h.transitions.filter(t => t.stage === 'escalate').length, 1);
  assert.match(h.additionalContexts.at(-1), /"stage":"escalate"/);
});

test('automatic escalation survives a cold start and preserves the sole independent reviewer', async () => {
  const a = progressHost(twoModelWork());
  await a.edit('b');
  await a.fail();
  const b = progressHost({ ...twoModelWork(), entries: structuredClone(a.entries) });
  await b.edit('c');
  await b.fail();
  assert.equal(b.status().stage, 'escalate');
  assert.equal(b.status().engineeringProgress.required, true);
  assert.equal(b.status().status, 'blocked');
  assert.equal(b.transitions.at(-1).status, 'waiting');
  assert.deepEqual(b.status().admittedRouting.modelIds, []);
  assert.ok(!b.status().authorPhysicalModels.includes('reviewer'));
  assert.ok(b.aborted());
  await assert.rejects(b.adapter.applyStage(b.ctx, 'implement'), /required escalation/);
});

test('automatic escalation excludes stale checks, interrupted runs and superseded sessions', async () => {
  const h = progressHost();
  await h.edit('b');
  await h.fail('c');
  await h.fail(undefined, { details: { wallTimeMs: 12, exitCode: 1, timedOut: true } });
  await h.fail(undefined, { toolCallId: 'stale' });
  assert.equal(h.status().engineeringProgress, undefined);
  await h.fail();
  await verify(h, [stalledCommand]);
  await h.edit('d');
  await h.fail();
  assert.equal(h.status().engineeringProgress.failures, 1);
  await h.edit('e');
  h.runtimeState.projects['/project'].interruptionSignal = 'SIGINT';
  await h.fail();
  assert.ok(h.aborted());
  assert.equal(h.transitions.filter(t => t.stage === 'escalate').length, 0);
});

test('automatic escalation waits for exhausted Strong capacity and cannot silently use a cheaper fallback', async () => {
  const h = progressHost({ models: [model('writer', 'standard'), model('expert', 'strong')],
    quotas: [headroom('writer', 0.8), headroom('expert', 0)] });
  for (const version of ['b', 'c']) { await h.edit(version); await h.fail(); }
  assert.equal(h.status().stage, 'escalate');
  assert.equal(h.status().status, 'waiting');
  assert.equal(h.transitions.at(-1).quotaWait, true);
  assert.ok(h.status().engineeringProgress.required);
  assert.deepEqual(h.status().admittedRouting.modelIds, []);
});
