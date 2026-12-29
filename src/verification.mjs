import { CheckRequirements, commandDigest, missingScript } from './check-requirements.mjs';

const retry = 'Call flow_stage with stage "verify" and checks (exact project commands), run each with foreground bash, then repeat required review.';

// Catch a common omission in projects without pinned commands. This is
// intentionally limited to plain Git inspections, not a shell parser.
const inspection = command => /^git[ \t]+(?:diff|status|show|log)(?:[ \t]+[\w./:=+-]+)*$/u.test(command.trim());
const inspectionHint = 'Verification for implementation work needs a project check beyond Git inspection. Choose a relevant test, build or validation command from the project rules.';
// A Git diff depends on its comparison base, including the index. Keep this
// narrow rather than imposing Git metadata on unrelated project checks.
const checksGitDiff = command => typeof command === 'string' && /(?:^|[\s;&|()])git[ \t]+diff(?=$|[\s;&|()])/u.test(command);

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
  #declared = new Map();
  #observed = new Map();
  #implementation = false;
  #review;
  #snapshot;
  #requirements = new CheckRequirements();
  #root;

  get requirements() { return this.#requirements.saved; }
  get retainedRequirements() { return this.#requirements; }

  restore(root, saved, entries, retained) {
    this.#root = root;
    this.#requirements = new CheckRequirements(saved, entries, retained);
    this.reset();
  }

  pin(commands) {
    this.#requirements.pin(commands);
    if (this.#checks.size) this.#includeRequirements();
  }

  #includeRequirements() {
    for (const key of this.#requirements.keys) {
      if (this.#checks.has(key)) continue;
      this.#checks.set(key, {});
      this.#review = undefined;
    }
  }

  constructor(snapshot) {
    this.#snapshot = snapshot;
  }

  reset(commands = [], implementation = false) {
    this.#implementation = implementation;
    this.#declared = new Map(commands.map(command => [commandDigest(command), command]));
    this.#observed = new Map();
    this.#checks = new Map([...this.#declared.keys()].map(key => [key, {}]));
    if (commands.length) this.#includeRequirements();
    this.#review = undefined;
  }

  get status() {
    const passed = [...this.#checks.values()].filter(check => check.digest).length;
    const pending = this.#requirements.pending(this.#checks);
    return { required: this.#checks.size || pending.length, passed, ready: Boolean(this.#commonDigest()),
      reviewBound: Boolean(this.#review), ...(pending.length ? { pending } : {}),
      ...(this.#inspectionOnly() ? { reason: inspectionHint } : {}) };
  }

  #inspectionOnly() {
    return this.#implementation && this.#checks.size > 0 && [...this.#checks.keys()]
      .every(key => inspection(this.#declared.get(key) ?? this.#requirements.label(key)));
  }

  #commonDigest() {
    if (this.#inspectionOnly()) return;
    const entries = [...this.#checks.values()];
    return entries.length && entries.every(check => check.digest === entries[0].digest) ? entries[0].digest : undefined;
  }

  #invalidate() {
    for (const key of this.#checks.keys()) this.#checks.set(key, {});
    this.#review = undefined;
  }

  #snapshotCurrent(signal) {
    const gitIndex = [...this.#checks.keys()].some(key => [
      this.#declared.get(key), this.#requirements.label(key), this.#observed.get(key),
    ].some(checksGitDiff));
    return this.#snapshot(signal, { gitIndex });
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
    this.#observed.set(key, event.input.command);
    const { input, toolCallId } = event;
    if (!builtin || !toolCallId || event.parentToolCallId || input.async || input.name || input.notify
      || !['verify', 'review'].includes(admission?.stage)) return;
    const [before, missing] = await Promise.all([this.#snapshotCurrent(signal), missingScript(this.#root, input.command)]);
    signal?.throwIfAborted();
    if (this.#checks.get(key) === check) Object.assign(check, { toolCallId, admission, before, missing });
  }

  async settle(event, admission, signal, observe) {
    const key = commandDigest(event.input.command);
    const check = this.#checks.get(key);
    if (!check?.before || check.admission !== admission || check.toolCallId !== event.toolCallId || event.parentToolCallId) return;
    const { before } = check;
    const pending = {};
    this.#checks.set(key, pending);
    if (!passed(event)) {
      this.#review = undefined;
      const changed = this.#requirements.failed(key, event, check.missing);
      // Only a matching foreground result on the same inputs can count as
      // an engineering failure. A superseded or interrupted run has no vote.
      if (observe && !check.missing) {
        const after = await this.#snapshotCurrent(signal);
        signal?.throwIfAborted();
        if (this.#checks.get(key) === pending && before === after) observe(before);
      }
      return changed;
    }
    // An early review may find additional regressions, but cannot establish a pass.
    if (admission.stage === 'review' && !this.#review) return;
    const after = await this.#snapshotCurrent(signal);
    signal?.throwIfAborted();
    if (this.#checks.get(key) !== pending) return;
    if (after !== before || this.#review && this.#review !== after) {
      this.#invalidate();
      throw new Error(`Inputs changed during verification. ${retry}`);
    }
    this.#checks.set(key, { digest: after });
    observe?.(before);
    const resolved = this.#requirements.resolvedLaunches(key, event.input.command, this.#declared);
    for (const other of resolved) if (other !== key) this.#checks.delete(other);
    return resolved.length > 0;
  }

  async enterReview(signal) {
    this.#review = undefined;
    const digest = this.#commonDigest();
    if (!digest) return; // Early review can still provide findings.
    const current = await this.#snapshotCurrent(signal);
    signal?.throwIfAborted();
    if (current === digest && this.#commonDigest() === digest) this.#review = digest;
    else this.#invalidate();
  }

  async confirm(requireReview, expected, signal) {
    const digest = this.#commonDigest();
    const pending = this.#requirements.pending(this.#checks);
    if (pending.length) {
      const hint = pending.some(check => check.reason === 'notStarted') ? ' Correct the missing script name and rerun it.' : '';
      throw new Error(`Verification still requires ${JSON.stringify(pending)}.${hint} ${retry}`);
    }
    if (this.#inspectionOnly()) throw new Error(`${inspectionHint} ${retry}`);
    if (!digest) {
      const missing = [...this.#declared].filter(([key]) => !this.#checks.get(key)?.digest).map(([, command]) => command);
      throw new Error(`Missing, incomplete or stale verification. ${missing.length ? 'Run ' + JSON.stringify(missing) + '. ' : ''}${retry}`);
    }
    if (requireReview && this.#review !== digest) throw new Error(`Review needs current verification. ${retry}`);
    if (expected && digest !== expected || await this.#snapshotCurrent(signal) !== digest) {
      this.#invalidate();
      throw new Error(`Project inputs or acceptance criteria changed after verification. ${retry}`);
    }
    return { digest, checks: [...this.#checks.keys()] };
  }
}
