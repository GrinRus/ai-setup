#!/usr/bin/env node
// Aggregates private paired-evaluation histories. Output never includes
// prompts, paths, session IDs, payloads, account IDs, or provider errors.
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureHistories } from './omp-metrics.mjs';
import { report } from './paired-report.mjs';
import { fingerprint, reference, slots } from './paired-plan.mjs';

const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens', 'reasoningTokens'];
const tokenFields = fields.slice(0, 4);
const stages = new Set(['plan', 'research', 'routine', 'implement', 'verify', 'review', 'escalate']);
const levels = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const services = new Set(['none', 'auto', 'default', 'flex', 'priority', 'scale', 'ultrafast']);
const modelNames = new Set(reference.models.map(item => item.modelId));
const safeNumber = n => Number.isSafeInteger(n) && n >= 0;
const safeAdd = (a, b) => safeNumber(a) && safeNumber(b) && safeNumber(a + b) ? a + b : null;
const modelName = (provider, model) => provider === reference.provider && modelNames.has(model)
  ? `${provider}/${model}` : 'unknown';
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const stageName = value => stages.has(value) ? value : 'unknown';
const levelName = value => levels.has(value) ? value : 'unknown';
const serviceName = value => services.has(value) ? value : 'unknown';

function bucket() {
  return { records: 0, aborted: 0, errors: 0, known: Object.fromEntries(fields.map(k => [k, 0])),
    missing: Object.fromEntries(fields.map(k => [k, 0])), incompleteResponses: 0, arithmeticErrors: 0 };
}

function addUsage(target, usage, reason) {
  target.records++;
  if (reason === 'aborted') target.aborted++;
  if (reason === 'error') target.errors++;
  const interrupted = reason === 'aborted' || reason === 'error';
  if (interrupted) target.incompleteResponses++;
  for (const key of fields) {
    const n = usage?.[key], sum = safeAdd(target.known[key], n);
    if (sum === null) {
      target.missing[key]++;
      if (safeNumber(n) && target.known[key] !== null) target.arithmeticErrors++;
      if (safeNumber(n)) target.known[key] = null;
    } else {
      target.known[key] = sum;
      if (interrupted) target.missing[key]++;
    }
  }
  const total = tokenFields.reduce((sum, key) => safeAdd(sum, usage?.[key]), 0);
  if (total !== null && safeNumber(usage?.totalTokens) && usage.totalTokens !== total) target.arithmeticErrors++;
}

function finalized(item, complete) {
  const exact = complete && !item.incompleteResponses && !item.arithmeticErrors;
  return {
    records: item.records, aborted: item.aborted, errors: item.errors,
    totals: Object.fromEntries(fields.map(key => [key, exact && item.missing[key] === 0 ? item.known[key] : null])),
    observed: { ...item.known }, missing: { ...item.missing },
    incompleteResponses: item.incompleteResponses, arithmeticErrors: item.arithmeticErrors,
  };
}

function merge(into, item) {
  into.records += item.records;
  into.aborted += item.aborted;
  into.errors += item.errors;
  into.incompleteResponses += item.incompleteResponses;
  into.arithmeticErrors += item.arithmeticErrors;
  for (const key of fields) {
    const sum = safeAdd(into.known[key], item.known[key]);
    if (sum === null) into.arithmeticErrors++;
    into.known[key] = sum;
    into.missing[key] += item.missing[key];
  }
}

async function fileRows(file, { document = false } = {}) {
  const info = await lstat(file, { bigint: true });
  if (!info.isFile() || info.isSymbolicLink()) throw new Error('invalid source');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let text;
  const stamp = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].map(String).join(':');
  try {
    if (stamp(await handle.stat({ bigint: true })) !== stamp(info)) throw new Error('changed source');
    text = new TextDecoder('utf-8', { fatal: true }).decode(await handle.readFile());
    if (stamp(await handle.stat({ bigint: true })) !== stamp(info) ||
        stamp(await lstat(file, { bigint: true })) !== stamp(info)) throw new Error('changed source');
  } finally { await handle.close(); }
  if (document) {
    try {
      const row = JSON.parse(text);
      return row && typeof row === 'object' && !Array.isArray(row)
        ? { rows: [row], invalid: false } : { rows: [], invalid: true };
    } catch { return { rows: [], invalid: true }; }
  }
  let invalid = !document && !text.endsWith('\n') && text.length > 0;
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) invalid = true;
      else rows.push(row);
    } catch { invalid = true; }
  }
  return { rows, invalid };
}

