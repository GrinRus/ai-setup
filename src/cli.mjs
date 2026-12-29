#!/usr/bin/env node
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { inspectBuild } from './build-info.mjs';
import { initProject, loadProjectContext, attachProject } from './project.mjs';
import { runCheck, verifyEvidence } from './evidence.mjs';
import { buildRequest, DEFAULT_STAGES, loadConfig } from './config.mjs';
import { buildStageRequest, buildWorkRequest, deriveWorkPlan, normalizeWorkAssessment, WORK_PRESETS } from './work-planning.mjs';
import { NATIVE_HINT_QUARANTINE } from './omp-adapter.mjs';
import { selectModel } from './routing.mjs';
import { markInterruptedRecovery, readState, recoveryCandidates, setPriority } from './state.mjs';
import { createDispatcher, inspectQueue } from './dispatch.mjs';
import { findExecutable, inspectInstallation, resolveProfilePath, runtimeInstallAction, setupProfile } from './installation.mjs';
import { createJournal, inspectCrash, maxRestarts } from './operation-journal.mjs';
import { confirmOmpDrain } from './omp-drain.mjs';
import { restartArgs } from './restart-args.mjs';
import { isHeadlessPrint, needsResumePrintInput, launchRequestMode, isRpcLaunch } from './print-resume.mjs';
import { requestMode } from './request-policy.mjs';
import { admissionDiagnostic } from './admission-status.mjs';
import { assertRestartAllowed, launchDigest, preventRestart, registerLaunch, stopWait, watchProject } from './supervisor.mjs';

const exec = promisify(execFile);
const extension = fileURLToPath(new URL('../extensions/omp/index.ts', import.meta.url));
const profileExample = new URL('../config/profile.example.json', import.meta.url);
const upstreamFile = new URL('../config/upstream.json', import.meta.url);
const packageFile = new URL('../package.json', import.meta.url);
const guideFile = fileURLToPath(new URL('../skills/ai-setup/SKILL.md', import.meta.url));
const schemas = {
  setup: { positionals: 0, flags: { config: 'value' } },
  attach: { positionals: 1, flags: { apply: 'boolean', 'require-check': 'list' } },
  connect: { positionals: 1, flags: { config: 'value', 'dry-run': 'boolean' } },
  guide: { positionals: 0, flags: { path: 'boolean' } },
  init: { positionals: 1, flags: {} },
  context: { positionals: 1, flags: {} },
  doctor: { positionals: 1, flags: { config: 'value' } },
  'profile-init': { positionals: 1, requiredPositionals: 1, flags: {} },
  plan: { positionals: 0, flags: { config: 'value', quotas: 'value', work: 'value', assessment: 'value' } },
  route: { positionals: 0, flags: { config: 'value', quotas: 'value', stage: 'value', previous: 'value', work: 'value', assessment: 'value' } },
  check: { positionals: 1, flags: { task: 'value', timeout: 'value' }, passthrough: true },
  verify: { positionals: 1, flags: { evidence: 'value', task: 'value' } },
  state: { positionals: 0, flags: { directory: 'value' } },
  queue: { positionals: 0, flags: { directory: 'value' } },
  priority: { positionals: 1, flags: { value: 'value', directory: 'value' } },
  start: { positionals: 1, flags: { config: 'value', stage: 'value', work: 'value', assessment: 'value', 'dry-run': 'boolean', 'no-auto-recover': 'boolean', supervise: 'boolean', 'poll-seconds': 'value' }, passthrough: true },
  watch: { positionals: 1, flags: { config: 'value', 'poll-seconds': 'value', pause: 'boolean', cancel: 'boolean', revision: 'value' }, passthrough: true },
};

const help = `ai-setup — local subscription workflow

Usage:
  ai-setup --version [--json]
  ai-setup setup [--config profile.json]
  ai-setup attach [project] [--require-check "npm test"] [--apply]
  ai-setup connect [project] [--config profile.json] [--dry-run]
  ai-setup guide [--path]
  ai-setup init [project]
  ai-setup context [project]
  ai-setup doctor [project] [--config profile.json]
  ai-setup profile-init <profile.json>
  ai-setup plan [--work feature | --assessment work.json] [--config profile.json] [--quotas quotas.json]
  ai-setup route [--config profile.json] [--quotas quotas.json] [--stage implement] [--previous provider/model] [--work preset | --assessment work.json]
  ai-setup check [project] [--task ID] [--timeout milliseconds] -- <executable> [args...]
  ai-setup verify [project] --evidence report.json [--task ID]
  ai-setup state [--directory path]
  ai-setup queue [--directory path]
  ai-setup priority <project> --value 0..100 [--directory path]
  ai-setup start [project] [--config profile.json] [--stage plan] [--work preset | --assessment work.json] [--dry-run] [--no-auto-recover] [-- <omp args...>]
  ai-setup start [project] --supervise [--poll-seconds N] [--config profile.json] -- --print [options] -- <message>
  ai-setup watch [project] [--poll-seconds N] [--config profile.json] [-- --print <same options>]
  ai-setup watch [project] (--pause | --cancel) --revision N

Project defaults to the current directory. Profile order: --config, AI_SETUP_CONFIG,
then XDG_CONFIG_HOME/ai-setup/profile.json or ~/.config/ai-setup/profile.json.
setup creates a missing private profile once; it never installs dependencies or replaces a profile.
attach previews changes; --apply creates the proposed files and preserves existing project documents.
On first attachment repeat --require-check to pin exact project commands for automatic completion. No command is executed by attach.
connect opens a guarded login/catalog session; it cannot execute a development prompt.
guide prints the portable agent instructions; --path prints their installed location.
doctor probes local version commands and reports installation, profile, project and task readiness.
init is the legacy command for creating root AGENTS.md/BACKLOG.md in a new project.
start opens a conversation even when no task is selected. Describe what you want; the coordinator records the task and chooses its work profile.
plan previews stage requirements and eligible models; its default work preset is feature.
Work presets: quick, feature, investigate, design, high-risk. Assessment JSON can describe other work.
plan and route are offline previews; quota files contain a JSON array of normalized snapshots.
check executes an explicitly supplied command without a shell. verify checks saved evidence freshness.
start checks the pinned OMP version and requires this policy extension to load successfully.
Additional observer extensions belong in omp.trustedExtensions in the local profile. start does not install or authenticate.
start can restart its own crashed OMP up to ${maxRestarts} times after checking the session and journal before each attempt.
Use --no-auto-recover to disable that restart. Unsupported or uncertain work requires inspection.
--supervise keeps an independent monitor for a single print launch. watch attaches to an existing
print journal, with the original profile and options, without repeating the message. Quota waits
are checked every 60 seconds by default. A confirmed pause or cancellation prevents a wake.
state is inspection only; it does not dispatch work or restart other processes.
Use --help with any command for this help. Offline setup commands do not request provider data.
check runs the executable you supply; its own behavior and external calls remain your choice.
`;

