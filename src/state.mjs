import { mkdir, readdir, readFile, open, link, unlink, realpath, stat } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { normalizeWorkAssessment } from './work-planning.mjs';
import { captureProcessIdentity, inspectProcessIdentity, isProcessIdentity } from './process-identity.mjs';

export function defaultStateDirectory() {
  if (process.env.AI_SETUP_STATE_DIR) return resolve(process.env.AI_SETUP_STATE_DIR);
  const base = process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support')
    : (process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'));
  return join(base, 'ai-setup');
}

const filename = revision => `${String(revision).padStart(12, '0')}.json`;
const initial = () => ({ schemaVersion: 1, revision: 0, projects: {} });
const statuses = new Set(['running', 'waiting', 'stopping', 'paused', 'cancelled', 'needs_reconcile', 'completed']);
const activeStatuses = new Set(['running', 'waiting', 'stopping', 'needs_reconcile']);
const stoppedStatuses = new Set(['paused', 'cancelled', 'completed']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const revisionValid = value => Number.isSafeInteger(value) && value >= 0 && value <= 999_999_999_999;
// This nonce binds transitions to this loaded runtime even when the OS cannot
// supply a boot/start identity. It is not proof for an external process or a
// reason to signal a PID.
const ownerNonce = randomUUID();
const sameLocalProcess = record => record.ownerNonce === ownerNonce;

function currentProcessEvidence(pid) {
  const identity = pid === process.pid ? captureProcessIdentity(pid) : undefined;
  return { ownerNonce, ...(identity && { processIdentity: identity }) };
}

function validateState(state) {
  const invalid = () => { throw new Error('Invalid local runtime state; do not overwrite it or resume automatically'); };
  if (!isObject(state) || state.schemaVersion !== 1 || !revisionValid(state.revision) || !isObject(state.projects)) invalid();
  for (const [key, record] of Object.entries(state.projects)) {
    if (!isObject(record) || !isAbsolute(key) || record.project !== key || !statuses.has(record.status)) invalid();
    for (const field of ['taskId', 'ownerId', 'policyRevision']) if (!nonempty(record[field])) invalid();
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0) invalid();
    if (record.processIdentity !== undefined && !isProcessIdentity(record.processIdentity)) invalid();
    const supervisor = record.supervisor;
    if (supervisor !== undefined && (!isObject(supervisor) || !nonempty(supervisor.token) ||
        !Number.isSafeInteger(supervisor.pid) || supervisor.pid <= 0 ||
        !isProcessIdentity(supervisor.processIdentity))) invalid();
    if (record.ownerNonce !== undefined && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(record.ownerNonce)) invalid();
    if (record.quotaWait !== undefined && typeof record.quotaWait !== 'boolean') invalid();
    if (!Number.isInteger(record.priority) || record.priority < 0 || record.priority > 100) invalid();
    if (!nonempty(record.updatedAt) || !Number.isFinite(Date.parse(record.updatedAt))) invalid();
    if (record.drained !== undefined && typeof record.drained !== 'boolean') invalid();
    if (record.completionReconcile !== undefined && typeof record.completionReconcile !== 'boolean') invalid();
    if (record.interruptionSignal !== undefined && !['SIGINT', 'SIGTERM', 'SIGHUP'].includes(record.interruptionSignal)) invalid();
    if (record.operationJournal !== undefined &&
        (!nonempty(record.operationJournal) || !isAbsolute(record.operationJournal))) invalid();
    if (record.stopRevision !== undefined && (!revisionValid(record.stopRevision) ||
        record.stopRevision === 0 || record.stopRevision > state.revision)) invalid();
    if (record.status === 'stopping' && (!stoppedStatuses.has(record.stopIntent) || record.drained !== false)) invalid();
    if (record.workAssessment !== undefined) {
      try { normalizeWorkAssessment(record.workAssessment); } catch { invalid(); }
    }
  }
}

async function projectKey(project) {
  if (!nonempty(project)) throw new Error('Project path is required');
  const canonical = await realpath(resolve(project));
  if (!(await stat(canonical)).isDirectory()) throw new Error('Project must be a directory');
  return canonical;
}

function ownershipArguments({ taskId, ownerId, pid, policyRevision, now }) {
  if (![taskId, ownerId, policyRevision].every(nonempty)) throw new Error('Task, owner and policy revision are required');
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Owner PID must be a positive integer');
  if (!Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) throw new Error('Invalid runtime clock');
}

function ownedRecord(state, key, { taskId, ownerId, pid }) {
  if (!nonempty(taskId) || !nonempty(ownerId) || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('Task, owner and PID are required for a transition');
  const current = state.projects[key];
  if (!current || current.ownerId !== ownerId || current.pid !== pid || current.taskId !== taskId) {
    throw new Error('Project task or process ownership changed');
  }
  if (!sameLocalProcess(current)) {
    throw new Error('Current process identity cannot be verified; inspect the saved owner');
  }
  return current;
}

export async function readState(directory = defaultStateDirectory()) {
  let names;
  try { names = await readdir(directory); } catch (error) {
    if (error.code === 'ENOENT') return initial();
    throw error;
  }
  const latest = names.filter(name => /^\d{12}\.json$/.test(name)).sort().at(-1);
  if (!latest) return initial();
  const state = JSON.parse(await readFile(join(directory, latest), 'utf8'));
  validateState(state);
  if (filename(state.revision) !== latest) {
    throw new Error('Invalid local runtime state; do not overwrite it or resume automatically');
  }
  return state;
}

export async function readInspectedState(directory, revision) {
  if (!revisionValid(revision)) throw new Error('Invalid inspected state revision');
  if (revision === 0) return initial();
  let state;
  try { state = JSON.parse(await readFile(join(directory, filename(revision)), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error('Inspected state revision is unavailable; inspect the project again');
    throw error;
  }
  validateState(state);
  if (state.revision !== revision) throw new Error('Invalid inspected state revision');
  return state;
}

/** Commit a pure update by atomically publishing a complete immutable revision.
 * No stale lock stealing, and no partially written revision can become visible.
 * Local filesystems with atomic hard links are required (macOS APFS / Linux).
 */
export async function updateState(directory, mutate, { expectedRevision, attempts = 100, skipUnchanged = false } = {}) {
  if (expectedRevision !== undefined && !revisionValid(expectedRevision)) throw new Error('Expected revision must be a nonnegative integer');
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new Error('Update attempts must be a positive integer');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < attempts; attempt++) {
    const current = await readState(directory);
    if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new Error('State revision changed');
    if (current.revision === 999_999_999_999) throw new Error('Runtime revision limit reached');
    const next = structuredClone(current);
    const result = mutate(next); // Must be synchronous and free of external side effects.
    if (result && typeof result.then === 'function') throw new Error('State mutation must be synchronous');
    if (skipUnchanged && isDeepStrictEqual(current, next)) return { state: current, result };
    next.revision = current.revision + 1;
    validateState(next);
    const temporary = join(directory, `.pending-${randomUUID()}`);
    const handle = await open(temporary, 'wx', 0o600);
    let published = false;
    try {
      await handle.writeFile(`${JSON.stringify(next)}\n`);
      await handle.sync();
      await handle.close();
      try {
        await link(temporary, join(directory, filename(next.revision)));
        published = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      if (published) {
        const dir = await open(directory, 'r');
        try { await dir.sync(); } finally { await dir.close(); }
        return { state: next, result };
      }
    } finally {
      await handle.close().catch(() => {});
      await unlink(temporary).catch(() => {});
    }
  }
  throw new Error('Runtime state is busy; retry the operation');
}

export function processAlive(pid, identity) {
  const status = inspectProcessIdentity(pid, identity);
  return status !== 'absent' && status !== 'different';
}

export async function claimProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, policyRevision, isAlive = processAlive, now = Date.now() }) {
  const key = await projectKey(project);
  ownershipArguments({ taskId, ownerId, pid, policyRevision, now });
  const processEvidence = currentProcessEvidence(pid);
  return updateState(directory, state => {
    const previous = state.projects[key];
    if (previous?.interruptionSignal) {
      throw new Error('Interrupted work requires explicit resume; reconcile its session and effects first');
    }
    if (previous && activeStatuses.has(previous.status)) {
      if (previous.status === 'stopping') throw new Error('Project stop is unfinished; drain its owned work before releasing ownership');
      if (previous.status === 'waiting' && previous.drained === true) {
        throw new Error('The previous session ended while waiting; reconcile its history and effects before continuing');
      }
      if (!isAlive(previous.pid, previous.processIdentity) || previous.status === 'needs_reconcile') {
        throw new Error('Previous owner was lost: reconcile its session and effects before reclaiming');
      }
      if (previous.ownerId !== ownerId || previous.pid !== pid) throw new Error('Project already has a live owner');
      if (!sameLocalProcess(previous)) {
        throw new Error('Current process identity cannot be verified; inspect the saved owner');
      }
      if (previous.taskId !== taskId) throw new Error('Active task changed; finish or pause ownership first');
      if (previous.policyRevision !== policyRevision) throw new Error('Policy changed during the session; restart at a controlled boundary');
      // Re-claiming ownership is idempotent; it must not lift a quota wait.
      return previous;
    }
    if (previous?.taskId === taskId) {
      if (previous.status === 'completed') throw new Error('Task is completed; select a new task explicitly');
      throw new Error(`Task is ${previous.status}; explicit resume is required`);
    }
    if (previous && previous.drained !== true) throw new Error('Previous work was not confirmed drained; reconcile it before starting another task');
    state.projects[key] = {
      project: key, taskId, ownerId, pid, policyRevision,
      ...processEvidence,
      status: 'running', drained: false, updatedAt: new Date(now).toISOString(), priority: previous?.priority ?? 0,
    };
    return state.projects[key];
  });
}

export async function transitionProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, status, stage, sessionPath, operationJournal, workAssessment, reason, quotaWait, expectedRevision, now = Date.now() }) {
  if (!statuses.has(status)) throw new Error('Unknown project status');
  if (quotaWait !== undefined && typeof quotaWait !== 'boolean') throw new Error('quotaWait must be boolean');
  if (quotaWait === true && status !== 'waiting') throw new Error('A quota wait requires waiting status');
  if (stoppedStatuses.has(status) || status === 'stopping') throw new Error('Use beginStopProject and finishStopProject to stop and drain owned work');
  const key = await projectKey(project);
  const assessment = workAssessment === undefined ? undefined : normalizeWorkAssessment(workAssessment);
  return updateState(directory, state => {
    const current = ownedRecord(state, key, { taskId, ownerId, pid });
    if (current.status === 'stopping') throw new Error('A stopping task cannot resume before its work is drained');
    if (current.status === 'waiting' && current.drained === true && ['running', 'waiting'].includes(status)) {
      throw new Error('A drained quota wait requires explicit continuation');
    }
    if (['paused', 'cancelled', 'completed'].includes(current.status) && status !== current.status) {
      throw new Error('A terminal or paused task cannot resume implicitly');
    }
    if (current.status === 'needs_reconcile' && ['running', 'waiting', 'completed'].includes(status)) {
      throw new Error('Uncertain execution needs explicit resume after reconciliation');
    }
    Object.assign(current, { status, updatedAt: new Date(now).toISOString() });
    if (status === 'waiting' && quotaWait === true) current.quotaWait = true;
    else if (status === 'running' || status === 'waiting') delete current.quotaWait;
    if (stage !== undefined) current.stage = stage;
    if (sessionPath !== undefined) current.sessionPath = sessionPath;
    if (operationJournal !== undefined) current.operationJournal = operationJournal;
    if (assessment !== undefined) current.workAssessment = structuredClone(assessment);
    if (reason !== undefined) current.reason = reason;
    return current;
  }, { expectedRevision });
}

