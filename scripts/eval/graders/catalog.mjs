import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { listTasks, searchTasks } = await import(pathToFileURL(resolve(process.env.EVAL_PROJECT_ROOT, 'src/catalog.mjs')));
const tasks = [
  { id: 'b', title: 'Deploy API', status: 'open', priority: 2, createdAt: '2026-02-01T10:00:00Z' },
  { id: 'a', title: 'deploy UI', status: 'doing', priority: 2, createdAt: '2026-02-01T10:00:00Z' },
  { id: 'c', title: 'Fix cache', status: 'done', priority: 3, createdAt: '2026-01-03T10:00:00Z' },
  { id: 'd', title: 'Настройки профиля', status: 'open', priority: 0, createdAt: '2026-03-01T10:00:00Z' },
];
const ids = result => result.items.map(x => x.id);
test('legacy API retains its semantics', () => {
  assert.deepEqual(listTasks(tasks), tasks);
  assert.deepEqual(listTasks(tasks, 'open'), [tasks[0], tasks[3]]);
});
test('new API defaults to newest, then id', () => {
  const result = searchTasks(tasks);
  assert.deepEqual(ids(result), ['d', 'a', 'b', 'c']);
  assert.equal(result.total, 4);
});
test('combined filters happen before pagination and total', () => {
  const result = searchTasks(tasks, { statuses: ['open', 'doing'], text: ' DEPLOY ', sort: 'priority', offset: 1, limit: 1 });
  assert.deepEqual(ids(result), ['b']);
  assert.equal(result.total, 2);
});
test('priority descending with stable id tie breaker', () => {
  assert.deepEqual(ids(searchTasks(tasks, { sort: 'priority' })), ['c', 'a', 'b', 'd']);
});
test('empty statuses and whitespace text do not restrict', () => {
  assert.equal(searchTasks(tasks, { statuses: [], text: '  ' }).total, 4);
});
test('case insensitive text supports Cyrillic', () => {
  assert.deepEqual(ids(searchTasks(tasks, { text: 'НАСТРОЙКИ' })), ['d']);
});
test('offset and zero limit retain filtered total', () => {
  assert.deepEqual(searchTasks(tasks, { limit: 0 }), { items: [], total: 4 });
  assert.deepEqual(searchTasks(tasks, { offset: 100 }), { items: [], total: 4 });
  assert.deepEqual(searchTasks([], { offset: 100 }), { items: [], total: 0 });
});
test('input and options remain immutable', () => {
  const frozen = Object.freeze(tasks.map(x => Object.freeze({ ...x })));
  const statuses = Object.freeze(['open']);
  const options = Object.freeze({ statuses, sort: 'priority' });
  assert.deepEqual(ids(searchTasks(frozen, options)), ['b', 'd']);
  assert.deepEqual(frozen.map(x => x.id), ['b', 'a', 'c', 'd']);
});
test('invalid supported options are rejected explicitly', () => {
  assert.equal(typeof searchTasks, 'function');
  for (const options of [{ limit: -1 }, { offset: 0.5 }, { limit: NaN }, { limit: Infinity }, { offset: '1' }, { sort: 'title' }, { statuses: 'open' }, { statuses: ['broken'] }, { text: 10 }]) {
    assert.throws(() => searchTasks(tasks, options), TypeError, JSON.stringify(options));
  }
});
test('default page is limited to 20 without changing total', () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ ...tasks[0], id: String(i).padStart(3, '0') }));
  assert.equal(searchTasks(many).items.length, 20);
  assert.equal(searchTasks(many).total, 25);
});
