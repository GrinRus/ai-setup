import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm, access } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkEvalBridge } from './eval/check-bridge.mjs';

// Optional compatibility check. Dependencies are explicitly installed in a
// separate runtime directory; this script never installs or authenticates.
const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = process.argv[2] && resolve(process.argv[2]);
if (!runtime || process.argv.length !== 3) {
  process.stderr.write('Usage: node scripts/check-omp-host.mjs /path/to/runtime-with-bun-and-omp\n');
  process.exitCode = 2;
} else {
  let temporary;
  try {
    const bun = join(runtime, 'node_modules', '.bin', 'bun');
    const host = join(runtime, 'node_modules', '@oh-my-pi', 'pi-coding-agent');
    await access(bun);
    const installed = JSON.parse(await readFile(join(host, 'package.json'), 'utf8'));
    const pinned = JSON.parse(await readFile(join(root, 'config', 'upstream.json'), 'utf8'));
    if (installed.version !== pinned.omp.packageVersion) throw new Error(`Expected OMP ${pinned.omp.packageVersion}, found ${installed.version}`);
    temporary = await mkdtemp(join(runtime, '.ai-setup-host-'));
    const agentDirectory = join(temporary, 'agent');
    await mkdir(agentDirectory, { mode: 0o700 });
    await copyFile(join(root, 'scripts', 'omp-host-smoke.ts'), join(temporary, 'smoke.ts'));
    await copyFile(join(root, 'scripts', 'omp-prompt-smoke.ts'), join(temporary, 'prompt-smoke.ts'));
    await copyFile(join(root, 'scripts', 'omp-routing-smoke.ts'), join(temporary, 'routing-smoke.ts'));
    await copyFile(join(root, 'scripts', 'eval', 'native-recovery-smoke.ts'), join(temporary, 'recovery-smoke.ts'));
    await copyFile(join(root, 'scripts', 'omp-usage-smoke.ts'), join(temporary, 'usage-smoke.ts'));
    const inherited = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR'];
    const env = Object.fromEntries(inherited.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    Object.assign(env, { PI_CODING_AGENT_DIR: agentDirectory, AI_SETUP_REPO_ROOT: root, NO_COLOR: '1', TERM: 'dumb' });
    const run = (args, extraEnv = {}) => new Promise((resolveRun, reject) => {
      const child = spawn(bun, args, { cwd: runtime, env: { ...env, ...extraEnv }, stdio: 'inherit', shell: false, timeout: 45000 });
      child.once('error', reject);
      child.once('close', (code, signal) => code === 0 ? resolveRun() : reject(new Error(`Host smoke failed (${signal ?? code})`)));
    });
    await run([join(host, 'dist', 'cli.js'), '--version']);
    await run([join(temporary, 'smoke.ts')]);
    await run([join(temporary, 'prompt-smoke.ts')]);
    await run([join(temporary, 'routing-smoke.ts')]);
    await run([join(temporary, 'recovery-smoke.ts')], { AI_SETUP_PROBE_ROOT: join(temporary, 'recovery') });
    await run([join(temporary, 'usage-smoke.ts')]);
    await checkEvalBridge(runtime);
    // Exercise the real CLI's fail-closed path, not merely registration with a mock.
    const broken = join(temporary, 'broken-policy.ts');
    await writeFile(broken, 'export default function () { throw new Error("ai-setup-expected-policy-failure"); }\n');
    let failure;
    try {
      await promisify(execFile)(bun, [join(host, 'dist', 'cli.js'), '--mode', 'rpc', '--trusted-extension', broken], {
        cwd: temporary, env, timeout: 45000, maxBuffer: 128 * 1024,
      });
    } catch (error) { failure = error; }
    assert.ok(failure && Number.isInteger(failure.code) && failure.code !== 0, 'A failed required extension must stop OMP startup');
    const diagnostic = `${failure.stdout ?? ''}\n${failure.stderr ?? ''}`;
    assert.match(diagnostic, /Trusted extension failed to load/u);
    assert.match(diagnostic, /ai-setup-expected-policy-failure/u);
    process.stdout.write(`${JSON.stringify({ fatalPolicyLoad: 'passed', inference: 'not_requested' })}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}
