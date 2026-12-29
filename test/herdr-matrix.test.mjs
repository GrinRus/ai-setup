import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildMatrix, matrixOutputs } from '../scripts/eval/herdr-matrix.mjs';

const manifestUrl = new URL('../scripts/eval/herdr-matrix-evidence.json', import.meta.url);
const readManifest = async () => JSON.parse(await readFile(manifestUrl, 'utf8'));

test('all 150 planned scenarios retain their source and exact-build acceptance boundary', async () => {
  const matrix = await buildMatrix();
  assert.equal(matrix.scenarios.length, 150);
  assert.equal(new Set(matrix.scenarios.map(row => row.id)).size, 150);
  assert.deepEqual(matrix.summary.historical, { passed: 121, blocked: 26, deferred: 3 });
  assert.equal(Object.values(matrix.summary.acrossBuilds).reduce((a, b) => a + b, 0), 150);
  assert.equal(Object.values(matrix.summary.targetBuild).reduce((a, b) => a + b, 0), 150);
  for (const row of matrix.scenarios) {
    const current = row.observations.filter(item => item.build === matrix.targetBuild.digest).at(-1);
    assert.equal(row.targetBuild.status, !current ? 'not_evaluated' : current.coverage === 'full' ? 'passed' : 'partial', row.id);
    if (current) assert.equal(row.targetBuild.source, current.source, row.id);
  }
  assert.ok(matrix.scenarios.every(row => row.historical.source && row.historical.pointer && row.historical.note && row.historical.evidence));
});

test('current assessment rejects an attribution to a different run or a different build', async () => {
  const wrongRun = await readManifest();
  wrongRun.observations.find(row => row.id === 'X03').pointer = '/gates/0';
  await assert.rejects(buildMatrix({ manifest: wrongRun }), /Pointer does not identify X03/);

  const wrongBuild = await readManifest();
  wrongBuild.observations.find(row => row.id === 'X03').build = '0'.repeat(64);
  await assert.rejects(buildMatrix({ manifest: wrongBuild }), /Build does not match observation X03/);

  const unprovedSuccess = await readManifest();
  unprovedSuccess.observations.find(row => row.id === 'X02').rollupStatus = 'passed';
  await assert.rejects(buildMatrix({ manifest: unprovedSuccess }), /Unsupported rollup X02/);

  const narrowCheck = await readManifest();
  narrowCheck.observations.find(row => row.id === 'B13').coverage = 'full';
  await assert.rejects(buildMatrix({ manifest: narrowCheck }), /Evidence does not support full coverage for B13/);
});

test('natural events remain separate from controlled live exercises', async () => {
  const matrix = await buildMatrix();
  assert.deepEqual(matrix.naturalEvents.map(event => event.event), [
    'provider_429', 'quota_reset', 'kernel_pid_reuse', 'independent_subscription', 'sleep_and_reboot',
  ]);
  const q09 = matrix.scenarios.find(row => row.id === 'Q09');
  const q09Controlled = q09.observations.find(row => row.source === '2026-12-28-shared.metrics.json');
  assert.equal(q09Controlled.trigger, 'controlled');
  assert.match(q09Controlled.limits, /Естественный сброс не наблюдали/);
});

test('checked-in matrix is reproducible from the referenced sources', async () => {
  const { json, markdown } = await matrixOutputs();
  assert.equal(await readFile(new URL('../docs/development/evaluations/2026-12-28-matrix.metrics.json', import.meta.url), 'utf8'), json);
  assert.equal(await readFile(new URL('../docs/development/evaluations/2026-12-28-matrix.md', import.meta.url), 'utf8'), markdown);
});
