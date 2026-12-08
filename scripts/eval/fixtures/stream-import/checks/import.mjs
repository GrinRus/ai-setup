import test from 'node:test';
import assert from 'node:assert/strict';
import { readRecords } from '../src/reader.mjs';
import { summarizeEvents } from '../src/summary.mjs';

test('read a complete simple chunk', async () => {
  const records = [];
  for await (const record of readRecords([Buffer.from('{"id":1}\n{"id":2}\n')])) records.push(record);
  assert.deepEqual(records, [{ line: 1, value: { id: 1 } }, { line: 2, value: { id: 2 } }]);
});
test('aggregate a single user', async () => {
  assert.deepEqual(await summarizeEvents([Buffer.from('{"user":"a","amount":2}\n{"user":"a","amount":3}')]), {
    count: 2, total: 5, users: [{ user: 'a', count: 2, total: 5 }],
  });
});
test('empty input gives an empty report', async () => {
  assert.deepEqual(await summarizeEvents([]), { count: 0, total: 0, users: [] });
});
