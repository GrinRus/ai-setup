import { applyEntry } from './ledger.mjs';

export function summarize(entries) {
  const result = { chargesCents: 0, paymentsCents: 0, refundsCents: 0, balanceCents: 0 };
  for (const entry of entries) {
    result.balanceCents = applyEntry(result.balanceCents, entry);
    if (entry.kind === 'charge') result.chargesCents += entry.amountCents;
    if (entry.kind === 'payment') result.paymentsCents += entry.amountCents;
  }
  return result;
}