/** Preserve a committed quota wait only after this owner has drained its work.
 * The wait is still an active task. A later owner must inspect its session,
 * policy and journal before it may continue.
 */
export async function settleWaitingProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid,
  stage, sessionPath, policyRevision, expectedRevision, now = Date.now() }) {
  const key = await projectKey(project);
  return updateState(directory, state => {
    const current = ownedRecord(state, key, { taskId, ownerId, pid });
    if (current.status !== 'waiting' || current.stage !== stage ||
        current.sessionPath !== sessionPath || current.policyRevision !== policyRevision || current.drained === true ||
        current.stopIntent !== undefined) {
      throw new Error('The saved quota wait changed before native work was drained');
    }
    Object.assign(current, { drained: true, updatedAt: new Date(now).toISOString() });
    return current;
  }, { expectedRevision });
}

// Continuing a live RPC turn is separate from reclaiming a dead owner.
// The runtime nonce, inspected revision and exact session must all survive.
export async function continueWaitingProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid,
  stage, sessionPath, policyRevision, expectedRevision, now = Date.now() }) {
  if (!revisionValid(expectedRevision) || !nonempty(sessionPath) || !nonempty(stage)) throw new Error('Missing live wait identity');
  const key = await projectKey(project);
  return updateState(directory, state => {
    const current = ownedRecord(state, key, { taskId, ownerId, pid });
    if (pid !== process.pid || current.status !== 'waiting' || current.drained !== true || current.quotaWait !== true ||
        current.stage !== stage || current.sessionPath !== sessionPath || current.policyRevision !== policyRevision ||
        current.interruptionSignal || current.stopIntent || current.completionReconcile || current.supervisor || current.operationJournal) {
      throw new Error('The saved live quota wait changed before continuation');
    }
    Object.assign(current, { status: 'running', drained: false, updatedAt: new Date(now).toISOString() });
    delete current.reason;
    delete current.quotaWait;
    return current;
  }, { expectedRevision });
}

