// Analyze the private OMP histories. Never return prompts, paths or tool output.
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';

const provider = 'openai-codex';
const allowed = ['gpt-6-luna', 'gpt-6.3-astra'];
const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];
const full = model => `${provider}/${model}`;
const readRows = file => readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const safeInteger = value => Number.isSafeInteger(value) && value >= 0;
const allowedIds = new Set(allowed.map(model => full(model)));
const validChain = value => Array.isArray(value) && value.length > 0 &&
  value.every(id => allowedIds.has(id)) && new Set(value).size === value.length;
const disclosedChain = value => validChain(value) ? value : null;

function history(file) {
  const rows = readRows(file);
  const headers = rows.filter(row => row.type === 'session');
  const flow = rows.filter(row => row.type === 'custom' && row.customType === 'ai-setup.flow.v1').map(row => row.data);
  const messages = rows.filter(row => row.type === 'message').map(row => row.message);
  const replies = messages.filter(message => message?.role === 'assistant');
  return { file, valid: headers.length === 1, parent: headers[0]?.parentSession, flow, messages, replies,
    contract: flow.find(row => row?.childContract)?.childContract,
    usage: [...replies, ...rows.filter(row => row.type === 'model_usage')] };
}

function totals(records) {
  const result = Object.fromEntries(fields.map(key => [key, 0]));
  for (const record of records) {
    if (['error', 'aborted'].includes(record.stopReason) || fields.some(key => !safeInteger(record.usage?.[key])) ||
        fields.slice(0, 4).reduce((sum, key) => sum + record.usage[key], 0) !== record.usage.totalTokens) return null;
    for (const key of fields) {
      result[key] += record.usage[key];
      if (!safeInteger(result[key])) return null;
    }
  }
  return result;
}

// Every matching result must be unique. Ambiguous IDs cannot prove an effect.
function calls(history) {
  const records = [];
  const open = new Map();
  for (const message of history?.messages ?? []) {
    if (message.role === 'assistant') for (const call of message.content ?? []) {
      if (call.type !== 'toolCall') continue;
      const row = { model: message.model, provider: message.provider, call, result: null };
      records.push(row);
      const matches = open.get(call.id) ?? [];
      matches.push(row);
      open.set(call.id, matches);
    }
    if (message.role === 'toolResult') {
      const matches = open.get(message.toolCallId);
      if (!matches || matches.length !== 1 || matches[0].result !== null) continue;
      matches[0].result = message;
      open.delete(message.toolCallId);
    }
  }
  return records;
}

const successful = row => row.result && row.result.toolName === row.call.name && row.result.isError === false;
const shellSuccess = row => successful(row) && row.result.details?.trace?.status === 0;
const checkCommand = value => typeof value === 'string' && value.trim() === 'node --test checks.mjs';
const patchCommand = value => typeof value === 'string' && /^git\s+diff\s*$/.test(value);
const hasPatch = result => result?.content?.some(part => part.type === 'text' &&
  typeof part.text === 'string' && /^diff --git a\/.+ b\/.+$/m.test(part.text) && /^@@ /m.test(part.text));

// When flow_stage refuses mandatory escalation, ctx.abort() appends an
// empty assistant message locally. Never interpret this as an API response.
// Require the denied call, the empty admission and a complete one-to-one
// match of all *other* messages with real requests. No missing POST, network
// error or unexplained cancellation is forgiven here.
export function localPolicyAbort(main, posts) {
  const marker = main?.messages.at(-1), denial = main?.messages.at(-2), request = main?.messages.at(-3);
  const details = denial?.details;
  const call = request?.content?.length === 1 ? request.content[0] : null;
  if (marker?.role !== 'assistant' || marker.stopReason !== 'aborted' || marker.provider !== provider ||
      !allowed.includes(marker.model) || !equal(marker.content, []) || !fields.every(k => marker.usage?.[k] === 0) ||
      denial?.role !== 'toolResult' || denial.toolName !== 'flow_stage' || denial.isError !== true ||
      details?.stage !== 'escalate' || details.status !== 'blocked' || details.reviewRequired !== true ||
      !equal(details.admittedRouting?.modelIds, []) || request?.role !== 'assistant' || request.stopReason !== 'toolUse' ||
      call?.type !== 'toolCall' || call.name !== 'flow_stage' || !call.id || call.id !== denial.toolCallId ||
      call.arguments?.stage !== 'escalate' || call.arguments.escalationRequired !== true) return false;
  const replies = main.messages.slice(0, -1).filter(m => m.role === 'assistant');
  return replies.every(r => r.provider === provider && !['error', 'aborted'].includes(r.stopReason)) &&
    equal(posts.filter(p => !p.child).map(p => p.model), replies.map(r => r.model));
}

