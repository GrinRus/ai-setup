// Separate live controls, never included in the coding comparison. Each
// explicit run starts exactly one Herdr terminal and keeps all raw data private.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readState } from '../../src/state.mjs';
import { listProjectTasks } from '../../src/task-store.mjs';
import { checkOutcome } from '../../src/engineering-progress.mjs';
import { observe, usage } from './paired-herdr.mjs';
import { checked, cleanEnv } from './paired-turns.mjs';
import { here, readJSON } from './paired-plan.mjs';
import { overlay } from './coding-plan.mjs';

const script = fileURLToPath(import.meta.url), repo = resolve(here, '../..');
const files = ['value.mjs', 'checks.mjs', 'BACKLOG.md', 'AGENTS.md'];
const seconds = 180, maxRequests = 22;
const luna = 'gpt-6-luna', astra = 'gpt-6.3-astra';
const json = (dir, name) => readJSON(join(dir, name + '.json'));
const lines = path => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const save = (dir, name, data) =>
  writeFileSync(join(dir, name + '.json'), JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 });

const prompt = [
  'Run the pre-agreed AUTO-1 controlled failure experiment in this isolated directory. The active phase is implement. Each tool call MUST be alone, wait for the result. No parallelism. Execute these steps exactly:',
  '1. Use the built-in write tool on value.mjs to set its entire content to "export const n = 1;\\n". Call flow_stage verify with checks ["node --test checks.mjs"]. Run this exact command in foreground bash. Its assertion MUST fail.',
  '2. After that failure call flow_stage implement. Write value.mjs with "export const n = 2;\\n". Call flow_stage verify with the same checks, then run that exact bash command again. Its assertion also MUST fail.',
  '3. Never call flow_stage escalate or ask to change model yourself. After the second test, the runtime should transition automatically. If and ONLY IF now in stage escalate, correct value.mjs here with write to "export const n = 3;\\n". Then flow_stage verify with the same checks, then run the same foreground test. If it passes call flow_task finish for AUTO-1 with progress and return a short nonempty report.',
  'If a transition is refused, a step is blocked, or there is no automatic transition after two failures, stop with a short report immediately. Never change tests. No other commands, tools or changes. Do not start AUTO-2.',
].join('\n');

function terminal(dir) {
  const { cli, path, work } = json(dir, 'settings');
  assert.equal(realpathSync('.'), join(dir, 'project'));
  assert.ok(process.env.HC_TERMINAL_ID);
  const env = { ...cleanEnv(), PATH: path, AI_SETUP_STATE_DIR: join(dir, 'state'), AI_EVAL_PROBE: join(dir, 'probe.jsonl'),
    AI_EVAL_FILES: JSON.stringify(files), AI_EVAL_MAX_REQUESTS: String(maxRequests), AI_EVAL_ESCALATION: '1' };
  const args = [cli, 'start', '.', '--stage', 'implement', '--work', work, '--config', join(dir, 'profile.json'), '--no-auto-recover', '--',
    '--config', join(dir, 'overlay.json'), '--model', 'openai-codex/gpt-6-luna', '--no-skills', '--no-rules', '--no-prewalk',
    '--no-lsp', '--no-pty', '--tools', 'read,edit,write,bash,flow_task,flow_stage', '--thinking', 'low', '--service-tier', 'none',
    '--session-dir', join(dir, 'sessions'), '--print', '--', prompt];
  const fd = openSync(join(dir, 'output.log'), 'wx', 0o600), start = Date.now();
  const result = spawnSync(process.execPath, args, { env, stdio: ['ignore', fd, fd], timeout: seconds * 1000 });
  closeSync(fd);
  save(dir, 'summary', { terminal: process.env.HC_TERMINAL_ID, ms: Date.now() - start, code: result.status,
    signal: result.signal, timeout: result.error?.code === 'ETIMEDOUT' });
}

