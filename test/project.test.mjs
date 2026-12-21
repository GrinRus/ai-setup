import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { attachProject, initProject, loadProjectContext, loadTaskContext, parseBacklog, parseTaskBoard, parseTaskFile } from '../src/project.mjs';

const backlog = (current = '', later = '') => `# Backlog\n\n## Сейчас\n\n${current}\n\n## Далее\n\n${later}\n\n## Идеи\n\n## Готово\n`;

async function temporary(t) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-setup-project-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('initialization preserves existing instructions and is idempotent', async t => {
  const root = await temporary(t);
  const instructions = '# Existing project\n\nKeep our handwritten rules.\n';
  await writeFile(path.join(root, 'AGENTS.md'), instructions);
  assert.deepEqual(await initProject(root), { created: ['BACKLOG.md'], preserved: ['AGENTS.md'] });
  assert.equal(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), instructions);
  const firstBacklog = await readFile(path.join(root, 'BACKLOG.md'), 'utf8');
  assert.deepEqual(await initProject(root), { created: [], preserved: ['AGENTS.md', 'BACKLOG.md'] });
  assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), firstBacklog);
  assert.equal(parseBacklog(firstBacklog).active, null);
});

test('simultaneous initializations cannot overwrite a baseline file', async t => {
  const root = await temporary(t);
  const results = await Promise.all([initProject(root), initProject(root)]);
  for (const file of ['AGENTS.md', 'BACKLOG.md']) assert.equal(results.filter(result => result.created.includes(file)).length, 1);
});

test('active task includes the agreed approach and progress, future entries stay compact', async t => {
  const root = await temporary(t);
  await initProject(root);
  const active = '### DEV-01 — Add a feature\n\nРезультат: useful behavior.\n\nПодход: narrow change.\n\nПрогресс:\n- Next: verify.';
  await writeFile(path.join(root, 'BACKLOG.md'), backlog(active, '- DEV-02 — Next task'));
  const result = await loadProjectContext(root);
  assert.equal(result.active.id, 'DEV-01');
  assert.equal(result.active.body, active);
  assert.equal(result.sections['Далее'].tasks[0].id, 'DEV-02');
  assert.match(result.context, /Подход: narrow change/u);
  assert.match(result.context, /Прогресс:/u);
  assert.doesNotMatch(result.context, /Next task/u);
  assert.match(result.backlogHash, /^[a-f0-9]{64}$/u);
});

test('multiple current tasks and duplicate IDs fail explicitly', () => {
  assert.throws(() => parseBacklog(backlog('### DEV-01 — First\n\n### DEV-02 — Second')), { code: 'MULTIPLE_ACTIVE_TASKS' });
  assert.throws(() => parseBacklog(backlog('### DEV-01 — First', '- dev-01 — Duplicate')), /Duplicate task ID/u);
});

test('ambiguous active lists, duplicate sections and incomplete format are rejected', () => {
  assert.throws(() => parseBacklog(backlog('- DEV-01 — Unexpanded task')), { code: 'AMBIGUOUS_ACTIVE_TASK' });
  assert.throws(() => parseBacklog(`${backlog()}\n## Сейчас\n`), /Duplicate backlog section/u);
  assert.throws(() => parseBacklog('# Backlog\n\n## Сейчас\n'), /Missing backlog sections/u);
});

test('fenced examples do not become tasks or sections', () => {
  const source = backlog('### DEV-01 — Real task\n\n```md\n## Сейчас\n### DEV-02 — Example\n```');
  const parsed = parseBacklog(source);
  assert.equal(parsed.tasks.length, 1);
  assert.match(parsed.active.body, /DEV-02/u);
});

