import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { captureProcessIdentity, inspectProcessIdentity, isProcessIdentity } from './process-identity.mjs';
import { defaultStateDirectory, readState, updateState } from './state.mjs';
import { blockedByQuota, observeQuota, poolKey, proofKey, validateLedger } from './shared-quota.mjs';
import { quotaForModel } from './routing.mjs';

// This is a local concurrency limit. A provider percentage cannot establish
// how many requests are left. A single-slot profile can serialize a pool.
const defaultCapacity = 4;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const directoryFor = directory => join(directory, 'dispatch');
const priority = (state, item) => state.projects[item.project]?.priority ?? 0;
const byPriority = state => (a, b) => priority(state, b) - priority(state, a) || a.sequence - b.sequence;
const invalid = () => { throw new Error('Invalid shared dispatch state. Inspect the local queue before retrying.'); };
// Detect accidental corruption of valid-looking fields (including removed
// vetoes). This is local integrity checking, not authentication of the writer.
const checksum = data => hash([data.ledger, data.tickets]);

function contents(state) {
  if (state.revision === 0 && !state.dispatch) return { ledger: {}, tickets: [] };
  const data = state.dispatch;
  if (!data || !Array.isArray(data.tickets) || data.checksum !== checksum(data)) invalid();
  validateLedger(data.ledger);
  const seen = new Set();
  for (const t of data.tickets) {
    if (!t || !digest(t.pool) || !digest(t.target) || !digest(t.key) || seen.has(t.key) ||
        typeof t.project !== 'string' || !isAbsolute(t.project) || !positive(t.pid) ||
        (t.identity !== undefined && !isProcessIdentity(t.identity)) ||
        !positive(t.capacity) || !positive(t.sequence) || !positive(t.queuedAt) ||
        !['queued', 'running', 'uncertain'].includes(t.status) ||
        (t.status !== 'queued' && !positive(t.startedAt)) ||
        (t.status === 'uncertain' && !positive(t.since)) ||
        (t.plan !== undefined && !digest(t.plan)) || !Array.isArray(t.windows) || !t.windows.every(digest)) invalid();
    seen.add(t.key);
  }
  return data;
}

export async function inspectQueue(directory = defaultStateDirectory(), now = Date.now()) {
  const [state, dispatch] = await Promise.all([readState(directory), readState(directoryFor(directory))]);
  const { tickets } = contents(dispatch);
  return { revision: dispatch.revision, tickets: tickets.sort(byPriority(state)).map(t => ({
    project: t.project, pool: t.pool.slice(0, 12), status: t.status, priority: priority(state, t),
    sequence: t.sequence, capacity: t.capacity, waitMs: Math.max(0, (t.startedAt ?? now) - t.queuedAt),
    ...(t.since && { uncertainSince: new Date(t.since).toISOString() }),
  })) };
}

function windowsFor(model, report) {
  return (report?.windows ?? []).filter(w => w && (w.modelIds === undefined ||
    w.modelIds.includes(model.id) || w.modelIds.includes(model.modelId)));
}
const windowKey = w => hash([w.id, w.catalogPlan === true ? 'plan' : w.modelIds ? [...w.modelIds].sort() : null]);

function evidence(config, model, usage) {
  const reports = (usage.quotas ?? []).filter(q => q.poolId === model.poolId);
  const latest = reports.toSorted((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))[0];
  const plan = latest && proofKey(model, latest, config);
  const history = (usage.history ?? reports).filter(q => q.poolId === model.poolId);
  return { ...(plan && { plan }), windows: [...new Set(history.flatMap(q =>
    windowsFor(model, q).filter(w => w.blocking !== false).map(windowKey)))] };
}

// A dead sender may already have spent quota. Even a fresh cached *positive*
// from before death, an old carried window or a different plan is insufficient.
function reconciled(ticket, model, config, usage, now) {
  if (!ticket.plan || !model || ticket.pool !== poolKey(model)) return false;
  const reports = (usage.quotas ?? []).filter(q => q.poolId === model.poolId);
  const maxAge = config.routing.maxQuotaAgeMs;
  if (quotaForModel(model, reports, now, maxAge).state !== 'known') return false;
  const latest = Math.max(...reports.map(q => Date.parse(q.observedAt)));
  if (!(latest > ticket.since)) return false;
  const billing = (usage.billingEvidence ?? []).filter(b => b.poolId === model.poolId && Date.parse(b.observedAt) >= latest);
  if (!billing.length || !billing.every(b => b.source === 'omp:' + model.provider && b.subscription === true &&
      Date.parse(b.observedAt) === latest)) return false;
  return reports.filter(q => Date.parse(q.observedAt) === latest).every(q => {
    const windows = windowsFor(model, q).filter(w => w.blocking !== false);
    return proofKey(model, q, config) === ticket.plan && windows.length > 0 &&
      windows.every(w => Date.parse(w.observedAt ?? q.observedAt) > ticket.since) &&
      ticket.windows.every(key => windows.some(w => windowKey(w) === key));
  });
}

