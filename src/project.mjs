import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const BACKLOG_SECTIONS = ['Сейчас', 'Далее', 'Идеи', 'Готово'];
const templateDirectory = new URL('../templates/project/', import.meta.url);
const taskPattern = /^([A-Za-z][A-Za-z0-9_-]*-\d+)\s+[—–-]\s+(.+?)\s*$/u;
// Distinguish local task-card entries from ordinary links in handwritten notes.
const boardEntryHint = /^\s{0,3}[-*+]\s+(?:\[[ xX]\]\s+)?\[[A-Za-z][A-Za-z0-9_-]*-\d+\b[^\]]*\]\(\s*(?:\.\/)?tasks\//u;
export const PROJECT_DESCRIPTOR = '.ai-setup/project.json';
export const DEFAULT_TASK_BOARD = 'backlog/README.md';
const taskFile = '.ai-setup/TASK.md';

function fail(message, code = 'INVALID_BACKLOG') {
  const error = new Error(message);
  error.code = code;
  throw error;
}

/** A backtick fence's info string cannot contain backticks. In particular,
 * ```inline code``` is a code span, not an opening fence hiding later tasks.
 */
export function markdownFenceMarker(line) {
  const match = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u);
  if (!match || (match[1][0] === '`' && match[2].includes('`'))) return null;
  return match[1];
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function relativeProjectFile(name) {
  if (typeof name !== 'string' || !name || /[\\\0\r\n]/u.test(name) || path.isAbsolute(name)
      || name.split('/').some(part => !part || ['.', '..', '.git', '.agent-flow', '.ai-setup-local'].includes(part.toLowerCase()))) {
    fail('Project sources must be relative file paths inside the project, outside Git/runtime metadata.', 'INVALID_PROJECT_CONFIG');
  }
  return name;
}

/** Check each existing parent too, including a missing file below an escaping symlink. */
export async function projectLocation(root, name, { optional = false, directory = false } = {}) {
  relativeProjectFile(name);
  let current = root;
  const parts = name.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    try { await lstat(current); } catch (error) {
      if (error.code === 'ENOENT' && optional) return null;
      throw error;
    }
    let resolved;
    try { resolved = await realpath(current); } catch (error) {
      if (error.code === 'ENOENT') fail(`${name} contains a dangling link.`, 'UNSAFE_PROJECT_PATH');
      throw error;
    }
    if (!inside(root, resolved)) fail(`${name} points outside the project.`, 'UNSAFE_PROJECT_PATH');
    if (path.relative(root, resolved).split(path.sep).some(part => ['.git', '.agent-flow', '.ai-setup-local'].includes(part.toLowerCase()))) {
      fail(`${name} points into Git/runtime metadata.`, 'UNSAFE_PROJECT_PATH');
    }
    const metadata = await stat(resolved);
    const expectDirectory = index < parts.length - 1 || directory;
    if (expectDirectory ? !metadata.isDirectory() : !metadata.isFile()) fail(`${name} has an unexpected file type.`, 'INVALID_PROJECT_CONFIG');
  }
  return realpath(current);
}

export async function readProjectFile(root, name, options) {
  const location = await projectLocation(root, name, options);
  return location === null ? null : readFile(location, 'utf8');
}

/** Creation must not follow even an internal alias into another project area. */
async function assertCreationPath(root, name) {
  relativeProjectFile(name);
  let current = root;
  const parts = name.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    let metadata;
    try { metadata = await lstat(current); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (metadata.isSymbolicLink()) fail(`Attachment cannot create files through a symlink: ${name}.`, 'UNSAFE_PROJECT_PATH');
    if (index < parts.length - 1 && !metadata.isDirectory()) fail(`Attachment parent is not a directory: ${name}.`, 'INVALID_PROJECT_CONFIG');
  }
}

