import { commandDigest } from './check-requirements.mjs';

// This state contains digests and counters only. A timeout, cancelled call,
// provider error or a shell launch failure is not an engineering attempt.
const schemaVersion = 1;
const limit = 64;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const version = value => Number.isSafeInteger(value) && value >= 0;
const fresh = () => ({ schemaVersion, editVersion: 0, floorVersion: 0, failures: 0, required: false, checks: [] });

/** Validate an optionally persisted checkpoint without inferring a success. */
export function restoreProgress(saved) {
  if (saved === undefined || saved === null) return fresh();
  const valid = saved && typeof saved === 'object' && !Array.isArray(saved) &&
    Object.keys(saved).sort().join(',') === 'checks,editVersion,failures,floorVersion,required,schemaVersion' &&
    saved.schemaVersion === schemaVersion && version(saved.editVersion) && version(saved.floorVersion) &&
    saved.floorVersion <= saved.editVersion && Number.isInteger(saved.failures) && saved.failures >= 0 && saved.failures <= 2 &&
    typeof saved.required === 'boolean' && Array.isArray(saved.checks) && saved.checks.length <= limit &&
    saved.checks.every(entry => entry && typeof entry === 'object' && !Array.isArray(entry) &&
      Object.keys(entry).sort().join(',') === 'check,failures,input,version' && digest(entry.check) && digest(entry.input) &&
      version(entry.version) && entry.version > saved.floorVersion && entry.version <= saved.editVersion &&
      Number.isInteger(entry.failures) && entry.failures >= 1 && entry.failures <= 2) &&
    new Set(saved.checks.map(entry => entry.check)).size === saved.checks.length &&
    saved.failures === Math.max(0, ...saved.checks.map(entry => entry.failures)) &&
    (saved.required === (saved.failures === 2));
  if (!valid) throw new Error('Invalid engineering-progress checkpoint. Inspect the active task before resuming.');
  return { ...saved, checks: saved.checks.map(entry => ({ ...entry })) };
}

// Formatting and source-control inspections are useful verification but do
// not establish that an implementation approach failed.
function substantive(command) {
  const value = command.trim();
  return !!value && !/^(?:git(?:\s|$)|(?:npx\s+)?(?:prettier|eslint|stylelint|ruff|black|gofmt)(?:\s|$)|cargo\s+(?:fmt|clippy)(?:\s|$)|npm\s+run\s+(?:format|fmt|lint)(?:\s|$))/u.test(value);
}

const infrastructure = /(?:\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|AbortError|KeyboardInterrupt|rate[ -]limit(?:ed)?|too many requests|quota exhausted|insufficient quota|unauthorized|unauthenticated|authentication failed|invalid (?:credential|api key)|permission denied|service unavailable|fetch failed|timed out|timeout|cancelled by|canceled by|connection refused|connection reset)\b|\b(?:HTTP|status|error code)\s*[:=]?\s*(?:401|403|408|429|5\d\d)\b)/iu;