function sweep(data, pool, at, inspect) {
  data.tickets = data.tickets.filter(t => {
    if (t.pool !== pool || t.status === 'uncertain') return true;
    const owner = inspect(t.pid, t.identity);
    if (owner !== 'absent' && owner !== 'different') return true;
    if (t.status === 'queued') return false;
    t.status = 'uncertain';
    t.since = at;
    return true;
  });
}

// Use separate immutable revisions so queue traffic cannot invalidate an
// inspected project revision (including a waiting supervisor's ownership fence).
export function createDispatcher({ directory = defaultStateDirectory(), now = Date.now,
  inspect = inspectProcessIdentity, pollMs = 150, timeoutMs = 120_000 } = {}) {
  const root = directoryFor(directory);
  let identity;
  const change = async mutate => (await updateState(root, state => {
    const data = contents(state);
    state.dispatch = data;
    const result = mutate(data, state.revision + 1);
    data.checksum = checksum(data);
    contents(state);
    return result;
  }, { skipUnchanged: true })).result;

  async function observe({ config, usage, signal }) {
    const at = now();
    return change(data => {
      signal?.throwIfAborted();
      observeQuota(data.ledger, { config, quotas: usage.quotas ?? [], billingEvidence: usage.billingEvidence ?? [], now: at });
      const blocked = config.models.filter(model => blockedByQuota(data.ledger, { model, quotas: usage.quotas ?? [], now: at,
        maxQuotaAgeMs: config.routing.maxQuotaAgeMs })).map(m => m.id);
      data.tickets = data.tickets.filter(t => {
        if (t.status !== 'uncertain') return true;
        const model = config.models.find(m => hash(m.id) === t.target && poolKey(m) === t.pool);
        return !model || blocked.includes(model.id) || !reconciled(t, model, config, usage, at);
      });
      return blocked;
    });
  }

  async function acquire({ project, config, model, usage, signal, current = () => true, refresh }) {
    if (model.billing !== 'subscription' || !model.enabled || !isAbsolute(project)) throw new Error('Invalid subscription request.');
    const key = hash(randomUUID()), pool = poolKey(model), queuedAt = now();
    identity ??= captureProcessIdentity();
    const capacity = config.routing.maxConcurrentRequestsPerPool ?? defaultCapacity;
    let registered = false, waited = false, refreshed = false, checkedOrphan = false, nextScan = 0;
    const check = () => {
      signal?.throwIfAborted();
      if (!current()) throw new Error('Queue admission expired.');
      if (now() - queuedAt >= timeoutMs) throw new Error('Local subscription queue timed out. Inspect ai-setup queue.');
    };
    const release = async ({ uncertain = false } = {}) => change(data => {
      const t = data.tickets.find(t => t.key === key);
      if (!t || t.status === 'uncertain') return;
      if (uncertain && t.status === 'running') {
        t.status = 'uncertain';
        t.since = now();
      } else data.tickets.splice(data.tickets.indexOf(t), 1);
    });
    try {
      while (true) {
        check();
        // A release can race the priority read. In that case retry from both
        // snapshots, so an earlier priority change cannot be missed at grant.
        const before = await readState(root);
        const owners = await readState(directory);
        const at = now();
        const scan = at >= nextScan;
        const action = await change((data, sequence) => {
          check();
          if (sequence !== before.revision + 1) return 'retry';
          if (scan) sweep(data, pool, at, inspect);
          let ticket = data.tickets.find(t => t.key === key);
          if (!ticket) {
            if (registered) throw new Error('Subscription queue entry lost.');
            ticket = { key, pool, target: hash(model.id), project, sequence, pid: process.pid,
              ...(identity && { identity }), capacity, queuedAt, status: 'queued', windows: [] };
            data.tickets.push(ticket);
          }
          if (blockedByQuota(data.ledger, { model, quotas: usage.quotas ?? [], now: at, maxQuotaAgeMs: config.routing.maxQuotaAgeMs })) return 'veto';
          const group = data.tickets.filter(t => t.pool === pool);
          const queue = group.filter(t => t.status === 'queued').sort(byPriority(owners));
          if (queue[0] !== ticket) return 'wait';
          if (group.some(t => t.status === 'uncertain')) return 'unknown';
          if (group.length - queue.length >= Math.min(...group.map(t => t.capacity))) return 'wait';
          if (waited && !refreshed) return 'refresh';
          Object.assign(ticket, { status: 'running', startedAt: at }, evidence(config, model, usage));
          return 'granted';
        });
        if (action === 'retry') continue;
        registered = true;
        if (scan) nextScan = at + 1000;
        check();
        if (action === 'granted') return { release, waitMs: now() - queuedAt };
        if (action === 'veto' && refreshed) throw new Error('Shared subscription quota is blocked.');
        if (action === 'unknown' && checkedOrphan) throw new Error('Unconfirmed subscription spend. A fresh, complete report is required.');
        waited = true;
        if (action !== 'wait') {
          if (!refresh) throw new Error('Queue requires a fresh admission.');
          checkedOrphan ||= action === 'unknown';
          usage = await refresh(action === 'unknown');
          refreshed = true;
        } else {
          refreshed = false;
          await sleep(pollMs, undefined, { signal });
        }
      }
    } catch (error) {
      // The transport has not been called yet, including an abort racing CAS.
      await release();
      throw error;
    }
  }

  return { observe, acquire };
}