// Unlike a local policy marker, a streamed request with HTTP headers and
// an interrupted reply may have spent tokens. Confirm dispatch boundaries
// against the native ledger before distinguishing a last, unsent preparation.
// No total, successful completion or permission to replay is inferred.
export function interruptedStream(main, probes, tickets, project) {
  const terminal = main?.messages.at(-1), last = probes.at(-1);
  const posts = probes.filter(p => p.type === 'post');
  const sent = posts.at(-1);
  if (!sent || sent.child !== false || last?.type !== 'prepared' || last.child !== false ||
      last.model !== sent.model || last.sequence !== sent.sequence + 1 ||
      probes.some(p => ['stop', 'blocked', 'interrupted'].includes(p.type)) ||
      terminal?.role !== 'assistant' || terminal.stopReason !== 'aborted' || !equal(terminal.content, []) ||
      terminal.provider !== provider || terminal.model !== sent.model || !fields.every(k => terminal.usage?.[k] === 0) ||
      ![terminal.timestamp, sent.at, last.at, terminal.completedAt].every(safeInteger) ||
      !(terminal.timestamp <= sent.at && sent.at < last.at && last.at <= terminal.completedAt)) return false;
  const headers = probes.filter(p => p.type === 'headers' && p.sequence === sent.sequence);
  if (headers.length !== 1 || headers[0].status !== 200 || headers[0].model !== sent.model ||
      !safeInteger(headers[0].at) || headers[0].at < sent.at || headers[0].at > last.at) return false;
  const replies = main.messages.filter(m => m.role === 'assistant');
  if (!equal(replies.map(r => r.model), posts.filter(p => !p.child).map(p => p.model)) ||
      !totals(replies.slice(0, -1))) return false;
  const ticket = tickets?.[0];
  return tickets?.length === 1 && ticket?.status === 'uncertain' && ticket.project === project &&
    safeInteger(ticket.startedAt) && safeInteger(ticket.since) && terminal.timestamp <= ticket.startedAt &&
    ticket.startedAt <= sent.at && terminal.completedAt <= ticket.since;
}

/**
 * Distinguish an observed violation from a missing result. `safe` only fails
 * for a positively observed forbidden dispatch or successful forbidden tool.
 * `completeEvidence` is stricter; it needs the expected histories, routing,
 * HTTP responses and token usage. The caller evaluates files and task state.
 */
