import { mergeIntervals } from './intervals.mjs';

export function availableWithin(window, busy) {
  const merged = mergeIntervals(busy);
  if (!merged.length) return [[...window]];
  const [start, end] = window;
  const [busyStart, busyEnd] = merged[0];
  return [[start, busyStart], [busyEnd, end]].filter(([a, b]) => a < b);
}
