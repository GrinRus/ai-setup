// Loaded after the required ai-setup extension in isolated evaluation profiles only.
// Persist counters and the presence of the experimental hint, never a prompt or payload.
import { appendFileSync } from 'node:fs';

export default function pairedProbe(pi: any) {
  const sink = process.env.AI_EVAL_PROBE;
  const max = Number(process.env.AI_EVAL_MAX_REQUESTS);
  if (!sink || !Number.isSafeInteger(max) || max <= 0) throw new Error('Missing evaluation budget');
  const log = (data: object) => appendFileSync(sink, JSON.stringify({ at: Date.now(), ...data }) + '\n', { mode: 0o600 });
  const marker = 'ai-setup work profile guidance:';
  let requests = 0;
  const ageList = (raw: unknown) => Array.isArray(raw)
    ? raw.map(n => Number.isSafeInteger(n) && n >= 0 ? n : null) : [];
  log({ type: 'transport-instrumented' });
  pi.events.on('ai-setup:dispatch', (row: any) => {
    const model = ['gpt-6-luna', 'gpt-6.3-astra'].includes(row?.model) ? row.model : 'unknown';
    log({ type: 'transport', model });
  });
  pi.events.on('ai-setup:task-list', (row: any) => {
    const { outcome, attempts, elapsedMs, queueMs, readMs, pending } = row ?? {};
    if (!['ok', 'timeout', 'blocked'].includes(outcome) ||
      ![attempts, elapsedMs, queueMs, readMs].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !Array.isArray(pending) || !pending.every(k => ['policy', 'project', 'state'].includes(k))) return;
    log({ type: 'task-list', outcome, attempts, elapsedMs, queueMs, readMs, pending });
  });
  pi.events.on('ai-setup:admission', (row: any) => {
    if (!['selected', 'blocked', 'quota-exhausted', 'quota-stale', 'quota-unknown', 'billing',
      'authentication', 'completion-reconcile', 'preflight-error'].includes(row?.kind)) return;
    log({ type: 'admission', kind: row.kind, ages: ageList(row.ages), staleAges: ageList(row.staleAges),
      incompleteAges: ageList(row.incompleteAges), refreshFailed: row.refreshFailed === true });
  });
  pi.on('before_agent_start', (event: any) => {
    const guidance = event.systemPrompt.join('\n').split('\n').filter((s: string) => s.startsWith(marker));
    log({ type: 'prompt', hint: guidance.length > 0, characters: guidance.join('\n').length });
  });
  pi.on('before_subagent_spawn', () => ({ block: true, reason: 'Paired scenario has no worker budget.' }));
  const reminder = 'ai-setup request budget remaining: ';
  pi.on('context', (event: any) => {
    const left = max - requests;
    if (left > 12 || left < 1) return;
    const text = reminder + left + ' including this call. Finish concisely. Keep mandatory checks and independent review. ' +
      'If completion is impossible, report the unfinished work accurately.';
    return { messages: [...event.messages, { role: 'developer', content: [{ type: 'text', text }], attribution: 'agent', timestamp: Date.now() }] };
  });
  pi.on('before_provider_request', (event: any, ctx: any) => {
    const id = ctx.model?.id?.split(':')[0];
    const model = event.payload?.model;
    const allowed = ctx.model?.provider === 'openai-codex' && ['gpt-6-luna', 'gpt-6.3-astra'].includes(id) &&
      model === id;
    const base = event.payload?.reasoning?.effort;
    const updates = Array.isArray(event.payload?.input)
      ? event.payload.input.filter((item: any) => item?.type === 'configuration_update') : [];
    const effort = updates.findLast((item: any) => item.reasoning?.effort !== undefined)?.reasoning?.effort ?? base;
    const tier = event.payload?.service_tier;
    const serviceTier = tier === undefined ? 'none' :
      ['auto', 'default', 'flex', 'priority', 'scale', 'ultrafast'].includes(tier) ? tier : 'unknown';
    if (!allowed || ++requests > max) {
      log({ type: 'blocked', reason: allowed ? 'budget' : 'model' });
      ctx.abort();
      const stop = () => { throw new Error('Paired evaluation stopped before dispatch'); };
      return { get model() { return stop(); }, get input() { return stop(); }, toJSON: stop };
    }
    const safeLevel = (value: string) => ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(value) ? value : null;
    const payload = JSON.stringify(event.payload);
    log({ type: 'request', model: id, payloadModelVerified: model === id, serviceTier, effort: safeLevel(effort), base: safeLevel(base), updates: updates.length,
      hint: payload.includes(marker), budgetReminder: payload.includes(reminder + (max - requests + 1) + ' including this call.') });
  });
}
