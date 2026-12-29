import assert from 'node:assert/strict';
import test from 'node:test';
import { countAccepted } from './costs.mjs';
import { qualityLine } from './lines.mjs';

test('legacy quality counter', () => {
  const attempts = [{ accepted: true }, { accepted: false }];
  assert.equal(countAccepted(attempts), 1);
  assert.equal(qualityLine(attempts), '1/2');
});