/** Record an interrupted launcher only for one of its exited executors.
 *
 * A signal is not proof that native children or background commands drained.
 * The journal, owner and exact saved record must still belong to this launch.
 * Explicit reconciliation remains necessary before a new owner may work.
 */
export async function markInterruptedRecovery({ directory = defaultStateDirectory(), project, journal, exitedPids, signal,
  crashRevision, confirmDrain, isAlive = processAlive, now = Date.now() }) {
  if (typeof journal !== 'string' || !isAbsolute(journal) || !Array.isArray(exitedPids) || !exitedPids.length ||
      exitedPids.some(pid => !Number.isSafeInteger(pid) || pid <= 0) ||
      !['SIGINT', 'SIGTERM', 'SIGHUP'].includes(signal) || typeof isAlive !== 'function' ||
      !Number.isFinite(now) || !Number.isFinite(new Date(now).getTime())) {
    throw new Error('Invalid interrupted launcher evidence');
  }
  const key = await projectKey(project);
  const inspected = (await readState(directory)).projects[key];
  if (!inspected || !exitedPids.includes(inspected.pid) || inspected.operationJournal !== journal ||
      !['running', 'waiting', 'needs_reconcile'].includes(inspected.status) || inspected.drained !== false ||
      inspected.stopIntent !== undefined || inspected.completionReconcile || isAlive(inspected.pid, inspected.processIdentity)) return null;
  const inspectedRecord = JSON.stringify(inspected);
  const recorded = await updateState(directory, state => {
    const current = state.projects[key];
    if (JSON.stringify(current) !== inspectedRecord || isAlive(inspected.pid, inspected.processIdentity)) {
      throw new Error('Interrupted project ownership changed; inspect it again');
    }
    Object.assign(current, { status: 'needs_reconcile', drained: false, interruptionSignal: signal,
      updatedAt: new Date(now).toISOString() });
    if (signal !== 'SIGHUP') current.stopIntent = 'cancelled';
    current.reason ??= signal === 'SIGHUP'
      ? 'Launcher connection was lost. Inspect the saved session and owned work before continuing.'
      : 'Launcher interruption requested. Inspect the saved session and owned work before continuing.';
    return current;
  });
  // Persist the cancellation fence before waiting. A second launcher failure,
  // unknown native status or a stale crash inspection leaves that fence intact.
  if (signal === 'SIGHUP' || inspected.status !== 'running' || !revisionValid(crashRevision) || !confirmDrain) return recorded;
  const atCrash = (await readInspectedState(directory, crashRevision)).projects[key];
  if (JSON.stringify(atCrash) !== inspectedRecord) return recorded;
  const fence = JSON.stringify(recorded.result);
  try {
    if (await confirmDrain(inspected.ownerId) !== true) return recorded;
  } catch { return recorded; }
  return updateState(directory, state => {
    const current = state.projects[key];
    if (JSON.stringify(current) !== fence || exitedPids.some(pid => isAlive(pid))) {
      throw new Error('Interrupted project ownership changed during drain');
    }
    Object.assign(current, { status: 'cancelled', drained: true,
      reason: 'Cancellation confirmed. Inspect the interrupted session and file effects before explicit resume.' });
    return current;
  });
}

