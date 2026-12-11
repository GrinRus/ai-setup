import { createHash } from 'node:crypto';

const commandDigest = command => createHash('sha256').update(command).digest('hex');
const retry = 'Call flow_stage with stage "verify" and checks (exact project commands), run each with foreground bash, then repeat required review.';

export function validateChecks(checks) {
  if (!Array.isArray(checks) || !checks.length || checks.some(command => typeof command !== 'string' || !command.trim())) {
    throw new Error(`Verification needs a nonempty list of commands. ${retry}`);
  }
}

// Pinned OMP omits exitCode on success. An auto-background or service
// acknowledgement can itself be successful, without a terminal process result.
function passed({ details, isError }) {
  return isError === false && Number.isFinite(details?.wallTimeMs) && details.wallTimeMs >= 0
    && (details.exitCode === undefined || details.exitCode === 0)
    && !details.timedOut && !details.async && !details.service;
}

/** A single coordinator's live checks. History is for audit, never for replay. */
export class Verification {
  #checks = new Map();
  #review;
  #snapshot;

  constructor(snapshot) {
    this.#snapshot = snapshot;
  }

  reset(commands = []) {
    this.#checks = new Map(commands.map(command => [commandDigest(command), {}]));
    this.#review = undefined;
  }

  get status() {
    const passed = [...this.#checks.values()].filter(check => check.digest).length;
    return { required: this.#checks.size, passed, ready: Boolean(this.#commonDigest()), reviewBound: Boolean(this.#review) };
  }

  #commonDigest() {
    const entries = [...this.#checks.values()];
    return entries.length && entries.every(check => check.digest === entries[0].digest) ? entries[0].digest : undefined;
  }

  #invalidate() {
    for (const key of this.#checks.keys()) this.#checks.set(key, {});
    this.#review = undefined;
  }

  matches(event) {
    return event.toolName === 'bash' && typeof event.input?.command === 'string'
      && this.#checks.has(commandDigest(event.input.command));
  }

  async begin(event, admission, builtin, signal) {
    const key = commandDigest(event.input.command);
    // Starting another attempt immediately supersedes any success, including
    // on denial, cancellation, or late delivery of an older result.
    const check = {};
    this.#checks.set(key, check);
    const { input, toolCallId } = event;
    if (!builtin || !toolCallId || event.parentToolCallId || input.async || input.name || input.notify
      || !['verify', 'review'].includes(admission?.stage)) return;
    if (admission.stage === 'review' && !this.#review) return;
    const before = await this.#snapshot(signal);
    signal?.throwIfAborted();
    if (this.#checks.get(key) === check) Object.assign(check, { toolCallId, admission, before });
  }

  async settle(event, admission, signal) {
    const key = commandDigest(event.input.command);
    const check = this.#checks.get(key);
    if (!check?.before || check.admission !== admission || check.toolCallId !== event.toolCallId || event.parentToolCallId) return;
    const { before } = check;
    const pending = {};
    this.#checks.set(key, pending);
    if (!passed(event)) return;
    const after = await this.#snapshot(signal);
    signal?.throwIfAborted();
    if (this.#checks.get(key) !== pending) return;
    if (after !== before || this.#review && this.#review !== after) {
      this.#invalidate();
      throw new Error(`Inputs changed during verification. ${retry}`);
    }
    this.#checks.set(key, { digest: after });
  }

  async enterReview(signal) {
    this.#review = undefined;
    const digest = this.#commonDigest();
    if (!digest) return; // Early review can still provide findings.
    const current = await this.#snapshot(signal);
    signal?.throwIfAborted();
    if (current === digest && this.#commonDigest() === digest) this.#review = digest;
    else this.#invalidate();
  }

  async confirm(requireReview, expected, signal) {
    const digest = this.#commonDigest();
    if (!digest) throw new Error(`Missing, incomplete or stale verification. ${retry}`);
    if (requireReview && this.#review !== digest) throw new Error(`Review needs current verification. ${retry}`);
    if (expected && digest !== expected || await this.#snapshot(signal) !== digest) {
      this.#invalidate();
      throw new Error(`Project inputs or acceptance criteria changed after verification. ${retry}`);
    }
    return { digest, checks: [...this.#checks.keys()] };
  }
}