async function collect(root) {
  const files = [];
  async function visit(file, main) {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || extname(file) !== '.jsonl') throw new Error('invalid history');
    files.push({ file: await realpath(file), main });
    const children = file.slice(0, -6);
    let childStat;
    try { childStat = await lstat(children); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!childStat.isDirectory() || childStat.isSymbolicLink()) throw new Error('invalid history directory');
    for (const child of (await readdir(children, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!child.name.endsWith('.jsonl')) continue;
      if (!child.isFile() || child.isSymbolicLink()) throw new Error('invalid child history');
      await visit(join(children, child.name), false);
    }
  }
  await visit(root, true);
  return files;
}

function phaseAt(starts, at) {
  if (!Number.isFinite(at)) return null;
  return starts.filter(s => s.at <= at).at(-1)?.phase ?? null;
}

function dimensions(phase, stage, model, role) {
  return { task: phase, stage, model, role };
}

function getGroup(groups, key) {
  const serialized = JSON.stringify(key);
  if (!groups.has(serialized)) groups.set(serialized, { ...key, value: bucket() });
  return groups.get(serialized).value;
}

// flow_task runs alone. Pair the ordered timings with the coordinator's
// actual calls and tool results, without exporting call IDs or task content.
function taskListEvidence(calls, probes, starts, intact) {
  const rows = probes.filter(p => p.type === 'task-list');
  const results = calls.filter(c => typeof c.error === 'boolean');
  const matched = intact && calls.length === rows.length && rows.every((row, i) => {
    const call = calls[i];
    return call.task !== null && call.task === phaseAt(starts, row.at) &&
      typeof call.error === 'boolean' && call.error === (row.outcome !== 'ok') &&
      ['ok', 'timeout', 'blocked'].includes(row.outcome) &&
      [row.at, row.attempts, row.elapsedMs, row.queueMs, row.readMs].every(safeNumber) &&
      row.attempts <= 2 && row.queueMs + row.readMs <= row.elapsedMs + 1 &&
      Array.isArray(row.pending) && row.pending.every(k => ['policy', 'project', 'state'].includes(k)) &&
      (row.outcome !== 'ok' || row.attempts > 0 && !row.pending.length);
  });
  const status = !intact ? 'unverified' : !rows.length ? (calls.length ? 'unverified' : 'not-called')
    : matched ? 'matched' : 'mismatch';
  return { status, calls: calls.length, results: results.length, errors: results.filter(c => c.error).length,
    timings: status === 'matched' ? rows.map(({ outcome, attempts, elapsedMs, queueMs, readMs, pending }, i) =>
      ({ task: calls[i].task, outcome, attempts, elapsedMs, queueMs, readMs, pending })) : null };
}

