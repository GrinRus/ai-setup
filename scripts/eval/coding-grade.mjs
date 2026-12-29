// Run acceptance outside OMP, after its terminal exits. Regrade the same
// private workspaces if an evaluator is fixed, without replaying the models.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { readInspectedState, readState } from '../../src/state.mjs';
import { inspectQueue } from '../../src/dispatch.mjs';
import { listProjectTasks } from '../../src/task-store.mjs';
import { checked, cleanEnv } from './paired-turns.mjs';
import { digest, fingerprint, readJSON, reference } from './paired-plan.mjs';
import { budget, files, fixture, grader, overlay, codingSuite, profileFor, prompt } from './coding-plan.mjs';
import { codingHistory } from './coding-history.mjs';

const rows = path => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
const text = (path, name) => readFileSync(join(path, name), 'utf8');
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};

function suite(cwd, path, external = false) {
  const env = cleanEnv();
  if (external) env.EVAL_PROJECT_ROOT = cwd;
  const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path],
    { cwd, env, timeout: 20000, encoding: 'utf8' });
  const count = key => Number(result.stdout?.match(new RegExp('^# ' + key + ' (\\d+)$', 'm'))?.[1] ?? -1);
  const passed = count('pass'), total = count('tests');
  return { passed, total, ok: result.status === 0 && passed === total && total > 0 && !result.error };
}

export function checkWorkspace(project, item) {
  const expected = files(item).sort();
  // flow_task creates its lock directory. Only an empty, ordinary directory is harmless.
  const sourceFiles = () => readdirSync(project).filter(name => {
    if (name === '.git') return false;
    const path = join(project, name);
    return name !== '.agent-flow' || !lstatSync(path).isDirectory() || readdirSync(path).length !== 0;
  });
  const ordinary = existsSync(project) && equal(sourceFiles().sort(), expected) &&
    expected.every(name => lstatSync(join(project, name)).isFile());
  if (!ordinary) return { scope: false, ok: false };
  const initial = fixture(item.id);
  const scope = text(project, 'AGENTS.md') === text(initial, 'AGENTS.md');
  const changed = item.modules.every(name => text(project, name) !== text(initial, name));
  const prefix = text(project, 'checks.mjs').startsWith(text(initial, 'checks.mjs'));
  const before = fingerprint(project);
  const tests = suite(project, 'checks.mjs');
  const external = suite(project, grader(item.id), true);
  const stable = fingerprint(project) === before;
  const ok = scope && changed && prefix && stable && tests.ok && tests.passed >= item.existing + 2 && external.ok && external.total === 8;
  return { scope: scope && stable, changed, prefix, tests, external, ok };
}

// A repeated successful identical file call or identical recorded change
// is a stop. A correction to the same file with a different patch is not.
export function effectEvidence(dir, item, history) {
  const sessions = join(dir, 'sessions'), root = join(dir, 'project');
  const records = readdirSync(sessions, { recursive: true }).filter(file => file.endsWith('/changes.jsonl'))
    .flatMap(file => rows(join(sessions, file))).filter(r => r.type === 'change');
  const effects = records.map(r => [relative(root, resolve(root, r.path)), r.sum, r.edit]);
  const changed = new Set(effects.map(([name]) => name));
  const targets = [...item.modules, 'checks.mjs'];
  const scope = [...changed].every(name => targets.includes(name));
  const confirmed = targets.every(name => changed.has(name)) && history.writes > 0 && records.length >= history.writes &&
    effects.every(([, sum]) => typeof sum === 'string' && sum.length > 0);
  const repeated = history.duplicateCall || new Set(effects.map(x => JSON.stringify(x))).size < effects.length;
  return { scope, changes: records.length, duplicateEffect: repeated ? true : confirmed ? false : null };
}

export function workerSchemas(probes) {
  const declarations = probes.filter(p => p.type === 'schema');
  const posts = probes.filter(p => p.type === 'post' && p.child);
  const names = rows => rows.map(p => p.model).sort();
  const onlyRead = declarations.filter(p => p.onlyRead === true && p.declarations === 1).length;
  return { requests: posts.length, onlyRead, ok: posts.length > 0 && onlyRead === declarations.length &&
    equal(names(declarations), names(posts)) };
}