// Every reported failed TAP test must be an assertion. A test harness crash
// or a second failure with unknown cause leaves the entire run unclassified.
function tapAssertions(output) {
  const count = Number(output.match(/^# fail ([1-9]\d*)$/mu)?.[1]);
  if (!/^TAP version \d+$/mu.test(output) || !/^# tests [1-9]\d*$/mu.test(output) ||
      !count || !/^# cancelled 0$/mu.test(output)) return false;
  const tests = output.split(/^(?=(?:not )?ok \d+\b|# tests )/mu).filter(part => /^not ok \d+\b/mu.test(part));
  return tests.length === count && tests.every(test => /^\s*failureType:\s*['"]testCodeFailure['"]\s*$/mu.test(test) &&
    /^\s*code:\s*['"]ERR_ASSERTION['"]\s*$/mu.test(test));
}

function specAssertions(output) {
  const count = Number(output.match(/^ℹ fail ([1-9]\d*)$/mu)?.[1]);
  if (!/^ℹ tests [1-9]\d*$/mu.test(output) || !/^ℹ fail [1-9]\d*$/mu.test(output) ||
      !/^ℹ cancelled 0$/mu.test(output) || !/^✖ failing tests:\s*$/mu.test(output)) return false;
  const section = output.split(/^✖ failing tests:\s*$/mu)[1];
  const tests = section.split(/^test at .+$/mu).slice(1);
  return tests.length === count && tests.every(test => /\bAssertionError \[ERR_ASSERTION\]:/u.test(test));
}

function unittestAssertions(output) {
  const count = Number(output.match(/^FAILED \(failures=([1-9]\d*)(?:, skipped=\d+)?\)$/mu)?.[1]);
  if (!/^Ran [1-9]\d* tests? in [\d.]+s$/mu.test(output) ||
      !count || /^ERROR: /mu.test(output)) return false;
  const tests = output.split(/^(?=FAIL: )/mu).filter(part => part.startsWith('FAIL: '));
  return tests.length === count && tests.every(test => /^AssertionError(?::|$)/mu.test(test));
}

function pytestAssertions(output) {
  const summary = output.split('\n').find(line => /\b[1-9]\d* failed\b/u.test(line) && /\bin [\d.]+s\b/u.test(line));
  const count = Number(summary?.match(/\b([1-9]\d*) failed\b/u)?.[1]);
  const failures = output.match(/^FAILED\s.+$/gmu) ?? [];
  const assertions = output.match(/^E\s+(?:assert\b|AssertionError\b).+$/gmu) ?? [];
  return !!summary && !/\b[1-9]\d* errors?\b/u.test(summary) && !/^ERROR\s/mu.test(output) &&
    /short test summary info/u.test(output) && failures.length === count && assertions.length >= count;
}

function cargoAssertions(output) {
  const count = Number(output.match(/^test result: FAILED\.\s+\d+ passed;\s+([1-9]\d*) failed;/mu)?.[1]);
  if (!/^test result: FAILED\.\s+\d+ passed;\s+[1-9]\d* failed;/mu.test(output) ||
      !/^test .+ \.\.\. FAILED$/mu.test(output) || /error: could not compile/u.test(output)) return false;
  const tests = output.split(/^---- .+ stdout ----$/mu).slice(1);
  return tests.length === count && tests.every(test => /^thread .+ panicked at /mu.test(test) &&
    /\bassertion (?:.+ failed|failed:)/u.test(test));
}

/**
 * Classify only a foreground, terminal result from a declared built-in bash
 * check. The caller still verifies call identity, phase, ownership and the
 * unchanged before/after input snapshot. Failure classification requires an
 * explicitly reported assertion failure from a completed supported test run.
 * Unknown formats remain unknown, including failures of the test runner.
 */
export function checkOutcome(event) {
  const { input, details, content } = event ?? {};
  if (event?.toolName !== 'bash' || event.parentToolCallId || typeof input?.command !== 'string' ||
      !substantive(input.command) || input.async || input.name || input.notify || !details ||
      !Number.isFinite(details.wallTimeMs) || details.wallTimeMs < 0 || details.timedOut || details.async ||
      details.service || details.signal || details.aborted || details.cancelled) return 'unknown';
  const trace = details.trace?.status;
  if (trace !== undefined && (!Number.isInteger(trace) || trace < 0 || trace > 255)) return 'unknown';
  if (event.isError === false && (details.exitCode === undefined || details.exitCode === 0) &&
      (trace === undefined || trace === 0)) return 'passed';
  if (event.isError !== true || !Number.isInteger(details.exitCode) || details.exitCode <= 0 || details.exitCode >= 126 ||
      trace !== undefined && trace !== details.exitCode) return 'unknown';
  const output = Array.isArray(content) ? content.filter(row => row?.type === 'text' && typeof row.text === 'string')
    .map(row => row.text).join('\n') : '';
  if (infrastructure.test(output)) return 'unknown';
  const command = input.command.trim();
  if (details.exitCode === 1 && (tapAssertions(output) || specAssertions(output))) return 'failed';
  if (details.exitCode === 1 && /(?:^|[\s/])(?:python(?:\d+(?:\.\d+)?)?|pytest)(?:\s|$)/u.test(command) &&
      (unittestAssertions(output) || pytestAssertions(output))) return 'failed';
  if (details.exitCode === 101 && /^cargo\s+test(?:\s|$)/u.test(command) && cargoAssertions(output)) return 'failed';
  return 'unknown';
}

/**
 * Record attempts from one active task. A failure only counts after an actual
 * author edit and a changed, confirmed snapshot of the same failed check.
 * Invalid, unknown and infrastructure outcomes leave the state untouched.
 */
export function trackProgress(saved, event) {
  const state = restoreProgress(saved);
  if (!event || typeof event !== 'object') throw new Error('Missing engineering-progress event.');
  if (event.type === 'reset') return fresh();
  if (event.type === 'edit') {
    if (!Number.isSafeInteger(state.editVersion + 1)) throw new Error('Engineering-progress version overflow.');
    return { ...state, editVersion: state.editVersion + 1 };
  }
  if (event.type === 'verified' || event.type === 'escalated') {
    return { ...state, floorVersion: state.editVersion, failures: 0, required: false, checks: [] };
  }
  if (event.type !== 'check' || typeof event.command !== 'string' || !substantive(event.command) ||
      !['failed', 'passed', 'unknown'].includes(event.outcome) || !digest(event.inputDigest) ||
      event.outcome === 'unknown') return state;
  const key = commandDigest(event.command);
  const index = state.checks.findIndex(entry => entry.check === key);
  if (event.outcome === 'passed') {
    // Once required, escalation stays pending until it is actually entered or
    // all checks are confirmed on the final project inputs.
    if (state.required || index < 0) return state;
    state.checks.splice(index, 1);
    state.failures = Math.max(0, ...state.checks.map(entry => entry.failures));
    return state;
  }
  if (state.required || state.editVersion <= state.floorVersion) return state;
  const prior = state.checks[index];
  if (prior && prior.version === state.editVersion) return state;
  if (prior && prior.input === event.inputDigest) {
    // Consume this edit even if it reproduced an identical snapshot. A
    // subsequent external change cannot turn it into another author attempt.
    prior.version = state.editVersion;
    return state;
  }
  if (!prior && state.checks.length >= limit) return state;
  const entry = { check: key, input: event.inputDigest, version: state.editVersion,
    failures: prior ? Math.min(prior.failures + 1, 2) : 1 };
  if (prior) state.checks[index] = entry;
  else state.checks.push(entry);
  state.failures = Math.max(0, ...state.checks.map(row => row.failures));
  state.required = state.failures === 2;
  return state;
}
