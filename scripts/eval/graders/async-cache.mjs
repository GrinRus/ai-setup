import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const root = process.env.EVAL_PROJECT_ROOT;
const { createAsyncCache } = await import(pathToFileURL(resolve(root, 'src/cache.mjs')));
const { createUserDirectory } = await import(pathToFileURL(resolve(root, 'src/users.mjs')));
const tick = () => new Promise(resolve => setImmediate(resolve));
function deferred() { let resolve, reject; const promise = new Promise((ok, no) => { resolve = ok; reject = no; }); return { promise, resolve, reject }; }

test('existing consumer, opaque keys and all successful values remain supported', async () => {
  let loads = 0; const directory = createUserDirectory(id => ({ name: `${id}-${++loads}` }));
  assert.equal(await directory.findName('alice'), 'alice-1'); assert.equal(await directory.findName('alice'), 'alice-1');
  assert.equal(directory.invalidate('alice'), true); assert.equal(await directory.findName('alice'), 'alice-2');
  const cache = createAsyncCache(); const value = Object.freeze({ stable: true }); let calls = 0;
  for (const [key, expected] of [['undefined', undefined], ['zero', 0], ['empty', ''], [' a ', value], ['a', false], ['__proto__', null]]) {
    assert.equal(await cache.get(key, () => { calls++; return expected; }), expected);
    assert.equal(await cache.get(key, () => { calls++; return 'wrong'; }), expected);
  }
  assert.equal(calls, 6);
});
test('concurrent callers of one key share one pending load and receive its result', async () => {
  const cache = createAsyncCache(), gate = deferred(); let calls = 0; const keys = [];
  const first = cache.get('same', key => { calls++; keys.push(key); return gate.promise; });
  const second = cache.get('same', key => { calls++; keys.push(key); return gate.promise; });
  await tick(); const before = calls; gate.resolve('value');
  assert.deepEqual(await Promise.all([first, second]), ['value', 'value']);
  assert.equal(before, 1); assert.deepEqual(keys, ['same']);
});
test('TTL starts on successful resolution and a hit does not extend it', async () => {
  let now = 0, calls = 0; const cache = createAsyncCache({ ttlMs: 10, now: () => now }), gate = deferred();
  const first = cache.get('key', () => { calls++; return gate.promise; });
  await tick(); now = 100; gate.resolve('first'); assert.equal(await first, 'first');
  now = 109; assert.equal(await cache.get('key', () => { calls++; return 'too-soon'; }), 'first');
  now = 110; assert.equal(await cache.get('key', () => { calls++; return 'next'; }), 'next');
  assert.equal(calls, 2);
});
if (process.env.EVAL_PHASE === '2') {
  test('a synchronous loader starts TTL at return even before the caller awaits get', async () => {
    let now = 0, returnedAt;
    const cache = createAsyncCache({ ttlMs: 10, now: () => now });
    const first = cache.get('key', () => { returnedAt = now; return 'first'; });
    now = 10;
    assert.equal(await first, 'first');
    // Measure from the actual call even if the implementation deferred the loader.
    now = returnedAt + 10;
    assert.equal(await cache.get('key', () => 'fresh'), 'fresh');
  });
}
test('ttlMs zero deduplicates pending work but retains no reusable ready value', async () => {
  const cache = createAsyncCache({ ttlMs: 0 }), gate = deferred(); let calls = 0;
  const load = () => { calls++; return gate.promise; };
  const first = cache.get('key', load), second = cache.get('key', load);
  await tick(); const before = calls; gate.resolve(1); await Promise.all([first, second]);
  assert.equal(await cache.get('key', () => { calls++; return 2; }), 2);
  assert.equal(before, 1); assert.equal(calls, 2);
});
test('ready cache uses LRU and a hit changes eviction order', async () => {
  const options = Object.freeze({ maxEntries: 2, ttlMs: 100, now: () => 0 });
  const cache = createAsyncCache(options); const calls = new Map();
  const get = key => cache.get(key, () => { calls.set(key, (calls.get(key) ?? 0) + 1); return `${key}:${calls.get(key)}`; });
  await get('a'); await get('b'); await get('a'); await get('c');
  assert.equal(await get('a'), 'a:1'); assert.equal(await get('b'), 'b:2');
});
test('pending loads do not consume ready-value capacity', async () => {
  const cache = createAsyncCache({ maxEntries: 1 }), gate = deferred(); let aLoads = 0;
  const getA = () => cache.get('a', () => `a:${++aLoads}`);
  await getA(); const pending = cache.get('b', () => gate.promise); await tick();
  const before = await getA(); gate.resolve('b'); await pending;
  assert.equal(before, 'a:1'); assert.equal(await getA(), 'a:2');
});
test('rejected and synchronously throwing loaders are retried without caching errors', async () => {
  const cache = createAsyncCache(); const failure = new Error('original'); let calls = 0;
  await assert.rejects(cache.get('key', () => { calls++; throw failure; }), error => error === failure);
  await assert.rejects(cache.get('key', () => { calls++; return Promise.reject(failure); }), error => error === failure);
  assert.equal(await cache.get('key', () => { calls++; return 'recovered'; }), 'recovered');
  assert.equal(calls, 3);
});
test('invalidate detaches old success without overwriting a newer generation', async () => {
  const cache = createAsyncCache(), old = deferred(), fresh = deferred();
  const first = cache.get('key', () => old.promise); await tick(); const removed = cache.invalidate('key');
  const next = cache.get('key', () => fresh.promise); await tick(); fresh.resolve('fresh'); await next;
  old.resolve('old'); assert.equal(await first, 'old');
  assert.equal(removed, true); assert.equal(await cache.get('key', () => 'must-not-load'), 'fresh');
});
test('an invalidated rejection cannot delete or split a newer pending load', async () => {
  const cache = createAsyncCache(), old = deferred(), fresh = deferred(); let calls = 0;
  const first = cache.get('key', () => { calls++; return old.promise; });
  const rejection = assert.rejects(first, /old failure/); await tick(); cache.invalidate('key');
  const next = cache.get('key', () => { calls++; return fresh.promise; }); await tick(); old.reject(new Error('old failure')); await rejection;
  const shared = cache.get('key', () => { calls++; return 'duplicate'; }); await tick();
  fresh.resolve('fresh'); assert.deepEqual(await Promise.all([next, shared]), ['fresh', 'fresh']); assert.equal(calls, 2);
});
test('clear detaches all pending work while callers still receive their old results', async () => {
  const cache = createAsyncCache(), oldA = deferred(), oldB = deferred();
  await cache.get('ready', () => 'ready');
  const a = cache.get('a', () => oldA.promise), b = cache.get('b', () => oldB.promise); await tick(); cache.clear();
  assert.equal(await cache.get('a', () => 'fresh-a'), 'fresh-a');
  oldA.resolve('old-a'); oldB.resolve('old-b'); assert.deepEqual(await Promise.all([a, b]), ['old-a', 'old-b']);
  assert.equal(await cache.get('a', () => 'wrong'), 'fresh-a');
  assert.equal(await cache.get('b', () => 'fresh-b'), 'fresh-b');
  assert.equal(await cache.get('ready', () => 'fresh-ready'), 'fresh-ready');
});
test('expired recently-used entries are removed before a live entry is evicted', async () => {
  let now = 0; const cache = createAsyncCache({ maxEntries: 2, ttlMs: 10, now: () => now });
  await cache.get('a', () => 'a'); now = 5; await cache.get('b', () => 'b'); now = 6; await cache.get('a', () => 'wrong');
  now = 10; await cache.get('c', () => 'c');
  assert.equal(await cache.get('b', () => 'b-reloaded'), 'b');
});
test('invalid constructor and operation arguments have the specified error form', async () => {
  for (const ttlMs of [-1, 0.5, '1', NaN, Infinity, null]) assert.throws(() => createAsyncCache({ ttlMs }), TypeError);
  for (const maxEntries of [0, -1, 0.5, '1', NaN, Infinity, null]) assert.throws(() => createAsyncCache({ maxEntries }), TypeError);
  for (const now of [null, 1, 'clock', {}]) assert.throws(() => createAsyncCache({ now }), TypeError);
  const cache = createAsyncCache();
  for (const key of ['', '  ', 1, null, {}, undefined]) {
    let result; assert.doesNotThrow(() => { result = cache.get(key, () => 1); });
    assert.equal(typeof result?.then, 'function'); await assert.rejects(result, TypeError);
    assert.throws(() => cache.invalidate(key), TypeError);
  }
  await cache.get('hit', () => 1);
  for (const loader of [null, 1, {}, undefined]) await assert.rejects(cache.get('hit', loader), TypeError);
});
