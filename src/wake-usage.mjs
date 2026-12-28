import { constants } from 'node:fs';
import { open, lstat, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isAbsolute, normalize } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_STAGES, validateConfig } from './config.mjs';
import { selectModel } from './routing.mjs';
import { invalidateNativeUsage, readAdmissionUsage } from './usage.mjs';
import { buildStageRequest, buildWorkRequest, deriveWorkPlan, normalizeWorkAssessment,
  reserveIndependentReviewer } from './work-planning.mjs';

const execute = promisify(execFile);
const ENTRY = 'ai-setup.flow.v1';
const okString = value => typeof value === 'string' && value.trim().length > 0;
const time = value => typeof value === 'string' ? Date.parse(value) : NaN;
const stamp = value => [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].map(String).join(':');

// OMP 19.3.0 selects the last entry's activeLeafId, falling back to the last
// self-selected entry when the referenced leaf has disappeared. Here a broken
// or cleared reference requires inspection, so it cannot make a lost branch
// look like authority to start a new process.
async function sessionCheckpoint(root, saved, signal) {
  const file = saved.sessionPath;
  if (!isAbsolute(file ?? '') || normalize(file) !== file || !file.endsWith('.jsonl') ||
      await realpath(file) !== file) throw new Error('invalid session');
  const beforePath = await lstat(file, { bigint: true });
  if (!beforePath.isFile() || beforePath.isSymbolicLink()) throw new Error('invalid session');
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const hash = createHash('sha256');
  const byId = new Map();
  let identity, header, last, first = true, fragment = '', ended = false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const accept = line => {
    const row = JSON.parse(line);
    if (first) {
      first = false;
      if (row?.type === 'title') return;
    }
    if (!header) {
      if (row?.type !== 'session' || row.id !== saved.ownerId || row.cwd !== root) throw new Error('different session');
      header = true;
      return;
    }
    if (!okString(row?.id) || byId.has(row.id) || !Object.hasOwn(row, 'parentId') ||
        row.parentId !== null && (!okString(row.parentId) || !byId.has(row.parentId))) throw new Error('invalid session tree');
    if (Object.hasOwn(row, 'activeLeafId') && row.activeLeafId !== null &&
        row.activeLeafId !== row.id && !byId.has(row.activeLeafId)) throw new Error('unknown active branch');
    // Keep tree metadata and this task's policy checkpoints only. Provider
    // messages are transiently decoded but do not accumulate in the watcher.
    const entry = { id: row.id, parentId: row.parentId,
      ...(Object.hasOwn(row, 'activeLeafId') && { activeLeafId: row.activeLeafId }),
      ...(row.type === 'custom' && row.customType === ENTRY && row.data?.taskId === saved.taskId &&
        { type: row.type, customType: row.customType, data: row.data }) };
    byId.set(entry.id, entry);
    last = entry;
  };
  const consume = text => {
    let start = 0, end;
    while ((end = text.indexOf('\n', start)) !== -1) {
      accept(fragment + text.slice(start, end));
      fragment = '';
      start = end + 1;
    }
    fragment += text.slice(start);
  };
  try {
    const before = await handle.stat({ bigint: true });
    if (stamp(before) !== stamp(beforePath)) throw new Error('session changed');
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      signal.throwIfAborted();
      hash.update(chunk);
      ended = chunk.at(-1) === 10;
      consume(decoder.decode(chunk, { stream: true }));
    }
    consume(decoder.decode());
    if (!header || !ended || fragment) throw new Error('partial session');
    const after = await handle.stat({ bigint: true });
    if (stamp(before) !== stamp(after) || stamp(after) !== stamp(await lstat(file, { bigint: true }))) throw new Error('session changed');
    identity = stamp(after);
  } finally { await handle.close(); }
  let leaf = last && (Object.hasOwn(last, 'activeLeafId') ? last.activeLeafId : last.id);
  if (!leaf || !byId.has(leaf)) throw new Error('missing active branch');
  const branch = [];
  while (leaf !== null) {
    const row = byId.get(leaf);
    if (!row || branch.length >= byId.size) throw new Error('invalid session ancestry');
    branch.push(row);
    leaf = row.parentId;
  }
  const authors = new Set(), quotas = [], billing = [];
  let latest, stopped = false, uncertain = false, provenanceUnknown = false;
  for (const row of branch.reverse()) {
    if (row.type !== 'custom' || row.customType !== ENTRY || row.data?.taskId !== saved.taskId) continue;
    const data = row.data;
    if (data.schemaVersion !== 1 || !Array.isArray(data.authors) || !Array.isArray(data.quotas) ||
        !Array.isArray(data.billingEvidence) || typeof data.authorProvenanceUnknown !== 'boolean' ||
        typeof data.needsReconcile !== 'boolean' || typeof data.completionPending !== 'boolean' ||
        typeof data.stopped !== 'boolean') throw new Error('invalid checkpoint');
    for (const author of data.authors) {
      if (!okString(author)) throw new Error('invalid author');
      authors.add(author);
    }
    if (data.authorProvenanceUnknown === true) provenanceUnknown = true;
    if (data.needsReconcile === true) uncertain = true;
    if (data.needsReconcile === false) uncertain = false;
    if (data.completionPending === true) uncertain = true;
    if (typeof data.stopped === 'boolean') stopped = data.stopped;
    quotas.push(...data.quotas);
    billing.push(...data.billingEvidence);
    latest = data;
  }
  const assessment = value => value == null ? null : normalizeWorkAssessment(value);
  if (!latest || latest.stage !== saved.stage || latest.policyRevision !== saved.policyRevision ||
      JSON.stringify(assessment(latest.workAssessment)) !== JSON.stringify(assessment(saved.workAssessment)) ||
      stopped || uncertain || provenanceUnknown || !quotas.length) throw new Error('invalid checkpoint');
  return { authors: [...authors], quotas, billing, identity, digest: hash.digest('hex') };
}

