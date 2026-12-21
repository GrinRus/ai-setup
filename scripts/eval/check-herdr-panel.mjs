import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Replay synthetic Observer frames against a local, trusted copy of omp-agents.
// This does not start Herdr, call a model or verify the rendered Desktop view.
if (process.argv.length !== 3) throw new Error('Usage: node scripts/eval/check-herdr-panel.mjs <omp-agents directory>');
const mod = process.argv[2];
const { ObserverReader, observerTree, ompStatus, STALE_MS } = await import(pathToFileURL(resolve(mod, 'observer.js')));
const terminal = { address: 'test', state: 'live', labels: { 'omp.observer': '/test/observer.json' } };
let now = 1, raw;
const reader = new ObserverReader(async () => raw, () => [terminal], () => now);
const child = (id, status, parentId = 'root') => ({ id, parentId, agent: 'scout', task: id, model: null, status, updatedAt: now });
async function observe(children, sessionId = 'one') {
  raw = JSON.stringify({ version: 1, terminalId: terminal.address, sessionId, rootAgentId: 'root', pid: 1,
    closed: false, updatedAt: ++now, children, todos: [] });
  await reader.poll();
  return reader.get(terminal.address);
}
const shown = entry => observerTree(entry.visibleSnapshot).map(({ child }) => [child.id, child.status]);
assert.deepEqual(shown(await observe([child('left', 'running'), child('right', 'running')])),
  [['left', 'running'], ['right', 'running']]);
const first = [child('left', 'completed'), child('right', 'failed')];
assert.deepEqual(shown(await observe(first)), [['left', 'completed'], ['right', 'failed']]);
for (const status of ['running', 'completed']) {
  const children = [...first, child('new-id', status)];
  const entry = await observe(children);
  assert.deepEqual(entry.snapshot.children, children, 'The presentation must not change the published snapshot');
  assert.deepEqual(shown(entry), [['left', 'completed'], ['right', 'failed'], ['new-id', status]],
    'Incomplete history after a new child arrived');
  assert.deepEqual(entry.visibleSnapshot.children.map(ompStatus), ['idle', 'idle', status === 'running' ? 'working' : 'idle']);
}
assert.deepEqual(shown(await observe([child('right', 'running')])), [['right', 'running']]);
now += STALE_MS + 1;
reader.sync();
assert.equal(reader.get(terminal.address).state, 'stale');
assert.deepEqual(shown(await observe([child('left', 'completed')], 'two')), [['left', 'completed']]);
assert.deepEqual(shown(await observe([child('left', 'completed'), child('next', 'running')], 'two')),
  [['next', 'running']], 'Normal completed-child cleanup changed');
assert.deepEqual(shown(await observe([child('left', 'completed'), child('next', 'failed')], 'two')),
  [['left', 'completed'], ['next', 'failed']], 'Failure should restore a previously hidden sibling');
assert.equal((await observe([child('left', 'failed', 'missing')])).snapshot, null);
const main = await readFile(resolve(mod, 'main.js'), 'utf8');
assert.match(main, /import \{[^}]*\bompStatus\b[^}]*\} from "\.\/observer\.js"/u);
assert.match(main, /s\.state === "live" \? ompStatus\(s\.child\) : "idle"/u);
process.stdout.write('OMP panel replay passed.\n');
