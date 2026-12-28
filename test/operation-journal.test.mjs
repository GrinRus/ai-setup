import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject, loadProjectContext } from '../src/project.mjs';
import { createJournal, inspectCrash, OperationJournal } from '../src/operation-journal.mjs';
import { beginStopProject, claimProject, readState } from '../src/state.mjs';

const exec = promisify(execFile);
const tools = new URL('../src/operation-journal.mjs', import.meta.url).href;
const state = new URL('../src/state.mjs', import.meta.url).href;
const write = (path, id = 'new-call') => ({ toolName: 'write', toolCallId: id, input: { path, content: '55' } });
const worker = { actor: 'worker' };

test('live RPC receipts cover only confirmed effects in the same process and task', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rpc-receipts-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const details = { root, ownerId: 'live', taskId: 'T-1', stage: 'implement', policyRevision: 'p',
    sessionPath: join(root, 'session.jsonl'), context: { taskRevision: 't' } };
  const log = new OperationJournal(undefined, { liveRpc: true });
  const input = write('confirmed.txt');
  const actor = 'coordinator';
  log.admit(details);
  assert.equal(log.canPreserveWaiting, false);
  await log.begin(input, { actor });
  await assert.rejects(log.verifyLiveFiles(), /unsettled RPC effects/u);
  await writeFile(join(root, input.input.path), input.input.content);
  await log.settle({ ...input, isError: false }, actor);
  await log.verifyLiveFiles();
  const rejected = write('confirmed.txt', 'rejected');
  await log.begin(rejected, { actor });
  await log.settle({ ...rejected, isError: true }, actor);
  await log.verifyLiveFiles();
  log.admit(details, { waiting: true });
  assert.equal(log.canPreserveWaiting, false);
  await writeFile(join(root, input.input.path), 'changed while waiting');
  await assert.rejects(log.verifyLiveFiles(), /confirmed RPC file changed/u);
  log.releaseTask();
  log.admit({ ...details, taskId: 'T-2' });
  await log.verifyLiveFiles();
  await log.begin(input, { actor });
  await writeFile(join(root, input.input.path), 'partial');
  await log.settle({ ...input, isError: true }, actor);
  assert.equal(log.canContinueLive, false);
  const diskless = new OperationJournal();
  diskless.admit(details);
  assert.equal(diskless.canContinueLive, false);
});

test('live inspection accepts only known Git commands and fully verified foreground checks', async () => {
  const actor = 'coordinator';
  const inspect = async command => {
    const journal = new OperationJournal(undefined, { liveRpc: true });
    journal.admit({ root: '/fixture', sessionPath: '/session', context: {} });
    await journal.begin({ toolName: 'bash', toolCallId: 'inspect', input: { command } }, { actor });
    return journal;
  };
  const log = await inspect('git status --short; git diff HEAD -- src/a.js');
  assert.equal(log.canContinueLive, true);
  await log.begin({ toolName: 'bash', toolCallId: 'check', input: { command: 'node --test' } }, { actor, check: true });
  assert.equal(log.canContinueLive, false);
  log.verifiedChecks();
  assert.equal(log.canContinueLive, true);
  for (const command of ['git diff; write-file', 'git diff;git status > file', 'git diff && echo x', 'custom']) {
    assert.equal((await inspect(command)).canContinueLive, false);
  }
});

