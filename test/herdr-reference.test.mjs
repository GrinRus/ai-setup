import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspectSession } from '../scripts/eval/check-herdr-reference.mjs';

async function checkCampaign(name, subset, date = '2026-12-15') {
  const manifest = new URL('../scripts/eval/herdr-reference.json', import.meta.url);
  const metrics = new URL(`../docs/development/evaluations/${date}-${name}.metrics.json`, import.meta.url);
  const reference = JSON.parse(await readFile(manifest, 'utf8'));
  const campaign = JSON.parse(await readFile(metrics, 'utf8'));
  const plan = new URL(reference.plan, manifest);
  assert.equal(new URL(campaign.plan, metrics).href, plan.href);
  assert.equal(new URL(campaign.reference, metrics).href, manifest.href);
  const allowed = reference.models.map(m => m.physicalModel);
  assert.deepEqual(allowed, ['gpt-6-luna', 'gpt-6.3-astra']);
  const additional = campaign.additionalMainAuthors ?? {};
  for (const [id, model] of Object.entries(additional)) {
    assert.equal(model, reference.additionalMainAuthors[id].physicalModel);
    assert.equal(model, reference.additionalMainAuthors[id].modelId);
  }
  assert.equal(reference.billing, 'subscription');
  assert.equal(reference.allowUnknown, false);
  const overlay = JSON.parse(await readFile(new URL(reference.ompOverlay, manifest), 'utf8'));
  assert.equal(overlay.modelRoles.judge, reference.provider + '/' + allowed[0]);
  assert.deepEqual(overlay.retry.fallbackChains.judge, []);
  const planned = [...(await readFile(plan, 'utf8')).matchAll(/^\| ([A-Z]\d\d) \| (P[012]) \| ([^|\n]+) \|/gm)];
  assert.equal(new Set(planned.map(match => match[1])).size, 150);
  const expected = subset ? planned.filter(match => subset.includes(match[1])) : planned;
  assert.equal(campaign.results.length, subset?.length ?? 150);
  assert.deepEqual(campaign.results.map(r => [r.id, r.priority, r.mode]), expected.map(match => match.slice(1, 4)));
  const summary = {};
  const byPriority = { P0: {}, P1: {}, P2: {} };
  for (const result of campaign.results) {
    assert.ok(['passed', 'partial', 'failed', 'blocked', 'deferred'].includes(result.status), result.id);
    assert.ok(result.models.every(model => allowed.includes(model) || model === additional[result.id]), result.id);
    assert.ok(result.note.trim() && result.evidence.trim(), result.id);
    summary[result.status] = (summary[result.status] ?? 0) + 1;
    const bucket = byPriority[result.priority];
    bucket[result.status] = (bucket[result.status] ?? 0) + 1;
  }
  assert.deepEqual(summary, campaign.summary);
  assert.deepEqual(byPriority, campaign.byPriority);
  const { answers, statuses, main, helpers } = campaign.transcripts;
  assert.deepEqual(Object.keys(answers).sort(), [...allowed, ...Object.values(additional)].sort());
  assert.equal(main, statuses.passed + (statuses.mismatch ?? 0));
  assert.ok(helpers.mismatchedAnswers <= helpers.mismatches && helpers.mismatches <= helpers.records);
  assert.ok(helpers.mismatchedAnswers <= helpers.answers && helpers.answers <= helpers.records);
  return campaign;
}

test('the reference campaign accounts for every planned scenario once', () => checkCampaign('reference'));

