import { mkdtemp, mkdir, copyFile, readFile, writeFile, rm, access } from 'node:fs/promises';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkEvalBridge } from './eval/check-bridge.mjs';
import { confirmOmpDrain } from '../src/omp-drain.mjs';

async function checkInterruptedDrain(ompPath, version, temporary) {
  const journal = join(temporary, 'probe.jsonl');
  const ownerId = 'probe-' + process.pid;
  const spawnProbe = env => spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    env, stdio: ['pipe', 'ignore', 'ignore'], detached: true,
  });
  const leader = spawnProbe({});
  const options = { ompPath, version, journal, ownerId, pids: [leader.pid] };
  const close = async child => {
    const exited = once(child, 'close');
    child.stdin.end();
    assert.deepEqual(await exited, [0, null]);
  };
  try {
    assert.equal(await confirmOmpDrain({ ...options, timeoutMs: 500 }), false, 'Live process group missed');
  } finally { await close(leader); }
  for (const env of [{ AI_SETUP_JOURNAL: journal }, { OMP_BASH_SESSION: ownerId + '@' + leader.pid }]) {
    const detached = spawnProbe(env);
    try {
      assert.equal(await confirmOmpDrain({ ...options, timeoutMs: 750 }), false, 'Detached job missed');
    } finally { await close(detached); }
  }
  assert.equal(await confirmOmpDrain(options), true, 'Empty group or scanner visibility not confirmed');
  process.stdout.write('Interrupted OMP drain checks passed.\n');
}

// Optional compatibility check. Dependencies are explicitly installed in a
// separate runtime directory; this script never installs or authenticates.
const root = fileURLToPath(new URL('../', import.meta.url));
const runtime = process.argv[2] && resolve(process.argv[2]);
const diskChildren = process.argv[3] === '--disk-children';
if (!runtime || process.argv.length !== (diskChildren ? 4 : 3)) {
  process.stderr.write('Usage: node scripts/check-omp-host.mjs /path/to/runtime-with-bun-and-omp [--disk-children]\n');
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
    await copyFile(join(root, 'scripts', 'omp-limit-smoke.ts'), join(temporary, 'limit-smoke.ts'));
    await copyFile(join(root, 'scripts', 'eval', 'native-recovery-smoke.ts'), join(temporary, 'recovery-smoke.ts'));
    await copyFile(join(root, 'scripts', 'omp-usage-smoke.ts'), join(temporary, 'usage-smoke.ts'));
    await copyFile(join(root, 'scripts', 'omp-request-smoke.ts'), join(temporary, 'request-smoke.ts'));
    const inherited = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR'];
    const env = Object.fromEntries(inherited.filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
    Object.assign(env, { PI_CODING_AGENT_DIR: agentDirectory, AI_SETUP_REPO_ROOT: root, NO_COLOR: '1', TERM: 'dumb' });
    const run = (args, extraEnv = {}, expectedSignal = null) => new Promise((resolveRun, reject) => {
      const child = spawn(bun, args, { cwd: runtime, env: { ...env, ...extraEnv }, stdio: 'inherit', shell: false, timeout: 45000 });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (expectedSignal ? signal === expectedSignal : code === 0) resolveRun();
        else reject(new Error(`Host smoke failed (${signal ?? code})`));
      });
    });
    await run([join(host, 'dist', 'cli.js'), '--version']);
    await run([join(temporary, 'smoke.ts')]);
    await run([join(temporary, 'prompt-smoke.ts')]);
    const routingSmoke = join(temporary, 'routing-smoke.ts');
    await run([routingSmoke]);
    await run([routingSmoke, '--close-after-report']);
    if (diskChildren) {
      if (process.platform !== 'win32') await checkInterruptedDrain(join(host, installed.bin.omp), installed.version, temporary);
      await run([routingSmoke, '--disk-children']);
      const restartSmoke = join(temporary, 'restart-smoke.ts');
      await copyFile(join(root, 'scripts', 'omp-restart-smoke.ts'), restartSmoke);
      const restartEnv = { AI_SETUP_PROBE_ROOT: join(temporary, 'restart') };
      await run([restartSmoke, '--drop'], restartEnv, 'SIGKILL');
      await run([restartSmoke, '--reopen'], restartEnv);
      const automatic = { AI_SETUP_PROBE_ROOT: join(temporary, 'auto-restart') };
      await run([restartSmoke, '--drop', '--automatic'], automatic, 'SIGKILL');
      await run([restartSmoke, '--reopen', '--automatic'], automatic);
      const pendingWrite = { AI_SETUP_PROBE_ROOT: join(temporary, 'pending-write') };
      await run([restartSmoke, '--drop', '--pending-write'], pendingWrite, 'SIGKILL');
      await run([restartSmoke, '--reopen', '--pending-write'], pendingWrite);
      const divergentWrite = { AI_SETUP_PROBE_ROOT: join(temporary, 'divergent-write') };
      await run([restartSmoke, '--drop', '--pending-write', '--divergent-write'], divergentWrite, 'SIGKILL');
      await run([restartSmoke, '--reopen', '--pending-write', '--divergent-write'], divergentWrite);
    }
    await run([join(temporary, 'limit-smoke.ts')]);
    await run([join(temporary, 'recovery-smoke.ts')], { AI_SETUP_PROBE_ROOT: join(temporary, 'recovery') });
    await run([join(temporary, 'usage-smoke.ts')]);
    await run([join(temporary, 'request-smoke.ts')]);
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
