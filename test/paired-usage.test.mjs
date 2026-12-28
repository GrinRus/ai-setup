import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { slots } from '../scripts/eval/paired-plan.mjs';
import { aggregateRows, compareVariantSummaries, matchedUsage, pairedUsage, qualityIsVerified, summarizeVariants } from '../scripts/eval/paired-usage.mjs';

const start = Date.parse('2026-01-01T00:00:00Z');
const at = offset => new Date(start + offset).toISOString();
const phase = (number, offset) => ({ type: 'send', id: 'phase' + number, at: start + offset });
const checkpoint = (stage, offset) => ({
  type: 'custom', id: 's' + offset, customType: 'ai-setup.flow.v1', timestamp: at(offset), data: { stage },
});
const request = (model, effort, offset) => ({
  type: 'request', model, effort, payloadModelVerified: true, at: start + offset,
});
const assistant = (id, model, offset, usage, stopReason = 'toolUse') => ({
  type: 'message', id, timestamp: at(offset),
  message: { role: 'assistant', provider: 'openai-codex', model, usage, stopReason,
    providerPayload: { secret: 'private-provider-data' }, content: [{ text: 'private-prompt' }] },
});
const luna = 'gpt-6-luna', astra = 'gpt-6.3-astra';
const tokens = (input, output, cacheRead, cacheWrite, extra = {}) => ({
  input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite, ...extra,
});

test('preserves cache and reported reasoning while grouping task, stage, model and effort', () => {
  const rows = [
    checkpoint('plan', 10),
    assistant('a', luna, 30, tokens(80, 10, 5, 0, { reasoningTokens: 2 })),
    checkpoint('review', 40),
    assistant('b', astra, 60, tokens(20, 4, 50, 0)),
    checkpoint('implement', 80),
    assistant('c', luna, 100, tokens(15, 5, 9, 1, { reasoningTokens: 3 })),
  ];
  const result = aggregateRows([{ main: true, rows }], [phase(1, 0), phase(2, 70)],
    [{ ...request(luna, 'low', 20), serviceTier: 'none' }, request(astra, 'low', 50), request(luna, 'high', 90)]);
  assert.equal(result.complete, true);
  assert.deepEqual(result.totals.totals, {
    input: 115, output: 19, cacheRead: 64, cacheWrite: 1, totalTokens: 199, reasoningTokens: null,
  });
  assert.equal(result.totals.observed.reasoningTokens, 5);
  assert.equal(result.totals.missing.reasoningTokens, 1);
  assert.deepEqual(result.byTask.map(row => [row.task, row.usage.totals.input]), [[1, 100], [2, 15]]);
  const review = result.byGroup.find(row => row.task === 1 && row.stage === 'review');
  assert.equal(review.model, 'openai-codex/' + astra);
  assert.equal(review.usage.totals.cacheRead, 50);
  assert.equal(result.requests.find(row => row.task === 2).effort, 'high');
  assert.equal(result.requests.find(row => row.task === 2).stage, 'implement');
  assert.equal(result.requests.find(row => row.stage === 'plan').serviceTier, 'none');
  assert.equal(result.requests.find(row => row.stage === 'review').serviceTier, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /private-provider-data|private-prompt/);
});

