import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { collectBuildFiles, inspectBuild } from '../src/build-info.mjs';

// Exercise the installed package, not a symlink to this source checkout.
// npm operates only on a local tarball and an isolated temporary prefix.
const exec = promisify(execFile);
const source = fileURLToPath(new URL('../', import.meta.url));
const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ai-setup-package-')));
const prefix = path.join(temporary, 'prefix');
const project = path.join(temporary, 'existing-project');
const env = { ...process.env, XDG_CONFIG_HOME: path.join(temporary, 'config'), AI_SETUP_CONFIG: '' };
const call = (command, args, cwd = project) => exec(command, args, { cwd, env, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });

try {
  await mkdir(project);
  const packed = JSON.parse((await call('npm', ['pack', '--json', '--pack-destination', temporary], source)).stdout)[0];
  const files = packed.files.map(file => file.path);
  assert.deepEqual([...files].sort(), [...await collectBuildFiles(source)].sort(),
    'Build identity covers exactly the package payload');
  const sourceBuild = await inspectBuild(source);
  assert.equal(sourceBuild.version, packed.version);
  for (const required of ['src/cli.mjs', 'extensions/omp/index.ts', 'config/upstream.json', 'templates/project/AGENTS.md',
    'skills/ai-setup/SKILL.md', 'docs/architecture.svg', 'docs/configuration.md', 'docs/model-policy.md',
    'src/work-planning.mjs', 'src/task-store.mjs']) assert.ok(files.includes(required), `Package includes ${required}`);
  assert.ok(files.every(file => !/^(?:AGENTS\.md$|BACKLOG\.md$|\.github\/|test\/|scripts\/|docs\/development\/)/u.test(file)), 'Maintainer-only files are not installed');
  await call('npm', ['install', '--global', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', path.join(temporary, packed.filename)]);
  const binary = path.join(prefix, 'bin', 'ai-setup');
  const run = async args => (await call(binary, args)).stdout;
  const json = async args => JSON.parse(await run(args));
  const version = (await run(['--version'])).trim();
  assert.equal(version, `ai-setup/${packed.version}`);
  const installedBuild = await json(['--version', '--json']);
  assert.deepEqual(installedBuild, sourceBuild, 'Source and installed tarball have the same build identity');
  assert.match(installedBuild.build.digest, /^[0-9a-f]{64}$/u);
  assert.deepEqual(await json(['version', '--json']), installedBuild);
  const installedReadme = path.join(path.dirname(path.dirname(await realpath(binary))), 'README.md');
  const originalReadme = await readFile(installedReadme);
  await writeFile(installedReadme, Buffer.concat([originalReadme, Buffer.from('\nTemporary build identity test.\n')]));
  const modifiedBuild = await json(['--version', '--json']);
  assert.equal(modifiedBuild.version, installedBuild.version);
  assert.notEqual(modifiedBuild.build.digest, installedBuild.build.digest, 'Changed package content changes the identity');
  await writeFile(installedReadme, originalReadme);
  assert.deepEqual(await json(['--version', '--json']), installedBuild);
  const setup = await json(['setup']);
  assert.equal(setup.profile.action, 'created');
  assert.equal(setup.profile.path, path.join(env.XDG_CONFIG_HOME, 'ai-setup', 'profile.json'));
  assert.equal((await stat(setup.profile.path)).mode & 0o777, 0o600);
  assert.equal((await json(['setup'])).profile.action, 'preserved');
  const planned = await json(['plan', '--work', 'quick']);
  assert.equal(planned.assessment.type, 'routine');
  assert.equal(planned.stages.implement.minTier, 'economy');
  assert.equal(planned.stages.implement.status, 'blocked', 'An empty installed profile does not invent model availability');

  const rules = '# Existing team rules\n\nKeep the project conventions.\n';
  const backlog = '# Existing roadmap\n\n- Keep our own backlog format.\n';
  await call('git', ['init', '-q', project], temporary);
  await writeFile(path.join(project, 'AGENTS.md'), rules);
  await writeFile(path.join(project, 'BACKLOG.md'), backlog);
  const attach = ['attach', '--require-check', 'git diff --check'];
  assert.equal((await json(attach)).mode, 'preview');
  assert.equal((await json([...attach, '--apply'])).mode, 'apply');
  assert.deepEqual((await json(['attach'])).requiredChecks, ['git diff --check']);
  assert.match(await run(['context']), /git diff --check/);
  assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), rules);
  assert.equal(await readFile(path.join(project, 'BACKLOG.md'), 'utf8'), backlog);
  assert.equal((await json(['connect', '--dry-run'])).inferenceAllowed, false);
  const guidePath = (await run(['guide', '--path'])).trim();
  assert.ok(guidePath.startsWith(`${prefix}${path.sep}`), 'Guide is resolved from the installed package');
  const guide = await run(['guide']);
  assert.equal(guide, await readFile(guidePath, 'utf8'));
  assert.match(guide, /--require-check/);

  await writeFile(setup.profile.path, JSON.stringify({ schemaVersion: 1, models: [{
    id: 'fixture/strong', provider: 'fixture', modelId: 'strong', accountId: 'fixture-account',
    poolId: 'fixture-pool', physicalModel: 'fixture-model', tier: 'strong', capabilities: ['code', 'tools'],
    billing: 'subscription', enabled: true,
  }] }));
  const discussion = await json(['start', '--dry-run']);
  assert.equal(discussion.status, 'launch_ready');
  assert.equal(discussion.workMode, 'intake');
  assert.equal(discussion.taskId, null);
  // Use the installed task store, just as flow_task does. The user need not
  // prepare a task card or know its path before opening the conversation.
  const { saveProjectTask, listProjectTasks } = await import(new URL('./task-store.mjs', pathToFileURL(await realpath(binary))).href);
  const snapshot = await listProjectTasks(project);
  const draft = await saveProjectTask(project, { id: 'PACK-1', title: 'Installed CLI smoke',
    body: 'Результат: source resources resolve from the installed package.\n\nГотово, когда: the local check passes.\n\nПодход согласован: verify the packed CLI without providers.\n\nПрогресс:\n- Проверяем установленную команду.',
    expectedRevision: snapshot.revision });
  assert.equal(draft.activeTaskId, null);
  await saveProjectTask(project, { id: draft.id, section: 'Сейчас', expectedRevision: draft.revision });
  await writeFile(path.join(project, 'feature.txt'), 'checked input\n');
  const context = await run(['context']);
  assert.match(context, /Existing team rules/u);
  assert.match(context, /PACK-1/u);
  const check = await json(['check', '--', process.execPath, '-e', 'require("node:assert/strict").equal(require("node:fs").readFileSync("feature.txt","utf8"),"checked input\\n")']);
  assert.equal(check.status, 'passed');
  assert.equal((await json(['verify', '--evidence', check.reportPath])).valid, true);

  const start = await json(['start', '--dry-run']);
  assert.equal(start.status, 'launch_ready');
  assert.equal(start.workMode, 'work');
  assert.equal(start.taskId, 'PACK-1');
  assert.ok(start.extension.startsWith(`${prefix}${path.sep}`), 'Policy is resolved from the installed package');
  assert.equal(env.HOME, process.env.HOME, 'The user HOME was not replaced');
  process.stdout.write(`${JSON.stringify({ status: 'passed', version, build: installedBuild.build, packageFiles: files.length,
    tested: ['installed executable', 'setup idempotency', 'attachment preview/apply', 'preserved project files',
      'diagnostic connect', 'portable guide', 'task-aware plan', 'discussion without a task', 'separate task cards', 'task context', 'check/verify', 'start dry run'], providerCalls: 0 })}\n`);
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
} finally {
  await rm(temporary, { recursive: true, force: true });
}