async function fixture(t, scenario = 'done') {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'journal-test-')));
  const root = join(base, 'project');
  const previous = process.env.AI_SETUP_STATE_DIR;
  process.env.AI_SETUP_STATE_DIR = join(base, 'state');
  t.after(async () => {
    if (previous === undefined) delete process.env.AI_SETUP_STATE_DIR;
    else process.env.AI_SETUP_STATE_DIR = previous;
    await rm(base, { recursive: true, force: true });
  });
  await mkdir(root);
  await exec('git', ['init', '-q', root]);
  await initProject(root);
  await writeFile(join(root, 'BACKLOG.md'), '# Backlog\n\n## Сейчас\n\n### JR-1 — Shipment\n\nOne shipment.\n\n## Далее\n\n## Идеи\n\n## Готово\n');
  const sessionPath = join(base, 'session.jsonl');
  const ownerId = 'owner';
  await writeFile(sessionPath, JSON.stringify({ type: 'session', id: ownerId, cwd: root }) + '\n');
  const context = await loadProjectContext(root);
  const details = { root, ownerId, taskId: context.active.id, policyRevision: 'p1', stage: 'implement', sessionPath, context };
  const journal = await createJournal(root);
  const file = join(root, 'inventory.json');
  await writeFile(file, '41');
  // The recording PID must be real and gone. The launcher tests exercise
  // SIGKILL itself. These scenarios exercise its independent evidence gate.
  const source = `
    import { beginStopProject, claimProject, settleWaitingProject, transitionProject } from '${state}';
    import { OperationJournal } from '${tools}';
    import { writeFile } from 'node:fs/promises';
    const { details, journal, file, scenario } = JSON.parse(process.argv[1]);
    const record = new OperationJournal(journal);
    const owner = { ...details, project: details.root };
    await claimProject(owner);
    await transitionProject({ ...owner, status: 'running', operationJournal: journal });
    record.admit(details);
    if (Array.isArray(scenario)) {
      for (const [index, op] of scenario.entries()) {
        const { actor, toolName, input } = op;
        const put = async data => {
          for (const [path, content] of Object.entries(data ?? {})) await writeFile(details.root + '/' + path, content);
        };
        await put(op.initial);
        const event = { toolName, toolCallId: 'private-id-' + index, input };
        await record.begin(event, { actor });
        await put(op.applied);
        if (op.written !== undefined) await writeFile(details.root + '/' + input.path, op.written);
        if (op.confirm) await record.settle({ ...event, isError:false }, actor);
      }
      console.log(process.pid);
      process.exit(0);
    }
    const event = { toolName: 'write', toolCallId: 'private-original-id', input: {path:file,content:'never-log-this'} };
    await record.begin(event, {actor:'worker'});
    if (scenario !== 'before') await writeFile(file, '48');
    if (!['before','during','wait-during'].includes(scenario)) {
      await record.settle({ ...event, isError:scenario==='failed' }, 'worker');
    }
    if (scenario === 'opaque') await record.begin({toolName:'bash',input:{command:'opaque-command'}}, {actor:'coordinator'});
    if (scenario === 'stopping') await beginStopProject({ ...owner, targetStatus:'cancelled' });
    if (scenario.startsWith('wait-')) {
      if (scenario !== 'wait-during') {
        await record.begin({ toolName:'bash', input:{ command:'node --test' } },
          { actor:'coordinator', check:scenario === 'wait-check' });
        if (scenario === 'wait-check') record.verifiedChecks();
      }
      await transitionProject({ ...owner, status:'waiting', quotaWait:true });
      record.admit(details, { waiting:true });
      await settleWaitingProject(owner);
    }
    if (scenario === 'second') {
      const next = { ...event, toolCallId:'second' };
      await record.begin(next, {actor:'coordinator'});
      await writeFile(file,'49');
      await record.settle({ ...next, isError:false }, 'coordinator');
    }
    console.log(process.pid);
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', source, JSON.stringify({ details, file, journal, scenario })]);
  const pid = Number(stdout.trim());
  const inspect = () => inspectCrash({ root, pid, journal });
  const restore = async () => {
    const record = new OperationJournal(journal);
    await record.restore(details, { pid, ...await inspect() });
    return record;
  };
  return { root, details, pid, journal, file, inspect, restore };
}

const pendingWrite = (path, content, written = content) => ({
  actor: 'worker', toolName: 'write', input: { path, content }, written,
});
const pendingEdit = {
  actor: 'coordinator', toolName: 'edit', written: '48',
  input: { path: 'inventory.json', paths: ['inventory.json'],
    input: '*** Begin Patch\n[inventory.json#7E02]\nPUT 1.=1:\n+48\n*** End Patch\n' },
};

const shipment = applied => ({
  actor: 'worker', toolName: 'edit',
  initial: { 'reserve.txt':'8\n', 'batches.txt':'old\n' },
  input: { paths: ['inventory.json','reserve.txt','batches.txt'], input: [
    '*** Begin Patch','[inventory.json#7E02]','PUT 1.=1:','+48',
    '[reserve.txt#1234]','PUT 1.=1:','+11','[batches.txt#ABCD]','PUT >$:','+private-batch','*** End Patch','',
  ].join('\n') },
  applied,
});
const delivered = { 'inventory.json':'48', 'reserve.txt':'11\n', 'batches.txt':'old\nprivate-batch\n' };
const put = (path, content = delivered[path]) => ({
  toolName:'write', toolCallId:'continue-' + path, input:{ path, content },
});
const rowsOf = async f => (await readFile(f.journal, 'utf8')).trimEnd().split('\n').map(JSON.parse);

test('a padded hashline target is reconciled after a crash without rewriting either filename', async t => {
  const input = {
    path: 'inventory.json', paths: ['inventory.json'],
    input: '*** Begin Patch\n[ inventory.json#7E02]\nPUT 1.=1:\n+48\n*** End Patch\n',
  };
  const f = await fixture(t, [{ actor: 'coordinator', toolName: 'edit', input,
    initial: { ' inventory.json': 'untouched' }, written: '48' }]);
  const intent = (await rowsOf(f)).at(-1);
  assert.equal(intent.type, 'begin');
  assert.deepEqual(intent.files.map(([name]) => name), ['inventory.json']);
  assert.match(intent.expected, /^sha256:[a-f0-9]{64}$/u);
  const original = await stat(f.file, { bigint: true });
  const other = await stat(join(f.root, ' inventory.json'), { bigint: true });
  const record = await f.restore();
  await record.verifySealed();
  assert.equal(await readFile(f.file, 'utf8'), '48');
  assert.equal(await readFile(join(f.root, ' inventory.json'), 'utf8'), 'untouched');
  for (const actor of ['worker', 'coordinator'])
    await assert.rejects(record.begin(write('inventory.json'), { actor }), /Already applied/u);
  for (const [file, previous] of [[f.file, original], [join(f.root, ' inventory.json'), other]]) {
    const now = await stat(file, { bigint: true });
    for (const key of ['ino', 'size', 'mtimeNs', 'ctimeNs']) assert.equal(now[key], previous[key]);
  }
  const rows = await rowsOf(f);
  assert.equal(rows.filter(row => row.type === 'done' && row.reconciled).length, 1);
  assert.equal(rows.some(row => row.type === 'manual'), false);
});

test('an apply_patch target with a leading space still requires manual reconciliation', async t => {
  const input = { input: '*** Begin Patch\n*** Update File:  inventory.json\n@@\n-41\n+48\n*** End Patch\n' };
  const f = await fixture(t, [{ actor: 'coordinator', toolName: 'apply_patch', input,
    initial: { ' inventory.json': '41\n' }, applied: { ' inventory.json': '48\n' } }]);
  assert.equal((await rowsOf(f)).at(-1).reason, 'unknown-target');
  await assert.rejects(f.inspect(), /manual inspection/u);
});

// Each restart needs a real, distinct PID and an immutable state revision.
async function loseReplacement(f, pid, { event, written = {}, confirm = false } = {}) {
  const { root, journal, details } = f;
  const ticket = { pid, ...await inspectCrash({ root, journal, pid }) };
  const source = `
    import { writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { OperationJournal } from '${tools}';
    import { resumeProject } from '${state}';
    const { details, journal, ticket, event, written, confirm } = JSON.parse(process.argv[1]);
    const record = new OperationJournal(journal);
    await record.restore(details, ticket);
    await resumeProject({ ...details, project:details.root, expectedRevision:ticket.revision,
      reconciled:true, operationJournal:journal });
    if (event) await record.begin(event, { actor:'coordinator' });
    for (const [file, text] of Object.entries(written)) await writeFile(join(details.root,file), text);
    if (confirm) await record.settle({ ...event, isError:false }, 'coordinator');
    process.kill(process.pid,'SIGKILL');
  `;
  await assert.rejects(exec(process.execPath, ['--input-type=module', '-e', source,
    JSON.stringify({ details, journal, ticket, event, written, confirm })]), { signal:'SIGKILL' });
  const owner = (await readState()).projects[root];
  assert.notEqual(owner.pid, pid);
  assert.equal(owner.operationJournal, journal);
  return owner.pid;
}

const resumeLast = async (f, pid) => {
  const record = new OperationJournal(f.journal);
  await record.restore(f.details, { pid, ...await inspectCrash({ root:f.root, journal:f.journal, pid }) });
  return record;
};

const remainingBatch = {
  toolName:'edit', toolCallId:'rest',
  input:'*** Begin Patch\n[reserve.txt#1234]\nPUT 1.=1:\n+11\n[batches.txt#ABCD]\nPUT >$:\n+private-batch\n*** End Patch',
};

test('three losses progressively seal one patch, including a loss after the last write before done', async t => {
  const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
  const original = (await rowsOf(f)).at(-1);
  const second = await loseReplacement(f, f.pid, { event:remainingBatch, written:{ 'reserve.txt':'11\n' } });
  const third = await loseReplacement(f, second, { event:put('batches.txt'), written:{ 'batches.txt':delivered['batches.txt'] } });
  const record = await resumeLast(f, third);
  await record.verifyComplete();
  for (const [path, content] of Object.entries(delivered)) {
    assert.equal(await readFile(join(f.root,path),'utf8'), content);
    await assert.rejects(record.begin(put(path), worker), /Already applied/u);
  }
  const rows = await rowsOf(f);
  const handoffs = rows.filter(r => r.type === 'recovery');
  assert.deepEqual(handoffs.map(r=>r.fromPid), [f.pid, second, third]);
  assert.deepEqual(handoffs.map(r=>r.confirmed), [1,2,3]);
  const starts = rows.filter(r=>r.type === 'begin');
  assert.deepEqual(starts.map(r=>r.files.length), [3,2,1]);
  assert.deepEqual(rows.filter(r=>r.type === 'partial').map(r=>r.remaining), [['batches.txt','reserve.txt'], ['batches.txt']]);
  assert.deepEqual(rows.flatMap(r=>r.interrupted ?? []), starts.slice(1).map(r=>r.id));
  assert.deepEqual(rows.filter(r=>r.type === 'done').map(r=>r.id), [original.id]);
  assert.doesNotMatch(JSON.stringify(rows), /private-batch|private-id/u);
});

for (const confirm of [false, true]) {
  test('a second loss with a single-file continuation restores only the outstanding path, confirmed=' + confirm, async t => {
    const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
    const pid = await loseReplacement(f, f.pid, { event:put('reserve.txt'), written:{ 'reserve.txt':'11\n' }, confirm });
    const record = await resumeLast(f, pid);
    await assert.rejects(record.begin(put('reserve.txt'), worker), /Already applied/u);
    await assert.rejects(record.begin(put('inventory.json'), worker), /Already applied/u);
    await assert.rejects(record.verifyComplete(), /unapplied/u);
    const final = put('batches.txt');
    await record.begin(final, worker);
    await writeFile(join(f.root,final.input.path), final.input.content);
    await record.settle({ ...final, isError:false }, 'worker');
    await record.verifyComplete();
    const rows = await rowsOf(f);
    assert.equal(rows.filter(r=>r.type === 'done' && r.reconciled).length, 1);
  });
}

test('a later crash cannot accept an external same-byte rewrite of a protected path', async t => {
  const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
  const pid = await loseReplacement(f, f.pid, { event:remainingBatch, written:{ 'reserve.txt':'11\n' } });
  const before = await readFile(f.journal);
  await writeFile(f.file, '48');
  await assert.rejects(resumeLast(f,pid), /recorded file changed/u);
  assert.deepEqual(await readFile(f.journal), before);
});

test('even exact expected bytes require a continuation intent after the first handoff', async t => {
  const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
  const pid = await loseReplacement(f, f.pid, { written:{ 'reserve.txt':'11\n' } });
  await assert.rejects(resumeLast(f,pid), /unassigned patch file/u);
});

test('a different PID must have a complete handoff bound to the previous inspection', async t => {
  const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
  const pid = await loseReplacement(f, f.pid);
  const inspect = () => inspectCrash({ root:f.root, journal:f.journal, pid });
  await inspect();
  const rows = await rowsOf(f);
  const { digest, ...marker } = rows.pop();
  assert.equal(marker.type, 'recovery');
  const replaceTail = async entries => {
    await writeFile(f.journal, entries.map(row=>JSON.stringify(row)+'\n').join(''));
    await writeFile(f.journal+'.head', entries.at(-1).digest);
  };
  // Even a well-formed prefix ending in a partial receipt cannot stand in
  // for the handoff. Also exercise the semantic checks beyond the hash chain.
  await replaceTail(rows);
  await assert.rejects(inspect(), /incomplete recovery handoff/u);
  for (const change of [{ fromPid:pid }, { evidence:'different' }, { confirmed:3 }]) {
    const body = { ...marker, ...change };
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    assert.notEqual(hash, digest);
    await replaceTail([...rows,{ ...body, digest:hash }]);
    await assert.rejects(inspect(), /handoff|receipt mismatch/u);
  }
});

for (const applied of [['inventory.json'], ['batches.txt','inventory.json'], Object.keys(delivered)]) {
  test('a batch protects just the actual subset and closes its original intent once: ' + applied.join(', '), async t => {
    const f = await fixture(t, [shipment(Object.fromEntries(applied.map(path => [path, delivered[path]])))]);
    const before = await readFile(f.journal, 'utf8');
    assert.doesNotMatch(before, /private-batch|PUT/u);
    const original = (await rowsOf(f)).at(-1);
    await f.inspect();
    assert.equal(await readFile(f.journal, 'utf8'), before);
    const record = await f.restore();
    const remaining = Object.keys(delivered).filter(path => !applied.includes(path));
    assert.match(record.recoveryReminder, /already includes the change/);
    if (remaining.length) {
      const partial = (await rowsOf(f)).find(row => row.type === 'partial');
      assert.deepEqual(partial.remaining, [...remaining].sort());
      assert.deepEqual(partial.files.map(([path])=>path), [...applied].sort());
      assert.equal(partial.id, original.id);
      assert.ok(record.instructions.includes(JSON.stringify(partial.remaining)));
      await assert.rejects(record.begin(put('extra', 'unrelated'), worker), /only remaining/u);
      await assert.rejects(record.begin(put(remaining[0], 'incorrect'), worker), /conflicts/u);
      await assert.rejects(record.begin({ ...shipment({}), toolCallId: 'repeat' }, worker), /Already applied/u);
    }
    for (const path of remaining) {
      await assert.rejects(record.verifyComplete(), /unapplied/u);
      await assert.rejects(record.begin({toolName:'bash',input:{command:'node --test'}}, { ...worker, check:true }), /unapplied/u);
      const event = put(path);
      await record.begin(event, { actor:'coordinator' });
      await writeFile(join(f.root,path), delivered[path]);
      await record.settle({ ...event, isError:false }, 'coordinator');
    }
    await record.verifyComplete();
    assert.doesNotMatch(record.instructions, /still unchanged/u);
    for (const path of Object.keys(delivered)) {
      assert.equal(await readFile(join(f.root, path), 'utf8'), delivered[path]);
      await assert.rejects(record.begin(put(path), worker), /Already applied/u);
    }
    const rows = await rowsOf(f);
    assert.equal(rows.filter(row => row.continuationOf === original.id).length, remaining.length);
    const done = rows.filter(row => row.type === 'done' && row.id === original.id);
    assert.equal(done.length, 1);
    assert.deepEqual(done[0].files.map(([path])=>path), Object.keys(delivered).sort());
  });
}

test('a conflict in any member, including a same-byte rewrite of an untouched file, blocks the entire patch', async t => {
  const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
  const prior = await readFile(f.journal, 'utf8');
  const ticket = { pid:f.pid, ...await f.inspect() };
  for (const content of ['8\n','12\n']) {
    await writeFile(join(f.root, 'reserve.txt'), content);
    await assert.rejects(f.inspect(), /conflict/u);
    await assert.rejects(new OperationJournal(f.journal).restore(f.details, ticket), /conflict/u);
  }
  assert.equal(await readFile(f.journal, 'utf8'), prior);
  assert.equal(await readFile(join(f.root, 'batches.txt'), 'utf8'), 'old\n');
});

test('drift before dispatch blocks the whole batch, including a different remaining path', async t => {
  const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
  const record = await f.restore();
  await writeFile(join(f.root, 'reserve.txt'), '18\n');
  await assert.rejects(record.begin(put('reserve.txt'), worker), /conflicts/u);
  await assert.rejects(record.begin(put('batches.txt'), worker), /conflicts/u);
});

test('unexpected continuation output cannot seal a remaining path', async t => {
  const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
  const record = await f.restore();
  const event = put('batches.txt');
  await record.begin(event, worker);
  await writeFile(join(f.root, 'batches.txt'), 'truncated');
  await assert.rejects(record.settle({ ...event, isError:false }, 'worker'), /unexpected bytes/u);
  await assert.rejects(record.verifyComplete(), /unapplied/u);
  assert.ok(!(await rowsOf(f)).some(row => row.type === 'done'));
});

test('one continuation can complete two paths while the untouched part stays sealed', async t => {
  const f = await fixture(t, [shipment({ 'inventory.json':'48' })]);
  const record = await f.restore();
  const event = { toolName:'edit', toolCallId:'rest', input:[
    '*** Begin Patch','[batches.txt#ABCD]','PUT >$:','+private-batch',
    '[reserve.txt#1234]','PUT 1.=1:','+11','*** End Patch',
  ].join('\n') };
  await assert.rejects(record.begin({ ...event, input:event.input.replace('+11','+14') }, worker), /conflicts/u);
  await record.begin(event, worker);
  for (const path of ['reserve.txt','batches.txt']) await writeFile(join(f.root,path), delivered[path]);
  await record.settle({ ...event, isError:false }, 'worker');
  await record.verifyComplete();
  const rows = await rowsOf(f);
  const start = rows.find(row=>row.type === 'begin');
  const rest = rows.filter(row=>row.continuationOf === start.id);
  assert.equal(rest.length, 1);
  assert.deepEqual(rest[0].files.map(([path])=>path), ['batches.txt','reserve.txt']);
  assert.doesNotMatch(JSON.stringify(rows), /private-batch|ABCD/u);
});

test('a standard apply_patch can finish a missing Add but cannot overwrite an existing file', async t => {
  const update = '*** Update File: inventory.json\n@@\n-41\n+48\n';
  const add = '*** Add File: receipt.txt\n+received\n';
  const patch = body => '*** Begin Patch\n' + body + '*** End Patch\n';
  const f = await fixture(t, [{
    actor:'coordinator', toolName:'apply_patch', input:{ input:patch(update+add) },
    applied:{ 'inventory.json':'48' },
  }]);
  const record = await f.restore();
  const event = { toolName:'apply_patch', toolCallId:'add', input:{ input:patch(add) } };
  await record.begin(event, worker);
  await writeFile(join(f.root, 'receipt.txt'), 'received\n');
  await record.settle({ ...event, isError:false }, 'worker');
  await record.verifyComplete();
  await assert.rejects(record.begin(put('receipt.txt','received\n'), worker), /Already applied/u);
});

test('unsupported sections and batches with no applied files need inspection', async t => {
  for (const scenario of [shipment({}), shipment({ 'inventory.json':'48' })]) {
    if (scenario.applied['inventory.json']) scenario.input.input = scenario.input.input.replace('PUT >$:', 'PUT 1*:');
    const f = await fixture(t, [scenario]);
    await assert.rejects(f.inspect(), /unconfirmed write/u);
    assert.equal((await rowsOf(f)).at(-1).type, 'begin');
  }
});

test('a completed edit before receipt is verified twice, acknowledged once and sealed for both actors', async t => {
  const f = await fixture(t, [pendingEdit]);
  const initial = await readFile(f.journal, 'utf8');
  const original = await stat(f.file, { bigint:true });
  assert.doesNotMatch(initial, /private-id|PUT|7E02/u);
  const intent = JSON.parse(initial.trimEnd().split('\n').at(-1));
  assert.equal(intent.type, 'begin');
  assert.match(intent.expected, /^sha256:[a-f0-9]{64}$/u);
  const inspected = await f.inspect();
  assert.deepEqual(await f.inspect(), inspected);
  assert.equal(await readFile(f.journal, 'utf8'), initial);
  const record = await f.restore();
  const rows = (await readFile(f.journal, 'utf8')).slice(initial.length).trimEnd().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(row => row.type), ['done', 'recovery']);
  assert.equal(rows[0].reconciled, true);
  assert.equal(rows[0].id, intent.id);
  assert.ok(rows[0].files[0][1].endsWith(':' + intent.expected));
  assert.deepEqual([rows[1].confirmed, rows[1].reconciled], [1, 1]);
  assert.match(record.instructions, /inventory\.json/u);
  for (const actor of ['worker','coordinator']) {
    await assert.rejects(record.begin(write(f.file), { actor }), /Already applied/u);
  }
  await record.verifySealed();
  const now = await stat(f.file, { bigint:true });
  for (const key of ['ino', 'size', 'mtimeNs', 'ctimeNs']) assert.equal(original[key], now[key]);
  await assert.rejects(f.inspect(), /inconsistent journal sequence|manual inspection/u);
});

test('earlier receipts and independent pending creations survive together without repeating either', async t => {
  const f = await fixture(t, [
    { ...pendingWrite('inventory.json', '48'), confirm:true },
    pendingWrite('reserved.json', '11'), pendingWrite('receipt.txt', 'private shipment receipt'),
  ]);
  const record = await f.restore();
  const log = await readFile(f.journal, 'utf8');
  assert.doesNotMatch(log, /private shipment receipt/u);
  assert.equal((log.match(/"reconciled":true/gu) ?? []).length, 2);
  for (const path of ['inventory.json', 'reserved.json', 'receipt.txt']) {
    await assert.rejects(record.begin(write(path), worker), /Already applied/u);
  }
});

for (const actor of ['coordinator', 'worker']) {
  test(`recovery after two ${actor} receipts distinguishes a missing third file from sealed paths`, async t => {
    const f = await fixture(t, [
      { ...pendingWrite('stock.txt', '48'), actor, confirm: true },
      { ...pendingWrite('reserve.txt', '11'), actor, confirm: true },
    ]);
    const record = await f.restore();
    const before = { protectedPaths: ['stock.txt', 'reserve.txt'], writtenSinceRestart: [], pendingPatches: [] };
    assert.deepEqual(record.recoveryStatus, before);
    assert.ok(record.recoveryReminder.includes(JSON.stringify(before)));
    assert.doesNotMatch(record.recoveryReminder, /receipt\.txt/u);
    const noop = put('stock.txt', '48');
    await assert.rejects(record.begin(noop, worker), /Already applied/u);
    await record.settle({ ...noop, isError: true }, worker.actor);
    assert.deepEqual(record.recoveryStatus, before);
    const create = put('receipt.txt', 'OK7');
    await record.begin(create, { actor: 'coordinator' });
    await writeFile(join(f.root, 'receipt.txt'), 'OK7');
    await record.settle({ ...create, isError: false }, 'coordinator');
    assert.deepEqual(record.recoveryStatus, { ...before, writtenSinceRestart: ['receipt.txt'] });
    assert.doesNotMatch(record.recoveryReminder, /OK7/u);
    assert.equal((await rowsOf(f)).filter(row => row.type === 'done').length, 3);
    await record.verifyComplete();
    record.releaseTask();
    assert.equal(record.recoveryStatus, undefined);
    assert.equal(record.recoveryReminder, undefined);
  });
}

test('a change to a confirmed file also stops the next independent write on the recovered task', async t => {
  const f = await fixture(t);
  const record = await f.restore();
  await writeFile(f.file, 'changed externally');
  await assert.rejects(record.begin(put('receipt.txt', 'OK7'), worker), /protected file changed/u);
  assert.equal((await rowsOf(f)).at(-1).type, 'recovery');
});

test('a pending update supersedes an earlier receipt only when based on that exact stamp', async t => {
  const f = await fixture(t, [
    { ...pendingWrite('inventory.json', '44'), confirm:true },
    pendingWrite('inventory.json', '48'),
  ]);
  const record = await f.restore();
  await record.verifySealed();
  assert.equal(await readFile(f.file, 'utf8'), '48');
  await assert.rejects(record.begin(write('inventory.json'), worker), /Already applied/u);
});

test('a nonmatching pending path prevents acknowledging any pending changes', async t => {
  const f = await fixture(t, [pendingEdit, pendingWrite('reserved.json', '11', '1')]);
  const log = await readFile(f.journal, 'utf8');
  await assert.rejects(f.inspect(), /unconfirmed write/u);
  assert.equal(await readFile(f.journal, 'utf8'), log);
  assert.equal(await readFile(f.file, 'utf8'), '48');
});

test('manual inspection remains mandatory for a byte-identical write with no receipt', async t => {
  const f = await fixture(t, [pendingWrite('inventory.json', '41')]);
  await assert.rejects(f.inspect(), /unconfirmed write/u);
});

test('changed or missing evidence and same-byte rewrites between processes cannot produce a receipt', async t => {
  const f = await fixture(t, [pendingEdit]);
  const ticket = { pid:f.pid, ...await f.inspect() };
  const before = await readFile(f.journal, 'utf8');
  for (const evidence of [undefined, 'different']) {
    await assert.rejects(new OperationJournal(f.journal).restore(f.details, { ...ticket, evidence }), /changed before restart/u);
  }
  await writeFile(f.file, '48');
  await assert.rejects(new OperationJournal(f.journal).restore(f.details, ticket), /changed before restart/u);
  await writeFile(f.file, '55');
  await assert.rejects(new OperationJournal(f.journal).restore(f.details, ticket), /unconfirmed write/u);
  assert.equal(await readFile(f.journal, 'utf8'), before);
});

test('restart protects confirmed paths even for new IDs, aliases, another worker and a multi-file patch', async t => {
  const f = await fixture(t);
  const first = await f.inspect();
  assert.equal(first.sessionPath, f.details.sessionPath);
  const log = await readFile(f.journal, 'utf8');
  assert.equal((await stat(f.journal)).mode & 0o777, 0o600);
  assert.doesNotMatch(log, /never-log-this|private-original-id|One shipment/u);
  const record = await f.restore();
  assert.match(record.instructions, /inventory\.json/u);
  for (const actor of ['worker','coordinator']) {
    await assert.rejects(record.begin(write(f.file), { actor }), /Already applied/u);
    await assert.rejects(record.begin(write('./INVENTORY.json'), { actor }), /Already applied/u);
    await assert.rejects(record.begin({ toolName: 'edit', toolCallId: 'batch', input: {
      input: '*** Begin Patch\n[other#BEEF]\nREM\n[inventory.json#CAFE]\nREM\n*** End Patch\n',
    } }, { actor }), /Already applied/u);
  }
  await record.begin(write('receipt.txt'), worker);
  await writeFile(join(f.root, 'receipt.txt'), 'once');
  await record.settle({ ...write('receipt.txt'), isError: false }, worker.actor);
  await record.verifySealed();
  assert.equal(await readFile(f.file,'utf8'), '48');
  await writeFile(f.file,'55');
  await assert.rejects(record.verifySealed(), /protected file changed/u);
});

for (const scenario of ['before', 'during', 'failed', 'opaque']) {
  test(`unconfirmed or opaque operation requires reconciliation (${scenario})`, async t => {
    const f = await fixture(t, scenario);
    await assert.rejects(f.inspect(), /unconfirmed|manual inspection/u);
    assert.equal(await readFile(f.file, 'utf8'), scenario === 'before' ? '41' : '48');
    assert.doesNotMatch(await readFile(f.journal,'utf8'), /opaque-command/u);
  });
}

test('two confirmed successive edits reconcile against the last receipt', async t => {
  const f = await fixture(t, 'second');
  assert.equal(await readFile(f.file, 'utf8'), '49');
  const record = await f.restore();
  assert.equal(record.instructions.match(/inventory.json/gu).length, 2);
});

test('same-byte rewrite, changed session, task, and recovery-time races all stop recovery', async t => {
  const f = await fixture(t);
  const ticket = { pid: f.pid, ...await f.inspect() };
  const session = await readFile(f.details.sessionPath);
  await writeFile(f.details.sessionPath, '{"type":"session","id":"other"}\n');
  await assert.rejects(f.inspect(), /session header/u);
  await writeFile(f.details.sessionPath, session);
  const task = join(f.root, 'BACKLOG.md');
  const bytes = await readFile(task);
  await appendFile(task, 'A changed condition.\n');
  await assert.rejects(f.inspect(), /task, session or phase/u);
  await writeFile(task,bytes);
  await f.inspect();
  await writeFile(f.file, '48');
  await assert.rejects(new OperationJournal(f.journal).restore(f.details, ticket), /file changed/u);
  assert.equal((await readState()).projects[f.root].pid, f.pid);
});

test('corrupt and partial journals, changed policy and a false owner cannot authorize changes', async t => {
  const f = await fixture(t);
  const ticket = { pid:f.pid, ...await f.inspect() };
  const log = await readFile(f.journal,'utf8');
  await writeFile(f.journal, log.replace('inventory.json','other.json'));
  await assert.rejects(f.inspect(), /sequence/u);
  await writeFile(f.journal, log.slice(0,-1));
  await assert.rejects(f.inspect(), /partial/u);
  await writeFile(f.journal, log);
  await assert.rejects(new OperationJournal(f.journal).restore({ ...f.details, policyRevision:'p2' },ticket), /mismatch/u);
  await assert.rejects(beginStopProject({ ...f.details, project:f.root, pid:f.pid, targetStatus:'cancelled' }), /identity/);
});

test('a pending cancellation prevents recovery', async t => {
  // Only the original runtime may set cancellation intent.
  const stopping = await fixture(t, 'stopping');
  await assert.rejects(stopping.inspect(), /not running/u);
});

test('a refused atomic owner claim leaves no recovery marker or inferred receipt', async t => {
  const f = await fixture(t, [pendingWrite('inventory.json', '48')]);
  const ticket = { pid:f.pid, ...await f.inspect() };
  const before = await readFile(f.journal, 'utf8');
  await assert.rejects(new OperationJournal(f.journal).restore(f.details, ticket, undefined,
    async () => { throw new Error('CAS lost'); }), /CAS lost/);
  assert.equal(await readFile(f.journal, 'utf8'), before);
  assert.deepEqual(await f.inspect(), { sessionPath:ticket.sessionPath, revision:ticket.revision, evidence:ticket.evidence });
});

test('only a drained quota wait may carry a verified project check across a restart', async t => {
  const f = await fixture(t, 'wait-check');
  await assert.rejects(f.inspect(), /not running/);
  const inspected = await inspectCrash({ root:f.root, journal:f.journal, pid:f.pid, quotaWake:true });
  const record = new OperationJournal(f.journal);
  await record.restore(f.details, { ...inspected, pid:f.pid, quotaWake:true });
  assert.deepEqual(record.recoveryStatus.protectedPaths, ['inventory.json']);
  await assert.rejects(record.begin(write(f.file), worker), /Already applied/);
  assert.equal((await rowsOf(f)).at(-1).quotaWake, true);
});

for (const scenario of ['wait-opaque', 'wait-during']) {
  test('a waiting flag cannot authorize an uncertain operation ' + scenario, async t => {
    const f = await fixture(t, scenario);
    await assert.rejects(inspectCrash({ root:f.root, journal:f.journal, pid:f.pid, quotaWake:true }),
      /manual inspection|unfinished operation/);
  });
}

test('losing a complete intent and its receipt is detected even if all remaining hashes agree', async t => {
  const f = await fixture(t);
  const lines = (await readFile(f.journal, 'utf8')).trimEnd().split('\n');
  await writeFile(f.journal, lines.slice(0, -2).join('\n') + '\n');
  await assert.rejects(f.inspect(), /journal head changed/u);
});

test('a remaining task lock prevents a restart and is never removed by inspection', async t => {
  const f = await fixture(t);
  const directory = join(f.root, '.agent-flow');
  await mkdir(directory, { recursive: true });
  const lock = join(directory, 'task-store.lock');
  await writeFile(lock, 'unresolved');
  await assert.rejects(f.inspect(), /unsettled task update/u);
  assert.equal(await readFile(lock, 'utf8'), 'unresolved');
});

test('the journal stays outside the repository including redirected runtime storage', async t => {
  const f = await fixture(t);
  const alias = join(f.root, '..', 'alias');
  await symlink(f.root, alias);
  process.env.AI_SETUP_STATE_DIR = alias;
  await assert.rejects(createJournal(f.root), /inside project/u);
});

test('recovered work rejects unverified shell, ambiguous writes, different roots and opaque tools', async t => {
  const f = await fixture(t);
  const record = await f.restore();
  for (const command of ['git diff && echo 55 > inventory.json','git diff --output=inventory.json','echo 55 > inventory.json']) {
    await assert.rejects(record.begin({toolName:'bash',input:{command}},worker), /blocked/u);
  }
  await record.begin({toolName:'bash',input:{command:'git diff -- inventory.json'}},worker);
  await assert.rejects(record.begin(write('new'), { ...worker, cwd:join(f.root,'nested') }), /blocked/u);
  await assert.rejects(record.begin(write('../new'),worker), /blocked/u);
  await assert.rejects(record.begin({toolName:'python',input:{}},worker), /blocked/u);
  await assert.rejects(record.begin({toolName:'read',input:{}},{ ...worker,builtin:false }), /blocked/u);
  await assert.rejects(record.begin(write('inventory.json'),worker), /Already applied/u);
  await record.verifySealed();
});

test('a second recovery cannot reuse consumed evidence', async t => {
  const f = await fixture(t);
  await f.restore();
  await assert.rejects(f.inspect(), /inconsistent journal sequence|manual inspection/u);
});

test('a late owner change or a substituted live PID cannot be treated as a lost owner', async t => {
  const f = await fixture(t);
  await assert.rejects(inspectCrash({root:f.root,journal:f.journal,pid:process.pid}), /owner changed or still alive/u);
  const revision = (await f.inspect()).revision;
  await assert.rejects(new OperationJournal(f.journal).restore(f.details,
    { pid:f.pid, revision:revision + 1 }), /state changed/u);
});

test('the owner binds its journal but progress in an unrelated project is harmless', async t => {
  const f = await fixture(t);
  const ticket = { pid:f.pid, ...await f.inspect() };
  const sibling = join(f.root, '..', 'sibling');
  await mkdir(sibling);
  await claimProject({ project:sibling, taskId:'S-1', ownerId:'another', policyRevision:'p1' });
  assert.equal((await readState()).projects[f.root].operationJournal, f.journal);
  const other = await createJournal(f.root);
  await assert.rejects(inspectCrash({root:f.root,journal:other,pid:f.pid}), /different operation journal/u);
  const record = new OperationJournal(f.journal);
  await record.restore(f.details,ticket);
  assert.match(record.instructions,/inventory\.json/u);
});
