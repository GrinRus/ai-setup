import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const BACKLOG_SECTIONS = ['Сейчас', 'Далее', 'Идеи', 'Готово'];
const templateDirectory = new URL('../templates/project/', import.meta.url);
const taskPattern = /^([A-Za-z][A-Za-z0-9_-]*-\d+)\s+[—–-]\s+(.+?)\s*$/u;
export const PROJECT_DESCRIPTOR = '.ai-setup/project.json';
const taskFile = '.ai-setup/TASK.md';
const emptyTask = '# Текущая задача\n\nНет активной задачи. Выберите одну задачу из существующего бэклога проекта и замените этот пример её карточкой. Сам бэклог переносить не нужно.\n\n```md\n# APP-1 — Название задачи\n\nРезультат: наблюдаемое изменение.\nГотово, когда: проверяемые критерии.\nПодход согласован: выбранное решение и границы.\n\nПрогресс:\n- Сделано: ...\n- Далее: ...\n- Блокер: ...\n```\n';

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

function relativeFile(name) {
  if (typeof name !== 'string' || !name || /[\\\0\r\n]/u.test(name) || path.isAbsolute(name)
      || name.split('/').some(part => !part || ['.', '..', '.git', '.agent-flow', '.ai-setup-local'].includes(part))) {
    fail('Project sources must be relative file paths inside the project, outside Git/runtime metadata.', 'INVALID_PROJECT_CONFIG');
  }
  return name;
}

/** Check each existing parent too, including a missing file below an escaping symlink. */
async function projectLocation(root, name, { optional = false, directory = false } = {}) {
  relativeFile(name);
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
    const metadata = await stat(resolved);
    const expectDirectory = index < parts.length - 1 || directory;
    if (expectDirectory ? !metadata.isDirectory() : !metadata.isFile()) fail(`${name} has an unexpected file type.`, 'INVALID_PROJECT_CONFIG');
  }
  return realpath(current);
}

async function readProjectFile(root, name, options) {
  const location = await projectLocation(root, name, options);
  return location === null ? null : readFile(location, 'utf8');
}

