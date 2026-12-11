import test from 'node:test';
import assert from 'node:assert/strict';
import { Verification, validateChecks } from '../src/verification.mjs';

const stage = { stage: 'verify' };
const event = (id = 'a', command = 'node --test') => ({
  toolName: 'bash', toolCallId: id, input: { command }, isError: false, details: { wallTimeMs: 5 },
});
function tracker(snapshot = async () => 'a') {
  const checks = new Verification(snapshot);
  checks.reset(['node --test']);
  return checks;
}

test('only declared commands can qualify, and a declaration alone has no evidence', async () => {
  for (const checks of [[], 'cmd', ['  '], ['test', null]]) assert.throws(() => validateChecks(checks), /nonempty/u);
  const checks = tracker();
  assert.equal(checks.matches(event()), true);
  assert.equal(checks.matches(event('a', 'git status')), false);
  assert.equal(checks.matches({ ...event(), toolName: 'python' }), false);
  await checks.settle(event(), stage);
  await assert.rejects(checks.confirm(false), /incomplete/u);
});

test('native checks require foreground completion from the same direct built-in bash call', async () => {
  for (const extra of [{ exitCode: 1 }, { timedOut: true }, { service: {} }, { async: { state: 'running' } },
    { wallTimeMs: undefined }, { wallTimeMs: -1 }]) {
    const checks = tracker();
    await checks.begin(event(), stage, true);
    await checks.settle({ ...event(), details: { wallTimeMs: 5, ...extra } }, stage);
    assert.equal(checks.status.ready, false);
  }
  for (const [call, result, builtin, admission] of [
    [event(), event('b'), true, stage],
    [event(), event(), true, { ...stage }],
    [event(), event(), false, stage],
    [event(), { ...event(), isError: undefined }, true, stage],
    [event(), { ...event(), parentToolCallId: 'p' }, true, stage],
    [{ ...event(), parentToolCallId: 'p' }, event(), true, stage],
    ...['async', 'name', 'notify'].map(key => [{ ...event(), input: { ...event().input, [key]: true } }, event(), true, stage]),
  ]) {
    const checks = tracker();
    await checks.begin(call, stage, builtin);
    await checks.settle(result, admission);
    assert.equal(checks.status.ready, false);
  }
});

test('checks from different project versions cannot be combined', async () => {
  let version = 'a';
  const checks = tracker(async () => version);
  checks.reset(['one', 'two']);
  for (const command of ['one', 'two']) {
    const call = event(command, command);
    await checks.begin(call, stage, true);
    await checks.settle(call, stage);
    version = 'b';
  }
  await assert.rejects(checks.confirm(false), /incomplete/u);
  await checks.begin(event('3', 'one'), stage, true);
  version = 'c';
  await assert.rejects(checks.settle(event('3', 'one'), stage), /during verification/u);
  assert.equal(checks.status.passed, 0);
});

test('a superseded attempt, aborted snapshot or late result cannot publish a pass', async () => {
  const abort = new AbortController();
  const checks = tracker();
  await checks.begin(event(), stage, true);
  await checks.begin(event('b'), stage, true);
  await checks.settle(event(), stage);
  assert.equal(checks.status.ready, false);
  const settling = checks.settle(event('b'), stage, abort.signal);
  abort.abort();
  await assert.rejects(settling, /abort/i);
  await checks.settle(event('b'), stage);
  assert.equal(checks.status.ready, false);
  await checks.begin(event(), stage, true);
  const late = checks.settle(event(), stage);
  checks.reset();
  await late;
  assert.equal(checks.status.required, 0);
});

test('each review admission checks current inputs even when resuming the same phase', async () => {
  let version = 'a';
  const checks = tracker(async () => version);
  await checks.begin(event(), stage, true);
  await checks.settle(event(), stage);
  await checks.enterReview();
  assert.equal(checks.status.reviewBound, true);
  version = 'b';
  await checks.enterReview();
  version = 'a';
  await assert.rejects(checks.confirm(true), /verif/u);
});
