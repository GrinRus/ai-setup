import test from 'node:test';
import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attachProject, loadProjectContext } from '../src/project.mjs';
import { listProjectTasks, saveProjectTask } from '../src/task-store.mjs';

const backlog = (current = '', later = '') => `# Backlog\n\n## Сейчас\n\n${current}\n\n## Далее\n\n${later}\n\n## Идеи\n\nKeep this independent note.\n\n## Готово\n`;

async function temporary(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-setup-task-store-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function board(t) {
  const root = await temporary(t);
  await attachProject(root, { apply: true });
  return root;
}

test('a chat draft gets its own card, then activates and finishes without selecting another task', async t => {
  const root = await board(t);
  const first = await listProjectTasks(root);
  const draft = await saveProjectTask(root, { title: 'Add a filter', body: 'Результат: filter the list.', expectedRevision: first.revision });
  assert.equal(draft.id, 'TASK-001');
  assert.equal(draft.section, 'Далее');
  assert.equal(draft.activeTaskId, null);
  assert.equal(draft.path, 'backlog/tasks/TASK-001.md');
  assert.notEqual(draft.revision, first.revision);
  assert.match(await readFile(path.join(root, draft.path), 'utf8'), /^# TASK-001 — Add a filter\n/u);
  const active = await saveProjectTask(root, { id: draft.id, section: 'Сейчас', expectedRevision: draft.revision });
  assert.equal(active.activeTaskId, draft.id);
  assert.match(active.activeTask.body, /Результат: filter/u);
  const later = await saveProjectTask(root, { title: 'Save the filter', expectedRevision: active.revision });
  assert.equal(later.id, 'TASK-002');
  assert.equal(later.activeTaskId, draft.id);
  const done = await saveProjectTask(root, { id: draft.id, section: 'Готово', expectedRevision: later.revision });
  assert.equal(done.activeTaskId, null);
  assert.equal(done.tasks.find(task => task.id === 'TASK-002').section, 'Далее');
  assert.equal((await loadProjectContext(root)).active, null);
});

test('root board activation, progress and completion preserve neighboring cards and operator changes', async t => {
  const root = await temporary(t);
  const index = path.join(root, 'BACKLOG.md');
  const sibling = path.join(root, 'tasks/ops-3.md');
  await mkdir(path.join(root, 'tasks'));
  await writeFile(index, backlog('', '- [PAY-42 — Кэш](tasks/PAY-42.md)\n- [ops-3 — Релиз](tasks/ops-3.md)'));
  await writeFile(path.join(root, 'tasks/PAY-42.md'), '# PAY-42 — Кэш\n\nСохранить API.\n');
  await writeFile(sibling, '# ops-3 — Релиз\n\nОтложить.\n');
  await attachProject(root, { apply: true });
  const active = await saveProjectTask(root, { id: 'pay-42', section: 'Сейчас' });
  assert.equal(active.activeTaskId, 'PAY-42');
  await assert.rejects(saveProjectTask(root, { title: 'Второй проект', section: 'Сейчас' }), { code: 'MULTIPLE_ACTIVE_TASKS' });
  const progress = await saveProjectTask(root, { id: active.id, expectedRevision: active.revision, journal: 'Прогресс:\n> Проверено.' });
  const changed = '# ops-3 — Релиз\n\nПеренести на март.\n';
  await writeFile(sibling, changed);
  await assert.rejects(saveProjectTask(root, { id: active.id, section: 'Готово', expectedRevision: progress.revision }), { code: 'TASK_REVISION_CHANGED' });
  const latest = await listProjectTasks(root);
  const done = await saveProjectTask(root, { id: active.id, section: 'Готово', expectedRevision: latest.revision });
  assert.equal(done.activeTaskId, null);
  assert.deepEqual(done.tasks.map(task => [task.id, task.section]), [['ops-3', 'Далее'], ['PAY-42', 'Готово']]);
  assert.equal(await readFile(sibling, 'utf8'), changed);
  assert.match(await readFile(index, 'utf8'), /Keep this independent note\./u);
  assert.match(await readFile(path.join(root, active.path), 'utf8'), /Сохранить API\.[\s\S]*Проверено\./u);
});

test('task updates preserve other cards and index notes; stale edits fail before admission', async t => {
  const root = await board(t);
  const first = await saveProjectTask(root, { id: 'APP-1', title: 'Current', section: 'Сейчас', body: 'Готово, когда: old criterion.' });
  await saveProjectTask(root, { id: 'APP-2', title: 'Later', body: 'Keep my detail.' });
  await saveProjectTask(root, { id: 'APP-3', title: 'Last in queue' });
  const index = path.join(root, 'backlog/README.md');
  await writeFile(index, (await readFile(index, 'utf8')).replace('## Идеи', '## Идеи\n\nAn independent handwritten note.'));
  let called = false;
  await assert.rejects(saveProjectTask(root, { id: first.id, body: 'Stale content', expectedRevision: first.revision }, {
    beforeWrite: async () => { called = true; },
  }), { code: 'TASK_REVISION_CHANGED' });
  assert.equal(called, false);
  const snapshot = await listProjectTasks(root);
  const next = await saveProjectTask(root, { id: first.id, title: 'Current improved', body: 'Готово, когда: new criterion.', expectedRevision: snapshot.revision });
  assert.equal(next.tasks.find(task => task.id === 'APP-2').title, 'Later');
  assert.match(await readFile(path.join(root, 'backlog/tasks/APP-2.md'), 'utf8'), /Keep my detail/u);
  assert.match(await readFile(index, 'utf8'), /independent handwritten note/u);
  assert.match(next.activeTask.body, /new criterion/u);
  const updatedQueue = await saveProjectTask(root, { id: 'APP-2', body: 'Refined detail.', expectedRevision: next.revision });
  assert.deepEqual(updatedQueue.tasks.filter(task => task.section === 'Далее').map(task => task.id), ['APP-2', 'APP-3']);
});

test('beforeWrite runs under the lock after validation and before active pointer publication', async t => {
  const root = await board(t);
  const draft = await saveProjectTask(root, { title: 'Feature' });
  let transition;
  const active = await saveProjectTask(root, { id: draft.id, section: 'Сейчас', expectedRevision: draft.revision }, {
    beforeWrite: async details => {
      transition = details;
      assert.equal((await listProjectTasks(root)).activeTaskId, null);
      await assert.rejects(saveProjectTask(root, { title: 'Concurrent change' }), { code: 'TASK_STORE_BUSY' });
    },
  });
  assert.equal(transition.previousActiveTaskId, null);
  assert.equal(transition.nextActiveTaskId, draft.id);
  assert.equal(transition.revision, draft.revision);
  assert.equal(active.activeTaskId, draft.id);
  assert.deepEqual(await readdir(path.join(root, '.agent-flow')), []);
});

test('another active task is rejected before the ownership callback and orphan cards are not overwritten', async t => {
  const root = await board(t);
  await saveProjectTask(root, { id: 'APP-1', title: 'Current', section: 'Сейчас' });
  let called = false;
  await assert.rejects(saveProjectTask(root, { id: 'APP-2', title: 'Other', section: 'Сейчас' }, {
    beforeWrite: async () => { called = true; },
  }), { code: 'MULTIPLE_ACTIVE_TASKS' });
  assert.equal(called, false);
  await writeFile(path.join(root, 'backlog/tasks/APP-2.md'), '# APP-2 — Orphan\nKeep this recovery evidence.\n');
  await assert.rejects(saveProjectTask(root, { id: 'APP-2', title: 'Replacement' }), { code: 'ORPHAN_TASK_CARD' });
  assert.match(await readFile(path.join(root, 'backlog/tasks/APP-2.md'), 'utf8'), /recovery evidence/u);
});

test('operator edits during admission produce explicit uncertainty and preserve the operator bytes', async t => {
  const root = await board(t);
  const draft = await saveProjectTask(root, { title: 'Feature' });
  const card = path.join(root, draft.path);
  await assert.rejects(saveProjectTask(root, { id: draft.id, section: 'Сейчас', expectedRevision: draft.revision }, {
    beforeWrite: async () => { await writeFile(card, '# TASK-001 — Feature\n\nOperator changed the approach.\n'); },
  }), error => error.code === 'TASK_WRITE_UNCERTAIN' && error.causeCode === 'TASK_REVISION_CHANGED');
  assert.match(await readFile(card, 'utf8'), /Operator changed/u);
  assert.equal((await listProjectTasks(root)).activeTaskId, null);
});

test('uncertain ownership callbacks are never disguised as a safely rejected task write', async t => {
  const root = await board(t);
  await assert.rejects(saveProjectTask(root, { title: 'Feature', section: 'Сейчас' }, {
    beforeWrite: async () => { const error = new Error('Claim response was lost'); error.code = 'CLAIM_UNCERTAIN'; throw error; },
  }), error => error.code === 'TASK_WRITE_UNCERTAIN' && error.causeCode === 'CLAIM_UNCERTAIN');
  assert.deepEqual((await listProjectTasks(root)).tasks, []);
});

test('task writes reject traversal, symlink directories, symlink files, hard links and metadata aliases', async t => {
  for (const id of ['../APP-1', '/APP-1', 'APP-1/../../README']) {
    const root = await board(t);
    await assert.rejects(saveProjectTask(root, { id, title: 'Unsafe' }), { code: 'INVALID_TASK_UPDATE' });
  }
  for (const kind of ['directory', 'file', 'hardlink', 'metadata']) {
    const root = await board(t);
    const outside = await temporary(t);
    if (kind === 'directory') {
      await symlink(outside, path.join(root, 'backlog/tasks'));
      await assert.rejects(saveProjectTask(root, { title: 'Unsafe' }), { code: 'UNSAFE_PROJECT_PATH' });
      assert.deepEqual(await readdir(outside), []);
    } else if (kind === 'hardlink') {
      await link(path.join(root, 'backlog/README.md'), path.join(root, 'alias.md'));
      await assert.rejects(saveProjectTask(root, { title: 'Unsafe' }), { code: 'UNSAFE_PROJECT_PATH' });
    } else {
      await mkdir(path.join(root, 'backlog/tasks'));
      const target = kind === 'metadata' ? path.join(root, '.git') : outside;
      if (kind === 'metadata') await mkdir(target);
      await writeFile(path.join(target, 'target.md'), '# TASK-001 — Existing\n');
      await symlink(path.join(target, 'target.md'), path.join(root, 'backlog/tasks/TASK-001.md'));
      await assert.rejects(saveProjectTask(root, { title: 'Unsafe' }), { code: 'UNSAFE_PROJECT_PATH' });
      assert.equal(await readFile(path.join(target, 'target.md'), 'utf8'), '# TASK-001 — Existing\n');
    }
  }
});

test('the lock cannot escape through a preexisting runtime symlink', async t => {
  const root = await board(t);
  const outside = await temporary(t);
  await symlink(outside, path.join(root, '.agent-flow'));
  await assert.rejects(saveProjectTask(root, { title: 'Unsafe' }), { code: 'UNSAFE_PROJECT_PATH' });
  assert.deepEqual(await readdir(outside), []);
});

test('legacy backlog tasks remain editable without changing unrelated sections or installing a board', async t => {
  const root = await temporary(t);
  await writeFile(path.join(root, 'BACKLOG.md'), backlog('### APP-1 — Current\n\nOld body.', '- APP-2 — Future task'));
  await attachProject(root, { apply: true });
  const before = await listProjectTasks(root);
  const update = await saveProjectTask(root, { id: 'APP-1', body: 'New body.\n\nПрогресс:\n- Updated.', expectedRevision: before.revision });
  assert.equal(update.activeTaskId, 'APP-1');
  assert.match(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), /- APP-2 — Future task/u);
  const done = await saveProjectTask(root, { id: 'APP-1', section: 'Готово', expectedRevision: update.revision });
  assert.equal(done.activeTaskId, null);
  assert.match(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), /Keep this independent note/u);
  const activated = await saveProjectTask(root, { id: 'APP-2', section: 'Сейчас', expectedRevision: done.revision });
  assert.equal(activated.activeTaskId, 'APP-2');
  assert.equal(activated.tasks.filter(task => task.id === 'APP-2').length, 1);
  assert.equal(activated.activeTask.body.trim(), '### APP-2 — Future task');
  assert.equal(done.taskSource.kind, 'backlog');
  assert.ok(!(await readdir(root)).includes('backlog'));
});

