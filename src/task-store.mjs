import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  BACKLOG_SECTIONS, loadTaskContext, markdownFenceMarker, parseBacklog, parseTaskBoard,
  parseTaskFile, relativeProjectFile,
} from './project.mjs';
import { splitTaskContent } from './task-content.mjs';

const idPattern = /^[A-Za-z][A-Za-z0-9_-]*-\d+$/u;
const digestPattern = /^[a-f0-9]{64}$/u;

function fail(message, code = 'INVALID_TASK_UPDATE') {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** Writes never follow a link, even when it points elsewhere inside this repo. */
async function safeLocation(root, relative, { directory = false, missing = true } = {}) {
  if (!relative || path.isAbsolute(relative) || /[\\\0\r\n]/u.test(relative)
      || relative.split('/').some(part => !part || ['.', '..', '.git'].includes(part.toLowerCase()))) {
    fail('Task-store paths must stay inside the project and outside Git metadata.', 'UNSAFE_PROJECT_PATH');
  }
  let current = root;
  const parts = relative.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    let metadata;
    try { metadata = await lstat(current); } catch (error) {
      if (error.code === 'ENOENT' && missing) return null;
      throw error;
    }
    if (metadata.isSymbolicLink()) fail(`Task-store writes cannot follow symlinks: ${relative}.`, 'UNSAFE_PROJECT_PATH');
    if (!inside(root, await realpath(current))) fail('Task-store path escapes the project.', 'UNSAFE_PROJECT_PATH');
    const expectDirectory = index < parts.length - 1 || directory;
    if (expectDirectory ? !metadata.isDirectory() : !metadata.isFile()) fail(`Unexpected task-store file type: ${relative}.`, 'UNSAFE_PROJECT_PATH');
    if (!expectDirectory && metadata.nlink !== 1) fail(`Task-store writes cannot replace a linked file: ${relative}.`, 'UNSAFE_PROJECT_PATH');
  }
  return current;
}

