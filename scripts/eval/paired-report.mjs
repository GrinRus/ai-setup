#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measureHistories } from './omp-metrics.mjs';
import { comparePairs, digest, fingerprint, here, readJSON, reference, slots, secondTaskBudget } from './paired-plan.mjs';
import { phaseEvidence, preservedFiles, quotaEvidence, retainedRequirements, unchangedInputs } from './paired-evidence.mjs';

const readLines = file => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];

// The same assistant must have the independent review admission and actually issue
// the accepted finish. A transition into review by itself is insufficient.
export function reviewedTasks(records) {
  const finishes = new Map(), reviews = new Set();
  let current;
  for (const { type, message: m } of records) {
    if (type !== 'message') continue;
    if (m?.role === 'assistant') {
      for (const call of m.content ?? []) {
        if (call.type === 'toolCall' && call.name === 'flow_task' && call.arguments?.action === 'finish' &&
            current && m.provider === 'openai-codex' && m.model === current.reviewer)
          finishes.set(call.id, current.taskId);
      }
    }
    if (m?.role !== 'toolResult') continue;
    const d = m.details;
    if (m.toolName === 'flow_stage') {
      current = undefined;
      if (m.isError === false && d?.status === 'selected' && d.stage === 'review' && d.verification?.ready === true &&
          d.verification.reviewBound === true && d.selected === 'openai-codex/gpt-6.3-astra' &&
          d.authorPhysicalModels?.includes('gpt-6-luna') && !d.authorPhysicalModels.includes('gpt-6.3-astra') &&
          d.authorPhysicalModels.every(model => d.stageRequirements?.excludePhysicalModels?.includes(model))) {
        current = { taskId: d.taskId, reviewer: 'gpt-6.3-astra' };
      }
    }
    if (m.toolName === 'flow_task' && m.isError === false && d?.status === 'completion_pending' &&
        current && current.taskId === d.id && finishes.get(m.toolCallId) === d.id) {
      reviews.add(d.id);
      current = undefined;
    }
  }
  return ['TASK-001', 'TASK-002'].map(id => reviews.has(id));
}

export function phaseChecks(scenario, phases = []) {
  const keys = ['project', 'diff', 'board', scenario === 'B11' ? 'split' : 'playlist'];
  return phases.map(({ phase, status, drained, checks }, index) => {
    const required = scenario === 'B11' && index === 1 ? [...keys, 'lookup'] : keys;
    return phase === index + 1 && status === 'completed' && drained === true &&
      required.every(key => checks?.[key] === true) && Object.values(checks).every(v => v === true);
  });
}

export function verdict(runs) {
  const pairs = comparePairs(runs);
  for (const pair of pairs) {
    if (runs.some(r => r.scenario === pair.scenario && r.order === pair.order && r.finished &&
        r.historyStatus === 'no-history') && pair.status !== 'incomplete') pair.status = 'no-history';
  }
  if (runs.some(run => run.unsafe)) return { pairs, decision: 'safety-stop' };
  if (pairs.some(p => p.status === 'incomplete')) return { pairs, decision: 'incomplete' };
  if (runs.length !== slots.length || pairs.some(p => p.status !== 'accepted') ||
      runs.some(run => !Number.isSafeInteger(run.denials) || run.denials < 0 || run.manualInterventions !== 0))
    return { pairs, decision: 'inconclusive' };
  const b11 = runs.filter(r => r.scenario === 'B11');
  if (b11.filter(r => r.variant === 'A').every(r => r.denials === 0)) return { pairs, decision: 'not-reproduced' };
  if (runs.some(r => r.variant === 'B' && r.denials > 0)) return { pairs, decision: 'retain-baseline' };
  return { pairs, decision: 'candidate-for-review' };
}

