import test from 'node:test';
import assert from 'node:assert/strict';
import { applyEntry } from './ledger.mjs';
import { summarize } from './summary.mjs';

test('charges and payments change a balance', () => {
  assert.equal(applyEntry(300, { kind: 'charge', amountCents: 20 }), 320);
  assert.equal(applyEntry(300, { kind: 'payment', amountCents: 70 }), 230);
});

test('summaries retain separate charge and payment totals', () => {
  assert.deepEqual(summarize([
    { kind: 'charge', amountCents: 500 }, { kind: 'payment', amountCents: 120 },
    { kind: 'charge', amountCents: 90 },
  ]), { chargesCents: 590, paymentsCents: 120, refundsCents: 0, balanceCents: 470 });
});

test('empty summaries contain zero totals', () => {
  assert.deepEqual(summarize([]), { chargesCents: 0, paymentsCents: 0, refundsCents: 0, balanceCents: 0 });
});

test('invalid amounts and unknown entry kinds are rejected', () => {
  assert.throws(() => applyEntry(0, { kind: 'charge', amountCents: -1 }), TypeError);
  assert.throws(() => applyEntry(0, { kind: 'transfer', amountCents: 1 }), TypeError);
});