/** Persist operator intent before aborting native work, retaining ownership. */
export async function beginStopProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, targetStatus, stage, sessionPath, workAssessment, reason, expectedRevision, now = Date.now() }) {
  if (!stoppedStatuses.has(targetStatus)) throw new Error('Stop target must be paused, cancelled or completed');
  const key = await projectKey(project);
  const assessment = workAssessment === undefined ? undefined : normalizeWorkAssessment(workAssessment);
  return updateState(directory, state => {
    const current = ownedRecord(state, key, { taskId, ownerId, pid });
    if (stoppedStatuses.has(current.status)) {
      if (current.status === targetStatus && current.drained === true) return current;
      throw new Error('A terminal or paused task cannot change its stop result implicitly');
    }
    if (current.status === 'stopping' && current.stopIntent !== targetStatus && targetStatus !== 'cancelled') {
      throw new Error('A different stop is already pending');
    }
    // updateState publishes this mutation as the next revision. Keep its
    // identity on the project so other projects can change while we drain.
    Object.assign(current, { status: 'stopping', stopIntent: targetStatus, stopRevision: state.revision + 1,
      drained: false, updatedAt: new Date(now).toISOString() });
    if (stage !== undefined) current.stage = stage;
    if (sessionPath !== undefined) current.sessionPath = sessionPath;
    if (assessment !== undefined) current.workAssessment = structuredClone(assessment);
    if (reason !== undefined) current.reason = reason;
    return current;
  }, { expectedRevision });
}