async function ensureDirectory(root, relative) {
  const parts = relative.split('/').filter(Boolean);
  for (let index = 1; index <= parts.length; index++) {
    const prefix = parts.slice(0, index).join('/');
    await safeLocation(root, prefix, { directory: true });
    try { await mkdir(path.join(root, prefix), { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    await safeLocation(root, prefix, { directory: true, missing: false });
  }
}

async function writeAtomic(root, relative, content, { createOnly = false, expectedText } = {}) {
  const directory = path.posix.dirname(relative);
  if (directory !== '.') await ensureDirectory(root, directory);
  const target = await safeLocation(root, relative);
  if (createOnly && target !== null) fail(`Unregistered or conflicting task file already exists: ${relative}.`, 'TASK_FILE_EXISTS');
  const temporary = path.posix.join(directory, `.ai-setup-task-${randomUUID()}.tmp`);
  const handle = await open(path.join(root, temporary), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o644);
  try {
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    const latest = await safeLocation(root, relative);
    if (createOnly && latest !== null) fail(`Task file appeared during its write: ${relative}.`, 'TASK_FILE_EXISTS');
    if (expectedText !== undefined && (latest === null || await readFile(latest, 'utf8') !== expectedText)) {
      fail(`Planning file changed during task publication: ${relative}.`, 'TASK_REVISION_CHANGED');
    }
    if (createOnly) {
      try { await link(path.join(root, temporary), path.join(root, relative)); }
      catch (error) {
        if (error.code === 'EEXIST') fail(`Task file appeared during its publication: ${relative}.`, 'TASK_FILE_EXISTS');
        throw error;
      }
    } else await rename(path.join(root, temporary), path.join(root, relative));
    const parent = await open(path.join(root, directory), 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally {
    await handle.close().catch(() => {});
    await unlink(path.join(root, temporary)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

/** Present exactly the snapshot already checked by the coordinator. */
export function summarizeProjectTasks(loaded) {
  const tasks = loaded.tasks.map(task => ({ id: task.id, title: task.title, section: task.section, path: task.path }));
  return {
    revision: loaded.taskRevision,
    activeTaskId: loaded.active?.id ?? null,
    activeTask: loaded.active ? { ...tasks.find(task => task.id === loaded.active.id), body: loaded.active.body } : null,
    taskSource: loaded.taskSource,
    tasks,
  };
}

export async function listProjectTasks(root) {
  return summarizeProjectTasks(await loadTaskContext(root));
}

function sectionRange(text, name) {
  const lines = text.split(/\r?\n/u);
  let start = null;
  let fence = null;
  for (const [index, line] of lines.entries()) {
    const marker = markdownFenceMarker(line);
    if (fence) {
      if (marker && marker[0] === fence.character && marker.length >= fence.length && /^(?:`+|~+)$/u.test(line.trim())) fence = null;
      continue;
    }
    if (marker) { fence = { character: marker[0], length: marker.length }; continue; }
    const heading = line.match(/^##\s+(.+?)\s*#*\s*$/u);
    if (!heading) continue;
    if (start !== null) return { start, end: index };
    if (heading[1] === name) start = index + 1;
  }
  if (start === null) fail(`Task section is missing: ${name}.`);
  return { start, end: lines.length };
}

function replaceTask(text, parsed, previous, section, rendered, { board = false } = {}) {
  let lines = text.split(/\r?\n/u);
  if (previous) {
    const range = sectionRange(text, previous.section);
    const next = parsed.tasks.find(task => task.section === previous.section && task.line > previous.line);
    const end = board ? previous.line : next ? next.line - 1 : range.end;
    if (previous.section === section) {
      lines.splice(previous.line - 1, end - (previous.line - 1), rendered, ...(board ? [] : ['']));
      return `${lines.join('\n').replace(/\n*$/u, '')}\n`;
    }
    lines.splice(previous.line - 1, end - (previous.line - 1));
  }
  const interim = lines.join('\n');
  const range = sectionRange(interim, section);
  lines.splice(range.end, 0, '', rendered, '');
  return `${lines.join('\n').replace(/\n*$/u, '')}\n`;
}

function cardBody(task) {
  if (!task) return '';
  const lines = task.body.split(/\r?\n/u);
  const heading = lines.findIndex(line => {
    const match = line.match(/^(?:#{1,3}\s+| {0,3}[-*+]\s+(?:\[[ xX]\]\s+)?)(.+)$/u);
    return match?.[1].startsWith(`${task.id} `);
  });
  if (heading >= 0) lines.splice(heading, 1);
  const marker = lines.findIndex(line => line.trim());
  if (marker >= 0 && /^<!-- ai-setup-task-status: /u.test(lines[marker])) lines.splice(marker, 1);
  return lines.join('\n').trim();
}

function renderCard(id, title, body, { level = 1, section } = {}) {
  const marker = section && section !== 'Сейчас'
    ? `<!-- ai-setup-task-status: ${section === 'Готово' ? 'done' : `draft; section: ${section}`} -->\n\n` : '';
  const text = `${marker}${'#'.repeat(level)} ${id} — ${title}\n${body ? `\n${body.trim()}\n` : ''}`;
  const parsed = parseTaskFile(text);
  if (parsed.tasks.length !== 1 || parsed.tasks[0].id !== id) fail('Task body must contain only this task; put other tasks in their own cards.');
  return text;
}

function legacyBody(body) {
  let fence = null;
  return body.split(/\r?\n/u).map(line => {
    const marker = markdownFenceMarker(line);
    if (fence) {
      if (marker && marker[0] === fence.character && marker.length >= fence.length && /^(?:`+|~+)$/u.test(line.trim())) fence = null;
      return line;
    }
    if (marker) { fence = { character: marker[0], length: marker.length }; return line; }
    return line.replace(/^(#{1,3})(\s+)/u, '###$1$2');
  }).join('\n');
}

function preserveJournal(previous, body) {
  const saved = splitTaskContent(previous).journal;
  if (!saved.length) return body;
  const next = splitTaskContent(body);
  if (next.openFence) fail('Close the task Markdown fence before updating its criteria.');
  // Full-card clients may echo the existing journal. Leave its placement
  // alone when complete, otherwise restore omitted entries in their order.
  if (saved.every((entry, index) => next.journal[index] === entry)) return body;
  const known = new Set(saved);
  return [next.contract, ...saved, ...next.journal.filter(entry => !known.has(entry))].join('\n\n').trim();
}

function appendJournal(text, journal) {
  if (journal === undefined) return text;
  if (splitTaskContent(text).openFence) fail('Close the existing task Markdown fence before appending progress.');
  const separator = text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return `${text}${separator}${journal.replace(/\r\n/gu, '\n').replace(/\n$/u, '')}\n`;
}

function setCardSection(text, section) {
  // Only our first status marker is metadata. Preserve the actual card,
  // including a handwritten preamble before its heading, byte for byte.
  const withoutStatus = text.replace(/^((?:[ \t]*\r?\n)*)<!-- ai-setup-task-status: (?:draft|done)(?:; section: (?:Далее|Идеи))? -->(?:\r?\n){0,2}/u, '$1');
  if (section === 'Сейчас') return withoutStatus;
  const status = section === 'Готово' ? 'done' : `draft; section: ${section}`;
  return `<!-- ai-setup-task-status: ${status} -->\n\n${withoutStatus}`;
}

function validateInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Task update must be an object.');
  const allowed = new Set(['id', 'title', 'body', 'journal', 'section', 'expectedRevision']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) fail(`Unknown task update field: ${key}.`);
  if (input.id !== undefined && (typeof input.id !== 'string' || !idPattern.test(input.id))) fail('Task ID must have a stable prefix and number, for example TASK-001.');
  if (input.title !== undefined && (typeof input.title !== 'string' || !input.title.trim() || /[\r\n\0\[\]]/u.test(input.title))) fail('Task title must be one plain-text line without Markdown brackets.');
  if (input.body !== undefined && (typeof input.body !== 'string' || input.body.includes('\0'))) fail('Task body must be text.');
  if (input.journal !== undefined) {
    if (typeof input.journal !== 'string' || input.journal.includes('\0') || input.title !== undefined || input.body !== undefined || input.id === undefined) {
      fail('A journal append needs an existing task ID and cannot replace its title or body.');
    }
    const lines = input.journal.replace(/\r\n/gu, '\n').replace(/\n$/u, '').split('\n');
    if (lines[0] !== 'Прогресс:' || lines.length < 2 || lines.slice(1).some(line => !line.startsWith('> '))) {
      fail('Journal updates must contain Прогресс: followed only by quoted > lines.');
    }
  }
  if (input.section !== undefined && !BACKLOG_SECTIONS.includes(input.section)) fail('Unknown task section.');
  if (input.expectedRevision !== undefined && (typeof input.expectedRevision !== 'string' || !digestPattern.test(input.expectedRevision))) fail('Expected task revision must be the inspected digest.');
}

function historyDirectory(source) {
  return path.posix.join(path.posix.dirname(source.path), `${path.posix.basename(source.path, path.posix.extname(source.path))}.history`);
}

async function nextId(root, loaded) {
  const ids = loaded.tasks.map(task => task.id);
  if (loaded.taskSource.kind === 'file') {
    const history = historyDirectory(loaded.taskSource);
    if (await safeLocation(root, history, { directory: true }) !== null) {
      ids.push(...(await readdir(path.join(root, history))).filter(name => /^TASK-\d+\.md$/u.test(name)).map(name => name.slice(0, -3)));
    }
  }
  const numbers = ids.map(id => id.match(/^TASK-(\d+)$/iu)?.[1]).filter(Boolean).map(Number);
  const number = Math.max(0, ...numbers) + 1;
  if (!Number.isSafeInteger(number)) fail('Task ID range is exhausted.');
  return `TASK-${String(number).padStart(3, '0')}`;
}

/** Managed planning writes only. Runtime ownership remains the caller's job.
 * beforeWrite executes under the project lock, after complete validation and
 * before publishing an active pointer. If that boundary becomes uncertain,
 * the caller must retain its claim and reconcile rather than silently release.
 */
export async function saveProjectTask(root, input, { beforeWrite } = {}) {
  validateInput(input);
  if (beforeWrite !== undefined && typeof beforeWrite !== 'function') fail('beforeWrite must be a function.');
  const projectRoot = await realpath(root);
  await ensureDirectory(projectRoot, '.agent-flow');
  const lockPath = '.agent-flow/task-store.lock';
  await safeLocation(projectRoot, lockPath);
  let lock;
  try { lock = await open(path.join(projectRoot, lockPath), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600); }
  catch (error) {
    if (error.code === 'EEXIST') fail('Planning files are busy. Inspect the task revision and retry; do not remove a lock owned by another operation.', 'TASK_STORE_BUSY');
    throw error;
  }
  let admissionStarted = false;
  let writesStarted = false;
  try {
    await lock.writeFile(`${JSON.stringify({ pid: process.pid })}\n`);
    const loaded = await loadTaskContext(projectRoot);
    if (input.expectedRevision !== undefined && loaded.taskRevision !== input.expectedRevision) fail('Planning files changed; read the current task before updating it.', 'TASK_REVISION_CHANGED');
    for (const file of loaded.planningFiles) await safeLocation(projectRoot, file.path, { missing: false });
    const requestedId = input.id ?? await nextId(projectRoot, loaded);
    const previous = loaded.tasks.find(task => task.id.toUpperCase() === requestedId.toUpperCase());
    if (input.journal !== undefined && !previous) fail('A journal can only be appended to an existing task.');
    const id = previous?.id ?? requestedId.toUpperCase();
    const title = input.title?.trim() ?? previous?.title;
    if (!title) fail('A new task needs a title.');
    if (loaded.taskSource.kind === 'board' && /[\r\n\0\[\]]/u.test(title)) fail('Task title cannot be represented safely in the task index.');
    let body = input.body === undefined ? cardBody(previous) : input.body.trim();
    const preserveCard = previous && input.title === undefined && input.body === undefined;
    if (loaded.taskSource.kind === 'backlog') {
      // Check the supplied card before nesting ordinary headings under the
      // legacy ### task. Merge its journal using the resulting heading levels.
      if (!preserveCard) renderCard(id, title, body);
      body = legacyBody(body);
    }
    if (previous && input.body !== undefined) body = preserveJournal(previous.body, body);
    const section = input.section ?? previous?.section ?? 'Далее';
    const activeId = loaded.active?.id ?? null;
    if (section === 'Сейчас' && activeId && activeId !== id) fail('Finish or pause the current main task before activating another.', 'MULTIPLE_ACTIVE_TASKS');
    const nextActiveTaskId = section === 'Сейчас' ? id : activeId === id ? null : activeId;
    const writes = [];
    let taskPath = loaded.taskSource.path;
    if (loaded.taskSource.kind === 'board') {
      taskPath = relativeProjectFile(path.posix.join(path.posix.dirname(loaded.taskSource.path), 'tasks', `${id}.md`));
      if (!previous && await safeLocation(projectRoot, taskPath) !== null) fail('An unregistered task card already exists; inspect it before adding a task with that ID.', 'ORPHAN_TASK_CARD');
      const card = appendJournal(preserveCard ? loaded.planningFiles.find(file => file.path === previous.path).text : renderCard(id, title, body), input.journal);
      const index = replaceTask(loaded.taskText, loaded, previous, section, `- [${id} — ${title}](tasks/${id}.md)`, { board: true });
      parseTaskBoard(index);
      writes.push({ path: taskPath, content: card, createOnly: !previous }, { path: loaded.taskSource.path, content: index });
    } else if (loaded.taskSource.kind === 'backlog') {
      const original = preserveCard && previous.format === 'heading' ? previous.body : renderCard(id, title, body, { level: 3 });
      const card = appendJournal(original, input.journal).trimEnd();
      const index = replaceTask(loaded.taskText, loaded, previous, section, card);
      const parsed = parseBacklog(index);
      if (parsed.tasks.length !== loaded.tasks.length + (previous ? 0 : 1)
          || parsed.tasks.find(task => task.id === id)?.body !== card) {
        fail('Task body must stay within one task; put task-list entries in separate cards.');
      }
      writes.push({ path: loaded.taskSource.path, content: index });
    } else {
      const occupant = loaded.tasks[0];
      if (occupant && !previous) {
        if (loaded.active) fail('This existing single-card integration already has an active task. Keep additional ideas in its original backlog.', 'TASK_CARD_BUSY');
        const history = relativeProjectFile(path.posix.join(historyDirectory(loaded.taskSource), `${occupant.id}.md`));
        if (await safeLocation(projectRoot, history) !== null) fail('The previous card already has a history file; inspect it before replacing the current card.', 'TASK_HISTORY_CONFLICT');
        writes.push({ path: history, content: loaded.taskText, createOnly: true });
      }
      const original = preserveCard ? loaded.taskText : renderCard(id, title, body);
      const card = setCardSection(appendJournal(original, input.journal), section);
      const parsed = parseTaskFile(card);
      if (parsed.tasks.length !== 1 || parsed.tasks[0].id !== id) fail('Task update must preserve one task card.');
      writes.push({ path: taskPath, content: card });
    }
    for (const write of writes) await safeLocation(projectRoot, write.path);
    const transition = { id, section, path: taskPath, revision: loaded.taskRevision, taskSource: loaded.taskSource,
      previousActiveTaskId: activeId, nextActiveTaskId };
    if (beforeWrite) {
      admissionStarted = true;
      await beforeWrite(transition);
    }
    // Detect edits by an operator who does not participate in our advisory lock.
    if ((await loadTaskContext(projectRoot)).taskRevision !== loaded.taskRevision) fail('Planning files changed during task admission; reconcile the admitted task.', 'TASK_REVISION_CHANGED');
    const expectedFiles = new Map(loaded.planningFiles.map(file => [file.path, file.text]));
    for (const write of writes) {
      writesStarted = true;
      await writeAtomic(projectRoot, write.path, write.content, { ...write, expectedText: expectedFiles.get(write.path) });
    }
    // A non-cooperating editor may modify an earlier card while a later
    // planning file is being published. Do not report a settled task update
    // if any of the published files no longer contains what was committed.
    for (const write of writes) {
      const location = await safeLocation(projectRoot, write.path, { missing: false });
      if (await readFile(location, 'utf8') !== write.content) {
        fail(`Planning file changed during task publication: ${write.path}.`, 'TASK_REVISION_CHANGED');
      }
    }
    const result = summarizeProjectTasks(await loadTaskContext(projectRoot));
    return { id, section, path: taskPath, ...result };
  } catch (error) {
    if (admissionStarted || writesStarted) {
      const uncertain = new Error(`Task write could not be confirmed after admission. Preserve ownership and reconcile planning files: ${error.message}`);
      uncertain.code = 'TASK_WRITE_UNCERTAIN';
      uncertain.causeCode = error.code ?? 'TASK_WRITE_FAILED';
      uncertain.cause = error;
      throw uncertain;
    }
    throw error;
  } finally {
    await lock.close().catch(() => {});
    await unlink(path.join(projectRoot, lockPath)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}