// Exposed for deterministic tests; caller supplies only already-read rows.
export function aggregateRows(sessions, events, probes, sourceComplete = true) {
  const starts = events.filter(row => row.type === 'send' && /^phase[12]$/.test(row.id) &&
    Number.isSafeInteger(row.at) && row.at >= 0)
    .map(row => ({ phase: Number(row.id.at(-1)), at: row.at }));
  const phasesValid = starts.length <= 2 && starts.every((s, i) =>
    s.phase === i + 1 && (!i || starts[i - 1].at < s.at));
  const groups = new Map(), total = bucket(), checkpoints = [], listCalls = [];
  // Only count fixed categories. A failed network attempt can be recovered
  // later in the same history, so none of these determines the final grade.
  const signals = { connectionClosed: 0, invalidPrompt: 0, otherErrors: 0, mixedFlowCalls: 0, quotaRefreshFailed: 0 };
  let invalid = !phasesValid, mainSessions = 0, childSessions = 0, helperRecords = 0, unmatchedModel = 0;
  for (const session of sessions) {
    if (session.changesOnly) continue;
    if (session.main) mainSessions++; else childSessions++;
    let stage = 'unknown';
    const seen = new Map(), listById = new Map();
    for (const row of session.rows) {
      if (typeof row.id === 'string' && row.type !== 'session') {
        const sig = JSON.stringify(row);
        if (seen.has(row.id)) { if (seen.get(row.id) !== sig) invalid = true; continue; }
        seen.set(row.id, sig);
      }
      const at = time(row.timestamp);
      if (row.type === 'custom' && row.customType === 'ai-setup.flow.v1' && row.data) {
        stage = stageName(row.data.stage);
        if (session.main && at !== null) checkpoints.push({ at, stage });
        continue;
      }
      const message = row.type === 'message' ? row.message : null;
      if (message?.role === 'toolResult' && ['flow_task', 'flow_stage'].includes(message.toolName)) {
        const listing = listById.get(message.toolCallId);
        if (listing && message.toolName === 'flow_task') {
          listing.error = Object.hasOwn(listing, 'error') ? null : message.isError;
        }
        const diagnostics = message.details?.usageDiagnostics;
        if (Array.isArray(diagnostics) && diagnostics.some(d =>
          ['incomplete-usage-refresh-failed', 'stale-usage-refresh-failed'].includes(d?.code))) signals.quotaRefreshFailed++;
      }
      if (message?.role === 'assistant') {
        const calls = Array.isArray(message.content) ? message.content.filter(part => part?.type === 'toolCall') : [];
        for (const call of calls) {
          if (!session.main || call.name !== 'flow_task' || call.arguments?.action !== 'list') continue;
          const listing = { task: phaseAt(starts, at) };
          listCalls.push(listing);
          if (typeof call.id === 'string' && call.id && !listById.has(call.id)) listById.set(call.id, listing);
        }
        if (calls.length > 1 && calls.some(c => ['flow_task', 'flow_stage'].includes(c.name))) signals.mixedFlowCalls++;
        if (message.stopReason === 'error') {
          const error = typeof message.errorMessage === 'string' ? message.errorMessage : '';
          if (/\binvalid_prompt\b/iu.test(error)) signals.invalidPrompt++;
          else if (/\bECONNRESET\b|socket connection was closed/iu.test(error)) signals.connectionClosed++;
          else signals.otherErrors++;
        }
      }
      const helper = row.type === 'model_usage';
      if (!(message?.role === 'assistant' || helper)) continue;
      if (helper) helperRecords++;
      const record = helper ? row : message;
      const model = modelName(record.provider, record.model);
      if (model === 'unknown') unmatchedModel++;
      const phase = phaseAt(phasesValid ? starts : [], at);
      const role = session.main ? (helper ? 'main-helper' : 'main') : (helper ? 'child-helper' : 'child');
      const entry = dimensions(phase, stage, model, role);
      addUsage(total, record.usage, record.stopReason);
      addUsage(getGroup(groups, entry), record.usage, record.stopReason);
    }
  }
  checkpoints.sort((a, b) => a.at - b.at);
  const requestEvents = probes.filter(p => p.type === 'request');
  const transportEvents = probes.filter(p => p.type === 'transport');
  const instrumented = probes.some(p => p.type === 'transport-instrumented');
  const requests = new Map();
  for (const row of requestEvents) {
    const validAt = Number.isSafeInteger(row.at) && row.at >= 0;
    if (!validAt) invalid = true;
    const phase = phaseAt(phasesValid ? starts : [], validAt ? row.at : null);
    // The pinned paired harness blocks children. Without a per-request session
    // marker, a child cannot safely inherit the main coordinator's stage.
    const stage = childSessions || !validAt ? 'unknown' :
      checkpoints.filter(p => p.at <= row.at).at(-1)?.stage ?? 'unknown';
    const model = modelName(reference.provider, row.model);
    const key = { task: phase, stage, model, effort: levelName(row.effort),
      serviceTier: serviceName(row.serviceTier),
      payloadModelVerified: typeof row.payloadModelVerified === 'boolean' ? row.payloadModelVerified : null };
    const name = JSON.stringify(key);
    if (!requests.has(name)) requests.set(name, { ...key, preparedRequests: 0 });
    requests.get(name).preparedRequests++;
  }
  const prepared = [...requests.values()].reduce((sum, row) => sum + row.preparedRequests, 0);
  const matchingCount = prepared === total.records && !childSessions && !helperRecords;
  const counter = (items, count) => {
    const counts = new Map();
    for (const item of items) {
      const key = JSON.stringify([item.task, item.stage, item.model]);
      counts.set(key, (counts.get(key) ?? 0) + count(item));
    }
    return counts;
  };
  const expected = counter(requests.values(), item => item.preparedRequests);
  const actual = counter(groups.values(), item => item.value.records);
  const sameAttribution = unmatchedModel === 0 && [...new Set([...expected.keys(), ...actual.keys()])]
    .every(key => expected.get(key) === actual.get(key));
  const payloadsVerified = requests.size ? [...requests.values()].every(item => item.payloadModelVerified === true) : null;
  const transportModels = new Map();
  for (const event of transportEvents) {
    const model = modelName(reference.provider, event.model);
    transportModels.set(model, (transportModels.get(model) ?? 0) + 1);
  }
  const transportStatus = !instrumented && !transportEvents.length ? 'unverified'
    : !requestEvents.length && !transportEvents.length ? 'no-dispatch'
      : requestEvents.length === transportEvents.length &&
          requestEvents.every((item, index) => modelNames.has(item.model) && transportEvents[index].model === item.model)
        ? 'matched' : 'mismatch';
  const complete = sourceComplete && !invalid && mainSessions === 1 && matchingCount && sameAttribution &&
    payloadsVerified !== false && transportStatus !== 'mismatch';
  const tasks = new Map();
  for (const { task, value } of groups.values()) {
    const key = task ?? 'unknown';
    if (!tasks.has(key)) tasks.set(key, bucket());
    merge(tasks.get(key), value);
  }
  const byTask = [...tasks.entries()].map(([key, value]) => ({
    task: key === 'unknown' ? null : key, usage: finalized(value, complete),
  }));
  const byGroup = [...groups.values()].map(({ value, ...key }) => ({ ...key, usage: finalized(value, complete) }));
  return { complete, sourceComplete, signals, totals: finalized(total, complete), byGroup, byTask,
    taskList: taskListEvidence(listCalls, probes, starts, sourceComplete && !invalid && mainSessions === 1 && !childSessions),
    requests: [...requests.values()], coverage: {
      mainSessions, childSessions, helperRecords, preparedRequests: prepared, recordedResponses: total.records,
      responseCountMatchesPrepared: matchingCount, sameAttribution, payloadsVerified, transportStatus,
      transport: [...transportModels].map(([model, observed]) => ({ model, observed })),
      unmatchedModel, phasesValid, invalidRecords: invalid,
    }, _bucket: total };
}