/** Pass beginStopProject's result.stopRevision after the native executor has
 * stopped the parent and drained every owned child/job for that stop.
 */
export async function finishStopProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, targetStatus, stopRevision, expectedRevision, now = Date.now(), reason }) {
  if (!stoppedStatuses.has(targetStatus)) throw new Error('Stop target must be paused, cancelled or completed');
  const key = await projectKey(project);
  return updateState(directory, state => {
    const current = ownedRecord(state, key, { taskId, ownerId, pid });
    if (current.status === targetStatus && current.drained === true && current.stopRevision === stopRevision) return current;
    // A check after drain may veto completion. Only the same owner may
    // downgrade that intent to a resumable pause, never the reverse.
    const veto = current.stopIntent === 'completed' && targetStatus === 'paused';
    if (current.status !== 'stopping' || current.stopIntent !== targetStatus && !veto) throw new Error('Stop intent changed before its work was drained');
    // The owner, PID, task and intent may all be reused after a resume.
    if (!revisionValid(stopRevision) || current.stopRevision !== stopRevision) throw new Error('Stop revision changed or missing; inspect the current stop');
    if (veto) Object.assign(current, { stopIntent: 'paused', reason: reason ?? 'Completion withdrawn after drain.' });
    Object.assign(current, { status: targetStatus, drained: true, updatedAt: new Date(now).toISOString() });
    return current;
  }, { expectedRevision });
}