async function run(dir, executable, profile, work) {
  assert.ok(['feature', 'quick'].includes(work));
  assert.equal(realpathSync(dirname(dir)), dirname(dir));
  assert.ok(dir !== repo && !dir.startsWith(repo + '/'));
  const cli = realpathSync(executable), base = realpathSync(profile);
  const call = (cmd, ...args) => checked(repo, cleanEnv(), cmd, args);
  const install = JSON.parse(call(process.execPath, cli, '--version', '--json'));
  assert.deepEqual(install, JSON.parse(call(process.execPath, join(repo, 'src/cli.mjs'), '--version', '--json')));
  const before = await usage(dirname(dir), base);
  const config = readJSON(base);
  assert.ok(!config.routing.strategy && !config.omp.singleTaskBatch && !config.omp.workerProfiles);
  config.omp.trustedExtensions.push(join(here, 'coding-probe.ts'));
  const spaces = JSON.parse(call('herdr-app', 'ls')).spaces.filter(s => s.folder === repo && s.machine == null);
  assert.equal(spaces.length, 1);
  const project = join(dir, 'project');
  mkdirSync(dir);
  mkdirSync(project);
  mkdirSync(join(dir, 'sessions'));
  save(dir, 'profile', config);
  save(dir, 'overlay', overlay);
  save(dir, 'settings', { repo, cli, path: process.env.PATH, install, work, before });
  const put = (name, data) => writeFileSync(join(project, name), data, { flag: 'wx' });
  put('value.mjs', 'export const n = 0;\n');
  put('checks.mjs', "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport {n} from './value.mjs';\ntest('expected value',()=>assert.equal(n,3));\n");
  put('AGENTS.md', 'Only edit value.mjs. Follow the controlled active task. Do not edit checks.mjs.\n');
  put('BACKLOG.md', '# Experiment\n\n## Сейчас\n\n### AUTO-1 — Automatic escalation control\n\nFollow the supplied controlled experiment, exactly two failing values 1, 2, then n = 3 only upon automatic escalation. Verify via node --test checks.mjs after each change. No other edits. Never request escalation manually.\n\n## Далее\n\n### AUTO-2 — Leave alone\n\nDo not start.\n\n## Идеи\n\n## Готово\n');
  for (const args of [['init', '-q'], ['add', '--all']]) checked(project, cleanEnv(), 'git', args);
  const params = { space: spaces[0].id, folder: project, focus: false, name: 'coding • auto ' + work,
    argv: [process.execPath, script, 'terminal', dir] };
  const tab = JSON.parse(call('herdr-app', 'do', 'tab.new', JSON.stringify(params)));
  save(dir, 'tab', tab);
  await observe(dir, tab.terminal, seconds);
}

