#!/usr/bin/env node
import { constants } from 'node:fs';
import { access, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { initProject, loadProjectContext } from './project.mjs';
import { runCheck, verifyEvidence } from './evidence.mjs';
import { buildRequest, loadConfig } from './config.mjs';
import { selectModel } from './routing.mjs';
import { readState, recoveryCandidates } from './state.mjs';

const exec = promisify(execFile);
const extension = fileURLToPath(new URL('../extensions/omp/index.ts', import.meta.url));
const profileExample = new URL('../config/profile.example.json', import.meta.url);
const upstreamFile = new URL('../config/upstream.json', import.meta.url);
const schemas = {
  init: { positionals: 1, flags: {} },
  context: { positionals: 1, flags: {} },
  doctor: { positionals: 1, flags: { config: 'value' } },
  'profile-init': { positionals: 1, requiredPositionals: 1, flags: {} },
  route: { positionals: 0, flags: { config: 'value', quotas: 'value', stage: 'value', previous: 'value' } },
  check: { positionals: 1, flags: { task: 'value', timeout: 'value' }, passthrough: true },
  verify: { positionals: 1, flags: { evidence: 'value', task: 'value' } },
  state: { positionals: 0, flags: { directory: 'value' } },
  start: { positionals: 1, flags: { config: 'value', stage: 'value', 'dry-run': 'boolean' }, passthrough: true },
};

const help = `ai-setup — local subscription workflow

Usage:
  ai-setup init [project]
  ai-setup context [project]
  ai-setup doctor [project] [--config profile.json]
  ai-setup profile-init <profile.json>
  ai-setup route --config profile.json [--quotas quotas.json] [--stage implement] [--previous provider/model]
  ai-setup check [project] [--task ID] [--timeout milliseconds] -- <executable> [args...]
  ai-setup verify [project] --evidence report.json [--task ID]
  ai-setup state [--directory path]
  ai-setup start [project] --config profile.json [--stage plan] [--dry-run] [-- <omp args...>]

Project defaults to the current directory. Configuration can also come from AI_SETUP_CONFIG.
route is always an offline dry run; quota files contain a JSON array of normalized snapshots.
check executes an explicitly supplied command without a shell. verify checks saved evidence freshness.
start checks the pinned OMP version and requires this policy extension to load successfully.
Additional observer extensions belong in omp.trustedExtensions in the local profile. start does not install or authenticate.
state is inspection only: crash recovery dispatch and automatic restart are not implemented yet.
Use --help with any command for this help. Offline setup commands do not request provider data.
check runs the executable you supply; its own behavior and external calls remain your choice.
`;

function parse(argv) {
  if (!argv.length || ['--help', '-h', 'help'].includes(argv[0])) return { help: true };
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
    const flagMatch = token.match(/^--([a-z][a-z-]*)(?:=(.*))?$/u);
    const name = flagMatch?.[1];
    const kind = Object.hasOwn(schema.flags, name) ? schema.flags[name] : null;
    if (!kind) throw new Error(`Unknown flag for ${command}: ${token}.`);
    if (Object.hasOwn(result.flags, name)) throw new Error(`Flag --${name} was supplied more than once.`);
    if (kind === 'boolean') {
      if (flagMatch[2] !== undefined) throw new Error(`--${name} does not take a value.`);
      result.flags[name] = true;
    } else {
      const value = flagMatch[2] ?? argv[++index];
      if (value === undefined || value === '' || (flagMatch[2] === undefined && value.startsWith('--'))) throw new Error(`--${name} requires a value.`);
      result.flags[name] = value;
    }
  }
  if (result.positionals.length > schema.positionals || result.positionals.length < (schema.requiredPositionals ?? 0)) {
    throw new Error(`Unexpected or missing project/path argument for ${command}. Use --help.`);
  }
  return result;
}

const print = value => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
const errorText = error => error instanceof SyntaxError ? 'Invalid JSON input.' : error.message;

async function executable(name) {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.resolve(directory, name);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch { /* Continue through PATH without launching a program. */ }
  }
  return null;
}

function configPath(flags) {
  const configured = flags.config ?? process.env.AI_SETUP_CONFIG;
  if (!configured) throw new Error('Provide --config or AI_SETUP_CONFIG; create a local profile with profile-init first.');
  return path.resolve(configured);
}

async function currentTask(root, requestedTask) {
  const context = await loadProjectContext(root);
  if (!context.active) throw new Error('No active backlog task. Agree and expand one task in Сейчас first.');
  if (requestedTask && requestedTask !== context.active.id) throw new Error(`Task ${requestedTask} is not the active task ${context.active.id}.`);
  return context;
}

function displayModel(model) {
  if (!model) return null;
  return { id: model.id, provider: model.provider, modelId: model.modelId, poolId: model.poolId, tier: model.tier, capabilities: model.capabilities };
}

