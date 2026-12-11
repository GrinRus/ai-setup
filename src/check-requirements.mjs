import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';

export const commandDigest = command => createHash('sha256').update(command).digest('hex');

// An exit code alone cannot distinguish a typo from a failure inside a test.
// Recognize only simple project-relative shell scripts. No shell expansion,
// parent traversal, arguments or composite commands.
function script(command) {
  const match = /^(bash|sh) ((?:\.\/)?[\w.-]+(?:\/[\w.-]+)*)$/u.exec(command);
  if (!match || match[2].startsWith('-') || match[2].split('/').includes('..')) return;
  return { shell: match[1], path: match[2] };
}

export async function missingScript(root, command) {
  const target = root && script(command);
  if (!target) return;
  try { await lstat(join(root, target.path)); }
  catch (error) { if (error.code === 'ENOENT') return target; }
}

function failedToLaunch(event, target) {
  if (!target || !event.isError || event.details?.exitCode !== 127 || event.details.timedOut
    || event.details.async || event.details.service) return false;
  const first = event.content?.[0]?.text?.split('\n', 1)[0];
  return first === `${target.shell}: ${target.path}: No such file or directory`;
}

// A corrected filename can differ by one insertion, deletion, substitution
// or transposition. A different command (e.g. a diff check) is never a retry.
function corrected(previous, command) {
  const old = script(previous), next = script(command);
  if (!old || !next || old.shell !== next.shell) return false;
  const a = old.path, b = next.path;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i) || b.slice(i + 1) === a.slice(i)
    || a.slice(i + 1) === b.slice(i + 1)
    || a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
}

/** Only task obligations survive a checkpoint. Resolve labels from native
 * calls already on this branch, never persist arguments or replay a success. */
export class CheckRequirements {
  #kinds = new Map();
  #names = new Map();

  get saved() { return [...this.#kinds]; }
  get keys() { return this.#kinds.keys(); }
  label(key) { return this.#names.get(key) ?? `sha256:${key}`; }

  #merge(saved = []) {
    const priority = ['notStarted', 'failed', 'project'];
    for (const pair of saved) {
      if (!Array.isArray(pair) || !/^[0-9a-f]{64}$/u.test(pair[0]) || !priority.includes(pair[1])) {
        throw new Error('Invalid stored verification requirement. Inspect the session before resuming.');
      }
      const [key, kind] = pair;
      if (priority.indexOf(kind) > priority.indexOf(this.#kinds.get(key))) this.#kinds.set(key, kind);
    }
  }

  constructor(saved, entries = [], retained) {
    this.#merge(saved);
    if (retained) {
      this.#merge(retained.saved);
      this.#names = new Map(retained.#names);
    }
    if (!this.#kinds.size) return;
    for (const { message } of entries) {
      if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
      for (const item of message.content) {
        const command = item?.arguments?.command;
        if (item?.type !== 'toolCall' || item.name !== 'bash' || typeof command !== 'string') continue;
        const key = commandDigest(command);
        if (this.#kinds.has(key)) this.#names.set(key, command);
      }
    }
  }

  pin(commands = []) {
    for (const command of commands) {
      const key = commandDigest(command);
      this.#kinds.set(key, 'project');
      this.#names.set(key, command);
    }
  }

  failed(key, event, target) {
    this.#names.set(key, event.input.command);
    // A later missing script must not erase an earlier real failure.
    if (this.#kinds.get(key) === 'project' || this.#kinds.get(key) === 'failed') return;
    this.#kinds.set(key, failedToLaunch(event, target) ? 'notStarted' : 'failed');
    return true;
  }

  // A real regression stays required for the final diff. Only a confirmed
  // launch error can be retired by a differently spelled command.
  resolvedLaunches(key, command, declared) {
    const resolved = [];
    for (const [other, kind] of this.#kinds) {
      if (kind !== 'notStarted') continue;
      if (key !== other && (declared.has(other) || !corrected(this.#names.get(other), command))) continue;
      this.#kinds.delete(other);
      this.#names.delete(other);
      resolved.push(other);
    }
    return resolved;
  }

  pending(checks) {
    return this.saved.filter(([key]) => !checks.get(key)?.digest)
      .map(([key, reason]) => ({ command: this.label(key), reason }));
  }
}