function nativeService(root, ompPath, config, signal) {
  const providers = [...new Set((config.omp?.usageBindings ?? []).filter(binding =>
    config.models.some(model => model.enabled && model.billing === 'subscription' &&
      model.provider === binding.provider && model.poolId === binding.poolId)).map(binding => binding.provider))];
  if (!providers.length || !isAbsolute(ompPath ?? '')) throw new Error('usage unavailable');
  const command = async (provider, args) => {
    const { stdout } = await execute(ompPath, ['usage', ...args, '--provider', provider, '--no-extensions'], {
      cwd: root, signal, timeout: 30_000, maxBuffer: 8 * 1024 * 1024, shell: false,
    });
    return stdout;
  };
  return {
    async invalidate(provider) {
      if (!providers.includes(provider)) throw new Error('unknown provider');
      await command(provider, ['invalidate']);
    },
    async reports({ provider } = {}) {
      const selected = provider ? [provider] : providers;
      if (selected.some(item => !providers.includes(item))) throw new Error('unknown provider');
      const all = [];
      for (const item of selected) {
        const parsed = JSON.parse(await command(item, ['--json']));
        if (!Array.isArray(parsed.reports)) throw new Error('invalid usage');
        all.push(...parsed.reports.filter(report => report?.provider === item));
      }
      return all;
    },
  };
}

// The outside watcher and native OMP admission must independently bind
// a new report to the same subscription and account as the saved phase.
export function freshWakePools(config, result, history, billingHistory, cutoff, at) {
  const latestBilling = new Map();
  for (const item of [...billingHistory, ...(result.billingEvidence ?? [])]) {
    if (!okString(item?.poolId) || item.source !== 'omp:openai-codex' ||
        typeof item.subscription !== 'boolean') continue;
    const observed = time(item.observedAt);
    if (!Number.isFinite(observed) || observed > at) continue;
    const prior = latestBilling.get(item.poolId);
    if (!prior || observed > prior.observed || observed === prior.observed && item.subscription === false) {
      latestBilling.set(item.poolId, { observed, subscription: item.subscription });
    }
  }
  const newQuotas = (result.quotas ?? []).filter(quota => {
    const observed = time(quota?.observedAt);
    const historical = history.filter(item => item?.poolId === quota?.poolId);
    const current = (result.quotas ?? []).filter(item => item?.poolId === quota?.poolId);
    const binding = config.omp.usageBindings?.find(item => item.poolId === quota?.poolId);
    // Pool aliases and credential slots can survive an account switch. The
    // exact plan hash binds the account, credential and model scope. Explicit
    // window mappings lack that hash, so they require an account-pinned
    // binding and the same source on every observation.
    const hashedPlan = typeof quota?.planKey === 'string' && /^[a-f0-9]{64}$/u.test(quota.planKey);
    const identity = item => item?.source === quota.source && (hashedPlan
      ? item.planKey === quota.planKey : item.planKey === undefined);
    const planKnown = hashedPlan || Boolean(quota?.planKey === undefined && binding?.windows && okString(binding.accountId));
    const samePlan = planKnown && historical.length > 0 && historical.every(identity) && current.every(identity);
    const previous = Math.max(cutoff, ...historical.map(item => time(item.observedAt)));
    const billing = latestBilling.get(quota?.poolId);
    return samePlan && Number.isFinite(observed) && Number.isFinite(previous) && observed > previous &&
      observed <= at && at - observed <= config.routing.maxQuotaAgeMs &&
      billing?.subscription === true && billing.observed === observed &&
      (result.billingEvidence ?? []).some(item => item.poolId === quota.poolId &&
        item.source === 'omp:openai-codex' && item.subscription === true && time(item.observedAt) === observed);
  });
  return new Set(newQuotas.map(quota => quota.poolId));
}

