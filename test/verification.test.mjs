import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

async function temporaryProject(t) {
  const root = await mkdtemp(join(tmpdir(), 'check-launch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'check.sh'), 'exit 0\n');
  return root;
}

const attempt = async (checks, command, result = {}, admission = stage) => {
  const call = event(crypto.randomUUID(), command);
  await checks.begin(call, admission, true);
  return checks.settle({ ...call, ...result }, admission);
};
const failed = { isError: true, details: { wallTimeMs: 3, exitCode: 1 } };
const absent = name => ({ isError: true, details: { wallTimeMs: 3, exitCode: 127 },
  content: [{ type: 'text', text: `bash: ${name}: No such file or directory\n\n[exit code 127]` }] });
const callHistory = command => [{ type: 'message', message: { role: 'assistant',
  content: [{ type: 'toolCall', name: 'bash', arguments: { command } }] } }];

test('a failed extra check must pass on the final inputs, even after an intermediate fix', async () => {
  let version = 'a';
  const checks = tracker(async () => version);
  checks.pin(['node --test']);
  checks.reset(['bash regression.sh']);
  await attempt(checks, 'bash regression.sh', failed);
  await attempt(checks, 'bash regression.sh');
  version = 'b';
  checks.reset(['node --test']);
  await attempt(checks, 'node --test');
  await assert.rejects(checks.confirm(false), /bash regression.sh/);
  await attempt(checks, 'bash regression.sh');
  assert.equal((await checks.confirm(false)).checks.length, 2);
});

test('review records successive failures even after losing the review binding, but cannot grant verification', async () => {
  const checks = tracker();
  const review = { stage: 'review' };
  checks.pin(['node --test']);
  checks.reset(['node --test', 'bash regression.sh']);
  await attempt(checks, 'node --test');
  await attempt(checks, 'bash regression.sh');
  await checks.enterReview();
  await attempt(checks, 'node --test', failed, review);
  await attempt(checks, 'bash regression.sh', failed, review);
  await attempt(checks, 'bash regression.sh', {}, review);
  assert.equal(checks.status.passed, 0);
  checks.reset(['node --test']);
  await attempt(checks, 'node --test');
  await checks.enterReview();
  await assert.rejects(checks.confirm(true), /bash regression.sh/);
  await attempt(checks, 'bash regression.sh');
  await assert.rejects(checks.confirm(true), /review/i);
  await checks.enterReview();
  assert.equal((await checks.confirm(true)).checks.length, 2);
});

test('only a verified missing script permits a corrected invocation, never a whitespace check alone', async t => {
  const root = await temporaryProject(t);
  const checks = tracker();
  const typo = 'bash check.shh';
  checks.restore(root);
  checks.reset([typo]);
  await attempt(checks, typo, absent('check.shh'));
  assert.deepEqual(checks.status.pending, [{ command: typo, reason: 'notStarted' }]);
  const saved = checks.requirements;
  assert.doesNotMatch(JSON.stringify(saved), /check.sh/);
  checks.restore(root, saved, callHistory(typo));
  checks.reset(['git diff --check']);
  await attempt(checks, 'git diff --check');
  await assert.rejects(checks.confirm(false), /check.shh/);
  checks.reset(['bash other.sh']);
  await attempt(checks, 'bash other.sh');
  await assert.rejects(checks.confirm(false), /check.shh/);
  checks.reset(['bash check.sh']);
  await attempt(checks, 'bash check.sh');
  assert.equal((await checks.confirm(false)).checks.length, 1);
});

test('a similar passing command cannot erase project, failed or ambiguous launch checks', async t => {
  const root = await temporaryProject(t);
  for (const [command, result, replacement, project] of [
    ['bash check.sh', absent('check.sh'), 'bash checks.sh'],
    ['bash test.shh', { ...absent('test.shh'), content: [] }, 'bash test.sh'],
    ['bash test.shh', absent('test.shh'), 'bash test.sh', true],
    ['bash test.shh', absent('test.shh'), 'sh test.sh'],
    ['bash test.shh', absent('test.shh'), 'bash best.sh'],
    ['bash test.shh', { ...absent('test.shh'), details: { exitCode: 1 } }, 'bash test.sh'],
  ]) {
    const checks = tracker();
    checks.restore(root);
    if (project) checks.pin([command]);
    checks.reset([command]);
    await attempt(checks, command, result);
    checks.reset([replacement]);
    await attempt(checks, replacement);
    await assert.rejects(checks.confirm(false), /Verification still requires/);
  }
});

test('a missing script never downgrades an earlier real failure of the same check', async t => {
  const checks = tracker();
  const root = await temporaryProject(t);
  checks.restore(root);
  checks.reset(['bash check.shh']);
  await attempt(checks, 'bash check.shh', failed);
  await attempt(checks, 'bash check.shh', absent('check.shh'));
  checks.reset(['bash check.sh']);
  await attempt(checks, 'bash check.sh');
  await assert.rejects(checks.confirm(false), /check.shh/);
});

test('restoring hashes never replays a success or accepts an unrelated historical label', async () => {
  const checks = tracker();
  await attempt(checks, 'node --test', failed);
  const saved = checks.requirements;
  checks.restore(undefined, saved, callHistory('unrelated'));
  assert.match(checks.status.pending[0].command, /^sha256:[a-f0-9]{64}$/);
  assert.equal(checks.matches(event()), false);
  checks.reset(['git diff --check']);
  await attempt(checks, 'git diff --check');
  await assert.rejects(checks.confirm(false), /sha256/);
  await attempt(checks, 'node --test');
  await checks.confirm(false);
  checks.restore(undefined, saved, callHistory('node --test'));
  await assert.rejects(checks.confirm(false), /node --test/);
  checks.restore();
  checks.reset(['git diff --check']);
  await attempt(checks, 'git diff --check');
  await checks.confirm(false);
});

test('a live history change keeps launch labels without writing them to checkpoints', async t => {
  const root = await temporaryProject(t);
  const checks = tracker();
  checks.restore(root);
  checks.reset(['bash check.shh']);
  await attempt(checks, 'bash check.shh', absent('check.shh'));
  const retained = checks.retainedRequirements;
  checks.restore();
  checks.restore(root, [], [], retained);
  assert.equal(checks.status.pending[0].command, 'bash check.shh');
  checks.reset(['bash check.sh']);
  await attempt(checks, 'bash check.sh');
  await checks.confirm(false);
  assert.deepEqual(checks.requirements, []);
});

test('a Git inspection can complement a pinned check, a compound command, or verify a routine task', async () => {
  const checks = tracker();
  for (const [command, implementation] of [['git diff --check', false], ['git diff --check && npm test', true]]) {
    checks.reset([command], implementation);
    await attempt(checks, command);
    await checks.confirm(false);
  }
  checks.pin(['npm test']);
  checks.reset(['git diff --check'], true);
  await attempt(checks, 'git diff --check');
  await assert.rejects(checks.confirm(false), /npm test/);
  await attempt(checks, 'npm test');
  assert.equal((await checks.confirm(false)).checks.length, 2);
});