test('inline triple-backtick code cannot hide a second active task', () => {
  const tasks = '# DEV-01 — First task\n\n```inline code```\n\n# DEV-02 — Second task\n';
  assert.throws(() => parseTaskFile(tasks), { code: 'MULTIPLE_ACTIVE_TASKS' });
  const currentLast = '## Далее\n\n## Идеи\n\n## Готово\n\n## Сейчас\n\n';
  assert.throws(() => parseBacklog(`${currentLast}${tasks.replaceAll('# DEV-', '### DEV-')}`), { code: 'MULTIPLE_ACTIVE_TASKS' });
});

test('loading refuses instructions that resolve outside the project', async t => {
  const root = await temporary(t);
  const outside = await temporary(t);
  await writeFile(path.join(outside, 'rules.md'), '# External');
  await symlink(path.join(outside, 'rules.md'), path.join(root, 'AGENTS.md'));
  await initProject(root);
  await assert.rejects(loadProjectContext(root), { code: 'UNSAFE_PROJECT_PATH' });
});

test('attach preview is read-only and plans separate cards without rewriting an arbitrary existing backlog', async t => {
  const root = await temporary(t);
  const rules = '# Our existing rules\nUse our build pipeline.\n';
  const planning = '# Roadmap\n- Keep the current backlog format\n';
  await writeFile(path.join(root, 'AGENTS.md'), rules);
  await writeFile(path.join(root, 'BACKLOG.md'), planning);
  const plan = await attachProject(root);
  assert.equal(plan.mode, 'preview');
  assert.equal(plan.status, 'ready_to_attach');
  assert.deepEqual(plan.instructions, ['AGENTS.md']);
  assert.deepEqual(plan.taskSource, { kind: 'board', path: 'backlog/README.md' });
  assert.deepEqual(plan.planned.filter(file => file.action === 'create').map(file => file.path), ['backlog/README.md', '.ai-setup/project.json']);
  assert.deepEqual((await readdir(root)).sort(), ['AGENTS.md', 'BACKLOG.md']);
  assert.equal(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), rules);
  assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), planning);
});

test('attach apply preserves existing files, remains idempotent, and leaves the generated task inactive', async t => {
  const root = await temporary(t);
  const rules = '# Project rules\nKeep the deployment conventions.\n';
  const planning = '# Project TODO\n- Our release tasks\n';
  await writeFile(path.join(root, 'CLAUDE.md'), rules);
  await writeFile(path.join(root, 'BACKLOG.md'), planning);
  const first = await attachProject(root, { apply: true });
  assert.deepEqual(first.created, ['backlog/README.md', '.ai-setup/project.json']);
  assert.deepEqual(first.instructions, ['CLAUDE.md']);
  const saved = await readFile(path.join(root, '.ai-setup/project.json'), 'utf8');
  assert.deepEqual(JSON.parse(saved), { schemaVersion: 1, instructions: ['CLAUDE.md'], task: { kind: 'board', path: 'backlog/README.md' } });
  const context = await loadProjectContext(root);
  assert.equal(context.active, null);
  assert.match(context.context, /Keep the deployment conventions/u);
  assert.match(context.context, /backlog\/README\.md/u);
  const second = await attachProject(root, { apply: true });
  assert.equal(second.status, 'already_attached');
  assert.deepEqual(second.created, []);
  assert.equal(await readFile(path.join(root, '.ai-setup/project.json'), 'utf8'), saved);
  assert.equal(await readFile(path.join(root, 'CLAUDE.md'), 'utf8'), rules);
  assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), planning);
  await assert.rejects(access(path.join(root, 'AGENTS.md')), { code: 'ENOENT' });
  await assert.rejects(access(path.join(root, '.git')), { code: 'ENOENT' });
});

