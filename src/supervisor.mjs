import { createHash, randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath } from 'node:fs/promises';
import { createReadStream, existsSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultStateDirectory, readState, updateState } from './state.mjs';
import { captureProcessIdentity, inspectProcessIdentity, isProcessIdentity } from './process-identity.mjs';
import { inspectCrash } from './operation-journal.mjs';
import { confirmOmpDrain } from './omp-drain.mjs';
import { restartArgs } from './restart-args.mjs';

// Bind a later watcher to the actual print launch. Persist neither the command
// line nor any message, prompt, environment, credential or provider response.
export function launchDigest(inputs, args) {
  const retained = restartArgs(args, '/checkpoint.jsonl').slice(0, -4);
  return createHash('sha256').update(JSON.stringify([inputs, retained])).digest('hex');
}

export async function registerLaunch(journal, digest) {
  const processIdentity = captureProcessIdentity();
  if (!processIdentity) throw new Error('Cannot identify the launcher on this host.');
  const handle = await open(journal + '.launch', 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify({ version: 1, pid: process.pid, processIdentity, digest }) + '\n');
    await handle.sync();
  } finally { await handle.close(); }
}

export function preventRestart(journal) {
  // Write before forwarding a signal, including when the OMP child has
  // already exited. A watcher cannot mistake the intervening gap for a crash.
  try { writeFileSync(journal + '.stop', 'stop\n', { flag: 'wx', mode: 0o600, flush: true }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
}

export function assertRestartAllowed(journal) {
  if (existsSync(journal + '.stop')) throw new Error('Launcher interruption prevents automatic continuation.');
}

async function launchReceipt(journal, digest) {
  const file = journal + '.launch';
  const info = await lstat(file);
  if (!info.isFile() || info.size > 4096 || (info.mode & 0o077) || await realpath(file) !== file ||
      dirname(journal) !== await realpath(join(defaultStateDirectory(), 'operations'))) {
    throw new Error('Invalid local launch receipt.');
  }
  const receipt = JSON.parse(await readFile(file, 'utf8'));
  if (receipt.version !== 1 || receipt.digest !== digest || !Number.isSafeInteger(receipt.pid) ||
      receipt.pid <= 1 || !isProcessIdentity(receipt.processIdentity)) {
    throw new Error('Launch options, profile or runtime changed. Inspect the saved session.');
  }
  return receipt;
}

const unchanged = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const eligible = owner => owner && !owner.stopIntent && !owner.interruptionSignal && !owner.completionReconcile &&
  (owner.status === 'running' && owner.drained === false ||
    owner.status === 'waiting' && owner.drained === true && owner.quotaWait === true);

function lost(owner) {
  if (!isProcessIdentity(owner.processIdentity)) throw new Error('Missing process identity. Inspect the saved session.');
  const status = inspectProcessIdentity(owner.pid, owner.processIdentity);
  if (status === 'unknown') throw new Error('Cannot verify process identity. Inspect the saved session.');
  return status === 'absent' || status === 'different';
}

// This is an operator action for a *drained* wait only. Live executors must
// stop via their native /flow-pause or /flow-cancel and finish the drain.
export async function stopWait(root, revision, status) {
  if (!['paused', 'cancelled'].includes(status) || !Number.isSafeInteger(revision) || revision < 1)
    throw new Error('Stopping a wait requires its inspected state revision.');
  return updateState(defaultStateDirectory(), state => {
    const owner = state.projects[root];
    if (!eligible(owner) || owner.status !== 'waiting' || !lost(owner))
      throw new Error('Only a confirmed drained quota wait can be stopped here.');
    Object.assign(owner, { status, stopIntent: status, stopRevision: state.revision + 1, updatedAt: new Date().toISOString() });
    delete owner.quotaWait;
    delete owner.reason;
    delete owner.supervisor;
  }, { expectedRevision: revision });
}

// External watchers never signal a PID from state. Compare just this project
// inside the same immutable revision CAS used by explicit resume. The launcher
// reservation also prevents two native hosts opening the same history.
async function reserve(root, saved, signal) {
  const processIdentity = captureProcessIdentity();
  if (!processIdentity) throw new Error('Cannot identify this supervisor.');
  const supervisor = { token: randomUUID(), pid: process.pid, processIdentity };
  const { state } = await updateState(defaultStateDirectory(), draft => {
    signal.throwIfAborted();
    const owner = draft.projects[root];
    if (!unchanged(owner, saved) || !eligible(owner) || !lost(owner)) throw new Error('Project changed during recovery.');
    owner.supervisor = supervisor;
  });
  return { revision: state.revision, supervisorToken: supervisor.token, reserved: state.projects[root] };
}

async function checkCheckpoint(file, expected) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error('Session changed after the quota check.');
}

export async function watchProject({ root, config, journal, digest, ompPath, version, probe, launch, signal,
  pollMs = 60000, confirmDrain = confirmOmpDrain, inspect = inspectCrash, sleep = delay,
  notify = text => process.stderr.write('ai-setup: ' + text + '\n') }) {
  const original = (await readState()).projects[root];
  if (!original?.operationJournal || journal && original.operationJournal !== journal)
    throw new Error('No matching recorded print launch for this project.');
  journal = original.operationJournal;
  const receipt = await launchReceipt(journal, digest);
  let mine, notified = false;
  for (;;) {
    signal.throwIfAborted();
    const saved = (await readState()).projects[root];
    if (!saved || saved.ownerId !== original.ownerId || saved.taskId !== original.taskId ||
        saved.operationJournal !== journal || saved.policyRevision !== config.revision)
      throw new Error('Watched project, session or policy changed.');
    if (['paused', 'cancelled', 'completed'].includes(saved.status) && saved.drained) return saved.status === 'completed' ? 0 : 2;
    if (saved.stopIntent || saved.interruptionSignal || saved.completionReconcile ||
        !['running', 'waiting'].includes(saved.status)) throw new Error('Automatic continuation requires manual inspection.');
    assertRestartAllowed(journal);
    if (saved.supervisor && saved.supervisor.token !== mine && !lost(saved.supervisor)) {
      notify('Another supervisor owns the handoff.');
      return 2;
    }
    if (!lost(receipt) || !lost(saved)) {
      await sleep(1000, undefined, { signal });
      continue;
    }
    if (!eligible(saved)) throw new Error('The saved project was not safely drained.');
    const quotaWake = saved.status === 'waiting';
    const options = { root, journal, pid: saved.pid, quotaWake };
    let sessionDigest;
    if (quotaWake) {
      const decision = await probe({ root, ompPath, config, saved, signal });
      signal.throwIfAborted();
      if (decision.ready !== true) {
        if (['invalid-wait', 'policy-changed', 'invalid-checkpoint', 'session-changed', 'unsupported-billing'].includes(decision.reason))
          throw new Error('Cannot automatically resume this wait (' + decision.reason + '). Inspect the saved session.');
        if (notified !== decision.reason) notify('Quota wake pending: ' + decision.reason + '.');
        notified = decision.reason;
        await sleep(pollMs, undefined, { signal });
        continue;
      }
      sessionDigest = decision.sessionDigest;
    }
    const inspected = await inspect(options);
    if (inspected.sessionPath !== saved.sessionPath) throw new Error('Recovery session changed.');
    assertRestartAllowed(journal);
    const { reserved, ...claim } = await reserve(root, saved, signal);
    mine = claim.supervisorToken;
    // Serialize the native scan too: each scanner starts a tagged witness.
    if (!await confirmDrain({ ompPath, version, pids: [saved.pid], journal, ownerId: saved.ownerId }))
      throw new Error('Cannot confirm that the previous executor and its jobs have drained.');
    const checkReservation = async () => {
      if (quotaWake) await checkCheckpoint(inspected.sessionPath, sessionDigest);
      if (!unchanged(reserved, (await readState()).projects[root])) throw new Error('Project changed during recovery.');
      assertRestartAllowed(journal);
      signal.throwIfAborted();
    };
    await checkReservation();
    const ticket = { pid: saved.pid, ...claim, evidence: inspected.evidence, quotaWake };
    notify(quotaWake ? 'Resuming the saved quota wait.' : 'Recovering the interrupted coordinator from disk.');
    const result = await launch({ ticket, journal, sessionPath: inspected.sessionPath, saved, checkReservation });
    const after = (await readState()).projects[root];
    if (after?.supervisor?.token !== mine || after.pid === saved.pid || after.operationJournal !== journal)
      throw new Error('The new executor did not confirm the reserved handoff. Inspect the saved session.');
    if (after.status === 'completed' && after.drained) return result;
    if (after.status === 'waiting' && after.drained && after.quotaWait) continue;
    return result || 2;
  }
}