/** Fence an interrupted completion or an older completed/active mismatch.
 * The old owner must be gone unless it is this same session and process.
 * This only records uncertainty; it does not replay a task update.
 */
export async function markCompletionConflict({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid,
  expectedRevision, isAlive = processAlive, now = Date.now() }) {
  if (!revisionValid(expectedRevision)) throw new Error('Completion reconciliation requires the inspected state revision');
  const key = await projectKey(project);
  return updateState(directory, state => {
    const current = state.projects[key];
    if (!current || current.taskId !== taskId) throw new Error('The task owner changed before completion reconciliation');
    const unresolved = current.status === 'completed' || current.status === 'stopping' && current.stopIntent === 'completed';
    if (!unresolved) throw new Error('There is no interrupted completion to reconcile');
    if (isAlive(current.pid, current.processIdentity) &&
        (current.pid !== pid || current.ownerId !== ownerId || !sameLocalProcess(current))) {
      throw new Error('The previous completion owner is still live; do not reconcile it yet');
    }
    Object.assign(current, { status: 'needs_reconcile', drained: false, completionReconcile: true,
      reason: 'Completion state and task card require reconciliation.', updatedAt: new Date(now).toISOString() });
    return current;
  }, { expectedRevision });
}

/** Record an explicit operator reconciliation when the card is already Done.
 * The caller must inspect the card and side effects before this transition.
 */
export async function confirmReconciledCompletion({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid,
  expectedRevision, reconciled, isAlive = processAlive, now = Date.now() }) {
  if (!revisionValid(expectedRevision) || reconciled !== true) throw new Error('Explicit completion reconciliation requires the inspected revision and confirmation');
  const key = await projectKey(project);
  return updateState(directory, state => {
    const current = state.projects[key];
    if (!current || current.taskId !== taskId || current.status !== 'needs_reconcile' || current.completionReconcile !== true) {
      throw new Error('There is no matching completion awaiting reconciliation');
    }
    if (isAlive(current.pid, current.processIdentity) &&
        (current.pid !== pid || current.ownerId !== ownerId || !sameLocalProcess(current))) {
      throw new Error('The previous completion owner is still live; do not finalize it');
    }
    Object.assign(current, { status: 'completed', drained: true, reason: 'Completion explicitly reconciled.',
      reconciledAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() });
    delete current.completionReconcile;
    return current;
  }, { expectedRevision });
}

/** Explicit continuation only. A crashed session needs observed side effects
 * reconciled by the caller; this function never replays a command or starts OMP.
 * expectedRevision binds that decision to the state actually inspected.
 */
