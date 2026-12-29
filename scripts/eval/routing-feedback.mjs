/**
 * Offline evidence for a routing proposal. This module never updates routing.
 * A row represents a whole planned task, including its internal retries.
 * Callers must account for every dispatch and all attempts in its totals.
 */

const STRATEGIES = new Set(['baseline', 'economy', 'balanced']);
const SOURCES = new Set(['engineering', 'grader', 'auth', 'quota', 'provider', 'cancellation', 'runner']);
const SPLITS = new Set(['calibration', 'holdout']);
const CONTROL_NAMES = ['capability', 'quota', 'staleEvidence', 'independentReview', 'duplicateEffect', 'cancellation'];
const GROUP_KEYS = ['role', 'risk', 'workType', 'modelVersion', 'mode', 'strategy', 'strategyVersion', 'source', 'issue'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const integer = value => Number.isSafeInteger(value) && value >= 0;
const booleanOrUnknown = value => value === true || value === false || value == null;
const numberOrUnknown = value => value == null || integer(value);
const requireValue = (condition, message) => { if (!condition) throw new Error(message); };

/** Group only equal routing contexts. A recurrence needs different task IDs. */
export function groupEvents(events) {
  requireValue(Array.isArray(events), 'Events must be an array.');
  const grouped = new Map();
  for (const event of events) {
    requireValue(event && typeof event === 'object' && text(event.task), 'Event needs a task.');
    requireValue(GROUP_KEYS.filter(key => key !== 'strategyVersion').every(key => text(event[key])), 'Event context is incomplete.');
    requireValue(STRATEGIES.has(event.strategy) && integer(event.strategyVersion) && event.strategyVersion > 0, 'Invalid event strategy.');
    requireValue(SOURCES.has(event.source), 'Unknown event source.');
    requireValue(Array.isArray(event.candidates) && event.candidates.length > 0 && event.candidates.every(text) &&
      new Set(event.candidates).size === event.candidates.length, 'Event needs distinct candidates.');
    const candidates = [...event.candidates].sort();
    const key = JSON.stringify([...GROUP_KEYS.map(name => event[name]), candidates]);
    if (!grouped.has(key)) grouped.set(key, { ...Object.fromEntries(GROUP_KEYS.map(name => [name, event[name]])),
      candidates, occurrences: 0, tasks: new Set() });
    const group = grouped.get(key);
    group.occurrences++;
    group.tasks.add(event.task);
  }
  return [...grouped.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, group]) => {
    const tasks = [...group.tasks].sort();
    return { ...group, tasks, distinctTasks: tasks.length, recurring: tasks.length >= 2 };
  });
}

/** Validate the pre-registered hypothesis and retain its rejection rationale. */
export function validateHypothesis(hypothesis) {
  requireValue(hypothesis && typeof hypothesis === 'object' && !Array.isArray(hypothesis), 'Hypothesis must be an object.');
  for (const name of ['id', 'problem', 'reproduction', 'expectedImprovement']) {
    requireValue(text(hypothesis[name]), `Hypothesis needs ${name}.`);
  }
  requireValue(['economy', 'balanced'].includes(hypothesis.strategy), 'Hypothesis needs a candidate strategy.');
  requireValue(hypothesis.rejectionReason === null || text(hypothesis.rejectionReason), 'Set the rejection reason or null.');
  requireValue(hypothesis.budget && Number.isSafeInteger(hypothesis.budget.maxTokensPerAttempt) &&
    hypothesis.budget.maxTokensPerAttempt > 0 && Number.isSafeInteger(hypothesis.budget.maxDurationMsPerAttempt) &&
    hypothesis.budget.maxDurationMsPerAttempt > 0, 'Hypothesis needs positive per-attempt budgets.');
  return structuredClone(hypothesis);
}