function parse(argv) {
  if (!argv.length || ['--help', '-h', 'help'].includes(argv[0])) return { help: true };
  if (['--version', '-v', 'version'].includes(argv[0])) {
    if (argv.length === 1) return { version: true };
    if (argv.length === 2 && argv[1] === '--json') return { version: true, versionJson: true };
  }
  const command = argv[0];
  const schema = Object.hasOwn(schemas, command) ? schemas[command] : null;
  if (!schema) throw new Error(`Unknown command: ${command}. Use --help.`);
  const result = { command, flags: {}, positionals: [], passthrough: [] };
  for (let index = 1; index < argv.length; index++) {
    const token = argv[index];
    if (token === '--') {
      if (schema.passthrough) result.passthrough = argv.slice(index + 1);
      else result.positionals.push(...argv.slice(index + 1));
      break;
    }
    if (token === '--help' || token === '-h') return { help: true };
    if (!token.startsWith('-')) {
      result.positionals.push(token);
      continue;
    }
    const flagMatch = token.match(/^--([a-z][a-z-]*)(?:=(.*))?$/su);
    const name = flagMatch?.[1];
    const kind = Object.hasOwn(schema.flags, name) ? schema.flags[name] : null;
    if (!kind) throw new Error(`Unknown flag for ${command}: ${token}.`);
    if (kind !== 'list' && Object.hasOwn(result.flags, name)) throw new Error(`Flag --${name} was supplied more than once.`);
    if (kind === 'boolean') {
      if (flagMatch[2] !== undefined) throw new Error(`--${name} does not take a value.`);
      result.flags[name] = true;
    } else {
      const value = flagMatch[2] ?? argv[++index];
      if (value === undefined || value === '' || (flagMatch[2] === undefined && value.startsWith('--'))) throw new Error(`--${name} requires a value.`);
      if (kind === 'list') (result.flags[name] ??= []).push(value);
      else result.flags[name] = value;
    }
  }
  if (result.positionals.length > schema.positionals || result.positionals.length < (schema.requiredPositionals ?? 0)) {
    throw new Error(`Unexpected or missing project/path argument for ${command}. Use --help.`);
  }
  return result;
}

const print = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const errorText = error => error instanceof SyntaxError ? 'Invalid JSON input.' : error.message;

function configPath(flags) {
  return resolveProfilePath(flags.config);
}

async function currentTask(root, requestedTask) {
  const context = await loadProjectContext(root);
  if (!context.active) throw new Error('No active task is selected for this check. Run ai-setup start and describe the task in chat; the coordinator records and activates it.');
  if (requestedTask && requestedTask !== context.active.id) throw new Error(`Task ${requestedTask} is not the active task ${context.active.id}.`);
  return context;
}

function displayModel(model) {
  if (!model) return null;
  return { id: model.id, provider: model.provider, modelId: model.modelId, poolId: model.poolId, tier: model.tier, capabilities: model.capabilities };
}

async function workAssessment(flags, defaultWork) {
  if (flags.work && flags.assessment) throw new Error('Use either --work or --assessment, not both.');
  if (flags.assessment) return normalizeWorkAssessment(JSON.parse(await readFile(path.resolve(flags.assessment), 'utf8')));
  const preset = flags.work ?? defaultWork;
  if (preset === undefined) return undefined;
  if (!Object.hasOwn(WORK_PRESETS, preset)) throw new Error(`Choose a work preset: ${Object.keys(WORK_PRESETS).join(', ')}.`);
  return normalizeWorkAssessment(preset);
}

async function quotaInput(flags) {
  const quotas = flags.quotas ? JSON.parse(await readFile(path.resolve(flags.quotas), 'utf8')) : [];
  if (!Array.isArray(quotas)) throw new Error('Quota input must be a JSON array of normalized snapshots.');
  return quotas;
}

function displayDecision(decision) {
  return { ...decision, selected: displayModel(decision.selected),
    candidates: decision.candidates.map(candidate => ({ ...candidate, model: displayModel(candidate.model) })) };
}

