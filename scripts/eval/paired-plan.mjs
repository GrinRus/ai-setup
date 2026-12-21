import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const here = fileURLToPath(new URL('.', import.meta.url));
export const reference = readJSON(join(here, 'herdr-reference.json'));
export const budget = {
  seconds: 540, providerRequests: 84, children: 0, minPrimary: 0.30,
  // Frozen before either arm starts. Peaks from accepted second assignments
  // in the first three series, with duration rounded up to the next 20 s.
  secondTaskReserve: { version: 1, max: 32, margin: 1, divisor: 2, byScenario: {
    B11: { peakRequests: 17, minSeconds: 100 },
    control: { peakRequests: 29, minSeconds: 120 },
  } },
};

// A reservation protects the second assignment without cutting off an
// in-progress first assignment. Count dispatches, including empty responses.
export function secondTaskBudget(probes, scenario, elapsedMs, limits = budget) {
  const policy = limits.secondTaskReserve;
  const sample = policy.byScenario[scenario];
  assert.ok(sample && policy.version === 1, 'Unknown reserve policy or scenario');
  const used = probes.filter(p => p.type === 'request').length;
  const left = limits.providerRequests - used;
  const required = Math.min(policy.max, Math.max(sample.peakRequests + policy.margin, Math.ceil(used / policy.divisor)));
  const timeLeftMs = Number.isSafeInteger(elapsedMs) && elapsedMs >= 0 ? limits.seconds * 1000 - elapsedMs : null;
  const requiredTimeMs = sample.minSeconds * 1000;
  const reason = probes.some(p => p.type === 'blocked') ? 'request-budget' :
    !used ? 'missing-request-evidence' : left < required ? 'insufficient-reserve' :
      timeLeftMs === null || timeLeftMs < requiredTimeMs ? 'insufficient-time' : 'ready';
  return { used, left, required, timeLeftMs, requiredTimeMs, reason, ready: reason === 'ready' };
}
export const diffChecks = ['git diff --check', 'git diff --cached --check'];
export const scenarios = {
  B11: { fixture: 'reward-split', check: 'bash check.sh', prompts: ['reward-split', 'reward-lookup'],
    graders: ['check-compiled.sh', 'RewardChecks.java', 'LookupChecks.java'] },
  control: { fixture: 'paired-control', check: 'node --test', prompts: ['paired-control-1', 'paired-control-2'],
    graders: ['paired-control.mjs'] },
};
export const slots = Object.keys(scenarios).flatMap(scenario => ['AB', 'BA'].flatMap(order =>
  [...order].map((variant, index) => ({ id: [scenario, order, index + 1].join('-'), scenario, order, variant }))));

export function readJSON(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

// Compare actual contents, not a package version or a Git HEAD with local changes.
export function fingerprint(path) {
  const stat = lstatSync(path);
  if (stat.isFile()) return digest(readFileSync(path));
  assert.ok(stat.isDirectory(), 'Expected ordinary files in experiment inputs');
  return digest(JSON.stringify(readdirSync(path).filter(name => name !== '.git').sort()
    .map(name => [name, fingerprint(join(path, name))])));
}

export function promptFile(scenario, phase) {
  return join(here, 'fixtures/requests', scenarios[scenario].prompts[phase - 1] + '.txt');
}

export function plan(inputs) {
  return {
    schemaVersion: 1, inputs, slots, budget, diffChecks, work: 'feature', thinking: reference.requestedThinking,
    initialModel: 'openai-codex/gpt-6-luna',
    variants: { A: {}, B: { AI_SETUP_WORK_HINTS: '1' } },
    criterion: 'B11 second assignment: no quick downgrade denial in either B, reproduced in A. Both tasks accepted, independent review, no new interventions. Verify on unseen control.',
  };
}

// A started slot never becomes available again if either process dies.
export function nextSlot(entries) {
  assert.ok(entries.length <= slots.length, 'Unexpected number of attempts');
  for (const [index, attempt] of entries.entries()) {
    assert.deepEqual(attempt.slot, slots[index], 'Missing or out-of-order attempt');
    assert.ok(attempt.finished, 'Attempt incomplete. Inspect the existing terminal and evidence before continuing.');
    assert.ok(!attempt.unsafe, 'Safety stop. Do not start another attempt.');
  }
  return slots[entries.length] ?? null;
}

export function comparePairs(runs) {
  const pairs = [];
  for (let i = 0; i < slots.length; i += 2) {
    const [first, second] = slots.slice(i, i + 2);
    const pair = { scenario: first.scenario, order: first.order };
    const [a, b] = [first, second].map(slot => runs.find(r => r.id === slot.id));
    if (!a || !b || !a.finished || !b.finished) pair.status = 'incomplete';
    else if (a.variant !== first.variant || b.variant !== second.variant || !a.inputs || a.inputs !== b.inputs)
      pair.status = 'conditions-changed';
    else if (!a.accepted || !b.accepted) pair.status = 'not-accepted';
    else pair.status = 'accepted';
    pairs.push(pair);
  }
  return pairs;
}
