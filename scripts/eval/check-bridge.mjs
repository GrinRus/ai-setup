import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { attachProject } from '../../src/project.mjs';

const exec = promisify(execFile);
const launcher = fileURLToPath(new URL('./run.mjs', import.meta.url));
const save = (path, value) => writeFile(path, JSON.stringify(value));
const call = (name, args) => ({ type: 'toolCall', name, arguments: args });
const stage = name => call('flow_stage', { stage: name });
const finish = progress => call('flow_task', { action: 'finish', progress });
const verify = (...checks) => [call('flow_stage', { stage: 'verify', checks }), ...checks.map(command => call('bash', { command }))];

async function scripted(runtime, settings, replies) {
  const { output } = settings;
  const config = join(output, 'config.json');
  const responses = join(output, 'responses');
  await mkdir(responses, { recursive: true });
  await Promise.all([
    save(config, { ...settings, maxDispatches: replies.length, totalTimeoutMs: 30000, responseTimeoutMs: 5000 }),
    ...replies.map((reply, index) => {
      const requestId = String(index + 1).padStart(4, '0');
      return save(join(responses, requestId + '.json'), { requestId, content: [reply] });
    }),
  ]);
  await exec(process.execPath, [launcher, runtime, config], { timeout: 50000 });
  const [summary, events] = await Promise.all([
    readFile(join(output, 'summary.json'), 'utf8'), readFile(join(output, 'events.jsonl'), 'utf8'),
  ]);
  const run = JSON.parse(summary);
  assert.equal(run.status, 'finished');
  assert.equal(run.networkAttempts, 0);
  const tools = events.trim().split('\n').map(line => JSON.parse(line).event).filter(event => event.type === 'tool_result');
  return { run, tools };
}