async function inspectProfile(target) {
  let config;
  try {
    config = await loadConfig(target);
  } catch (error) {
    return { path: target, status: error.code === 'ENOENT' ? 'missing' : 'invalid', valid: false, issue: errorText(error) };
  }
  try {
    await trustedExtensionArguments(config, []);
    const enabledModels = config.models.filter(model => model.enabled).length;
    const canPlan = intake => selectModel({ models: config.models, quotas: [],
      request: buildStageRequest(config, 'plan', { intake }), policy: { ...config.routing, allowUnknown: true } }).status === 'selected';
    return {
      path: target, status: enabledModels ? 'configured' : 'needs_models', valid: true,
      revision: config.revision, models: config.models.length, enabledModels,
      pools: new Set(config.models.map(model => model.poolId)).size,
      stages: Object.keys(DEFAULT_STAGES), planModelAvailable: canPlan(false), intakeModelAvailable: canPlan(true),
    };
  } catch (error) {
    return { path: target, status: 'invalid', valid: false, issue: errorText(error) };
  }
}

function setupActions(installation, profile, root, modelAvailable = profile.intakeModelAvailable) {
  const actions = [];
  if (!installation.node.supported) actions.push({ reason: 'Use Node.js 22 or newer before running this CLI.' });
  if (!installation.git.version) actions.push({ reason: 'Install Git or repair its local command before checking project files.' });
  if (!installation.bun.supported || !installation.omp.supported) actions.push(runtimeInstallAction(installation));
  if (profile.status === 'missing') actions.push({ command: 'ai-setup', args: ['setup', '--config', profile.path], reason: 'Create the private machine profile.' });
  else if (!profile.valid) actions.push({ command: 'ai-setup', args: ['guide'], reason: 'Repair the existing profile; setup will preserve it.' });
  else if (!modelAvailable) actions.push({
    command: 'ai-setup', args: ['connect', root, '--config', profile.path],
    reason: 'Use native login and /flow-catalog, then configure verified subscription models including the plan stage.',
  });
  return actions;
}

async function setup(flags) {
  const created = await setupProfile(configPath(flags));
  const [installation, profile] = await Promise.all([inspectInstallation(), inspectProfile(created.path)]);
  print({
    status: created.action === 'created' ? 'profile_created' : 'profile_preserved',
    profile: { ...profile, action: created.action }, installation,
    nextActions: setupActions(installation, profile, process.cwd()),
    note: 'No runtime was installed, no account was accessed, and no project files were changed.',
  });
  return profile.valid ? 0 : 2;
}

async function doctor(root, flags) {
  const [installation, profile, build] = await Promise.all([
    inspectInstallation(), inspectProfile(configPath(flags)), inspectBuild().catch(() => undefined),
  ]);
  installation.aiSetup = build ?? { build: null, issue: 'build_inspection_failed' };
  const result = {
    status: 'needs_setup', installation, profile, project: {}, task: {},
    nextActions: [],
    limitations: ['Only local commands and files were inspected; account access, live usage and provider routing remain unverified.'],
  };
  try {
    const context = await loadProjectContext(root);
    result.project = { status: 'ready', root: context.root, requiredChecks: context.requiredChecks,
      sources: context.sources ?? { instructions: ['AGENTS.md'], task: 'BACKLOG.md' } };
    if (!context.requiredChecks.length) {
      result.limitations.push('No checks pinned. To require a specific project command, set requiredChecks in .ai-setup/project.json.');
    }
    result.task = { status: context.active ? 'ready' : 'not_selected', activeTaskId: context.active?.id ?? null,
      source: context.taskSource ?? { kind: 'backlog', path: 'BACKLOG.md' } };
  } catch (error) {
    result.project = { status: 'needs_attention', root, issue: errorText(error) };
    result.task = { status: 'unavailable', activeTaskId: null };
    result.nextActions.push({ command: 'ai-setup', args: ['attach', root], reason: 'Preview the project binding without modifying existing documents.' });
  }
  const modelAvailable = result.task.status === 'ready' ? profile.planModelAvailable : profile.intakeModelAvailable;
  result.nextActions.unshift(...setupActions(installation, profile, root, modelAvailable));
  const ready = installation.status === 'ready' && modelAvailable && result.project.status === 'ready';
  if (ready) result.status = result.task.status === 'ready' ? 'ready_for_local_start' : 'ready_for_discussion';
  if (result.status === 'ready_for_discussion') result.nextActions.push({ command: 'ai-setup', args: ['start', root, '--config', profile.path],
    reason: 'Describe the feature or question in chat. The coordinator records the task and selects a work profile; no handwritten task card is required.' });
  print(result);
  return ready ? 0 : 2;
}

async function trustedExtensionArguments(config, extraArguments) {
  const optionArguments = extraArguments.slice(0, extraArguments.indexOf('--') < 0 ? undefined : extraArguments.indexOf('--'));
  if (optionArguments.some(arg => /^(?:--(?:extension|hook|trusted-extension)(?:=|$)|-e(?:=|$))/u.test(arg))) {
    throw new Error('Configure additional extension files in omp.trustedExtensions; forwarding extension-loading flags would conflict with the required policy.');
  }
  if (optionArguments.some(arg => /^--(?:preset|smol)(?:=|$)/u.test(arg))) {
    throw new Error('Native --preset and --smol can override the startup helper guard. Use ai-setup --work and the local profile for model policy.');
  }
  const paths = [];
  for (const file of [extension, ...(config.omp.trustedExtensions ?? [])]) {
    const resolved = await realpath(file);
    if (!(await stat(resolved)).isFile()) throw new Error('A trusted extension must be an existing file.');
    if (!paths.includes(resolved)) paths.push(resolved);
  }
  // OMP treats ordinary --extension load failures as notifications. A required
  // policy must use the native fatal-on-load-error allowlist instead.
  return paths.flatMap(file => ['--trusted-extension', file]);
}

