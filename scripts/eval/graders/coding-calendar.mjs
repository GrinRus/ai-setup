import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.EVAL_PROJECT_ROOT) throw new Error('EVAL_PROJECT_ROOT is required');
const root = resolve(process.env.EVAL_PROJECT_ROOT);
const { isWorkingDay } = await import(pathToFileURL(resolve(root, 'dates.mjs')).href);
const { addWorkingDays } = await import(pathToFileURL(resolve(root, 'schedule.mjs')).href);

test('a holiday on a weekday is not a working day', () => {
  assert.equal(isWorkingDay('2026-06-08', ['2026-06-08']), false);
  assert.equal(isWorkingDay('2026-06-09', ['2026-06-08']), true);
});

test('weekends stay closed and duplicate holidays do not change the result', () => {
  assert.equal(isWorkingDay('2026-06-06', []), false);
  assert.equal(isWorkingDay('2026-06-07', ['2026-06-07']), false);
  assert.equal(isWorkingDay('2026-06-08', ['2026-06-08', '2026-06-08']), false);
});

test('a weekday holiday and weekend are skipped together', () => {
  const holidays = ['2026-06-08'];
  assert.equal(addWorkingDays('2026-06-05', 1, holidays), '2026-06-09');
  assert.equal(addWorkingDays('2026-06-05', 2, holidays), '2026-06-10');
});

test('two holidays, including one weekend date, are counted correctly', () => {
  assert.equal(addWorkingDays('2026-06-05', 3,
    ['2026-06-06', '2026-06-08', '2026-06-10']), '2026-06-12');
});

test('zero days returns the start even when it is a holiday', () => {
  assert.equal(addWorkingDays('2026-06-08', 0, ['2026-06-08']), '2026-06-08');
  assert.equal(addWorkingDays('2026-06-06', 0, ['2026-06-06']), '2026-06-06');
});

test('without holidays, prior weekend and year boundary behavior remains', () => {
  assert.equal(addWorkingDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addWorkingDays('2026-05-29', 1, []), '2026-06-01');
  assert.equal(isWorkingDay('2026-06-08'), true);
});

test('leap-day holiday is skipped and the input is unchanged', () => {
  const holidays = Object.freeze(['2028-02-29']);
  assert.equal(isWorkingDay('2028-02-29', holidays), false);
  assert.equal(addWorkingDays('2028-02-28', 1, holidays), '2028-03-01');
  assert.deepEqual(holidays, ['2028-02-29']);
});

test('original project checks are preserved and at least two checks are added', () => {
  const initial = readFileSync(new URL('../fixtures/coding-calendar/checks.mjs', import.meta.url), 'utf8');
  const current = readFileSync(resolve(root, 'checks.mjs'), 'utf8');
  assert.ok(current.startsWith(initial), 'Do not change existing checks');
  assert.ok((current.slice(initial.length).match(/\b(?:test|it)\s*\(/gu) ?? []).length >= 2, 'Add at least two checks');
});