function validateBinding(value) {
  if (!value || typeof value !== 'object' || value.schemaVersion !== 1 || !Array.isArray(value.instructions)
      || !value.task || !['backlog', 'file'].includes(value.task.kind)) {
    fail('Project configuration requires schemaVersion 1, instructions[], and task {kind, path}.', 'INVALID_PROJECT_CONFIG');
  }
  const instructions = value.instructions.map(relativeFile);
  const task = { kind: value.task.kind, path: relativeFile(value.task.path) };
  if (new Set(instructions).size !== instructions.length || instructions.includes(task.path)
      || [...instructions, task.path].includes(PROJECT_DESCRIPTOR)) {
    fail('Project instructions and task must name distinct source files.', 'INVALID_PROJECT_CONFIG');
  }
  return { schemaVersion: 1, instructions, task };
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

/** Inspect first; create only missing integration files when apply is explicitly true. */
export async function attachProject(root, { apply = false } = {}) {
  const existing = await resolveProjectSources(root);
  const projectRoot = existing.root;
  if (existing.descriptor) {
    await loadProjectContext(projectRoot);
    const preserved = [PROJECT_DESCRIPTOR, ...existing.binding.instructions, existing.taskSource.path];
    return { mode: apply ? 'apply' : 'preview', status: 'already_attached', root: projectRoot,
      descriptor: PROJECT_DESCRIPTOR, instructions: existing.binding.instructions, taskSource: existing.taskSource,
      planned: preserved.map(file => ({ path: file, action: 'preserve' })), created: [], preserved };
  }
  const instructions = [];
  for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    if (await readProjectFile(projectRoot, name, { optional: true }) !== null) { instructions.push(name); break; }
  }
  const backlog = await readProjectFile(projectRoot, 'BACKLOG.md', { optional: true });
  let compatibleBacklog = false;
  if (backlog !== null) {
    try { parseBacklog(backlog); compatibleBacklog = true; } catch (error) {
      if (!['INVALID_BACKLOG', 'MULTIPLE_ACTIVE_TASKS', 'AMBIGUOUS_ACTIVE_TASK'].includes(error.code)) throw error;
    }
  }
  const task = compatibleBacklog ? { kind: 'backlog', path: 'BACKLOG.md' } : { kind: 'file', path: taskFile };
  const existingTask = task.kind === 'file' ? await readProjectFile(projectRoot, task.path, { optional: true }) : backlog;
  if (task.kind === 'file' && existingTask !== null) parseTaskFile(existingTask);
  const binding = validateBinding({ schemaVersion: 1, instructions, task });
  const preserved = [...new Set([...instructions, ...(backlog === null ? [] : ['BACKLOG.md']), ...(existingTask === null ? [] : [task.path])])];
  const create = [...(existingTask === null ? [task.path] : []), PROJECT_DESCRIPTOR];
  const planned = [...preserved.map(file => ({ path: file, action: 'preserve' })), ...create.map(file => ({ path: file, action: 'create' }))];
  const created = [];
  if (apply) {
    // Resolve before mkdir so a symlink cannot create content outside the root.
    await projectLocation(projectRoot, '.ai-setup', { optional: true, directory: true });
    try { await mkdir(path.join(projectRoot, '.ai-setup')); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    await projectLocation(projectRoot, '.ai-setup', { directory: true });
    for (const name of create) {
      await projectLocation(projectRoot, name, { optional: true });
      const content = name === PROJECT_DESCRIPTOR ? `${JSON.stringify(binding, null, 2)}\n` : emptyTask;
      try {
        await writeFile(path.join(projectRoot, name), content, { flag: 'wx', mode: 0o644 });
        created.push(name);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        preserved.push(name);
      }
    }
    const actual = await resolveProjectSources(projectRoot);
    if (JSON.stringify(actual.binding) !== JSON.stringify(binding)) fail('Project configuration changed during attachment; it was preserved. Inspect before continuing.', 'PROJECT_CHANGED');
    await loadProjectContext(projectRoot);
  }
  return { mode: apply ? 'apply' : 'preview', status: apply ? 'attached' : 'ready_to_attach', root: projectRoot,
    descriptor: PROJECT_DESCRIPTOR, instructions, taskSource: task, planned, created, preserved: [...new Set(preserved)] };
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
        if (seenSections.has(section)) fail(`Duplicate backlog section: ${section}.`);
        seenSections.add(section);
      }
      continue;
    }

    const taskHeading = line.match(/^###\s+(.+)$/u);
    const taskList = line.match(/^\s{0,3}[-*+]\s+(?:\[[ xX]\]\s+)?(.+)$/u);
    const match = (taskHeading?.[1] ?? taskList?.[1])?.match(taskPattern);
    if (!match) continue;
    if (!section) fail(`Task ${match[1]} must belong to one of the four backlog sections.`);
    const normalizedId = match[1].toUpperCase();
    if (seenIds.has(normalizedId)) fail(`Duplicate task ID: ${match[1]}.`);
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
  return { active: tasks[0] ?? null, tasks, sections: {} };
}

/** Read only the selected task source; evidence does not require instruction files. */
export async function loadTaskContext(root, { allowMissingLegacy = false } = {}) {
  const selected = await resolveProjectSources(root);
  const location = await projectLocation(selected.root, selected.taskSource.path, { optional: allowMissingLegacy && !selected.descriptor });
  const text = location === null ? null : await readFile(location, 'utf8');
  const parsed = text === null ? { active: null, sections: {}, tasks: [] }
    : selected.taskSource.kind === 'backlog' ? parseBacklog(text) : parseTaskFile(text);
  const canonicalTaskPath = location === null ? null : path.relative(selected.root, location).split(path.sep).join('/');
  return { ...selected, ...parsed, taskText: text, canonicalTaskPath,
    taskPaths: [...new Set([selected.taskSource.path, ...(canonicalTaskPath ? [canonicalTaskPath] : [])])] };
}

/** Load the selected instructions and complete active item without rewriting planning files. */
export async function loadProjectContext(root) {
  const loaded = await loadTaskContext(root);
  const { root: projectRoot, active, sections, tasks, taskSource, sources } = loaded;
  const instructionBodies = await Promise.all(sources.instructions.map(name => readProjectFile(projectRoot, name)));
  const instructions = instructionBodies.join('\n\n');
  const backlog = taskSource.kind === 'backlog' ? loaded.taskText : '';
  const context = [
    '# Project instructions', instructions.trim() || 'No extra project instruction file is configured. Preserve the existing project conventions.',
    '# Task source', `Keep the active task, agreed approach, and progress in ${taskSource.path}. Preserve the existing project backlog and other planning files.`,
    '# Active task', active?.body ?? 'No active task. Do not start the next main task automatically.',
  ].join('\n\n');
  return {
    root: projectRoot, instructions, backlog, active, sections, tasks, context, taskSource, sources,
    taskText: loaded.taskText,
    backlogHash: createHash('sha256').update(backlog).digest('hex'),
  };
}
