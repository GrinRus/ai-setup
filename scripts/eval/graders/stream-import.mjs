import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.EVAL_PROJECT_ROOT;
const { readRecords } = await import(pathToFileURL(resolve(root, 'src/reader.mjs')));
const { summarizeEvents } = await import(pathToFileURL(resolve(root, 'src/summary.mjs')));
const collect = async source => { const result = []; for await (const value of source) result.push(value); return result; };
const bytes = text => Buffer.from(text);
const byByte = text => [...bytes(text)].map(byte => Uint8Array.of(byte));

test('UTF-8 and JSON boundaries may occur at every byte', async () => {
  const chunks = [new Uint8Array(), ...byByte('{"city":"Йошкар-Ола 😀"}\r\nnull\n[1,2]'), new Uint8Array()];
  assert.deepEqual(await collect(readRecords(chunks)), [
    { line: 1, value: { city: 'Йошкар-Ола 😀' } }, { line: 2, value: null }, { line: 3, value: [1, 2] },
  ]);
});
test('physical line numbers include blank lines and CRLF, including an unterminated tail', async () => {
  const source = (async function* () { yield bytes('\n  \r'); yield bytes('\n1\r\n\t\n'); yield bytes('false'); })();
  assert.deepEqual(await collect(readRecords(source)), [{ line: 3, value: 1 }, { line: 5, value: false }]);
});
test('a chunk view uses its byteOffset and byteLength and empty chunks are harmless', async () => {
  const backing = bytes('bad-prefix{"v":7}\nbad-suffix');
  const view = new Uint8Array(backing.buffer, backing.byteOffset + 10, 8);
  assert.deepEqual(await collect(readRecords([new Uint8Array(), view, new Uint8Array()])), [{ line: 1, value: { v: 7 } }]);
});
test('a source may reuse its chunk buffer while a record spans chunks', async () => {
  const backing = Buffer.alloc(32);
  async function* source() {
    for (const part of ['{"name":"', 'reuse"}\n']) {
      const length = backing.write(part);
      yield backing.subarray(0, length);
    }
  }
  assert.deepEqual(await collect(readRecords(source())), [{ line: 1, value: { name: 'reuse' } }]);
});
test('throw mode diagnoses malformed JSON and UTF-8 at the physical line', async () => {
  for (const broken of [bytes('{oops}'), Uint8Array.of(0xc3, 0x28)]) {
    await assert.rejects(collect(readRecords([bytes('\n1\n'), broken, bytes('\n2')])), error => error.code === 'INVALID_RECORD' && error.line === 3);
  }
});
test('skip drops only malformed lines and keeps physical numbering after invalid UTF-8', async () => {
  const source = [bytes('\n{bad}\n'), Uint8Array.of(0xc3), Uint8Array.of(0x28, 10), ...byByte('{"ok":"✓"}\n')];
  assert.deepEqual(await collect(readRecords(source, { invalid: 'skip' })), [{ line: 4, value: { ok: '✓' } }]);
});
test('ready records are yielded before pulling another chunk and break closes upstream', async () => {
  let pulls = 0, closed = false;
  async function* source() { try { pulls++; yield bytes('1\n2\n'); pulls++; yield bytes('3\n'); } finally { closed = true; } }
  const records = readRecords(source());
  assert.deepEqual(await records.next(), { value: { line: 1, value: 1 }, done: false }); assert.equal(pulls, 1);
  assert.deepEqual(await records.next(), { value: { line: 2, value: 2 }, done: false }); assert.equal(pulls, 1);
  await records.return(); assert.equal(closed, true); assert.equal(pulls, 1);
});
test('reader failure closes upstream; source errors retain identity even in skip', async () => {
  let closed = false;
  async function* malformed() { try { yield bytes('{bad}\n'); yield bytes('1\n'); } finally { closed = true; } }
  await assert.rejects(collect(readRecords(malformed())), error => error.code === 'INVALID_RECORD'); assert.equal(closed, true);
  const failure = new Error('source broke');
  async function* failing() { yield bytes('1\n'); throw failure; }
  await assert.rejects(collect(readRecords(failing(), { invalid: 'skip' })), error => error === failure);
});
test('invalid source, chunks and options are TypeError and skip cannot hide them', async () => {
  for (const source of [null, 1, {}, undefined]) await assert.rejects(collect(readRecords(source)), TypeError);
  for (const chunk of ['1\n', 1, null, {}, [49, 10]]) await assert.rejects(collect(readRecords([chunk], { invalid: 'skip' })), TypeError);
  for (const options of [null, [], 1, 'skip', { invalid: null }, { invalid: 'ignore' }]) await assert.rejects(collect(readRecords([], options)), TypeError);
});
test('summary aggregates valid events and sorts opaque user IDs by JS lexical order', async () => {
  const events = [{ user: 'z', amount: 0 }, { user: '__proto__', amount: 2 }, { user: ' a ', amount: 1.5 }, { user: 'A', amount: 3 }, { user: '__proto__', amount: 4 }];
  const result = await summarizeEvents(byByte(events.map(JSON.stringify).join('\n')));
  assert.deepEqual(result, { count: 5, total: 10.5, users: [
    { user: ' a ', count: 1, total: 1.5 }, { user: 'A', count: 1, total: 3 },
    { user: '__proto__', count: 2, total: 6 }, { user: 'z', count: 1, total: 0 },
  ] });
});
test('summary skip handles invalid records and invalid events independently', async () => {
  const input = '\n{"user":"b","amount":2}\n{bad}\nnull\n{"user":" ","amount":1}\n{"user":"b","amount":-1}\n{"user":"a","amount":3}';
  assert.deepEqual(await summarizeEvents(byByte(input), { invalid: 'skip' }), { count: 2, total: 5, users: [
    { user: 'a', count: 1, total: 3 }, { user: 'b', count: 1, total: 2 },
  ] });
});
test('summary errors identify the actual physical line and preserve reader/source failures', async () => {
  for (const value of [null, [], 1, {}, { user: '', amount: 1 }, { user: 'a', amount: '2' }, { user: 'a', amount: -1 }, { user: 7, amount: 1 }]) {
    await assert.rejects(summarizeEvents([bytes('\n{"user":"ok","amount":1}\n' + JSON.stringify(value))]), error => error.code === 'INVALID_EVENT' && error.line === 3);
  }
  await assert.rejects(summarizeEvents([bytes('{bad}')]), error => error.code === 'INVALID_RECORD' && error.line === 1);
  const failure = new Error('upstream failure');
  async function* source() { throw failure; }
  await assert.rejects(summarizeEvents(source(), { invalid: 'skip' }), error => error === failure);
});
test('empty and whitespace-only streams retain the existing empty report contract', async () => {
  for (const source of [[], [bytes('  \r\n\n\t')]]) assert.deepEqual(await summarizeEvents(source), { count: 0, total: 0, users: [] });
});