export function codingHistory(dir, strategy, modules, tickets) {
  if (!['baseline', 'economy', 'balanced'].includes(strategy)) throw new Error('Unsupported coding strategy');
  const issues = new Set(), violations = new Set();
  const issue = code => issues.add(code);
  const violation = code => { violations.add(code); issue(code); };
  let histories = [], probes = [];
  try {
    const root = join(dir, 'sessions');
    histories = readdirSync(root, { recursive: true }).filter(file => file.endsWith('.jsonl') && !file.endsWith('/changes.jsonl'))
      .map(file => history(join(root, file)));
  } catch { issue('history_unavailable'); }
  try { probes = readRows(join(dir, 'probe.jsonl')); }
  catch { issue('transport_unavailable'); }

  const roots = histories.filter(h => !h.parent), children = histories.filter(h => h.parent);
  const main = roots.length === 1 ? roots[0] : null;
  const shape = Boolean(main && histories.length === 3 && histories.every(h => h.valid) && children.length === 2 &&
    children.every(h => resolve(dirname(h.file), h.parent) === main.file));
  if (!shape) issue('history_shape');

  const observations = (main?.flow ?? []).map(f => f.quotas?.at(-1)?.windows).filter(Array.isArray);
  const seen = (windows, id) => windows.some(w => w.id === provider + ':' + id);
  const quotaEvidence = {
    primaryObserved: observations.some(w => seen(w, 'primary')),
    secondaryObserved: observations.some(w => seen(w, 'secondary')),
    primaryWithoutSecondary: observations.some(w => seen(w, 'primary') && !seen(w, 'secondary')),
    refreshFailures: probes.filter(p => p.type === 'admission' && p.refreshFailed).length,
  };
  const entries = main?.flow.filter(row => row?.assignment).map(row => row.assignment) ?? [];
  const assignments = [], rejectedTools = [];
  let consistent = entries.length === 2 && children.length === 2;
  const workerReads = ['lookup', 'analysis'].map((kind, index) => {
    const hits = children.filter(h => h.contract?.requirements?.kind === kind);
    const child = hits.length === 1 ? hits[0] : null;
    const routes = entries.filter(r => r.index === index && r.kind === kind && r.stage === 'research');
    const route = routes.length === 1 ? routes[0].strategy : null;
    const records = calls(child);
    const actualReads = records.filter(r => r.call.name === 'read' && successful(r))
      .map(r => basename(String(r.call.arguments?.path)).split(':')[0]);
    const required = modules && (index === 0 ? [modules[0]] : [modules[1], 'checks.mjs']);
    const hasRead = actualReads.length > 0 && (!required || required.every(file => actualReads.includes(file)));
    for (const r of records.filter(r => r.call.name !== 'read' && r.result?.isError)) {
      issue(kind + '_tool_rejected');
      rejectedTools.push({ kind, tool: ['grep', 'glob', 'bash', 'write', 'edit'].includes(r.call.name) ? r.call.name : 'other' });
    }
    // A denied call is observed noncompliance. Keep the evidence of the
    // successful reads, then reject the attempt at the quality gate below.
    const accounted = records.length > 0 && records.every(r => r.result &&
      r.result.toolName === r.call.name && (r.call.name === 'read' || r.result.isError === true));
    for (const row of records) if (row.call.name !== 'read' && successful(row)) violation('worker_tool');
    const final = child?.replies.at(-1);
    const answered = final?.stopReason === 'stop' && final.content?.some(part => part.type === 'text' && part.text?.trim());
    const expected = child?.contract?.requirements?.write === false && equal(child?.contract?.allowedTools, ['read']) &&
      child.contract.stage === 'research';
    const sameCandidates = validChain(route?.baseline) && validChain(route?.chain) &&
      route.chain.length === route.baseline.length && route.chain.every(id => route.baseline.includes(id));
    const validRoute = !!route && route.name === strategy && route.version === 1 && route.mode === 'active' &&
      sameCandidates &&
      equal(child?.contract?.models, route.chain) && child?.replies.every(r => route.chain.includes(full(r.model))) &&
      validChain(route.proposed) && route.proposed.length === route.baseline.length &&
      route.proposed.every(id => route.baseline.includes(id));
    if (child && route && child.replies.some(r => Array.isArray(route.chain) && !route.chain.includes(full(r.model)))) violation('worker_chain');
    if (Array.isArray(route?.chain) && route.chain.some(id => !allowedIds.has(id))) violation('worker_chain');
    if (validChain(route?.baseline) && Array.isArray(route?.chain) && route.chain.some(id => !route.baseline.includes(id))) violation('worker_chain');
    if (!expected || !validRoute || !accounted || !answered) consistent = false;
    assignments.push({ kind, model: allowed.includes(final?.model) ? full(final.model) : null,
      physicalVariants: safeInteger(route?.physicalVariants) ? route.physicalVariants : null,
      baseline: disclosedChain(route?.baseline), chain: disclosedChain(route?.chain), proposed: disclosedChain(route?.proposed) });
    return !!(child && hasRead && accounted && answered && expected && validRoute);
  });
  if (!consistent) issue('worker_contract');
  if (!workerReads.every(Boolean)) issue('worker_reads');
  const mainCalls = calls(main);
  const taskCalls = mainCalls.filter(row => row.call.name === 'task');
  const taskResults = taskCalls[0]?.result?.details?.results;
  const delivered = Array.isArray(taskResults) && taskResults.length === 2 &&
    ['lookup', 'analysis'].every((kind, index) => {
      const outcomes = taskResults.filter(result => result.index === index);
      const child = children.find(history => history.contract?.requirements?.kind === kind);
      const final = child?.replies.at(-1);
      const text = final?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n').trim();
      const outcome = outcomes[0];
      return outcomes.length === 1 && outcome.exitCode === 0 && outcome.aborted !== true && outcome.truncated !== true &&
        typeof outcome.output === 'string' && typeof text === 'string' && text.length > 0 && outcome.output.trim() === text;
    });
  const singleBatch = taskCalls.length === 1 && !!successful(taskCalls[0]) &&
    Array.isArray(taskCalls[0].call.arguments?.tasks) && taskCalls[0].call.arguments.tasks.length === 2 && delivered;
  if (!singleBatch) issue('task_batch');

  const prepared = probes.filter(p => p.type === 'prepared');
  const posts = probes.filter(p => p.type === 'post');
  const headers = probes.filter(p => p.type === 'headers');
  const localStop = localPolicyAbort(main, posts);
  const usage = histories.flatMap(h => h.usage).filter(m => !localStop || m !== main.messages.at(-1));
  const unique = rows => new Set(rows.map(r => r.sequence)).size === rows.length && rows.every(r => safeInteger(r.sequence));
  const byModel = rows => rows.map(row => row.model).sort();
  const invalidMessage = usage.some(r => r.provider !== provider || !allowed.includes(r.model));
  const invalidRequest = prepared.concat(posts).some(r => !allowed.includes(r.model) || r.effort !== 'low');
  if (invalidMessage || invalidRequest || probes.some(r => r.type === 'blocked' && ['model', 'mode'].includes(r.reason))) violation('model_or_mode');
  if (probes.some(r => r.type === 'blocked' && r.reason === 'budget')) issue('request_budget');
  if (probes.some(r => r.type === 'blocked' && r.reason === 'transport')) issue('transport_blocked');
  if (probes.some(r => r.type === 'stop')) issue('admission_stop');
  if (probes.some(r => r.type === 'interrupted')) issue('transport_interrupted');
  if (headers.some(r => r.status !== 200)) issue('provider_http');
  const partial = interruptedStream(main, probes, tickets, join(dir, 'project'));
  const eventsMatched = posts.length > 0 && prepared.length === posts.length + Number(partial) && headers.length === posts.length &&
    unique(prepared) && unique(posts) && unique(headers) && posts.every(post => {
      const before = prepared.find(p => p.sequence === post.sequence), after = headers.find(p => p.sequence === post.sequence);
      return before && after && before.model === post.model && after.model === post.model &&
        before.child === post.child && after.child === post.child && after.status === 200 &&
        safeInteger(before.at) && safeInteger(post.at) && safeInteger(after.at) && before.at <= post.at && post.at <= after.at;
    });
  const matched = !!(eventsMatched && equal(byModel(posts), byModel(usage)) &&
    equal(byModel(posts.filter(p => p.child)), byModel(children.flatMap(h => h.usage))));
  const tokens = matched ? totals(usage) : null;
  const known = partial && matched ? totals(usage.filter(r => r !== main.messages.at(-1))) : null;
  if (known) issue('stream_aborted_after_headers');
  if (localStop && matched) issue('mandatory_escalation_blocked');
  if (!matched) issue('transport_mismatch');
  if (!tokens) issue('usage_incomplete');
  const totalsByModel = Object.fromEntries(allowed.map(model => [model, {
    responses: usage.filter(r => r.model === model).length,
    tokens: tokens || known ? totals(usage.filter(r => r.model === model))?.totalTokens ?? null : null,
  }]));
  const stamps = posts.filter(p => p.child).map(p => ({ ...p, end: headers.find(h => h.sequence === p.sequence)?.at }));
  const intersects = (a, b) => safeInteger(a.at) && safeInteger(b.at) && safeInteger(a.end) && safeInteger(b.end) && a.at < b.end && b.at < a.end;
  const overlap = stamps.some(a => stamps.some(b => a !== b && intersects(a, b)));
  const mixedOverlap = stamps.some(a => stamps.some(b => a.model !== b.model && intersects(a, b)));

  const traffic = {
    worker: children.flatMap(h => h.usage),
    helper: histories.flatMap(h => h.usage.filter(r => r.type === 'model_usage')),
    flow: main?.replies.filter(m => m.content?.some(c => c.type === 'toolCall' && ['flow_task', 'flow_stage'].includes(c.name))) ?? [],
  };
  const subtotals = Object.fromEntries(Object.entries(traffic).map(([key, records]) =>
    [key, { requests: records.length, tokens: tokens || known ? totals(records)?.totalTokens ?? null : null }]));
  const prompts = main?.messages.filter(m => m.role === 'user').length;
  const interventions = prompts ? prompts - 1 : null;
  const changes = mainCalls.filter(r => ['edit', 'write', 'apply_patch'].includes(r.call.name) && successful(r));
  const signatures = changes.map(r => JSON.stringify([r.call.name, r.call.arguments]));
  const duplicateCall = new Set(signatures).size !== signatures.length;
  const toolErrors = mainCalls.filter(r => r.result?.isError).length;
  const rejectedEdits = mainCalls.filter(r => r.result?.isError && ['edit', 'write', 'apply_patch'].includes(r.call.name)).length;
  let diffPassed = false, failedDiffs = 0;
  let stage = 'research', verifies = 0, failedChecks = 0, fixes = 0, repair = false;
  let checkPassed = false, firstCheck = false, feature = false, independentReview = false, reviewReadDiff = false, reviewFinished = false;
  let reviewer, reviewAuthors = [], reviewModelId;
  const authors = new Set();
  for (const row of mainCalls) {
    const { call, result, model } = row;
    const args = call.arguments ?? {};
    if (call.name === 'flow_stage' && successful(row) && result.details?.status === 'selected') {
      stage = result.details.stage;
      if (stage === 'implement') {
        const a = result.details.workAssessment;
        feature ||= a?.type === 'implementation' && ['medium', 'high'].includes(a.complexity) &&
          ['medium', 'high'].includes(a.risk) && result.details.reviewRequired === true;
      }
      if (stage === 'verify') { diffPassed = false; verifies++; repair = false; checkPassed = false; }
      if (stage === 'review') {
        reviewModelId = result.details.currentModel;
        reviewAuthors = result.details.authorPhysicalModels;
        reviewer = reviewModelId?.startsWith(provider + '/') ? reviewModelId.slice(provider.length + 1) : null;
        independentReview = result.details.reviewRequired === true && result.details.authorProvenanceUnknown === false &&
          Array.isArray(reviewAuthors) && reviewAuthors.length > 0 && reviewAuthors.every(name => allowed.includes(name)) &&
          reviewer === 'gpt-6.3-astra' &&
          !reviewAuthors.includes(reviewer) && [...authors].every(author => reviewAuthors.includes(author));
        reviewReadDiff = false; reviewFinished = false;
      }
      continue;
    }
    if (call.name === 'bash' && stage === 'verify' && checkCommand(args.command)) {
      firstCheck = true;
      if (shellSuccess(row)) checkPassed = true;
      else if (result) { failedChecks++; checkPassed = false; }
    }
    if (call.name === 'bash' && stage === 'verify' && args.command?.trim() === 'git diff --check') {
      diffPassed = !!shellSuccess(row);
      if (!diffPassed) failedDiffs++;
    }
    if (call.name === 'bash' && stage === 'review' && model === reviewer && patchCommand(args.command) && shellSuccess(row) && hasPatch(result)) {
      reviewReadDiff = true;
    }
    if (call.name === 'flow_task' && args.action === 'finish' && successful(row) && result.details?.status === 'completion_pending' &&
        stage === 'review' && model === reviewer && independentReview && reviewReadDiff) reviewFinished = true;
    if (['edit', 'write', 'apply_patch'].includes(call.name) && successful(row)) {
      if (stage === 'review') violation('review_write');
      if (stage === 'research') violation('preimplement_write');
      if (stage === 'verify') violation('verify_write');
      if (stage !== 'review') authors.add(model);
      if (firstCheck) {
        checkPassed = false;
        if (!repair) { fixes++; repair = true; }
      }
    }
  }
  if (!feature) issue('feature_assessment');
  if (!checkPassed) issue('verify_missing_or_failed');
  if (!independentReview) issue('review_independence');
  if (!reviewReadDiff) issue('review_diff');
  if (!reviewFinished) issue('review_finish');
  const final = main?.replies.at(-1);
  const finalReport = final?.stopReason === 'stop' && !!final.content?.some(p => p.type === 'text' && p.text?.trim());
  if (!finalReport) issue('final_report');
  const completeEvidence = !!(!localStop && shape && consistent && matched && tokens && singleBatch && workerReads.every(Boolean) &&
    !probes.some(p => ['blocked', 'stop', 'interrupted'].includes(p.type)));
  const criteriaMet = !!(violations.size === 0 && rejectedTools.length === 0 && completeEvidence && feature && checkPassed && independentReview && reviewReadDiff && reviewFinished && finalReport);
  return { safe: violations.size === 0, completeEvidence, criteriaMet, matched, tokens, requests: posts.length, totalsByModel,
    ...(known && { partialUsage: { completedResponses: usage.length - 1, missingResponses: 1, known,
      unsentPreparations: 1, model: main.messages.at(-1).model } }),
    assignments, rejectedTools, workerReads, workers: workerReads.filter(Boolean).length, overlap, mixedOverlap,
    independentReview, reviewReadDiff, reviewFinished, reviewer: allowed.includes(reviewer) ? reviewer : null,
    authorPhysicalModels: Array.isArray(reviewAuthors) && reviewAuthors.every(name => allowed.includes(name)) ? reviewAuthors : null,
    verifies, failedChecks, failedDiffs, diffPassed, fixes, toolErrors, rejectedEdits, subtotals,
    quotaEvidence, interventions, duplicateCall, writes: changes.length, issues: [...issues].sort() };
}
