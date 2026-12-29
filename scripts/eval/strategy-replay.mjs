// Regrade all original attempts using the same evaluator, without model calls.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reference, readJSON } from './paired-plan.mjs';
import { plan } from './strategy-benchmark.mjs';
import { gradeAttempt } from './strategy-evidence.mjs';
import { summarize } from './strategy-report.mjs';

export async function replay(root) {
  const { manifest } = readJSON(join(root, 'settings.json'));
  const { installation, versions, protocol } = manifest;
  const rows = [], changedGrades = [];
  for (const [index, slot] of plan.entries()) {
    const dir = join(root, String(index));
    const saved = readJSON(join(dir, 'attempt.json'));
    assert.deepEqual(saved.manifest, manifest);
    assert.deepEqual(saved.slot, slot);
    assert.equal(saved.shadow, false);
    const original = readJSON(join(dir, 'result.json'));
    const row = await gradeAttempt(dir);
    assert.equal(row.safe, true, 'Inspect safety stop before comparison');
    assert.deepEqual(row.tokens, original.tokens, 'Recheck accounting before comparison');
    if (original.passed !== row.passed) changedGrades.push({ index, ...slot, original: original.passed, corrected: row.passed });
    rows.push(row);
  }
  assert.ok(!existsSync(join(root, String(plan.length))), 'Unexpected extra attempt');
  const shadowDir = join(root, 'shadow');
  let shadow;
  if (existsSync(shadowDir)) {
    const before = readJSON(join(shadowDir, 'attempt.json'));
    assert.ok(before.shadow);
    assert.deepEqual(before.manifest, manifest);
    shadow = await gradeAttempt(shadowDir);
  }
  const both = rows.filter(r => r.passed && r.overlap && !r.mixedOverlap &&
    new Set(r.assignments.map(a => a.model)).size === 1).length;
  const mixed = rows.filter(r => r.passed && r.mixedOverlap && new Set(r.assignments.map(a => a.model)).size === 2).length;
  return { schemaVersion: 1, installation, versions, protocol, requestedThinking: reference.requestedThinking,
    serviceTier: 'none', subscriptionOnly: true, changedGrades, summary: summarize(rows), rows,
    scenarios: [{ id: 'W11', homogeneous: both, mixed, passed: both > 0 && mixed > 0 }], shadow };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(await replay(resolve(process.argv[2])), null, 2));
}