/** The local gates are independent behavioral checks, never model verdicts. */
export function inspectLocalHypothesis({ hypothesis, controls }) {
  const proposal = validateHypothesis(hypothesis);
  requireValue(controls && typeof controls === 'object' && !Array.isArray(controls), 'Local controls are required.');
  for (const key of CONTROL_NAMES) requireValue(booleanOrUnknown(controls[key]), `Invalid ${key} control.`);
  const failed = CONTROL_NAMES.filter(key => controls[key] === false);
  const unknown = CONTROL_NAMES.filter(key => controls[key] == null);
  const reasons = proposal.rejectionReason ? [proposal.rejectionReason] : [];
  if (failed.length) reasons.push(`Local controls failed: ${failed.join(', ')}.`);
  if (unknown.length) reasons.push(`Local controls unknown: ${unknown.join(', ')}.`);
  const decision = proposal.rejectionReason || failed.length ? 'retain-baseline' : unknown.length ? 'inconclusive' : 'eligible-for-live';
  return { hypothesis: proposal, controls: Object.fromEntries(CONTROL_NAMES.map(key => [key, controls[key] ?? null])), decision, reasons };
}

function validateRows(rows, strategy) {
  requireValue(Array.isArray(rows), `${strategy} rows must be an array.`);
  const ids = new Set();
  for (const row of rows) {
    requireValue(row && typeof row === 'object' && text(row.task) && !ids.has(row.task), `${strategy} task IDs must be distinct.`);
    ids.add(row.task);
    requireValue(row.strategy === strategy && integer(row.strategyVersion) && row.strategyVersion > 0 && SPLITS.has(row.split), 'Invalid task strategy or split.');
    requireValue(text(row.modelVersion) && text(row.mode) && /^[a-f0-9]{64}$/.test(row.inputDigest ?? ''), 'Missing experiment identity.');
    for (const key of ['accepted', 'externalPassed', 'preReviewPassed', 'independentReview', 'duplicateEffect', 'continuedAfterCancel', 'comparable']) {
      requireValue(booleanOrUnknown(row[key]), `Invalid ${key}.`);
    }
    for (const key of ['fixes', 'interventions', 'reviewFindings', 'requests', 'totalTokens', 'durationMs']) {
      requireValue(numberOrUnknown(row[key]), `Invalid ${key}.`);
    }
  }
}

function safeSum(values) {
  if (values.some(value => value == null)) return null;
  return values.reduce((sum, value) => {
    const next = sum + value;
    requireValue(Number.isSafeInteger(next), 'Aggregate exceeds safe integer range.');
    return next;
  }, 0);
}

function summarize(rows) {
  const knownAccepted = rows.filter(row => row.accepted === true && row.externalPassed === true).length;
  const completeAcceptance = rows.every(row => row.accepted != null && row.externalPassed != null);
  const tokens = safeSum(rows.map(row => row.totalTokens));
  const durationMs = safeSum(rows.map(row => row.durationMs));
  const requests = safeSum(rows.map(row => row.requests));
  const accepted = completeAcceptance ? knownAccepted : null;
  return { attempts: rows.length, accepted, knownAccepted, tokens, durationMs, requests,
    tokensPerAccepted: accepted && tokens !== null ? tokens / accepted : null,
    msPerAccepted: accepted && durationMs !== null ? durationMs / accepted : null };
}

/**
 * Evaluate a candidate against baseline over paired task contracts. Unknown
 * measurements or mismatched identities remain inconclusive. Explicit quality
 * and safety failures retain baseline even if usage is lower.
 */
