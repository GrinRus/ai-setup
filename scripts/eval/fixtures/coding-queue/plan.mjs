import { nextJob } from './queue.mjs';

export function planJobs(jobs, now = 0, limit = 1) {
  const next = nextJob(jobs, now);
  return limit === 0 || !next ? [] : [next.id];
}
