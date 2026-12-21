import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJournal, OperationJournal } from '../src/operation-journal.mjs';

const write = (path, content, toolCallId = 'local-id') => ({ toolName: 'write', input: { path, content }, toolCallId });
const shell = command => ({ toolName: 'bash', toolCallId: 'shell', input: { command } });
const main = { actor: 'coordinator' };
const worker = attempt => ({ actor: 'worker', attempt });

async function setup(t, durable = true) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'worker-recovery-')));
  const root = join(base, 'repo');
  const previous = process.env.AI_SETUP_STATE_DIR;
  process.env.AI_SETUP_STATE_DIR = join(base, 'state');
  t.after(async () => {
    if (previous === undefined) delete process.env.AI_SETUP_STATE_DIR;
    else process.env.AI_SETUP_STATE_DIR = previous;
    await rm(base, { recursive: true, force: true });
  });
  await mkdir(root);
  await writeFile(join(root, 'stock'), '41');
  await writeFile(join(root, 'aisle'), '');
  const file = durable ? await createJournal(root) : undefined;
  const journal = new OperationJournal(file);
  const admit = (stage, taskId = 'TEST-1') => journal.admit({ root, taskId, stage, context: {}, ownerId: 'test',
    sessionPath: join(base, 'test.jsonl'), policyRevision: 'same' });
  admit('implement');
  const put = async (event, source) => {
    await journal.begin(event, source);
    await writeFile(join(root, event.input.path), event.input.content);
    await journal.settle({ ...event, isError: false }, source.actor, source.attempt);
  };
  return { journal, root, file, put, admit };
}

test('a stop distinguishes tracked receipts from uncertain writes and clears them for the next task', async t => {
  const { journal, root, put } = await setup(t, false);
  const attempt = journal.startWorker();
  assert.equal(journal.trackedWrites, undefined);
  await put(write('stock', '48'), worker(attempt));
  await put(write('aisle', 'A-7', 'second'), worker(attempt));
  assert.deepEqual(journal.trackedWrites, { confirmed: ['stock', 'aisle'], unconfirmed: [] });
  await journal.begin(write('stock', '49', 'third'), worker(attempt));
  await writeFile(join(root, 'stock'), '49');
  journal.finishWorker(attempt, 'aborted');
  assert.deepEqual(journal.trackedWrites, { confirmed: ['aisle'], unconfirmed: ['stock'] });
  assert.equal(journal.recoveryStatus, undefined);
  journal.releaseTask();
  assert.equal(journal.trackedWrites, undefined);
});

for (const mode of ['journal', 'memory', 'after opaque command']) {
  test('a worker loses its reply after writing, blocking copies and allowing only the missing files: ' + mode, async t => {
    const { journal, root, file, put, admit } = await setup(t, mode !== 'memory');
    if (mode === 'after opaque command') await journal.begin(shell('opaque'), main);
    const failed = journal.startWorker(), sibling = journal.startWorker();
    await Promise.all([put(write('stock', '48'), worker(failed)), put(write('aisle', 'A-7'), worker(sibling))]);
    const original = await stat(join(root, 'stock'), { bigint: true });
    journal.finishWorker(sibling, 'completed');
    assert.deepEqual(journal.finishWorker(failed, 'failed'), { confirmed: 1, uncertain: false });
    assert.equal(journal.finishWorker(failed, 'failed'), undefined);
    assert.match(journal.workerInstructions, /stock/);
    assert.doesNotMatch(journal.workerInstructions, /aisle/);
    admit('implement');
    const retry = journal.startWorker();
    for (const actor of [main, worker(retry)]) {
      await assert.rejects(journal.begin(write('stock', '55', 'new-id'), actor), /protected/);
      await assert.rejects(journal.begin(write('./stock', '48'), actor), /protected/);
      await assert.rejects(journal.begin({ toolName: 'apply_patch', toolCallId: 'batch', input: {
        input: '*** Begin Patch\n*** Add File: receipt\n+ok\n*** Update File: stock\n@@\n-48\n+55\n*** End Patch',
      } }, actor), /protected/);
      await assert.rejects(journal.begin(shell('git diff && echo 55 > stock'), actor), /blocked/);
    }
    await put(write('reserve', '11'), worker(retry));
    journal.finishWorker(retry, 'completed');
    await put(write('receipt', 'M07'), main);
    await journal.begin(shell('git diff && git status --short'), main);
    await journal.verifyComplete();
    assert.equal(await readFile(join(root, 'stock'), 'utf8'), '48');
    assert.equal((await stat(join(root, 'stock'), { bigint: true })).mtimeNs, original.mtimeNs);
    assert.equal(await readFile(join(root, 'aisle'), 'utf8'), 'A-7');
    if (mode === 'journal') {
      const records = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
      const begins = records.filter(record => record.type === 'begin');
      assert.equal(begins.length, 4);
      assert.equal(new Set(begins.map(record => record.id)).size, 4);
      assert.deepEqual(begins.filter(record => record.files[0][0] === 'stock').map(record => record.attempt), [failed]);
      assert.doesNotMatch(JSON.stringify(records), /local-id|new-id|M07/);
    }
  });
}

