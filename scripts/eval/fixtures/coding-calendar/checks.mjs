import test from 'node:test';
import assert from 'node:assert/strict';
import { isWorkingDay } from './dates.mjs';
import { addWorkingDays } from './schedule.mjs';

test('weekdays work and weekends do not', () => {
  assert.equal(isWorkingDay('2026-06-08'), true);
  assert.equal(isWorkingDay('2026-06-06'), false);
  assert.equal(isWorkingDay('2026-06-07'), false);
});

test('working-day calculation crosses a weekend and month boundary', () => {
  assert.equal(addWorkingDays('2026-05-29', 1), '2026-06-01');
  assert.equal(addWorkingDays('2026-05-29', 2), '2026-06-02');
});

test('zero days preserves the start even on a weekend', () => {
  assert.equal(addWorkingDays('2026-06-06', 0), '2026-06-06');
});

test('negative and fractional day counts are rejected', () => {
  assert.throws(() => addWorkingDays('2026-06-08', -1), TypeError);
  assert.throws(() => addWorkingDays('2026-06-08', 1.5), TypeError);
});
