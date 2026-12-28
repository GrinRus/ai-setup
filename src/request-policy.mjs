import { createHash } from 'node:crypto';
import { inspectProviderContract } from './provider-contract.mjs';

const efforts = ['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const tiers = ['none', 'auto', 'default', 'flex', 'priority', 'scale', 'ultrafast'];

// Keep an unspecified host preference distinct from an explicit instruction
// to omit the service tier. Never infer either knob from a quality tier.
export function requestMode(omp = {}, launch = {}) {
  const mode = {};
  for (const [field, values] of [['reasoningEffort', efforts], ['serviceTier', tiers]]) {
    if (omp[field] !== undefined && launch[field] !== undefined && omp[field] !== launch[field]) {
      throw new Error(`The OMP launch conflicts with omp.${field} in the profile.`);
    }
    const value = launch[field] === undefined ? omp[field] : launch[field];
    if (value === undefined) continue;
    if (!values.includes(value)) throw new Error(`Invalid omp.${field}.`);
    mode[field] = value;
  }
  return mode;
}

export function applyRequestMode(pi, { reasoningEffort, serviceTier }, { child = false } = {}) {
  // setModel can clamp the previous level. Reapply the explicit selection
  // even when getThinkingLevel currently matches (it may be provisional).
  if (reasoningEffort && reasoningEffort !== 'auto') {
    pi.setThinkingLevel(reasoningEffort);
    if (pi.getThinkingLevel() !== reasoningEffort) throw new Error('OMP cannot apply the requested reasoning effort.');
  }
  // The headless child action table in 19.3.0 lacks tier setters. It
  // inherits the parent preference and still has to prove it on the wire.
  if (serviceTier && !child) {
    const tier = serviceTier === 'none' ? undefined : serviceTier;
    if (pi.getServiceTiers().openai !== tier) pi.setServiceTier('openai', tier);
    if (pi.getServiceTiers().openai !== tier) throw new Error('OMP cannot apply the requested OpenAI service tier.');
  }
}

export function checkRequest(model, configured, payload, mode) {
  if (!model?.id || !configured || model.provider !== configured.provider || model.id !== configured.modelId ||
      payload?.model !== model.id) throw new Error('Prepared request model does not match the admitted model.');
  const { reasoningEffort, serviceTier } = mode;
  const contract = inspectProviderContract({ model, configured, payload, reasoningEffort, serviceTier, client: 'omp' });
  if (!contract.ok) throw new Error(`Provider contract rejected the request (${contract.reason}).`);
  // The pinned Kimi implementation identifies itself as Kimi CLI at send
  // time. A subscription/catalog entry alone cannot authorize this client.
  if (contract.diagnostics.includes('kimi-client-identity-unverified') ||
      contract.diagnostics.includes('physical-model-alias-unverified') ||
      contract.diagnostics.includes('qwen-retired-model-rerouted') ||
      contract.diagnostics.some(code => code.includes('endpoint-unverified'))) {
    throw new Error('Unverified subscription endpoint, client or model alias.');
  }
  let effort = payload.reasoning?.effort ?? payload.reasoning_effort;
  if (model.provider === 'openai-codex' && Array.isArray(payload.input)) {
    for (const item of payload.input) {
      if (item?.type === 'configuration_update' && item.reasoning?.effort !== undefined) effort = item.reasoning.effort;
    }
  }
  if (reasoningEffort && reasoningEffort !== 'auto' &&
      !(reasoningEffort === 'off' ? effort === 'none' || effort === 'off' : effort === reasoningEffort)) {
    throw new Error('Prepared request did not confirm the requested reasoning effort.');
  }
  const expected = ['none', 'auto'].includes(serviceTier) ? undefined : serviceTier;
  if (serviceTier && payload.service_tier !== expected) throw new Error('Prepared request did not confirm the requested service tier.');
}

// Native provider registration is shared by the coordinator and children.
// Bind a short-lived permit to the actual object, never to the last session
// that happened to register the provider. No transcript is retained.
const permits = new WeakMap();
const pending = new WeakMap();
export function hasGuardedTransport(payload, model) {
  const expected = pending.get(payload);
  return Boolean(expected && expected.id === model?.id && expected.provider === model?.provider);
}
const digest = value => createHash('sha256').update(value).digest('hex');
export function approvePayload(payload, model, isCurrent, onDispatch, withSlot) {
  permits.set(payload, { id: model.id, provider: model.provider, isCurrent, onDispatch, withSlot, hash: digest(JSON.stringify(payload)) });
}

export function blockedPayload() {
  const stop = () => { throw new Error('Flow stopped before dispatch.'); };
  return { get model() { return stop(); }, get input() { return stop(); }, toJSON: stop };
}

export function guardedOptions(model, options = {}) {
  let authorized;
  const send = options.fetch ?? globalThis.fetch;
  return {
    ...options, codexSseMaxAttempts: 1, maxHttpAttempts: 1, preferWebsockets: false,
    async onPayload(original, target) {
      authorized = undefined;
      if (pending.has(original)) throw new Error('Concurrent reuse of a prepared request.');
      pending.set(original, { provider: model.provider, id: model.id });
      let replacement;
      try { replacement = await options.onPayload?.(original, target); }
      catch (error) { permits.delete(original); throw error; }
      finally { pending.delete(original); }
      const final = replacement === undefined ? original : replacement;
      const permit = permits.get(original);
      permits.delete(original);
      if (!permit || final !== original || permit.id !== model.id || permit.provider !== model.provider ||
          !permit.isCurrent()) throw new Error('Missing or expired request admission.');
      const encoded = JSON.stringify(final);
      if (permit.hash !== digest(encoded)) throw new Error('Prepared payload changed after admission.');
      authorized = permit;
      // Detach from references retained by any earlier payload handler.
      return JSON.parse(encoded);
    },
    fetch(...args) {
      const permit = authorized;
      authorized = undefined;
      const signals = [options.signal, args[1]?.signal, args[0]?.signal].filter(Boolean);
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      if (!permit?.isCurrent() || signal?.aborted) throw new Error('Request requires a fresh admission.');
      const dispatch = () => {
        if (!permit.isCurrent() || signal?.aborted) throw new Error('Request requires a fresh admission.');
        try { permit.onDispatch?.(permit.id); } catch { /* An observer cannot grant admission. */ }
        return send(...args);
      };
      return permit.withSlot ? permit.withSlot(dispatch, signal) : dispatch();
    },
  };
}