// OMP configuration and trusted extensions influence behavior before the
// restored session begins. An already-authorized crash recovery must not
// silently apply changed launch inputs.
async function snapshotLaunchFiles(root, profile, extensionArguments, extraArguments, ompPath) {
  // The trusted extension imports the policy from src. Pin its implementation
  // too, so a package replacement cannot silently inherit a launch receipt.
  const source = path.dirname(fileURLToPath(import.meta.url));
  const modules = (await readdir(source)).filter(file => file.endsWith('.mjs')).sort();
  const files = [profile, ompPath, fileURLToPath(upstreamFile), ...modules.map(file => path.join(source, file))];
  for (let index = 1; index < extensionArguments.length; index += 2) files.push(extensionArguments[index]);
  for (let index = 0; index < extraArguments.length && extraArguments[index] !== '--'; index++) {
    const option = extraArguments[index];
    if (option === '--config') files.push(extraArguments[++index]);
    else if (option.startsWith('--config=')) files.push(option.slice('--config='.length));
  }
  const snapshots = [];
  for (const file of new Set(files.map(item => path.resolve(root, item)))) {
    const target = await realpath(file);
    const before = await stat(target, { bigint: true });
    if (!before.isFile()) throw new Error('Unsupported launch input');
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(target)) digest.update(chunk);
    const after = await stat(target, { bigint: true });
    const identity = meta => [meta.dev, meta.ino, meta.size, meta.mtimeNs, meta.ctimeNs].map(String).join(':');
    if (identity(before) !== identity(after) || target !== await realpath(file)) throw new Error('Launch input changed');
    snapshots.push([file, target, identity(before), digest.digest('hex')]);
  }
  return JSON.stringify(snapshots);
}

