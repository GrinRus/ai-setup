import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Output contains only aggregates and pseudonymous task ordinals. Never
// return input paths, session IDs, prompts, tool contents or provider errors.
const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const COUNTS = [
  'answers', 'emptyResponses', 'unknownResponses', 'assistantRecords',
  'helperRecords', 'helperAnswers', 'unknownHelperResponses', 'toolCalls', 'controls', 'blocked',
  'waiting', 'quickDenials', 'quickDenialsAfterPriorFinish', 'unresolvedControls',
  'unknownControlOutcomes', 'unknownQuickDenials', 'aborted', 'errors',
  'escalationCalls', 'returnsToImplementAfterReview', 'pairedWaits', 'openWaits',
  'invalidWaitTimes', 'finishCheckpoints', 'ambiguousTaskEvents',
];
const STAGES = new Set(['plan', 'research', 'routine', 'implement', 'verify', 'review', 'escalate']);
const PROFILES = new Set(['quick', 'feature', 'investigate', 'design', 'high-risk']);
const CONTROLS = new Set(['flow_task', 'flow_stage']);
const INCIDENTS = ['cancellation', 'quota', 'authentication', 'runnerFailure', 'policyBlocked', 'engineeringStall'];
const DOWNGRADE_ERROR = 'A model cannot lower declared task complexity or risk.';
const safeName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(value) ? value : null;
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;

function bucket() {
  return {
    counts: Object.fromEntries(COUNTS.map(key => [key, 0])),
    knownUsage: Object.fromEntries(TOKEN_FIELDS.map(key => [key, 0])),
    missingUsage: Object.fromEntries(TOKEN_FIELDS.map(key => [key, 0])),
    knownDurationMs: 0, missingDurations: 0, pairedWaitMs: 0,
  };
}

function merge(target, source) {
  for (const key of COUNTS) target.counts[key] += source.counts[key];
  for (const key of TOKEN_FIELDS) {
    target.missingUsage[key] += source.missingUsage[key];
    if (Number.isSafeInteger(target.knownUsage[key] + source.knownUsage[key])) {
      target.knownUsage[key] += source.knownUsage[key];
    } else target.missingUsage[key]++;
  }
  target.knownDurationMs += source.knownDurationMs;
  target.missingDurations += source.missingDurations;
  target.pairedWaitMs += source.pairedWaitMs;
}

function finalized(value, sourceComplete = true) {
  const c = value.counts;
  const controlComplete = sourceComplete && !c.unresolvedControls && !c.unknownControlOutcomes;
  return {
    ...c,
    answers: sourceComplete && !c.unknownResponses ? c.answers : null,
    helperAnswers: sourceComplete && !c.unknownHelperResponses ? c.helperAnswers : null,
    controls: sourceComplete ? c.controls : null,
    blocked: controlComplete ? c.blocked : null,
    waiting: controlComplete ? c.waiting : null,
    quickDenials: controlComplete && !c.unknownQuickDenials ? c.quickDenials : null,
    quickDenialsAfterPriorFinish: controlComplete && !c.unknownQuickDenials ? c.quickDenialsAfterPriorFinish : null,
    ...Object.fromEntries(TOKEN_FIELDS.map(key => [
      key, sourceComplete && !value.missingUsage[key] ? value.knownUsage[key] : null,
    ])),
    responseDurationMs: sourceComplete && !value.missingDurations ? value.knownDurationMs : null,
    pairedWaitMs: value.pairedWaitMs,
  };
}

function quality(value) {
  return {
    knownCounts: { ...value.counts },
    knownUsage: { ...value.knownUsage }, missingUsage: { ...value.missingUsage },
    knownDurationMs: value.knownDurationMs, missingDurations: value.missingDurations,
    unresolvedControls: value.counts.unresolvedControls,
    unknownControlOutcomes: value.counts.unknownControlOutcomes,
    unknownQuickDenials: value.counts.unknownQuickDenials,
    unknownResponses: value.counts.unknownResponses, unknownHelperResponses: value.counts.unknownHelperResponses,
    openWaits: value.counts.openWaits, invalidWaitTimes: value.counts.invalidWaitTimes,
  };
}