test('list timing needs a matching coordinator call, result and assignment and excludes private fields', () => {
  const call = assistant('entry', luna, 22, tokens(1, 1, 1, 0));
  call.message.content = [{ type: 'toolCall', id: 'private-id', name: 'flow_task', arguments: { action: 'list' } }];
  const result = { type: 'message', timestamp: at(25), message: { role: 'toolResult', toolName: 'flow_task',
    toolCallId: 'private-id', isError: false, details: { tasks: ['private-body'] } } };
  const timing = { type: 'task-list', at: start + 24, attempts: 2, outcome: 'ok', queueMs: 1,
    elapsedMs: 5003, readMs: 5002, pending: [], path: 'private-path' };
  const analyze = (probes, rows = [call, result]) => aggregateRows([{ main: true, rows }],
    [phase(1, 0), phase(2, 20)], probes).taskList;
  const matched = analyze([timing]);
  assert.equal(matched.status, 'matched');
  assert.deepEqual(matched.timings, [{ task: 2, attempts: 2, outcome: 'ok', queueMs: 1,
    elapsedMs: 5003, readMs: 5002, pending: [] }]);
  assert.doesNotMatch(JSON.stringify(matched), /private/);
  assert.equal(analyze([]).status, 'unverified');
  assert.equal(analyze([], []).status, 'not-called');
  assert.equal(analyze([timing], [call]).status, 'mismatch');
  assert.equal(analyze([timing], [call, result, result]).status, 'mismatch');
  for (const change of [{ pending: ['private'] }, { at: start + 1 }, { outcome: 'timeout' }, { attempts: 3 }]) {
    const invalid = analyze([{ ...timing, ...change }]);
    assert.equal(invalid.status, 'mismatch');
    assert.equal(invalid.timings, null);
  }
  result.message.isError = true;
  const failed = analyze([{ ...timing, outcome: 'timeout', pending: ['state'] }]);
  assert.equal(failed.status, 'matched');
  assert.equal(failed.errors, 1);
});

test('quality acceptance is unknown when comparison or observation evidence is missing', () => {
  const data = {
    run: { finished: true, inputs: 'digest', observed: true, unsafe: false, projectFiles: true,
      promptsMatch: true, hintObservedAsExpected: true, answers: 1, helperRecords: 0, startsOnLuna: [true] },
    measured: { coverage: { preparedRequests: 1 }, complete: true },
    probes: [{ type: 'prompt' }], result: { answers: 1, requests: 1 }, summary: { answers: 1 },
    verified: { unchanged: true, requestedThinking: 'low', budget: { providerRequests: 84 } }, effort: ['low'],
  };
  assert.equal(qualityIsVerified(data), true);
  for (const change of [
    { verified: { ...data.verified, unchanged: false } },
    { measured: { ...data.measured, complete: false } },
    { measured: { ...data.measured, coverage: { preparedRequests: 1, serviceTierMatched: false } } },
    { result: { answers: 1, requests: 0 } },
    { probes: [] }, { effort: ['high'] },
    { run: { ...data.run, unsafe: true } }, { run: { ...data.run, observed: false } },
  ]) assert.equal(qualityIsVerified({ ...data, ...change }), false);
});

test('missing tokens and aborted or failed responses remain unknown even if reported as zero', () => {
  const rows = [checkpoint('implement', 10),
    assistant('a', luna, 30, tokens(12, 0, 0, 0), 'aborted'),
    assistant('b', luna, 50, { input: 4, output: 3, totalTokens: 7 }, 'error')];
  const result = aggregateRows([{ main: true, rows }], [phase(1, 0)],
    [request(luna, 'low', 20), request(luna, 'low', 40)]);
  assert.equal(result.complete, true);
  assert.equal(result.totals.records, 2);
  assert.equal(result.totals.aborted, 1);
  assert.equal(result.totals.errors, 1);
  assert.equal(result.totals.totals.input, null);
  assert.equal(result.totals.observed.input, 16);
  assert.equal(result.totals.missing.input, 2);
  assert.equal(result.totals.totals.cacheRead, null);
});

test('diagnostic counters distinguish transport, provider, usage and orchestration without copying raw errors', () => {
  const errors = ['socket connection was closed', 'invalid_prompt', 'unexpected'];
  const rows = errors.map((message, i) => {
    const entry = assistant('e' + i, luna, i + 1, tokens(0, 0, 0, 0), 'error');
    entry.message.errorMessage = 'PRIVATE DATA ' + message;
    return entry;
  });
  rows[2].message.content = ['read', 'flow_stage'].map(name => ({ type: 'toolCall', name }));
  rows.push({ type: 'message', message: { role: 'toolResult', toolName: 'flow_stage',
    details: { usageDiagnostics: [{ code: 'incomplete-usage-refresh-failed' }] } } });
  const result = aggregateRows([{ main: true, rows }], [phase(1, 0)], []);
  assert.deepEqual(result.signals, { connectionClosed: 1, invalidPrompt: 1, otherErrors: 1, mixedFlowCalls: 1, quotaRefreshFailed: 1 });
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE DATA/u);
});

