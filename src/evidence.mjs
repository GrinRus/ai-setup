import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readlink, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadTaskContext, markdownFenceMarker } from './project.mjs';

const exec = promisify(execFile);
const defaultExcludes = ['.agent-flow', '.ai-setup-local'];
const hash = value => createHash('sha256').update(value).digest('hex');

function fail(message, code = 'INVALID_EVIDENCE') {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function exclusions(extra = []) {
  if (!Array.isArray(extra)) fail('excludePaths must be an array.');
  return [...new Set([...defaultExcludes, ...extra].map(entry => {
    if (typeof entry !== 'string' || !entry || path.isAbsolute(entry)) fail('Exclusions must be relative paths.');
    const normalized = path.posix.normalize(entry.replaceAll(path.sep, '/')).replace(/\/$/u, '');
    if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) fail('Exclusion cannot cover or escape the project root.');
    return normalized;
  }))].sort();
}

async function git(root, args) {
  return (await exec('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout;
}

async function fileDigest(file, size, signal) {
  if (size <= 1024 * 1024) return hash(await readFile(file, { signal }));
  // Large assets must not be loaded into memory together.
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) digest.update(chunk);
  return digest.digest('hex');
}

/** Hash Git-visible working files and explicitly selected project rules/binding.
 * Ignored build/dependency files are outside this scope. The selected task source is checked separately as a contract.
 * Index staging alone does not invalidate a check of identical working bytes.
 */
export async function fingerprintProject(root, { excludePaths = [], signal } = {}) {
  signal?.throwIfAborted();
  const projectRoot = await realpath(root);
  const gitRoot = await realpath((await git(projectRoot, ['rev-parse', '--show-toplevel'])).trim());
  if (gitRoot !== projectRoot) fail('Checks must use the Git repository root.', 'INVALID_PROJECT_ROOT');
  const task = await loadTaskContext(projectRoot, { allowMissingLegacy: true });
  const ignored = exclusions([...excludePaths, ...task.taskPaths]);
  const gitNames = new Set((await git(projectRoot, ['ls-files', '--cached', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean));
  // A project may keep its integration and local rules ignored. Selecting them
  // explicitly still makes their bytes check inputs, just as the task contract
  // remains an input even when its card is ignored.
  const names = [...new Set([...gitNames, ...task.sources.instructions, ...(task.descriptor ? [task.descriptor] : [])])].sort();
  const explicitInputs = new Set([...task.sources.instructions, ...(task.descriptor ? [task.descriptor] : [])]);
  let head = null;
  try { head = (await git(projectRoot, ['rev-parse', '--verify', 'HEAD'])).trim(); } catch { /* An unborn repository is supported. */ }
  const entries = [];

  async function entryFor(name) {
    const normalized = name.replaceAll(path.sep, '/');
    // A planning card may also have been explicitly selected as project rules.
    // In that role its full bytes remain inputs, even when ordinary planning
    // updates are otherwise excluded from the code fingerprint.
    if (!explicitInputs.has(normalized) && ignored.some(entry => normalized === entry || normalized.startsWith(`${entry}/`))) return;
    const file = path.resolve(projectRoot, name);
    if (!inside(projectRoot, file)) fail('Git returned a path outside the project.', 'UNSAFE_PROJECT_PATH');
    let metadata;
    try { metadata = await lstat(file); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Removing a file removes its byte entry. A tombstone here would vanish
      // when that deletion is staged, invalidating identical working inputs.
      // Legacy checks also do not require a never-present AGENTS.md.
      return;
    }
    if (metadata.isSymbolicLink()) {
      const target = await readlink(file);
      const targetPath = path.resolve(path.dirname(file), target);
      if (!inside(projectRoot, targetPath)) fail(`Symlink escapes the project: ${normalized}.`, 'UNSAFE_PROJECT_PATH');
      let resolved;
      try { resolved = await realpath(file); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return { path: normalized, kind: 'symlink', target, dangling: true };
      }
      if (!inside(projectRoot, resolved)) fail(`Symlink escapes the project: ${normalized}.`, 'UNSAFE_PROJECT_PATH');
      const targetMetadata = await lstat(resolved);
      if (!targetMetadata.isFile()) fail(`Directory symlinks require an explicit check adapter: ${normalized}.`, 'UNSUPPORTED_CHECK_INPUT');
      return { path: normalized, kind: 'symlink', target, content: await fileDigest(resolved, targetMetadata.size, signal), executable: targetMetadata.mode & 0o111 };
    } else if (metadata.isFile()) {
      // Resolve parent-directory links too, not only a symlink at the final path.
      if (!inside(projectRoot, await realpath(file))) fail(`File resolves outside the project: ${normalized}.`, 'UNSAFE_PROJECT_PATH');
      return { path: normalized, kind: 'file', content: await fileDigest(file, metadata.size, signal), executable: metadata.mode & 0o111 };
    } else {
      fail(`Nested repositories or special files require an explicit check adapter: ${normalized}.`, 'UNSUPPORTED_CHECK_INPUT');
    }
  }
  // Read a bounded batch in parallel, retaining the original Git path order
  // and the exact byte format used by existing CLI evidence.
  const batchSize = 8;
  for (let start = 0; start < names.length; start += batchSize) {
    signal?.throwIfAborted();
    const batch = await Promise.all(names.slice(start, start + batchSize).map(entryFor));
    entries.push(...batch.filter(Boolean));
  }
  return { digest: hash(JSON.stringify(entries)), head, files: entries.length, excludedPaths: ignored };
}

async function taskContract(root, taskId) {
  const selected = await loadTaskContext(root, { allowMissingLegacy: true });
  if (selected.taskText === null) return null;
  const { active } = selected;
  if (active?.id !== taskId) fail(`Check task ${taskId} is not the active task in ${selected.taskSource.path}.`, 'TASK_MISMATCH');
  // Ordinary progress prose/lists stay a journal. A later Markdown section or
  // an explicit contract label resumes the contract, so added acceptance
  // criteria cannot silently disappear behind the first progress marker.
  // This is a structural convention, not semantic recognition of arbitrary
  // requirements; criteria should normally precede the progress section.
  const lines = active.body.split(/\r?\n/u);
  const retained = [];
  const contractBoundary = /^ {0,3}(?:#{1,6}[ \t]+|(?:Результат|Готово,?[ \t]+когда|Критерии(?:[ \t]+(?:приёмки|приемки|готовности))?|Подход(?:[ \t]+[^:]+)?|Result|Acceptance[ \t]+criteria|Approach(?:[ \t]+[^:]+)?):)/iu;
  let fence = null;
  let progress = false;
  for (const line of lines) {
    const marker = markdownFenceMarker(line);
    if (fence) {
      if (marker && marker[0] === fence.character && marker.length >= fence.length && /^(?:`+|~+)$/u.test(line.trim())) fence = null;
      if (!progress) retained.push(line);
      continue;
    }
    if (marker) { fence = { character: marker[0], length: marker.length }; if (!progress) retained.push(line); continue; }
    if (progress && contractBoundary.test(line)) progress = false;
    if (progress) continue;
    if (/^ {0,3}(?:#{4,6}[ \t]+)?Прогресс:[ \t]*$/u.test(line)) { progress = true; continue; }
    retained.push(line);
  }
  const contract = retained.join('\n').trim();
  return hash(JSON.stringify({ source: selected.taskSource, canonicalSource: selected.canonicalTaskPath, contract }));
}

/** Same input scope as the CLI check, without writing a report or running a command. */
export async function fingerprintTaskInputs(root, taskId, signal) {
  const [project, contract] = await Promise.all([fingerprintProject(root, { signal }), taskContract(root, taskId)]);
  if (!contract) fail('Verification requires an active task.', 'TASK_MISMATCH');
  return hash(JSON.stringify({ taskId, project: project.digest, contract }));
}

async function ensureSafeDirectory(root, directory) {
  let current = root;
  for (const part of path.relative(root, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try { await mkdir(current, { mode: 0o700 }); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const resolved = await realpath(current);
    if (!inside(root, resolved)) fail('Evidence directory points outside the project.', 'UNSAFE_PROJECT_PATH');
    if (!(await lstat(resolved)).isDirectory()) fail('Evidence output path contains a non-directory.');
  }
}

/** Keep only our standard local runtime directories out of accidental git add.
 * Git metadata can intentionally live outside the worktree (linked worktrees).
 * Preserve existing exclusions and never edit the repository's .gitignore.
 */
async function ensureRuntimeExcludes(root) {
  const [commonPath, excludePath] = await Promise.all([
    git(root, ['rev-parse', '--git-common-dir']),
    git(root, ['rev-parse', '--git-path', 'info/exclude']),
  ]);
  const commonLocation = path.resolve(root, commonPath.trim());
  const excludeLocation = path.resolve(root, excludePath.trim());
  if (!inside(commonLocation, excludeLocation)) fail('Git exclude path is outside its metadata directory.', 'UNSAFE_GIT_METADATA');
  const commonRoot = await realpath(commonLocation);
  const target = path.resolve(commonRoot, path.relative(commonLocation, excludeLocation));
  await ensureSafeDirectory(commonRoot, path.dirname(target));
  try {
    const metadata = await lstat(target);
    if (!metadata.isFile() || metadata.isSymbolicLink()) fail('Git exclude must be a regular, unlinked file.', 'UNSAFE_GIT_METADATA');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const handle = await open(target, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1) fail('Git exclude must be a regular, unlinked file.', 'UNSAFE_GIT_METADATA');
    const existing = await handle.readFile('utf8');
    const block = '# ai-setup local runtime\n/.agent-flow/\n/.ai-setup-local/\n';
    // The final patterns take precedence over an earlier broad negation. A
    // repeated call does not append a duplicate block unless the user appended
    // more rules afterward. Concurrent identical appends remain harmless.
    if (!existing.endsWith(block)) {
      await handle.writeFile(`${existing && !existing.endsWith('\n') ? '\n' : ''}${block}`);
      await handle.sync();
    }
  } finally {
    await handle.close();
  }
}

function runCommand(root, command, args, timeoutMs) {
  return new Promise(resolve => {
    const outputLimit = 16 * 1024;
    const chunks = { stdout: '', stderr: '', truncated: false };
    let spawnError = null;
    let timedOut = false;
    let lingeringProcesses = false;
    let cancellationSignal = null;
    let closed = null;
    let stopping = false;
    let finished = false;
    let stopTimer;
    let closeTimer;
    const child = spawn(command, args, { cwd: root, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const capture = (stream, chunk) => {
      const text = chunk.toString('utf8');
      const room = Math.max(0, outputLimit - chunks[stream].length);
      chunks[stream] += text.slice(0, room);
      if (text.length > room) chunks.truncated = true;
    };
    child.stdout.on('data', chunk => capture('stdout', chunk));
    child.stderr.on('data', chunk => capture('stderr', chunk));
    child.on('error', error => { spawnError = error.code ?? 'SPAWN_ERROR'; });
    const stop = signal => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch (error) {
        if (error.code !== 'ESRCH') spawnError ??= 'STOP_FAILED';
      }
    };
    const interruptSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    const interruptHandlers = new Map();
    const finish = () => {
      if (!closed || stopping || finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(stopTimer);
      clearTimeout(closeTimer);
      for (const [signal, handler] of interruptHandlers) process.off(signal, handler);
      const { exitCode, signal } = closed;
      resolve({ exitCode, signal: signal ?? cancellationSignal,
        runHealth: spawnError ? 'spawn_error' : timedOut ? 'timeout' : cancellationSignal || signal ? 'signal' : lingeringProcesses ? 'lingering_processes' : 'healthy',
        diagnostics: { ...chunks, ...(spawnError ? { code: spawnError } : {}) },
      });
    };
    const interrupt = (signal, cancelled = true) => {
      clearTimeout(timer);
      if (cancelled) cancellationSignal ??= signal;
      stop(signal);
      if (stopping) return;
      stopping = true;
      // Even when the direct child exits first, finish stopping its group: an
      // ignoring descendant may have closed its stdio and kept running.
      stopTimer = setTimeout(() => {
        stop('SIGKILL');
        stopping = false;
        if (closed) finish();
        else closeTimer = setTimeout(() => {
          // Escaped descendants can keep inherited pipes open. Never hang the
          // caller or turn an uncertain stop into a successful verification.
          chunks.truncated = true;
          child.stdout.destroy();
          child.stderr.destroy();
          closed ??= { exitCode: null, signal: cancellationSignal };
          finish();
        }, 100);
      }, 250);
    };
    for (const signal of interruptSignals) {
      const handler = () => interrupt(signal);
      interruptHandlers.set(signal, handler);
      process.on(signal, handler);
    }
    const timer = setTimeout(() => {
      timedOut = true;
      // Stop the whole check process group so an inherited background child
      // cannot continue mutating inputs after the timeout report is recorded.
      interrupt('SIGKILL');
    }, timeoutMs);
    child.on('close', (exitCode, signal) => {
      if (finished) return;
      closed = { exitCode, signal };
      if (!stopping && process.platform !== 'win32' && child.pid) {
        // A child may close its stdio and outlive an otherwise successful
        // command. Such a command has not finished checking stable inputs.
        let groupExists = false;
        try { process.kill(-child.pid, 0); groupExists = true; } catch (error) {
          if (error.code !== 'ESRCH') { groupExists = true; spawnError ??= 'STOP_FAILED'; }
        }
        if (groupExists) { lingeringProcesses = true; interrupt('SIGTERM', false); }
      }
      finish();
    });
  });
}

/** Execute one explicitly selected check. Passing this command is evidence, not task acceptance. */
export async function runCheck({ root, taskId, command, args = [], timeoutMs = 120_000, outputDir }) {
  if (typeof taskId !== 'string' || !taskId.trim()) fail('taskId is required.');
  if (typeof command !== 'string' || !command || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')) fail('Use an executable and an array of string arguments.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) fail('timeoutMs must be a positive integer.');
  const projectRoot = await realpath(root);
  const reportDirectory = path.resolve(projectRoot, outputDir ?? '.agent-flow/checks');
  if (reportDirectory === projectRoot || !inside(projectRoot, reportDirectory)) fail('Evidence outputDir must be inside the project.');
  if (path.relative(projectRoot, reportDirectory).split(path.sep).includes('.git')) fail('Evidence outputDir cannot be Git metadata.');
  const gitRoot = await realpath((await git(projectRoot, ['rev-parse', '--show-toplevel'])).trim());
  if (gitRoot !== projectRoot) fail('Checks must use the Git repository root.', 'INVALID_PROJECT_ROOT');
  const contractBefore = await taskContract(projectRoot, taskId);
  await ensureRuntimeExcludes(projectRoot);
  await ensureSafeDirectory(projectRoot, reportDirectory);
  const canonicalDirectory = await realpath(reportDirectory);
  if (path.relative(projectRoot, canonicalDirectory).split(path.sep).includes('.git')) fail('Evidence outputDir cannot be Git metadata.');
  const id = randomUUID();
  const reportPath = path.join(canonicalDirectory, `${id}.json`);
  const temporary = `${reportPath}.tmp`;
  // A custom destination may contain source files. Exclude only the two files
  // this invocation owns, never the entire arbitrary output directory.
  const snapshotOptions = { excludePaths: [reportPath, temporary].map(file => path.relative(projectRoot, file)) };
  const before = await fingerprintProject(projectRoot, snapshotOptions);
  const startedAt = new Date().toISOString();
  const run = await runCommand(projectRoot, command, args, timeoutMs);
  const endedAt = new Date().toISOString();
  let after = null;
  let contractAfter = null;
  let snapshotError = null;
  try {
    [after, contractAfter] = await Promise.all([fingerprintProject(projectRoot, snapshotOptions), taskContract(projectRoot, taskId)]);
  } catch (error) { snapshotError = error.code ?? 'SNAPSHOT_FAILED'; }
  const changed = !after || before.digest !== after.digest || contractBefore !== contractAfter;
  const status = run.runHealth !== 'healthy' ? 'not_evaluated' : changed ? 'stale' : run.exitCode === 0 ? 'passed' : 'failed';
  const record = {
    schemaVersion: 1, id, taskId, command: path.basename(command), args: args.map(() => '<redacted>'),
    invocationDigest: hash(JSON.stringify({ command, args })),
    status, runHealth: run.runHealth, exitCode: run.exitCode, signal: run.signal,
    startedAt, endedAt, before, after, taskContractDigest: contractBefore,
    taskContractAfter: contractAfter, ...(snapshotError ? { snapshotError } : {}),
    reportPath: path.relative(projectRoot, reportPath),
  };
  await ensureSafeDirectory(projectRoot, canonicalDirectory);
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  await rename(temporary, reportPath);
  return { ...record, reportPath, diagnostics: run.diagnostics };
}

/** Recheck both code inputs and the agreed task contract before relying on a saved result. */
export async function verifyEvidence({ root, evidence, taskId }) {
  const invalid = (reason, current = null) => ({ valid: false, reason, current });
  if (!evidence || evidence.schemaVersion !== 1) return invalid('Unsupported evidence schema.');
  if (evidence.taskId !== taskId) return invalid('Evidence belongs to a different task.');
  if (evidence.status !== 'passed' || evidence.runHealth !== 'healthy' || evidence.exitCode !== 0) return invalid('Check did not pass on a healthy runner.');
  if (!evidence.before?.digest || evidence.before.digest !== evidence.after?.digest || evidence.taskContractDigest !== evidence.taskContractAfter) return invalid('Inputs changed during the check.');
  const projectRoot = await realpath(root);
  // Planning exclusions follow the current binding. Replaying all exclusions
  // from an old snapshot would permanently hide a card after it was removed
  // from the board, including later changes to that now ordinary project file.
  // Only this check's own report and temporary report remain excluded by name.
  if (typeof evidence.reportPath !== 'string' || !evidence.reportPath) return invalid('Evidence is missing its report path.');
  const reportPath = path.resolve(projectRoot, evidence.reportPath);
  if (reportPath === projectRoot || !inside(projectRoot, reportPath)) return invalid('Evidence report path is outside the project.');
  const reportRelative = path.relative(projectRoot, reportPath);
  if (reportRelative.split(path.sep).some(part => part.toLowerCase() === '.git')) return invalid('Evidence report path cannot be Git metadata.');
  let current;
  let contract;
  try {
    [current, contract] = await Promise.all([
      fingerprintProject(projectRoot, { excludePaths: [reportRelative, `${reportRelative}.tmp`] }),
      taskContract(projectRoot, taskId),
    ]);
  } catch (error) { return invalid(`Current inputs cannot be verified: ${error.code ?? 'SNAPSHOT_FAILED'}.`); }
  if (contract !== evidence.taskContractDigest) return invalid('The active task contract changed.', current);
  if (current.digest !== evidence.after.digest) return invalid('Project inputs changed after the check.', current);
  return { valid: true, reason: 'Check passed for the current project inputs and task contract.', current };
}
