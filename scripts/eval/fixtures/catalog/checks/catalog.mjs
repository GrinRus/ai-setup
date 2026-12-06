import test from 'node:test';
import assert from 'node:assert/strict';
import { listTasks } from '../src/catalog.mjs';
const tasks = [{ id: 'a', title: 'A', status: 'open' }, { id: 'b', title: 'B', status: 'done' }];
test('legacy list returns tasks in input order', () => assert.deepEqual(listTasks(tasks), tasks));
test('legacy status filter remains available', () => assert.deepEqual(listTasks(tasks, 'open'), [tasks[0]]));
