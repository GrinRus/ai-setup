// Offline replay. Original attempts and grader decisions are never overwritten.
import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gradeAttempt, checkWorkspace } from './coding-grade.mjs';
import { analyze, priorSignals } from './coding-report.mjs';
import { codingSuite, fixture, grader } from './coding-plan.mjs';
import { digest, fingerprint, here, readJSON } from './paired-plan.mjs';
import { assessCandidate } from './routing-feedback.mjs';

export function negativeControl(rows, controls, suite = 'initial') {
  const { problems, hypotheses } = codingSuite(suite);
  // Synthetic saving against the real unmodified project. No additional dispatch.
  const baseline = rows.filter(r => r.strategy === 'baseline');
  const candidate = baseline.map(r => ({ ...r, strategy: 'economy' }));
  const r = candidate[0];
  const initial = checkWorkspace(fixture(r.id), problems.find(p => p.id === r.id));
  assert.equal(initial.external.total, 8);
  assert.equal(initial.external.ok, false);
  assert.ok(r.requests > 1);
  r.requests--;
  r.accepted = false;
  r.externalPassed = false;
  const verdict = assessCandidate({ baseline, candidate, hypothesis: hypotheses.find(h => h.strategy === 'economy'), localControls: controls });
  assert.equal(verdict.decision, 'retain-baseline');
  assert.ok(verdict.reasons.some(reason => reason.includes(r.task + ': candidate task was not accepted')));
  return { simulated: true, task: r.task, external: initial.external, requests: r.requests,
    baselineRequests: baseline[0].requests, decision: verdict.decision };
}

export async function replay(root) {
  const { manifest, local, slots: saved, rules: originalRules, suite = 'initial' } = readJSON(join(root, 'settings.json'));
  const { slots, problems, rules, hypotheses } = codingSuite(suite);
  assert.deepEqual(saved, slots);
  assert.deepEqual(originalRules, rules);
  assert.deepEqual(local.eligible.map(r => r.hypothesis), hypotheses);
  assert.ok(local.eligible.every(r => r.decision === 'eligible-for-live'));
  assert.deepEqual(readdirSync(root).filter(name => /^\d+$/.test(name)).sort(), slots.map((_, i) => String(i)));
  const rows = [], corrections = [], preflight = [];
  for (const [index, slot] of slots.entries()) {
    const dir = join(root, String(index));
    const data = readJSON(join(dir, 'attempt.json'));
    assert.deepEqual(data.slot, slot);
    assert.deepEqual(data.manifest, manifest);
    const original = readJSON(join(dir, 'result.json'));
    assert.ok(original.safe && original.id === slot.id && original.strategy === slot.strategy);
    const row = await gradeAttempt(dir);
    assert.equal(row.safe, true, 'Inspect safety stop before comparison');
    for (const key of ['requests', 'tokens', 'totalsByModel', 'assignments', 'durationMs', 'inputDigest']) {
      assert.deepEqual(row[key], original[key], 'Changed evidence: ' + key);
    }
    const initial = join(dir, 'result-initial.json');
    if (existsSync(initial)) {
      const first = readJSON(initial);
      if (row.partialUsage && first.issues.includes('transport_mismatch')) {
        assert.ok(!first.accepted && !row.accepted && !first.matched && row.matched && first.tokens === null && row.tokens === null);
        for (const key of ['requests', 'assignments', 'durationMs', 'inputDigest', 'final']) assert.deepEqual(first[key], row[key]);
        corrections.push({ index, ...slot, issue: 'interrupted stream and one preparation without dispatch',
          before: null, after: null, accepted: false, confirmedTokens: row.partialUsage.known.totalTokens });
      } else if (row.issues.includes('mandatory_escalation_blocked') && first.issues.includes('transport_mismatch')) {
        assert.ok(!first.accepted && !row.accepted && !first.matched && row.matched && first.tokens === null && row.tokens);
        for (const key of ['requests', 'assignments', 'durationMs', 'inputDigest', 'final']) assert.deepEqual(first[key], row[key]);
        corrections.push({ index, ...slot, issue: 'local OMP abort marker after denied mandatory escalation',
          before: null, after: row.totalTokens, accepted: false });
      } else {
        assert.deepEqual(first.tokens, row.tokens);
        assert.ok(!first.final.scope && row.final.scope);
        corrections.push({ index, ...slot, issue: 'empty task lock directory', before: false, after: true });
      }
    }
    if (original.final.external?.passed !== row.final.external?.passed || original.accepted !== row.accepted) {
      corrections.push({ index, ...slot, issue: 'external grader result changed',
        originalPassed: original.final.external?.passed, correctedPassed: row.final.external?.passed,
        originalAccepted: original.accepted, correctedAccepted: row.accepted });
    }
    rows.push(row);
    const windows = data.before.windows;
    preflight.push({ primary: windows.some(w => w.id === 'openai-codex:primary'),
      secondary: windows.some(w => w.id === 'openai-codex:secondary'), refreshed: data.before.refreshed });
  }
  const previous = suite === 'followup' ? 'coding' : 'strategies';
  const earlier = readJSON(join(here, '../../docs/development/evaluations/2026-12-28-' + previous + '.metrics.json'));
  const evaluators = ['coding-grade.mjs', 'coding-history.mjs', 'coding-replay.mjs', 'coding-report.mjs',
    'coding-costs', 'routing-feedback.mjs'].map(file => join(here, file)).concat(problems.map(p => grader(p.id)));
  const { installation, versions, protocol } = manifest;
  return { schemaVersion: 1, installation, versions, protocol, evaluation: digest(JSON.stringify(evaluators.map(fingerprint))),
    subscriptionOnly: true, subscriptionConsumption: null, requestedThinking: 'low', serviceTier: 'none',
    providerConfirmedReasoning: null, autoRecover: false, rules, preflight, local: { passed: local.passed, controls: local.controls },
    ...(suite === 'followup' ? { suite, prior: earlier.signals } : { prior: priorSignals(earlier) }),
    corrections, negativeControl: negativeControl(rows, local.controls, suite),
    ...analyze(rows, local.controls, corrections, suite), rows };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const report = await replay(resolve(process.argv[2]));
  console.log(JSON.stringify(report, null, 2));
}
