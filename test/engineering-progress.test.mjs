import assert from 'node:assert/strict';
import test from 'node:test';
import { checkOutcome, restoreProgress, trackProgress } from '../src/engineering-progress.mjs';

const initial = () => restoreProgress();
const edit = state => trackProgress(state, { type: 'edit' });
const check = (state, command, outcome, n = 'a') => trackProgress(state,
  { type: 'check', command, outcome, inputDigest: n.repeat(64) });
const fail = (state, n, command = 'node --test checks.mjs') => check(state, command, 'failed', n);
const pass = (state, n, command = 'node --test checks.mjs') => check(state, command, 'passed', n);
const command = 'node --test checks.mjs';
const tap = [
  'TAP version 13', '# Subtest: a real regression', 'not ok 1 - a real regression', '  ---',
  "  failureType: 'testCodeFailure'", "  code: 'ERR_ASSERTION'", '  ...', '1..1',
  '# tests 1', '# suites 0', '# pass 0', '# fail 1', '# cancelled 0', '# skipped 0', '# todo 0', '[exit code 1]',
].join('\n');
const failed = (overrides = {}) => ({ toolName: 'bash', input: { command }, isError: true,
  details: { wallTimeMs: 42, exitCode: 1, trace: { status: 1 } }, content: [{ type: 'text', text: tap }], ...overrides });

test('two failed assertions on two distinct edited snapshots trigger one mandatory escalation', () => {
  const start = initial();
  assert.deepEqual(fail(start, 'a'), start, 'no attempt was edited');
  let state = fail(edit(start), 'a');
  assert.equal(state.failures, 1);
  assert.equal(state.required, false);
  state = fail(state, 'a');
  state = fail(edit(state), 'a');
  assert.equal(state.failures, 1, 'a repeated snapshot cannot count, even after an edit event');
  assert.equal(fail(state, 'c').failures, 1, 'an unrelated change cannot reuse a no-op edit');
  state = fail(edit(state), 'b');
  assert.equal(state.failures, 2);
  assert.equal(state.required, true);
  assert.equal(pass(state, 'b').required, true, 'an isolated successful check does not discard a required transition');
  assert.equal(trackProgress(state, { type: 'verified' }).required, false);
  assert.equal(start.editVersion, 0, 'old state remains immutable');
});

test('only the same failing check contributes, including when multiple checks alternate', () => {
  const other = 'npm test';
  let state = edit(initial());
  state = fail(state, 'a', command);
  state = fail(state, 'a', other);
  assert.equal(state.failures, 1);
  state = edit(state);
  state = fail(state, 'b', other);
  assert.equal(state.required, true);
  assert.equal(state.checks.length, 2);
  assert.doesNotMatch(JSON.stringify(state), /npm test|node --test|checks\.mjs/u);
  state = trackProgress(state, { type: 'verified' });
  assert.equal(state.failures, 0);
  assert.deepEqual(state.checks, []);
});

test('a passing rerun resets only the check that passed', () => {
  let state = fail(edit(initial()), 'a');
  state = fail(state, 'a', 'npm test');
  state = pass(state, 'a');
  assert.equal(state.checks.length, 1);
  state = fail(edit(state), 'b', 'npm test');
  assert.equal(state.required, true);
  state = trackProgress(state, { type: 'reset' });
  assert.deepEqual(state, initial());
});

test('escalation consumes old attempts and cannot retrigger without two new distinct edits', () => {
  let state = fail(edit(initial()), 'a');
  state = fail(edit(state), 'b');
  state = trackProgress(state, { type: 'escalated' });
  assert.equal(state.required, false);
  assert.equal(state.failures, 0);
  assert.deepEqual(fail(state, 'b'), state);
  state = fail(edit(state), 'c');
  assert.equal(state.failures, 1);
  state = fail(state, 'c');
  assert.equal(state.required, false);
  state = fail(edit(state), 'd');
  assert.equal(state.required, true);
});