async function launchOmp(root, profile, stage, extensionArguments, extraArguments, { connectOnly = false, config, assessment, autoRecover = true, initialInput, disk } = {}) {
  const headlessPrint = !connectOnly && isHeadlessPrint(extraArguments, process.stdin.isTTY === true);
  const ompPath = await findExecutable('omp');
  if (!ompPath) throw new Error('omp is not installed or is not on PATH. Install the pinned executor before live start.');
  const { omp: pinned } = JSON.parse(await readFile(upstreamFile, 'utf8'));
  const { stdout } = await exec(ompPath, ['--version'], { cwd: root, timeout: 5000, maxBuffer: 4096 });
  const installed = /^omp\/(\d+\.\d+\.\d+)$/u.exec(stdout.trim())?.[1];
  if (installed !== pinned.packageVersion) {
    throw new Error(`This adapter requires the verified OMP ${pinned.packageVersion}; detected ${installed ?? 'an unrecognized version'}.`);
  }
  // Diagnostic setup needs login/catalog commands only. Empty skills and no
  // active eval tool remove the native skill/MCP hint-compression entry points;
  // the policy still blocks foreground prompts and tool calls. Working sessions
  // retain their normal skills/tools. No monetary cap is applied.
  const diagnosticArguments = connectOnly ? ['--no-skills', '--tools', 'read'] : [];
  // The pinned host can compress skill/MCP hints before extension hooks in
  // non-interactive mode. Install its no-selection sentinel before construction.
  // Keep user settings on disk intact and put this overlay after user overlays.
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'ai-setup-launch-'));
  const overlay = path.join(temporary, 'helper-guard.json');
  try {
    await writeFile(overlay, `${JSON.stringify(NATIVE_HINT_QUARANTINE)}\n`, { flag: 'wx', mode: 0o600 });
    let recoverable = autoRecover && !connectOnly;
    let inputs, journal;
    if (disk) {
      journal = disk.journal;
      inputs = await snapshotLaunchFiles(root, profile, extensionArguments, extraArguments, ompPath);
      if (disk.digest !== launchDigest(inputs, extraArguments)) throw new Error('Watched launch inputs changed.');
    } else if (recoverable) {
      try {
        restartArgs(extraArguments, path.join(temporary, 'resume-validation.jsonl'));
        inputs = await snapshotLaunchFiles(root, profile, extensionArguments, extraArguments, ompPath);
        journal = await createJournal(root);
      }
      catch {
        recoverable = false;
        process.stderr.write('ai-setup: Automatic recovery unavailable for these launch options or local storage. Continuing without restart.\n');
      }
    }
    // Do not trust recovery metadata inherited from another launcher.
    const childEnv = { ...process.env };
    const supervised = childEnv.AI_SETUP_SUPERVISED === '1' && process.send && process.connected;
    delete childEnv.AI_SETUP_SUPERVISED;
    delete childEnv.AI_SETUP_JOURNAL;
    delete childEnv.AI_SETUP_RECOVERY;
    childEnv.AI_SETUP_REQUEST_MODE = JSON.stringify(launchRequestMode(extraArguments));
    childEnv.AI_SETUP_TRANSPORTS = JSON.stringify([...new Set((config?.models ?? []).filter(m => m.enabled).map(m => m.provider))]);
    childEnv.AI_SETUP_LIVE_RPC = !connectOnly && isRpcLaunch(extraArguments) ? '1' : '0';
    if (!connectOnly) childEnv.PI_CODEX_WEBSOCKET = '0';
    Object.assign(childEnv, { AI_SETUP_CONFIG: profile, AI_SETUP_STAGE: stage, AI_SETUP_CONNECT_ONLY: connectOnly ? '1' : '0',
      AI_SETUP_WORK_ASSESSMENT: assessment ? JSON.stringify(assessment) : '', PI_SMOL_MODEL: 'default' });
    if (journal) childEnv.AI_SETUP_JOURNAL = journal;
    // Explicit single-shot mode without a controlling stdin only. Interactive
    // sessions must keep their terminal and normal foreground signal delivery.
    const isolated = Boolean(journal && (disk || !process.stdin.isTTY) && process.platform !== 'win32' &&
      isHeadlessPrint(extraArguments, true));
    if (supervised && !isolated) throw new Error('Cannot supervise a launch without a restartable journal.');
    if (isolated && !disk) {
      try { await registerLaunch(journal, launchDigest(inputs, extraArguments)); }
      catch (error) {
        if (supervised) throw error;
        process.stderr.write('ai-setup: External supervision unavailable for this launch.\n');
      }
      if (supervised) await new Promise((resolve, reject) =>
        process.send({ channel: 'ai-setup.launch', journal }, error => error ? reject(error) : resolve()));
    }
    let child;
    let interrupted;
    const exitedPids = new Set();
    const signalChild = signal => {
      if (child && child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    const interrupt = signal => {
      interrupted ??= signal;
      if (isolated) {
        try { preventRestart(journal); }
        catch { process.stderr.write('ai-setup: Could not persist the launcher interruption. Inspect saved work.\n'); }
      }
      if (signal !== 'SIGINT' || !process.stdin.isTTY || disk) signalChild(signal);
    };
    const onInterrupt = () => interrupt('SIGINT');
    const onTerminate = () => interrupt('SIGTERM');
    const onHangup = () => interrupt('SIGHUP');
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onTerminate);
    process.on('SIGHUP', onHangup);
    const cleanup = () => {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
      process.off('SIGHUP', onHangup);
    };
    const run = (argumentsForRun, recovery) => new Promise((resolve, reject) => {
      if (recovery) {
        disk?.signal.throwIfAborted();
        assertRestartAllowed(journal);
      }
      const delimiter = argumentsForRun.indexOf('--');
      const options = delimiter < 0 ? argumentsForRun : argumentsForRun.slice(0, delimiter);
      const messages = delimiter < 0 ? [] : argumentsForRun.slice(delimiter);
      // The boundary keeps a dangling forwarded option from consuming our
      // mandatory helper guard. Retain the same guard for the resumed process.
      const forwardInput = initialInput !== undefined && !recovery;
      let blockedAdmission;
      child = spawn(ompPath, [...extensionArguments, ...diagnosticArguments, '--no-title', ...options,
        '--omp-profile-boundary', '--config', overlay, '--smol', 'default', ...messages], {
        cwd: root, stdio: [disk ? 'ignore' : initialInput === undefined ? 'inherit' : forwardInput ? 'pipe' : 'ignore', 'inherit', 'inherit', 'ipc'], shell: false,
        env: { ...childEnv, AI_SETUP_RECOVERY: recovery ?? '' }, detached: isolated,
      });
      child.on('message', message => { blockedAdmission ??= admissionDiagnostic(message); });
      if (forwardInput) {
        // The native process can close stdin early on its own validation error.
        child.stdin.on('error', () => {});
        child.stdin.end(initialInput);
      }
      const pid = child.pid;
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (Number.isSafeInteger(pid) && pid > 0) exitedPids.add(pid);
        child = undefined;
        resolve({ code, signal, pid, blockedAdmission });
      });
    });
    const status = outcome => outcome.code ?? (Number.isInteger(os.constants.signals[outcome.signal])
      ? 128 + os.constants.signals[outcome.signal] : 1);
    try {
      if (disk) await disk.checkReservation();
      let outcome = disk ? await run(restartArgs(extraArguments, disk.sessionPath), JSON.stringify(disk.ticket)) : await run(extraArguments);
      let crashRevision;
      for (let attempt = 1; recoverable && !interrupted &&
          ['SIGKILL', 'SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGILL'].includes(outcome.signal); attempt++) {
        if (attempt > maxRestarts) {
          process.stderr.write('ai-setup: Automatic restart limit reached. Inspect the saved session and effects before continuing.\n');
          break;
        }
        const { pid } = outcome;
        let recovered, nextArguments;
        try {
          recovered = await inspectCrash({ root, journal, pid });
          if (inputs !== await snapshotLaunchFiles(root, profile, extensionArguments, extraArguments, ompPath)) {
            throw new Error('Launch inputs changed');
          }
          const checkedVersion = await exec(ompPath, ['--version'], { cwd: root, timeout: 5000, maxBuffer: 4096 });
          if (checkedVersion.stdout.trim() !== `omp/${pinned.packageVersion}`) throw new Error('OMP version changed');
          // Rebuild from the original flags. Never accumulate recovery prompts.
          nextArguments = restartArgs(extraArguments, recovered.sessionPath);
        } catch {
          process.stderr.write('ai-setup: Automatic recovery stopped. Inspect the saved session and effects before continuing.\n');
          break;
        }
        // Give already pending signal events a turn before starting another
        // native process. The recovery claim still checks the saved revision.
        await new Promise(resolve => setImmediate(resolve));
        if (interrupted) {
          if (isolated) crashRevision = recovered.revision;
          break;
        }
        process.stderr.write(`ai-setup: Restarting the interrupted OMP session after checking its operation journal (${attempt}/${maxRestarts}).\n`);
        outcome = await run(nextArguments, JSON.stringify({ pid, revision: recovered.revision, evidence: recovered.evidence,
          ...(disk && { supervisorToken: disk.ticket.supervisorToken }) }));
      }
      if (interrupted && journal && exitedPids.size) {
        try {
          const pids = [...exitedPids];
          const recorded = await markInterruptedRecovery({ project: root, journal, exitedPids: pids, signal: interrupted,
            crashRevision, confirmDrain: ownerId => confirmOmpDrain({ ompPath, version: pinned.packageVersion, pids, journal, ownerId }) });
          if (recorded?.result.drained) process.stderr.write('ai-setup: Cancellation confirmed. Reconcile interrupted file effects before explicit resume.\n');
          else if (recorded) process.stderr.write('ai-setup: Interruption recorded. Inspect the saved session and owned work before continuing.\n');
          else process.stderr.write('ai-setup: Interruption observed. The saved task state was not changed; inspect it before continuing.\n');
        } catch {
          process.stderr.write('ai-setup: Could not record interruption. Inspect the saved session and owned work before continuing.\n');
        }
      }
      if (isolated && !interrupted) {
        // A launcher which observed a runner failure must not look like a
        // vanished launcher to another watcher after it exits.
        const saved = (await readState()).projects[root];
        if (saved?.operationJournal === journal && exitedPids.has(saved.pid) && saved.status === 'running') {
          preventRestart(journal);
        }
      }
      if (!interrupted && headlessPrint && outcome.code === 0 && outcome.blockedAdmission) {
        process.stderr.write(`ai-setup: ${outcome.blockedAdmission}\n`);
        return 2;
      }
      return interrupted && outcome.code !== 0 ? 128 + os.constants.signals[interrupted] : status(outcome);
    } finally { cleanup(); }
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