test('existing single-card projects support drafts, activation, completion and preserved history', async t => {
  const root = await temporary(t);
  await mkdir(path.join(root, '.ai-setup'));
  await writeFile(path.join(root, '.ai-setup/TASK.md'), '# Текущая задача\n');
  await attachProject(root, { apply: true });
  const draft = await saveProjectTask(root, { title: 'First idea', section: 'Идеи', body: 'Discuss first.' });
  assert.equal(draft.taskSource.kind, 'file');
  assert.equal(draft.activeTaskId, null);
  assert.equal(draft.tasks[0].section, 'Идеи');
  const active = await saveProjectTask(root, { id: draft.id, section: 'Сейчас', expectedRevision: draft.revision });
  assert.equal(active.activeTaskId, draft.id);
  await assert.rejects(saveProjectTask(root, { title: 'Another idea' }), { code: 'TASK_CARD_BUSY' });
  const done = await saveProjectTask(root, { id: draft.id, section: 'Готово', expectedRevision: active.revision });
  assert.equal(done.activeTaskId, null);
  const next = await saveProjectTask(root, { title: 'Second idea', expectedRevision: done.revision });
  assert.equal(next.id, 'TASK-002');
  assert.equal(next.activeTaskId, null);
  assert.match(await readFile(path.join(root, '.ai-setup/TASK.history/TASK-001.md'), 'utf8'), /First idea/u);
  const third = await saveProjectTask(root, { title: 'Third idea', expectedRevision: next.revision });
  assert.equal(third.id, 'TASK-003');
  assert.match(await readFile(path.join(root, '.ai-setup/TASK.history/TASK-002.md'), 'utf8'), /Second idea/u);
});

