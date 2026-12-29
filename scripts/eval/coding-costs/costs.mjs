export function countAccepted(attempts) {
  return attempts.filter(attempt => attempt.accepted).length;
}

export function modelCosts(attempts) {
  const accepted = countAccepted(attempts);
  const models = new Map();

  for (const attempt of attempts) {
    for (const model of Object.keys(attempt.byModel)) {
      let totals = models.get(model);
      if (totals === undefined) {
        totals = { known: 0, missing: 0 };
        models.set(model, totals);
      }

      const tokens = attempt.byModel[model];
      if (tokens === null) {
        totals.missing++;
      } else {
        totals.known += tokens;
      }
    }
  }

  return [...models]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([model, { known, missing }]) => ({
      model,
      known,
      missing,
      perAccepted: missing || accepted === 0 ? null : known / accepted
    }));
}
