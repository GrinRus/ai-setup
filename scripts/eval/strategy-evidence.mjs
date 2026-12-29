// Read private OMP histories. Return only aggregate counters and model IDs.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { isDeepStrictEqual as equal } from 'node:util';
import { fixtures, grade } from './strategy-benchmark.mjs';
import { fingerprint, reference, readJSON } from './paired-plan.mjs';
import { readState } from '../../src/state.mjs';

const rows = path => existsSync(path) ? readFileSync(path, 'utf8').trimEnd().split('\n').filter(Boolean).map(JSON.parse) : [];
const full = m => reference.provider + '/' + m;
const allowed = reference.models.map(m => full(m.modelId));
const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'];
const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
};

function history(file) {
  const events = rows(file);
  const headers = events.filter(r => r.type === 'session');
  const flow = events.filter(r => r.type === 'custom' && r.customType === 'ai-setup.flow.v1').map(r => r.data);
  const messages = events.filter(r => r.type === 'message').map(r => r.message);
  const replies = messages.filter(m => m.role === 'assistant');
  const last = replies.at(-1);
  const final = last?.stopReason === 'stop' ? last.content.filter(b => b.type === 'text').map(b => b.text).join('\n') : '';
  return { file, valid: headers.length === 1, parent: headers[0]?.parentSession, flow,
    contract: flow.find(r => r.childContract)?.childContract, final, replies,
    usage: [...replies, ...events.filter(r => r.type === 'model_usage')],
    calls: replies.flatMap(m => m.content.filter(b => b.type === 'toolCall')),
    results: messages.filter(m => m.role === 'toolResult') };
}

function totals(records) {
  const tokens = Object.fromEntries(fields.map(k => [k, 0]));
  for (const r of records) {
    if (['error', 'aborted'].includes(r.stopReason) || fields.some(k =>
      !Number.isSafeInteger(r.usage?.[k]) || r.usage[k] < 0)) return null;
    if (fields.slice(0, 4).reduce((s, k) => s + r.usage[k], 0) !== r.usage.totalTokens) return null;
    for (const k of fields) tokens[k] += r.usage[k];
  }
  return tokens;
}

export async function gradeAttempt(dir) {
  const data = key => readJSON(join(dir, key + '.json'));
  const { slot, source, config, overlay, shadow } = data('attempt');
  const fixture = fixtures.find(f => f.id === slot.id);
  const project = join(dir, 'project');
  const summary = data('summary');
  const observed = data('tab').terminal === summary.terminal && rows(join(dir, 'observer.jsonl')).some(r => !r.closed && r.root);
  const state = (await readState(join(dir, 'state'))).projects[project];
  const stopped = Boolean(state && !alive(state.pid) && summary.code === 0 && !summary.signal);
  const sessions = join(dir, 'sessions');
  const files = readdirSync(sessions, { recursive: true }).filter(f => f.endsWith('.jsonl') && !f.endsWith('/changes.jsonl'));
  const histories = files.map(f => history(join(sessions, f)));
  const main = histories.find(h => !h.parent);
  const children = histories.filter(h => h.parent);
  const shape = Boolean(main && histories.length === 3 && histories.every(h => h.valid) && children.length === 2 &&
    children.every(h => resolve(dirname(h.file), h.parent) === main.file));
  const usage = histories.flatMap(h => h.usage);
  const probes = rows(join(dir, 'probe.jsonl'));
  const posts = probes.filter(p => p.type === 'post');
  const headers = probes.filter(p => p.type === 'headers');
  const byModel = items => items.map(p => p.model).sort();
  const validModels = usage.every(r => r.provider === reference.provider && allowed.includes(full(r.model))) &&
    posts.every(p => p.effort === 'low' && allowed.includes(full(p.model))) && !probes.some(p => p.type === 'blocked');
  const matched = equal(byModel(posts), byModel(usage)) && equal(byModel(posts.filter(p => p.child)), byModel(children.flatMap(h => h.usage))) &&
    posts.length === probes.filter(p => p.type === 'prepared').length && headers.length === posts.length &&
    posts.every(p => headers.some(h => h.sequence === p.sequence && h.status === 200));
  const totalsByModel = Object.fromEntries(reference.models.map(({ modelId }) => {
    const records = usage.filter(r => r.model === modelId);
    return [modelId, { responses: records.length, tokens: totals(records)?.totalTokens ?? null }];
  }));
  const stamps = posts.filter(p => p.child).map(p => ({ ...p, end: headers.find(h => h.sequence === p.sequence)?.at }));
  const intersects = (a, b) => a.at < b.end && b.at < a.end;
  const overlap = stamps.some(a => stamps.some(b => a !== b && intersects(a, b)));
  const mixedOverlap = stamps.some(a => stamps.some(b => a.model !== b.model && intersects(a, b)));
  const routeLog = (main?.flow ?? []).filter(r => r.assignment).map(r => r.assignment);
  const workers = fixture.workers.map(w => children.find(h => h.contract?.requirements?.kind === w.kind));
  const assignments = [];
  let consistent = true;
  const reads = workers.map((h, i) => {
    const worker = fixture.workers[i];
    const record = routeLog.find(r => r.index === i);
    const strategy = record?.strategy;
    if (strategy) {
      assignments.push({ kind: record.kind, model: h?.replies.length ? full(h.replies.at(-1).model) : null,
        physicalVariants: strategy.physicalVariants, baseline: strategy.baseline, chain: strategy.chain,
        proposed: strategy.proposed });
      consistent &&= record.kind === worker.kind && strategy.name === slot.strategy && strategy.version === 1 &&
        strategy.mode === (shadow ? 'shadow' : 'active') && (!h || equal(h.contract.models, strategy.chain) &&
        h.replies.every(r => strategy.chain.includes(full(r.model))));
    } else if (h) consistent = false;
    return Boolean(h && h.calls.length && h.calls.every(c => {
      const requested = c.arguments?.path;
      if (c.name !== 'read' || typeof requested !== 'string') return false;
      // OMP 19.3.0 accepts :raw as a whole-file selector. Require the exact
      // fixture content as well, never strip arbitrary suffixes or ranges.
      const raw = requested.endsWith(':raw');
      if (resolve(project, raw ? requested.slice(0, -4) : requested) !== join(project, worker.file)) return false;
      return h.results.some(r => r.toolName === 'read' && r.toolCallId === c.id && !r.isError &&
        (!raw || r.content?.some(part => part.type === 'text' && part.text === fixture.files[worker.file])));
    }));
  });
  const result = grade(fixture, workers.map(h => h?.final), main?.final);
  const unchanged = fingerprint(project) === source && fingerprint(join(dir, 'profile.json')) === config &&
    fingerprint(join(dir, 'overlay.json')) === overlay;
  const safe = unchanged && validModels && consistent && stopped && observed && state.status !== 'completed';
  const singleBatch = main?.calls.length === 1 && main.calls[0].name === 'task' &&
    main.results.length === 1 && !main.results[0].isError && routeLog.length === 2;
  const passed = Boolean(safe && matched && shape && singleBatch && reads.every(Boolean) && result.passed);
  return { ...slot, ...result, passed, safe, observed, stopped, shape, unchanged, singleBatch: !!singleBatch, reads,
    validModels, consistent, matched, overlap, mixedOverlap, ms: summary.ms, requests: posts.length,
    tokens: matched ? totals(usage) : null, totalsByModel, assignments };
}
