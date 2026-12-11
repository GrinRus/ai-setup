import { mkdir, readdir, readFile, open, link, unlink, realpath, stat } from 'node:fs/promises';
import { join, resolve, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { normalizeWorkAssessment } from './work-planning.mjs';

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

function validateState(state) {
  const invalid = () => { throw new Error('Invalid local runtime state; do not overwrite it or resume automatically'); };
  if (!isObject(state) || state.schemaVersion !== 1 || !revisionValid(state.revision) || !isObject(state.projects)) invalid();
  for (const [key, record] of Object.entries(state.projects)) {
    if (!isObject(record) || !isAbsolute(key) || record.project !== key || !statuses.has(record.status)) invalid();
    for (const field of ['taskId', 'ownerId', 'policyRevision']) if (!nonempty(record[field])) invalid();
    if (!Number.isSafeInteger(record.pid) || record.pid <= 0) invalid();
    if (!Number.isInteger(record.priority) || record.priority < 0 || record.priority > 100) invalid();
    if (!nonempty(record.updatedAt) || !Number.isFinite(Date.parse(record.updatedAt))) invalid();
    if (record.drained !== undefined && typeof record.drained !== 'boolean') invalid();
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

async function readInspectedState(directory, revision) {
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
export async function updateState(directory, mutate, { expectedRevision, attempts = 100 } = {}) {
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

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true; // Missing identity is not proof of a dead owner.
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

export async function claimProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, policyRevision, isAlive = processAlive, now = Date.now() }) {
  const key = await projectKey(project);
  ownershipArguments({ taskId, ownerId, pid, policyRevision, now });
  return updateState(directory, state => {
    const previous = state.projects[key];
    if (previous && activeStatuses.has(previous.status)) {
      if (previous.status === 'stopping') throw new Error('Project stop is unfinished; drain its owned work before releasing ownership');
      if (!isAlive(previous.pid) || previous.status === 'needs_reconcile') {
        throw new Error('Previous owner was lost: reconcile its session and effects before reclaiming');
      }
      if (previous.ownerId !== ownerId || previous.pid !== pid) throw new Error('Project already has a live owner');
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
      status: 'running', drained: false, updatedAt: new Date(now).toISOString(), priority: previous?.priority ?? 0,
    };
    return state.projects[key];
  });
}

export async function transitionProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, status, stage, sessionPath, workAssessment, reason, expectedRevision, now = Date.now() }) {
  if (!statuses.has(status)) throw new Error('Unknown project status');
  if (stoppedStatuses.has(status) || status === 'stopping') throw new Error('Use beginStopProject and finishStopProject to stop and drain owned work');
  const key = await projectKey(project);
  const assessment = workAssessment === undefined ? undefined : normalizeWorkAssessment(workAssessment);
  return updateState(directory, state => {
    const current = ownedRecord(state, key, { taskId, ownerId, pid });
    if (current.status === 'stopping') throw new Error('A stopping task cannot resume before its work is drained');
    if (['paused', 'cancelled', 'completed'].includes(current.status) && status !== current.status) {
      throw new Error('A terminal or paused task cannot resume implicitly');
    }
    if (current.status === 'needs_reconcile' && ['running', 'waiting', 'completed'].includes(status)) {
      throw new Error('Uncertain execution needs explicit resume after reconciliation');
    }
    Object.assign(current, { status, updatedAt: new Date(now).toISOString() });
    if (stage !== undefined) current.stage = stage;
    if (sessionPath !== undefined) current.sessionPath = sessionPath;
    if (assessment !== undefined) current.workAssessment = structuredClone(assessment);
    if (reason !== undefined) current.reason = reason;
    return current;
  }, { expectedRevision });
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
    Object.assign(current, { status: 'stopping', stopIntent: targetStatus, drained: false, updatedAt: new Date(now).toISOString() });
    if (stage !== undefined) current.stage = stage;
    if (sessionPath !== undefined) current.sessionPath = sessionPath;
    if (assessment !== undefined) current.workAssessment = structuredClone(assessment);
    if (reason !== undefined) current.reason = reason;
    return current;
  }, { expectedRevision });
}

