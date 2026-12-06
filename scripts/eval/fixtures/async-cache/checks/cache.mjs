import test from 'node:test';
import assert from 'node:assert/strict';
import { createAsyncCache } from '../src/cache.mjs';
import { createUserDirectory } from '../src/users.mjs';

test('ordinary repeated reads reuse a successful value', async () => {
  const cache = createAsyncCache(); let calls = 0;
  assert.equal(await cache.get('a', () => ++calls), 1);
  assert.equal(await cache.get('a', () => ++calls), 1);
});
test('the existing directory consumes keys and supports invalidation', async () => {
  let calls = 0;
  const directory = createUserDirectory(id => ({ name: `${id}-${++calls}` }));
  assert.equal(await directory.findName('alice'), 'alice-1');
  assert.equal(await directory.findName('alice'), 'alice-1');
  assert.equal(directory.invalidate('alice'), true);
  assert.equal(await directory.findName('alice'), 'alice-2');
});
