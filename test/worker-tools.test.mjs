import assert from 'node:assert/strict';
import test from 'node:test';
import { narrowWorkerTools, runnableWorkerTools, scopeWorkerPayload } from '../src/worker-tools.mjs';
import { approvePayload, guardedOptions } from '../src/request-policy.mjs';

const functionTool = name => ({ type: 'function', name, parameters: { type: 'object' } });
const completionTool = name => ({ type: 'function', function: { name, parameters: { type: 'object' } } });

test('a session narrows to its own allowed and already active tools', async () => {
  const session = names => ({ names, changes: [], getActiveTools() { return this.names; },
    async setActiveTools(value) { this.changes.push(value); this.names = [...value, 'report_issue']; } });
  const parent = session(['task', 'read', 'grep', 'write']);
  const left = session(['read', 'grep', 'glob', 'report_issue']);
  const right = session(['read', 'write', 'report_issue']);
  await Promise.all([narrowWorkerTools(left, ['read', 'write']), narrowWorkerTools(right, [])]);
  assert.deepEqual(left.names, ['read', 'report_issue']);
  assert.deepEqual(right.names, ['report_issue']);
  assert.deepEqual(parent.names, ['task', 'read', 'grep', 'write']);
  assert.equal(left.changes.length, 1);
  await narrowWorkerTools(left, ['read', 'write']);
  assert.equal(left.changes.length, 1, 'automatic OMP meta-tool does not cause an endless prompt rebuild');
  assert.equal(await narrowWorkerTools({}, ['read']), false, 'wire restriction still works on older host API');
  await assert.rejects(narrowWorkerTools({ getActiveTools: () => null, setActiveTools: async () => {} }, ['read']), /inspect/);
  await assert.rejects(narrowWorkerTools(left, ['task']), /assignment/);
});

test('a read-only worker sees only unambiguous built-in tools allowed by its contract', () => {
  const pi = { getAllTools: () => [
    { name: 'read', sourceInfo: { source: 'builtin' } },
    { name: 'grep', sourceInfo: { source: 'extension' } },
    { name: 'glob', sourceInfo: { source: 'builtin' } },
    { name: 'glob', sourceInfo: { source: 'extension' } },
  ] };
  const allowed = ['read', 'grep', 'glob', 'web_search'];
  assert.deepEqual(runnableWorkerTools(pi, allowed, { readOnly: true }), ['read']);
  assert.deepEqual(runnableWorkerTools({}, allowed, { readOnly: true }), []);
  assert.deepEqual(runnableWorkerTools(pi, allowed), ['read', 'grep', 'glob']);
});

test('only assigned function schemas are sent in Responses, Completions and Responses Lite', () => {
  const payload = { model: 'luna', tools: [functionTool('read'), functionTool('grep'), completionTool('glob'),
    { type: 'web_search' }, { type: 'function', name: 'task' }], input: [
    { type: 'message', content: 'Do not change prior content' },
    { type: 'additional_tools', role: 'developer', tools: [functionTool('read'), functionTool('write'), functionTool('report_issue')] },
  ] };
  const same = payload;
  assert.deepEqual(scopeWorkerPayload(payload, ['read']), ['read']);
  assert.equal(payload, same);
  assert.deepEqual(payload.tools.map(tool => tool.name), ['read']);
  assert.deepEqual(payload.input[1].tools.map(tool => tool.name), ['read']);
  assert.equal(payload.input[0].content, 'Do not change prior content');
  assert.deepEqual(scopeWorkerPayload(payload, ['read']), ['read']);
});

test('write permissions are preserved while unknown aliases and hosted tools are omitted', () => {
  const payload = { tools: [completionTool('write'), completionTool('read'), { type: 'custom', name: 'apply_patch' },
    { type: 'computer' }, { type: 'custom', name: 'unverified_alias' }] };
  assert.deepEqual(scopeWorkerPayload(payload, ['read', 'write', 'edit'], { nativeEditAlias: true }), ['apply_patch', 'read', 'write']);
  const unknownEdit = { tools: [{ type: 'custom', name: 'apply_patch' }, functionTool('edit')] };
  assert.deepEqual(scopeWorkerPayload(unknownEdit, ['edit']), ['edit']);
  assert.deepEqual(unknownEdit.tools.map(tool => tool.name), ['edit']);
});

test('a text-only worker cannot retain a forced tool or smuggle declarations through history', () => {
  const payload = { tools: [functionTool('read')], tool_choice: { type: 'function', name: 'read' },
    input: [{ type: 'additional_tools', tools: [functionTool('grep')] }] };
  assert.deepEqual(scopeWorkerPayload(payload, []), []);
  assert.deepEqual(payload.tools, []);
  assert.deepEqual(payload.input[0].tools, []);
  assert.equal(payload.tool_choice, 'none');
  assert.equal(scopeWorkerPayload({ model: 'fixture' }, []).length, 0);
  assert.throws(() => scopeWorkerPayload({ tools: {} }, ['read']), /declarations/);
  assert.throws(() => scopeWorkerPayload({ input: [{ type: 'additional_tools' }] }, []), /declarations/);
  assert.throws(() => scopeWorkerPayload(null, []), /payload/);
});

test('guarded transport sends the scoped payload and rejects later modifications', async () => {
  const model = { provider: 'openai-codex', id: 'luna' };
  let requests = 0;
  const original = { model: 'luna', tools: [functionTool('read'), functionTool('grep')] };
  const options = guardedOptions(model, { fetch: () => { requests++; return { status: 200 }; },
    onPayload(payload) { scopeWorkerPayload(payload, ['read']); approvePayload(payload, model, () => true); } });
  const prepared = await options.onPayload(original, model);
  assert.deepEqual(prepared.tools.map(row => row.name), ['read']);
  assert.equal((await options.fetch('https://fixture.invalid')).status, 200);
  assert.equal(requests, 1);
  const tampered = guardedOptions(model, { fetch: () => { requests++; }, onPayload(payload) {
    scopeWorkerPayload(payload, ['read']);
    approvePayload(payload, model, () => true);
    payload.tools.push(functionTool('grep'));
  } });
  await assert.rejects(tampered.onPayload({ model: 'luna', tools: [functionTool('read')] }, model), /changed after admission/);
  assert.equal(requests, 1);
});

test('conflicting or non-function declarations are never promoted to allowed tools', () => {
  const payload = { tools: [
    { type: 'function', name: 'read', function: { name: 'grep' } },
    { type: 'web_search', name: 'read' },
    functionTool('read'),
  ] };
  assert.deepEqual(scopeWorkerPayload(payload, ['read']), ['read']);
  assert.deepEqual(payload.tools, [functionTool('read')]);
});