async function selectTaskBoard(root) {
  const preserved = [];
  for (let index = 0; index < 100; index++) {
    const name = index === 0 ? DEFAULT_TASK_BOARD : `.ai-setup/backlog${index === 1 ? '' : `-${index}`}/README.md`;
    const source = { kind: 'board', path: name };
    const content = await readProjectFile(root, name, { optional: true });
    if (content !== null) {
      try { await readBoard(root, source, content); }
      catch (error) {
        if (!['INVALID_TASK_BOARD', 'MULTIPLE_ACTIVE_TASKS', 'INVALID_TASK_FILE'].includes(error.code)) throw error;
        preserved.push(name);
        continue;
      }
    }
    await assertCreationPath(root, name);
    return { source, content, preserved };
  }
  fail('No free managed task-board path was found; existing planning files were preserved.', 'PROJECT_SOURCE_CONFLICT');
}

function projectChecks(commands = []) {
  const distinct = Array.isArray(commands) ? [...new Set(commands)] : null;
  if (!distinct || distinct.some(command =>
    typeof command !== 'string' || !command.trim() || /[\0\r\n\u0085\u2028\u2029]/u.test(command))) {
    fail('Project requiredChecks must be an array of nonempty, single-line commands.', 'INVALID_PROJECT_CONFIG');
  }
  return distinct;
}

function validateBinding(value) {
  if (!value || typeof value !== 'object' || value.schemaVersion !== 1 || !Array.isArray(value.instructions)
      || !value.task || !['backlog', 'file', 'board'].includes(value.task.kind)) {
    fail('Project configuration requires schemaVersion 1, instructions[], and task {kind, path}.', 'INVALID_PROJECT_CONFIG');
  }
  const instructions = value.instructions.map(relativeProjectFile);
  const task = { kind: value.task.kind, path: relativeProjectFile(value.task.path) };
  if (new Set(instructions).size !== instructions.length || instructions.includes(task.path)
      || [...instructions, task.path].includes(PROJECT_DESCRIPTOR)) {
    fail('Project instructions and task must name distinct source files.', 'INVALID_PROJECT_CONFIG');
  }
  const requiredChecks = projectChecks(value.requiredChecks);
  return { schemaVersion: 1, instructions, task, ...(requiredChecks.length ? { requiredChecks } : {}) };
}

/** Shared source selection for the executor, CLI, and evidence. No files are created. */
export async function resolveProjectSources(root) {
  const projectRoot = await realpath(root);
  if (!(await stat(projectRoot)).isDirectory()) fail('Project root must be a directory.', 'INVALID_PROJECT');
  const content = await readProjectFile(projectRoot, PROJECT_DESCRIPTOR, { optional: true });
  let binding;
  if (content === null) binding = { schemaVersion: 1, instructions: ['AGENTS.md'], task: { kind: 'backlog', path: 'BACKLOG.md' } };
  else {
    try { binding = validateBinding(JSON.parse(content)); } catch (error) {
      if (error instanceof SyntaxError) fail('Project configuration is not valid JSON.', 'INVALID_PROJECT_CONFIG');
      throw error;
    }
  }
  return { root: projectRoot, binding, descriptor: content === null ? null : PROJECT_DESCRIPTOR,
    taskSource: { ...binding.task }, sources: { descriptor: content === null ? null : PROJECT_DESCRIPTOR, instructions: [...binding.instructions], task: { ...binding.task } } };
}

/** Create only missing baseline files. Existing content, including symlinks, is never replaced. */
export async function initProject(root) {
  const projectRoot = await realpath(root);
  if (!(await stat(projectRoot)).isDirectory()) fail('Project root must be a directory.', 'INVALID_PROJECT');
  const created = [];
  const preserved = [];
  for (const name of ['AGENTS.md', 'BACKLOG.md']) {
    const template = await readFile(new URL(name, templateDirectory), 'utf8');
    try {
      await writeFile(path.join(projectRoot, name), template, { flag: 'wx', mode: 0o644 });
      created.push(name);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      preserved.push(name);
    }
  }
  return { created, preserved };
}

