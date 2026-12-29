export function isWorkingDay(day, holidays = []) {
  const weekday = new Date(day + 'T00:00:00.000Z').getUTCDay();
  return weekday !== 0 && weekday !== 6;
}

export function nextDay(day) {
  const date = new Date(day + 'T00:00:00.000Z');
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
