export function nextJob(jobs, now = 0) {
  return jobs[0] ?? null;
}
