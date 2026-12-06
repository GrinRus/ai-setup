import { listTaskIds } from './tasks.mjs';

export function buildPlan(tasks, _options = {}) {
  const order = listTaskIds(tasks);
  return { batches: order.length ? [order] : [], order };
}
