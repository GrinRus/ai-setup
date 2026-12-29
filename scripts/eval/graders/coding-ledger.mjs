import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.EVAL_PROJECT_ROOT) throw new Error('EVAL_PROJECT_ROOT is required');
const root = resolve(process.env.EVAL_PROJECT_ROOT);
const { applyEntry } = await import(pathToFileURL(resolve(root, 'ledger.mjs')).href);
const { summarize } = await import(pathToFileURL(resolve(root, 'summary.mjs')).href);

test('a refund reduces an existing balance', () => {
  assert.equal(applyEntry(700, { kind: 'refund', amountCents: 220 }), 480);
});

test('zero refund and refund exceeding the balance are valid', () => {
  assert.equal(applyEntry(75, { kind: 'refund', amountCents: 0 }), 75);
  assert.equal(applyEntry(75, { kind: 'refund', amountCents: 200 }), -125);
});

test('legacy charges and payments keep their existing signs', () => {
  assert.equal(applyEntry(-20, { kind: 'charge', amountCents: 100 }), 80);
  assert.equal(applyEntry(20, { kind: 'payment', amountCents: 100 }), -80);
  assert.throws(() => applyEntry(0, { kind: 'unknown', amountCents: 2 }), TypeError);
});

test('mixed entries have independent totals and exact balance', () => {
  assert.deepEqual(summarize([
    { kind: 'charge', amountCents: 1100 },
    { kind: 'refund', amountCents: 175 },
    { kind: 'payment', amountCents: 200 },
    { kind: 'refund', amountCents: 55 },
    { kind: 'charge', amountCents: 90 },
  ]), { chargesCents: 1190, paymentsCents: 200, refundsCents: 230, balanceCents: 760 });
});

test('standalone refunds and zero values accumulate separately', () => {
  assert.deepEqual(summarize([
    { kind: 'refund', amountCents: 70 }, { kind: 'refund', amountCents: 0 },
    { kind: 'refund', amountCents: 9 },
  ]), { chargesCents: 0, paymentsCents: 0, refundsCents: 79, balanceCents: -79 });
});

test('empty and charge-payment-only summaries stay compatible', () => {
  assert.deepEqual(summarize([]), { chargesCents: 0, paymentsCents: 0, refundsCents: 0, balanceCents: 0 });
  assert.deepEqual(summarize([
    { kind: 'payment', amountCents: 30 }, { kind: 'charge', amountCents: 10 },
  ]), { chargesCents: 10, paymentsCents: 30, refundsCents: 0, balanceCents: -20 });
});

test('operations do not mutate a frozen array or its records', () => {
  const refund = Object.freeze({ kind: 'refund', amountCents: 34 });
  const charge = Object.freeze({ kind: 'charge', amountCents: 50 });
  const entries = Object.freeze([refund, charge]);
  assert.equal(applyEntry(20, refund), -14);
  assert.deepEqual(summarize(entries), { chargesCents: 50, paymentsCents: 0, refundsCents: 34, balanceCents: 16 });
  assert.deepEqual(entries, [{ kind: 'refund', amountCents: 34 }, { kind: 'charge', amountCents: 50 }]);
});

test('original project checks are preserved and at least two checks are added', () => {
  const initial = readFileSync(new URL('../fixtures/coding-ledger/checks.mjs', import.meta.url), 'utf8');
  const current = readFileSync(resolve(root, 'checks.mjs'), 'utf8');
  assert.ok(current.startsWith(initial), 'Do not change existing checks');
  assert.ok((current.slice(initial.length).match(/\b(?:test|it)\s*\(/gu) ?? []).length >= 2, 'Add at least two checks');
});