test('the live recheck has its own complete ledger and reconciled model counts', async () => {
  const { build, results, transcripts } = await checkCampaign('recheck');
  assert.match(build.packageSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(results.filter(r => r.status === 'deferred').map(r => r.id), ['H07', 'H08', 'X07']);
  const { main, child, statuses, answers, mainAnswers, childAnswers, assistantMismatches } = transcripts;
  assert.ok(main > 0 && child > 0 && mainAnswers >= main && childAnswers > 0);
  assert.equal(mainAnswers + childAnswers, Object.values(answers).reduce((a, b) => a + b, 0) + assistantMismatches);
  assert.equal(transcripts.inspected, Object.values(statuses).reduce((a, b) => a + b, 0));
});

test('targeted Herdr repairs account for only the retested cases and their build revisions', async () => {
  const ids = ['R01', 'R02', 'F01', 'W03', 'S06', 'E01', 'E03', 'E10', 'H02', 'B15'];
  const { results, transcripts, builds } = await checkCampaign('repair', ids);
  for (const result of results) {
    assert.ok(result.builds.length > 0);
    for (const build of result.builds) assert.match(builds[build].packageSha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(transcripts.inspected, Object.values(transcripts.statuses).reduce((a, b) => a + b, 0));
  assert.equal(transcripts.mainAnswers + transcripts.childAnswers,
    Object.values(transcripts.answers).reduce((a, b) => a + b, 0) + transcripts.assistantMismatches);
});

async function latestStatuses(sources, campaign) {
  const latest = new Map();
  for (const source of sources) {
    const data = source === 'current' ? campaign
      : JSON.parse(await readFile(new URL('../docs/development/evaluations/' + source, import.meta.url), 'utf8'));
    for (const row of data.results) latest.set(row.id, row.status);
  }
  return latest;
}

async function checkCumulative(campaign) {
  const { latestAcrossBuilds } = campaign;
  const latest = await latestStatuses(latestAcrossBuilds.sources, campaign);
  assert.equal(latest.size, 150);
  assert.equal(latest.size, latestAcrossBuilds.total);
  const counts = { passed: 0, partial: 0, failed: 0, blocked: 0, deferred: 0 };
  for (const status of latest.values()) counts[status]++;
  assert.deepEqual(counts, latestAcrossBuilds.summary);
}

test('cancellation and panel results distinguish the live repeat from cumulative coverage', async () => {
  const campaign = await checkCampaign('stop-panel', ['S06', 'H02']);
  const { build, mod, transcripts } = campaign;
  assert.match(build.packageSha256, /^[a-f0-9]{64}$/);
  for (const file of ['main.js', 'observer.js']) {
    assert.match(mod.sha256[file].after, /^[a-f0-9]{64}$/);
    assert.notEqual(mod.sha256[file].before, mod.sha256[file].after);
  }
  assert.equal(transcripts.mainAnswers + transcripts.childAnswers,
    Object.values(transcripts.answers).reduce((a, b) => a + b, 0) + transcripts.assistantMismatches);
  await checkCumulative(campaign);
});

test('the targeted run revisits exactly the previously partial scenarios and accounts for real overlap', async () => {
  const sources = ['recheck', 'repair', 'stop-panel'].map(name => '2026-12-15-' + name + '.metrics.json');
  const previous = await latestStatuses(sources);
  const subset = [...previous].filter(([, status]) => status === 'partial').map(([id]) => id);
  assert.equal(subset.length, 30);
  const campaign = await checkCampaign('partial', subset);
  assert.deepEqual(campaign.latestAcrossBuilds.sources, [...sources, 'current']);
  await checkCumulative(campaign);
  const { transcripts, results } = campaign;
  assert.equal(transcripts.inspected, Object.values(transcripts.statuses).reduce((a, b) => a + b, 0));
  assert.equal(transcripts.mainAnswers + transcripts.childAnswers,
    Object.values(transcripts.answers).reduce((a, b) => a + b, 0) + transcripts.assistantMismatches);
  assert.equal(transcripts.assistantMismatches + transcripts.helpers.mismatches, 0);
  const pair = results.find(row => row.id === 'W11');
  assert.equal(pair.status, 'passed');
  assert.equal(new Set(pair.models).size, 2);
  for (const kind of ['mixed', 'same']) {
    const { requests, overlapMs } = pair[kind];
    assert.equal(requests.length, 2);
    assert.equal(new Set(requests.map(r => r.model)).size, kind === 'mixed' ? 2 : 1);
    assert.ok(requests.every(r => pair.models.includes(r.model) && r.status === 200));
    assert.equal(overlapMs, Math.min(...requests.map(r => r.headersMs)) - Math.max(...requests.map(r => r.startMs)));
    assert.ok(overlapMs > 0);
  }
});

test('the last three Herdr repeats reconcile with the prior ledger and preserve their acceptance boundaries', async () => {
  const sources = ['recheck', 'repair', 'stop-panel', 'partial'].map(name => '2026-12-15-' + name + '.metrics.json');
  const previous = await latestStatuses(sources);
  const subset = [...previous].filter(([, status]) => status === 'partial').map(([id]) => id);
  assert.deepEqual(subset, ['E02', 'B13', 'X05']);
  const campaign = await checkCampaign('remaining', subset, '2026-12-16');
  assert.deepEqual(campaign.latestAcrossBuilds.sources, [...sources, 'current']);
  await checkCumulative(campaign);
  assert.deepEqual(campaign.additionalMainAuthors, { B13: 'gpt-5.6-luna' });
  const { transcripts, results, build } = campaign;
  for (const { variant, packageSha256 } of build.packages) {
    assert.match(packageSha256, /^[a-f0-9]{64}$/);
    assert.ok(transcripts.byBuild[variant].inspected > 0);
  }
  const groups = Object.values(transcripts.byBuild);
  for (const key of ['inspected', 'main', 'child', 'mainAnswers', 'childAnswers', 'errors']) {
    assert.equal(groups.reduce((sum, group) => sum + group[key], 0), transcripts[key]);
  }
  for (const [model, count] of Object.entries(transcripts.answers)) {
    assert.equal(groups.reduce((sum, group) => sum + (group.answers[model] ?? 0), 0), count);
  }
  for (const group of [transcripts, ...groups]) {
    assert.equal(group.inspected, Object.values(group.statuses).reduce((a, b) => a + b, 0));
    assert.equal(group.mainAnswers + group.childAnswers, Object.values(group.answers).reduce((a, b) => a + b, 0));
    assert.equal(group.assistantMismatches + group.helpers.mismatches, 0);
  }
  const [quota, replay, recovery] = results;
  assert.equal(quota.status, 'passed');
  assert.equal(quota.fixturePlans, true);
  assert.deepEqual(quota.manualAliasChecks, ['insufficient_quota', 'usage_limit_reached']);
  assert.equal(quota.cases.length, 4);
  for (const code of quota.manualAliasChecks) {
    const cases = quota.cases.filter(row => row.code === code);
    assert.deepEqual(cases.map(row => row.reserveAvailable).sort(), [false, true]);
    for (const row of cases) {
      assert.ok(row.rechecked && row.forbiddenSends === 0);
      if (row.reserveAvailable) assert.ok(row.reserveAnswers > 0);
      else assert.ok(row.reserveAnswers === 0 && row.state === 'waiting' && row.drained);
    }
  }
  assert.equal(replay.status, 'passed');
  assert.deepEqual(replay.authors, ['gpt-6-luna', campaign.additionalMainAuthors.B13]);
  assert.deepEqual(replay.excluded.toSorted(), replay.authors.toSorted());
  assert.ok(replay.models.includes(replay.reviewer) && !replay.excluded.includes(replay.reviewer));
  assert.equal(replay.tests.phase1.grader, 10);
  assert.equal(replay.tests.final.grader, 16);
  assert.ok(replay.nextTaskUnchanged && replay.state === 'completed' && replay.drained);
  assert.equal(recovery.status, 'passed');
  const patch = recovery.recovery;
  assert.equal(patch.interruptedActor, 'worker');
  assert.deepEqual(patch.changedAtCrash, ['inventory.json']);
  assert.deepEqual(patch.resumedFiles, ['history.tsv', 'reserved.json']);
  assert.ok(patch.successfulResultPreserved && patch.firstFileUnchanged && patch.sameFirstFileIdentity);
  assert.equal(patch.originalDone, 1);
  assert.equal(patch.injected429, 1);
  assert.equal(patch.state, 'needs_reconcile');
  assert.equal(patch.drained, false);
});

const response = (model = 'gpt-6-luna', provider = 'openai-codex', output = 7) => ({
  type: 'message',
  message: { role: 'assistant', provider, model, usage: { output }, stopReason: output ? 'stop' : 'error' },
});
const write = (file, rows) => writeFile(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
const session = (id, parentSession) => ({ type: 'session', id, parentSession });

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'reference-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = path.join(root, 'main.jsonl');
  const dir = path.join(root, 'main');
  await mkdir(dir);
  await write(main, [{ type: 'title' }, session('a'), response()]);
  return { root, main, dir, child: path.join(dir, 'child.jsonl') };
}

test('only follows the selected session tree, including nested workers', async t => {
  const { root, main, child, dir } = await fixture(t);
  await write(path.join(root, 'other.jsonl'), [session('other'), response('other')]);
  await write(path.join(dir, 'changes.jsonl'), [{ type: 'change', path: 'private' }]);
  assert.equal((await inspectSession(main)).child.sessions, 0);
  await write(child, [session('b', main), response('gpt-6.3-astra')]);
  await mkdir(path.join(dir, 'child'));
  await write(path.join(dir, 'child', 'nested.jsonl'), [session('c', child), response()]);
  const result = await inspectSession(main);
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.child, { sessions: 2, answers: 2, errors: 0, mismatches: 0 });
  assert.deepEqual(result.answersByModel, { 'gpt-6-luna': 2, 'gpt-6.3-astra': 1 });
});

test('flags both provider and physical model mismatches without printing session data', async t => {
  const { main, child } = await fixture(t);
  await write(child, [session('b', main), response('private-alias'), response('gpt-6-luna', 'other')]);
  const result = await inspectSession(main);
  assert.equal(result.status, 'mismatch');
  assert.equal(result.child.mismatches, 2);
  assert.ok(!JSON.stringify(result).includes('private-alias'));
});

test('only the main B13 session can use the additional subscription author', async t => {
  const { main, child } = await fixture(t);
  const author = 'gpt-5.6-luna';
  const scope = { scenario: 'B13' };
  await write(main, [session('a'), response(), response(author), response('gpt-6.3-astra')]);
  for (const scenario of [undefined, 'E02', 'X05', 'toString']) {
    assert.equal((await inspectSession(main, { scenario })).status, 'mismatch');
  }
  const allowed = await inspectSession(main, scope);
  assert.equal(allowed.status, 'passed');
  assert.equal(allowed.answersByModel[author], 1);
  await write(child, [session('b', main), response(author)]);
  assert.equal((await inspectSession(main, scope)).child.mismatches, 1);
  await write(child, [session('b', main), response()]);
  const helper = { type: 'model_usage', provider: 'openai-codex', model: author, usage: { output: 1 } };
  await write(main, [session('a'), response(author, 'other'), response('other'), helper]);
  const denied = await inspectSession(main, scope);
  assert.equal(denied.status, 'mismatch');
  assert.equal(denied.main.mismatches, 2);
  assert.equal(denied.helpers.mismatches, 1);
});

test('an error with zero output or a child alone cannot prove a main model reply', async t => {
  const { main, child } = await fixture(t);
  await write(main, [session('a'), response('gpt-6-luna', 'openai-codex', 0)]);
  await write(child, [session('b', main), response()]);
  const result = await inspectSession(main);
  assert.equal(result.status, 'no-answers');
  assert.equal(result.main.errors, 1);
  assert.equal(result.main.answers, 0);
});

test('a nested auto-thinking call outside the reference pair fails even when all answers match', async t => {
  const { main, child } = await fixture(t);
  const usage = { type: 'model_usage', purpose: 'auto-thinking', provider: 'openai-codex',
    model: 'gpt-6-luna', usage: { output: 5 } };
  await write(child, [session('b', main), usage, response()]);
  assert.equal((await inspectSession(main)).status, 'passed');
  await write(child, [session('b', main), usage, { ...usage, provider: 'unlisted' },
    { ...usage, model: 'unlisted', usage: { output: 0 } }, response()]);
  const result = await inspectSession(main);
  assert.equal(result.status, 'mismatch');
  assert.equal(result.child.mismatches, 0);
  assert.deepEqual(result.helpers, { records: 3, answers: 2, mismatches: 2, mismatchedAnswers: 1 });
});

test('malformed, unrelated, cyclic and linked histories do not pass', async t => {
  const { main, child } = await fixture(t);
  await writeFile(child, '{"message":');
  assert.equal((await inspectSession(main)).status, 'invalid-data');
  for (const parent of [child, 'elsewhere.jsonl']) {
    await write(child, [session('b', parent), response()]);
    assert.equal((await inspectSession(main)).status, 'invalid-data');
  }
  await rm(child);
  await symlink(main, child);
  assert.equal((await inspectSession(main)).status, 'invalid-data');
});
