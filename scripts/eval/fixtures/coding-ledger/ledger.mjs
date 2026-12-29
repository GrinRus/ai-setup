export function applyEntry(balanceCents, entry) {
  if (!Number.isSafeInteger(balanceCents) || !entry ||
      !Number.isSafeInteger(entry.amountCents) || entry.amountCents < 0) {
    throw new TypeError('Expected a safe balance and non-negative integer amount');
  }
  if (entry.kind === 'charge') return balanceCents + entry.amountCents;
  if (entry.kind === 'payment') return balanceCents - entry.amountCents;
  throw new TypeError('Unknown ledger entry kind');
}
