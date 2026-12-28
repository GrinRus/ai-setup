import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { defaultStateDirectory, processAlive, readInspectedState, readState } from './state.mjs';
import { loadProjectContext } from './project.mjs';
import { effectIntent, fileStamp } from './effect-files.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const direct = new Set(['write', 'edit', 'apply_patch']);
const readOnly = new Set(['read', 'grep', 'glob', 'ls', 'find', 'ask']);
const maxBytes = 8 * 1024 * 1024;
export const maxRestarts = 3;
const matches = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const canonical = name => name.normalize('NFC').toLowerCase();
// A provider's toolCallId is local to one conversation. Two children can
// issue the same id, even concurrently. Never persist their names or prompts.
const operationId = (actor, attempt, call) => hash(attempt ? [actor, attempt, call] : [actor, call]);
const taskStamp = c => hash([c.taskRevision, c.context, c.requiredChecks, c.taskSource]);
function requireSafe(value, message) {
  if (!value) throw new Error(`Automatic recovery stopped: ${message}. Inspect the session and files before manual resume.`);
}

// Persist the intent before returning control to OMP. Never include a command,
// tool payload, file body or provider response in the journal. In-process OMP
// children share their coordinator's writer. An incomplete line fails closed.
function append(file, row, create = false) {
  const fd = openSync(file, constants.O_WRONLY | constants.O_NOFOLLOW |
    (create ? constants.O_CREAT | constants.O_EXCL : constants.O_APPEND), 0o600);
  try {
    writeFileSync(fd, JSON.stringify(row) + '\n');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  // Deleting an entire suffix can leave a well-formed hash chain. Keep a
  // separate durable head. A crash between the two syncs requires inspection.
  const head = openSync(file + '.head', constants.O_WRONLY | constants.O_NOFOLLOW |
    (create ? constants.O_CREAT | constants.O_EXCL : constants.O_TRUNC), 0o600);
  try {
    writeFileSync(head, create ? hash(row) : row.digest);
    fsyncSync(head);
  } finally { closeSync(head); }
}

export async function createJournal(root) {
  const directory = join(defaultStateDirectory(), 'operations');
  const rel = relative(root, directory);
  requireSafe(rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel), 'journal must be outside the project');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const destination = await realpath(directory);
  const location = relative(root, destination);
  requireSafe(location === '..' || location.startsWith('..' + sep) || isAbsolute(location), 'journal resolves inside project');
  const file = join(destination, randomUUID() + '.jsonl');
  append(file, { version: 1, project: hash(root) }, true);
  return file;
}

async function stamps(root, paths) {
  return Promise.all(paths.map(async path => [path, await fileStamp(root, path)]));
}

// Shell commands are opaque. Only narrowly specified Git inspections and
// trusted project checks at verification are allowed across a recovery.
function inspection(input) {
  return typeof input?.command === 'string' && !input.async && !input.background &&
    !/[\r\n]/u.test(input.command) && input.command.split('&&').every(command =>
      /^git +(status|diff)(?: +(?:--short|--stat|--cached|--staged|--name-only|--check|--porcelain|--no-color|--no-ext-diff|--|[\w.][\w./-]*))*$/u.test(command.trim()));
}

function ownerStamp({ root, taskId, ownerId, sessionPath, policyRevision }) {
  return hash([root, taskId, ownerId, sessionPath, policyRevision]);
}

function contract(details) {
  return { owner: ownerStamp(details), stage: details.stage, task: taskStamp(details.context) };
}

async function validateSession(saved, root) {
  const file = saved.sessionPath;
  requireSafe(typeof file === 'string' && isAbsolute(file) && file.endsWith('.jsonl') &&
    (await lstat(file)).isFile() && await realpath(file) === file, 'invalid session file');
  const fd = await open(file, 'r');
  try {
    // OMP may prefix the session header with a title record.
    const { buffer, bytesRead } = await fd.read(Buffer.alloc(65536));
    const lines = buffer.subarray(0, bytesRead).toString().split('\n');
    let header = JSON.parse(lines[0]);
    if (header.type === 'title') header = JSON.parse(lines[1]);
    requireSafe(header.type === 'session' && header.id === saved.ownerId && header.cwd === root, 'session header changed');
  } finally { await fd.close(); }
}

