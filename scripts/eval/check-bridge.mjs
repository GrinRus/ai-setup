import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Scripted compatibility check. Exercise the actual launch and summary paths
// without requesting a model response or touching any user's project.
export async function checkEvalBridge(runtime) {
  const dir = await mkdtemp(join(tmpdir(), 'ai-setup-bridge-'));
  try {
    const project = join(dir, 'project');
    const output = join(dir, 'output');
    const config = join(dir, 'config.json');
    const usageFixture = join(dir, 'quota.json');
    const responses = join(output, 'responses');
    await Promise.all([exec('git', ['init', '-q', project]), mkdir(responses, { recursive: true })]);
    const save = (path, value) => writeFile(path, JSON.stringify(value));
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
      save(config, { project, output, message: 'Assess the agreed migration, activate it, then pause.', maxDispatches: 3,
        totalTimeoutMs: 30000, responseTimeoutMs: 5000, usageFixture, catalog }),
      save(usageFixture, { schemaVersion: 1, synthetic: true, revision: 1, quotas }),
      save(join(responses, '0001.json'), { requestId: '0001', content: [{ type: 'toolCall', name: 'flow_stage',
        arguments: { stage: 'plan', work: 'high-risk' } }] }),
      save(join(responses, '0002.json'), { requestId: '0002', content: [{ type: 'toolCall', name: 'flow_task',
        arguments: { action: 'activate', work: 'high-risk', title: 'Example', body: 'Agreed migration.' } }] }),
      save(join(responses, '0003.json'), { requestId: '0003', content: ['Waiting for feedback.'] }),
    ]);
    const launcher = fileURLToPath(new URL('./run.mjs', import.meta.url));
    await exec(process.execPath, [launcher, runtime, config], { timeout: 50000 });
    const summary = JSON.parse(await readFile(join(output, 'summary.json'), 'utf8'));
    assert.equal(summary.status, 'finished');
    assert.deepEqual(summary.stageOverrides, {});
    const requests = await Promise.all(['0001', '0002', '0003'].map(async id =>
      JSON.parse(await readFile(join(output, 'requests', id + '.json'), 'utf8'))));
    assert.deepEqual(requests.map(request => request.logicalModel), ['worker', 'second', 'second']);
    assert.deepEqual(summary.modelCalls, { worker: 1, second: 2 });
    assert.equal(summary.reportedToolErrors, 0);
    assert.equal(summary.taskBoard.activeTaskId, 'TASK-001');
    assert.equal(summary.networkAttempts, 0);
    assert.equal(summary.policyBeforeTeardown.reviewRequired, true);
    assert.equal(summary.policyBeforeTeardown.reviewReserve.modelId, 'mock/first');
    await checkReviewedFinish(dir, launcher, runtime, usageFixture, catalog);
    console.log(JSON.stringify({ evalBridge: 'passed', scriptedCalls: summary.modelCalls }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Check both missing and stale review. A second write after review needs a
// new reviewer turn, even when the original author reruns the project tests.
async function checkReviewedFinish(dir, launcher, runtime, usageFixture, catalog) {
  const project = join(dir, 'feature');
  const output = join(dir, 'feature-output');
  const config = join(dir, 'feature.json');
  const responses = join(output, 'responses');
  await Promise.all([exec('git', ['init', '-q', project]), mkdir(responses, { recursive: true })]);
  const call = (name, args) => ({ type: 'toolCall', name, arguments: args });
  const stage = name => call('flow_stage', { stage: name });
  const finish = progress => call('flow_task', { action: 'finish', progress });
  const command = 'node --test sample.test.mjs';
  const edit = 'node regenerate.mjs';
  const verify = [call('flow_stage', { stage: 'verify', checks: [command] }), call('bash', { command })];
  const change = value => [stage('implement'), call('write', { path: 'sample.mjs', content: `export const value = ${value};\n` }), ...verify];
  const review = [stage('review'), call('read', { path: 'sample.mjs' })];
  const replies = [
    call('flow_task', { action: 'activate', work: 'feature', title: 'Example', body: 'Expose a positive value.' }),
    ...change(1), finish('Premature.'), ...review,
    ...change(2), finish('Stale review.'), ...review,
    // A project command changes the bytes without a write tool or phase
    // transition. Even this reviewer must get fresh checks before finishing.
    call('bash', { command: edit }), finish('Stale verification.'), ...verify, ...review,
    // The pinned OMP retries a blank assistant response three times. The
    // terminal blank must leave this same task open for the next user turn.
    finish('Reviewed the second revision.'), ...Array(4).fill('  '),
    finish('Both checks passed. Inspected the updated export.'), 'Reviewed value 2. Tests passed.',
  ];
  await Promise.all([
    writeFile(join(project, 'sample.test.mjs'), "import { value } from './sample.mjs';\nimport assert from 'node:assert/strict';\nassert.ok(value > 0);\n"),
    writeFile(join(project, 'regenerate.mjs'), "import { appendFile } from 'node:fs/promises';\nawait appendFile('sample.mjs', '\\n');\n"),
    writeFile(config, JSON.stringify({ project, output, allowedCommands: [command, edit],
      messages: ['Implement, revise and review the feature.', 'Your report was empty. Finish the same task and report the result.'],
      maxDispatches: replies.length, totalTimeoutMs: 30000, responseTimeoutMs: 5000, usageFixture, catalog })),
    ...replies.map((reply, index) => {
      const requestId = String(index + 1).padStart(4, '0');
      return writeFile(join(responses, requestId + '.json'), JSON.stringify({ requestId, content: [reply] }));
    }),
  ]);
  await exec(process.execPath, [launcher, runtime, config], { timeout: 50000 });
  const [summary, events, source, task, lastRequest] = await Promise.all([
    readFile(join(output, 'summary.json'), 'utf8'), readFile(join(output, 'events.jsonl'), 'utf8'),
    readFile(join(project, 'sample.mjs'), 'utf8'), readFile(join(project, 'backlog/tasks/TASK-001.md'), 'utf8'),
    readFile(join(output, 'requests', String(replies.length).padStart(4, '0') + '.json'), 'utf8'),
  ]);
  const run = JSON.parse(summary);
  assert.equal(run.status, 'finished');
  assert.equal(run.networkAttempts, 0);
  assert.equal(run.reportedToolErrors, 3);
  const tools = events.trim().split('\n').map(line => JSON.parse(line).event).filter(event => event.type === 'tool_result');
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