// A monitored launch keeps one foreground process independent of both the
// ordinary start launcher and the executor. A separate watch can also join
// that journal or recover it from disk if the monitor itself was lost.
async function monitor(root, flags, forwarded, original) {
  const seconds = pollSeconds(flags);
  const args = !original && !forwarded.length ? ['--print'] : forwarded;
  if (!isHeadlessPrint(args, true) || flags['no-auto-recover'] || process.platform === 'win32')
    throw new Error('Supervision requires a restartable --print, --mode text or --mode json launch on macOS or Linux.');
  const profile = configPath(flags);
  const config = await loadConfig(profile);
  const extensions = await trustedExtensionArguments(config, args);
  const ompPath = await findExecutable('omp');
  if (!ompPath) throw new Error('Cannot locate the pinned OMP executor.');
  const { omp } = JSON.parse(await readFile(upstreamFile, 'utf8'));
  const digest = launchDigest(await snapshotLaunchFiles(root, profile, extensions, args, ompPath), args);
  const controller = new AbortController();
  const { signal } = controller;
  let child, journal, interruption;
  const stop = name => {
    interruption ??= name;
    controller.abort();
    if (child && child.exitCode === null && !child.signalCode) child.kill(name);
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(name => [name, () => stop(name)]);
  for (const [name, handler] of signals) process.on(name, handler);
  try {
    if (original) {
      const outcome = await new Promise((resolve, reject) => {
        child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...original], {
          env: { ...process.env, AI_SETUP_SUPERVISED: '1' },
          stdio: [process.stdin.isTTY ? 'ignore' : 'inherit', 'inherit', 'inherit', 'ipc'],
        });
        child.on('message', data => {
          if (data?.channel === 'ai-setup.launch') journal = data.journal;
        });
        child.once('error', reject);
        child.once('close', (code, killed) => { child = undefined; resolve({ code, killed }); });
      });
      const state = (await readState()).projects[root];
      if (!interruption && journal && state?.operationJournal === journal &&
          ['stopping', 'needs_reconcile'].includes(state.status) && outcome.code === 0) {
        process.stderr.write('ai-setup: Supervised work requires inspection before continuing.\n');
        return 2;
      }
      if (interruption || !journal || state?.operationJournal !== journal ||
          !['running', 'waiting'].includes(state.status) ||
          (state.status === 'running' && !['SIGKILL', 'SIGSEGV', 'SIGBUS', 'SIGILL', 'SIGABRT'].includes(outcome.killed))) {
        return outcome.code ?? 128 + (os.constants.signals[outcome.killed] ?? 0);
      }
    }
    return await watchProject({ root, config, journal, digest, ompPath, version: omp.packageVersion,
      pollMs: seconds * 1000, signal,
      probe: async options => (await import('./wake-usage.mjs')).probeWake({ ...options, dispatcher: createDispatcher() }),
      launch: disk => launchOmp(root, profile, disk.saved.stage, extensions, args,
        { config, assessment: disk.saved.workAssessment, disk: { ...disk, signal, digest } }),
    });
  } catch (error) {
    if (interruption) return 128 + os.constants.signals[interruption];
    throw error;
  } finally {
    for (const [name, handler] of signals) process.off(name, handler);
  }
}

function pollSeconds(flags) {
  const seconds = Number(flags['poll-seconds'] ?? 60);
  if (!Number.isSafeInteger(seconds) || seconds < 5 || seconds > 86400)
    throw new Error('Choose a quota polling interval between 5 and 86400 seconds.');
  return seconds;
}