test('attach previews and pins exact checks once without executing them or guessing from instructions', async t => {
  const root = await temporary(t);
  const descriptor = path.join(root, '.ai-setup/project.json');
  const requiredChecks = ['bash check.sh', 'npm test -- --filter "a b"'];
  await writeFile(path.join(root, 'AGENTS.md'), 'Sometimes run npm run slow-tests.');
  await writeFile(path.join(root, 'check.sh'), 'touch was-executed\n');
  assert.deepEqual((await attachProject(root)).requiredChecks, []);
  assert.deepEqual((await attachProject(root, { requiredChecks })).requiredChecks, requiredChecks);
  await assert.rejects(access(descriptor), { code: 'ENOENT' });
  const applied = await attachProject(root, { apply: true, requiredChecks: [...requiredChecks, requiredChecks[0]] });
  assert.deepEqual(applied.requiredChecks, requiredChecks);
  const saved = await readFile(descriptor, 'utf8');
  assert.deepEqual(JSON.parse(saved).requiredChecks, requiredChecks);
  const loaded = await loadProjectContext(root);
  assert.deepEqual(loaded.requiredChecks, requiredChecks);
  assert.ok(loaded.context.includes(JSON.stringify(requiredChecks)));
  assert.deepEqual((await attachProject(root, { apply: true, requiredChecks: ['bash check.sh'] })).requiredChecks, requiredChecks);
  assert.deepEqual((await attachProject(root)).requiredChecks, requiredChecks);
  for (const apply of [false, true]) {
    await assert.rejects(attachProject(root, { apply, requiredChecks: ['other-check'] }), {
      code: 'PROJECT_CHECK_CONFLICT', message: /requiredChecks in \.ai-setup\/project\.json/u,
    });
  }
  assert.equal(await readFile(descriptor, 'utf8'), saved);
  await assert.rejects(access(path.join(root, 'was-executed')), { code: 'ENOENT' });
});

test('required checks participate in task revision while absent and empty checks are equivalent', async t => {
  const root = await temporary(t);
  await attachProject(root, { apply: true });
  const descriptor = path.join(root, '.ai-setup/project.json');
  const binding = JSON.parse(await readFile(descriptor, 'utf8'));
  const initial = await loadProjectContext(root);
  assert.deepEqual(initial.requiredChecks, []);
  await writeFile(descriptor, JSON.stringify({ ...binding, requiredChecks: [] }));
  const empty = await loadProjectContext(root);
  assert.deepEqual(empty.requiredChecks, []);
  assert.equal(empty.context, initial.context);
  assert.equal(empty.taskRevision, initial.taskRevision);
  await writeFile(descriptor, JSON.stringify({ ...binding, requiredChecks: ['npm test'] }));
  assert.notEqual((await loadProjectContext(root)).taskRevision, initial.taskRevision);
});

test('malformed required checks fail before attachment writes and when loading an existing descriptor', async t => {
  const root = await temporary(t);
  const invalid = [null, 'npm test', {}, [1], [null], [''], ['  '], ['npm test', 'x\ny'], ['x\r'], ['x\0y'], ['x\u2028y']];
  const error = { code: 'INVALID_PROJECT_CONFIG', message: /requiredChecks/u };
  for (const requiredChecks of invalid) await assert.rejects(attachProject(root, { apply: true, requiredChecks }), error);
  assert.deepEqual(await readdir(root), []);
  await attachProject(root, { apply: true });
  const descriptor = path.join(root, '.ai-setup/project.json');
  const binding = JSON.parse(await readFile(descriptor, 'utf8'));
  for (const requiredChecks of invalid) {
    await writeFile(descriptor, JSON.stringify({ ...binding, requiredChecks }));
    await assert.rejects(loadProjectContext(root), error);
  }
});

test('attach reuses a compatible backlog without adding a second task file or requiring AGENTS', async t => {
  const root = await temporary(t);
  const content = backlog('### APP-8 — Existing task\n\nПодход согласован: keep this plan.');
  await writeFile(path.join(root, 'BACKLOG.md'), content);
  const result = await attachProject(root, { apply: true });
  assert.deepEqual(result.taskSource, { kind: 'backlog', path: 'BACKLOG.md' });
  assert.deepEqual(result.created, ['.ai-setup/project.json']);
  const context = await loadProjectContext(root);
  assert.equal(context.active.id, 'APP-8');
  assert.equal(context.instructions, '');
  assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), content);
  await assert.rejects(access(path.join(root, '.ai-setup/TASK.md')), { code: 'ENOENT' });
  await assert.rejects(access(path.join(root, 'AGENTS.md')), { code: 'ENOENT' });
});

