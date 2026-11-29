import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { initProject, loadProjectContext, parseBacklog } from '../src/project.mjs';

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

test('loading refuses instructions that resolve outside the project', async t => {
  const root = await temporary(t);
  const outside = await temporary(t);
  await writeFile(path.join(outside, 'rules.md'), '# External');
  await symlink(path.join(outside, 'rules.md'), path.join(root, 'AGENTS.md'));
  await initProject(root);
  await assert.rejects(loadProjectContext(root), { code: 'UNSAFE_PROJECT_PATH' });
});
