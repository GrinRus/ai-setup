import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateConfig } from '../src/config.mjs';
import { normalizeUsageReports } from '../src/usage.mjs';
import { WORK_PRESETS } from '../src/work-planning.mjs';
import { probeWake } from '../src/wake-usage.mjs';

const now = Date.parse('2026-12-27T09:00:00Z');
const provider = 'openai-codex';
const models = ['writer', 'reviewer'].map((modelId, i) => ({
  id: `${provider}/${modelId}`, provider, modelId, accountId: 'local', poolId: 'shared',
  tier: i ? 'strong' : 'standard', capabilities: ['code', 'tools'], enabled: true,
  billing: 'subscription', physicalModel: modelId, quotaScope: 'plan',
}));
const binding = { provider, poolId: 'shared', credentialId: 7 };
const config = validateConfig({ schemaVersion: 1, models, routing: { allowUnknown: true },
  omp: { usageBindings: [binding] } });
const window = (id, used) => ({
  id: `${provider}:${id}`, scope: { provider, accountId: 'account-a', windowId: id },
  window: { id, resetsAt: now + 3_600_000 }, amount: { unit: 'percent', usedFraction: used },
});
const report = (at, { primary = 0.1, secondary = 0.2, omitSecondary = false,
  omitRaw = false, credential = 7, allowed = true, rawAllowed = allowed } = {}) => ({
  provider, fetchedAt: at,
  limits: [window('primary', primary), ...(omitSecondary ? [] : [window('secondary', secondary)])],
  metadata: { credentialId: credential, accountId: 'account-a', allowed, limitReached: !allowed },
  ...(!omitRaw && { raw: { rate_limit: { allowed: rawAllowed, limit_reached: !rawAllowed } } }),
});
const normalize = (...reports) => normalizeUsageReports(reports, { models, bindings: [binding] });