function increment(targets, key, amount = 1) {
  for (const target of new Set(targets)) target.counts[key] += amount;
}

function usage(targets, record) {
  for (const key of TOKEN_FIELDS) {
    const value = record?.[key];
    for (const target of new Set(targets)) {
      if (nonnegativeInteger(value) && Number.isSafeInteger(target.knownUsage[key] + value)) target.knownUsage[key] += value;
      else target.missingUsage[key]++;
    }
  }
}

function duration(targets, value) {
  for (const target of new Set(targets)) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) target.knownDurationMs += value;
    else target.missingDurations++;
  }
}

function model(record) {
  const provider = safeName(record?.provider);
  const physical = safeName(record?.model);
  return provider && physical ? `${provider}/${physical}` : 'unknown';
}

function modelChange(value) {
  if (typeof value !== 'string') return 'unknown';
  const parts = value.split('/');
  return parts.length === 2 && parts.every(safeName) ? value : 'unknown';
}

function getBucket(map, key) {
  if (!map.has(key)) map.set(key, bucket());
  return map.get(key);
}

function serializedMap(map, sourceComplete) {
  return [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({ key, totals: finalized(value, sourceComplete), completeness: quality(value) }));
}

// Only descend into a session's adjacent child directory. Never follow links
// supplied in parentSession and never open arbitrary session paths from data.
async function collectFiles(root) {
  const found = [];
  async function visit(file, main) {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || path.extname(file) !== '.jsonl') throw new Error('invalid-file');
    found.push({ file: await realpath(file), main });
    const directory = file.slice(0, -'.jsonl'.length);
    let dirStat;
    try { dirStat = await lstat(directory); } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('invalid-child-directory');
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (path.extname(entry.name) !== '.jsonl') continue;
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('invalid-child-file');
      await visit(path.join(directory, entry.name), false);
    }
  }
  await visit(root, true);
  return found;
}

async function readSession(file, main) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let text;
  try {
    if (!(await handle.stat()).isFile()) throw new Error('invalid-file');
    text = await handle.readFile('utf8');
  } finally { await handle.close(); }
  const rows = [];
  let malformed = 0;
  const ids = new Map();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { malformed++; continue; }
    if (!row || typeof row !== 'object' || Array.isArray(row)) { malformed++; continue; }
    if (typeof row.id === 'string' && row.type !== 'session') {
      const signature = JSON.stringify(row);
      if (ids.has(row.id)) {
        if (ids.get(row.id) !== signature) malformed++;
        continue;
      }
      ids.set(row.id, signature);
    }
    rows.push(row);
  }
  if (!main && path.basename(file) === 'changes.jsonl' && rows.every(row => row.type === 'change')) {
    return { file, changesOnly: true, malformed };
  }
  const headers = rows.filter(row => row.type === 'session');
  if (headers.length !== 1 || typeof headers[0].id !== 'string' || !headers[0].id ||
      (main && headers[0].parentSession) || (!main && typeof headers[0].parentSession !== 'string') ||
      rows.slice(0, rows.indexOf(headers[0])).some(row => ['message', 'model_usage', 'custom'].includes(row.type))) {
    return { file, invalid: true, malformed };
  }
  return { file, main, rows, header: headers[0], malformed };
}

function validAncestry(sessions, root) {
  const byPath = new Map(sessions.filter(s => !s.changesOnly && !s.invalid).map(s => [s.file, s]));
  for (const session of byPath.values()) {
    const visited = new Set();
    let item = session;
    while (item.file !== root) {
      if (visited.has(item.file) || typeof item.header.parentSession !== 'string') return false;
      visited.add(item.file);
      const parent = path.resolve(path.dirname(item.file), item.header.parentSession);
      item = byPath.get(parent);
      if (!item) return false;
    }
  }
  return true;
}