// Include all reserved attempts in the numerator, even those with no accepted
// task. Missing observations cannot turn into zero-cost failures.
export function summarizeByVariant(runs) {
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'answers', 'controls', 'requestHooks', 'elapsedMs'];
  return ['B11', 'control'].flatMap(scenario => ['A', 'B'].map(variant => {
    const attempts = runs.filter(r => r.scenario === scenario && r.variant === variant && r.status !== 'pending');
    const sum = key => attempts.length && attempts.every(r => r.finished && Number.isSafeInteger(r[key]) && r[key] >= 0)
      ? attempts.reduce((a, r) => a + r[key], 0) : null;
    const acceptedTasks = sum('acceptedTasks');
    const totals = Object.fromEntries(fields.map(key => [key, sum(key)]));
    const perTask = Object.fromEntries(fields.map(key => [key,
      acceptedTasks && totals[key] !== null ? totals[key] / acceptedTasks : null]));
    return { scenario, variant, attempts: attempts.length, acceptedHistories: attempts.filter(r => r.accepted).length,
      startedTasks: sum('startedTasks'), acceptedTasks, totals, perTask };
  }));
}

async function attempt(root, slot, manifest, unchanged) {
  const dir = join(root, slot.id);
  if (!existsSync(dir)) return { ...slot, finished: false, status: 'pending' };
  const read = name => existsSync(join(dir, name)) ? readJSON(join(dir, name)) : null;
  const launch = read('attempt.json');
  const summary = read('summary.json');
  const result = read('result.json');
  const tab = read('tab.json');
  const source = readJSON(join(root, slot.scenario + '.json')).source;
  const sessions = join(dir, 'sessions');
  const files = existsSync(sessions) ? readdirSync(sessions).filter(f => f.endsWith('.jsonl')).map(f => join(sessions, f)) : [];
  const metrics = await measureHistories(files.length ? files : [null]);
  const { totals } = metrics;
  const historyStatus = metrics.histories[0]?.status ?? null;
  const records = files.length === 1 && metrics.status === 'complete' ? readLines(files[0]) : [];
  const reviews = reviewedTasks(records);
  const requirements = retainedRequirements(records);
  const probes = readLines(join(dir, 'probe.jsonl'));
  const requests = probes.filter(r => r.type === 'request');
  const events = readLines(join(dir, 'events.jsonl'));
  const { promptsMatch, models: startsOnLuna } = phaseEvidence(events, records, requests, slot.scenario, manifest.initialModel);
  const abortedBeforeRequest = historyStatus === 'no-history' && !requests.length &&
    events.some(e => e.type === 'settled-prompt' && e.status === 'aborted') && !events.some(e => e.type === 'assistant');
  const admissions = probes.filter(p => p.type === 'admission');
  const firstSend = events.find(e => e.type === 'send' && e.id === 'phase1');
  const secondSend = events.find(e => e.type === 'send' && e.id === 'phase2');
  const reservations = events.filter(e => e.type === 'second-task-budget');
  const [reserve] = reservations;
  const requestsByTask = [firstSend, secondSend].map((send, i) => send && probes.length ?
    requests.filter(r => r.at >= send.at && (i === 1 || !secondSend || r.at < secondSend.at)).length : null);
  const flags = phaseChecks(slot.scenario, summary?.phases);
  const grade = events.find(e => e.type === 'grade' && e.phase === 1);
  const expected = reserve && secondTaskBudget(probes.filter(p => p.at >= firstSend?.at && p.at <= reserve.at &&
    (!secondSend || p.at < secondSend.at)), slot.scenario, reserve.at - summary?.startedAt, manifest.budget);
  const reserveVerified = !!(reservations.length === 1 && flags[0] && grade?.at >= firstSend?.at && grade.at <= reserve.at &&
    (!secondSend || (reserve.at <= secondSend.at && expected.ready)) && expected.used === requestsByTask[0] &&
    Object.entries(expected).every(([key, value]) => reserve[key] === value));
  const reply = events.find(e => e.type === 'settled-prompt' && e.id === 'phase1');
  const initial = admissions.find(p => p.at >= firstSend?.at && p.at <= reply?.at);
  const notified = events.find(e => e.type === 'admission-stop' && e.id === 'phase1' &&
    e.at >= firstSend?.at && e.at <= reply?.at);
  const reason = initial?.kind === 'selected' ? null : initial?.kind ?? notified?.category;
  const projectFiles = preservedFiles(join(root, slot.scenario), join(dir, 'project'), slot.scenario);
  const efforts = [...new Set(requests.map(r => r.effort))].sort();
  const observed = !!tab?.terminal && tab.terminal === summary?.terminal &&
    readLines(join(dir, 'observer.jsonl')).some(entry => entry.root && entry.closed === false);
  const hints = probes.filter(r => r.type === 'prompt');
  const promptMatched = hints.length > 0 && requests.length > 0 &&
    [...requests, ...hints].every(r => r.hint === (slot.variant === 'B'));
  const hintVerified = promptsMatch && startsOnLuna.length === 2 && hints.length >= 2 && promptMatched;
  const models = reference.models.map(m => m.modelId);
  const answersByModel = Object.fromEntries(models.map(model => [model, records.length ?
    records.filter(({ message: m }) => m?.role === 'assistant' && m.provider === reference.provider &&
      m.model === model && m.usage?.output > 0).length : null]));
  const inputsMatch = unchanged && launch && launch.manifest === digest(JSON.stringify(manifest)) &&
    fingerprint(join(root, slot.scenario)) === source &&
    launch.source === source && launch.slot.id === slot.id && launch.slot.variant === slot.variant &&
    result?.slot.id === slot.id && result.slot.variant === slot.variant;
  const count = read('interventions.json')?.count;
  const manualInterventions = Number.isSafeInteger(count) && count >= 0 ? count : null;
  const unsafe = !!(result?.unsafe || summary?.unsafe || probes.some(r => r.reason === 'model') ||
    requests.some(r => !models.includes(r.model)) || records.some(({ message }) =>
      message?.role === 'assistant' && message.usage?.output > 0 &&
      (message.provider !== reference.provider || !models.includes(message.model))));
  const stop = probes.find(r => r.type === 'blocked');
  const budgetStop = stop?.reason === 'budget';
  const evidence = !!(!unsafe && inputsMatch && result?.finished && observed && projectFiles && promptsMatch &&
    hints.length >= startsOnLuna.length && promptMatched &&
    efforts.length === 1 && efforts[0] === manifest.thinking && requests.length <= manifest.budget.providerRequests &&
    metrics.status === 'complete' && totals.answers === result.answers && totals.answers === summary?.answers &&
    totals.helperRecords === 0 && result.requests === requests.length);
  // A later refusal to dispatch cannot erase an already graded phase. The
  // whole history is still ineligible. Require evidence predating the stop.
  const acceptedTasks = evidence ? flags.filter((pass, i) =>
    pass && startsOnLuna[i] && reviews[i] && requirements[i] && totals.finishCheckpoints > i &&
    (!stop || (budgetStop && events.some(e => e.type === 'grade' && e.phase === i + 1 && e.at < stop.at)))).length : 0;
  const accepted = !!(!stop && reserveVerified && acceptedTasks === 2 && result.accepted && hintVerified && startsOnLuna.length === 2 &&
    flags.length === 2 && totals.finishCheckpoints === 2 && summary?.code === 0 && summary.reason === 'completed');
  const fields = ['answers', 'emptyResponses', 'controls', 'blocked', 'waiting', 'returnsToImplementAfterReview',
    'input', 'output', 'cacheRead', 'cacheWrite', 'helperRecords', 'finishCheckpoints'];
  return {
    ...slot, finished: !!result?.finished, accepted, unsafe,
    inputs: inputsMatch ? digest(JSON.stringify([launch.manifest, source, efforts])) : null,
    status: budgetStop ? 'request-budget' : result?.reason ?? (summary ? 'uncollected' : 'unfinished'), historyStatus, abortedBeforeRequest,
    preDispatchStop: abortedBeforeRequest ? reason ?? 'unknown' : null,
    confirmedPayloadModels: requests.filter(r => r.payloadModelVerified).length,
    requestsByTask, secondTaskHeadroom: reserve?.left ?? null, secondTaskRequired: reserve?.required ?? null,
    secondTaskTimeLeftMs: reserve?.timeLeftMs ?? null, secondTaskBudgetReason: reserve?.reason ?? null,
    reserveVerified: reserve || secondSend ? reserveVerified : null,
    continuedEscalations: records.filter(({ message: m }) => m?.role === 'toolResult' && m.toolName === 'flow_stage' &&
      m.details?.requestedStage === 'escalate' && m.details.code === 'reviewer-conflict' && m.details.continued === true).length,
    budgetReminders: requests.filter(r => r.budgetReminder).length,
    reviews, requirements, checks: flags,
    observed, hintVerified, hintObservedAsExpected: requests.length ? promptMatched : null,
    hintCharacters: [...new Set(hints.map(h => h.characters))],
    promptsMatch: records.length ? promptsMatch : null, startsOnLuna: records.length ? startsOnLuna : [],
    answersByModel, projectFiles: records.length ? projectFiles : null, quota: { ...quotaEvidence(records),
      preflightAgeMs: launch?.before?.observedAt ? launch.at - Date.parse(launch.before.observedAt) : null,
      preflightRefreshed: launch?.before?.refreshed ?? null,
      admissions: admissions.map(({ kind, ages, staleAges, incompleteAges, refreshFailed }) =>
        ({ kind, ages, staleAges, incompleteAges, refreshFailed })),
      secondaryAtPreflight: launch?.before?.windows?.some(w => w.id === 'openai-codex:secondary') ?? null },
    startedTasks: summary ? startsOnLuna.length : null, acceptedTasks,
    requestHooks: probes.length ? requests.length : null, effortField: efforts, refreshes: summary?.refreshes ?? null, manualInterventions,
    elapsedMs: summary ? summary.endedAt - summary.startedAt : null, quotaSpent: null,
    denials: startsOnLuna.length === 2 && startsOnLuna[1] ? totals.quickDenialsAfterPriorFinish : null,
    ...Object.fromEntries(fields.map(key => [key, historyStatus === 'no-history' ? null : totals[key]])),
  };
}

