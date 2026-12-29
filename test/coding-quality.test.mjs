import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { here } from '../scripts/eval/paired-plan.mjs';
import { checkWorkspace, effectEvidence } from '../scripts/eval/coding-grade.mjs';
import { fixture, problems, profileFor, slots, strategies } from '../scripts/eval/coding-plan.mjs';
import { modelCosts } from '../scripts/eval/coding-costs/costs.mjs';
import { modelLines } from '../scripts/eval/coding-costs/lines.mjs';

const item = problems[0];
function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coding-evaluation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('the frozen order balances strategy position, isolates each profile and reserves two blind tasks', () => {
  assert.equal(slots.length, 9);
  assert.equal(problems.filter(p => p.split === 'holdout').length, 2);
  for (const [i, problem] of problems.entries()) {
    assert.deepEqual(slots.filter(slot => slot.id === problem.id).map(s => s.strategy).sort(), [...strategies].sort());
    assert.deepEqual(slots.filter((_, n) => n % 3 === i).map(s => s.strategy).sort(), [...strategies].sort());
  }
  const input = { routing: {}, omp: { trustedExtensions: [] } };
  const profiles = strategies.map(s => profileFor(input, s));
  assert.deepEqual(input, { routing: {}, omp: { trustedExtensions: [] } });
  for (const p of profiles) {
    assert.equal(p.routing.strategy.mode, 'active');
    assert.ok(p.omp.singleTaskBatch.every(r => !r.write && r.tools.join() === 'read'));
    delete p.routing.strategy;
  }
  assert.deepEqual(profiles[0], profiles[1]);
  assert.deepEqual(profiles[0], profiles[2]);
});

test('report contract rejects the starter and accepts the integrated solution with an empty task lock directory', t => {
  const root = join(temporary(t), 'project');
  cpSync(fixture('report'), root, { recursive: true });
  const start = checkWorkspace(root, item);
  assert.ok(start.tests.ok && !start.external.ok && !start.ok);
  for (const name of item.modules) copyFileSync(join(here, 'coding-costs', name), join(root, name));
  const lock = join(root, '.agent-flow');
  mkdirSync(lock);
  const target = join(root, 'checks.mjs');
  appendFileSync(target, [
    "import { modelCosts } from './costs.mjs';",
    "import { modelLines } from './lines.mjs';",
    "test('unknown', () => assert.equal(modelCosts([{ accepted: true, byModel: { a: null } }])[0].perAccepted, null));",
    "test('failed', () => assert.deepEqual(modelLines([{ accepted: false, byModel: { b: 4 } }]), ['b | 4 | 0 | unknown']));",
  ].join('\n') + '\n');
  const end = checkWorkspace(root, item);
  assert.ok(end.ok && end.scope && end.prefix);
  assert.equal(end.external.passed, 8);
  writeFileSync(join(lock, 'unexpected'), 'data');
  assert.equal(checkWorkspace(root, item).scope, false);
  rmSync(lock, { recursive: true });
  symlinkSync(tmpdir(), lock, 'dir');
  assert.equal(checkWorkspace(root, item).scope, false);
});

test('per-model costs count rejected work, unknown usage and the own key __proto__', () => {
  const own = JSON.parse('{"__proto__":3,"luna":null}');
  assert.ok(Object.hasOwn(own, '__proto__'));
  const rows = [{ accepted: true, byModel: own }, { accepted: false, byModel: { luna: 10 } }];
  assert.deepEqual(modelLines(rows), ['__proto__ | 3 | 0 | 3.00', 'luna | 10 | 1 | unknown']);
  assert.deepEqual(modelCosts([{ accepted: false, byModel: { a: 10 } }]),
    [{ model: 'a', known: 10, missing: 0, perAccepted: null }]);
});

test('file evidence distinguishes repeated effects from repairs, missing logs and out-of-scope touches', t => {
  const dir = temporary(t);
  const session = join(dir, 'sessions', 'main');
  mkdirSync(session, { recursive: true });
  const history = { writes: 1, duplicateCall: false };
  const evidence = () => effectEvidence(dir, item, history);
  assert.equal(evidence().duplicateEffect, null);
  const change = (path, sum) => appendFileSync(join(session, 'changes.jsonl'),
    JSON.stringify({ type: 'change', path, sum, edit: [[0, 0, []]] }) + '\n');
  for (const file of [...item.modules, 'checks.mjs']) change(file, 'initial');
  change('checks.mjs', 'repair');
  assert.deepEqual(evidence(), { changes: 4, scope: true, duplicateEffect: false });
  history.duplicateCall = true;
  assert.equal(evidence().duplicateEffect, true);
  history.duplicateCall = false;
  change('checks.mjs', 'repair');
  assert.equal(evidence().duplicateEffect, true);
  change('../outside.mjs', 'unexpected');
  assert.equal(evidence().scope, false);
});