test('unknown outcomes, malformed snapshots and non-substantive checks cannot manufacture attempts', () => {
  const state = fail(edit(initial()), 'a');
  for (const event of [
    { type: 'check', command, outcome: 'unknown', inputDigest: 'b'.repeat(64) },
    { type: 'check', command, outcome: 'failed' },
    { type: 'check', command, outcome: 'failed', inputDigest: 'not-a-digest' },
    ...['git diff --check', 'git status', 'npx prettier --check .', 'npm run lint', 'cargo fmt --check'].map(command =>
      ({ type: 'check', command, outcome: 'failed', inputDigest: 'b'.repeat(64) })),
  ]) assert.deepEqual(trackProgress(state, event), state);
});

test('checkpoints are cloned, validated and preserve a pending escalation', () => {
  let state = fail(edit(initial()), 'a');
  state = fail(edit(state), 'b');
  const snapshot = JSON.parse(JSON.stringify(state));
  const restored = restoreProgress(snapshot);
  assert.notEqual(restored, snapshot);
  assert.notEqual(restored.checks[0], snapshot.checks[0]);
  assert.equal(restored.required, true);
  for (const corrupt of [
    { ...snapshot, required: false }, { ...snapshot, failures: 0 }, { ...snapshot, schemaVersion: 2 },
    { ...snapshot, checks: [{ ...snapshot.checks[0], input: 'raw project data' }] },
    { ...snapshot, checks: [...snapshot.checks, snapshot.checks[0]] },
    { ...snapshot, checks: [{ ...snapshot.checks[0], command }] },
    { ...snapshot, floorVersion: snapshot.editVersion + 1 },
  ]) assert.throws(() => restoreProgress(corrupt), /Invalid engineering-progress checkpoint/u);
});

test('classification requires a completed TAP run with a genuine assertion failure', () => {
  assert.equal(checkOutcome(failed()), 'failed');
  assert.equal(checkOutcome(failed({ details: { wallTimeMs: 42, exitCode: 1 } })), 'failed');
  assert.equal(checkOutcome(failed({ isError: false, details: { wallTimeMs: 42, trace: { status: 0 } } })), 'passed');
  assert.equal(checkOutcome(failed({ isError: false, details: { wallTimeMs: 42, exitCode: 0 } })), 'passed');
  assert.equal(checkOutcome(failed({ content: [{ type: 'text', text: tap.replace("'ERR_ASSERTION'", "'ERR_TEST_FAILURE'") }] })), 'unknown');
  assert.equal(checkOutcome(failed({ content: [{ type: 'text', text: tap.replace('# cancelled 0', '# cancelled 1') }] })), 'unknown');
  assert.equal(checkOutcome(failed({ content: [{ type: 'text', text: tap + '\nfetch failed: HTTP 429' }] })), 'unknown');
  assert.equal(checkOutcome(failed({ content: [{ type: 'text', text: tap + '\nECONNRESET' }] })), 'unknown');
});

test('timeouts, launch failures, backgrounds, unrelated processes and Git/format checks stay unknown', () => {
  for (const event of [
    failed({ details: { wallTimeMs: 42, exitCode: 1, timedOut: true } }),
    failed({ details: { wallTimeMs: 42, exitCode: 127 } }),
    failed({ details: { wallTimeMs: 42, exitCode: 1, trace: { status: 0 } } }),
    failed({ details: { wallTimeMs: 42, exitCode: 1, signal: 'SIGTERM' } }),
    failed({ details: { wallTimeMs: 42, exitCode: 1, service: {} } }),
    failed({ details: { wallTimeMs: 42, exitCode: 1, async: {} } }),
    failed({ details: { exitCode: 1 } }), failed({ parentToolCallId: 'worker' }),
    failed({ input: { command, async: true } }), failed({ input: { command, notify: true } }),
    failed({ input: { command: 'git diff --check' } }), failed({ input: { command: 'npm run format' } }),
    failed({ toolName: 'edit' }), failed({ isError: undefined }),
    failed({ content: [{ type: 'text', text: 'Permission denied [exit code 1]' }] }),
  ]) assert.equal(checkOutcome(event), 'unknown');
});

