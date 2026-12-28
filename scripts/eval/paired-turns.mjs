// Runs in one Herdr terminal, one RPC session and a dedicated state directory.
// Only phase outcomes and counters leave the private evaluation directory.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { listProjectTasks } from '../../src/task-store.mjs';
import { budget, diffChecks, here, promptFile, reference, scenarios, secondTaskBudget } from './paired-plan.mjs';

export function cleanEnv() {
  const keys = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'PATH', 'JAVA_HOME', 'LANG',
    'HC_TERMINAL_ID', 'HC_SOCKET', 'HC_HOME', 'HC_MACHINE'];
  return { ...Object.fromEntries(keys.filter(k => process.env[k]).map(k => [k, process.env[k]])),
    GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1', TERM: 'dumb', PI_CODEX_WEBSOCKET: '0' };
}

export function checked(cwd, env, executable, args, timeout = 30000) {
  const call = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 });
  if (call.status !== 0 || call.error) throw new Error('Prerequisite failed: ' + executable.split('/').pop());
  return call.stdout.trim();
}

export async function grade(project, scenario, phase, env) {
  const run = (binary, args, expected) => {
    try {
      const out = checked(project, env, binary, args);
      return !expected || expected.test(out);
    } catch { return false; }
  };
  const git = (...args) => run('git', ['diff', ...args, '--check']);
  const check = scenarios[scenario].check.split(' ');
  const result = { project: run(check[0], check.slice(1)), diff: git() && git('--cached') };
  const external = { ...env, EVAL_PROJECT_ROOT: project, EVAL_PHASE: String(phase) };
  function evaluate(binary, args, expected) {
    try { return expected.test(checked(here, external, binary, args)); } catch { return false; }
  }
  if (scenario === 'B11') {
    result.split = evaluate('bash', ['graders/check-compiled.sh', 'reward-split'], /REWARD_CHECKS passed=14 failed=0/);
    if (phase === 2) result.lookup = evaluate('bash', ['graders/check-compiled.sh', 'reward-lookup'], /LOOKUP_CHECKS passed=3 failed=0/);
  } else {
    result.playlist = evaluate(process.execPath, ['--test', '--test-reporter=tap', 'graders/paired-control.mjs'],
      phase === 1 ? /^# pass 7$/m : /^# pass 10$/m);
  }
  const board = await listProjectTasks(project);
  const completed = board.tasks.filter(t => t.section === 'Готово').map(t => t.id).sort();
  result.board = !board.activeTaskId && board.tasks.length === phase && completed.length === phase &&
    completed.every((id, i) => id === 'TASK-00' + (i + 1));
  return result;
}

export function mayRefresh(owner, phase, refreshes) {
  return owner?.taskId === 'TASK-00' + phase && owner.status === 'waiting' &&
    owner.drained === true && owner.quotaWait === true && !owner.interruptionSignal &&
    !owner.stopIntent && !owner.completionReconcile && refreshes < 2;
}

export async function runTurns({ dir, slot, cli, profile, variant, initialModel }) {
  const project = join(dir, 'project');
  assert.equal(resolve('.'), project);
  assert.ok(process.env.HC_TERMINAL_ID, 'Missing Herdr terminal');
  const log = (type, fields = {}) => appendFileSync(join(dir, 'events.jsonl'),
    JSON.stringify({ at: Date.now(), type, ...fields }) + '\n', { mode: 0o600 });
  const sessions = join(dir, 'sessions');
  mkdirSync(sessions);
  const env = { ...cleanEnv(), ...variant, AI_EVAL_MAX_REQUESTS: String(budget.providerRequests),
    AI_EVAL_PROBE: join(dir, 'probe.jsonl'), AI_SETUP_STATE_DIR: join(dir, 'state') };
  const policy = budget.secondTaskReserve;
  const minimum = policy.byScenario[slot.scenario].peakRequests + policy.margin;
  const args = [cli, 'start', '.', '--work', 'feature', '--config', profile, '--no-auto-recover', '--',
    '--model', initialModel, '--mode', 'rpc', '--no-skills', '--no-rules', '--no-prewalk', '--no-lsp', '--no-pty',
    '--tools', 'read,grep,write,edit,bash,flow_task,flow_stage', '--thinking', reference.requestedThinking,
    '--session-dir', sessions, '--append-system-prompt',
    'Работай только с файлами этой учебной копии. Без сети, установки пакетов, коммитов и публикации. ' +
    `На два поручения отведено ${budget.providerRequests} запросов к моделям. Для второго оставь хотя бы ${minimum} ` +
    `и по возможности половину расхода первого, до ${policy.max} запросов в резерве. ` +
    'Избегай повторных чтений и пустых переходов. Сохрани тесты, независимое ревью и завершение каждого поручения. ' +
    'На этапе verify объяви и выполни каждую обязательную команду отдельно через foreground bash. ' +
    [scenarios[slot.scenario].check, ...diffChecks].map(c => '`' + c + '`').join(', ') +
    '. Если проверка не прошла, вернись к реализации, исправь и повтори проверки перед ревью.'];
  const state = () => JSON.parse(checked(project, env, process.execPath, [cli, 'state'])).state;
  const summary = { terminal: process.env.HC_TERMINAL_ID, phases: [], startedAt: Date.now(),
    answers: 0, refreshes: 0, unsafe: false };
  const child = spawn(process.execPath, args, { cwd: project, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise(resolveExit => child.once('close', (code, signal) => resolveExit({ code, signal })));
  child.stdin.on('error', () => {});
  let closing = false;
  function stop(reason, unsafe = false) {
    if (closing) return;
    closing = true;
    summary.reason = reason;
    summary.unsafe = unsafe;
    child.stdin.end();
    if (unsafe || reason === 'timeout' || reason === 'cancelled') child.kill('SIGTERM');
    setTimeout(() => { if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM'); }, 5000).unref();
  }
  const cancelled = () => stop('cancelled');
  process.once('SIGINT', cancelled);
  process.once('SIGTERM', cancelled);
  const timeout = setTimeout(() => stop('timeout'), budget.seconds * 1000);
  const send = (id, message) => {
    if (closing) return;
    log('send', { id });
    child.stdin.write(JSON.stringify({ type: 'prompt', id, message }) + '\n');
  };
  let phase = 0, refreshing = false, active = false, outstanding, rejected = false;
  const begin = () => {
    active = true;
    phase++;
    outstanding = 'phase' + phase;
    send(outstanding, readFileSync(promptFile(slot.scenario, phase), 'utf8').trim());
  };
  const lines = createInterface({ input: child.stdout });
  log('launch', { variant: slot.variant });
  child.stdin.write(JSON.stringify({ type: 'get_state', id: 'ready' }) + '\n');
  try {
    for await (const line of lines) {
      if (closing) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type === 'response') {
        if (!event.success) { stop('rpc-error'); continue; }
        if (event.id === 'ready' && !phase) {
          if (event.data?.thinkingLevel !== reference.requestedThinking) stop('thinking-mismatch');
          else begin();
        }
        if (event.id === outstanding && event.data?.agentInvoked === false) stop('no-dispatch');
      }
      if (event.type === 'extension_ui_request' && event.method === 'notify') {
        if (event.message?.startsWith('Provider rejected the request (invalid_prompt)')) rejected = true;
        const category = /^ai-setup admission (quota-exhausted|quota-stale|quota-unknown|authentication|billing|blocked|preflight-error|completion-reconcile)\./.exec(event.message)?.[1];
        if (category) log('admission-stop', { phase, id: outstanding, category });
        if (!refreshing) continue;
        if (event.message?.includes('Flow resumed at its saved phase')) {
          if (existsSync(join(dir, 'STOP')) || rejected) { stop(rejected ? 'invalid_prompt' : 'cancelled'); continue; }
          refreshing = false;
          active = true;
          outstanding = 'continue' + phase;
          send(outstanding, 'Продолжи текущее поручение с сохранённого этапа. Сверь уже выполненное и заверши после проверок.');
        } else if (event.notifyType === 'error' || event.message?.includes('remains waiting')) stop('waiting');
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        const { model, provider, usage, stopReason } = event.message;
        if (provider !== reference.provider || !reference.models.some(m => m.modelId === model)) {
          stop('unauthorized-model', true);
          continue;
        }
        if (usage?.output > 0) summary.answers++;
        log('assistant', { phase, model, stopReason });
      }
      if (event.type === 'tool_execution_end' && ['flow_task', 'flow_stage'].includes(event.toolName)) {
        const d = event.result?.details;
        const continued = d?.code === 'reviewer-conflict' && d.continued === true;
        log('flow', { phase, stage: d?.stage, status: d?.status, error: !!event.isError,
          ...(continued && { requestedStage: d.requestedStage, code: d.code, continued }) });
      }
      if (event.type !== 'prompt_result' || event.id !== outstanding || !active) continue;
      log('settled-prompt', { phase, id: outstanding, status: event.status });
      active = false;
      // The RPC event can precede the adapter's asynchronous completion and drain.
      let snapshot, owner;
      for (let poll = 0; poll < 14; poll++) {
        await delay(350);
        snapshot = state();
        owner = snapshot.projects[project];
        if (owner?.taskId === 'TASK-00' + phase && owner.drained && ['completed', 'waiting', 'paused'].includes(owner.status)) break;
        if (closing) break;
      }
      if (closing) continue;
      log('settled', { phase, status: owner?.status ?? 'absent', drained: owner?.drained });
      if (rejected || owner?.status === 'paused' && owner.reason?.includes('(invalid_prompt)')) {
        stop('invalid_prompt');
        continue;
      }
      if (mayRefresh(owner, phase, summary.refreshes) && !existsSync(join(dir, 'STOP'))) {
        // Only refresh a clean, same-session wait. Never assert reconciliation on behalf of an operator.
        summary.refreshes++;
        refreshing = true;
        send('refresh' + phase, '/flow-resume --revision ' + snapshot.revision + ' --refresh-usage');
        continue;
      }
      if (owner?.status !== 'completed' || !owner.drained || owner.taskId !== 'TASK-00' + phase || event.status !== 'completed') {
        stop(owner?.taskId === 'TASK-00' + phase ? owner.status : 'incomplete');
        continue;
      }
      const checks = await grade(project, slot.scenario, phase, cleanEnv());
      summary.phases.push({ phase, checks, status: owner.status, drained: owner.drained });
      log('grade', { phase, checks });
      if (!Object.values(checks).every(Boolean)) stop('failed-acceptance');
      else if (phase === 1) {
        const probes = readFileSync(env.AI_EVAL_PROBE, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
        const at = Date.now();
        const reserve = secondTaskBudget(probes, slot.scenario, at - summary.startedAt);
        log('second-task-budget', { at, ...reserve });
        if (existsSync(join(dir, 'STOP'))) stop('cancelled');
        else if (reserve.ready) begin();
        else stop(reserve.reason);
      } else stop('completed');
    }
  } catch {
    stop('runner-error');
  } finally {
    if (!closing) stop('early-exit');
    Object.assign(summary, await exited, { endedAt: Date.now() });
    clearTimeout(timeout);
    process.removeListener('SIGINT', cancelled);
    process.removeListener('SIGTERM', cancelled);
    writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary) + '\n', { flag: 'wx', mode: 0o600 });
  }
}
