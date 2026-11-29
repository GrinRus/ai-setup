import { createHash } from 'node:crypto';
import { readFile, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const BACKLOG_SECTIONS = ['Сейчас', 'Далее', 'Идеи', 'Готово'];
const templateDirectory = new URL('../templates/project/', import.meta.url);
const taskPattern = /^([A-Za-z][A-Za-z0-9_-]*-\d+)\s+[—–-]\s+(.+?)\s*$/u;

function fail(message, code = 'INVALID_BACKLOG') {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function readProjectFile(root, name) {
  const file = path.join(root, name);
  const resolved = await realpath(file);
  if (!inside(root, resolved)) fail(`${name} points outside the project.`, 'UNSAFE_PROJECT_PATH');
  return readFile(file, 'utf8');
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
    const fenceStart = line.match(/^ {0,3}(`{3,}|~{3,})/u);
    if (fence) {
      if (fenceStart && fenceStart[1][0] === fence.character && fenceStart[1].length >= fence.length && /^(?:`+|~+)$/u.test(line.trim())) fence = null;
      continue;
    }
    if (fenceStart) {
      fence = { character: fenceStart[1][0], length: fenceStart[1].length };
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

/** Load instructions and the complete active item; the entire backlog remains available to callers. */
export async function loadProjectContext(root) {
  const projectRoot = await realpath(root);
  const [instructions, backlog] = await Promise.all([
    readProjectFile(projectRoot, 'AGENTS.md'),
    readProjectFile(projectRoot, 'BACKLOG.md'),
  ]);
  const { active, sections, tasks } = parseBacklog(backlog);
  const context = [
    '# Project instructions', instructions.trim(),
    '# Active task', active?.body ?? 'No active task. Do not start the next main task automatically.',
  ].join('\n\n');
  return {
    root: projectRoot, instructions, backlog, active, sections, tasks, context,
    backlogHash: createHash('sha256').update(backlog).digest('hex'),
  };
}