test('two intended edits remain legal, then an aborted child protects the latest receipt through an outer failure', async t => {
  const { journal, root, put } = await setup(t);
  const outer = journal.startWorker();
  const inner = journal.startWorker(outer);
  await put(write('stock', '48'), worker(inner));
  await put(write('stock', '55', 'second'), worker(inner));
  journal.finishWorker(inner, 'completed');
  assert.equal(journal.protecting, false);
  journal.finishWorker(outer, 'aborted');
  await journal.verifyComplete();
  await assert.rejects(journal.begin(write('stock', '62'), main), /protected/);
  await writeFile(join(root, 'stock'), '55');
  await assert.rejects(journal.begin(write('other', 'missing'), main), /protected file changed/);
  await assert.rejects(journal.verifyComplete(), /protected file changed/);
});

test('one child failure without writes never seals a successful sibling or the next normal edit', async t => {
  const { journal, put } = await setup(t);
  const failed = journal.startWorker(), sibling = journal.startWorker();
  assert.deepEqual(journal.finishWorker(failed, 'failed'), { confirmed: 0, uncertain: false });
  await put(write('stock', '48'), worker(sibling));
  journal.finishWorker(sibling, 'completed');
  await put(write('stock', '55'), main);
  assert.equal(journal.protecting, false);
});

test('only confirmed task completion releases the per-worker file guard for the next task', async t => {
  const { journal, put, admit } = await setup(t);
  const attempt = journal.startWorker();
  await put(write('stock', '48'), worker(attempt));
  journal.finishWorker(attempt, 'failed');
  assert.throws(() => admit('implement', 'TEST-2'), /blocked/);
  await assert.rejects(journal.begin(write('stock', '55'), main), /protected/);
  await journal.verifyComplete();
  journal.releaseTask();
  admit('implement', 'TEST-2');
  assert.equal(journal.workerInstructions, undefined);
  assert.equal(journal.protecting, false);
  assert.equal(journal.canPreserveWaiting, false);
  const next = journal.startWorker();
  await put(write('stock', '55'), worker(next));
  assert.deepEqual(journal.finishWorker(next, 'failed'), { confirmed: 1, uncertain: false });
  await journal.verifyComplete();
});

test('an unfinished worker intent or an opaque failed child prevents further changes and automatic finish', async t => {
  for (const event of [write('stock', '48'), shell('opaque')]) {
    const { journal } = await setup(t);
    const attempt = journal.startWorker();
    await journal.begin(event, worker(attempt));
    journal.finishWorker(attempt, 'failed');
    assert.equal(journal.canPreserveWaiting, false);
    await assert.rejects(journal.begin(write('reserve', '11'), main), /unconfirmed effects/);
    await assert.rejects(journal.verifyComplete(), /unconfirmed effects/);
  }
});

test('only a clean quota wait with a settled project check can survive shutdown', async t => {
  const { journal } = await setup(t);
  assert.equal(journal.canPreserveWaiting, true);
  const attempt = journal.startWorker();
  assert.equal(journal.canPreserveWaiting, false);
  journal.finishWorker(attempt, 'completed');
  await journal.begin(shell('node check.mjs'), { ...main, check: true });
  assert.equal(journal.canPreserveWaiting, false);
  journal.verifiedChecks();
  assert.equal(journal.canPreserveWaiting, true);
  await journal.begin(shell('opaque'), main);
  assert.equal(journal.canPreserveWaiting, false);
});