/**
 * Inspect a drained, saved quota wait without resuming OMP or making an
 * inference request. The caller must fence ownership and recheck this exact
 * session and its state before allowing any continuation.
 *
 * A fresh, bound Codex subscription report is currently the only source of
 * affirmative billing evidence available outside OMP's native auth storage.
 */
export async function probeWake({ root, ompPath, config, saved, signal = AbortSignal.timeout(90_000),
  now = Date.now, usageService, dispatcher } = {}) {
  const fail = reason => ({ ready: false, reason });
  try {
    signal.throwIfAborted();
    if (!isAbsolute(root ?? '') || normalize(root) !== root || await realpath(root) !== root ||
        !saved || saved.project !== root || saved.status !== 'waiting' || saved.drained !== true ||
        saved.quotaWait !== true || saved.stopIntent !== undefined || saved.interruptionSignal !== undefined ||
        saved.completionReconcile || !okString(saved.taskId) || !okString(saved.ownerId) ||
        !Object.hasOwn(DEFAULT_STAGES, saved.stage) || !Number.isFinite(time(saved.updatedAt))) return fail('invalid-wait');
    const normalized = validateConfig(config);
    if (normalized.revision !== config?.revision || normalized.revision !== saved.policyRevision) return fail('policy-changed');
    const assessment = saved.workAssessment === undefined ? undefined : normalizeWorkAssessment(saved.workAssessment);
    if (!normalized.omp?.usageBindings?.some(binding => binding.provider === 'openai-codex' &&
        normalized.models.some(model => model.poolId === binding.poolId && model.billing === 'subscription' && model.enabled)))
      return fail('unsupported-billing');
    let checkpoint;
    try { checkpoint = await sessionCheckpoint(root, saved, signal); }
    catch (error) {
      if (signal.aborted) throw error;
      return fail('invalid-checkpoint');
    }
    signal.throwIfAborted();
    const usage = usageService ?? nativeService(root, ompPath, normalized, signal);
    const ctx = { modelRegistry: { authStorage: { usage } } };
    // A cached report from before the wait cannot establish recovery.
    await invalidateNativeUsage(ctx, normalized, signal);
    const result = await readAdmissionUsage(ctx, {
      config: normalized, catalog: normalized.models, history: checkpoint.quotas, signal, now,
    });
    signal.throwIfAborted();
    const at = now(), cutoff = time(saved.updatedAt);
    if (!Number.isFinite(at) || at < cutoff) return fail('invalid-clock');
    const sharedBlocked = dispatcher ? await dispatcher.observe({ config: normalized, usage: result, signal }) : [];
    signal.throwIfAborted();
    if (!Array.isArray(sharedBlocked) || sharedBlocked.some(id => !okString(id))) return fail('unavailable');
    const excluded = new Set(sharedBlocked);
    const pools = freshWakePools(normalized, result, checkpoint.quotas, checkpoint.billing, cutoff, at);
    const catalog = normalized.models.filter(model => model.enabled && model.billing === 'subscription' &&
      pools.has(model.poolId) && !excluded.has(model.id));
    if (!catalog.length) return fail('no-fresh-subscription');
    const quotas = [...checkpoint.quotas, ...(result.quotas ?? [])];
    const policy = { ...normalized.routing, allowUnknown: false };
    const request = buildStageRequest(normalized, saved.stage, { assessment },
      saved.stage === 'review' ? { excludePhysicalModels: checkpoint.authors } : {});
    let decision = selectModel({ models: catalog, quotas, request, policy, now: at });
    if (assessment && deriveWorkPlan(assessment).reviewRequired && saved.stage !== 'review') {
      const review = buildWorkRequest(normalized, 'review', assessment, { excludePhysicalModels: checkpoint.authors });
      const reservation = reserveIndependentReviewer({
        writeDecision: decision,
        reviewDecision: selectModel({ models: catalog, quotas, request: review, policy, now: at }),
        reviewCapabilityDecision: selectModel({ models: catalog, quotas: [], request: review,
          policy: { ...policy, allowUnknown: true }, now: at }),
        authorPhysicalModels: checkpoint.authors,
        authorProvenanceUnknown: false,
      });
      if (reservation.reviewReserve?.availability !== 'selected' || reservation.reviewReserve.quotaStatus !== 'known') {
        return fail('review-unavailable');
      }
      decision = reservation.writeDecision;
    }
    if (decision.status !== 'selected' || decision.candidates.some(candidate => candidate.quotaStatus !== 'known')) {
      return fail('quota-unavailable');
    }
    signal.throwIfAborted();
    if (await realpath(saved.sessionPath) !== saved.sessionPath ||
        stamp(await lstat(saved.sessionPath, { bigint: true })) !== checkpoint.identity) return fail('session-changed');
    return { ready: true, reason: 'ready', sessionDigest: checkpoint.digest };
  } catch (error) {
    if (signal.aborted) throw error;
    return fail('unavailable');
  }
}