test('root task links select the existing board in preview and apply, including its active card', async t => {
  const root = await temporary(t);
  const index = backlog('- [PAY-42 — Кэш](tasks/PAY-42.md)', '- [ops-3 — Релиз](tasks/ops-3.md)');
  await mkdir(path.join(root, 'tasks'));
  await writeFile(path.join(root, 'BACKLOG.md'), index);
  await writeFile(path.join(root, 'tasks/PAY-42.md'), '# PAY-42 — Кэш\n\nСохранить API.\n');
  await writeFile(path.join(root, 'tasks/ops-3.md'), '# ops-3 — Релиз\n\nПрежний план.\n');
  const expected = { kind: 'board', path: 'BACKLOG.md' };
  const preview = await attachProject(root);
  assert.deepEqual(preview.taskSource, expected);
  assert.deepEqual(preview.planned.filter(file => file.action === 'create').map(file => file.path), ['.ai-setup/project.json']);
  assert.deepEqual((await readdir(root)).sort(), ['BACKLOG.md', 'tasks']);
  assert.deepEqual((await attachProject(root, { apply: true })).taskSource, expected);
  assert.equal((await attachProject(root)).status, 'already_attached');
  const loaded = await loadProjectContext(root);
  assert.equal(loaded.active.id, 'PAY-42');
  assert.match(loaded.context, /Сохранить API/u);
  assert.doesNotMatch(loaded.context, /Прежний план/u);
  assert.deepEqual((await loadTaskContext(root)).taskPaths.sort(), ['BACKLOG.md', 'tasks/PAY-42.md', 'tasks/ops-3.md']);
  assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), index);
});

test('ordinary planning links and fenced task-board examples leave the legacy source intact', async t => {
  const root = await temporary(t);
  const body = '### PAY-42 — Кэш\n\n- [Документация](docs/design.md)\n- [OPS-5 — Чек-лист](notes/release.md)\n\n~~~md\n- [X-1 — Пример](tasks/X-1.md)\n~~~';
  await writeFile(path.join(root, 'BACKLOG.md'), backlog(body, '- ops-3 — Релиз'));
  assert.deepEqual((await attachProject(root, { apply: true })).taskSource, { kind: 'backlog', path: 'BACKLOG.md' });
  assert.equal((await loadProjectContext(root)).active.body, body);
});

test('a freeform plan with a task link and only one recognized heading stays independent', async t => {
  const root = await temporary(t);
  const text = '# План\n## Идеи\n- [OPS-5 — Пример](tasks/OPS-5.md)\n~~~md\n## Сейчас\n## Далее\n## Готово\n~~~\n';
  await writeFile(path.join(root, 'BACKLOG.md'), text);
  for (const apply of [false, true]) {
    assert.deepEqual((await attachProject(root, { apply })).taskSource, { kind: 'board', path: 'backlog/README.md' });
    assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), text);
  }
});

test('mixed or broken root task boards are diagnosed before attachment writes a descriptor', async t => {
  for (const [current, later, diagnostic] of [
    ['- [PAY-42 — Кэш](tasks/PAY-42.md)', '', /tasks\/PAY-42\.md/u],
    ['- [PAY-42 — Кэш](tasks/OTHER-8.md)', '', /tasks\/PAY-42\.md/u],
    ['- [PAY-42](tasks/PAY-42.md)', '', /task board|task link/iu],
    ['- [PAY-42 — Кэш](tasks/PAY-42.md)', '- [ ] STORE-7 — Банк', /task board|task link/iu],
    ['- [PAY-42 — Кэш](tasks/PAY-42.md)', '\t- [ ] STORE-7 — Банк', /task board|task link/iu],
    ['\t- [PAY-42 — Кэш](tasks/PAY-42.md)', '- STORE-7 — Банк', /task board|task link/iu],
    ['### STORE-7 — Банк', '- [PAY-42 — Кэш](tasks/PAY-42.md)', /task board|task link/iu],
    ['### STORE-7 — Банк\n- store-7 — Дубль', '- [PAY-42 — Кэш](tasks/PAY-42.md)', /task board|task link/iu],
  ]) {
    const root = await temporary(t);
    const content = backlog(current, later);
    await writeFile(path.join(root, 'BACKLOG.md'), content);
    for (const apply of [false, true]) await assert.rejects(attachProject(root, { apply }), diagnostic);
    assert.deepEqual(await readdir(root), ['BACKLOG.md']);
    assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), content);
  }
});

