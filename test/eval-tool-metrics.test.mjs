import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolMetrics } from '../scripts/eval/tool-metrics.mjs';

const call = (id, name = 'write') => ({ type: 'toolCall', id, name, arguments: { path: 'fixture.mjs' } });
const assistant = (...content) => ({ role: 'assistant', content });
const result = (toolCallId, isError = false) => ({ role: 'toolResult', toolCallId, toolName: 'write', isError, content: [{ type: 'text', text: 'observed result' }] });

test('accepted attempts survive a rejected batch that never reaches context or hook counters', () => {
  const metrics = createToolMetrics();
  metrics.acceptResponse([{ type: 'text', text: 'try a batch' }, call('stage', 'flow_stage'), call('write')]);
  assert.deepEqual(metrics.snapshot(), { attemptedToolCalls: 2, reportedToolErrors: 0, toolMetricsBaselineCallIds: 0 });
});

test('accepted response, repeated request context and terminal history count each call once', () => {
  const metrics = createToolMetrics();
  const messages = [assistant(call('one'), call('two')), result('one', true), result('two')];
  metrics.acceptResponse(messages[0].content);
  metrics.observeMessages(messages);
  metrics.observeMessages(messages);
  metrics.observeMessages([...messages, assistant({ type: 'text', text: 'done' })]);
  assert.deepEqual(metrics.snapshot(), { attemptedToolCalls: 2, reportedToolErrors: 1, toolMetricsBaselineCallIds: 0 });
});

test('a policy-denied result in real context is counted even without a tool_result hook', () => {
  const metrics = createToolMetrics();
  metrics.acceptResponse([call('denied')]);
  metrics.observeMessages([assistant(call('denied')), result('denied', true)]);
  assert.equal(metrics.snapshot().reportedToolErrors, 1);
});

test('restored assistant and orphan result IDs are excluded while the current run is counted', () => {
  const baseline = [assistant(call('old')), result('old', true), result('old-compacted', true)];
  const metrics = createToolMetrics(baseline);
  metrics.observeMessages([...baseline, assistant(call('old-compacted'), call('new')), result('new', true)]);
  metrics.acceptResponse([call('new')]);
  assert.deepEqual(metrics.snapshot(), { attemptedToolCalls: 1, reportedToolErrors: 1, toolMetricsBaselineCallIds: 2 });
});

test('a terminal tool error is counted without a subsequent model dispatch', () => {
  const metrics = createToolMetrics();
  metrics.acceptResponse([call('last')]);
  // Mirrors the agent_end/final SessionManager observation, with no new bridge request.
  metrics.observeMessages([assistant(call('last')), result('last', true), { role: 'assistant', stopReason: 'aborted', content: [] }]);
  assert.deepEqual(metrics.snapshot(), { attemptedToolCalls: 1, reportedToolErrors: 1, toolMetricsBaselineCallIds: 0 });
});

test('late error evidence and repeated terminal snapshots remain monotonic and deduplicated', () => {
  const metrics = createToolMetrics();
  metrics.observeMessages([result('late')]);
  metrics.observeMessages([result('late', true)]);
  metrics.observeMessages([assistant(call('late')), result('late', true)]);
  assert.equal(metrics.snapshot().attemptedToolCalls, 1);
  assert.equal(metrics.snapshot().reportedToolErrors, 1);
});

test('unobserved attempts and model failures are not invented as tool errors or policy blocks', () => {
  const metrics = createToolMetrics();
  metrics.acceptResponse([call('pending')]);
  metrics.observeMessages([{ role: 'assistant', stopReason: 'error', content: [] }, result('success'),
    { role: 'toolResult', toolCallId: 'text-only', content: [{ type: 'text', text: 'failed' }] }]);
  assert.equal(metrics.snapshot().reportedToolErrors, 0);
  assert.equal('policyBlockedTools' in metrics.snapshot(), false);
});

test('missing IDs, non-tool content and lookalike roles do not become counted identities', () => {
  const metrics = createToolMetrics();
  metrics.acceptResponse(['text', null, { type: 'toolCall' }, call('')]);
  metrics.observeMessages([null, { role: 'user', content: [call('untrusted')] },
    { role: 'toolResult', isError: true }, { role: 'toolResult', toolCallId: '', isError: true }]);
  assert.deepEqual(metrics.snapshot(), { attemptedToolCalls: 0, reportedToolErrors: 0, toolMetricsBaselineCallIds: 0 });
});

test('snapshots expose counts only and cannot mutate collector state', () => {
  const metrics = createToolMetrics([assistant(call('private-old-id'))]);
  metrics.acceptResponse([call('private-new-id')]);
  const snapshot = metrics.snapshot();
  snapshot.attemptedToolCalls = 99;
  assert.equal(metrics.snapshot().attemptedToolCalls, 1);
  assert.doesNotMatch(JSON.stringify(metrics.snapshot()), /private-/);
});
