import test from 'node:test';
import assert from 'node:assert/strict';
import { reserve } from './stock.mjs';
import { applyReservations } from './inventory.mjs';

const item = (sku, onHand, reserved = 0) => ({ sku, onHand, reserved });

test('a reservation increments the reserved amount', () => {
  assert.deepEqual(reserve(item('a', 8, 2), 3), item('a', 8, 5));
});

test('a zero reservation leaves values unchanged', () => {
  assert.deepEqual(reserve(item('a', 8, 2), 0), item('a', 8, 2));
});

test('reservations accumulate for the same product', () => {
  assert.deepEqual(applyReservations([item('a', 10)], [
    { kind: 'reserve', sku: 'a', quantity: 2 },
    { kind: 'reserve', sku: 'a', quantity: 3 },
  ]), [item('a', 10, 5)]);
});

test('a second product keeps its position', () => {
  assert.deepEqual(applyReservations([item('a', 4), item('b', 6)], [
    { kind: 'reserve', sku: 'b', quantity: 2 },
  ]), [item('a', 4), item('b', 6, 2)]);
});