test('a previous backlog binding cannot hide linked tasks and is never silently rewritten', async t => {
  const root = await temporary(t);
  const index = backlog('- [PAY-42 — Кэш](tasks/PAY-42.md)');
  const file = path.join(root, '.ai-setup/project.json');
  const config = { schemaVersion: 1, instructions: [], task: { kind: 'backlog', path: 'BACKLOG.md' } };
  await mkdir(path.join(root, '.ai-setup'));
  await mkdir(path.join(root, 'tasks'));
  await writeFile(path.join(root, 'BACKLOG.md'), index);
  await writeFile(path.join(root, 'tasks/PAY-42.md'), '# PAY-42 — Кэш\n');
  await writeFile(file, JSON.stringify(config));
  for (const operation of [() => attachProject(root), () => attachProject(root, { apply: true }), () => loadTaskContext(root)]) {
    await assert.rejects(operation(), /task\.kind.*board.*\.ai-setup\/project\.json/u);
  }
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(config));
  assert.equal(await readFile(path.join(root, 'BACKLOG.md'), 'utf8'), index);
  config.task.kind = 'board';
  await writeFile(file, JSON.stringify(config));
  assert.equal((await loadTaskContext(root)).active.id, 'PAY-42');
});

test('file-mode context reads one active card and explicitly configured rules without parsing an unrelated backlog', async t => {
  const root = await temporary(t);
  await writeFile(path.join(root, 'BACKLOG.md'), '# Unrelated existing planning\n');
  await mkdir(path.join(root, '.ai-setup'));
  await writeFile(path.join(root, '.ai-setup/TASK.md'), '# Текущая задача\n');
  await attachProject(root, { apply: true });
  const card = '# APP-2 — A small feature\n\nГотово, когда: observable result.\n\nПодход согласован: existing design.\n\nПрогресс:\n- Ready to check.';
  await writeFile(path.join(root, '.ai-setup/TASK.md'), card);
  const loaded = await loadProjectContext(root);
  assert.equal(loaded.active.id, 'APP-2');
  assert.equal(loaded.active.body, card);
  assert.deepEqual(loaded.taskSource, { kind: 'file', path: '.ai-setup/TASK.md' });
  assert.deepEqual(loaded.sources, { descriptor: '.ai-setup/project.json', instructions: [], task: loaded.taskSource });
  assert.doesNotMatch(loaded.context, /Unrelated existing planning/u);
  assert.throws(() => parseTaskFile(`${card}\n\n# APP-3 — Another task`), { code: 'MULTIPLE_ACTIVE_TASKS' });
});

test('an existing task card is preserved during attachment and concurrent attachment does not overwrite it', async t => {
  const root = await temporary(t);
  await mkdir(path.join(root, '.ai-setup'));
  const card = '# EXIST-1 — Existing selected task\n\nDo not rewrite this card.\n';
  await writeFile(path.join(root, '.ai-setup/TASK.md'), card);
  const attempts = await Promise.all([attachProject(root, { apply: true }), attachProject(root, { apply: true })]);
  assert.equal(attempts.filter(result => result.created.includes('.ai-setup/project.json')).length, 1);
  assert.equal(await readFile(path.join(root, '.ai-setup/TASK.md'), 'utf8'), card);
  assert.equal((await loadProjectContext(root)).active.id, 'EXIST-1');
});

