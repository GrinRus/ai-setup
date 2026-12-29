import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fingerprintProject, fingerprintTaskInputs } from '../src/evidence.mjs';
import { Verification, validateChecks } from '../src/verification.mjs';

const exec = promisify(execFile);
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

test('a recovered requirement with an unknown label binds the index as soon as its Git diff runs', async () => {
  const checks = new Verification(async (_signal, { gitIndex } = {}) => gitIndex ? 'with-index' : 'without-index');
  checks.pin(['git diff --cached --check']);
  const saved = checks.requirements;
  checks.restore(undefined, saved);
  checks.reset(['node --test'], true);
  await attempt(checks, 'node --test');
  await attempt(checks, 'git diff --cached --check');
  assert.equal(checks.status.ready, false);
  await assert.rejects(checks.confirm(false), /incomplete/u);
  await attempt(checks, 'node --test');
  assert.equal((await checks.confirm(false)).checks.length, 2);
});

test('real working and staged diff checks block whitespace and expire when the index or HEAD changes', async t => {
  const root = await realpath(await temporaryProject(t));
  const git = (...args) => exec('git', ['-C', root, ...args]);
  await git('init', '-q');
  await writeFile(join(root, 'BACKLOG.md'), '# Backlog\n\n## Сейчас\n\n### DEV-01 — Feature\n\nГотово, когда: correct.\n\n## Далее\n\n## Идеи\n\n## Готово\n');
  await writeFile(join(root, 'code.mjs'), 'export const value = 1;\n');
  await git('add', '--all');
  const checks = new Verification((signal, options) => fingerprintTaskInputs(root, 'DEV-01', signal, options));
  const required = ['node --test', 'git diff --check', 'git diff --cached --check'];
  checks.restore(root);
  checks.pin(required);
  checks.reset(required, true);

  const runGit = async command => {
    const call = event(crypto.randomUUID(), command);
    await checks.begin(call, stage, true);
    let result = call;
    try { await git(...command.split(' ').slice(1)); }
    catch (error) {
      assert.equal(typeof error.code, 'number');
      result = { ...call, isError: true, details: { wallTimeMs: 1, exitCode: error.code } };
    }
    await checks.settle(result, stage);
    return !result.isError;
  };
  const allPass = async () => {
    checks.reset(required, true);
    await attempt(checks, required[0]);
    assert.equal(await runGit(required[1]), true);
    assert.equal(await runGit(required[2]), true);
    await checks.enterReview();
    return checks.confirm(true);
  };

  // There is no HEAD before the first commit. A final blank line in a tracked
  // working file is a real diff-check failure and cannot be accepted.
  await writeFile(join(root, 'code.mjs'), 'export const value = 2;\n\n');
  await attempt(checks, required[0]);
  assert.equal(await runGit(required[1]), false);
  assert.equal(await runGit(required[2]), true);
  await assert.rejects(checks.confirm(false), /git diff --check/u);
  await writeFile(join(root, 'code.mjs'), 'export const value = 2;\n');
  await allPass();

  // Merely reading the Git status or either diff must preserve the evidence.
  const before = await fingerprintTaskInputs(root, 'DEV-01', undefined, { gitIndex: true });
  await git('status', '--porcelain');
  await git('diff', '--check');
  await git('diff', '--cached', '--check');
  assert.equal(await fingerprintTaskInputs(root, 'DEV-01', undefined, { gitIndex: true }), before);
  await checks.confirm(true);
  await git('update-index', '--assume-unchanged', 'code.mjs');
  assert.notEqual(await fingerprintTaskInputs(root, 'DEV-01', undefined, { gitIndex: true }), before);
  await git('update-index', '--no-assume-unchanged', 'code.mjs');
  assert.equal(await fingerprintTaskInputs(root, 'DEV-01', undefined, { gitIndex: true }), before);

  // A separately staged bad version is not visible in unchanged working bytes.
  const working = (await fingerprintProject(root)).digest;
  const ordinary = await fingerprintTaskInputs(root, 'DEV-01');
  await writeFile(join(root, 'code.mjs'), 'export const value = 2;\n\n');
  await git('add', 'code.mjs');
  await writeFile(join(root, 'code.mjs'), 'export const value = 2;\n');
  assert.equal((await fingerprintProject(root)).digest, working);
  assert.equal(await fingerprintTaskInputs(root, 'DEV-01'), ordinary);
  await assert.rejects(checks.confirm(true), /changed after verification/u);
  checks.reset(required, true);
  await attempt(checks, required[0]);
  assert.equal(await runGit(required[1]), true);
  assert.equal(await runGit(required[2]), false);
  await assert.rejects(checks.confirm(false), /git diff --cached --check/u);

  await git('add', 'code.mjs');
  await allPass();
  // A first commit changes the baseline used by --cached without changing
  // the working files or the staged blob identifiers.
  await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
  await assert.rejects(checks.confirm(true), /changed after verification/u);
  await allPass();
});

test('only a stable, current check can report its failed snapshot once for escalation', async () => {
  const observations = [];
  const observe = digest => observations.push(digest);
  const failure = id => ({ ...event(id), isError: true, details: { exitCode: 1, wallTimeMs: 42 } });
  let version = 'a';
  const checks = tracker(async () => version);
  await checks.begin(event('old'), stage, true);
  version = 'b';
  await checks.settle(failure('old'), stage, undefined, observe);
  await checks.begin(event('first'), stage, true);
  await checks.settle(failure('other'), stage, undefined, observe);
  await checks.settle(failure('first'), { ...stage }, undefined, observe);
  assert.deepEqual(observations, []);
  await checks.settle(failure('first'), stage, undefined, observe);
  await checks.settle(failure('first'), stage, undefined, observe);
  assert.deepEqual(observations, ['b']);
  assert.equal(checks.status.ready, false);
  await checks.begin(event('second'), stage, true);
  await checks.settle(event('second'), stage, undefined, observe);
  assert.deepEqual(observations, ['b', 'b']);
  assert.equal(checks.status.ready, true);
});

test('a late failing snapshot cannot overwrite the next attempt or trigger escalation after cancellation', async () => {
  for (const cancelled of [false, true]) {
    const controller = new AbortController();
    const waiting = Promise.withResolvers();
    let defer = false;
    const source = tracker(() => defer ? waiting.promise : Promise.resolve('same'));
    await source.begin(event('first'), stage, true);
    defer = true;
    const results = [];
    const pending = source.settle({ ...event('first'), isError: true }, stage, controller.signal,
      digest => results.push(digest));
    defer = false;
    if (cancelled) controller.abort();
    await source.begin(event('next'), stage, true);
    await source.settle(event('next'), stage);
    waiting.resolve('same');
    if (cancelled) await assert.rejects(pending, { name: 'AbortError' });
    else await pending;
    assert.deepEqual(results, []);
    assert.equal(source.status.ready, true);
  }
});
