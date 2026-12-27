import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// These fields are local runtime evidence, not account or session identifiers.
// Matching a coarse start time must never authorize a signal to that PID.
const validPid = pid => Number.isSafeInteger(pid) && pid > 0;
const isUuid = value => typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value);
const clock = value => {
  if (typeof value !== 'string' || !/^\d{1,12}:\d{1,6}$/.test(value)) return false;
  const [seconds, microseconds] = value.split(':').map(Number);
  return Number.isSafeInteger(seconds) && microseconds < 1_000_000;
};
const lstart = value => typeof value === 'string' &&
  /^(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value) &&
  Number.isFinite(Date.parse(value + ' UTC'));
const validIdentity = value => {
  if (!value || typeof value !== 'object' || value.version !== 1) return false;
  if (value.platform === 'linux') return isUuid(value.boot) && typeof value.start === 'string' && /^\d{1,20}$/.test(value.start);
  if (value.platform !== 'darwin' || !clock(value.bootClock) || !lstart(value.start)) return false;
  return value.bootKind === 'uuid' ? isUuid(value.boot) :
    value.bootKind === 'boottime' && value.boot === value.bootClock;
};

export function isProcessIdentity(value) {
  return validIdentity(value);
}

function probePid(pid) {
  try { process.kill(pid, 0); return 'present'; }
  catch (error) { return error.code === 'ESRCH' ? 'absent' : 'unknown'; }
}

function linuxStat(text) {
  const end = text.lastIndexOf(')');
  if (end < 2) return;
  const pid = Number(text.slice(0, text.indexOf(' ')));
  const fields = text.slice(end + 1).trim().split(/\s+/);
  // The field following comm is field 3 (state), so field 22 is index 19.
  const start = fields[19];
  if (!validPid(pid) || !/^\d+$/.test(start ?? '')) return;
  return { pid, start };
}

function readNativeIdentity(pid) {
  if (process.platform === 'linux') {
    const self = linuxStat(readFileSync('/proc/self/stat', 'utf8'));
    if (self?.pid !== process.pid) return;
    const info = linuxStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (info?.pid !== pid || !isUuid(boot)) return;
    return { version: 1, platform: 'linux', boot, start: info.start };
  }
  if (process.platform === 'darwin') {
    const options = { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
      env: { TZ: 'UTC', LC_ALL: 'C', PATH: '/usr/bin:/bin' } };
    const bootInfo = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.boottime'], options);
    const boot = /\bsec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/.exec(bootInfo);
    if (!boot) return;
    const bootClock = `${boot[1]}:${boot[2]}`;
    let bootKind = 'boottime', marker = bootClock;
    try {
      const bootUuid = execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], options).trim().toLowerCase();
      if (isUuid(bootUuid)) {
        marker = bootUuid;
        bootKind = 'uuid';
      }
    } catch { /* Older macOS can identify only its boot clock. */ }
    const row = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pid=', '-o', 'lstart='], options).trim();
    const parsed = /^(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/.exec(row);
    if (!parsed || Number(parsed[1]) !== pid) return;
    return { version: 1, platform: 'darwin', bootKind, boot: marker, bootClock,
      start: parsed[2].replace(/\s+/g, ' ') };
  }
}

/** Capture one local PID's boot and start identity. Unknown remains undefined. */
export function captureProcessIdentity(pid = process.pid) {
  if (!validPid(pid)) return;
  try {
    const identity = readNativeIdentity(pid);
    return validIdentity(identity) ? identity : undefined;
  } catch { return undefined; }
}

/**
 * A mismatch proves that this PID no longer represents the saved process.
 * Matching coarse OS timestamps conservatively keeps the owner live, but
 * cannot authorize signalling it. Unavailable evidence is never a mismatch.
 */
export function inspectProcessIdentity(pid, saved, { probe = probePid, read = captureProcessIdentity } = {}) {
  if (!validPid(pid)) return 'unknown';
  let status;
  try { status = probe(pid); } catch { return 'unknown'; }
  if (status === 'absent') return 'absent';
  if (status !== 'present' || !validIdentity(saved)) return 'unknown';
  let current;
  try { current = read(pid); } catch { return 'unknown'; }
  if (!validIdentity(current)) {
    try { return probe(pid) === 'absent' ? 'absent' : 'unknown'; } catch { return 'unknown'; }
  }
  if (current.platform !== saved.platform) return 'unknown';
  if (current.platform === 'darwin') {
    if (current.bootKind !== saved.bootKind) return 'unknown';
    if (current.boot.toLowerCase() !== saved.boot.toLowerCase()) return current.bootKind === 'uuid' ? 'different' : 'unknown';
    // Both ps lstart and boottime can move with the system clock. Preserve the
    // live-owner fence unless the clock basis is unchanged.
    if (current.bootClock !== saved.bootClock) return 'unknown';
    // A boot clock is useful to retain a live lock but it can be adjusted,
    // including across boots. It cannot alone prove a PID was recycled.
    if (current.bootKind === 'boottime' && current.start !== saved.start) return 'unknown';
  } else if (current.boot.toLowerCase() !== saved.boot.toLowerCase()) return 'different';
  return current.start === saved.start ? 'same' : 'different';
}
