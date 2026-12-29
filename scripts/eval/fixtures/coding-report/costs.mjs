export function countAccepted(attempts) {
  return attempts.filter(attempt => attempt.accepted).length;
}