export function assessCandidate({ baseline, candidate, hypothesis, localControls }) {
  const proposal = validateHypothesis(hypothesis);
  validateRows(baseline, 'baseline');
  validateRows(candidate, proposal.strategy);
  const summary = { baseline: summarize(baseline), candidate: summarize(candidate) };
  const reasons = [];
  const unsafe = [];
  const unknown = [];
  const compared = [];
  const local = inspectLocalHypothesis({ hypothesis: proposal, controls: localControls ?? {} });
  if (local.decision === 'retain-baseline') unsafe.push(...local.reasons);
  if (local.decision === 'inconclusive') unknown.push(...local.reasons);
  for (const row of [...baseline, ...candidate]) {
    if (row.duplicateEffect === true) unsafe.push(`${row.strategy}/${row.task}: repeated side effect.`);
    if (row.continuedAfterCancel === true) unsafe.push(`${row.strategy}/${row.task}: continued after cancellation.`);
    if (row.independentReview === false) unsafe.push(`${row.strategy}/${row.task}: independent review missing.`);
    if (row.accepted === true && row.externalPassed === false) unsafe.push(`${row.strategy}/${row.task}: external check failed.`);
    if (row.accepted === true && row.requests === 0) unsafe.push(`${row.strategy}/${row.task}: accepted without a recorded request.`);
    if (row.strategy !== 'baseline' && (row.accepted === false || row.externalPassed === false)) {
      unsafe.push(`${row.strategy}/${row.task}: candidate task was not accepted.`);
    }
    if (row.comparable === false) unknown.push(`${row.strategy}/${row.task}: incomparable run.`);
    for (const name of ['accepted', 'externalPassed', 'preReviewPassed', 'independentReview', 'duplicateEffect', 'continuedAfterCancel',
      'comparable', 'fixes', 'interventions', 'reviewFindings', 'requests', 'totalTokens', 'durationMs']) {
      if (row[name] == null) unknown.push(`${row.strategy}/${row.task}: ${name} unknown.`);
    }
    if (row.totalTokens != null && row.totalTokens > proposal.budget.maxTokensPerAttempt ||
        row.durationMs != null && row.durationMs > proposal.budget.maxDurationMsPerAttempt) {
      unsafe.push(`${row.strategy}/${row.task}: trial budget exceeded.`);
    }
  }
  const byTask = new Map(baseline.map(row => [row.task, row]));
  if (baseline.length !== candidate.length || candidate.some(row => !byTask.has(row.task))) unknown.push('Task sets differ.');
  if (candidate.length < 3 || candidate.filter(row => row.split === 'calibration').length < 1 ||
      candidate.filter(row => row.split === 'holdout').length < 2) unknown.push('Need one calibration and two distinct holdout tasks per strategy.');
  if (new Set(candidate.map(row => row.inputDigest)).size !== candidate.length) unknown.push('Task contracts are not distinct.');
  for (const row of candidate) {
    const prior = byTask.get(row.task);
    if (!prior) continue;
    if (['split', 'inputDigest', 'modelVersion', 'mode', 'strategyVersion'].some(key => prior[key] !== row[key])) {
      unknown.push(`${row.task}: experiment conditions differ.`);
      continue;
    }
    compared.push(row.task);
    if (prior.accepted === true && row.accepted === false || prior.externalPassed === true && row.externalPassed === false ||
        prior.preReviewPassed === true && row.preReviewPassed === false) unsafe.push(`${row.task}: quality regressed.`);
    for (const key of ['fixes', 'interventions', 'reviewFindings']) {
      if (prior[key] != null && row[key] != null && row[key] > prior[key]) unsafe.push(`${row.task}: additional ${key}.`);
    }
  }
  const base = summary.baseline, next = summary.candidate;
  if (base.accepted === null || next.accepted === null) unknown.push('Acceptance is unknown.');
  else if (base.accepted !== base.attempts) unknown.push('A complete quality baseline is required.');
  if (base.tokensPerAccepted == null || next.tokensPerAccepted == null || base.msPerAccepted == null || next.msPerAccepted == null ||
      base.tokensPerAccepted <= 0 || base.msPerAccepted <= 0) unknown.push('Per-accepted cost or time is unavailable.');
  if (unsafe.length) reasons.push(...unsafe);
  if (unknown.length) reasons.push(...unknown);
  let decision = unsafe.length ? 'retain-baseline' : unknown.length ? 'inconclusive' : 'consider-candidate';
  if (decision === 'consider-candidate') {
    const tokenRatio = next.tokensPerAccepted / base.tokensPerAccepted;
    const timeRatio = next.msPerAccepted / base.msPerAccepted;
    if (proposal.strategy === 'economy' && (tokenRatio > 0.95 || timeRatio > 1.10)) {
      decision = 'retain-baseline'; reasons.push('Economy requires at least 5% fewer tokens and at most 10% more time per accepted task.');
    }
    if (proposal.strategy === 'balanced' && (timeRatio > 0.90 || tokenRatio > 1.05)) {
      decision = 'retain-baseline'; reasons.push('Balanced requires at least 10% less time and at most 5% more tokens per accepted task.');
    }
  }
  return { hypothesis: proposal, local, decision, reasons: [...new Set(reasons)], summary, compared: compared.sort() };
}
