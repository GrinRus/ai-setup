// Isolated Herdr evaluations only. Never persist payloads or provider output.
import { appendFileSync } from 'node:fs';

export default function strategyProbe(pi: any) {
  installTransport(pi, 16);
}

export function installTransport(pi: any, limit: number) {
  const sink = process.env.AI_EVAL_PROBE;
  if (!sink || !process.env.HC_TERMINAL_ID) throw new Error('Expected an isolated Herdr terminal');
  const log = (type: string, fields: object) =>
    appendFileSync(sink, JSON.stringify({ type, at: Date.now(), ...fields }) + '\n', { mode: 0o600 });
  const globals = globalThis as any;
  const state = globals.__aiSetupStrategyProbe ??= { next: [], requests: 0, posts: 0 };
  pi.events.on('ai-setup:request-stop', ({ actor, boundary }: any) => log('stop', { actor, boundary }));
  // The checked transport emits synchronously immediately before fetch.
  // Its body can be compressed. Never decode or log it in this observer.
  pi.events.on('ai-setup:dispatch', (row: any) => { state.dispatch = row.model; });
  pi.on('before_provider_request', (event: any, ctx: any) => {
    const model = ctx.model?.id;
    const base = event.payload?.reasoning?.effort;
    const input = event.payload?.input;
    const update = Array.isArray(input) && input.findLast(
      row => row?.type === 'configuration_update' && row.reasoning?.effort !== undefined);
    const effort = update?.reasoning?.effort ?? base;
    const ok = ctx.model?.provider === 'openai-codex' && ['gpt-6-luna', 'gpt-6.3-astra'].includes(model)
      && event.payload?.model === model && effort === 'low' && event.payload?.service_tier === undefined;
    if (!ok || ++state.requests > limit) {
      log('blocked', { reason: ok ? 'budget' : 'mode' });
      ctx.abort();
      const stop = () => { throw new Error('Strategy evaluation stopped before dispatch'); };
      return { get model() { return stop(); }, get input() { return stop(); }, toJSON: stop };
    }
    const row = { model, child: ctx.agent?.kind === 'sub', sequence: state.requests, effort };
    state.next.push(row);
    log('prepared', row);
  });
  if (state.installed) return;
  state.installed = true;
  const send = globalThis.fetch;
  globalThis.fetch = Object.assign(async (resource: any, init?: any) => {
    const route = new URL(typeof resource === 'string' ? resource : resource.url ?? resource.href);
    if (!route.pathname.endsWith('/responses') || (init?.method ?? resource.method) !== 'POST') return send(resource, init);
    const model = state.dispatch;
    state.dispatch = undefined;
    const index = state.next.findIndex((r: any) => r.model === model);
    if (index < 0 || ++state.posts > limit) {
      log('blocked', { reason: 'transport' });
      throw new Error('Unmatched request in strategy comparison');
    }
    const [row] = state.next.splice(index, 1);
    const response = send(resource, init);
    log('post', row);
    try {
      const result = await response;
      log('headers', { ...row, status: result.status });
      return result;
    } catch (error) {
      log('interrupted', row);
      throw error;
    }
  }, send);
}
