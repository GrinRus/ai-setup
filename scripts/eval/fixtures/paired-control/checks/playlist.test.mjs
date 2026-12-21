import test from 'node:test';
import assert from 'node:assert/strict';
import { listTracks } from '../src/playlist.mjs';

test('listTracks returns ID and title in input order', () => {
  const tracks = [{ id: 'b', title: 'Second', seconds: 8 }, { id: 'a', title: 'First', seconds: 3 }];
  assert.deepEqual(listTracks(tracks), [{ id: 'b', title: 'Second' }, { id: 'a', title: 'First' }]);
});

test('listTracks accepts an empty list', () => {
  assert.deepEqual(listTracks([]), []);
});

test('listTracks does not change inputs and creates new records', () => {
  const source = Object.freeze({ id: 'a', title: 'A', seconds: 2 });
  const tracks = Object.freeze([source]);
  const listed = listTracks(tracks);
  assert.deepEqual(source, { id: 'a', title: 'A', seconds: 2 });
  assert.notStrictEqual(listed, tracks);
  assert.notStrictEqual(listed[0], source);
});