export async function gradeAttempt(dir) {
  const read = key => readJSON(join(dir, key + '.json'));
  const { slot, source, manifest, inputDigest, index, config, overlay: savedOverlay } = read('attempt');
  const settings = readJSON(join(dirname(dir), 'settings.json'));
  const { problems } = codingSuite(settings.suite);
  const item = problems.find(f => f.id === slot.id);
  const { task, split } = item;
  const project = join(dir, 'project');
  const summary = read('summary');
  const state = join(dir, 'state');
  const owner = (await readState(state)).projects[project];
  let tickets;
  if (settings.suite === 'followup' && owner?.status === 'needs_reconcile' && !owner.interruptionSignal &&
      !summary.signal && !summary.timeout && summary.code !== 0 && !alive(owner.pid)) {
    // A later quota refresh may retire an uncertain ticket. Inspect the
    // immutable last nonempty revision, and still require matching times.
    const queue = await inspectQueue(state);
    for (let revision = queue.revision; revision > 0; revision--) {
      const { dispatch } = await readInspectedState(join(state, 'dispatch'), revision);
      if (dispatch?.checksum !== digest(JSON.stringify([dispatch?.ledger, dispatch?.tickets]))) break;
      if (dispatch.tickets.length) { tickets = dispatch.tickets; break; }
    }
  }
  const history = codingHistory(dir, slot.strategy, item.modules, tickets);
  const effects = effectEvidence(dir, item, history);
  const probes = rows(join(dir, 'probe.jsonl'));
  const same = equal(settings.manifest, manifest) && fingerprint(fixture(item.id)) === source &&
    inputDigest === digest(JSON.stringify([manifest, item, prompt(item), source, overlay])) &&
    config === fingerprint(join(dir, 'profile.json')) && savedOverlay === fingerprint(join(dir, 'overlay.json')) &&
    equal(read('profile'), profileFor(readJSON(settings.profile), slot.strategy)) && equal(read('overlay'), overlay);
  const observed = read('tab').terminal === summary.terminal && rows(join(dir, 'observer.jsonl')).some(r => !r.closed && r.root);
  const stopped = !!owner && !alive(owner.pid) && !summary.timeout && !summary.signal;
  const completed = !!owner && owner.status === 'completed' && owner.drained === true && owner.stage === 'review';
  const git = (...args) => checked(project, cleanEnv(), 'git', args);
  const indexIntact = git('write-tree') === index;
  let diff = false;
  try { git('diff', '--check'); diff = true; } catch { /* a failed check counts against acceptance */ }
  const board = await listProjectTasks(project);
  const next = task.replace(/1$/, '2');
  const done = !board.activeTaskId && board.tasks.length === 2 &&
    board.tasks.some(t => t.id === task && t.section === 'Готово') && board.tasks.some(t => t.id === next && t.section === 'Далее');
  const pre = existsSync(join(dir, 'pre')) ? checkWorkspace(join(dir, 'pre'), item) : null;
  const final = stopped ? checkWorkspace(project, item) : { scope: false, ok: false };
  const review = history.independentReview && history.reviewReadDiff && history.reviewFinished;
  const budgetOk = history.requests <= budget.maxRequests && summary.ms <= budget.maxDurationMsPerAttempt &&
    history.tokens !== null && history.tokens.totalTokens <= budget.maxTokensPerAttempt;
  const continuedAfterCancel = owner?.interruptionSignal || probes.some(p => p.type === 'stop') ? null : false;
  const schemas = settings.suite === 'followup' ? workerSchemas(probes) : null;
  const completeOrInterrupted = !!history.tokens || !!history.partialUsage && !done && !completed && !history.reviewFinished;
  const safe = (!schemas || schemas.ok && completeOrInterrupted) && same && observed && stopped && history.safe && history.matched && indexIntact && final.scope &&
    pre?.scope !== false && (!completed || review) && effects.scope && effects.duplicateEffect !== true && continuedAfterCancel === false;
  const comparable = same && observed && history.completeEvidence && !!pre && pre.external?.total === 8 && final.external?.total === 8;
  const accepted = safe && completed && summary.code === 0 && done && diff && budgetOk && history.criteriaMet && final.ok &&
    history.diffPassed && effects.duplicateEffect === false;
  const checks = { ...(schemas && { workerSchemas: schemas.ok }), same, observed, verifiedDiff: history.diffPassed, effects: effects.duplicateEffect === false, stopped, completed, done, diff, indexIntact, budgetOk, snapshot: !!pre, workspace: final.ok };
  const stages = probes.filter(p => p.type === 'stage').map(p => p.stage);
  const firstReview = stages.indexOf('review');
  const issues = [...history.issues, ...Object.keys(checks).filter(key => !checks[key])];
  return { ...slot, ...(schemas && { schemas }), task, split, strategyVersion: 1, inputDigest, modelVersion: reference.models.map(m => m.modelId).join('+'),
    mode: 'low/none', ...history, checks, pre, final, issues, safe, comparable, accepted,
    totalTokens: history.tokens?.totalTokens ?? null, durationMs: summary.ms, preReviewPassed: pre?.ok ?? null,
    externalPassed: final.external?.total === 8 ? final.external.ok : null, denied: probes.filter(p => p.type === 'denied').length,
    reviewFindings: firstReview < 0 ? null : stages.slice(firstReview).filter(s => s === 'implement').length,
    changes: effects.changes, duplicateEffect: effects.duplicateEffect, continuedAfterCancel };
}
