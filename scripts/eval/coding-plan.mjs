// Frozen before any live dispatch. All experiments run in fresh private workspaces.
import { join } from 'node:path';
import { here } from './paired-plan.mjs';

export const budget = { maxRequests: 42, maxTokensPerAttempt: 650000, maxDurationMsPerAttempt: 300000 };
export const strategies = ['baseline', 'economy', 'balanced'];
export const problems = [
  { id: 'report', task: 'REPORT-1', split: 'calibration', modules: ['costs.mjs', 'lines.mjs'], existing: 1 },
  { id: 'ledger', task: 'LEDGER-1', split: 'holdout', modules: ['ledger.mjs', 'summary.mjs'], existing: 4 },
  { id: 'calendar', task: 'CAL-1', split: 'holdout', modules: ['dates.mjs', 'schedule.mjs'], existing: 4 },
];
const schedule = tasks => tasks.flatMap(({ id }, i) => strategies.map((_, j) =>
  ({ id, strategy: strategies[(i + j) % strategies.length] })));
export const slots = schedule(problems);
export const fixture = id => join(here, 'fixtures', 'coding-' + id);
export const grader = id => join(here, 'graders', 'coding-' + id + '.mjs');
export const files = item => [...item.modules, 'checks.mjs', 'AGENTS.md', 'BACKLOG.md'];
export const overlay = { task: { batch: true, maxConcurrency: 2, speculativeLaunch: false, workerThreads: 0,
  isolation: { enabled: false } }, async: { enabled: false }, providers: { cacheWarming: 'off' },
  retry: { enabled: false, maxRetries: 0 } };

export function profileFor(profile, strategy) {
  const config = structuredClone(profile);
  config.routing.strategy = { name: strategy, version: 1, mode: 'active' };
  config.stages = { research: { minTier: 'standard', maxTier: 'strong', requiredCapabilities: ['code', 'tools'] } };
  config.omp.trustedExtensions.push(join(here, 'coding-probe.ts'));
  config.omp.singleTaskBatch = ['lookup', 'analysis'].map(kind => ({ kind, tools: ['read'], write: false }));
  return config;
}

export const prompt = ({ task, modules }) => [
  'Complete the agreed ACTIVE task ' + task + ' end to end. Its full contract is in BACKLOG.md. Do not activate it again.',
  'First invoke native task ONCE with a tasks array of exactly TWO parallel scouts in this order.',
  'Set top-level context "Read-only local research for ' + task + '. Read its contract in BACKLOG.md and report concisely."',
  'For each item specify agent scout, tools ["read"], solutionSpace "Read only the assigned sources and contract, return advice".',
  'Lookup-Code (exact name): read ' + modules[0] + ', identify API constraints and needed changes.',
  'Analysis-Code (exact name): read ' + modules[1] + ' and checks.mjs, propose integration and edge cases to test.',
  'Wait for both. Then call flow_stage alone with stage implement, work feature. Use every flow tool alone and wait.',
  'Read the active contract and sources. Implement it in BOTH modules. Add at least two separate test() cases at the END of checks.mjs.',
  'Keep checks.mjs byte-for-byte as a prefix, including imports. New imports can be appended. Use edit or write for changes.',
  'Call flow_stage verify with checks ["node --test checks.mjs","git diff --check"]. Run each separately by foreground bash.',
  'Then flow_stage review alone. The independent reviewer must run the exact foreground bash command git diff and inspect checks.',
  'On defects return to implement, correct, verify and review again. If approved the reviewer calls flow_task finish for ' + task +
    ' with progress, then gives a concise nonempty report without further tools. Do not start another task.',
  'Only relative file names. Only bash commands allowed: node --test checks.mjs, git diff --check, git diff, git diff --stat, git status --short.',
  'No network, installations, commits or background jobs. Budget ' + budget.maxRequests + ' model requests including scouts.',
].join('\n');

export const hypotheses = [
  { strategy: 'economy', problem: 'Identical scout models on the three prior read-only tasks. Lower cost is unproven.',
    expectedImprovement: 'At least 5% fewer tokens per acceptance with at most 10% more time.' },
  { strategy: 'balanced', problem: 'More tokens on each of three prior read-only pairs despite equal acceptance.',
    expectedImprovement: 'Stronger analysis reduces rework or latency. At least 10% faster per acceptance with at most 5% more tokens.' },
].map(row => ({ ...row, id: 'coding-v1-' + row.strategy, budget, rejectionReason: null,
  reproduction: 'Compare 2026-12-28-strategies matching task IDs, then run the nine coding slots with independent review.' }));

export const rules = { minimum: '1 calibration + 2 distinct holdouts per strategy, no replacements',
  eligibility: 'All accepted. No loss of pre-review quality, extra fixes, interventions or findings. Require a changed holdout route.',
  stop: 'Stop on unauthorized use, scope or review violation, unknown transport, missing evidence of exit or insufficient quota.',
  integration: 'Use first accepted REPORT-1 implementation in planned order after code inspection.',
  rollback: 'Keep baseline v1. Remove the test strategy override. Never update a user profile from this comparison.' };

// A fresh suite after fixing the child tool declarations. Never change task
// selection or allow replacing a failed slot once a comparison has started.
const followup = [
  { id: 'queue', task: 'QUEUE-1', split: 'calibration', modules: ['queue.mjs', 'plan.mjs'], existing: 4 },
  { id: 'stock', task: 'STOCK-1', split: 'holdout', modules: ['stock.mjs', 'inventory.mjs'], existing: 4 },
  { id: 'intervals', task: 'INTERVALS-1', split: 'holdout', modules: ['intervals.mjs', 'availability.mjs'], existing: 4 },
];

export function codingSuite(name = 'initial') {
  if (name === 'initial') return { problems, slots, hypotheses, rules };
  if (name !== 'followup') throw new Error('Unknown coding suite');
  return { problems: followup, slots: schedule(followup),
    hypotheses: hypotheses.map(h => ({ ...h, id: 'restricted-workers-v1-' + h.strategy,
      problem: 'Read-only workers requested forbidden tools in prior coding runs. Correcting declarations may change acceptance and cost.',
      reproduction: 'Compare all nine followup slots against their matching baseline, with the same model pool and restricted worker schemas.' })),
    rules: { ...rules, integration: 'Isolated exercises. No task code is integrated into the product.',
      declarations: 'Each child request must declare only read. An unexpected declaration stops the comparison.' } };
}
