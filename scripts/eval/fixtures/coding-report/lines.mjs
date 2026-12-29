import { countAccepted } from './costs.mjs';

export function qualityLine(attempts) {
  return countAccepted(attempts) + '/' + attempts.length;
}
