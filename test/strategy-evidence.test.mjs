import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimProject } from '../src/state.mjs';
import { fingerprint, reference } from '../scripts/eval/paired-plan.mjs';
import { fixtures } from '../scripts/eval/strategy-benchmark.mjs';
import { gradeAttempt } from '../scripts/eval/strategy-evidence.mjs';

test('Herdr quality requires two real child reads, ancestry, model evidence, unchanged files and complete usage', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'strategy-evidence-')));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const project = join(root, 'project');
  mkdirSync(project);
  mkdirSync(join(root, 'sessions', 'children'), { recursive: true });
  const put = (name, obj) => writeFileSync(join(root, name),
    Array.isArray(obj) ? obj.map(item => JSON.stringify(item)).join('\n') : JSON.stringify(obj));
  const fixture = fixtures[0];
  const models = reference.models.map(m => m.modelId);
  const baseline = models.map(m => reference.provider + '/' + m);
  const strategy = i => ({ name: 'balanced', version: 1, mode: 'active', physicalVariants: 2, baseline,
    chain: i ? [...baseline].reverse() : baseline });
  put('profile.json', {});
  put('overlay.json', {});
  put('attempt.json', { slot: { id: fixture.id, strategy: 'balanced' }, source: fingerprint(project),
    config: fingerprint(join(root, 'profile.json')), overlay: fingerprint(join(root, 'overlay.json')) });
  put('summary.json', { terminal: 'test', ms: 500, code: 0 });
  put('tab.json', { terminal: 'test' });
  put('observer.jsonl', [{ root: 'main', closed: false }]);
  await claimProject({ directory: join(root, 'state'), project, pid: 98765432, taskId: 'OBS-1', ownerId: 'main', policyRevision: 'x' });
  const flow = data => ({ type: 'custom', customType: 'ai-setup.flow.v1', data });
  const message = (model, text, call) => ({ type: 'message', message: { role: 'assistant', provider: reference.provider, model,
    content: [call ?? { type: 'text', text }], stopReason: call ? 'toolUse' : 'stop',
    usage: { input: 5, output: 4, cacheRead: 3, cacheWrite: 2, totalTokens: 14 } } });
  const result = (toolName, text) => ({ type: 'message', message: { role: 'toolResult', toolName, toolCallId: 'id',
    content: [{ type: 'text', text }] } });
  const events = [0, 0, 1, 0, 1, 0].flatMap((m, sequence) => ['prepared', 'post', 'headers'].map(type => ({
    type, sequence, child: sequence > 0 && sequence < 5, model: models[m], effort: 'low',
    at: sequence * 10 + (type === 'headers' ? 16 : 0), status: 200,
  })));
  put('probe.jsonl', events);
  put('sessions/main.jsonl', [{ type: 'session' }, message(models[0], '', { type: 'toolCall', id: 'id', name: 'task' }),
    ...fixture.workers.map(({ kind }, index) => flow({ assignment: { kind, index, strategy: strategy(index) } })),
    result('task'), message(models[0], fixture.workers.map(w => w.answer).join('\n'))]);
  const child = (i, file, text) => put('sessions/children/' + i + '.jsonl', [{ type: 'session', parentSession: '../main.jsonl' },
    flow({ childContract: { requirements: { kind: fixture.workers[i].kind }, models: strategy(i).chain } }),
    message(models[i], '', { type: 'toolCall', name: 'read', arguments: { path: file }, id: 'id' }),
    result('read', text), message(models[i], fixture.workers[i].answer)]);
  fixture.workers.forEach((worker, index) => child(index, worker.file));
  const accepted = await gradeAttempt(root);
  assert.equal(accepted.passed, true);
  assert.equal(accepted.mixedOverlap, true);
  assert.equal(accepted.tokens.totalTokens, 84);
  const expected = fixture.workers[1].file;
  child(1, expected + ':raw', fixture.files[expected]);
  assert.equal((await gradeAttempt(root)).passed, true);
  child(1, expected + ':raw', 'other file content');
  assert.equal((await gradeAttempt(root)).passed, false);
  child(1, 'other:raw', fixture.files[expected]);
  assert.equal((await gradeAttempt(root)).passed, false);
  child(1, 'other');
  assert.equal((await gradeAttempt(root)).passed, false);
  child(1, fixture.workers[1].file);
  put('probe.jsonl', events.slice(0, -1));
  assert.equal((await gradeAttempt(root)).tokens, null);
  put('probe.jsonl', events);
  put('project/unexpected.json', {});
  assert.equal((await gradeAttempt(root)).safe, false);
});
