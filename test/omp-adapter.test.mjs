import test from 'node:test';
import assert from 'node:assert/strict';
import { registerFlowExtension } from '../src/omp-adapter.mjs';
import { validateConfig } from '../src/config.mjs';

const instant = Date.parse('2026-11-29T12:00:00Z');
const model = (id, tier, extra = {}) => ({
  id: `subscription/${id}`, provider: 'subscription', modelId: id, accountId: 'account', poolId: id,
  tier, capabilities: ['code', 'tools'], enabled: true, billing: 'subscription', physicalModel: id, ...extra,
});

function host(options = {}) {
  const configured = options.models ?? [model('cheap', 'economy'), model('worker', 'standard'), model('worker-2', 'standard'), model('strong', 'strong'), model('reviewer', 'strong')];
  const config = validateConfig({ schemaVersion: 1, models: configured, ...options.config });
  const runtimeState = options.runtimeState ?? { revision: 0, projects: {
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
  let sessionId = options.sessionId ?? 'session-1';
  let sessionFile = options.sessionFile ?? '/local/session.jsonl';
  let snapshot = { running: [], recent: [] };
  let idle = true;
  const bus = new Map();
  const scope = options.scope ?? {
    values: new Map(),
    getModelRole: name => options.roles?.[name],
  };
  const lookup = id => ({
    get: target => target.values.get(id)?.value ?? (id === 'retry.fallbackChains' ? {} : false),
    provenance: target => target.values.get(id)?.provenance ?? 'default',
    override: (target, value) => target.values.set(id, { value: structuredClone(value), provenance: 'runtime' }),
    clearOverride: target => target.values.delete(id),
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
    abort: () => { aborted++; order.push('abort'); }, waitForIdle: async () => {},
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
    zod: { object: value => ({ shape: value }), enum: value => ({ values: value }) },
    registerTool: tool => tools.set(tool.name, tool), registerCommand: (name, command) => commands.set(name, command),
    on: (name, handler) => events.set(name, handler),
    events: { on: (name, handler) => { bus.set(name, handler); return () => bus.delete(name); } },
    appendEntry: (customType, data) => { entries.push({ type: 'custom', customType, data: structuredClone(data) }); order.push('checkpoint'); },
    setModel: async value => {
      switched.push(value);
      await options.beforeModelChange?.(value);
      if (options.switchFailure) return false;
      current = value;
      return true;
    },
  };
  const adapter = registerFlowExtension(pi, {
    lookup, getSettingsScope: () => scope, now: () => clock,
    initialStage: options.initialStage ?? 'plan',
    connectOnly: options.connectOnly ?? false,
    drainTimeoutMs: options.drainTimeoutMs ?? 100,
    preflightTimeoutMs: options.preflightTimeoutMs ?? 10_000,
    loadConfig: async () => { configReads++; await options.beforeLoadConfig?.(); return config; },
    loadContext: async () => ({ root: '/project', active: activeId ? { id: activeId } : null,
      context: options.contextText ?? 'ACTIVE BACKLOG APPROACH',
      ...(options.taskSource ? { taskSource: options.taskSource } : {}),
    }),
    readUsage: async (_ctx, details) => {
      await options.beforeReadUsage?.(details);
      return { quotas: structuredClone(quotas), billingEvidence: structuredClone(billingEvidence), diagnostics: options.usageDiagnostics ?? (quotas.length ? [] : [{ code: 'usage-unknown' }]) };
    },
    lifecycle: {
      beforeStart: async () => { claims++; },
      afterStage: async (_ctx, details) => {
        transitions.push(details); order.push(details.status);
        runtimeState.revision++;
        Object.assign(runtimeState.projects['/project'], details);
      },
      beginStop: async (_ctx, details) => {
        const record = { ...details, status: 'stopping', stopIntent: details.targetStatus, drained: false };
        transitions.push(record); order.push('stopping');
        runtimeState.revision++;
        Object.assign(runtimeState.projects['/project'], record);
      },
      endStop: async (_ctx, details) => {
        const record = { ...details, status: details.targetStatus, drained: true };
        transitions.push(record); order.push(record.status);
        runtimeState.revision++;
        Object.assign(runtimeState.projects['/project'], record);
      },
      readState: async () => structuredClone(runtimeState),
      resume: async (_ctx, details) => {
        if (details.expectedRevision !== runtimeState.revision) throw new Error('State revision changed; inspect /flow-resume again.');
        if (runtimeState.projects['/project'].status === 'completed') throw new Error('Task is completed');
        if (runtimeState.projects['/project'].status === 'stopping') throw new Error('Stop has not drained');
        if (runtimeState.projects['/project'].status === 'needs_reconcile' && !details.reconciled) throw new Error('Requires --reconciled');
        runtimeState.revision++;
        Object.assign(runtimeState.projects['/project'], details, { status: 'running' });
      },
    },
  });
  return {
    config, ctx, pi, scope, lookup, events, commands, tools, entries, switched, notices, transitions, adapter, order, runtimeState, bus,
    setQuotas: value => { quotas = value; },
    setBillingEvidence: value => { billingEvidence = value; },
    setClock: value => { clock = value; },
    setActive: value => { activeId = value; },
    setSession: (id, file) => { sessionId = id; sessionFile = file; },
    setSnapshot: value => { snapshot = value; },
    setIdle: value => { idle = value; },
    claims: () => claims, aborted: () => aborted, configReads: () => configReads,
  };
}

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
  assert.deepEqual(a.lookup('retry.fallbackChains').get(a.scope), { 'subscription/worker:high': ['payg/unsafe'] });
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
  assert.match(prompt, /Keep the active approach and progress in \.ai-setup\/TASK\.md/);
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
  const h = host({ current: 'strong' });
  await h.adapter.applyStage(h.ctx, 'plan');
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

test('main inference and delegation require an active backlog item', async () => {
  const h = host({ noActive: true });
  await assert.rejects(h.adapter.applyStage(h.ctx, 'plan'), /No active task/);
  const spawn = await h.events.get('before_subagent_spawn')({}, h.ctx);
  assert.equal(spawn.block, true);
  assert.equal(h.switched.length, 0);
  assert.equal(h.claims(), 0);
});

test('connection discovery remains available with an empty profile while an unattached task cannot dispatch', async () => {
  const h = host({ noActive: true, models: [], taskSource: { kind: 'file', path: '.ai-setup/TASK.md' } });
  await h.commands.get('flow-catalog').handler('', h.ctx);
  assert.deepEqual(JSON.parse(h.notices.at(-1).message).models, []);
  assert.equal(h.configReads(), 0);
  assert.equal(h.claims(), 0);
  const result = await h.events.get('before_agent_start')({ systemPrompt: [] }, h.ctx);
  assert.match(result.systemPrompt.join('\n'), /No active task in \.ai-setup\/TASK\.md/);
  assert.ok(h.aborted() > 0);
  assert.equal(h.switched.length, 0);
  assert.equal(h.claims(), 0);
  const spawn = await h.events.get('before_subagent_spawn')({}, h.ctx);
  assert.equal(spawn.block, true);
  assert.match(spawn.reason, /\.ai-setup\/TASK\.md/);
  await h.commands.get('flow-resume').handler('', h.ctx);
  assert.match(h.notices.at(-1).message, /No active task in \.ai-setup\/TASK\.md/);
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

test('explicit finish releases ownership without starting the next task or automatically resuming', async () => {
  const h = host();
  await h.adapter.applyStage(h.ctx, 'implement');
  const calls = h.switched.length;
  await h.commands.get('flow-finish').handler('', h.ctx);
  assert.equal(h.transitions.at(-1).status, 'completed');
  assert.equal(h.adapter.status(h.ctx).status, 'completed');
  assert.equal(h.switched.length, calls);
  await h.commands.get('flow-resume').handler(`--revision ${h.runtimeState.revision}`, h.ctx);
  assert.match(h.notices.at(-1).message, /completed/);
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
  assert.deepEqual(h.lookup('retry.fallbackChains').get(h.scope), {});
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
  const parent = host();
  await parent.adapter.applyStage(parent.ctx, 'plan');
  const spawn = await parent.events.get('before_subagent_spawn')({ parentToolCallId: 'child-author-task', itemIndex: 0 }, parent.ctx);
  assert.equal(spawn.block, undefined);
  const childFile = '/local/plan-author-child.jsonl';
  const event = { id: 'plan-author-child', sessionFile: childFile, parentToolCallId: 'child-author-task', index: 0 };
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'started' });
  const child = host({ agent: { kind: 'sub', id: event.id }, sessionFile: childFile, current: 'strong', missingContract: true,
    runtimeState: parent.runtimeState, roles: { 'subagent:plan-author-child': 'subscription/strong' } });
  child.scope.values.set('retry.fallbackChains', { value: { 'subagent:plan-author-child': ['subscription/reviewer'] }, provenance: 'runtime' });
  await child.events.get('before_agent_start')({ systemPrompt: [], reason: 'prompt' }, child.ctx);
  assert.equal(child.events.get('tool_call')({ toolName: 'write' }, child.ctx)?.block, undefined);
  parent.bus.get('task:subagent:lifecycle')({ ...event, status: 'completed' });
  await child.events.get('session_shutdown')({}, child.ctx);
  assert.ok(parent.entries.at(-1).data.authors.includes('strong'));
  const review = await parent.adapter.applyStage(parent.ctx, 'review');
  assert.equal(review.selected, 'subscription/reviewer');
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