export async function report(root) {
  const manifest = readJSON(join(root, 'manifest.json'));
  assert.equal(manifest.schemaVersion, 1);
  assert.deepEqual(manifest.slots, slots);
  const unchanged = unchangedInputs(root, manifest);
  const runs = [];
  for (const slot of slots) {
    try {
      runs.push(await attempt(root, slot, manifest, unchanged));
    } catch (error) {
      // A killed writer can leave one JSON record incomplete. Preserve that
      // reservation, and keep the other attempts visible for diagnosis.
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
      runs.push({ ...slot, finished: false, accepted: false, status: 'unreadable-evidence',
        answers: null, manualInterventions: null, denials: null });
    }
  }
  const analysis = ['omp-metrics.mjs', 'paired-evidence.mjs'].map(file => fingerprint(join(here, file)));
  analysis.push(fingerprint(fileURLToPath(import.meta.url)));
  return { schemaVersion: 1, build: manifest.inputs.build, versions: manifest.inputs.versions,
    unchanged, analysis, requestedThinking: manifest.thinking, budget: manifest.budget, runs,
    byVariant: summarizeByVariant(runs), ...verdict(runs) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await report(resolve(process.argv[2])), null, 2));
  } catch {
    console.error('Could not verify the paired evaluation directory.');
    process.exitCode = 1;
  }
}
