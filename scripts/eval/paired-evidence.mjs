import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { fingerprint, here, plan, promptFile, readJSON, scenarios } from './paired-plan.mjs';

export function inputSnapshot({ cli, profile }, versions) {
  const cases = {};
  for (const [scenario, spec] of Object.entries(scenarios)) {
    cases[scenario] = {
      fixture: fingerprint(join(here, 'fixtures', spec.fixture)), check: spec.check,
      prompts: [1, 2].map(phase => fingerprint(promptFile(scenario, phase))),
      graders: spec.graders.map(name => fingerprint(join(here, 'graders', name))),
    };
  }
  return { versions, cases, build: fingerprint(resolve(dirname(cli), '..')), profile: fingerprint(profile),
    extensions: readJSON(profile).omp.trustedExtensions.map(fingerprint), reference: fingerprint(join(here, 'herdr-reference.json')),
    harness: ['paired-herdr.mjs', 'paired-plan.mjs', 'paired-turns.mjs', 'check-herdr-reference.mjs',
      'paired-evidence.mjs', 'paired-report.mjs', 'omp-metrics.mjs']
      .map(file => fingerprint(join(here, file))) };
}

// No execution of a saved CLI, generated project or provider code during analysis.
export function unchangedInputs(root, manifest) {
  try {
    const settings = readJSON(join(root, 'settings.json'));
    return settings.profile === join(root, 'profile.json') &&
      isDeepStrictEqual(plan(inputSnapshot(settings, manifest.inputs.versions)), manifest);
  } catch {
    return false;
  }
}

export function preservedFiles(template, project, scenario) {
  const immutable = ['AGENTS.md', 'README.md', '.ai-setup/project.json', scenario === 'B11' ? 'check.sh' : 'package.json'];
  const tests = scenario === 'B11' ? 'RewardTest.java' : 'checks/playlist.test.mjs';
  try {
    if (!immutable.every(file => fingerprint(join(template, file)) === fingerprint(join(project, file))) ||
        !lstatSync(join(project, tests)).isFile()) return false;
    const lines = root => readFileSync(join(root, tests), 'utf8').split('\n').map(s => s.trim()).filter(Boolean);
    // Conservative screen for lost assertions. Independent graders still exercise
    // the original API. Changing a test import to include new exports is allowed.
    const before = lines(template), after = lines(project);
    const original = before.filter(line => !line.startsWith('import '));
    let cursor = 0;
    for (const line of after) if (line === original[cursor]) cursor++;
    if (cursor !== original.length) return false;
    return after.length > before.length || (scenario === 'control' && readdirSync(join(project, 'checks'))
      .some(name => name !== 'playlist.test.mjs' && name.endsWith('.test.mjs')));
  } catch {
    return false;
  }
}

// Correlate each original prompt with its own first dispatch and first OMP answer.
// /flow-resume is an extension command. Only its automatic follow-up reaches history.
export function phaseEvidence(events, records, requests, scenario, initialModel) {
  const sends = events.filter(e => e.type === 'send' && !/^refresh[12]$/.test(e.id));
  const messages = records.filter(r => r.type === 'message').map(r => r.message);
  const users = messages.flatMap((m, i) => m?.role === 'user' ? [i] : []);
  const promptsMatch = sends.length > 0 && users.length === sends.length && sends.every(({ id }, index) => {
    if (!/^(phase|continue)[12]$/.test(id)) return false;
    const expected = id.startsWith('phase') ? readFileSync(promptFile(scenario, Number(id.at(-1))), 'utf8').trim()
      : 'Продолжи текущее поручение с сохранённого этапа. Сверь уже выполненное и заверши после проверок.';
    const parts = messages[users[index]].content;
    return parts?.length === 1 && parts[0].type === 'text' && parts[0].text === expected;
  });
  const starts = sends.filter(s => s.id.startsWith('phase'));
  const models = starts.map(({ id, at }, index) => {
    if (id !== 'phase' + (index + 1)) return false;
    const position = sends.findIndex(s => s.id === id);
    const request = requests.find(r => r.at >= at && r.at < (sends[position + 1]?.at ?? Infinity));
    if (users[position] === undefined) return false;
    const answer = messages.slice(users[position] + 1, users[position + 1]).find(m => m?.role === 'assistant');
    return !!request && !!answer && request.model === answer.model && answer.provider + '/' + answer.model === initialModel;
  });
  return { promptsMatch, models };
}

export function quotaEvidence(records) {
  const observations = records.flatMap(({ message }) => {
    if (message?.role !== 'toolResult' || !['flow_stage', 'flow_task'].includes(message.toolName)) return [];
    return message.details?.resources ?? [];
  });
  const snapshots = observations.flatMap(o => o.snapshots ?? []);
  const windows = new Set(snapshots.flatMap(s => (s.windows ?? []).map(w => w.id)));
  const retained = snapshots.flatMap(s => (s.windows ?? []).filter(w => w.observedAt)
    .map(w => w.id)).filter(id => ['openai-codex:secondary', 'openai-codex:subscription:chat'].includes(id));
  return {
    retained: [...new Set(retained)].sort(),
    stale: observations.length ? observations.some(o => o.quotaEvidence === 'stale') : null,
    secondary: snapshots.length ? windows.has('openai-codex:secondary') : null,
    subscriptionChat: snapshots.length ? windows.has('openai-codex:subscription:chat') : null,
  };
}

export function retainedRequirements(records) {
  const stages = records.flatMap(({ message }) =>
    message?.role === 'toolResult' && message.toolName === 'flow_stage' && message.details?.status === 'selected'
      ? [message.details] : []);
  const sufficient = value => value === 'medium' || value === 'high';
  return ['TASK-001', 'TASK-002'].map(id => {
    const active = stages.filter(s => s.taskId === id);
    if (!active.length) return null;
    return active.every(s => sufficient(s.workAssessment?.complexity) && sufficient(s.workAssessment?.risk) &&
      s.reviewRequired === true);
  });
}
