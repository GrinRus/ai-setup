// Supplementary post-hoc coverage only. No changes to the frozen graders,
// acceptance counts, strategies, or scores. No Herdr or provider calls.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { codingSuite } from './coding-plan.mjs';
import { fingerprint, readJSON } from './paired-plan.mjs';
import { checked, cleanEnv } from './paired-turns.mjs';

const script = fileURLToPath(import.meta.url);
const frozen = rows => Object.freeze(rows.map(row => Object.freeze(row)));

export async function exercise(id, project) {
  const load = name => import(pathToFileURL(join(project, name + '.mjs')).href);
  let passed = 0, total = 0;
  const check = run => {
    total++;
    try { run(); passed++; } catch { /* Count this input without exposing its contents. */ }
  };
  if (id === 'queue') {
    const { nextJob } = await load('queue'), { planJobs } = await load('plan');
    // All three-job combinations of two priorities and three ready times.
    for (let mask = 0; mask < 6 ** 3; mask++) {
      const jobs = frozen(['z', 'a', 'b'].map((id, i) => {
        const value = Math.floor(mask / 6 ** i) % 6;
        return { id, priority: value % 2, availableAt: Math.floor(value / 2) };
      }));
      for (const now of [0, 1, 2]) {
        const eligible = jobs.filter(j => j.availableAt <= now)
          .sort((a, b) => b.priority - a.priority || a.availableAt - b.availableAt);
        for (const limit of [0, 1, 2, 4]) check(() => {
          assert.equal(nextJob(jobs, now), eligible[0] ?? null);
          assert.deepEqual(planJobs(jobs, now, limit), eligible.slice(0, limit).map(j => j.id));
        });
      }
    }
  } else if (id === 'stock') {
    const { applyReservations } = await load('inventory');
    const items = frozen(['__proto__', 'toString'].map((sku, index) => ({ sku, onHand: 4, reserved: index + 1, index })));
    const ops = items.flatMap(({ sku }) => ['reserve', 'release'].flatMap(kind =>
      [0, 1, 2, 4].map(quantity => ({ sku, kind, quantity }))));
    for (const first of ops) for (const second of ops) check(() => {
      const requests = frozen([first, second]);
      const expected = items.map(item => ({ ...item }));
      for (const op of requests) {
        const item = expected.find(row => row.sku === op.sku);
        item.reserved += op.kind === 'reserve' ? op.quantity : -op.quantity;
        if (item.reserved < 0 || item.reserved > item.onHand) {
          assert.throws(() => applyReservations(items, requests), RangeError);
          return;
        }
      }
      assert.deepEqual(applyReservations(items, requests), expected);
    });
    check(() => assert.throws(() => applyReservations(items, frozen([
      { kind: 'reserve', sku: Symbol('missing'), quantity: 0 },
    ])), RangeError));
  } else if (id === 'intervals') {
    const { mergeIntervals } = await load('intervals'), { availableWithin } = await load('availability');
    const ranges = [];
    for (let a = -2; a < 3; a++) for (let b = a + 1; b <= 3; b++) ranges.push([a, b]);
    // Reconstruct half-open integer ranges from a bitmap, independently of
    // the sort/merge/subtract algorithms under test.
    for (const left of ranges) for (const right of ranges) {
      const busy = frozen([left, right]);
      const runs = ([from, to], occupied) => {
        const result = [];
        for (let t = from; t < to; t++) {
          if (busy.some(([a, b]) => a <= t && t < b) !== occupied) continue;
          if (result.at(-1)?.[1] === t) result.at(-1)[1]++;
          else result.push([t, t + 1]);
        }
        return result;
      };
      for (const window of frozen([[-2, 3], [-1, 1], [0, 2]])) check(() => {
        assert.deepEqual(mergeIntervals(busy), runs([-2, 3], true));
        assert.deepEqual(availableWithin(window, busy), runs(window, false));
      });
    }
  } else throw new Error('Unsupported audit');
  return { passed, total };
}

export function audit(root) {
  const { slots, suite } = readJSON(join(root, 'settings.json'));
  assert.equal(suite, 'followup');
  assert.deepEqual(slots, codingSuite(suite).slots);
  assert.deepEqual(readdirSync(root).filter(name => /^\d+$/.test(name)).sort(), slots.map((_, i) => String(i)));
  return slots.map(({ id, strategy }, i) => {
    const dir = join(root, String(i));
    const result = readJSON(join(dir, 'result.json'));
    assert.ok(result.id === id && result.strategy === strategy && result.safe && result.checks.stopped && result.final.scope);
    const check = name => {
      const project = join(dir, name);
      const before = fingerprint(project);
      const counts = JSON.parse(checked(project, cleanEnv(), process.execPath, [script, 'exercise', id], 15000));
      assert.equal(fingerprint(project), before);
      return counts;
    };
    return { id, strategy, beforeReview: result.pre?.scope ? check('pre') : null, final: check('project') };
  });
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const [command, id] = process.argv.slice(2);
  const output = command === 'exercise' ? await exercise(id, process.cwd()) : audit(resolve(command));
  console.log(JSON.stringify(output, null, 2));
}