export async function resumeProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, policyRevision, expectedRevision, reconciled = false, operationJournal, quotaWake = false, supervisorToken, isAlive = processAlive, now = Date.now() }) {
  if (!revisionValid(expectedRevision)) throw new Error('Explicit resume requires expectedRevision');
  if (typeof reconciled !== 'boolean') throw new Error('reconciled must be boolean');
  if (typeof quotaWake !== 'boolean') throw new Error('quotaWake must be boolean');
  if (supervisorToken !== undefined && !nonempty(supervisorToken)) throw new Error('Invalid supervisor token');
  if (quotaWake && operationJournal === undefined) throw new Error('A quota wake requires automatic journal reconciliation');
  const key = await projectKey(project);
  ownershipArguments({ taskId, ownerId, pid, policyRevision, now });
  const processEvidence = currentProcessEvidence(pid);
  const inspected = (await readInspectedState(directory, expectedRevision)).projects[key];
  if (!inspected || inspected.taskId !== taskId) throw new Error('Active task changed before resume');
  const crash = inspected.status === 'running' && inspected.drained === false && !quotaWake;
  const quota = quotaWake && inspected.status === 'waiting' && inspected.drained === true && inspected.quotaWait === true;
  if (operationJournal !== undefined && (!reconciled || (!crash && !quota) ||
      inspected.stopIntent !== undefined || inspected.interruptionSignal || inspected.completionReconcile ||
      inspected.operationJournal !== operationJournal || inspected.ownerId !== ownerId || inspected.policyRevision !== policyRevision)) {
    throw new Error('Automatic recovery requires the same active session, policy and journal');
  }
  if (operationJournal !== undefined && (inspected.supervisor !== undefined || supervisorToken !== undefined) &&
      (!nonempty(supervisorToken) || inspected.supervisor?.token !== supervisorToken)) {
    throw new Error('Automatic recovery requires the inspected supervisor token');
  }
  const inspectedRecord = JSON.stringify(inspected);
  return updateState(directory, state => {
    const current = state.projects[key];
    if (!current || current.taskId !== taskId) throw new Error('Active task changed before resume');
    if (JSON.stringify(current) !== inspectedRecord) throw new Error('State revision changed for this project; inspect it before resuming');
    if (current.status === 'completed') throw new Error('Task is completed; select a new task explicitly');
    if (current.status === 'stopping') throw new Error('Stop is unfinished; reconcile and finish draining owned work before explicit resume');
    const drainedStop = ['paused', 'cancelled'].includes(current.status) && current.drained === true;
    if (['paused', 'cancelled'].includes(current.status) && !drainedStop) throw new Error('Stopped work has not been confirmed drained');
    const alive = isAlive(current.pid, current.processIdentity);
    const sameProcess = current.ownerId === ownerId && current.pid === pid && sameLocalProcess(current);
    if (alive && !sameProcess && !drainedStop) throw new Error('Project already has a live owner');
    if (current.interruptionSignal && !reconciled) throw new Error('Interrupted execution requires reconciled: true after checking session and effects');
    if (activeStatuses.has(current.status)) {
      if (alive && current.status !== 'needs_reconcile') throw new Error('Task is already active; use its existing owner');
      if (!reconciled) throw new Error('Lost or uncertain execution requires reconciled: true after checking session and effects');
    }
    Object.assign(current, { ownerId, pid, policyRevision, status: 'running', drained: false, updatedAt: new Date(now).toISOString() });
    delete current.processIdentity;
    delete current.ownerNonce;
    Object.assign(current, processEvidence);
    // Automatic handoff keeps the previously inspected journal in the same
    // atomic claim. A manual resume must not inherit automatic replay rights.
    if (operationJournal === undefined) {
      delete current.operationJournal;
      delete current.supervisor;
    }
    delete current.reason;
    delete current.stopIntent;
    delete current.stopRevision;
    delete current.interruptionSignal;
    delete current.completionReconcile;
    delete current.quotaWait;
    if (reconciled) current.reconciledAt = new Date(now).toISOString();
    return current;
  });
}

/** Recovery is a request to reconcile history/files, never permission to replay a tool. */
export function recoveryCandidates(state, isAlive = processAlive) {
  return Object.values(state.projects).filter(project =>
    (['running', 'waiting', 'needs_reconcile'].includes(project.status) || project.interruptionSignal) && !isAlive(project.pid, project.processIdentity),
  ).map(project => ({ ...project, action: 'reconcile' }));
}

export async function setPriority({ directory = defaultStateDirectory(), project, priority }) {
  if (!Number.isInteger(priority) || priority < 0 || priority > 100) throw new Error('Priority must be an integer from 0 to 100');
  const key = await projectKey(project);
  return updateState(directory, state => {
    const record = state.projects[key];
    if (!record) throw new Error('Project is not registered');
    record.priority = priority;
    return record;
  });
}

export function orderedWaitingProjects(state) {
  return Object.values(state.projects).filter(project => project.status === 'waiting')
    .sort((a, b) => b.priority - a.priority || a.updatedAt.localeCompare(b.updatedAt) || a.project.localeCompare(b.project));
}
