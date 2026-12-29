import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('../scripts/eval', import.meta.url));

const fixtures = {
  queue: {
    first: 'queue.mjs',
    second: 'plan.mjs',
    firstSolution: `export function nextJob(jobs, now = 0) {
  let selected = null;
  for (const job of jobs) {
    if (job.availableAt <= now && (!selected || job.priority > selected.priority ||
        (job.priority === selected.priority && job.availableAt < selected.availableAt))) selected = job;
  }
  return selected;
}
`,
    secondSolution: `import { nextJob } from './queue.mjs';

export function planJobs(jobs, now = 0, limit = 1) {
  const remaining = [...jobs], result = [];
  while (result.length < limit) {
    const next = nextJob(remaining, now);
    if (!next) break;
    result.push(next.id);
    remaining.splice(remaining.indexOf(next), 1);
  }
  return result;
}
`,
    tests: `
test('plan chooses by priority', () => {
  assert.deepEqual(planJobs([{ id: 'a', priority: 1, availableAt: 0 }, { id: 'b', priority: 2, availableAt: 0 }], 0, 2), ['b', 'a']);
});
test('future jobs are not chosen', () => {
  assert.equal(nextJob([{ id: 'a', priority: 9, availableAt: 2 }], 1), null);
});
`,
    breakBefore: 'job.availableAt <= now',
    breakAfter: 'true',
  },
  stock: {
    first: 'stock.mjs',
    second: 'inventory.mjs',
    firstSolution: `function amount(quantity) {
  if (!Number.isSafeInteger(quantity) || quantity < 0) throw new TypeError('Invalid quantity');
}
export function reserve(item, quantity) {
  amount(quantity);
  if (quantity > item.onHand - item.reserved) throw new RangeError('Insufficient stock');
  return { ...item, reserved: item.reserved + quantity };
}
export function release(item, quantity) {
  amount(quantity);
  if (quantity > item.reserved) throw new RangeError('Insufficient reservation');
  return { ...item, reserved: item.reserved - quantity };
}
`,
    secondSolution: `import { reserve, release } from './stock.mjs';

export function applyReservations(items, requests) {
  const result = [...items];
  for (const request of requests) {
    const i = result.findIndex(item => item.sku === request.sku);
    if (i < 0) throw new RangeError('Unknown sku');
    if (request.kind === 'reserve') result[i] = reserve(result[i], request.quantity);
    else if (request.kind === 'release') result[i] = release(result[i], request.quantity);
    else throw new TypeError('Unknown operation');
  }
  return result;
}
`,
    tests: `
test('release then reserve updates current availability', () => {
  assert.deepEqual(applyReservations([item('a', 5, 5)], [
    { kind: 'release', sku: 'a', quantity: 3 }, { kind: 'reserve', sku: 'a', quantity: 2 },
  ]), [item('a', 5, 4)]);
});
test('over-reservation is rejected', () => {
  assert.throws(() => reserve(item('a', 5, 4), 2), RangeError);
});
`,
    breakBefore: "else if (request.kind === 'release') result[i] = release(result[i], request.quantity);",
    breakAfter: "else if (request.kind === 'release') result[i] = reserve(result[i], request.quantity);",
  },
  intervals: {
    first: 'intervals.mjs',
    second: 'availability.mjs',
    firstSolution: `export function mergeIntervals(intervals) {
  const sorted = intervals.map(part => [...part]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const result = [];
  for (const [start, end] of sorted) {
    const last = result.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}
`,
    secondSolution: `import { mergeIntervals } from './intervals.mjs';

export function availableWithin(window, busy) {
  const [start, end] = window;
  const clipped = busy.map(([a, b]) => [Math.max(a, start), Math.min(b, end)]).filter(([a, b]) => a < b);
  const merged = mergeIntervals(clipped), result = [];
  let previous = start;
  for (const [a, b] of merged) {
    if (previous < a) result.push([previous, a]);
    previous = b;
  }
  if (previous < end) result.push([previous, end]);
  return result;
}
`,
    tests: `
test('touching intervals merge', () => {
  assert.deepEqual(mergeIntervals([[3, 5], [1, 3]]), [[1, 5]]);
});
test('overlapping busy intervals are clamped', () => {
  assert.deepEqual(availableWithin([0, 10], [[8, 12], [2, 4], [3, 6]]), [[0, 2], [6, 8]]);
});
`,
    breakBefore: 'start <= last[1]',
    breakAfter: 'start < last[1]',
  },
};

function run(root, file, env = {}) {
  const environment = { ...process.env, ...env };
  delete environment.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', file], {
    cwd: root, env: environment, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(result.signal, null, 'A test process did not finish normally');
  return result;
}

function source(name) {
  return resolve(here, 'fixtures', 'coding-' + name);
}

for (const [name, fixture] of Object.entries(fixtures)) {
  test(name + ' fixture accepts a complete solution and rejects incomplete or altered work', t => {
    const root = mkdtempSync(join(tmpdir(), 'coding-new-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    cpSync(source(name), root, { recursive: true });
    const check = () => run(root, 'checks.mjs');
    const grade = () => run(root, resolve(here, 'graders', 'coding-' + name + '.mjs'), { EVAL_PROJECT_ROOT: root });
    const initial = check();
    assert.equal(initial.status, 0, initial.stdout);
    assert.match(initial.stdout, /^# tests 4$/m);
    const starter = grade();
    assert.notEqual(starter.status, 0);
    assert.match(starter.stdout, /^# tests 8$/m);
    writeFileSync(join(root, fixture.first), fixture.firstSolution);
    writeFileSync(join(root, fixture.second), fixture.secondSolution);
    const tests = join(root, 'checks.mjs');
    const original = readFileSync(tests, 'utf8');
    writeFileSync(tests, original + fixture.tests);
    const accepted = check();
    assert.equal(accepted.status, 0, accepted.stdout);
    const correct = grade();
    assert.equal(correct.status, 0, correct.stdout + correct.stderr);
    assert.match(correct.stdout, /^# tests 8$/m);
    writeFileSync(tests, original);
    assert.notEqual(grade().status, 0, 'Removing new tests must be rejected');
    writeFileSync(tests, original.replace(/test\('/u, "test('modified ") + fixture.tests);
    assert.notEqual(grade().status, 0, 'Changing an original test must be rejected');
    writeFileSync(tests, original + fixture.tests);
    const target = name === 'queue' || name === 'intervals' ? fixture.first : fixture.second;
    const complete = readFileSync(join(root, target), 'utf8');
    assert.ok(complete.includes(fixture.breakBefore));
    writeFileSync(join(root, target), complete.replace(fixture.breakBefore, fixture.breakAfter));
    assert.notEqual(grade().status, 0, 'A partial implementation must be rejected');
  });
}