test('parallel attaches publish one complete board and descriptor with no leftover files', async t => {
  const root = await temporary(t);
  const attempts = await Promise.all(Array.from({ length: 10 }, () => attachProject(root, { apply: true })));
  assert.deepEqual(attempts.flatMap(result => result.created).sort(), ['.ai-setup/project.json', 'backlog/README.md']);
  assert.deepEqual(await readdir(path.join(root, '.ai-setup')), ['project.json']);
  assert.deepEqual(await readdir(path.join(root, 'backlog')), ['README.md']);
  assert.equal((await loadProjectContext(root)).taskSource.path, 'backlog/README.md');
});

test('attach rejects an escaping integration directory before writing files, including in preview', async t => {
  const root = await temporary(t);
  const outside = await temporary(t);
  await symlink(outside, path.join(root, '.ai-setup'));
  await assert.rejects(attachProject(root), { code: 'UNSAFE_PROJECT_PATH' });
  await assert.rejects(attachProject(root, { apply: true }), { code: 'UNSAFE_PROJECT_PATH' });
  assert.deepEqual(await readdir(outside), []);
});

test('project bindings reject traversal, metadata paths, and escaping task or instruction links', async t => {
  const root = await temporary(t);
  const outside = await temporary(t);
  await attachProject(root, { apply: true });
  const descriptor = path.join(root, '.ai-setup/project.json');
  const configure = taskPath => writeFile(descriptor, JSON.stringify({ schemaVersion: 1, instructions: [], task: { kind: 'file', path: taskPath } }));
  for (const invalid of ['../outside.md', '/absolute.md', '.git/config', '.GIT/config', '.ai-setup/../TASK.md', '.agent-flow/task.md', '.AGENT-FLOW/task.md']) {
    await configure(invalid);
    await assert.rejects(loadProjectContext(root), { code: 'INVALID_PROJECT_CONFIG' });
  }
  await writeFile(path.join(outside, 'task.md'), '# OUT-1 — External task');
  await symlink(path.join(outside, 'task.md'), path.join(root, 'external.md'));
  await configure('external.md');
  await assert.rejects(loadProjectContext(root), { code: 'UNSAFE_PROJECT_PATH' });
  await writeFile(descriptor, JSON.stringify({ schemaVersion: 1, instructions: ['external.md'], task: { kind: 'file', path: '.ai-setup/TASK.md' } }));
  await writeFile(path.join(root, '.ai-setup/TASK.md'), '# Текущая задача\n');
  await assert.rejects(loadProjectContext(root), { code: 'UNSAFE_PROJECT_PATH' });
});

test('a task board loads separate cards and keeps only the active card in coordinator context', async t => {
  const root = await temporary(t);
  await attachProject(root, { apply: true });
  await mkdir(path.join(root, 'backlog/tasks'));
  await writeFile(path.join(root, 'backlog/README.md'), backlog('- [APP-1 — Current](tasks/APP-1.md)', '- [APP-2 — Later](tasks/APP-2.md)'));
  await writeFile(path.join(root, 'backlog/tasks/APP-1.md'), '# APP-1 — Current\n\nРезультат: useful.\n\nПрогресс:\n- Investigating.\n');
  await writeFile(path.join(root, 'backlog/tasks/APP-2.md'), '# APP-2 — Later\n\nFuture details.\n');
  const context = await loadProjectContext(root);
  assert.equal(context.active.id, 'APP-1');
  assert.match(context.context, /Investigating/u);
  assert.match(context.context, /progress in backlog\/tasks\/APP-1\.md/u);
  assert.match(context.context, /backlog\/README\.md is only the task index/u);
  assert.doesNotMatch(context.context, /Future details/u);
  assert.match(context.taskRevision, /^[a-f0-9]{64}$/u);
  const source = await loadTaskContext(root);
  assert.equal(source.canonicalTaskPath, 'backlog/tasks/APP-1.md');
  assert.deepEqual(source.taskPaths.sort(), ['backlog/README.md', 'backlog/tasks/APP-1.md', 'backlog/tasks/APP-2.md']);
});