function resultText(message) {
  const values = [];
  if (typeof message?.details?.reason === 'string') values.push(message.details.reason);
  if (Array.isArray(message?.content)) for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string') values.push(block.text);
  }
  return values;
}

function inspectTree(sessions, complete) {
  const all = bucket(), unattributed = bucket();
  const roleBuckets = new Map(), modelBuckets = new Map(), stageBuckets = new Map(), modelPairs = new Map(), profiles = new Map();
  const taskMap = new Map(), tasks = [], completedIds = new Set(), ambiguousIds = new Set();
  let malformed = 0, collisions = 0;
  let minTime = Infinity, maxTime = -Infinity;

  function task(raw) {
    if (typeof raw !== 'string' || !raw) return unattributed;
    if (ambiguousIds.has(raw)) return unattributed;
    if (!taskMap.has(raw)) {
      const record = { ordinal: tasks.length + 1, metrics: bucket(), evidence: null };
      taskMap.set(raw, record);
      tasks.push(record);
    }
    return taskMap.get(raw).metrics;
  }

  for (const session of sessions) {
    malformed += session.malformed;
    if (session.changesOnly || session.invalid) continue;
    let taskId = null, stage = 'unknown', selectedModel = 'unknown';
    let finishPending = null, completionReady = null, priorFinish = false;
    const calls = new Map(), waiting = new Map();
    const common = (whichTask, whichRole, whichStage, whichModel, whichSelected) => [
      all, task(whichTask), getBucket(roleBuckets, whichRole), getBucket(stageBuckets, whichStage),
      getBucket(modelBuckets, whichModel), getBucket(modelPairs, `${whichSelected} → ${whichModel}`),
    ];
    for (const row of session.rows) {
      const at = timestamp(row.timestamp);
      if (at !== null) { minTime = Math.min(minTime, at); maxTime = Math.max(maxTime, at); }
      if (row.type === 'model_change') {
        selectedModel = modelChange(row.model);
        continue;
      }
      if (row.type === 'custom' && row.customType === 'ai-setup.flow.v1' && row.data && typeof row.data === 'object') {
        const nextId = typeof row.data.taskId === 'string' && row.data.taskId ? row.data.taskId : null;
        if (finishPending && nextId === finishPending && row.data.stopped === true && row.data.stopStatus === 'completed' &&
            row.data.completionPending === false && row.data.needsReconcile === false && row.data.completionEvidence) {
          completionReady = finishPending;
        }
        if (completionReady && !nextId) {
          priorFinish = true;
          increment([all, task(completionReady)], 'finishCheckpoints');
          if (session.main) completedIds.add(completionReady);
          completionReady = null;
          finishPending = null;
        }
        if (session.main && nextId && !taskId && completedIds.has(nextId)) ambiguousIds.add(nextId);
        taskId = nextId;
        if (taskId) task(taskId);
        stage = STAGES.has(row.data.stage) ? row.data.stage : 'unknown';
        continue;
      }
      if (row.type === 'model_usage') {
        const targets = common(taskId, session.main ? 'mainHelper' : 'childHelper', stage, model(row), selectedModel);
        increment(targets, 'helperRecords');
        if (!nonnegativeInteger(row.usage?.output)) increment(targets, 'unknownHelperResponses');
        else if (row.usage.output > 0) increment(targets, 'helperAnswers');
        if (ambiguousIds.has(taskId)) increment(targets, 'ambiguousTaskEvents');
        usage(targets, row.usage);
        duration(targets, row.duration);
        continue;
      }
      if (row.type !== 'message' || !row.message || typeof row.message !== 'object') continue;
      const message = row.message;
      if (message.role === 'assistant') {
        const role = session.main ? 'main' : 'child';
        const actual = model(message);
        const targets = common(taskId, role, stage, actual, selectedModel);
        increment(targets, 'assistantRecords');
        if (ambiguousIds.has(taskId)) increment(targets, 'ambiguousTaskEvents');
        if (!nonnegativeInteger(message.usage?.output)) increment(targets, 'unknownResponses');
        else if (message.usage.output > 0) increment(targets, 'answers');
        else increment(targets, 'emptyResponses');
        if (message.stopReason === 'aborted') increment(targets, 'aborted');
        else if (message.stopReason === 'error') increment(targets, 'errors');
        usage(targets, message.usage);
        duration(targets, message.duration);
        if (!Array.isArray(message.content)) { malformed++; continue; }
        for (const block of message.content) {
          if (block?.type !== 'toolCall') continue;
          increment(targets, 'toolCalls');
          if (!CONTROLS.has(block.name)) continue;
          const profile = PROFILES.has(block.arguments?.work) ? block.arguments.work
            : block.arguments && Object.hasOwn(block.arguments, 'work') ? 'unknown' : 'omitted';
          const controlTargets = [...targets, getBucket(profiles, profile)];
          increment(controlTargets, 'controls');
          if (block.name === 'flow_stage' && block.arguments?.stage === 'escalate') increment(controlTargets, 'escalationCalls');
          if (typeof block.id !== 'string' || !block.id || calls.has(block.id)) {
            increment(controlTargets, 'unknownControlOutcomes');
            collisions++;
            continue;
          }
          calls.set(block.id, {
            name: block.name, action: block.arguments?.action,
            profile,
            taskId, stage, targetStage: STAGES.has(block.arguments?.stage) ? block.arguments.stage : 'unknown',
            targets: controlTargets, priorFinish, at, result: false,
          });
        }
        continue;
      }
      if (message.role !== 'toolResult' || !CONTROLS.has(message.toolName)) continue;
      const call = calls.get(message.toolCallId);
      if (!call || call.name !== message.toolName || call.result) { collisions++; continue; }
      call.result = true;
      const status = message.details?.status;
      if (message.isError === true && status === 'blocked') {
        increment(call.targets, 'blocked');
        if (call.profile === 'quick') {
          const texts = resultText(message);
          if (!texts.length) increment(call.targets, 'unknownQuickDenials');
          else if (texts.some(text => text.includes(DOWNGRADE_ERROR))) {
            increment(call.targets, 'quickDenials');
            if (call.priorFinish) increment(call.targets, 'quickDenialsAfterPriorFinish');
          }
        }
      } else if (message.isError === true && status === 'waiting') {
        increment(call.targets, 'waiting');
        const key = `${call.taskId ?? ''}\0${call.targetStage}`;
        if (!waiting.has(key)) waiting.set(key, { at, targets: call.targets });
      } else if (message.isError !== false || status === 'blocked' || status === 'waiting') {
        increment(call.targets, 'unknownControlOutcomes');
      }
      if (call.name === 'flow_stage' && message.isError === false && status === 'selected' &&
          call.stage === 'review' && call.targetStage === 'implement') {
        increment(call.targets, 'returnsToImplementAfterReview');
      }
      const waitKey = `${call.taskId ?? ''}\0${call.targetStage}`;
      if (call.name === 'flow_stage' && call.targetStage !== 'unknown' &&
          message.isError === false && status === 'selected' && waiting.has(waitKey)) {
        const previous = waiting.get(waitKey);
        waiting.delete(waitKey);
        if (at === null || previous.at === null || at < previous.at) increment(previous.targets, 'invalidWaitTimes');
        else {
          increment(previous.targets, 'pairedWaits');
          for (const target of new Set(previous.targets)) target.pairedWaitMs += at - previous.at;
        }
      }
      if (call.name === 'flow_task' && call.action === 'finish' && call.taskId &&
          message.isError === false && status === 'completion_pending') finishPending = call.taskId;
    }
    for (const call of calls.values()) if (!call.result) increment(call.targets, 'unresolvedControls');
    for (const value of waiting.values()) increment(value.targets, 'openWaits');
  }
  const sourceComplete = complete && !malformed && !collisions;
  return {
    all, tasks, unattributed, malformed, collisions, sourceComplete,
    observedSpanMs: minTime !== Infinity && maxTime !== -Infinity ? maxTime - minTime : null,
    byRole: serializedMap(roleBuckets, sourceComplete),
    byModel: serializedMap(modelBuckets, sourceComplete),
    byStage: serializedMap(stageBuckets, sourceComplete),
    byModelChangeAndActual: serializedMap(modelPairs, sourceComplete),
    byWorkProfile: [...profiles.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => {
      const totals = finalized(value, sourceComplete);
      return {
        key, controls: totals.controls, blocked: totals.blocked, waiting: totals.waiting,
        quickDenials: totals.quickDenials, quickDenialsAfterPriorFinish: totals.quickDenialsAfterPriorFinish,
        unresolvedControls: totals.unresolvedControls, unknownControlOutcomes: totals.unknownControlOutcomes,
      };
    }),
  };
}

function validateOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Invalid options');
  if (options.evidence === undefined) return [];
  if (!Array.isArray(options.evidence)) throw new TypeError('Invalid evidence');
  const seen = new Set();
  return options.evidence.map(item => {
    if (!item || typeof item !== 'object' || !nonnegativeInteger(item.history) ||
        !nonnegativeInteger(item.task) || item.task < 1 ||
        !(item.accepted == null || typeof item.accepted === 'boolean') ||
        ![item.manualInterventions, item.reviewFixes, item.checksPassed, item.checksFailed]
          .every(value => value == null || nonnegativeInteger(value)) ||
        !(item.incidents == null || (typeof item.incidents === 'object' && !Array.isArray(item.incidents) &&
          Object.entries(item.incidents).every(([key, value]) => INCIDENTS.includes(key) &&
            (value === null || nonnegativeInteger(value)))))) {
      throw new TypeError('Invalid evidence');
    }
    const key = `${item.history}:${item.task}`;
    if (seen.has(key)) throw new TypeError('Duplicate evidence');
    seen.add(key);
    return {
      history: item.history, task: item.task, accepted: item.accepted ?? null,
      manualInterventions: item.manualInterventions ?? null, reviewFixes: item.reviewFixes ?? null,
      checksPassed: item.checksPassed ?? null, checksFailed: item.checksFailed ?? null,
      incidents: Object.fromEntries(INCIDENTS.map(kind => [kind, item.incidents?.[kind] ?? null])),
    };
  });
}

