import { spawn } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

// Use only the scanner shipped with the pinned executor. The public JS loader
// requires Bun, but the platform package implements the same API via N-API.
async function loadScanner(ompPath, version) {
  const entry = await realpath(ompPath);
  const root = dirname(dirname(entry));
  const manifest = async dir => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  const omp = await manifest(root);
  if (omp.name !== '@oh-my-pi/pi-coding-agent' || omp.version !== version ||
      join(root, omp.bin.omp) !== entry) throw new Error('Unsupported executor layout');
  const require = createRequire(entry);
  const name = `@oh-my-pi/pi-natives-${process.platform}-${process.arch}`;
  const binding = createRequire(require.resolve('@oh-my-pi/pi-natives')).resolve(name);
  const pkg = await manifest(dirname(binding));
  if (!binding.endsWith('.node') || pkg.name !== name || pkg.version !== version) {
    throw new Error('Unsupported native process scanner');
  }
  return require(binding).listProcessesWithEnvPrefix;
}

function emptyGroup(pid) {
  // Signal zero probes existence only. Never signal other members of a group.
  try { process.kill(-pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

// For isolated print launches only. The session leader has exited and the
// journal was inspectable. Check every attempt, including reparented jobs
// outside the group. A scanner returning [] on an unsupported host is not
// proof: a short-lived, known process must be visible in each sample.
export async function confirmOmpDrain({ ompPath, version, pids, journal, ownerId,
  scanner = loadScanner, groupEmpty = emptyGroup, timeoutMs = 5000 }) {
  if (!pids.length || pids.some(pid => !Number.isSafeInteger(pid) || pid <= 1) || !journal || !ownerId) return false;
  const scan = await scanner(ompPath, version);
  const tag = ownerId + '@';
  const witness = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
    stdio: ['pipe', 'ignore', 'ignore'], env: { AI_SETUP_JOURNAL: journal, OMP_BASH_SESSION: tag + process.pid },
  });
  witness.on('error', () => {});
  witness.stdin.on('error', () => {});
  const clear = (key, prefix) => {
    const matches = scan(key, prefix);
    return matches.length === 1 && matches[0].pid === witness.pid && matches[0].envValue.startsWith(prefix);
  };
  try {
    const deadline = performance.now() + timeoutMs;
    let quiet = false;
    while (witness.pid && witness.exitCode === null && witness.signalCode === null && performance.now() < deadline) {
      const empty = pids.every(groupEmpty) && clear('AI_SETUP_JOURNAL', journal) && clear('OMP_BASH_SESSION', tag);
      if (empty && quiet) return true;
      quiet = empty;
      await delay(100);
    }
    return false;
  } finally {
    witness.stdin.end();
  }
}