/** Call only after the native executor has stopped the parent and drained every
 * owned child/job. Merely calling abort(), or observing a dead PID, is not enough.
 */
export async function finishStopProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, targetStatus, expectedRevision, now = Date.now(), reason }) {
  if (!stoppedStatuses.has(targetStatus)) throw new Error('Stop target must be paused, cancelled or completed');
  const key = await projectKey(project);
  return updateState(directory, state => {
    const current = ownedRecord(state, key, { taskId, ownerId, pid });
    if (current.status === targetStatus && current.drained === true) return current;
    // A check after drain may veto completion. Only the same owner may
    // downgrade that intent to a resumable pause, never the reverse.
    const veto = current.stopIntent === 'completed' && targetStatus === 'paused';
    if (current.status !== 'stopping' || current.stopIntent !== targetStatus && !veto) throw new Error('Stop intent changed before its work was drained');
    if (veto) Object.assign(current, { stopIntent: 'paused', reason: reason ?? 'Completion withdrawn after drain.' });
    Object.assign(current, { status: targetStatus, drained: true, updatedAt: new Date(now).toISOString() });
    return current;
  }, { expectedRevision });
}

/** Explicit continuation only. A crashed session needs observed side effects
 * reconciled by the caller; this function never replays a command or starts OMP.
 * expectedRevision binds that decision to the state actually inspected.
 */
export async function resumeProject({ directory = defaultStateDirectory(), project, taskId, ownerId, pid = process.pid, policyRevision, expectedRevision, reconciled = false, isAlive = processAlive, now = Date.now() }) {
  if (!revisionValid(expectedRevision)) throw new Error('Explicit resume requires expectedRevision');
  if (typeof reconciled !== 'boolean') throw new Error('reconciled must be boolean');
  const key = await projectKey(project);
  ownershipArguments({ taskId, ownerId, pid, policyRevision, now });
  const inspected = (await readInspectedState(directory, expectedRevision)).projects[key];
  if (!inspected || inspected.taskId !== taskId) throw new Error('Active task changed before resume');
  const inspectedRecord = JSON.stringify(inspected);
  return updateState(directory, state => {
    const current = state.projects[key];
    if (!current || current.taskId !== taskId) throw new Error('Active task changed before resume');
    if (JSON.stringify(current) !== inspectedRecord) throw new Error('State revision changed for this project; inspect it before resuming');
    if (current.status === 'completed') throw new Error('Task is completed; select a new task explicitly');
    if (current.status === 'stopping') throw new Error('Stop is unfinished; reconcile and finish draining owned work before explicit resume');
    const drainedStop = ['paused', 'cancelled'].includes(current.status) && current.drained === true;
    if (['paused', 'cancelled'].includes(current.status) && !drainedStop) throw new Error('Stopped work has not been confirmed drained');
    const alive = isAlive(current.pid);
    const sameProcess = current.ownerId === ownerId && current.pid === pid;
    if (alive && !sameProcess && !drainedStop) throw new Error('Project already has a live owner');
    if (activeStatuses.has(current.status)) {
      if (alive && current.status !== 'needs_reconcile') throw new Error('Task is already active; use its existing owner');
      if (!reconciled) throw new Error('Lost or uncertain execution requires reconciled: true after checking session and effects');
    }
    Object.assign(current, { ownerId, pid, policyRevision, status: 'running', drained: false, updatedAt: new Date(now).toISOString() });
    delete current.reason;
    delete current.stopIntent;
    if (reconciled) current.reconciledAt = new Date(now).toISOString();
    return current;
  });
}

/** Recovery is a request to reconcile history/files, never permission to replay a tool. */
export function recoveryCandidates(state, isAlive = processAlive) {
  return Object.values(state.projects).filter(project =>
    ['running', 'waiting', 'needs_reconcile'].includes(project.status) && !isAlive(project.pid),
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
