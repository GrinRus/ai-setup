import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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
    await Promise.all([mkdir(project), mkdir(responses, { recursive: true })]);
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
    await promisify(execFile)(process.execPath, [launcher, runtime, config], { timeout: 50000 });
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
    console.log(JSON.stringify({ evalBridge: 'passed', scriptedCalls: summary.modelCalls }));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
