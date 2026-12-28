import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConfig } from '../src/config.mjs';
import { launchRequestMode } from '../src/print-resume.mjs';
import { restartArgs } from '../src/restart-args.mjs';
import { approvePayload, applyRequestMode, blockedPayload, checkRequest, guardedOptions, requestMode } from '../src/request-policy.mjs';

const model = { provider: 'openai-codex', id: 'gpt-6-luna' };
const configured = { provider: model.provider, modelId: model.id };
const mode = { reasoningEffort: 'low', serviceTier: 'none' };
const payload = () => ({ model: model.id, reasoning: { effort: 'low' } });

test('a launch pins both controls across recovery, never parsing prompt text or another flag value', () => {
  const args = ['--print', '--append-system-prompt=--thinking', '--thinking=low', '--service-tier', 'none',
    '--', 'Hello', '--thinking', 'high'];
  assert.deepEqual(launchRequestMode(args), mode);
  assert.deepEqual(launchRequestMode(['--append-system-prompt', '--thinking', '--service-tier', 'none']), { serviceTier: 'none' });
  assert.deepEqual(launchRequestMode(restartArgs(args, '/fixture/session.jsonl')), mode);
  assert.deepEqual(launchRequestMode(['--', '--service-tier=priority']), {});
  assert.throws(() => launchRequestMode(['--thinking', 'low', '--thinking=low']), /exactly once/u);
  assert.throws(() => launchRequestMode(['--service-tier']), /exactly once/u);
  assert.throws(() => requestMode(mode, { serviceTier: 'priority' }), /conflicts/u);
  assert.deepEqual(requestMode({ reasoningEffort: 'low' }, { serviceTier: 'none' }), mode);
  assert.deepEqual(requestMode(), {});
  for (const omp of [{ reasoningEffort: 'strong' }, { reasoningEffort: null }, { serviceTier: 'fast' }, { serviceTier: false }]) {
    assert.throws(() => validateConfig({ schemaVersion: 1, models: [], omp }), /Invalid omp/u);
  }
});

test('reapply the requested effort after model clamping and clear a stale service tier in this session', () => {
  let thinking = 'high';
  const tiers = { openai: 'priority', anthropic: 'priority' };
  const pi = {
    setThinkingLevel: level => { thinking = level; }, getThinkingLevel: () => thinking,
    setServiceTier: (family, value) => { tiers[family] = value; }, getServiceTiers: () => tiers,
  };
  applyRequestMode(pi, mode);
  assert.equal(thinking, 'low');
  assert.deepEqual(tiers, { openai: undefined, anthropic: 'priority' });
  applyRequestMode(pi, { serviceTier: 'default' });
  assert.equal(tiers.openai, 'default');
  assert.throws(() => applyRequestMode({ ...pi, getThinkingLevel: () => 'high' }, mode), /cannot apply/u);
  assert.throws(() => applyRequestMode({ ...pi, setServiceTier() {} }, mode), /cannot apply/u);
  applyRequestMode({}, {});
});

test('validate the effective GPT-6 configuration and distinguish no service tier from default', () => {
  const update = effort => ({ type: 'configuration_update', reasoning: { effort } });
  const check = (body, options = mode) => checkRequest(model, configured, body, options);
  check({ ...payload(), reasoning: { effort: 'high' }, input: [update('low'), { type: 'configuration_update' }] });
  check({ ...payload(), input: [{ type: 'message', content: [update('high')] }] });
  assert.throws(() => check({ ...payload(), input: [update('low'), update('high')] }), /reasoning effort/u);
  assert.throws(() => check({ ...payload(), input: [update(null)] }), /reasoning effort/u);
  assert.throws(() => check({ model: model.id }), /reasoning effort/u);
  assert.throws(() => check({ ...payload(), model: 'gpt-6.3-astra' }), /model/u);
  assert.throws(() => check({ ...payload(), model: undefined }, {}), /model/u);
  assert.throws(() => check({ ...payload(), service_tier: 'default' }), /service tier/u);
  assert.throws(() => check(payload(), { serviceTier: 'priority' }), /service tier/u);
  check({ ...payload(), service_tier: 'default' }, { serviceTier: 'default' });
  check({ ...payload(), reasoning: { effort: 'none' } }, { reasoningEffort: 'off' });
});

