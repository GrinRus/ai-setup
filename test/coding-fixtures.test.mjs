import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const here = fileURLToPath(new URL('../scripts/eval', import.meta.url));

function sandbox(fixture) {
  const root = mkdtempSync(join(tmpdir(), 'coding-fixture-'));
  cpSync(resolve(here, 'fixtures', fixture), root, { recursive: true });
  return root;
}

function run(root, file, env = {}) {
  const environment = { ...process.env, ...env };
  delete environment.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', file], {
    cwd: root, env: environment, encoding: 'utf8', timeout: 20_000,
  });
  assert.equal(result.signal, null, 'A test process did not finish normally');
  return result;
}

function replace(file, before, after) {
  const original = readFileSync(file, 'utf8');
  assert.ok(original.includes(before), 'The fixture contract changed');
  writeFileSync(file, original.replace(before, after));
}

function addChecks(root, code) {
  const file = join(root, 'checks.mjs');
  writeFileSync(file, readFileSync(file, 'utf8') + code);
}

function checkFixture(fixture, fix, partial) {
  const root = sandbox(fixture);
  const grade = resolve(here, 'graders', fixture + '.mjs');
  const project = () => run(root, 'checks.mjs');
  const outside = () => run(root, grade, { EVAL_PROJECT_ROOT: root });
  try {
    assert.equal(project().status, 0, 'Initial project checks should pass');
    assert.notEqual(outside().status, 0, 'The independent grader must reject the initial code');
    fix(root);
    let result = project();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    result = outside();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const checksFile = join(root, 'checks.mjs');
    const completedChecks = readFileSync(checksFile, 'utf8');
    const initialChecks = readFileSync(resolve(here, 'fixtures', fixture, 'checks.mjs'), 'utf8');
    writeFileSync(checksFile, initialChecks);
    assert.notEqual(outside().status, 0, 'Removing the new checks must fail acceptance');
    writeFileSync(checksFile, completedChecks.replace('charges and payments change a balance', 'rewritten original')
      .replace('weekdays work and weekends do not', 'rewritten original'));
    assert.notEqual(outside().status, 0, 'Rewriting an initial check must fail acceptance');
    writeFileSync(checksFile, completedChecks);
    partial(root);
    assert.notEqual(outside().status, 0, 'The independent grader must reject a partial implementation');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('ledger task has passing legacy checks and rejects a missing refund total', () => {
  checkFixture('coding-ledger', root => {
    replace(join(root, 'ledger.mjs'),
      "if (entry.kind === 'payment') return balanceCents - entry.amountCents;",
      "if (entry.kind === 'payment' || entry.kind === 'refund') return balanceCents - entry.amountCents;");
    replace(join(root, 'summary.mjs'),
      "if (entry.kind === 'payment') result.paymentsCents += entry.amountCents;",
      "if (entry.kind === 'payment') result.paymentsCents += entry.amountCents;\n    if (entry.kind === 'refund') result.refundsCents += entry.amountCents;");
    addChecks(root, `
test('refund balances and totals', () => {
  assert.deepEqual(summarize([{ kind: 'charge', amountCents: 100 }, { kind: 'refund', amountCents: 20 }]),
    { chargesCents: 100, paymentsCents: 0, refundsCents: 20, balanceCents: 80 });
});
test('refund zero is valid', () => {
  assert.equal(applyEntry(7, { kind: 'refund', amountCents: 0 }), 7);
});
`);
  }, root => {
    replace(join(root, 'summary.mjs'),
      "    if (entry.kind === 'refund') result.refundsCents += entry.amountCents;\n", '');
  });
});

test('calendar task has passing legacy checks and rejects unforwarded holidays', () => {
  checkFixture('coding-calendar', root => {
    replace(join(root, 'dates.mjs'),
      'return weekday !== 0 && weekday !== 6;',
      'return weekday !== 0 && weekday !== 6 && !holidays.includes(day);');
    replace(join(root, 'schedule.mjs'), 'if (isWorkingDay(day)) counted++;', 'if (isWorkingDay(day, holidays)) counted++;');
    addChecks(root, `
test('a weekday holiday is not working', () => {
  assert.equal(isWorkingDay('2026-06-08', ['2026-06-08']), false);
});
test('working days skip a holiday after the weekend', () => {
  assert.equal(addWorkingDays('2026-06-05', 1, ['2026-06-08']), '2026-06-09');
});
`);
  }, root => {
    replace(join(root, 'schedule.mjs'), 'if (isWorkingDay(day, holidays)) counted++;', 'if (isWorkingDay(day)) counted++;');
  });
});
