import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Optional evaluator, never installed with the package. The model responder is
// external; this launcher neither authenticates nor calls a provider endpoint.
const root = fileURLToPath(new URL('../../', import.meta.url));
const [runtimeArg, configArg] = process.argv.slice(2);
let temporary;
try {
  if (!runtimeArg || !configArg || process.argv.length !== 4) {
    throw new Error('Usage: node scripts/eval/run.mjs /path/to/omp-runtime /absolute/path/to/eval-config.json');
  }
  const runtime = await realpath(resolve(runtimeArg));
  const configuration = JSON.parse(await readFile(resolve(configArg), 'utf8'));
  configuration.launcherSha256 = createHash('sha256').update(await readFile(fileURLToPath(import.meta.url))).digest('hex');
  if (!isAbsolute(configuration.project ?? '') || !isAbsolute(configuration.output ?? '')) {
    throw new Error('project and output must be absolute paths');
  }
  configuration.project = await realpath(configuration.project);
  await mkdir(configuration.output, { recursive: true, mode: 0o700 });
  configuration.output = await realpath(configuration.output);
  const inside = (parent, child) => { const rel = relative(parent, child); return rel === '' || !rel.startsWith('..') && !isAbsolute(rel); };
  if (inside(root, configuration.project) || inside(configuration.project, root)) throw new Error('Use an isolated fixture project, not the ai-setup checkout or its parent');
  if (inside(configuration.project, configuration.output) || inside(root, configuration.output)) throw new Error('Keep raw eval output outside both the fixture project and ai-setup checkout');
  if (configuration.usageFixture !== undefined) {
    if (!isAbsolute(configuration.usageFixture)) throw new Error('usageFixture must be an absolute operator-owned file path');
    configuration.usageFixture = await realpath(configuration.usageFixture);
    if (inside(configuration.project, configuration.usageFixture) || inside(root, configuration.usageFixture)) {
      throw new Error('Keep synthetic quota control outside the fixture project and ai-setup checkout');
    }
  }
  const bun = join(runtime, 'node_modules', '.bin', 'bun');
  await access(bun);
  const installed = JSON.parse(await readFile(join(runtime, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'package.json'), 'utf8'));
  const pinned = JSON.parse(await readFile(join(root, 'config', 'upstream.json'), 'utf8'));
  if (installed.version !== pinned.omp.packageVersion) throw new Error(`Expected OMP ${pinned.omp.packageVersion}, found ${installed.version}`);
  temporary = await mkdtemp(join(runtime, '.ai-setup-eval-'));
  const agentDir = join(temporary, 'agent');
  await mkdir(agentDir, { mode: 0o700 });
  await copyFile(join(root, 'scripts', 'eval', 'omp-bridge.ts'), join(temporary, 'bridge.ts'));
  await writeFile(join(temporary, 'config.json'), JSON.stringify(configuration), { mode: 0o600 });
  const inherited = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR'];
  const env = Object.fromEntries(inherited.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  Object.assign(env, { PI_CODING_AGENT_DIR: agentDir, AI_SETUP_REPO_ROOT: root,
    AI_SETUP_EVAL_CONFIG: join(temporary, 'config.json'), NO_COLOR: '1', TERM: 'dumb' });
  const totalTimeoutMs = configuration.totalTimeoutMs ?? 2_700_000;
  if (!Number.isInteger(totalTimeoutMs) || totalTimeoutMs < 10_000 || totalTimeoutMs > 7_200_000) throw new Error('totalTimeoutMs must be 10 seconds to 2 hours');
  const code = await new Promise((resolveRun, reject) => {
    const child = spawn(bun, [join(temporary, 'bridge.ts')], { cwd: runtime, env, stdio: 'inherit', shell: false });
    const timeout = setTimeout(() => child.kill('SIGTERM'), totalTimeoutMs + 15_000);
    const kill = setTimeout(() => child.kill('SIGKILL'), totalTimeoutMs + 25_000);
    const forward = signal => child.kill(signal);
    const onInt = () => forward('SIGINT'), onTerm = () => forward('SIGTERM');
    process.on('SIGINT', onInt); process.on('SIGTERM', onTerm);
    const cleanup = () => { clearTimeout(timeout); clearTimeout(kill); process.off('SIGINT', onInt); process.off('SIGTERM', onTerm); };
    child.once('error', error => { cleanup(); reject(error); });
    child.once('close', (exitCode, signal) => { cleanup(); signal ? reject(new Error(`Evaluation stopped by ${signal}`)) : resolveRun(exitCode ?? 1); });
  });
  process.exitCode = code;
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
} finally {
  if (temporary) await rm(temporary, { recursive: true, force: true });
}