const spec = [
  '✖ regression (1ms)', 'ℹ tests 1', 'ℹ suites 0', 'ℹ pass 0', 'ℹ fail 1', 'ℹ cancelled 0',
  'ℹ skipped 0', 'ℹ todo 0', '', '✖ failing tests:', '', 'test at example.test.mjs:4:1',
  '✖ regression (1ms)', '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
].join('\n');
const unittest = [
  'F', '======================================================================', 'FAIL: test_one (test.Example)',
  '----------------------------------------------------------------------', 'Traceback (most recent call last):',
  'AssertionError: 1 != 2', '', '----------------------------------------------------------------------', 'Ran 1 test in 0.001s', '',
  'FAILED (failures=1)',
].join('\n');
const pytest = [
  'F [100%]', '=================================== FAILURES ===================================',
  '__________________________________ test_one __________________________________', '>       assert 1 == 2',
  'E       assert 1 == 2', 'test_one.py:2: AssertionError',
  '=========================== short test summary info ============================',
  'FAILED test_one.py::test_one', '1 failed in 0.06s',
].join('\n');
const cargo = [
  'running 1 test', 'test regression ... FAILED', '', 'failures:', '', '---- regression stdout ----',
  "thread 'regression' panicked at src/lib.rs:3:5:", 'assertion `left == right` failed', '  left: 1',
  ' right: 2', '', 'failures:', '    regression', '',
  'test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
  'error: test failed, to rerun pass `--lib`',
].join('\n');
const withOutput = (command, output) => failed({ input: { command }, content: [{ type: 'text', text: output }] });

test('Node spec, unittest, pytest and cargo report completed assertion failures', () => {
  for (const [command, output] of [
    ['node --test --test-reporter=spec', spec], ['python3 -m unittest', unittest],
    ['python3 -m pytest -q', pytest], ['pytest -q', pytest],
  ]) assert.equal(checkOutcome(withOutput(command, output)), 'failed', command);
  assert.equal(checkOutcome({ ...withOutput('cargo test --offline', cargo),
    details: { wallTimeMs: 42, exitCode: 101, trace: { status: 101 } } }), 'failed');
});

test('mixed test failures, infrastructure errors and unmatched runner formats stay unknown', () => {
  assert.equal(checkOutcome(withOutput(command, spec + '\ntest at other.test.mjs:1:1\n✖ test\n  TypeError: network\n')), 'unknown');
  assert.equal(checkOutcome(withOutput(command, spec.replace('ℹ fail 1', 'ℹ fail 2'))), 'unknown');
  assert.equal(checkOutcome(withOutput('python3 -m unittest', unittest.replace('failures=1', 'failures=1, errors=1'))), 'unknown');
  assert.equal(checkOutcome(withOutput('python3 -m pytest', pytest.replace('1 failed in', '1 failed, 1 error in'))), 'unknown');
  assert.equal(checkOutcome(withOutput('python3 -m pytest', pytest.replace('1 failed in', '2 failed in'))), 'unknown');
  assert.equal(checkOutcome(withOutput('python3 -m pytest', pytest + '\nERROR test_other.py\n')), 'unknown');
  const rust = output => ({ ...withOutput('cargo test', output), details: { wallTimeMs: 42, exitCode: 101 } });
  assert.equal(checkOutcome(rust(cargo + '\nerror: could not compile crate\n')), 'unknown');
  assert.equal(checkOutcome(withOutput('npm test', cargo)), 'unknown');
  assert.equal(checkOutcome(rust(cargo.replace('assertion `left == right` failed', 'other panic'))), 'unknown');
  assert.equal(checkOutcome(withOutput('cargo test', cargo)), 'unknown', 'cargo failure exit is 101');
  assert.equal(checkOutcome({ ...withOutput(command, tap), details: { wallTimeMs: 42, exitCode: 2 } }), 'unknown');
  assert.equal(checkOutcome(withOutput('pytest -q', pytest + '\nHTTP 429')), 'unknown');
  assert.equal(checkOutcome(withOutput(command, tap + '\nnot ok 2 - other\n  failureType: testCodeFailure\n')), 'unknown');
  assert.equal(checkOutcome(withOutput(command, tap.replace('# fail 1', '# fail 2'))), 'unknown');
});