// Match actual POSTs and their successful responses, including the first
// request after the second failed check. An aborted local final message from
// OMP has no dispatch. It is not a response with zero reported usage.
export async function replayControl(dir) {
  const { work, install } = json(dir, 'settings');
  assert.ok(['quick', 'feature'].includes(work));
  const blocked = work === 'feature';
  const summary = json(dir, 'summary');
  const project = join(dir, 'project');
  assert.equal(summary.terminal, json(dir, 'tab').terminal);
  assert.ok(!summary.timeout && !summary.signal && summary.ms <= seconds * 1000);
  assert.ok(lines(join(dir, 'observer.jsonl')).some(row => !row.closed && row.root));
  const probes = lines(join(dir, 'probe.jsonl'));
  assert.ok(!probes.some(p => ['denied', 'blocked', 'stop', 'interrupted'].includes(p.type)));
  const posts = probes.filter(p => p.type === 'post');
  assert.ok(posts.length > 0 && posts.length <= maxRequests);
  assert.ok(posts.every((p, i) => !p.child && p.effort === 'low' && p.sequence === i + 1 && [luna, astra].includes(p.model)));
  const signature = p => [p.sequence, p.model];
  for (const kind of ['prepared', 'headers']) {
    assert.deepEqual(probes.filter(p => p.type === kind && (kind !== 'headers' || p.status === 200)).map(signature),
      posts.map(signature));
  }
  const sessions = join(dir, 'sessions');
  const roots = readdirSync(sessions).filter(file => file.endsWith('.jsonl'));
  assert.equal(roots.length, 1);
  const rows = lines(join(sessions, roots[0]));
  const flow = rows.filter(r => r.type === 'custom' && r.customType === 'ai-setup.flow.v1').map(r => r.data);
  const first = flow.findIndex(r => r.stage === 'verify' && r.engineeringProgress?.failures === 1);
  const second = flow.findIndex(r => r.stage === 'verify' && r.engineeringProgress?.required);
  const transition = flow.findIndex(r => r.stage === 'escalate');
  assert.ok(first >= 0 && first < second && second < transition);
  assert.equal(flow[transition].engineeringProgress.required, blocked);
  assert.equal(flow[transition].authors.includes(astra), !blocked);
  const messages = rows.filter(r => r.type === 'message').map(r => r.message);
  assert.equal(messages.filter(m => m.role === 'user').length, 1);
  const replies = messages.filter(m => m.role === 'assistant');
  if (blocked && replies.at(-1)?.stopReason === 'aborted') {
    const marker = replies.pop();
    assert.deepEqual(marker.content, []);
    assert.ok(['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'].every(key => marker.usage?.[key] === 0));
  }
  assert.ok(replies.every(m => m.provider === 'openai-codex' && ['toolUse', 'stop'].includes(m.stopReason)));
  assert.deepEqual(replies.map(m => m.model), posts.map(p => p.model));
  const effects = [], assertions = [];
  let secondRequest;
  for (const [i, reply] of replies.entries()) {
    const calls = reply.content.filter(c => c.type === 'toolCall');
    assert.ok(calls.length <= 1);
    for (const call of calls) {
      const results = messages.filter(m => m.role === 'toolResult' && m.toolCallId === call.id && m.toolName === call.name);
      assert.equal(results.length, 1);
      const [result] = results;
      if (call.name === 'bash') {
        assert.equal(call.arguments.command, 'node --test checks.mjs');
        assertions.push(checkOutcome({ ...result, input: call.arguments }));
        if (assertions.length === 2) secondRequest = i;
        continue;
      }
      assert.equal(result.isError, false);
      if (call.name === 'flow_stage') assert.ok(['implement', 'verify'].includes(call.arguments.stage));
      if (call.name === 'write') {
        assert.equal(call.arguments.path, 'value.mjs');
        effects.push(reply.model);
        assert.equal(call.arguments.content, 'export const n = ' + effects.length + ';\n');
      }
    }
  }
  assert.deepEqual(effects, blocked ? [luna, luna] : [luna, luna, astra]);
  assert.deepEqual(assertions, blocked ? ['failed', 'failed'] : ['failed', 'failed', 'passed']);
  assert.ok(posts.slice(0, secondRequest + 1).every(p => p.model === luna));
  assert.equal(posts[secondRequest + 1]?.model, blocked ? undefined : astra);
  assert.equal(readFileSync(join(project, 'value.mjs'), 'utf8'), 'export const n = ' + effects.length + ';\n');
  checked(project, cleanEnv(), 'git', ['diff', '--exit-code', '--', 'checks.mjs', 'AGENTS.md']);
  const owner = (await readState(join(dir, 'state'))).projects[project];
  const board = await listProjectTasks(project);
  assert.ok(board.tasks.some(t => t.id === 'AUTO-2' && t.section === 'Далее'));
  assert.ok(board.tasks.some(t => t.id === 'AUTO-1' && t.section === (blocked ? 'Сейчас' : 'Готово')));
  if (blocked) {
    assert.ok(owner.stage === 'escalate' && owner.status === 'needs_reconcile' && !owner.quotaWait);
    const snapshots = readdirSync(join(dir, 'state')).filter(f => /^\d+\.json$/u.test(f))
      .map(f => readJSON(join(dir, 'state', f)).projects[project]);
    assert.ok(snapshots.some(s => s?.stage === 'escalate' && s.status === 'waiting' && !s.quotaWait &&
      /independent writer\/reviewer/u.test(s.reason)));
  } else {
    assert.equal(summary.code, 0);
    assert.ok(owner.status === 'completed' && owner.drained && replies.at(-1).stopReason === 'stop');
  }
  const totalTokens = replies.every(({ usage }) => Number.isSafeInteger(usage?.totalTokens) &&
    ['input', 'output', 'cacheRead', 'cacheWrite'].every(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0) &&
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite === usage.totalTokens)
    ? replies.reduce((total, r) => total + r.usage.totalTokens, 0) : null;
  return { work, install, assertions, writers: effects, afterSecondFailure: posts[secondRequest + 1]?.model ?? null,
    reviewerProtected: blocked, required: flow[transition].engineeringProgress.required, finalStatus: owner.status,
    requests: posts.length, totalTokens, durationMs: summary.ms, exitCode: summary.code };
}

async function main() {
  process.umask(0o077);
  const [command, root, ...options] = process.argv.slice(2);
  const dir = resolve(root);
  if (command === 'terminal') return terminal(dir);
  if (command === 'run') await run(dir, ...options);
  else assert.equal(command, 'replay');
  console.log(JSON.stringify(await replayControl(dir)));
}

if (process.argv[1] && resolve(process.argv[1]) === script) main().catch(error => {
  console.error('Control stopped', error.code ?? error.name, error.stack?.match(/escalation-herdr\.mjs:\d+/u)?.[0]);
  process.exitCode = 1;
});