test('partial histories and unequal request counts never appear as exact totals', () => {
  const rows = [checkpoint('implement', 10), assistant('a', luna, 30, tokens(10, 3, 5, 0))];
  const probes = [request(luna, 'low', 20), request(luna, 'low', 25)];
  const missingResponse = aggregateRows([{ main: true, rows }], [phase(1, 0)], probes);
  assert.equal(missingResponse.complete, false);
  assert.equal(missingResponse.coverage.responseCountMatchesPrepared, false);
  assert.equal(missingResponse.totals.totals.input, null);
  assert.equal(missingResponse.totals.observed.input, 10);
  const partial = aggregateRows([{ main: true, rows }], [phase(1, 0)], probes.slice(0, 1), false);
  assert.equal(partial.complete, false);
  assert.equal(partial.totals.totals.output, null);
});

test('equal totals do not conceal a changed response model or unverified payload', () => {
  const rows = [checkpoint('implement', 10), assistant('a', astra, 30, tokens(10, 3, 5, 0))];
  const mismatch = aggregateRows([{ main: true, rows }], [phase(1, 0)], [request(luna, 'low', 20)]);
  assert.equal(mismatch.coverage.responseCountMatchesPrepared, true);
  assert.equal(mismatch.coverage.sameAttribution, false);
  assert.equal(mismatch.totals.totals.input, null);
  const unknown = aggregateRows([{ main: true, rows }], [phase(1, 0)],
    [{ ...request(astra, 'low', 20), payloadModelVerified: undefined }]);
  assert.equal(unknown.coverage.sameAttribution, true);
  assert.equal(unknown.coverage.payloadsVerified, false);
  assert.equal(unknown.requests[0].payloadModelVerified, null);
  assert.equal(unknown.complete, false);
});

test('compares ordered request and transport models, and leaves older uninstrumented runs unknown', () => {
  const rows = [checkpoint('implement', 10), assistant('a', luna, 30, tokens(10, 3, 5, 0)),
    assistant('b', astra, 50, tokens(8, 2, 0, 0))];
  const requests = [request(luna, 'low', 20), request(astra, 'low', 40)];
  const run = probes => aggregateRows([{ main: true, rows }], [phase(1, 0)], probes);
  const previous = run(requests);
  assert.equal(previous.coverage.transportStatus, 'unverified');
  assert.equal(previous.complete, true);
  const empty = aggregateRows([{ main: true, rows: [] }], [], [{ type: 'transport-instrumented' }]);
  assert.equal(empty.coverage.transportStatus, 'no-dispatch');
  assert.equal(empty.coverage.payloadsVerified, null);
  const matched = run([requests[0], { type: 'transport', model: luna }, requests[1], { type: 'transport', model: astra }]);
  assert.equal(matched.coverage.transportStatus, 'matched');
  assert.equal(matched.complete, true);
  assert.deepEqual(matched.coverage.transport, [
    { model: 'openai-codex/' + luna, observed: 1 }, { model: 'openai-codex/' + astra, observed: 1 },
  ]);
  for (const entries of [
    [{ type: 'transport', model: luna }],
    [{ type: 'transport', model: astra }, { type: 'transport', model: luna }],
    [{ type: 'transport', model: 'PRIVATE' }, { type: 'transport', model: astra }],
    [{ type: 'transport-instrumented' }],
  ]) {
    const item = run([...requests, ...entries]);
    assert.equal(item.coverage.transportStatus, 'mismatch');
    assert.equal(item.complete, false);
    assert.equal(item.totals.totals.input, null);
    assert.doesNotMatch(JSON.stringify(item), /PRIVATE/);
  }
});

