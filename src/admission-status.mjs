const channel = 'ai-setup.admission.v1';

// RPC can abort before OMP creates a session file. The observer only needs
// the decision and ages, never the account, prompt, raw limits or error.
export function admissionObservation(evaluation, history, now) {
  const { decision, config, diagnostics } = evaluation;
  const relevant = decision.status === 'selected' ? [decision.selected.id] :
    decision.rejected.filter(r => r.quotaStatus).map(r => r.modelId);
  const pools = new Set(config.models.filter(m => relevant.includes(m.id)).map(m => m.poolId));
  const ages = [...pools].map(pool => {
    const latest = Math.max(...history.filter(q => q.poolId === pool).map(q => Date.parse(q.observedAt)));
    return Number.isFinite(latest) && latest <= now ? now - latest : null;
  });
  const stale = diagnostics.filter(d => d.code === 'stale-usage-refresh' || d.code === 'stale-usage-refresh-failed');
  const incomplete = diagnostics.filter(d => d.code === 'incomplete-usage-refresh' || d.code === 'incomplete-usage-refresh-failed');
  let kind = decision.status;
  if (decision.status === 'waiting') {
    const statuses = decision.rejected.map(r => r.quotaStatus).filter(Boolean);
    if (statuses.length && statuses.every(s => s === 'blocked')) kind = 'quota-exhausted';
    else if (ages.length && ages.every(age => age !== null && age > config.routing.maxQuotaAgeMs)) kind = 'quota-stale';
    else kind = 'quota-unknown';
  } else if (decision.status === 'blocked') {
    if (diagnostics.some(d => d.code === 'subscription-billing-disqualified')) kind = 'billing';
    else if (diagnostics.some(d => d.code === 'unverified-subscription-auth')) kind = 'authentication';
  }
  return { kind, ages, staleAges: stale.map(d => d.ageMs), incompleteAges: incomplete.map(d => d.ageMs),
    refreshFailed: [...stale, ...incomplete].some(d => d.code.endsWith('-failed')) };
}

const messages = Object.freeze({
  'completion-reconcile': 'The saved completion state and task card disagree. Inspect ai-setup state and /flow-resume before continuing.',
  blocked: 'The current request was blocked before admission. Inspect ai-setup state and the saved session before continuing.',
});

/** IPC messages contain fixed categories only, never prompts or error text. */
export function admissionMessage(error) {
  return { channel, kind: error?.code === 'AI_SETUP_COMPLETION_RECONCILE' ? 'completion-reconcile' : 'blocked' };
}

export function admissionDiagnostic(message) {
  return message?.channel === channel && Object.hasOwn(messages, message.kind) ? messages[message.kind] : undefined;
}

/** Wait briefly for the launcher to receive the outcome before OMP exits. */
export async function reportAdmissionFailure(error) {
  if (typeof process.send !== 'function' || !process.connected) return;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 250);
    try { process.send(admissionMessage(error), () => { clearTimeout(timer); resolve(); }); }
    catch { clearTimeout(timer); resolve(); }
  });
}