test('an unverified client or endpoint cannot pass the integrated admission', () => {
  for (const [provider, id, baseUrl] of [
    ['kimi-code', 'k3.1-pro', 'https://api.kimi.com/v1'],
    ['alibaba-token-plan', 'qwen4-max', 'https://unverified.invalid/compatible-mode/v1'],
    ['zai', 'glm-5.3', 'https://api.z.ai/api/paas/v4'],
  ]) {
    assert.throws(() => checkRequest({ provider, id, baseUrl }, { provider, modelId: id }, { model: id }, {}),
      /Unverified|rejected/u);
  }
});

test('one permit grants one send, and the snapshot is detached from mutable extension arguments', async () => {
  let calls = 0, dispatches = 0;
  const original = payload();
  const options = guardedOptions(model, {
    onPayload(value) { approvePayload(value, model, () => true, () => dispatches++); },
    fetch() { calls++; },
  });
  assert.equal(options.codexSseMaxAttempts, 1);
  assert.equal(options.maxHttpAttempts, 1);
  assert.equal(options.preferWebsockets, false);
  assert.throws(() => options.fetch(), /fresh admission/u);
  const prepared = await options.onPayload(original, model);
  original.reasoning.effort = 'high';
  assert.deepEqual(prepared, payload());
  options.fetch();
  assert.throws(() => options.fetch(), /fresh admission/u);
  assert.equal(calls, 1);
  assert.equal(dispatches, 1);
});

test('a queued send observes owner loss, the session signal and the HTTP signal before using its only permit', async () => {
  for (const reason of ['owner', 'session', 'http']) {
    let active = true, sent = 0, dispatches = 0;
    const session = new AbortController(), http = new AbortController();
    const guarded = guardedOptions(model, { signal: session.signal, fetch: () => sent++, onPayload(value) {
      approvePayload(value, model, () => active, () => dispatches++, async (send, signal) => {
        await Promise.resolve();
        if (reason === 'owner') active = false;
        else (reason === 'session' ? session : http).abort();
        assert.equal(signal.aborted, reason !== 'owner');
        return send();
      });
    } });
    await guarded.onPayload(payload(), model);
    await assert.rejects(guarded.fetch('https://fixture.invalid', { signal: http.signal }), /fresh admission/);
    assert.throws(() => guarded.fetch(), /fresh admission/);
    assert.equal(sent, 0);
    assert.equal(dispatches, 0);
  }
});

test('replacements, mutation, replay, timeout, lost owner and cancellation stop before transport', async () => {
  let calls = 0;
  const fetch = () => { calls++; };
  for (const mutation of ['model', 'effort', 'input', 'replacement', 'skipped', 'wrong-owner']) {
    const guarded = guardedOptions(model, { fetch, onPayload(value) {
      if (mutation === 'skipped') return;
      approvePayload(value, mutation === 'wrong-owner' ? { ...model, provider: 'other' } : model, () => true);
      if (mutation === 'replacement') return { ...value };
      if (mutation === 'model') value.model = 'other';
      if (mutation === 'input') value.input = ['late edit'];
      if (mutation === 'effort') value.reasoning.effort = 'high';
    } });
    await assert.rejects(guarded.onPayload(payload(), model), /admission|changed/u);
    assert.throws(() => guarded.fetch(), /fresh admission/u);
  }
  for (const loss of ['owner', 'abort', 'replay']) {
    let active = true;
    const abort = new AbortController();
    const original = payload();
    const guarded = guardedOptions(model, { signal: abort.signal, fetch, onPayload() {} });
    approvePayload(original, model, () => active);
    await guarded.onPayload(original, model);
    if (loss === 'owner') active = false;
    if (loss === 'abort') abort.abort();
    if (loss === 'replay') await assert.rejects(guarded.onPayload(original, model), /admission/u);
    assert.throws(() => guarded.fetch(), /fresh admission/u);
  }
  assert.equal(calls, 0);
  assert.throws(() => JSON.stringify(blockedPayload()), /stopped/u);
});