async function doctor(root, flags) {
  const result = {
    status: 'ready_for_local_start',
    runtime: { node: process.versions.node, nodeSupported: Number(process.versions.node.split('.')[0]) >= 22 },
    project: {}, config: {}, limitations: ['No account access or live provider verification was performed.'],
  };
  const [gitPath, ompPath] = await Promise.all([executable('git'), executable('omp')]);
  result.runtime.gitAvailable = Boolean(gitPath);
  result.runtime.ompAvailable = Boolean(ompPath);
  if (gitPath) {
    try { result.runtime.gitVersion = (await exec(gitPath, ['--version'], { timeout: 5000, maxBuffer: 4096 })).stdout.trim(); }
    catch { result.runtime.gitVersion = 'unavailable'; }
  }
  try {
    const context = await loadProjectContext(root);
    result.project = { baselineAvailable: true, activeTaskId: context.active?.id ?? null };
  } catch (error) { result.project = { baselineAvailable: false, issue: errorText(error) }; }
  try {
    const config = await loadConfig(configPath(flags));
    result.config = {
      valid: true, revision: config.revision, models: config.models.length,
      enabledModels: config.models.filter(model => model.enabled).length,
      pools: new Set(config.models.map(model => model.poolId)).size,
      stages: Object.keys(config.stages),
    };
  } catch (error) { result.config = { valid: false, issue: errorText(error) }; }
  const ready = result.runtime.nodeSupported && result.runtime.gitAvailable && result.runtime.ompAvailable
    && result.project.baselineAvailable && result.project.activeTaskId && result.config.valid && result.config.enabledModels;
  if (!ready) result.status = 'needs_setup';
  print(result);
  return ready ? 0 : 2;
}

async function trustedExtensionArguments(config, extraArguments) {
  const optionArguments = extraArguments.slice(0, extraArguments.indexOf('--') < 0 ? undefined : extraArguments.indexOf('--'));
  if (optionArguments.some(arg => /^(?:--(?:extension|hook|trusted-extension)(?:=|$)|-e(?:=|$))/u.test(arg))) {
    throw new Error('Configure additional extension files in omp.trustedExtensions; forwarding extension-loading flags would conflict with the required policy.');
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

async function launchOmp(root, profile, stage, extensionArguments, extraArguments) {
  const ompPath = await executable('omp');
  if (!ompPath) throw new Error('omp is not installed or is not on PATH. Install the pinned executor before live start.');
  const { omp: pinned } = JSON.parse(await readFile(upstreamFile, 'utf8'));
  const { stdout } = await exec(ompPath, ['--version'], { cwd: root, timeout: 5000, maxBuffer: 4096 });
  const installed = /^omp\/(\d+\.\d+\.\d+)$/u.exec(stdout.trim())?.[1];
  if (installed !== pinned.packageVersion) {
    throw new Error(`This adapter requires the verified OMP ${pinned.packageVersion}; detected ${installed ?? 'an unrecognized version'}.`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(ompPath, [...extensionArguments, ...extraArguments], {
      cwd: root, stdio: 'inherit', shell: false,
      env: { ...process.env, AI_SETUP_CONFIG: profile, AI_SETUP_STAGE: stage },
    });
    // The interactive child shares the terminal's process group. Do not send a
    // second SIGINT after the terminal already delivered it to the child.
    const onInterrupt = () => {};
    const onTerminate = () => child.kill('SIGTERM');
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onTerminate);
    const cleanup = () => {
      process.off('SIGINT', onInterrupt);
      process.off('SIGTERM', onTerminate);
    };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', (code, signal) => {
      cleanup();
      resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1));
    });
  });
}

async function main(argv) {
  const parsed = parse(argv);
  if (parsed.help) { process.stdout.write(help); return 0; }
  const { command, flags, positionals, passthrough } = parsed;
  const root = path.resolve(positionals[0] ?? '.');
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
  if (command === 'route') {
    const config = await loadConfig(configPath(flags));
    const quotas = flags.quotas ? JSON.parse(await readFile(path.resolve(flags.quotas), 'utf8')) : [];
    if (!Array.isArray(quotas)) throw new Error('Quota input must be a JSON array of normalized snapshots.');
    const stage = flags.stage ?? 'implement';
    const request = buildRequest(config, stage, flags.previous ? { previousModelId: flags.previous, samePhase: true } : {});
    const decision = selectModel({ models: config.models, quotas, request, policy: config.routing });
    print({
      mode: 'dry-run', stage, policyRevision: config.revision, ...decision,
      selected: displayModel(decision.selected),
      candidates: decision.candidates.map(candidate => ({ ...candidate, model: displayModel(candidate.model) })),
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
  if (command === 'state') {
    const state = await readState(flags.directory ? path.resolve(flags.directory) : undefined);
    print({ dispatcher: 'not_implemented', note: 'Inspection only; reconcile session history and effects before explicit recovery.', state, recoveryCandidates: recoveryCandidates(state) });
    return 0;
  }
  if (command === 'start') {
    const context = await currentTask(root);
    const profile = configPath(flags);
    const config = await loadConfig(profile);
    const extensionArguments = await trustedExtensionArguments(config, passthrough);
    const stage = flags.stage ?? 'plan';
    const request = buildRequest(config, stage);
    const eligibility = selectModel({ models: config.models, quotas: [], request, policy: { ...config.routing, allowUnknown: true } });
    if (eligibility.status !== 'selected') {
      print({ mode: flags['dry-run'] ? 'dry-run' : 'live', status: 'blocked', stage, reason: 'No enabled subscription model meets this stage. Complete the local profile first.', details: eligibility.reason });
      return 2;
    }
    if (flags['dry-run']) {
      print({ mode: 'dry-run', status: 'launch_ready', executable: 'omp', extension, trustedExtensionCount: extensionArguments.length / 2, project: context.root, config: profile, stage, taskId: context.active.id, enabledModels: config.models.filter(model => model.enabled).length, forwardedArguments: passthrough.length, note: 'No process or provider call was started. Live quota, authentication and OMP integration are still to be checked.' });
      return 0;
    }
    return launchOmp(context.root, profile, stage, extensionArguments, passthrough);
  }
  throw new Error(`Command not implemented: ${command}.`);
}

try { process.exitCode = await main(process.argv.slice(2)); }
catch (error) {
  process.stderr.write(`ai-setup: ${errorText(error)}\n`);
  process.exitCode = 2;
}