// An exclusive write to the final name exposes an empty file until the first
// write completes. Publish the entire board or descriptor without replacing a
// concurrent winner, just like create-only task publication.
async function publishAttachment(root, name, content) {
  const target = path.join(root, name);
  const temporary = path.join(path.dirname(target), `.ai-setup-attach-${randomUUID()}.tmp`);
  const handle = await open(temporary, 'wx', 0o644);
  try {
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally { await handle.close(); }
    await assertCreationPath(root, name);
    try { await link(temporary, target); }
    catch (error) {
      if (error.code === 'EEXIST') return false;
      throw error;
    }
    return true;
  } finally { await unlink(temporary); }
}

/** Inspect first; create only missing integration files when apply is explicitly true. */
export async function attachProject(root, { apply = false, requiredChecks } = {}) {
  const existing = await resolveProjectSources(root);
  const projectRoot = existing.root;
  if (existing.descriptor) {
    const configured = (await loadProjectContext(projectRoot)).requiredChecks;
    if (projectChecks(requiredChecks).some(command => !configured.includes(command))) {
      fail(`Project already attached. Add the requested command to requiredChecks in ${PROJECT_DESCRIPTOR}. Existing files were preserved.`, 'PROJECT_CHECK_CONFLICT');
    }
    const preserved = [PROJECT_DESCRIPTOR, ...existing.binding.instructions, existing.taskSource.path];
    return { mode: apply ? 'apply' : 'preview', status: 'already_attached', root: projectRoot,
      descriptor: PROJECT_DESCRIPTOR, instructions: existing.binding.instructions, taskSource: existing.taskSource, requiredChecks: configured,
      planned: preserved.map(file => ({ path: file, action: 'preserve' })), created: [], preserved };
  }
  const instructions = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    if (await readProjectFile(projectRoot, name, { optional: true }) !== null) { instructions.push(name); break; }
  }
  const backlog = await readProjectFile(projectRoot, 'BACKLOG.md', { optional: true });
  let rootSource;
  if (backlog !== null) {
    try { parseBacklog(backlog); rootSource = { kind: 'backlog', path: 'BACKLOG.md' }; } catch (error) {
      if (error.code === 'TASK_BOARD_AS_BACKLOG') {
        // Validate the complete index and its cards before creating anything.
        rootSource = { kind: 'board', path: 'BACKLOG.md' };
        await readBoard(projectRoot, rootSource, backlog);
      } else if (!['INVALID_BACKLOG', 'MULTIPLE_ACTIVE_TASKS', 'AMBIGUOUS_ACTIVE_TASK'].includes(error.code)) throw error;
    }
  }
  const previousCard = rootSource ? null : await readProjectFile(projectRoot, taskFile, { optional: true });
  const board = rootSource || previousCard !== null ? null : await selectTaskBoard(projectRoot);
  const task = rootSource ?? (previousCard !== null ? { kind: 'file', path: taskFile } : board.source);
  const existingTask = rootSource ? backlog : task.kind === 'file' ? previousCard : board.content;
  if (task.kind === 'file' && existingTask !== null) parseTaskFile(existingTask);
  const binding = validateBinding({ schemaVersion: 1, instructions, task, requiredChecks });
  const preserved = [...new Set([...instructions, ...(backlog === null ? [] : ['BACKLOG.md']), ...(board?.preserved ?? []), ...(existingTask === null ? [] : [task.path])])];
  const create = [...(existingTask === null ? [task.path] : []), PROJECT_DESCRIPTOR];
  for (const name of create) await assertCreationPath(projectRoot, name);
  const planned = [...preserved.map(file => ({ path: file, action: 'preserve' })), ...create.map(file => ({ path: file, action: 'create' }))];
  const created = [];
  if (apply) {
    // Resolve before mkdir so a symlink cannot create content outside the root.
    await projectLocation(projectRoot, '.ai-setup', { optional: true, directory: true });
    try { await mkdir(path.join(projectRoot, '.ai-setup')); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    await projectLocation(projectRoot, '.ai-setup', { directory: true });
    for (const name of create) {
      await assertCreationPath(projectRoot, name);
      for (let count = 1; count < name.split('/').length; count++) {
        const directory = name.split('/').slice(0, count).join('/');
        await projectLocation(projectRoot, directory, { optional: true, directory: true });
        try { await mkdir(path.join(projectRoot, directory)); } catch (error) { if (error.code !== 'EEXIST') throw error; }
        await projectLocation(projectRoot, directory, { directory: true });
      }
      await projectLocation(projectRoot, name, { optional: true });
      const content = name === PROJECT_DESCRIPTOR ? `${JSON.stringify(binding, null, 2)}\n` : emptyTaskBoard();
      if (await publishAttachment(projectRoot, name, content)) created.push(name);
      else preserved.push(name);
    }
    const actual = await resolveProjectSources(projectRoot);
    if (JSON.stringify(actual.binding) !== JSON.stringify(binding)) fail('Project configuration changed during attachment; it was preserved. Inspect before continuing.', 'PROJECT_CHANGED');
    await loadProjectContext(projectRoot);
  }
  return { mode: apply ? 'apply' : 'preview', status: apply ? 'attached' : 'ready_to_attach', root: projectRoot,
    descriptor: PROJECT_DESCRIPTOR, instructions, taskSource: task, requiredChecks: binding.requiredChecks ?? [],
    planned, created, preserved: [...new Set(preserved)] };
}