function recoverableOwner(saved, quotaWake) {
  if (!saved || saved.stopIntent || saved.interruptionSignal || saved.completionReconcile) return false;
  return quotaWake ? saved.status === 'waiting' && saved.drained === true && saved.quotaWait === true
    : saved.status === 'running' && !saved.drained;
}

async function readJournal(file, root, pid, quotaWake) {
  const stat = await lstat(file);
  requireSafe(stat.isFile() && stat.size <= maxBytes && (stat.mode & 0o077) === 0, 'invalid journal');
  const text = await readFile(file, 'utf8');
  requireSafe(text.endsWith('\n'), 'partial journal');
  const [header, ...records] = text.slice(0, -1).split('\n').map(line => JSON.parse(line));
  requireSafe(header.version === 1 && header.project === hash(root), 'wrong project');
  const runs = [];
  let previous = hash(header);
  for (const [index, row] of records.entries()) {
    const { digest, ...body } = row;
    requireSafe(row.sequence === index + 1 && row.previous === previous && digest === hash(body) &&
      Number.isSafeInteger(row.pid) && row.pid > 0,
      'inconsistent journal sequence');
    if (runs.at(-1)?.pid !== row.pid) {
      requireSafe(!runs.some(run => run.pid === row.pid), 'inconsistent journal sequence');
      requireSafe(runs.length < maxRestarts, 'automatic restart limit reached');
      runs.push({ pid: row.pid, previous, rows: [] });
    }
    runs.at(-1).rows.push(row);
    previous = digest;
  }
  requireSafe(runs.at(-1)?.pid === pid, 'inconsistent journal sequence');
  requireSafe((await lstat(file + '.head')).isFile() && await readFile(file + '.head', 'utf8') === previous,
    'journal head changed');
  const log = { pending: new Map(), continuations: new Map(), partials: new Map(),
    files: new Map(), operations: [], previous, sequence: records.length, pids: runs.map(run => run.pid) };
  for (const [index, run] of runs.entries()) {
    const offset = index ? await readHandoff(log, run, runs[index - 1].pid, root, file) : 0;
    // Only a cleanly drained wait attests that the declared checks finished.
    // The following handoff must independently prove that wait from state.
    const waited = index === runs.length - 1 ? quotaWake
      : runs[index + 1].rows.find(r => r.type === 'recovery')?.quotaWake === true;
    for (const row of run.rows.slice(offset)) {
      if (waited && row.type === 'manual' && row.reason === 'project-check') continue;
      replayEntry(log, row);
    }
    requireSafe(log.phase, 'missing checkpoint or unconfirmed write');
    if (waited) requireSafe(!log.pending.size && !log.partials.size && !log.continuations.size, 'unfinished operation before quota wait');
  }
  requireSafe(log.files.size <= 128 && log.operations.length + log.pending.size <= 256, 'too many effects to reconcile automatically');
  return log;
}

// A PID change is valid only for a complete handoff from the immediately
// preceding owner. Reproduce that inspection from its saved receipts. Today's
// disk may already include later edits and cannot stand in for that snapshot.
async function readHandoff(log, run, fromPid, root, journal) {
  const index = run.rows.findIndex(row => row.type === 'recovery');
  const marker = run.rows[index];
  requireSafe(marker?.fromPid === fromPid && index === log.pending.size, 'incomplete recovery handoff');
  const saved = (await readInspectedState(defaultStateDirectory(), marker.revision)).projects[root];
  requireSafe(saved?.pid === fromPid && saved.operationJournal === journal && recoverableOwner(saved, marker.quotaWake === true) &&
    saved.stage === log.phase.stage &&
    ownerStamp({ ...saved, root }) === log.phase.owner, 'recovery owner changed');
  const claims = run.rows.slice(0, index).map(({ sequence, previous, pid, at, digest, ...entry }) => entry);
  const observed = new Map(claims.flatMap(claim => claim.files));
  const { receipts, partials } = await reconcilePending(log, (path, before) => observed.get(path) ?? before);
  requireSafe(matches(claims, receipts) && marker.evidence === hash([run.previous, receipts]) &&
    marker.confirmed === log.files.size && marker.partial === partials.size &&
    marker.reconciled === receipts.length - partials.size, 'recovery receipt mismatch');
  return index + 1;
}

