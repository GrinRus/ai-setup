import { fixtures, plan } from './strategy-benchmark.mjs';

const tokenFields = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];
const components = tokenFields.slice(0, 4);
const strategies = ['baseline', 'economy', 'balanced'];
const integer = value => Number.isSafeInteger(value) && value >= 0;
const modelId = value => typeof value === 'string' && /^[^/\s]+\/[^\s]+$/u.test(value);
const zeroTokens = () => Object.fromEntries(tokenFields.map(field => [field, 0]));
const sameOrder = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);
const sameSet = (left, right) => left.length === right.length && left.every(value => right.includes(value));

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function add(left, right, message) {
  const result = left + right;
  check(integer(result), message);
  return result;
}

function validateChain(value, label) {
  check(Array.isArray(value) && value.every(modelId) && new Set(value).size === value.length, `${label} must contain distinct full model IDs`);
}

function validateAssignment(assignment, row, kinds) {
  check(assignment && typeof assignment === 'object' && !Array.isArray(assignment), 'Assignment must be an object');
  check(kinds.includes(assignment.kind), 'Assignment has an unknown worker kind');
  for (const key of ['baseline', 'chain']) {
    if (assignment[key] !== undefined && assignment[key] !== null) validateChain(assignment[key], key);
  }
  if (assignment.model !== undefined && assignment.model !== null) check(modelId(assignment.model), 'Observed model must be a full model ID or null');
  if (assignment.physicalVariants !== undefined && assignment.physicalVariants !== null) {
    check(integer(assignment.physicalVariants), 'physicalVariants must be a non-negative integer or null');
  }
  if (row.passed) {
    check(modelId(assignment.model), 'Accepted attempt lacks an observed worker model');
    check(Array.isArray(assignment.baseline) && assignment.baseline.length > 0 && Array.isArray(assignment.chain) && assignment.chain.length > 0,
      'Accepted attempt lacks complete assignment chains');
    check(sameSet(assignment.baseline, assignment.chain), 'Accepted assignment changed the eligible set');
    check(assignment.chain.includes(assignment.model), 'Observed model is outside its assigned chain');
    check(integer(assignment.physicalVariants) && assignment.physicalVariants > 0 && assignment.physicalVariants <= assignment.chain.length,
      'Accepted assignment has an incompatible physical model count');
  }
}

function validateRow(row, expected) {
  check(row && typeof row === 'object' && !Array.isArray(row), 'Attempt must be an object');
  check(row.id === expected.id && row.strategy === expected.strategy, 'Attempt order or identity does not match the plan');
  check(typeof row.passed === 'boolean' && typeof row.coordinator === 'boolean' && typeof row.overlap === 'boolean', 'Attempt outcome flags must be boolean');
  check(Array.isArray(row.workers) && row.workers.length === 2 && row.workers.every(value => typeof value === 'boolean'), 'Worker outcomes must contain two booleans');
  check(integer(row.ms) && integer(row.requests), 'Attempt time and requests must be non-negative integers');
  if (row.overlap) check(row.requests >= 2, 'Observed overlap requires at least two requests');
  if (row.passed) check(row.workers.every(Boolean) && row.coordinator && row.requests > 0, 'Accepted attempt conflicts with its outcomes or request evidence');
  check(row.tokens === null || (row.tokens && typeof row.tokens === 'object' && !Array.isArray(row.tokens)), 'Token totals must be an object or null');
  if (row.tokens !== null) {
    check(tokenFields.every(field => integer(row.tokens[field])), 'Token totals must contain non-negative integers');
    const sum = components.reduce((total, field) => add(total, row.tokens[field], 'Token total exceeds the safe integer range'), 0);
    check(row.tokens.totalTokens === sum, 'totalTokens does not match the sum of token components');
    check(row.requests > 0 || sum === 0, 'Tokens cannot be reported without a request');
  }
  check(Array.isArray(row.assignments), 'Assignments must be an array');
  const kinds = fixtures.find(fixture => fixture.id === row.id)?.workers.map(worker => worker.kind);
  check(Array.isArray(kinds) && kinds.length === 2, 'Plan fixture has invalid worker kinds');
  check(row.assignments.length <= kinds.length && new Set(row.assignments.map(assignment => assignment?.kind)).size === row.assignments.length,
    'Duplicate or extra worker assignments');
  for (const assignment of row.assignments) validateAssignment(assignment, row, kinds);
  if (row.passed) check(kinds.every(kind => row.assignments.some(assignment => assignment.kind === kind)), 'Accepted attempt lacks a worker assignment');
}