test('ordinary card headings are nested safely inside a legacy backlog task', async t => {
  const root = await temporary(t);
  await writeFile(path.join(root, 'BACKLOG.md'), backlog());
  await attachProject(root, { apply: true });
  const saved = await saveProjectTask(root, {
    id: 'APP-1', title: 'Feature', section: 'Сейчас',
    body: '## Result\nUseful behavior.\n\n## Acceptance\nObservable check.\n\n```md\n## Keep this example\n```',
  });
  assert.match(saved.activeTask.body, /##### Result\nUseful behavior/u);
  assert.match(saved.activeTask.body, /##### Acceptance\nObservable check/u);
  assert.match(saved.activeTask.body, /```md\n## Keep this example\n```/u);
  await assert.rejects(saveProjectTask(root, { id: 'APP-2', title: 'Draft', body: '- APP-3 — Another implicit task' }), { code: 'INVALID_TASK_UPDATE' });
});

test('task body cannot inject a second task and draft updates cannot erase an active sibling', async t => {
  const root = await board(t);
  await assert.rejects(saveProjectTask(root, { title: 'First', body: '# OTHER-1 — Hidden task' }), { code: 'MULTIPLE_ACTIVE_TASKS' });
  const current = await saveProjectTask(root, { title: 'Current', section: 'Сейчас' });
  const later = await saveProjectTask(root, { title: 'Later' });
  const update = await saveProjectTask(root, { id: later.id, title: 'Later improved', body: 'New details.', expectedRevision: later.revision });
  assert.equal(update.activeTaskId, current.id);
  assert.match(update.activeTask.body, /Current/u);
});

test('journal-only updates preserve card preambles and headers, including single-file completion', async t => {
  for (const mode of ['file', 'board', 'backlog']) {
    const root = await temporary(t);
    const card = '<!-- Existing project convention -->\n\n# APP-1 — Feature\n\nГотово, когда: useful.\n\n';
    let taskPath;
    if (mode === 'file') {
      await mkdir(path.join(root, '.ai-setup'));
      taskPath = '.ai-setup/TASK.md';
      await writeFile(path.join(root, taskPath), card);
      await attachProject(root, { apply: true });
    } else if (mode === 'board') {
      await attachProject(root, { apply: true });
      taskPath = 'backlog/tasks/APP-1.md';
      await saveProjectTask(root, { id: 'APP-1', title: 'Feature', section: 'Сейчас' });
      await writeFile(path.join(root, taskPath), card);
    } else {
      taskPath = 'BACKLOG.md';
      await writeFile(path.join(root, taskPath), backlog('### APP-1 — Feature\n\nГотово, когда: useful.'));
      await attachProject(root, { apply: true });
    }
    const before = await listProjectTasks(root);
    const originalBody = before.activeTask.body;
    const updated = await saveProjectTask(root, { id: 'APP-1', journal: 'Прогресс:\n> Checked the implementation.\n> ## This stays quoted.', expectedRevision: before.revision });
    assert.ok(updated.activeTask.body.startsWith(originalBody));
    assert.match(updated.activeTask.body, /Прогресс:\n> Checked the implementation/u);
    if (mode !== 'backlog') assert.ok((await readFile(path.join(root, taskPath), 'utf8')).startsWith(card));
    if (mode === 'file') {
      const beforeDone = await readFile(path.join(root, taskPath), 'utf8');
      const done = await saveProjectTask(root, { id: 'APP-1', section: 'Готово', expectedRevision: updated.revision });
      assert.equal(done.activeTaskId, null);
      assert.equal(await readFile(path.join(root, taskPath), 'utf8'), `<!-- ai-setup-task-status: done -->\n\n${beforeDone}`);
    }
  }
});

test('journal updates cannot replace criteria, introduce unquoted instructions, or append inside an open fence', async t => {
  const root = await board(t);
  const active = await saveProjectTask(root, { id: 'APP-1', title: 'Feature', section: 'Сейчас' });
  const updates = [
    { journal: 'Прогресс:\n> Checked.', body: 'Replace criteria.' },
    { journal: 'Прогресс:\n> Checked.', title: 'New title' },
    { journal: 'Прогресс:\nГотово, когда: changed.' },
    { journal: 'Прогресс:\n> Checked.\n\n## New criteria' },
    { id: 'MISSING-1', journal: 'Прогресс:\n> Checked.' },
  ];
  for (const update of updates) await assert.rejects(saveProjectTask(root, { id: 'APP-1', ...update }), { code: 'INVALID_TASK_UPDATE' });
  assert.equal((await listProjectTasks(root)).revision, active.revision);
  await writeFile(path.join(root, active.path), '# APP-1 — Feature\n\n```md\nUnclosed example.');
  await assert.rejects(saveProjectTask(root, { id: 'APP-1', journal: 'Прогресс:\n> Checked.' }), { code: 'INVALID_TASK_UPDATE' });
});

test('criteria edits retain the journal once in every task format, including repeated full-body updates', async t => {
  for (const mode of ['board', 'backlog', 'file']) {
    const root = await temporary(t);
    if (mode === 'backlog') await writeFile(path.join(root, 'BACKLOG.md'), backlog());
    if (mode === 'file') {
      await mkdir(path.join(root, '.ai-setup'));
      await writeFile(path.join(root, '.ai-setup/TASK.md'), '# Текущая задача\n');
    }
    await attachProject(root, { apply: true });
    const first = 'Прогресс:\n> Первое ревью.\n> Подход: цитата.';
    const second = 'Прогресс:\n> Вторая проверка.';
    const task = await saveProjectTask(root, { title: 'Feature', section: 'Сейчас', body: 'Old criteria.' });
    const { id } = task;
    const saved = await saveProjectTask(root, { id, journal: first, expectedRevision: task.revision });
    const latest = await saveProjectTask(root, { id, journal: second, expectedRevision: saved.revision });
    await assert.rejects(saveProjectTask(root, { id, body: 'Stale.', expectedRevision: saved.revision }), { code: 'TASK_REVISION_CHANGED' });
    const edited = await saveProjectTask(root, { id, body: 'New criteria.', expectedRevision: latest.revision });
    assert.ok(edited.activeTask.body.endsWith(`New criteria.\n\n${first}\n\n${second}`));
    assert.doesNotMatch(edited.activeTask.body, /Old criteria/u);
    const complete = `Revised criteria.\n\n${first}\n\n${second}`;
    const repeated = await saveProjectTask(root, { id, body: complete, expectedRevision: edited.revision });
    assert.equal(repeated.activeTask.body, edited.activeTask.body.replace('New criteria.', 'Revised criteria.'));
    const third = 'Прогресс:\n> Третья проверка.';
    const partial = await saveProjectTask(root, { id, body: `Final.\n\n${second}\n\n${third}`, expectedRevision: repeated.revision });
    assert.equal(partial.activeTask.body, edited.activeTask.body.replace('New criteria.', 'Final.') + '\n\n' + third);
  }
});

test('journal preservation follows the same fences and contract boundaries as verification', async t => {
  const root = await board(t);
  const first = '#### Прогресс:\n- Existing work.\n\n~~~log\n## Logs\nAcceptance criteria: example\n~~~';
  const second = 'Прогресс:\nAnother observation.';
  const original = await saveProjectTask(root, {
    title: 'Feature', section: 'Сейчас',
    body: ['```md\nПрогресс:\nFake progress.\n```', first, 'Acceptance criteria: outdated.', second, '## Later\nOld criterion.'].join('\n\n'),
  });
  const { id } = original;
  await assert.rejects(saveProjectTask(root, { id, body: 'New.\n\n~~~md', expectedRevision: original.revision }), { code: 'INVALID_TASK_UPDATE' });
  const criteria = 'Готово, когда: revised.\n\n```md\nПрогресс:\nThis remains an example.\n```';
  const revised = await saveProjectTask(root, { id, body: criteria, expectedRevision: original.revision });
  assert.equal(revised.activeTask.body, `# ${id} — Feature\n\n${criteria}\n\n${first}\n\n${second}`);
});