// Scripted compatibility check. Exercise the actual launch and summary paths
// without requesting a model response or touching any user's project.
export async function checkEvalBridge(runtime) {
  const dir = await mkdtemp(join(tmpdir(), 'ai-setup-bridge-'));
  try {
    const project = join(dir, 'project');
    const output = join(dir, 'output');
    const usageFixture = join(dir, 'quota.json');
    const observedAt = new Date().toISOString();
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();
    const capacities = { first: 0.1, second: 0.9, worker: 0.6, light: 0.99 };
    const catalog = Object.keys(capacities).map(id => ({
      id, tier: id === 'worker' ? 'standard' : id === 'light' ? 'economy' : 'strong',
    }));
    const quotas = Object.entries(capacities).map(([poolId, remainingFraction]) => ({
      poolId, observedAt, source: 'eval-synthetic-quota', windows: [{ id: 'daily', resetAt, remainingFraction }],
    }));
    await Promise.all([
      exec('git', ['init', '-q', project]),
      save(usageFixture, { schemaVersion: 1, synthetic: true, revision: 1, quotas }),
    ]);
    const launch = (settings, replies) => scripted(runtime, { usageFixture, catalog, ...settings }, replies);
    const { run: summary } = await launch({ project, output, message: 'Assess the agreed migration, activate it, then pause.' }, [
      call('flow_stage', { stage: 'plan', work: 'high-risk' }),
      call('flow_task', { action: 'activate', work: 'high-risk', title: 'Example', body: 'Agreed migration.' }),
      'Waiting for feedback.',
    ]);
    assert.deepEqual(summary.stageOverrides, {});
    const requests = await Promise.all(['0001', '0002', '0003'].map(async id =>
      JSON.parse(await readFile(join(output, 'requests', id + '.json'), 'utf8'))));
    assert.deepEqual(requests.map(request => request.logicalModel), ['worker', 'second', 'second']);
    assert.deepEqual(summary.modelCalls, { worker: 1, second: 2 });
    assert.equal(summary.reportedToolErrors, 0);
    assert.equal(summary.taskBoard.activeTaskId, 'TASK-001');
    assert.equal(summary.policyBeforeTeardown.reviewRequired, true);
    assert.equal(summary.policyBeforeTeardown.reviewReserve.modelId, 'mock/first');
    await checkReviewedFinish(dir, launch);
    await checkRetainedFailures(dir, launch);
    console.log(JSON.stringify({ evalBridge: 'passed', scriptedCalls: summary.modelCalls }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Check both missing and stale review. A second write after review needs a
// new reviewer turn, even when the original author reruns the project tests.
async function checkReviewedFinish(dir, launch) {
  const project = join(dir, 'feature');
  const output = join(dir, 'feature-output');
  const command = 'node --test sample.test.mjs';
  const edit = 'node regenerate.mjs';
  const checks = verify(command);
  const change = value => [stage('implement'), call('write', { path: 'sample.mjs', content: `export const value = ${value};\n` }), ...checks];
  const review = [stage('review'), call('read', { path: 'sample.mjs' })];
  const replies = [
    call('flow_task', { action: 'activate', work: 'feature', title: 'Example', body: 'Expose a positive value.' }),
    ...change(1), finish('Premature.'), ...review,
    ...change(2), finish('Stale review.'), ...review,
    // A project command changes the bytes without a write tool or phase
    // transition. Even this reviewer must get fresh checks before finishing.
    call('bash', { command: edit }), finish('Stale verification.'), ...checks, ...review,
    // The pinned OMP retries a blank assistant response three times. The
    // terminal blank must leave this same task open for the next user turn.
    finish('Reviewed the second revision.'), ...Array(4).fill('  '),
    finish('Both checks passed. Inspected the updated export.'), 'Reviewed value 2. Tests passed.',
  ];
  await exec('git', ['init', '-q', project]);
  await Promise.all([
    writeFile(join(project, 'sample.test.mjs'), "import { value } from './sample.mjs';\nimport assert from 'node:assert/strict';\nassert.ok(value > 0);\n"),
    writeFile(join(project, 'regenerate.mjs'), "import { appendFile } from 'node:fs/promises';\nawait appendFile('sample.mjs', '\\n');\n"),
  ]);
  const { run, tools } = await launch({ project, output, allowedCommands: [command, edit],
    messages: ['Implement, revise and review the feature.', 'Your report was empty. Finish the same task and report the result.'] }, replies);
  const [source, task, lastRequest] = await Promise.all([
    readFile(join(project, 'sample.mjs'), 'utf8'), readFile(join(project, 'backlog/tasks/TASK-001.md'), 'utf8'),
    readFile(join(output, 'requests', String(replies.length).padStart(4, '0') + '.json'), 'utf8'),
  ]);
  assert.equal(run.reportedToolErrors, 3);
  assert.deepEqual(tools.filter(event => event.toolName === 'bash' && !event.isError).map(event => event.input.command),
    [command, command, edit, command]);
  const results = tools.filter(event => event.toolName === 'flow_task');
  assert.deepEqual(results.map(result => result.isError), [false, true, true, true, false, false]);
  for (const result of results.slice(1, 3)) assert.match(result.details.reason, /review/i);
  assert.match(results[3].details.reason, /verif/i);
  for (const result of results.slice(4)) {
    assert.equal(result.details.status, 'completion_pending');
    assert.equal(result.details.activeTaskId, 'TASK-001');
  }
  const attempts = JSON.parse(lastRequest).context.messages.filter(message => message.role === 'assistant'
    && message.content.some(item => item.name === 'flow_task' && item.arguments?.action === 'finish'));
  assert.deepEqual(attempts.map(message => [message.provider, message.model, message.stopReason]),
    ['worker', 'worker', 'second', 'second', 'second'].map(model => ['mock', model, 'toolUse']));
  assert.deepEqual(run.terminalAnswers.map(answer => answer.model), ['second', 'second']);
  assert.equal(run.terminalAnswers[0].content[0].text.trim(), '');
  assert.equal(run.taskBoard.activeTaskId, null);
  assert.equal(run.taskBoard.tasks[0].section, 'Готово');
  assert.equal(source.trim(), 'export const value = 2;');
  assert.ok(source.endsWith('\n\n'), 'The fixture changed a Git-visible file during review.');
  assert.doesNotMatch(task, /Premature|Stale review|Stale verification|Reviewed the second revision/);
  assert.match(task, /Inspected the updated export/);
  console.log(JSON.stringify({ nativeFinish: 'passed', missingReview: 'blocked', staleReview: 'blocked',
    staleVerification: 'blocked', blankReport: 'retained task', reviewerFinish: 'passed' }));
}

// A new OMP process must retain a failed regression but never grant credit
// for old passes. Correcting an unstarted script must still be possible.
async function checkRetainedFailures(dir, launch) {
  const project = join(dir, 'checks');
  const required = 'bash check.sh', extra = 'bash regression.sh', typo = 'bash check.shh';
  const fixture = { project, allowedCommands: [required, extra, typo] };
  await exec('git', ['init', '-q', project]);
  await Promise.all([
    attachProject(project, { apply: true, requiredChecks: [required] }),
    writeFile(join(project, 'check.sh'), 'test -s value.txt\n'),
    // Same exit as a missing script, but the script really ran and failed.
    writeFile(join(project, 'regression.sh'), 'grep -qx fixed value.txt || exit 127\n'),
    writeFile(join(project, 'value.txt'), 'wrong\n'),
  ]);
  const first = await launch({ ...fixture, output: join(dir, 'before'), message: 'Reproduce the regression, then pause.' }, [
    call('flow_task', { action: 'activate', work: 'feature', title: 'Regression', body: 'Correct the value.' }),
    ...verify(required, extra), 'The extra regression failed.',
  ]);
  assert.equal(first.run.taskBoard.activeTaskId, 'TASK-001');
  assert.equal(first.run.reportedToolErrors, 1);
  const outcomes = tools => tools.filter(tool => tool.toolName === 'bash')
    .map(tool => [tool.input.command, tool.isError ? tool.details.exitCode : 0]);
  assert.deepEqual(outcomes(first.tools), [[required, 0], [extra, 127]]);

  const review = [stage('review'), call('read', { path: 'value.txt' })];
  const { run, tools } = await launch({ ...fixture, output: join(dir, 'after'), message: 'Fix the same task, verify and review.',
    resumeSnapshot: first.run.snapshot, resumeRevision: first.run.flow.revision }, [
    ...verify(required), ...review, finish('Dropped regression.'),
    stage('implement'), call('write', { path: 'value.txt', content: 'fixed\n' }),
    ...verify(extra), ...review, finish('Omitted required check.'),
    ...verify(typo), ...verify(required, extra), ...review, finish('Both checks passed.'), 'Reviewed the fix.',
  ]);
  const attempts = tools.filter(tool => tool.toolName === 'flow_task');
  assert.deepEqual(attempts.map(tool => tool.details.status), ['blocked', 'blocked', 'completion_pending']);
  assert.ok(attempts[0].details.reason.includes(extra));
  assert.ok(attempts[1].details.reason.includes(required));
  assert.deepEqual(outcomes(tools), [[required, 0], [extra, 0], [typo, 127], [required, 0], [extra, 0]]);
  assert.equal(run.reportedToolErrors, 3);
  assert.equal(run.taskBoard.activeTaskId, null);
  assert.equal(run.taskBoard.tasks[0].section, 'Готово');
  console.log(JSON.stringify({ nativeChecks: 'passed', droppedRegressionAfterRestart: 'blocked',
    omittedProjectCheck: 'blocked', correctedLaunch: 'passed' }));
}