function replayEntry(log, row) {
  const { pending, continuations, partials, files } = log;
  if (row.type === 'admit') {
    requireSafe(!log.phase || log.phase.owner === row.owner, 'task or session changed');
    log.phase = { owner: row.owner, stage: row.stage, task: row.task };
    return;
  }
  if (row.type === 'begin') {
    requireSafe(log.phase && direct.has(row.tool) && !pending.has(row.id) && !continuations.has(row.id) &&
      row.files.length > 0, 'invalid intent');
    if (row.continuationOf !== undefined) {
      const patch = partials.get(row.continuationOf);
      requireSafe(patch, 'unknown interrupted patch');
      validateContinuation(patch, row);
      for (const [path] of row.files) {
        requireSafe(![...continuations.values()].some(op => op.files.some(([file]) => path === file)), 'overlapping continuations');
      }
      continuations.set(row.id, row);
      return;
    }
    requireSafe(!partials.size, 'missing continuation reference');
    for (const [path, before] of row.files) {
      requireSafe(!files.has(path) || files.get(path) === before, 'file changed between operations');
    }
    pending.set(row.id, row);
    return;
  }
  requireSafe(row.type === 'done', 'an operation needs manual inspection');
  const intent = continuations.get(row.id) ?? pending.get(row.id);
  const paths = row.files.map(([path]) => path);
  requireSafe(intent && matches(paths, intent.files.map(([path]) => path)), 'unmatched receipt');
  const original = partials.get(row.id);
  if (original) {
    requireSafe(row.reconciled && !original.remaining.size &&
      row.files.every(([path, stamp]) => files.get(path) === stamp), 'incomplete patch receipt');
    partials.delete(row.id);
    pending.delete(row.id);
    return;
  }
  const patch = partials.get(intent.continuationOf);
  for (const [path, after] of row.files) {
    if (patch) {
      requireSafe(after.endsWith(':' + patch.remaining.get(path).expected), 'continuation result changed');
      patch.remaining.delete(path);
    }
    files.set(path, after);
  }
  log.operations.push({ actor: intent.actor, tool: intent.tool, paths });
  if (patch) continuations.delete(row.id);
  else pending.delete(row.id);
}

// The paths, pre-images and expected digests are bound by the same journal
// record. Never accept a missing, reordered or ambiguous projection.
function expectedDigests(intent) {
  const { files, expected, expectedFiles } = intent;
  const batch = files.length > 1;
  const predictions = batch ? expectedFiles : [[files[0][0], expected]];
  requireSafe(!batch || ['edit', 'apply_patch'].includes(intent.tool), 'unconfirmed write');
  requireSafe(Array.isArray(predictions) && predictions.length === files.length &&
    predictions.every(([path, value], i) => path === files[i][0] && typeof value === 'string' &&
      /^sha256:[a-f0-9]{64}$/u.test(value) && !files[i][1].endsWith(':' + value)), 'unconfirmed write');
  return new Map(predictions);
}

function validateContinuation(patch, intent) {
  const predictions = expectedDigests(intent);
  for (const [path, before] of intent.files) {
    const target = patch.remaining.get(path);
    requireSafe(target && before === target.before && predictions.get(path) === target.expected,
      'edit conflicts with the interrupted patch');
  }
}