const unknownEvidence = () => ({
  accepted: null, manualInterventions: null, reviewFixes: null, checksPassed: null, checksFailed: null,
  incidents: Object.fromEntries(INCIDENTS.map(kind => [kind, null])), source: 'unknown',
});

/**
 * Measure one or more root OMP histories. Each null source denotes a launch
 * whose history is unavailable. Child paths are discovered beside each root.
 *
 * answers counts assistant records with nonzero output, including children.
 * helperAnswers is separate, while token totals include assistant and helper
 * records, including aborted records. These counts do not measure transport
 * attempts or subscription cost. Missing values are null, with observed lower
 * bounds and missing counts in completeness. status reflects source integrity.
 *
 * Task ordinals are local to a root history. Records without an unambiguous
 * task snapshot remain unattributed. finishCheckpoints reflect OMP checkpoints
 * and do not establish external acceptance. Prior model-change records and
 * model IDs come from OMP and do not independently establish a physical model.
 * pairedWaitMs only sums observed waiting/selected pairs for the same task and
 * stage; overlapping waits are not wall time.
 *
 * options.evidence can attach caller-checked acceptance, check counts, review
 * fixes, intervention counts and incident counts to a zero-based history and
 * one-based task ordinal. The caller must validate that evidence independently.
 */
export async function measureHistories(files, options = {}) {
  if (!Array.isArray(files) || files.some(file => file !== null && (typeof file !== 'string' || !file))) {
    throw new TypeError('Expected an array of history paths or null');
  }
  const evidence = validateOptions(options), seenPaths = new Set(), seenSessionIds = new Set();
  const aggregate = bucket(), histories = [];
  let missingHistories = 0, invalidHistories = 0, duplicateInputs = 0, duplicateSessions = 0, unmatchedEvidence = 0;
  for (let index = 0; index < files.length; index++) {
    const file = files[index];
    if (file === null) {
      missingHistories++;
      histories.push({ source: index, status: 'no-history' });
      continue;
    }
    let filesInTree, sessions;
    try {
      filesInTree = await collectFiles(path.resolve(file));
      if (seenPaths.has(filesInTree[0].file)) {
        duplicateInputs++;
        histories.push({ source: index, status: 'duplicate-input' });
        continue;
      }
      sessions = await Promise.all(filesInTree.map(({ file: name, main }) => readSession(name, main)));
    } catch {
      invalidHistories++;
      histories.push({ source: index, status: 'invalid-history' });
      continue;
    }
    const dataSessions = sessions.filter(item => !item.changesOnly && !item.invalid);
    if (sessions.some(item => item.invalid) || !validAncestry(sessions, filesInTree[0].file) ||
        new Set(dataSessions.map(item => item.header.id)).size !== dataSessions.length) {
      invalidHistories++;
      histories.push({ source: index, status: 'invalid-history' });
      continue;
    }
    if (dataSessions.some(item => seenSessionIds.has(item.header.id) || seenPaths.has(item.file))) {
      duplicateSessions++;
      histories.push({ source: index, status: 'duplicate-session' });
      continue;
    }
    for (const item of dataSessions) { seenPaths.add(item.file); seenSessionIds.add(item.header.id); }
    const result = inspectTree(sessions, true);
    if (!result.sourceComplete) invalidHistories++;
    merge(aggregate, result.all);
    histories.push({
      source: index, status: result.sourceComplete ? (result.all.counts.answers ? 'complete' : 'no-answer') : 'partial',
      sessions: dataSessions.length, observedSpanMs: result.observedSpanMs,
      totals: finalized(result.all, result.sourceComplete), completeness: quality(result.all),
      issues: { malformedRows: result.malformed, unmatchedToolResultsOrIds: result.collisions },
      unattributed: finalized(result.unattributed, result.sourceComplete),
      tasks: result.tasks.map(item => ({
        ordinal: item.ordinal, totals: finalized(item.metrics, result.sourceComplete),
        completeness: quality(item.metrics),
        evidence: unknownEvidence(),
      })),
      byRole: result.byRole, byModel: result.byModel, byStage: result.byStage,
      byModelChangeAndActual: result.byModelChangeAndActual,
      byWorkProfile: result.byWorkProfile,
    });
  }
  for (const item of evidence) {
    const history = histories[item.history];
    const task = history?.tasks?.find(entry => entry.ordinal === item.task);
    if (!task) { unmatchedEvidence++; continue; }
    task.evidence = {
      accepted: item.accepted, manualInterventions: item.manualInterventions, reviewFixes: item.reviewFixes,
      checksPassed: item.checksPassed, checksFailed: item.checksFailed, incidents: item.incidents, source: 'caller',
    };
  }
  const sourceComplete = files.length > 0 && !missingHistories && !invalidHistories &&
    !duplicateSessions && !unmatchedEvidence;
  return {
    schemaVersion: 1,
    status: !files.length ? 'no-data' : sourceComplete ? 'complete' : 'partial',
    totals: finalized(aggregate, sourceComplete),
    completeness: {
      ...quality(aggregate), missingHistories, invalidHistories, duplicateInputs, duplicateSessions, unmatchedEvidence,
      sourceComplete,
    },
    histories,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (!args.length || args.some(arg => arg.startsWith('--'))) {
    process.stderr.write('Usage: node scripts/eval/omp-metrics.mjs <root.jsonl> [root.jsonl ...]\n');
    process.exitCode = 2;
  } else {
    const result = await measureHistories(args);
    process.stdout.write(JSON.stringify(result) + '\n');
    process.exitCode = result.status === 'complete' ? 0 : 1;
  }
}
