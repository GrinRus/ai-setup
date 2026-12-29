import { countAccepted, modelCosts } from './costs.mjs';

export function qualityLine(attempts) {
  return countAccepted(attempts) + '/' + attempts.length;
}

export function modelLines(attempts) {
  return modelCosts(attempts).map(({ model, known, missing, perAccepted }) =>
    `${model} | ${known} | ${missing} | ${perAccepted === null ? 'unknown' : perAccepted.toFixed(2)}`
  );
}
