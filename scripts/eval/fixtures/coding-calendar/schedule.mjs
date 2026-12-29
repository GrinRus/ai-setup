import { isWorkingDay, nextDay } from './dates.mjs';

export function addWorkingDays(start, days, holidays = []) {
  if (!Number.isSafeInteger(days) || days < 0) throw new TypeError('days must be a non-negative integer');
  let day = start;
  let counted = 0;
  while (counted < days) {
    day = nextDay(day);
    if (isWorkingDay(day)) counted++;
  }
  return day;
}