test('per-accepted-task results include all finished attempts and require complete evidence', () => {
  const rows = [checkpoint('implement', 10), assistant('a', luna, 30, tokens(10, 3, 5, 0))];
  const source = aggregateRows([{ main: true, rows }], [phase(1, 0)], [request(luna, 'low', 20)]);
  const run = { scenario: 'B11', variant: 'A', complete: true, reserved: true,
    quality: { acceptedTasks: 1, acceptedHistory: true }, _bucket: source._bucket };
  let pair = summarizeVariants([run, { ...run, quality: { acceptedTasks: 0, acceptedHistory: false } }])[0];
  assert.equal(pair.usage.totals.input, 20);
  assert.equal(pair.acceptedTasks, 1);
  assert.equal(pair.perAcceptedTask.input, 20);
  pair = summarizeVariants([run, { ...run, complete: false, quality: { acceptedTasks: null, acceptedHistory: null } }])[0];
  assert.equal(pair.usage.totals.input, null);
  assert.equal(pair.usage.observed.input, 20);
  assert.equal(pair.acceptedTasks, null);
  assert.equal(pair.perAcceptedTask.input, null);
});

test('A/B changes are descriptive per accepted task and require both denominators', () => {
  const rows = [checkpoint('implement', 10), assistant('a', luna, 30, tokens(10, 3, 5, 0))];
  const measured = aggregateRows([{ main: true, rows }], [phase(1, 0)], [request(luna, 'low', 20)]);
  const run = { scenario: 'B11', variant: 'A', complete: true, reserved: true,
    quality: { acceptedTasks: 1, acceptedHistory: true }, _bucket: measured._bucket };
  const runs = [run, run, { ...run, variant: 'B' }, { ...run, variant: 'B' }];
  const item = compareVariantSummaries(summarizeVariants(runs))[0];
  assert.deepEqual(item.tokensPerAcceptedTask.input, { A: 10, B: 10, delta: 0, percent: 0 });
  assert.equal(item.quality.A.acceptedTasks, 2);
  runs[3] = { ...runs[3], complete: false, quality: { acceptedTasks: null, acceptedHistory: null } };
  const pending = compareVariantSummaries(summarizeVariants(runs))[0];
  assert.deepEqual(pending.tokensPerAcceptedTask.input, { A: null, B: null, delta: null, percent: null });
});

test('only mutually accepted histories with confirmed transport and known tokens enter the paired subset', () => {
  const measured = aggregateRows([{ main: true, rows: [checkpoint('implement', 10),
    assistant('a', luna, 30, tokens(10, 3, 5, 0))] }], [phase(1, 0)], [request(luna, 'low', 20)]);
  const pairs = ['AB', 'BA'].map(order => ({ scenario: 'B11', order, status: 'accepted' }));
  const runs = slots.slice(0, 4).map(slot => ({ ...slot, _bucket: measured._bucket,
    usage: measured.totals, quality: { acceptedHistory: true, acceptedTasks: 2 }, coverage: { transportStatus: 'matched' } }));
  assert.equal(matchedUsage(runs, pairs).pairCount, 2);
  runs[2].coverage.transportStatus = 'unverified';
  const subset = matchedUsage(runs, pairs);
  assert.equal(subset.pairCount, 1);
  assert.deepEqual(subset.arms.map(a => a.histories), [['B11-AB-1'], ['B11-AB-2']]);
  assert.deepEqual(subset.arms.map(a => a.perAcceptedTask.totalTokens), [9, 9]);
  pairs[0].status = 'not-accepted';
  assert.equal(matchedUsage(runs, pairs).arms[0].perAcceptedTask.input, null);
});