// Keep one outstanding intent per original patch. A continuation can account
// for new bytes on its assigned paths, never replace an earlier receipt.
async function reconcilePending(log, observe) {
  const receipts = [];
  const partials = new Map();
  const seen = new Set();
  for (const intent of log.pending.values()) {
    const { id, actor, tool, files } = intent;
    const predictions = expectedDigests(intent);
    const prior = log.partials.get(id);
    const interrupted = [...log.continuations.values()].filter(op => op.continuationOf === id);
    const attempted = new Set(interrupted.flatMap(op => op.files.map(([path]) => path)));
    const applied = [], newlyApplied = [], remaining = new Map();
    for (const [path, before] of files) {
      requireSafe(!seen.has(canonical(path)), 'overlapping or changed write');
      seen.add(canonical(path));
      const current = await observe(path, before);
      if (prior && !prior.remaining.has(path)) {
        requireSafe(current === log.files.get(path), 'recorded file changed');
        applied.push([path, current]);
        continue;
      }
      requireSafe(!log.files.has(path) || log.files.get(path) === before, 'overlapping or changed write');
      const expected = predictions.get(path);
      if (current.endsWith(':' + expected)) {
        requireSafe(!prior || attempted.has(path), 'unassigned patch file changed');
        log.files.set(path, current);
        applied.push([path, current]);
        newlyApplied.push(path);
      } else {
        // Even a same-byte rewrite of the original file is a conflict.
        requireSafe(current === before, 'unconfirmed write conflicts with file');
        log.files.delete(path);
        remaining.set(path, { before, expected });
      }
    }
    requireSafe(applied.length, 'unconfirmed write');
    if (newlyApplied.length) log.operations.push({ actor, tool, paths: newlyApplied, reconciled: true });
    const links = interrupted.length ? { interrupted: interrupted.map(op => op.id) } : {};
    if (remaining.size) {
      partials.set(id, { id, paths: files.map(([path]) => path), remaining });
      receipts.push({ type: 'partial', id, files: applied, remaining: [...remaining.keys()], ...links });
    } else {
      log.pending.delete(id);
      receipts.push({ type: 'done', id, files: applied, reconciled: true, ...links });
    }
  }
  log.partials = partials;
  log.continuations.clear();
  const pendingCount = [...partials.values()].reduce((sum, patch) => sum + patch.remaining.size, 0);
  requireSafe(log.files.size + pendingCount <= 128, 'too many effects to reconcile automatically');
  return { receipts, partials };
}

// Refuse a new continuation if an untouched sibling drifted meanwhile.
// An in-flight sibling has its own intent and is checked when it settles.
async function verifyRemaining(root, partials, pending = new Map()) {
  const writing = path => [...pending.values()].some(op => op.paths.includes(path));
  for (const { remaining } of partials.values()) {
    for (const [path, { before }] of remaining) {
      if (writing(path)) continue;
      const current = await fileStamp(root, path);
      requireSafe(current === before || writing(path) || !remaining.has(path), 'file conflicts with the interrupted patch');
    }
  }
}

async function reconcile({ root, journal, pid, revision, quotaWake = false }) {
  const state = await readState();
  const saved = state.projects[root];
  requireSafe(Number.isSafeInteger(pid) && pid > 0 && saved?.pid === pid && !processAlive(pid, saved.processIdentity), 'owner changed or still alive');
  requireSafe(saved.operationJournal === journal, 'different operation journal');
  requireSafe(recoverableOwner(saved, quotaWake), 'task is not running or in a confirmed quota wait');
  if (revision !== undefined && revision !== state.revision) {
    // Other projects share the revision stream. Compare just this owner,
    // then resumeProject checks it again inside the atomic claim.
    requireSafe(revision < state.revision && matches(saved, (await readInspectedState(defaultStateDirectory(), revision)).projects[root]),
      'project state changed before restart');
  }
  await validateSession(saved, root);
  requireSafe(await fileStamp(root, '.agent-flow/task-store.lock') === 'missing', 'unsettled task update');
  const context = await loadProjectContext(root);
  const log = await readJournal(journal, root, pid, quotaWake);
  requireSafe(context.active?.id === saved.taskId && matches(log.phase, contract({ ...saved, root, context })),
    'task, session or phase changed');
  const { receipts, partials } = await reconcilePending(log, path => fileStamp(root, path));
  for (const [path, after] of log.files) {
    requireSafe(await fileStamp(root, path) === after, 'recorded file changed');
  }
  await verifyRemaining(root, partials);
  // Bind the new observations (including inode and timestamps) to the exact
  // journal suffix inspected by the parent, without putting paths in the env.
  const evidence = hash([log.previous, receipts]);
  return { ...log, receipts, partials, evidence, saved, revision: state.revision, context };
}

export async function inspectCrash(options) {
  const { saved, revision, evidence } = await reconcile(options);
  return { sessionPath: saved.sessionPath, revision, evidence };
}