test('task board rejects ambiguous active tasks, unsafe links, duplicates, and mismatched cards', async t => {
  assert.throws(() => parseTaskBoard(backlog('- [APP-1 — First](tasks/APP-1.md)\n- [APP-2 — Second](tasks/APP-2.md)')), { code: 'MULTIPLE_ACTIVE_TASKS' });
  assert.throws(() => parseTaskBoard(backlog('- [APP-1 — First](tasks/APP-1.md)', '- [app-1 — Duplicate](tasks/app-1.md)')), /Duplicate task ID/u);
  for (const reference of ['../external.md', 'https://example.com/task.md', 'tasks/%2e%2e/APP-1.md', 'tasks/OTHER-1.md']) {
    assert.throws(() => parseTaskBoard(backlog(`- [APP-1 — Task](${reference})`)), { code: 'UNSAFE_PROJECT_PATH' });
  }
  const root = await temporary(t);
  await attachProject(root, { apply: true });
  await mkdir(path.join(root, 'backlog/tasks'));
  await writeFile(path.join(root, 'backlog/README.md'), backlog('- [APP-1 — Current](tasks/APP-1.md)'));
  await writeFile(path.join(root, 'backlog/tasks/APP-1.md'), '# OTHER-1 — Current\n');
  await assert.rejects(loadProjectContext(root), { code: 'INVALID_TASK_BOARD' });
});

test('single-card draft and done markers do not pretend to be an active coding task', () => {
  const card = '# APP-1 — Draft\n\nDiscuss first.\n';
  assert.equal(parseTaskFile(card).active.id, 'APP-1');
  assert.equal(parseTaskFile(`<!-- ai-setup-task-status: draft; section: Идеи -->\n\n${card}`).active, null);
  assert.equal(parseTaskFile(`<!-- ai-setup-task-status: draft; section: Идеи -->\n\n${card}`).tasks[0].section, 'Идеи');
  assert.equal(parseTaskFile(`<!-- ai-setup-task-status: done -->\n\n${card}`).tasks[0].section, 'Готово');
  assert.throws(() => parseTaskFile(`<!-- ai-setup-task-status: maybe -->\n\n${card}`), { code: 'INVALID_TASK_FILE' });
});

test('an existing incompatible board is preserved while attachment selects a free managed location', async t => {
  const root = await temporary(t);
  await mkdir(path.join(root, 'backlog'));
  const original = '# Our planning\n\nUse our existing workflow.\n';
  await writeFile(path.join(root, 'backlog/README.md'), original);
  const preview = await attachProject(root);
  assert.deepEqual(preview.taskSource, { kind: 'board', path: '.ai-setup/backlog/README.md' });
  assert.ok(preview.planned.some(file => file.path === 'backlog/README.md' && file.action === 'preserve'));
  assert.deepEqual(await readdir(root), ['backlog']);
  const attached = await attachProject(root, { apply: true });
  assert.deepEqual(attached.taskSource, preview.taskSource);
  assert.equal(await readFile(path.join(root, 'backlog/README.md'), 'utf8'), original);
  assert.equal((await loadProjectContext(root)).active, null);
});

test('attachment rejects aliases into Git metadata and does not create files through internal directory links', async t => {
  for (const target of ['.git', '.GIT', 'existing-notes']) {
    const root = await temporary(t);
    await mkdir(path.join(root, target));
    await symlink(path.join(root, target), path.join(root, 'backlog'));
    for (const apply of [false, true]) await assert.rejects(attachProject(root, { apply }), { code: 'UNSAFE_PROJECT_PATH' });
    assert.deepEqual(await readdir(path.join(root, target)), []);
  }
});