function emptySummary() {
  return {
    attempts: 0, accepted: 0,
    quality: { workers: { lookup: 0, analysis: 0 }, bothWorkers: 0, coordinator: 0, acceptedRate: null },
    overlap: 0, requests: 0, ms: 0,
    tokens: { exact: zeroTokens(), known: zeroTokens(), unknownAttempts: 0, withoutCacheRead: 0, knownWithoutCacheRead: 0 },
    tokensPerAccepted: null, withoutCacheReadPerAccepted: null, msPerAccepted: null,
    assignments: { present: 0, missing: 0, unknownModel: 0, unknownPhysicalVariants: 0,
      withMultiplePhysicalModels: 0, chainChanged: 0, primaryChanged: 0, observedModelDiffers: 0,
      chainComparisonUnavailable: 0, modelComparisonUnavailable: 0 },
  };
}

function accumulate(summary, row) {
  summary.attempts++;
  summary.accepted += Number(row.passed);
  summary.quality.workers.lookup += Number(row.workers[0]);
  summary.quality.workers.analysis += Number(row.workers[1]);
  summary.quality.bothWorkers += Number(row.workers.every(Boolean));
  summary.quality.coordinator += Number(row.coordinator);
  summary.overlap += Number(row.overlap);
  summary.requests = add(summary.requests, row.requests, 'Request total exceeds the safe integer range');
  summary.ms = add(summary.ms, row.ms, 'Duration total exceeds the safe integer range');
  if (row.tokens === null) summary.tokens.unknownAttempts++;
  else for (const key of tokenFields) summary.tokens.known[key] = add(summary.tokens.known[key], row.tokens[key], `Token total for ${key} exceeds the safe integer range`);

  const target = summary.assignments;
  target.present += row.assignments.length;
  target.missing += 2 - row.assignments.length;
  for (const assignment of row.assignments) {
    if (assignment.model == null) target.unknownModel++;
    if (assignment.physicalVariants == null) target.unknownPhysicalVariants++;
    else if (assignment.physicalVariants > 1) target.withMultiplePhysicalModels++;
    if (Array.isArray(assignment.baseline) && Array.isArray(assignment.chain) && assignment.baseline.length && sameSet(assignment.baseline, assignment.chain)) {
      target.chainChanged += Number(!sameOrder(assignment.baseline, assignment.chain));
      target.primaryChanged += Number(assignment.baseline[0] !== assignment.chain[0]);
    } else target.chainComparisonUnavailable++;
    if (assignment.model != null && Array.isArray(assignment.baseline) && assignment.baseline.length) {
      target.observedModelDiffers += Number(assignment.model !== assignment.baseline[0]);
    } else target.modelComparisonUnavailable++;
  }
}

function finish(summary) {
  const { known, unknownAttempts } = summary.tokens;
  summary.tokens.knownWithoutCacheRead = components.filter(field => field !== 'cacheRead')
    .reduce((total, field) => add(total, known[field], 'Known non-cache-read tokens exceed the safe integer range'), 0);
  if (unknownAttempts) {
    summary.tokens.exact = Object.fromEntries(tokenFields.map(field => [field, null]));
    summary.tokens.withoutCacheRead = null;
  } else {
    summary.tokens.exact = { ...known };
    summary.tokens.withoutCacheRead = summary.tokens.knownWithoutCacheRead;
  }
  summary.quality.acceptedRate = summary.attempts ? summary.accepted / summary.attempts : null;
  if (summary.accepted) {
    summary.msPerAccepted = summary.ms / summary.accepted;
    if (!unknownAttempts) {
      summary.tokensPerAccepted = known.totalTokens / summary.accepted;
      summary.withoutCacheReadPerAccepted = summary.tokens.withoutCacheRead / summary.accepted;
    }
  }
  return summary;
}

// A complete planned series is mandatory. Unknown usage keeps exact aggregate
// and per-accepted costs unknown while known subtotals remain available.
export function summarize(rows) {
  check(Array.isArray(rows) && rows.length === plan.length, 'Expected one attempt for every position in the plan');
  rows.forEach((row, index) => validateRow(row, plan[index]));
  const result = Object.fromEntries(strategies.map(strategy => [strategy, emptySummary()]));
  for (const row of rows) accumulate(result[row.strategy], row);
  return Object.fromEntries(strategies.map(strategy => [strategy, finish(result[strategy])]));
}