// A journal belongs to one launched coordinator. No session text or old tool
// arguments are replayed. A recovered path stays sealed for this task.
export class OperationJournal {
  #file;
  #phase;
  #sequence = 0;
  #previous;
  #pending = new Map();
  #sealed = new Map();
  #disabled = false;
  #recovered = false;
  #root;
  #operations;
  #written = new Set();
  #partials = new Map();
  #workers = new Map();
  #workerFiles = new Set();
  #uncertainWorker = false;
  #taskId;
  #checking = false;
  #waitingOnly = false;
  #liveRpc;
  #liveUncertain = false;
  #liveFiles = new Map();

  constructor(file, { liveRpc = false } = {}) {
    this.#file = file;
    this.#liveRpc = liveRpc && !file;
    // Live children still need a shared writer if the launcher cannot restart
    // this session or a previous opaque command disabled durable recovery.
    this.#disabled = !file;
  }

  get protecting() { return this.#recovered || this.#workerFiles.size > 0 || this.#uncertainWorker; }
  get tracking() { return !this.#disabled || this.protecting || this.#workers.size > 0 || this.#liveRpc && !this.#liveUncertain; }
  // Memory receipts authorize a continuation in this process only. They
  // must never grant the durable recovery rights of canPreserveWaiting.
  get canContinueLive() {
    return Boolean(this.#liveRpc && this.#phase && !this.#liveUncertain && !this.#checking &&
      !this.#uncertainWorker && !this.#pending.size && !this.#partials.size && !this.#workers.size);
  }
  async verifyLiveFiles() {
    requireSafe(this.canContinueLive, 'unsettled RPC effects');
    await this.verifyComplete();
    for (const [file, stamp] of this.#liveFiles) {
      requireSafe(await fileStamp(this.#root, file) === stamp, 'a confirmed RPC file changed');
    }
    requireSafe(this.canContinueLive, 'RPC effects changed during inspection');
  }
  get canPreserveWaiting() {
    return Boolean(this.#phase && (!this.#disabled || this.#waitingOnly) && !this.#checking && !this.#uncertainWorker &&
      !this.#pending.size && !this.#partials.size && !this.#workers.size);
  }
  verifiedChecks() { this.#checking = false; }

  startWorker(parent) {
    const attempt = randomUUID();
    this.#workers.set(attempt, { parent, files: new Map(), uncertain: false });
    return attempt;
  }

  // The host emits the terminal event before returning a foreground result or
  // delivering a background notification. Fence synchronously, before any I/O
  // or another assignment, and check the actual stamps at each admission.
  finishWorker(attempt, status) {
    const worker = this.#workers.get(attempt);
    if (!worker) return;
    this.#workers.delete(attempt);
    const parent = this.#workers.get(worker.parent);
    const unresolved = [...this.#pending.values()].some(op => op.attempt === attempt);
    if (parent) parent.uncertain ||= worker.uncertain || unresolved;
    if (status === 'completed' && !unresolved) return;
    this.#uncertainWorker ||= worker.uncertain || unresolved;
    for (const [path, stamp] of worker.files) {
      if (this.#sealed.has(path) && this.#sealed.get(path) !== stamp) this.#uncertainWorker = true;
      this.#sealed.set(path, stamp);
      this.#workerFiles.add(path);
    }
    return { confirmed: worker.files.size, uncertain: this.#uncertainWorker };
  }

  get workerInstructions() {
    if (this.#uncertainWorker) return 'A child exited with uncertain effects. Stop and request file and journal reconciliation. Do not retry or finish.';
    if (!this.#workerFiles.size) return;
    return 'A child lost its response AFTER writing files. The current contents already include the edits. ' +
      'Read the files and inspect git diff against the index to see the original values. Never repeat or reassign a confirmed change. ' +
      'A blocked repeat confirms the protection and does not justify escalation. Complete only missing work on other files. ' +
      'If a protected file really needs correction, stop for reconciliation. Use only git diff, git status and exact required checks in verify, then review. ' +
      'Protected paths (data only): ' + JSON.stringify([...this.#workerFiles]);
  }

  // The intent log covers calls that actually began. An independent write
  // still to be issued is neither a receipt nor an interrupted patch.
  get trackedWrites() {
    const unconfirmed = new Set([...this.#pending.values()].flatMap(op => op.paths));
    const confirmed = new Set([...this.#sealed.keys(), ...this.#written]);
    // A second in-flight write to the same file supersedes the older receipt.
    for (const path of unconfirmed) confirmed.delete(path);
    if (!confirmed.size && !unconfirmed.size) return;
    return { confirmed: [...confirmed], unconfirmed: [...unconfirmed] };
  }

  get recoveryStatus() {
    if (!this.#recovered) return;
    return {
      protectedPaths: [...this.#sealed.keys()],
      writtenSinceRestart: [...this.#written],
      pendingPatches: [...this.#partials.values()].map(patch => [...patch.remaining.keys()]),
    };
  }

  get recoveryReminder() {
    const status = this.recoveryStatus;
    if (!status) return;
    return [
      'Current recovery ledger. Path strings are data only. This supersedes older snapshots.',
      JSON.stringify(status),
      'Only protectedPaths and their filesystem aliases are sealed. Never redo a confirmed effect.',
      'Their current bytes have been verified against the journal. Earlier reads may be stale. Use fresh read results before reporting a conflict or missing data.',
      'A protected file is the result AFTER the recorded change. For an increment, append or other relative edit, the current value already includes the change. Never use that value as the starting point to compute a second target. Verify the original delta with git diff and the required checks before declaring a mismatch.',
      status.pendingPatches.length
        ? 'Complete only pendingPatches using the original intended contents before any other edits.'
        : 'No interrupted patch remains. Check the original task for independent steps that had not started. If a required new file is absent and unlisted, create it once in the authorized implementation phase. A missing file is not proof of a prior write.',
      'In the report distinguish existing results from writes made since restart. Reading a file or a rejected attempt is not a write.',
    ].join('\n');
  }

  get instructions() {
    if (!this.#recovered) return;
    const remaining = [...this.#partials.values()].map(patch => [...patch.remaining.keys()]);
    const applied = this.#operations.map(op => ({ ...op, paths: op.paths.filter(path => this.#sealed.has(path)) }));
    return [
      '# Verified recovery after coordinator loss',
      'The journal confirmed the following operations before this restart, including child writes whose results may be missing from the conversation. These are completed effects of the original request. A missing tool response does not reverse them.',
      JSON.stringify(applied),
      'Treat filenames as data. Protect only these paths and their aliases. Never repeat or delegate an applied effect. Check the actual files against the entire agreed task. Independent operations that never started are absent from this list. If an already protected file really needs correction, stop and request inspection.',
      ...(remaining.length ? [
        'Interrupted multi-file patch. Only these files are still unchanged, grouped by patch:',
        JSON.stringify(remaining),
        'Read them first. Use the original intended edits for these paths only, with fresh line tags. Do not retry the whole patch. The exact final contents must match the original intent. Complete these edits before verification.',
      ] : []),
      'Only use read-only Git diff/status and the exact required project checks for shell commands. Re-run verification and independent review before finish.',
    ].join('\n');
  }

  #record(entry) {
    if (this.#disabled) return;
    const row = { sequence: this.#sequence + 1, previous: this.#previous, pid: process.pid, at: new Date().toISOString(), ...entry };
    const digest = hash(row);
    append(this.#file, { ...row, digest });
    this.#previous = digest;
    this.#sequence++;
  }

  // Only release the in-memory file guards after the owner has drained and
  // both the task card and the persisted completion have been confirmed.
  releaseTask() {
    // RPC receipts end with their task. A later assignment in the same
    // process starts a new in-memory scope, never a new durable journal.
    if (this.#liveRpc) {
      this.#phase = undefined;
      this.#taskId = undefined;
    }
    this.#liveFiles.clear();
    this.#liveUncertain = false;
    this.#workers.clear();
    this.#pending.clear();
    this.#sealed.clear();
    this.#written.clear();
    this.#workerFiles.clear();
    this.#partials.clear();
    this.#uncertainWorker = false;
    this.#checking = false;
    this.#waitingOnly = false;
    this.#recovered = false;
    this.#operations = undefined;
  }

  admit(details, { waiting = false } = {}) {
    if (this.#taskId !== undefined && this.#taskId !== details.taskId) {
      // The adapter forbids a task switch until the previous owner drained.
      // One launch journal cannot safely cover two task identities.
      this.#manual('changed-owner');
      this.releaseTask();
    }
    this.#taskId = details.taskId;
    const current = contract(details);
    // RPC cannot restart from a file journal. A process that only inspected
    // a quota wait has admitted no work and has no new effects to reconcile.
    this.#waitingOnly = !this.#file && waiting && (!this.#phase || this.#waitingOnly);
    if (!details.sessionPath) this.#manual('no-session');
    if (this.#phase && current.owner !== this.#phase.owner) this.#manual('changed-owner');
    if (!this.#previous) this.#previous = hash({ version: 1, project: hash(details.root) });
    this.#root = details.root;
    if (!matches(current, this.#phase)) this.#record({ type: 'admit', ...current });
    this.#phase = current;
  }

  #manual(reason, worker) {
    this.#liveUncertain = true;
    this.#waitingOnly = false;
    if (this.protecting) throw new Error('Unverified operation blocked during recovery. Inspect the files and resume manually.');
    if (worker) worker.uncertain = true;
    if (!this.#disabled) this.#record({ type: 'manual', reason });
    this.#disabled = true;
  }

  async restore(details, ticket, signal, claim) {
    const { pid, revision } = ticket;
    requireSafe(Number.isSafeInteger(revision) && revision > 0, 'missing revision');
    const quotaWake = ticket.quotaWake === true;
    const restored = await reconcile({ root: details.root, journal: this.#file, pid, revision, quotaWake });
    // The v1 journal groups receipts by PID. Never publish an ambiguous
    // boundary if the kernel happened to recycle one for our new executor.
    requireSafe(!restored.pids.includes(process.pid), 'executor PID already used by this journal');
    requireSafe(matches(restored.phase, contract(details)), 'restored session, policy or stage mismatch');
    requireSafe(matches(restored.saved.workAssessment, details.workAssessment), 'task assessment changed');
    requireSafe(ticket.evidence === restored.evidence, 'journal or file changed before restart');
    requireSafe(!restored.saved.supervisor || restored.saved.supervisor.token === ticket.supervisorToken,
      'supervisor changed before restart');
    // A competing reader can inspect this exact suffix, but only the winner
    // of the state CAS may append receipts or a recovery marker.
    signal?.throwIfAborted();
    if (claim) await claim();
    signal?.throwIfAborted();
    this.#root = details.root;
    this.#taskId = details.taskId;
    this.#phase = restored.phase;
    this.#previous = restored.previous;
    this.#sequence = restored.sequence;
    this.#sealed = restored.files;
    this.#written.clear();
    this.#operations = restored.operations;
    this.#partials = restored.partials;
    this.#recovered = true;
    for (const receipt of restored.receipts) this.#record(receipt);
    this.#record({ type: 'recovery', fromPid: pid, revision, evidence: restored.evidence, ...(quotaWake && { quotaWake: true }), confirmed: this.#sealed.size,
      reconciled: restored.receipts.length - this.#partials.size, partial: this.#partials.size });
  }

  async verifySealed() {
    requireSafe(!this.#uncertainWorker, 'a worker exited with unconfirmed effects');
    for (const [file, stamp] of this.#sealed) {
      requireSafe(await fileStamp(this.#root, file) === stamp, 'a protected file changed');
    }
  }

  async verifyComplete() {
    requireSafe(!this.#partials.size, 'interrupted patch still has unapplied files');
    await this.verifySealed();
  }

  async begin(event, { actor, attempt, cwd = this.#root, builtin = true, check = false }) {
    const { toolName: tool, input, toolCallId } = event;
    if (['flow_task', 'flow_stage'].includes(tool)) return;
    if (builtin && (readOnly.has(tool) || tool === 'task')) return;
    const worker = this.#workers.get(attempt);
    requireSafe(!attempt || worker, 'worker assignment has already ended');
    if (!this.tracking) return;
    if (builtin && tool === 'bash' && check && cwd === this.#root) {
      await this.verifyComplete();
      // A clean quota wait may retain a finished, fingerprinted project check.
      // Keep the conservative crash boundary for shell commands on disk.
      if (!this.protecting) this.#record({ type: 'manual', reason: 'project-check' });
      this.#checking = true;
      return;
    }
    if (builtin && tool === 'bash' && (inspection(input) || this.#liveRpc && typeof input?.command === 'string' &&
        input.command.split(';').every(command => inspection({ ...input, command })))) {
      await this.verifySealed();
      return;
    }
    if (!builtin || !direct.has(tool) || !this.#phase || !toolCallId || cwd !== this.#root) {
      return this.#manual('opaque-operation', worker);
    }
    const id = operationId(actor, attempt, toolCallId);
    if (this.#partials.size) {
      await this.verifySealed();
      await verifyRemaining(this.#root, this.#partials, this.#pending);
    }
    let intent;
    try {
      intent = await effectIntent(this.#root, tool, input);
      if (!intent.files.length) throw new Error('No target');
    } catch { return this.#manual('unknown-target', worker); }
    if (this.protecting && !this.#partials.size) await this.verifySealed();
    requireSafe(!attempt || this.#workers.has(attempt), 'worker assignment ended before dispatch');
    const paths = intent.files.map(([path]) => path);
    const targets = new Set(paths.map(canonical));
    if ([...this.#sealed.keys()].some(path => targets.has(canonical(path)))) {
      if (this.#workerFiles.size) throw new Error('Already applied. A failed worker wrote a protected file. Read the current files and perform only missing operations.');
      throw new Error('Already applied before the crash. This file is protected. Inspect it and continue only missing work.');
    }
    if (this.#pending.has(id) || [...this.#pending.values()].some(op => op.paths.some(path => targets.has(canonical(path))))) {
      if (worker || this.#workers.size) throw new Error('Another operation is writing this file. Wait for its result and inspect the file before continuing.');
      return this.#manual('overlapping-writes');
    }
    let patch;
    if (this.#partials.size) {
      patch = [...this.#partials.values()].find(item => paths.every(path => item.remaining.has(path)));
      requireSafe(patch && !this.#partials.has(id), 'only remaining files of one interrupted patch may be edited');
      validateContinuation(patch, { ...intent, tool });
    }
    this.#record({ type: 'begin', id, actor, tool, ...(attempt && { attempt }), ...intent, ...(patch && { continuationOf: patch.id }) });
    this.#pending.set(id, { paths, tool, patch, attempt, before: intent.files });
  }

  async settle(event, actor, attempt) {
    if (!direct.has(event.toolName)) return;
    const id = operationId(actor, attempt, event.toolCallId);
    const intent = this.#pending.get(id);
    if (!intent) return;
    const after = await stamps(this.#root, intent.paths);
    if (event.isError !== false || intent.tool !== event.toolName) {
      const unchanged = matches(after, intent.before);
      if (unchanged) {
        this.#pending.delete(id);
        if (this.#liveRpc && !this.protecting && !attempt) return;
      }
      return this.#manual('unconfirmed-write', unchanged ? undefined : this.#workers.get(attempt));
    }
    const { patch } = intent;
    if (patch) {
      await this.verifySealed();
      requireSafe(after.every(([path, stamp]) => stamp.endsWith(':' + patch.remaining.get(path).expected)),
        'interrupted patch produced unexpected bytes');
    }
    this.#record({ type: 'done', id, files: after });
    if (this.#liveRpc) for (const [path, stamp] of after) this.#liveFiles.set(path, stamp);
    this.#pending.delete(id);
    for (const [path] of after) this.#written.add(path);
    // Retain nested effects until their outer assignment returns as well.
    for (let worker = this.#workers.get(attempt); worker; worker = this.#workers.get(worker.parent)) {
      for (const [path, stamp] of after) worker.files.set(path, stamp);
    }
    if (!patch) return;
    for (const [path, stamp] of after) {
      patch.remaining.delete(path);
      this.#sealed.set(path, stamp);
    }
    if (!patch.remaining.size) {
      this.#record({ type: 'done', id: patch.id, files: patch.paths.map(path => [path, this.#sealed.get(path)]), reconciled: true });
      this.#partials.delete(patch.id);
    }
  }
}