async function fixture(t, changes = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ai-wake-usage-')));
  t.after(() => rm(root, { force: true, recursive: true }));
  const old = report(now - 20_000, { primary: 1, secondary: 1, allowed: false });
  const previous = normalize(old);
  const checkpoint = {
    schemaVersion: 1, taskId: 'TASK-001', stage: 'implement', authors: ['writer'],
    authorProvenanceUnknown: false, quotas: previous.quotas, billingEvidence: previous.billingEvidence,
    stopped: false, needsReconcile: false, completionPending: false,
    workAssessment: WORK_PRESETS.feature, policyRevision: config.revision,
  };
  const saved = { project: root, taskId: 'TASK-001', ownerId: 'session', stage: 'implement',
    policyRevision: config.revision, status: 'waiting', drained: true, quotaWait: true,
    updatedAt: new Date(now - 10_000).toISOString(), workAssessment: WORK_PRESETS.feature,
    sessionPath: join(root, 'session.jsonl'), ...changes.saved };
  const rows = [
    { type: 'session', id: 'session', cwd: root },
    { type: 'custom', id: 'one', parentId: null, customType: 'ai-setup.flow.v1', data: { ...checkpoint, ...changes.checkpoint } },
    ...(changes.rows ?? []),
  ];
  await writeFile(saved.sessionPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  let invalidations = 0, reads = 0;
  const service = {
    async invalidate(value) { assert.equal(value, provider); invalidations++; if (changes.invalidateFailure) throw new Error('private error'); },
    async reports() { reads++; if (changes.readFailure) throw new Error('private error'); return changes.reports ?? [report(now - 1000)]; },
  };
  const probe = (extra = {}) => probeWake({ root, ompPath: '/unused', config, saved,
    now: () => now, usageService: service, ...extra });
  return { root, saved, rows, probe, get counts() { return { invalidations, reads }; } };
}

test('a fresh full subscription report can wake the same phase with an independent reviewer', async t => {
  const f = await fixture(t);
  const result = await f.probe();
  assert.equal(result.ready, true, result.reason);
  assert.equal(result.sessionDigest, createHash('sha256').update(await readFile(f.saved.sessionPath)).digest('hex'));
  assert.deepEqual(f.counts, { invalidations: 1, reads: 1 });
});

test('a shared-pool dispatcher can veto either participant and errors fail closed', async t => {
  const f = await fixture(t);
  let observed = 0;
  const makeDispatcher = blocked => ({ async observe({ config: current, usage, signal }) {
    observed++;
    assert.equal(current.revision, config.revision);
    assert.ok(usage.quotas.length);
    assert.equal(signal.aborted, false);
    return blocked;
  } });
  assert.equal((await f.probe({ dispatcher: makeDispatcher([]) })).ready, true);
  assert.equal((await f.probe({ dispatcher: makeDispatcher(models.map(model => model.id)) })).ready, false);
  assert.equal((await f.probe({ dispatcher: makeDispatcher([models[1].id]) })).ready, false);
  assert.deepEqual(await f.probe({ dispatcher: makeDispatcher(null) }), { ready: false, reason: 'unavailable' });
  assert.deepEqual(await f.probe({ dispatcher: { async observe() { throw new Error('private'); } } }),
    { ready: false, reason: 'unavailable' });
  assert.equal(observed, 4);
});

test('a retained subscription or secondary window expires independently and full recovery preserves the checkpoint', async t => {
  for (const [id, options] of [['subscription:chat', { omitRaw: true }], ['secondary', { omitSecondary: true }]]) {
    await t.test(id, async t => {
      const old = normalize(report(now - 20_000));
      const cap = old.quotas[0].windows.find(item => item.id === `${provider}:${id}`);
      cap.observedAt = new Date(now - 299_999).toISOString();
      const f = await fixture(t, { checkpoint: { quotas: old.quotas, billingEvidence: old.billingEvidence } });
      const before = await readFile(f.saved.sessionPath);
      let reads = 0;
      const usageService = {
        async invalidate() {},
        async reports() { return [report(now - (reads++ % 2 ? 1000 : 2000), options)]; },
      };
      assert.equal((await f.probe({ usageService })).ready, true, 'a retained window is usable until its own freshness expires');
      assert.equal((await f.probe({ usageService, now: () => now + 2 })).ready, false, 'a new report must not renew an old window');
      const recovered = await f.probe({ now: () => now + 2 });
      assert.equal(recovered.ready, true, 'a fresh complete report restores every applicable window');
      assert.deepEqual(await readFile(f.saved.sessionPath), before, 'probing never rewrites the saved checkpoint');
    });
  }
});

test('native preflight invalidates and reads usage through the pinned executable without inference', async t => {
  const f = await fixture(t);
  const executable = join(f.root, 'native-usage');
  const trace = join(f.root, 'trace');
  const response = JSON.stringify({ reports: [report(now - 1000)] });
  const source = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const expected = [['usage','invalidate','--provider','openai-codex','--no-extensions'],
  ['usage','--json','--provider','openai-codex','--no-extensions']];
const index = expected.findIndex(item => JSON.stringify(item) === JSON.stringify(args));
if (index < 0) process.exit(9);
appendFileSync(${JSON.stringify(trace)}, index + '\\n');
if (index === 1) process.stdout.write(${JSON.stringify(response)});
`;
  await writeFile(executable, source);
  await chmod(executable, 0o700);
  const result = await f.probe({ ompPath: executable, usageService: undefined });
  assert.equal(result.ready, true, result.reason);
  assert.equal(await readFile(trace, 'utf8'), '0\n1\n');
});

test('a wait needs a newer report, authenticated subscription and both restored windows', async t => {
  for (const [label, reports] of [
    ['cached', [report(now - 20_000)]],
    ['before wait', [report(now - 11_000)]],
    ['missing secondary', [report(now - 1000, { omitSecondary: true })]],
    ['unrecovered primary', [report(now - 1000, { primary: 1 })]],
    ['unrecovered secondary', [report(now - 1000, { secondary: 1 })]],
    ['missing original subscription verdict', [report(now - 1000, { omitRaw: true })]],
    ['wrong account binding', [report(now - 1000, { credential: 8 })]],
    ['plan refuses requests', [report(now - 1000, { allowed: false })]],
    ['provider disallows plan while allowing overage', [report(now - 1000, { rawAllowed: false })]],
    ['future report', [report(now + 1000)]],
  ]) {
    await t.test(label, async t => {
      const f = await fixture(t, { reports });
      assert.equal((await f.probe()).ready, false);
    });
  }
});

test('a missing or spent independent reviewer cannot be hidden by an available writer', async t => {
  const f = await fixture(t, { checkpoint: { authors: ['writer', 'reviewer'] } });
  assert.deepEqual(await f.probe(), { ready: false, reason: 'review-unavailable' });
});

test('review resumes only on an independent strong model', async t => {
  const f = await fixture(t, { checkpoint: { stage: 'review' }, saved: { stage: 'review' } });
  assert.equal((await f.probe()).ready, true);
  const g = await fixture(t, { checkpoint: { stage: 'review', authors: ['writer', 'reviewer'] },
    saved: { stage: 'review' } });
  assert.equal((await g.probe()).ready, false);
});

test('independent pools must both have fresh attributed recovery reports', async t => {
  const isolatedModels = models.map((model, index) => ({ ...model, poolId: `pool-${index}` }));
  const bindings = isolatedModels.map((model, index) => ({ provider, poolId: model.poolId, credentialId: index + 7 }));
  const isolatedConfig = validateConfig({ schemaVersion: 1, models: isolatedModels,
    routing: { allowUnknown: true }, omp: { usageBindings: bindings } });
  const old = normalizeUsageReports([report(now - 20_000, { credential: 7, primary: 1, secondary: 1, allowed: false }),
    report(now - 20_000, { credential: 8, primary: 1, secondary: 1, allowed: false })],
  { models: isolatedModels, bindings });
  const changes = { checkpoint: { quotas: old.quotas, billingEvidence: old.billingEvidence, policyRevision: isolatedConfig.revision },
    saved: { policyRevision: isolatedConfig.revision } };
  const f = await fixture(t, { ...changes, reports: [report(now - 1000, { credential: 7 })] });
  assert.equal((await f.probe({ config: isolatedConfig })).ready, false);
  const g = await fixture(t, { ...changes,
    reports: [report(now - 1000, { credential: 7 }), report(now - 1000, { credential: 8 })] });
  assert.equal((await g.probe({ config: isolatedConfig })).ready, true);
});

test('recovery cannot clear historic exhaustion from a different source or physical reviewer alias', async t => {
  const differentSource = report(now - 1000);
  differentSource.metadata.source = 'other-source';
  const f = await fixture(t, { reports: [differentSource] });
  assert.equal((await f.probe()).ready, false);
  const aliases = models.map(model => ({ ...model, physicalModel: 'writer' }));
  const aliasConfig = validateConfig({ schemaVersion: 1, models: aliases,
    routing: { allowUnknown: true }, omp: { usageBindings: [binding] } });
  const old = normalizeUsageReports([report(now - 20_000, { primary: 1, secondary: 1, allowed: false })],
    { models: aliases, bindings: [binding] });
  const g = await fixture(t, { checkpoint: { quotas: old.quotas, billingEvidence: old.billingEvidence, policyRevision: aliasConfig.revision },
    saved: { policyRevision: aliasConfig.revision } });
  assert.equal((await g.probe({ config: aliasConfig })).ready, false);
});

test('an account change behind the same credential slot cannot clear historical quota exhaustion', async t => {
  const replacement = report(now - 1000);
  replacement.metadata.accountId = 'account-b';
  for (const limit of replacement.limits) limit.scope.accountId = 'account-b';
  const f = await fixture(t, { reports: [replacement] });
  assert.equal((await f.probe()).ready, false);
  // A positive same-plan report cannot hide a second conflicting observation.
  const g = await fixture(t, { reports: [report(now - 2000), replacement] });
  assert.equal((await g.probe()).ready, false);
  const h = await fixture(t, { checkpoint: {
    quotas: normalize(report(now - 20_000, { primary: 1, secondary: 1, allowed: false })).quotas.map(
      ({ planKey, ...quota }) => quota),
  } });
  assert.equal((await h.probe()).ready, false);
});

test('explicit window mappings require an account-pinned binding before autonomous wakeup', async t => {
  const mapped = { provider, poolId: 'shared', credentialId: 7, accountId: 'account-a',
    windows: ['primary', 'secondary'].map(id => ({
      id: `${provider}:${id}`, limitId: `${provider}:${id}`, modelIds: models.map(model => model.id),
    })) };
  const mappedConfig = validateConfig({ schemaVersion: 1, models, routing: { allowUnknown: true },
    omp: { usageBindings: [mapped] } });
  const old = normalizeUsageReports([report(now - 20_000, { primary: 1, secondary: 1, allowed: false })],
    { models, bindings: [mapped] });
  assert.equal(old.quotas[0].planKey, undefined);
  const f = await fixture(t, { checkpoint: { quotas: old.quotas, billingEvidence: old.billingEvidence,
    policyRevision: mappedConfig.revision }, saved: { policyRevision: mappedConfig.revision } });
  assert.equal((await f.probe({ config: mappedConfig })).ready, true);
  const unpinned = { ...mapped };
  delete unpinned.accountId;
  const unpinnedConfig = validateConfig({ schemaVersion: 1, models, routing: { allowUnknown: true },
    omp: { usageBindings: [unpinned] } });
  const g = await fixture(t, { checkpoint: { quotas: old.quotas, billingEvidence: old.billingEvidence,
    policyRevision: unpinnedConfig.revision }, saved: { policyRevision: unpinnedConfig.revision } });
  assert.equal((await g.probe({ config: unpinnedConfig })).ready, false);
});

test('waits with an unconfirmed state, modified assessment or interrupted checkpoint fail before fetching usage', async t => {
  const changes = [
    { saved: { drained: false } }, { saved: { status: 'running' } }, { saved: { quotaWait: false } },
    { saved: { stopIntent: 'cancelled' } }, { saved: { interruptionSignal: 'SIGTERM' } },
    { saved: { completionReconcile: true } }, { saved: { policyRevision: 'changed' } },
    { checkpoint: { stage: 'review' } }, { checkpoint: { policyRevision: 'changed' } },
    { checkpoint: { stopped: true } }, { checkpoint: { needsReconcile: true } },
    { checkpoint: { completionPending: true } }, { checkpoint: { authorProvenanceUnknown: true } },
    { checkpoint: { workAssessment: WORK_PRESETS.quick } }, { checkpoint: { quotas: [] } },
    { checkpoint: { authors: 'writer' } }, { checkpoint: { authorProvenanceUnknown: undefined } },
  ];
  for (const [index, change] of changes.entries()) await t.test(String(index), async t => {
    const f = await fixture(t, change);
    assert.equal((await f.probe()).ready, false);
    assert.equal(f.counts.reads, 0);
    assert.equal(f.counts.invalidations, 0);
  });
});

test('the latest off-branch checkpoint cannot grant authority to wake an older branch', async t => {
  const f = await fixture(t, { rows: [
    { type: 'custom', id: 'two', parentId: 'one', customType: 'ai-setup.flow.v1',
      data: { schemaVersion: 1, taskId: 'TASK-001', stage: 'implement', stopped: true,
        authors: [], quotas: [], billingEvidence: [], authorProvenanceUnknown: false,
        needsReconcile: false, completionPending: false } },
    // OMP replays this marker on the first branch, which remains usable.
    { type: 'model_usage', id: 'three', parentId: 'two', activeLeafId: 'one' },
  ] });
  assert.equal((await f.probe()).ready, true);
  const modified = f.rows.map(row => row.id === 'three' ? { ...row, activeLeafId: 'two' } : row);
  await writeFile(f.saved.sessionPath, modified.map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.equal((await f.probe()).ready, false);
});

test('broken session trees, absent session and partial writes never trigger usage refresh', async t => {
  for (const row of [
    { type: 'message', id: 'orphan', parentId: 'missing' },
    { type: 'message', id: 'one', parentId: null },
    { type: 'message', id: 'late', parentId: 'one', activeLeafId: 'missing' },
    { type: 'message', id: 'clear', parentId: 'one', activeLeafId: null },
  ]) await t.test(row.id + String(row.activeLeafId), async t => {
    const f = await fixture(t, { rows: [row] });
    assert.equal((await f.probe()).ready, false);
    assert.equal(f.counts.reads, 0);
  });
  const f = await fixture(t);
  await writeFile(f.saved.sessionPath, '{');
  assert.equal((await f.probe()).ready, false);
  assert.equal(f.counts.reads, 0);
});

test('large multi-byte entries are streamed without losing the saved checkpoint', async t => {
  const f = await fixture(t);
  const row = { type: 'message', id: 'large', parentId: 'one',
    message: { role: 'assistant', content: [{ type: 'text', text: 'тест📦'.repeat(30_000) }] } };
  await appendFile(f.saved.sessionPath, JSON.stringify(row) + '\n');
  assert.equal((await f.probe()).ready, true);
});

test('refresh failures and cancellation cannot authorize wakeup', async t => {
  for (const changes of [{ invalidateFailure: true }, { readFailure: true }]) {
    const f = await fixture(t, changes);
    assert.equal((await f.probe()).ready, false);
  }
  const f = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => f.probe({ signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(f.counts, { invalidations: 0, reads: 0 });
});

test('a session changed during a quota refresh cannot be woken from its stale checkpoint', async t => {
  const f = await fixture(t);
  const usageService = {
    async invalidate() {},
    async reports() {
      await appendFile(f.saved.sessionPath, JSON.stringify({
        type: 'custom', id: 'later', parentId: 'one', customType: 'changed-by-another-owner',
      }) + '\n');
      return [report(now - 1000)];
    },
  };
  assert.deepEqual(await f.probe({ usageService }), { ready: false, reason: 'session-changed' });
});
