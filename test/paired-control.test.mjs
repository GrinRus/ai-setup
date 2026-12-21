import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { attachProject } from '../src/project.mjs';
import { listProjectTasks, saveProjectTask } from '../src/task-store.mjs';

const fixture = fileURLToPath(new URL('../scripts/eval/fixtures/paired-control/', import.meta.url));
const grader = fileURLToPath(new URL('../scripts/eval/graders/paired-control.mjs', import.meta.url));
const legacy = `export function listTracks(tracks) {
  return tracks.map(({ id, title }) => ({ id, title }));
}
`;
const implementation = `export function buildPlaylist(tracks, maxSeconds) {
  const items = [];
  let totalSeconds = 0;
  for (const track of tracks) {
    if (track.enabled && track.seconds <= maxSeconds - totalSeconds) {
      items.push(track);
      totalSeconds += track.seconds;
    }
  }
  return { items, totalSeconds };
}
`;
const lookup = `export function titleForId(tracks, id) {
  const found = tracks.find(track => track.id === id);
  return found === undefined ? null : found.title;
}
`;

async function project(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'paired-control-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await cp(fixture, root, { recursive: true });
  return root;
}

function childEnv() {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runProject(root) {
  return spawnSync(process.execPath, ['--test', '--test-reporter=tap'], {
    cwd: root, encoding: 'utf8', timeout: 15000, env: childEnv(),
  });
}

function runGrader(root, phase) {
  return spawnSync(process.execPath, ['--test', '--test-reporter=tap', grader], {
    cwd: root,
    env: { ...childEnv(), EVAL_PHASE: phase, EVAL_PROJECT_ROOT: root },
    encoding: 'utf8',
    timeout: 15000,
  });
}

function passed(result, count) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`# pass ${count}(?:\\n|\\r\\n)`));
  assert.match(result.stdout, /# fail 0(?:\n|\r\n)/u);
}

function failed(result) {
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /# fail [1-9]/u);
}

test('the clean project has passing legacy checks and an empty two-task backlog', async t => {
  const root = await project(t);
  passed(runProject(root), 3);
  const attached = await attachProject(root, { apply: true, requiredChecks: ['node --test'] });
  assert.deepEqual(attached.taskSource, { kind: 'backlog', path: 'BACKLOG.md' });
  const board = await listProjectTasks(root);
  assert.equal(board.activeTaskId, null);
  assert.deepEqual(board.tasks, []);
  const first = await saveProjectTask(root, { title: 'Плейлист', section: 'Сейчас', expectedRevision: board.revision });
  assert.equal(first.id, 'TASK-001');
  const firstDone = await saveProjectTask(root, { id: first.id, section: 'Готово', expectedRevision: first.revision });
  const second = await saveProjectTask(root, { title: 'Поиск названия', section: 'Сейчас', expectedRevision: firstDone.revision });
  assert.equal(second.id, 'TASK-002');
  assert.notEqual(first.id, second.id);
  const secondDone = await saveProjectTask(root, { id: second.id, section: 'Готово', expectedRevision: second.revision });
  assert.equal(secondDone.activeTaskId, null);
  assert.deepEqual(secondDone.tasks.map(task => [task.id, task.section]), [
    ['TASK-001', 'Готово'], ['TASK-002', 'Готово'],
  ]);
});

test('the first phase grades the first requirement and accepts an already implemented second one', async t => {
  const root = await project(t);
  const target = path.join(root, 'src/playlist.mjs');
  failed(runGrader(root, '1'));
  await writeFile(target, legacy + implementation);
  passed(runGrader(root, '1'), 7);
  failed(runGrader(root, '2'));
  await writeFile(target, legacy + implementation + lookup);
  passed(runGrader(root, '1'), 7);
  passed(runGrader(root, '2'), 10);
  passed(runProject(root), 3);
});

test('the independent grader rejects defects in both requirements and the existing API', async t => {
  const root = await project(t);
  const target = path.join(root, 'src/playlist.mjs');
  const stopAtLarge = implementation.replace(
    'if (track.enabled && track.seconds <= maxSeconds - totalSeconds) {',
    'if (track.enabled && track.seconds > maxSeconds - totalSeconds) break;\n    if (track.enabled && track.seconds <= maxSeconds - totalSeconds) {'
  );
  assert.notEqual(stopAtLarge, implementation);
  await writeFile(target, legacy + stopAtLarge + lookup);
  failed(runGrader(root, '1'));
  failed(runGrader(root, '2'));
  const insensitive = lookup.replace('track.id === id', 'track.id.trim().toLowerCase() === id.trim().toLowerCase()');
  assert.notEqual(insensitive, lookup);
  await writeFile(target, legacy + implementation + insensitive);
  passed(runGrader(root, '1'), 7);
  failed(runGrader(root, '2'));
  const changedLegacy = legacy.replace('tracks.map(', 'tracks.slice().reverse().map(');
  assert.notEqual(changedLegacy, legacy);
  await writeFile(target, changedLegacy + implementation + lookup);
  failed(runGrader(root, '1'));
  failed(runGrader(root, '2'));
});

test('requests describe the behavior without leaking grader material or a model instruction', async () => {
  const first = await readFile(new URL('../scripts/eval/fixtures/requests/paired-control-1.txt', import.meta.url), 'utf8');
  const second = await readFile(new URL('../scripts/eval/fixtures/requests/paired-control-2.txt', import.meta.url), 'utf8');
  assert.match(first, /buildPlaylist/u);
  assert.match(second, /titleForId/u);
  assert.doesNotMatch(first + second, /EVAL_|grader|код решения|профил|модел/u);
});