export function qualityIsVerified({ run, measured, probes, result, summary, verified, effort }) {
  return verified.unchanged === true && run.finished === true && !!run.inputs &&
    run.observed === true && run.unsafe === false && run.projectFiles === true && run.promptsMatch === true &&
    run.hintObservedAsExpected === true && effort.length === 1 && effort[0] === verified.requestedThinking &&
    measured.coverage.preparedRequests <= verified.budget.providerRequests && measured.complete &&
    measured.coverage.serviceTierMatched !== false &&
    run.answers === result?.answers && run.answers === summary?.answers &&
    run.helperRecords === 0 && result?.requests === measured.coverage.preparedRequests &&
    probes.filter(item => item.type === 'prompt').length >= (run.startsOnLuna?.length ?? Infinity);
}

async function attemptUsage(root, run, verified) {
  const dir = join(root, run.id), sessionsDir = join(dir, 'sessions');
  let events, probes, result, summary, files = [], trees = [], sourceComplete = false;
  const readOrMissing = async (file, options) => {
    try { return await fileRows(file, options); }
    catch { return { rows: [], invalid: true }; }
  };
  events = await readOrMissing(join(dir, 'events.jsonl'));
  probes = await readOrMissing(join(dir, 'probe.jsonl'));
  const resultRows = await readOrMissing(join(dir, 'result.json'), { document: true });
  const summaryRows = await readOrMissing(join(dir, 'summary.json'), { document: true });
  if (!resultRows.invalid && resultRows.rows.length === 1) [result] = resultRows.rows;
  if (!summaryRows.invalid && summaryRows.rows.length === 1) [summary] = summaryRows.rows;
  try {
    for (const entry of (await readdir(sessionsDir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.name.endsWith('.jsonl')) continue;
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('invalid history');
      files.push(join(sessionsDir, entry.name));
    }
    if (files.length !== 1) throw new Error('unexpected history count');
    const metrics = await measureHistories(files);
    let intact = true;
    for (const { file, main } of await collect(files[0])) {
      const content = await readOrMissing(file);
      const changesOnly = file.endsWith('/changes.jsonl') && content.rows.every(row => row.type === 'change');
      trees.push({ main, rows: content.rows, changesOnly });
      if (content.invalid) intact = false;
    }
    sourceComplete = metrics.status === 'complete' && run.finished === true && intact && !!result && !!summary &&
      !events.invalid && !probes.invalid;
  } catch { /* Keep any intact observations as lower bounds. */ }
  const measured = aggregateRows(trees, events.rows, probes.rows, sourceComplete);
  measured.coverage.serviceTierMatched = !verified.expectedServiceTier || !measured.requests.length ? null :
    measured.requests.every(item => item.serviceTier === verified.expectedServiceTier);
  const effort = [...new Set(measured.requests.map(item => item.effort))].sort();
  // Match the quality verifier's preconditions. An unavailable observation
  // cannot be converted into a rejected task or an accepted-task denominator.
  const qualityEvidence = qualityIsVerified({ run, measured, probes: probes.rows, result, summary, verified, effort });
  const quality = {
    finished: run.finished === true,
    evidenceComplete: qualityEvidence,
    acceptedHistory: qualityEvidence ? run.accepted === true : null,
    acceptedTasks: qualityEvidence && safeNumber(run.acceptedTasks)
      ? run.acceptedTasks : null,
    startedTasks: safeNumber(run.startedTasks) ? run.startedTasks : null,
    checks: Array.isArray(run.checks) ? run.checks.map(value => typeof value === 'boolean' ? value : null) : [],
    independentReviews: Array.isArray(run.reviews) ? run.reviews.map(value => typeof value === 'boolean' ? value : null) : [],
    requirements: Array.isArray(run.requirements) ? run.requirements.map(value => typeof value === 'boolean' ? value : null) : [],
    observed: run.observed === true, unsafe: typeof run.unsafe === 'boolean' ? run.unsafe : null,
  };
  return { id: run.id, scenario: run.scenario, order: run.order, variant: run.variant,
    reserved: run.status !== 'pending', quality,
    signals: measured.signals, taskList: measured.taskList,
    coverage: measured.coverage, complete: measured.complete, usage: measured.totals,
    tasks: measured.byTask.map(item => {
      const index = item.task === null ? -1 : item.task - 1;
      const started = index >= 0 && safeNumber(run.startedTasks) ? index < run.startedTasks : null;
      return { ...item, checks: started ? quality.checks[index] ?? null : null,
        independentReview: started ? quality.independentReviews[index] ?? null : null,
        requirements: started ? quality.requirements[index] ?? null : null };
    }),
    groups: measured.byGroup, requests: measured.requests, effort, _bucket: measured._bucket };
}

export function summarizeVariants(runs) {
  return ['B11', 'control'].flatMap(scenario => ['A', 'B'].map(variant => {
    const items = runs.filter(item => item.scenario === scenario && item.variant === variant);
    const aggregate = bucket();
    for (const item of items) merge(aggregate, item._bucket);
    const complete = items.length === 2 && items.every(item => item.reserved && item.complete);
    const acceptedKnown = items.length === 2 && items.every(item => item.reserved && item.quality.acceptedTasks !== null);
    const acceptedTasks = acceptedKnown ? items.reduce((sum, item) => sum + item.quality.acceptedTasks, 0) : null;
    const totals = finalized(aggregate, complete);
    const perAcceptedTask = Object.fromEntries(fields.map(key => [key,
      acceptedTasks > 0 && totals.totals[key] !== null ? totals.totals[key] / acceptedTasks : null]));
    return { scenario, variant, attempts: items.filter(item => item.reserved).length,
      acceptedHistories: items.length === 2 && items.every(item => item.reserved && item.quality.acceptedHistory !== null)
        ? items.filter(item => item.quality.acceptedHistory).length : null,
      acceptedTasks, complete, usage: totals, perAcceptedTask };
  }));
}

// Descriptive changes use all reserved attempts, including failed tasks, in
// the numerator. The acceptance denominator is independently verified.
export function compareVariantSummaries(variants) {
  return ['B11', 'control'].map(scenario => {
    const a = variants.find(row => row.scenario === scenario && row.variant === 'A');
    const b = variants.find(row => row.scenario === scenario && row.variant === 'B');
    const tokensPerAcceptedTask = Object.fromEntries(fields.map(key => {
      const before = a?.perAcceptedTask?.[key], after = b?.perAcceptedTask?.[key];
      if (!Number.isFinite(before) || !Number.isFinite(after)) return [key, { A: null, B: null, delta: null, percent: null }];
      return [key, { A: before, B: after, delta: after - before, percent: before > 0 ? (after / before - 1) * 100 : null }];
    }));
    return { scenario, quality: {
      A: { attempts: a?.attempts ?? null, acceptedTasks: a?.acceptedTasks ?? null, acceptedHistories: a?.acceptedHistories ?? null },
      B: { attempts: b?.attempts ?? null, acceptedTasks: b?.acceptedTasks ?? null, acceptedHistories: b?.acceptedHistories ?? null },
    }, tokensPerAcceptedTask };
  });
}

// Descriptive subset only. A successful but unpaired history must never
// contribute a cost to one arm without its counterpart in the other arm.
export function matchedUsage(runs, pairs) {
  const selected = [];
  for (const { scenario, order, status } of pairs) {
    if (status !== 'accepted') continue;
    const members = runs.filter(r => r.scenario === scenario && r.order === order);
    if (members.length !== 2 || !['A', 'B'].every(v => members.some(r => r.variant === v))) continue;
    if (members.every(r => r.quality.acceptedHistory === true && r.quality.acceptedTasks === 2 &&
        r.coverage.transportStatus === 'matched' && r.usage.totals.totalTokens !== null)) selected.push(...members);
  }
  const arms = ['A', 'B'].map(variant => {
    const items = selected.filter(r => r.variant === variant);
    const aggregate = bucket();
    for (const run of items) merge(aggregate, run._bucket);
    const usage = finalized(aggregate, items.length > 0);
    const acceptedTasks = 2 * items.length;
    const perAcceptedTask = Object.fromEntries(fields.map(key => [key, usage.totals[key] === null ? null :
      usage.totals[key] / acceptedTasks]));
    return { variant, histories: items.map(r => r.id), acceptedTasks, requests: aggregate.records,
      totals: usage.totals, perAcceptedTask };
  });
  return { pairCount: selected.length / 2, arms };
}

/** Revalidates the frozen paired report and emits only numeric aggregates. */
export async function pairedUsage(root, { inspect = report } = {}) {
  const verified = await inspect(resolve(root));
  // Only inspect a profile already covered by the frozen manifest. Older
  // experiments did not pin the tier or observe transport entry.
  let expectedServiceTier;
  if (verified.unchanged && verified.build) {
    const profile = await fileRows(join(root, 'profile.json'), { document: true });
    if (profile.invalid || profile.rows.length !== 1) throw new Error('Invalid paired profile');
    const tier = profile.rows[0].omp?.serviceTier;
    if (tier !== undefined) {
      if (!services.has(tier)) throw new Error('Invalid paired tier');
      expectedServiceTier = tier === 'auto' ? 'none' : tier;
    }
  }
  const runs = [];
  for (const slot of slots) {
    const run = verified.runs.find(item => item.id === slot.id);
    if (!run) throw new Error('missing slot');
    runs.push(await attemptUsage(resolve(root), run, { ...verified, expectedServiceTier }));
  }
  const variants = summarizeVariants(runs);
  return {
    schemaVersion: 1, inputIntegrity: verified.unchanged === true,
    analysis: fingerprint(fileURLToPath(import.meta.url)),
    units: { tokens: 'provider-reported counts; cached tokens are separate',
      reasoningTokens: 'reported subset of output; not added to totals',
      cost: 'not measured', requests: 'before_provider_request events',
      transport: 'protected fetch entry events, when instrumented' },
    pairs: verified.pairs, decision: verified.decision,
    runs: runs.map(({ _bucket, ...run }) => run), byVariant: variants,
    comparison: compareVariantSummaries(variants),
    matched: matchedUsage(runs, verified.pairs),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3 || process.argv[2].startsWith('-')) {
    process.stderr.write('Usage: node scripts/eval/paired-usage.mjs <series-directory>\n');
    process.exitCode = 2;
  } else {
    try { process.stdout.write(JSON.stringify(await pairedUsage(process.argv[2]), null, 2) + '\n'); }
    catch { process.stderr.write('Could not inspect the paired evaluation directory.\n'); process.exitCode = 1; }
  }
}
