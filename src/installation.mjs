import { constants } from 'node:fs';
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const example = new URL('../config/profile.example.json', import.meta.url);
const upstream = new URL('../config/upstream.json', import.meta.url);
export const RECOMMENDED_BUN = '1.4.4';

/** The caller's explicit profile wins. Relative XDG roots are invalid per XDG. */
export function resolveProfilePath(explicit, { env = process.env, home = os.homedir() } = {}) {
  const configured = explicit ?? (env.AI_SETUP_CONFIG?.trim() ? env.AI_SETUP_CONFIG : undefined);
  if (configured !== undefined) return path.resolve(configured);
  const configRoot = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME : path.join(home, '.config');
  return path.join(configRoot, 'ai-setup', 'profile.json');
}

/** Only a missing profile is created. Existing bytes and permissions are preserved. */
export async function setupProfile(target) {
  const resolved = path.resolve(target);
  await mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
  try {
    await writeFile(resolved, await readFile(example), { flag: 'wx', mode: 0o600 });
    return { path: resolved, action: 'created' };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return { path: resolved, action: 'preserved' };
  }
}

export async function findExecutable(name, env = process.env) {
  for (const directory of (env.PATH ?? '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.resolve(directory, name);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch { /* Continue through PATH without starting a process. */ }
  }
  return null;
}

async function versionOf(name, pattern) {
  const executable = await findExecutable(name);
  if (!executable) return { available: false, version: null, issue: 'not_found' };
  try {
    const { stdout } = await exec(executable, ['--version'], { timeout: 5000, maxBuffer: 4096 });
    const version = pattern.exec(stdout.trim())?.[1];
    return { available: true, version: version ?? null, ...(version ? {} : { issue: 'unrecognized_version' }) };
  } catch {
    // Arbitrary executable stderr is not safe profile/diagnostic metadata.
    return { available: true, version: null, issue: 'version_probe_failed' };
  }
}

function atLeast(actual, minimum) {
  if (!actual) return false;
  const left = actual.split('.').map(Number);
  const right = minimum.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

/** Read local version commands only; never install, authenticate or request usage. */
export async function inspectInstallation() {
  const pinned = JSON.parse(await readFile(upstream, 'utf8')).omp.packageVersion;
  const [git, bun, omp] = await Promise.all([
    versionOf('git', /^git version (\d+\.\d+\.\d+)/u),
    versionOf('bun', /^(\d+\.\d+\.\d+)(?:\s|$)/u),
    versionOf('omp', /^omp\/(\d+\.\d+\.\d+)$/u),
  ]);
  const node = { version: process.versions.node, supported: Number(process.versions.node.split('.')[0]) >= 22, minimum: '22' };
  Object.assign(bun, { minimum: RECOMMENDED_BUN, supported: atLeast(bun.version, RECOMMENDED_BUN) });
  Object.assign(omp, { required: pinned, supported: omp.version === pinned });
  return {
    status: node.supported && git.version && bun.supported && omp.supported ? 'ready' : 'needs_setup',
    node, git, bun, omp,
  };
}

export function runtimeInstallAction(installation) {
  return {
    reason: 'Install or select the pinned OMP runtime and keep ~/.local/bin on PATH; this command is shown, not executed.',
    command: 'npm',
    args: ['install', '--global', '--prefix', path.join(os.homedir(), '.local'), `bun@${RECOMMENDED_BUN}`, `@oh-my-pi/pi-coding-agent@${installation.omp.required}`],
  };
}