/** Parse the small, intentionally explicit file-backlog format without rewriting it. */
export function parseBacklog(text) {
  if (typeof text !== 'string') fail('Backlog must be text.');
  const lines = text.split(/\r?\n/u);
  const sections = Object.fromEntries(BACKLOG_SECTIONS.map(name => [name, { name, body: '', tasks: [] }]));
  const seenSections = new Set();
  const seenIds = new Set();
  const tasks = [];
  const sectionRanges = [];
  // Identify linked boards only after all four sections are seen, even when
  // an invalid inline entry precedes the first link in a mixed document.
  let hasTaskLinks = false;
  let inlineError;
  let section = null;
  let fence = null;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fenceStart = markdownFenceMarker(line);
    if (fence) {
      if (fenceStart && fenceStart[0] === fence.character && fenceStart.length >= fence.length && /^(?:`+|~+)$/u.test(line.trim())) fence = null;
      continue;
    }
    if (fenceStart) {
      fence = { character: fenceStart[0], length: fenceStart.length };
      continue;
    }

    const heading = line.match(/^##\s+(.+?)\s*#*\s*$/u);
    if (heading) {
      if (sectionRanges.length) sectionRanges.at(-1).end = index;
      section = BACKLOG_SECTIONS.includes(heading[1]) ? heading[1] : null;
      sectionRanges.push({ name: section, start: index + 1, end: lines.length });
      if (section) {
        if (seenSections.has(section)) inlineError ??= `Duplicate backlog section: ${section}.`;
        seenSections.add(section);
      }
      continue;
    }

    hasTaskLinks ||= boardEntryHint.test(line);
    if (hasTaskLinks || inlineError) continue;
    const taskHeading = line.match(/^###\s+(.+)$/u);
    const taskList = line.match(/^\s{0,3}[-*+]\s+(?:\[[ xX]\]\s+)?(.+)$/u);
    const match = (taskHeading?.[1] ?? taskList?.[1])?.match(taskPattern);
    if (!match) continue;
    if (!section) {
      inlineError = `Task ${match[1]} must belong to one of the four backlog sections.`;
      continue;
    }
    const normalizedId = match[1].toUpperCase();
    if (seenIds.has(normalizedId)) inlineError = `Duplicate task ID: ${match[1]}.`;
    seenIds.add(normalizedId);
    const task = {
      id: match[1], title: match[2], body: '', section,
      format: taskHeading ? 'heading' : 'list', line: index + 1,
    };
    tasks.push(task);
    sections[section].tasks.push(task);
  }

  const missing = BACKLOG_SECTIONS.filter(name => !seenSections.has(name));
  if (missing.length) fail(`Missing backlog sections: ${missing.join(', ')}.`);
  if (hasTaskLinks) fail('Task links would be hidden in an inline backlog. Check the cards and reconcile any mixed inline tasks. Set task.kind to "board" in .ai-setup/project.json while keeping task.path, or run ai-setup attach if no descriptor exists.', 'TASK_BOARD_AS_BACKLOG');
  if (inlineError) fail(inlineError);
  for (const range of sectionRanges) {
    if (range.name) sections[range.name].body = lines.slice(range.start, range.end).join('\n').trim();
  }
  for (const task of tasks) {
    const range = sectionRanges.find(item => item.name === task.section);
    const nextTask = tasks.find(item => item.line > task.line && item.section === task.section);
    const end = nextTask ? nextTask.line - 1 : range.end;
    task.body = lines.slice(task.line - 1, end).join('\n').trim();
  }

  const activeTasks = sections['Сейчас'].tasks;
  if (activeTasks.length > 1) fail('Only one main task is allowed in Сейчас.', 'MULTIPLE_ACTIVE_TASKS');
  if (activeTasks[0]?.format === 'list') fail('Expand the active task as ### ID — title with an agreed approach.', 'AMBIGUOUS_ACTIVE_TASK');
  const active = activeTasks[0] ?? null;
  return { active, sections, tasks };
}

export function emptyTaskBoard() {
  return '# Задачи\n\n## Сейчас\n\n## Далее\n\n## Идеи\n\n## Готово\n';
}

/** A small, human-readable index; task state exists only in its section. */
export function parseTaskBoard(text) {
  if (typeof text !== 'string') fail('Task board must be text.', 'INVALID_TASK_BOARD');
  const lines = text.split(/\r?\n/u);
  const sections = Object.fromEntries(BACKLOG_SECTIONS.map(name => [name, { name, body: '', tasks: [] }]));
  const tasks = [];
  const seenSections = new Set();
  const seenIds = new Set();
  const ranges = [];
  let section = null;
  let fence = null;
  for (const [index, line] of lines.entries()) {
    const marker = markdownFenceMarker(line);
    if (fence) {
      if (marker && marker[0] === fence.character && marker.length >= fence.length && /^(?:`+|~+)$/u.test(line.trim())) fence = null;
      continue;
    }
    if (marker) { fence = { character: marker[0], length: marker.length }; continue; }
    const heading = line.match(/^##\s+(.+?)\s*#*\s*$/u);
    if (heading) {
      if (ranges.length) ranges.at(-1).end = index;
      section = BACKLOG_SECTIONS.includes(heading[1]) ? heading[1] : null;
      ranges.push({ name: section, start: index + 1, end: lines.length });
      if (section) {
        if (seenSections.has(section)) fail(`Duplicate task board section: ${section}.`, 'INVALID_TASK_BOARD');
        seenSections.add(section);
      }
      continue;
    }
    const link = line.match(/^ {0,3}[-*+]\s+\[([^\[\]\r\n]+)\]\(([^\s()]+)\)\s*$/u);
    if (!link) {
      // Do not silently hide a malformed task link from ownership/evidence.
      if (/^(?:\s{0,3}[-*+]\s+(?:\[[ xX]\]\s+)?\[?|#{1,3}\s+)[A-Za-z][A-Za-z0-9_-]*-\d+\b/u.test(line)) fail('Task board entries must be links to tasks/<ID>.md. Reconcile inline tasks before attachment.', 'INVALID_TASK_BOARD');
      continue;
    }
    const match = link[1].match(taskPattern);
    if (!match) {
      if (boardEntryHint.test(line)) fail('Task board links must use [ID — title](tasks/ID.md).', 'INVALID_TASK_BOARD');
      continue;
    }
    if (!section) fail(`Task ${match[1]} is outside a task board section.`, 'INVALID_TASK_BOARD');
    const id = match[1];
    if (link[2] !== `tasks/${id}.md`) fail(`Task ${id} must link to tasks/${id}.md.`, 'UNSAFE_PROJECT_PATH');
    if (seenIds.has(id.toUpperCase())) fail(`Duplicate task ID: ${id}.`, 'INVALID_TASK_BOARD');
    seenIds.add(id.toUpperCase());
    const task = { id, title: match[2], body: '', section, format: 'link', line: index + 1, reference: link[2] };
    tasks.push(task);
    sections[section].tasks.push(task);
  }
  const missing = BACKLOG_SECTIONS.filter(name => !seenSections.has(name));
  if (missing.length) fail(`Missing task board sections: ${missing.join(', ')}.`, 'INVALID_TASK_BOARD');
  for (const range of ranges) if (range.name) sections[range.name].body = lines.slice(range.start, range.end).join('\n').trim();
  if (sections['Сейчас'].tasks.length > 1) fail('Only one main task is allowed in Сейчас.', 'MULTIPLE_ACTIVE_TASKS');
  return { active: sections['Сейчас'].tasks[0] ?? null, sections, tasks };
}

async function readBoard(root, source, text) {
  const parsed = parseTaskBoard(text);
  const files = [];
  for (const task of parsed.tasks) {
    const name = relativeProjectFile(path.posix.join(path.posix.dirname(source.path), task.reference));
    const location = await projectLocation(root, name, { optional: true });
    if (!location) fail(`Missing task card ${name}. Restore the card or correct its index link.`, 'MISSING_TASK_CARD');
    const body = await readFile(location, 'utf8');
    const card = parseTaskFile(body);
    if (card.tasks.length !== 1 || card.tasks[0].id !== task.id || card.tasks[0].title !== task.title) {
      fail(`Task board entry ${task.id} does not match its card.`, 'INVALID_TASK_BOARD');
    }
    const canonicalPath = path.relative(root, location).split(path.sep).join('/');
    Object.assign(task, { body: card.tasks[0].body, path: name, canonicalPath });
    files.push({ path: name, canonicalPath, text: body });
  }
  return { ...parsed, files };
}

/** One task card for adoption; future tasks stay in the project's existing planning files. */
export function parseTaskFile(text) {
  if (typeof text !== 'string') fail('Task file must be text.', 'INVALID_TASK_FILE');
  const lines = text.split(/\r?\n/u);
  const tasks = [];
  let fence = null;
  for (const [index, line] of lines.entries()) {
    const marker = markdownFenceMarker(line);
    if (fence) {
      if (marker && marker[0] === fence.character && marker.length >= fence.length && /^(?:`+|~+)$/u.test(line.trim())) fence = null;
      continue;
    }
    if (marker) { fence = { character: marker[0], length: marker.length }; continue; }
    const match = line.match(/^#{1,3}\s+(.+)$/u)?.[1].match(taskPattern);
    if (match) tasks.push({ id: match[1], title: match[2], body: text.trim(), format: 'heading', line: index + 1, section: null });
  }
  if (tasks.length > 1) fail('A task card may contain only one main task.', 'MULTIPLE_ACTIVE_TASKS');
  const firstLine = lines.find(line => line.trim()) ?? '';
  const marker = firstLine.match(/^<!-- ai-setup-task-status: (draft|done)(?:; section: (Далее|Идеи))? -->$/u);
  if (firstLine.startsWith('<!-- ai-setup-task-status:') && !marker) fail('Invalid task-card status marker.', 'INVALID_TASK_FILE');
  if (marker?.[1] === 'done' && marker[2]) fail('A completed card cannot have a draft section.', 'INVALID_TASK_FILE');
  const section = marker?.[1] === 'done' ? 'Готово' : marker?.[1] === 'draft' ? marker[2] ?? 'Далее' : 'Сейчас';
  if (tasks[0]) tasks[0].section = section;
  return { active: section === 'Сейчас' ? tasks[0] ?? null : null, tasks, sections: {} };
}

/** Read only the selected task source; evidence does not require instruction files. */
export async function loadTaskContext(root, { allowMissingLegacy = false } = {}) {
  const selected = await resolveProjectSources(root);
  const location = await projectLocation(selected.root, selected.taskSource.path, { optional: allowMissingLegacy && !selected.descriptor });
  const text = location === null ? null : await readFile(location, 'utf8');
  const parsed = text === null ? { active: null, sections: {}, tasks: [] }
    : selected.taskSource.kind === 'backlog' ? parseBacklog(text)
      : selected.taskSource.kind === 'board' ? await readBoard(selected.root, selected.taskSource, text) : parseTaskFile(text);
  const canonicalSourcePath = location === null ? null : path.relative(selected.root, location).split(path.sep).join('/');
  const canonicalTaskPath = parsed.active?.canonicalPath ?? canonicalSourcePath;
  const planningFiles = [{ path: selected.taskSource.path, canonicalPath: canonicalSourcePath, text }, ...(parsed.files ?? [])];
  const taskRevision = createHash('sha256').update(JSON.stringify({ binding: selected.binding, files: planningFiles })).digest('hex');
  for (const task of parsed.tasks) task.path ??= selected.taskSource.path;
  return { ...selected, ...parsed, taskText: text, canonicalTaskPath, taskRevision, planningFiles,
    taskPaths: [...new Set(planningFiles.flatMap(file => [file.path, ...(file.canonicalPath ? [file.canonicalPath] : [])]))] };
}

/** Load the selected instructions and complete active item without rewriting planning files. */
export async function loadProjectContext(root) {
  const loaded = await loadTaskContext(root);
  const { root: projectRoot, active, sections, tasks, taskSource, sources } = loaded;
  const instructionBodies = await Promise.all(sources.instructions.map(name => readProjectFile(projectRoot, name)));
  const instructions = instructionBodies.join('\n\n');
  const requiredChecks = loaded.binding.requiredChecks ?? [];
  const backlog = ['backlog', 'board'].includes(taskSource.kind) ? loaded.taskText : '';
  const context = [
    '# Project instructions', instructions.trim() || 'No extra project instruction file is configured. Preserve the existing project conventions.',
    ...(requiredChecks.length ? ['# Required project checks',
      `Include these exact commands in verify before automatic completion. Add task-specific checks as needed.\n${JSON.stringify(requiredChecks)}`] : []),
    '# Task source', taskSource.kind === 'board'
      ? `Keep the active task, agreed approach, and progress in ${active?.path ?? `its separate card under ${path.posix.join(path.posix.dirname(taskSource.path), 'tasks')}`}. ${taskSource.path} is only the task index. Preserve existing planning notes and other project backlog files.`
      : `Keep the active task, agreed approach, and progress in ${taskSource.path}. Preserve the existing project backlog and other planning files.`,
    '# Active task', active?.body ?? 'No active task. Discuss the user request, investigate consequential unknowns, and save or select the task yourself from that conversation. Do not ask the user to fill a task template. Do not start the next main task automatically.',
  ].join('\n\n');
  return {
    root: projectRoot, instructions, requiredChecks, backlog, active, sections, tasks, context, taskSource, sources,
    taskText: loaded.taskText,
    taskRevision: loaded.taskRevision,
    backlogHash: createHash('sha256').update(backlog).digest('hex'),
  };
}