async function main(argv) {
  const parsed = parse(argv);
  if (parsed.help) { process.stdout.write(help); return 0; }
  if (parsed.version) {
    if (parsed.versionJson) print(await inspectBuild());
    else process.stdout.write(`ai-setup/${JSON.parse(await readFile(packageFile, 'utf8')).version}\n`);
    return 0;
  }
  const { command, flags, positionals, passthrough } = parsed;
  const root = path.resolve(positionals[0] ?? '.');
  if (command === 'setup') return setup(flags);
  if (command === 'attach') {
    print(await attachProject(root, { apply: flags.apply === true, requiredChecks: flags['require-check'] }));
    return 0;
  }
  if (command === 'guide') {
    if (flags.path) process.stdout.write(`${await realpath(guideFile)}\n`);
    else process.stdout.write(await readFile(guideFile, 'utf8'));
    return 0;
  }
  if (command === 'connect') {
    const projectRoot = await realpath(root);
    if (!(await stat(projectRoot)).isDirectory()) throw new Error('Project root must be a directory.');
    const profile = configPath(flags);
    const config = await loadConfig(profile);
    const extensionArguments = await trustedExtensionArguments(config, []);
    if (flags['dry-run']) {
      print({ mode: 'dry-run', status: 'configuration_session_ready', project: projectRoot, config: profile,
        extension, trustedExtensionCount: extensionArguments.length / 2, inferenceAllowed: false,
        note: 'No process was started. Native login and /flow-catalog are available in a live connect session.' });
      return 0;
    }
    process.stderr.write('Configuration session: use native OMP login and /flow-catalog, then edit your local profile. Development prompts are blocked in this session.\n');
    return launchOmp(projectRoot, profile, 'plan', extensionArguments, [], { connectOnly: true });
  }
  if (command === 'init') { print(await initProject(root)); return 0; }
  if (command === 'context') { process.stdout.write(`${(await loadProjectContext(root)).context}\n`); return 0; }
  if (command === 'doctor') return doctor(root, flags);
  if (command === 'profile-init') {
    const target = path.resolve(positionals[0]);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try { await writeFile(target, await readFile(profileExample), { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if (error.code === 'EEXIST') throw new Error('The profile already exists and was not changed.');
      throw error;
    }
    print({ created: target, enabledModels: 0, next: 'Add verified subscription model IDs and local account/pool aliases before live start.' });
    return 0;
  }
  if (command === 'plan') {
    const config = await loadConfig(configPath(flags));
    const assessment = await workAssessment(flags, 'feature');
    const plan = deriveWorkPlan(assessment);
    const quotas = await quotaInput(flags);
    const stages = Object.fromEntries(Object.keys(plan.stages).map(stage => {
      const request = buildWorkRequest(config, stage, assessment);
      return [stage, { ...plan.stages[stage], ...request,
        rationale: config.stages[stage]
          ? [`Explicit profile constraints and task requirements produce the applied ${request.minTier}–${request.maxTier} range, capabilities and context shown here.`]
          : plan.stages[stage].rationale,
        request, ...displayDecision(selectModel({ models: config.models, quotas, request, policy: config.routing })) }];
    }));
    print({ mode: 'dry-run', policyRevision: config.revision, ...plan, stages,
      note: 'Preview only. Stage candidates share subscription pools; they are not independent quota allocations. Actual writer identities, reviewer independence and live availability are checked in the session.' });
    return 0;
  }
  if (command === 'route') {
    const config = await loadConfig(configPath(flags));
    const quotas = await quotaInput(flags);
    const stage = flags.stage ?? 'implement';
    const assessment = await workAssessment(flags);
    const overrides = flags.previous ? { previousModelId: flags.previous, samePhase: true } : {};
    const request = assessment ? buildWorkRequest(config, stage, assessment, overrides) : buildRequest(config, stage, overrides);
    const decision = selectModel({ models: config.models, quotas, request, policy: config.routing });
    print({
      mode: 'dry-run', stage, ...(assessment ? { assessment } : {}), policyRevision: config.revision, ...displayDecision(decision),
    });
    return decision.status === 'selected' ? 0 : 2;
  }
  if (command === 'check') {
    if (!passthrough.length) throw new Error('Supply the check executable after --.');
    const context = await currentTask(root, flags.task);
    const timeoutMs = flags.timeout === undefined ? 120000 : Number(flags.timeout);
    const evidence = await runCheck({ root: context.root, taskId: context.active.id, command: passthrough[0], args: passthrough.slice(1), timeoutMs });
    if (evidence.diagnostics.stdout) process.stdout.write(evidence.diagnostics.stdout);
    if (evidence.diagnostics.stderr) process.stderr.write(evidence.diagnostics.stderr);
    if (evidence.diagnostics.truncated) process.stderr.write('\nCheck output was truncated; raw output was not saved.\n');
    const { diagnostics, ...savedMetadata } = evidence;
    if (diagnostics.stdout && !diagnostics.stdout.endsWith('\n')) process.stdout.write('\n');
    print(savedMetadata);
    return evidence.status === 'passed' ? 0 : 1;
  }
  if (command === 'verify') {
    if (!flags.evidence) throw new Error('--evidence is required.');
    const context = await currentTask(root, flags.task);
    const evidence = JSON.parse(await readFile(path.resolve(context.root, flags.evidence), 'utf8'));
    const result = await verifyEvidence({ root: context.root, evidence, taskId: context.active.id });
    print(result);
    return result.valid ? 0 : 2;
  }
  if (command === 'queue') {
    print(await inspectQueue(flags.directory ? path.resolve(flags.directory) : undefined));
    return 0;
  }
  if (command === 'priority') {
    if (!/^(?:0|[1-9]\d?|100)$/.test(flags.value ?? '')) throw new Error('Supply --value from 0 to 100.');
    const { state, result } = await setPriority({ directory: flags.directory ? path.resolve(flags.directory) : undefined,
      project: root, priority: Number(flags.value) });
    print({ project: result.project, priority: result.priority, revision: state.revision });
    return 0;
  }
  if (command === 'state') {
    const state = await readState(flags.directory ? path.resolve(flags.directory) : undefined);
    print({ dispatcher: 'inspection_only', note: 'Use watch or start --supervise for eligible print sessions. This command never dispatches work.', state, recoveryCandidates: recoveryCandidates(state) });
    return 0;
  }
  if (command === 'watch') {
    const project = await realpath(root);
    if (flags.pause || flags.cancel || flags.revision !== undefined) {
      if (Boolean(flags.pause) === Boolean(flags.cancel) || passthrough.length || !/^[1-9]\d*$/.test(flags.revision ?? ''))
        throw new Error('Use watch --pause or --cancel with --revision N for a drained wait.');
      const status = flags.pause ? 'paused' : 'cancelled';
      const result = await stopWait(project, Number(flags.revision), status);
      print({ status, revision: result.state.revision });
      return 0;
    }
    return monitor(project, flags, passthrough);
  }
  if (command === 'start') {
    const context = await loadProjectContext(root);
    const profile = configPath(flags);
    const config = await loadConfig(profile);
    const extensionArguments = await trustedExtensionArguments(config, passthrough);
    requestMode(config.omp, launchRequestMode(passthrough));
    const stage = flags.stage ?? 'plan';
    if (!context.active && !['plan', 'research'].includes(stage)) {
      throw new Error('Without an active task, start with plan or research and describe your request in chat. The coordinator records and activates the task before implementation.');
    }
    const assessment = await workAssessment(flags);
    const request = buildStageRequest(config, stage, { intake: !context.active, assessment });
    const eligibility = selectModel({ models: config.models, quotas: [], request, policy: { ...config.routing, allowUnknown: true } });
    if (eligibility.status !== 'selected') {
      print({ mode: flags['dry-run'] ? 'dry-run' : 'live', status: 'blocked', stage, stageRequirements: request,
        reason: 'No enabled subscription model meets this stage. Complete the local profile first.', details: eligibility.reason });
      return 2;
    }
    if (flags['poll-seconds'] !== undefined && !flags.supervise) throw new Error('--poll-seconds requires --supervise.');
    if (flags.supervise) {
      pollSeconds(flags);
      if (flags['no-auto-recover'] || !isHeadlessPrint(passthrough, true))
        throw new Error('--supervise requires a restartable print session.');
      restartArgs(passthrough, '/checkpoint.jsonl');
    }
    if (flags['dry-run']) {
      print({ mode: 'dry-run', status: 'launch_ready', workMode: context.active ? 'work' : 'intake', executable: 'omp', extension, trustedExtensionCount: extensionArguments.length / 2, project: context.root, config: profile, stage,
        stageRequirements: request, ...(assessment ? { workAssessment: assessment, reviewRequired: deriveWorkPlan(assessment).reviewRequired } : {}),
        taskId: context.active?.id ?? null, enabledModels: config.models.filter(model => model.enabled).length, forwardedArguments: passthrough.length,
        ...(!context.active ? { next: 'Describe the desired change in chat. The coordinator handles task files and work classification before implementation.' } : {}),
        note: 'No process or provider call was started. Live quota, authentication and OMP integration are still to be checked.' });
      return 0;
    }
    if (flags.supervise) {
      const start = ['start', context.root, '--config', profile, '--stage', stage];
      for (const name of ['work', 'assessment']) if (flags[name]) start.push('--' + name, flags[name]);
      return monitor(context.root, flags, passthrough, [...start, '--', ...passthrough]);
    }
    let initialInput;
    if (needsResumePrintInput(passthrough)) {
      const chunks = [];
      if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
      initialInput = Buffer.concat(chunks);
      if (!initialInput.toString('utf8').trim()) {
        let saved, lostOwner = false;
        try {
          const state = await readState();
          saved = state.projects[context.root];
          lostOwner = recoveryCandidates(state).some(candidate => candidate.project === context.root);
        } catch { /* Report unavailable state below. */ }
        const status = saved ? `Task ${saved.taskId} is recorded as ${saved.status}${saved.stage ? ` at ${saved.stage}` : ''}.`
          : 'Saved project state is unavailable.';
        const owner = lostOwner ? ' The saved owner process is absent; inspect its effects before resuming.' : '';
        throw new Error(`The resumed print session has no continuation message. ${status}${owner} Inspect ai-setup state, then provide a message or use an interactive session.`);
      }
    }
    return launchOmp(context.root, profile, stage, extensionArguments, passthrough, { config, assessment, autoRecover: !flags['no-auto-recover'], initialInput });
  }
  throw new Error(`Command not implemented: ${command}.`);
}

try { process.exitCode = await main(process.argv.slice(2)); }
catch (error) {
  process.stderr.write(`ai-setup: ${errorText(error)}\n`);
  process.exitCode = 2;
}