test('a process killed before writing its result retains observed tokens with unknown totals and quality', async t => {
  const root = await mkdtemp(join(tmpdir(), 'paired-incomplete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const slot = slots[0], dir = join(root, slot.id);
  await mkdir(join(dir, 'sessions'), { recursive: true });
  const save = (name, rows) => writeFile(join(dir, name), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await save('events.jsonl', [phase(1, 0)]);
  await save('probe.jsonl', [{ type: 'transport-instrumented' }, request(luna, 'low', 20),
    { type: 'transport', model: luna }]);
  await save('sessions/main.jsonl', [{ type: 'session', id: 'id' }, checkpoint('implement', 10),
    assistant('a', luna, 30, tokens(10, 3, 5, 0))]);
  const runs = slots.map(item => ({ ...item, finished: false, status: item.id === slot.id ? 'unfinished' : 'pending' }));
  const output = await pairedUsage(root, { inspect: async () => ({ unchanged: true, runs, requestedThinking: 'low',
    budget: { providerRequests: 84 }, pairs: [], decision: 'incomplete' }) });
  const observed = output.runs[0];
  assert.equal(observed.reserved, true);
  assert.equal(observed.complete, false);
  assert.equal(observed.coverage.transportStatus, 'matched');
  assert.equal(observed.usage.observed.input, 10);
  assert.equal(observed.usage.totals.input, null);
  assert.equal(observed.quality.acceptedTasks, null);
  assert.equal(output.byVariant[0].attempts, 1);
  assert.equal(output.byVariant[0].perAcceptedTask.input, null);
  assert.doesNotMatch(JSON.stringify(output), /private-provider-data|private-prompt|paired-incomplete/);
});

test('never attributes a request to the main phase when child sessions are present', () => {
  const rows = [checkpoint('implement', 10), assistant('a', luna, 30, tokens(1, 1, 0, 0))];
  const child = [checkpoint('verify', 15), assistant('b', luna, 40, tokens(2, 1, 0, 0))];
  const result = aggregateRows([{ main: true, rows }, { main: false, rows: child }], [phase(1, 0)],
    [request(luna, 'low', 20), request(luna, 'low', 25)]);
  assert.equal(result.complete, false);
  assert.ok(result.requests.every(row => row.stage === 'unknown'));
  assert.deepEqual(result.byGroup.map(row => row.role), ['main', 'child']);
  assert.equal(result.totals.observed.input, 3);
  assert.equal(result.totals.totals.input, null);
});

test('conflicting duplicate records, unauthorized models and invalid timestamps are explicit', () => {
  const first = assistant('same', luna, 30, tokens(5, 1, 0, 0));
  const changed = assistant('same', astra, 40, tokens(100, 1, 0, 0));
  const unknown = assistant('unknown', 'PRIVATE-MODEL-SECRET', 60, tokens(1, 1, 0, 0));
  const req = request('PRIVATE-MODEL-SECRET', 'unsafe-text', 50);
  const result = aggregateRows([{ main: true, rows: [first, changed, unknown] }], [phase(1, 0)], [req]);
  assert.equal(result.complete, false);
  assert.equal(result.coverage.invalidRecords, true);
  assert.equal(result.coverage.unmatchedModel, 1);
  assert.equal(result.requests[0].model, 'unknown');
  assert.equal(result.requests[0].effort, 'unknown');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE-MODEL-SECRET|unsafe-text/);
  const noTime = aggregateRows([{ main: true, rows: [first] }], [phase(1, 0)], [{ ...req, at: null }]);
  assert.equal(noTime.complete, false);
});

test('rejects inconsistent total and never double-counts an identical saved record', () => {
  const first = assistant('same', luna, 30, tokens(5, 1, 2, 0));
  const bad = assistant('bad', astra, 50, { ...tokens(3, 2, 0, 0), totalTokens: 999 });
  const result = aggregateRows([{ main: true, rows: [first, structuredClone(first), bad] }], [phase(1, 0)],
    [request(luna, 'low', 20), request(astra, 'low', 40)]);
  assert.equal(result.coverage.recordedResponses, 2);
  assert.equal(result.totals.arithmeticErrors, 1);
  assert.equal(result.totals.totals.input, null);
  assert.equal(result.totals.observed.input, 8);
});
