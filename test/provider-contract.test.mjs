import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectProviderContract as inspect } from '../src/provider-contract.mjs';

const request = (provider, id, extra = {}) => ({
  model: { provider, id, baseUrl: extra.baseUrl },
  configured: { provider, modelId: id, physicalModel: extra.physicalModel },
  payload: { model: id, ...extra.payload },
  ...extra.options,
});
const reason = input => inspect(input).reason;

test('unrelated and unknown providers are left to their own admission contract', () => {
  for (const provider of ['openai-codex', 'fixture', 'kimi-code-test', 'qwen', undefined]) {
    assert.deepEqual(inspect({ model: { provider }, payload: { thinking: false } }), { ok: true, diagnostics: [] });
  }
});

test('Kimi detects explicit unsupported IDs, disabled thinking and different physical routing', () => {
  for (const id of ['k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed']) {
    assert.equal(reason(request('kimi-code', id, { payload: { thinking: { type: 'disabled' } } })), 'kimi-thinking-required');
    assert.equal(reason(request('kimi-code-global', id, { payload: { enable_thinking: false } })), 'kimi-thinking-required');
  }
  for (const id of ['k3', 'k3-256k', 'kimi-for-coding-highspeed']) {
    assert.equal(reason(request('kimi-code', id, { payload: { reasoning_effort: 'none' } })), 'kimi-thinking-changes-model');
  }
  assert.equal(reason(request('kimi-code', 'k3.1-pr0')), 'kimi-model-id-unverified');
  assert.equal(inspect(request('kimi-code', 'k3.1-pro', { payload: { reasoning_effort: 'low' } })).ok, true);
  assert.equal(inspect(request('kimi-code', 'kimi-for-coding', { payload: { thinking: false } })).ok, true);
});

test('Kimi explicitly distinguishes observed client impersonation, missing headers and noninteractive mode', () => {
  const input = request('kimi-code', 'k3', { options: {
    interactive: true, client: 'omp', headers: { 'User-Agent': 'KimiCLI/1.0', 'X-Msh-Platform': 'kimi_cli' },
  } });
  assert.equal(reason(input), 'kimi-client-identity-conflict');
  assert.equal(reason({ ...input, headers: new Headers({ 'user-agent': 'KimiCLI/2.0' }) }), 'kimi-client-identity-conflict');
  assert.equal(reason({ ...input, interactive: false }), 'kimi-noninteractive-unsupported');
  assert.ok(inspect({ ...input, headers: undefined }).diagnostics.includes('kimi-client-identity-unverified'));
  assert.ok(inspect({ ...input, headers: { 'USER-AGENT': 'omp/19.3.0' } }).ok);
  assert.ok(inspect({ ...input, client: undefined }).diagnostics.includes('kimi-client-identity-unverified'));
  assert.ok(inspect({ ...input, interactive: undefined, headers: {} }).diagnostics.includes('kimi-interactivity-unverified'));
  assert.ok(inspect({ ...input, headers: { 'User-Agent': 'one', 'USER-AGENT': 'two' } }).diagnostics.includes('kimi-client-identity-unverified'));
  const output = JSON.stringify(inspect({ ...input, headers: { 'User-Agent': 'KimiCLI/1.0', Authorization: 'private' } }));
  assert.doesNotMatch(output, /private|KimiCLI/);
});

test('Kimi aliases and unsupported fixed effort stay visibly unverified', () => {
  const result = inspect(request('kimi-code', 'kimi-for-coding-highspeed', {
    options: { interactive: true, client: 'omp', headers: {}, reasoningEffort: 'low' },
  }));
  assert.deepEqual(result.diagnostics, ['provider-endpoint-unverified', 'physical-model-alias-unverified', 'kimi-effort-control-unverified']);
  assert.ok(result.ok);
});

test('Qwen Token Plan distinguishes the current plan endpoint, old endpoint and known pay-as-you-go endpoints', () => {
  const current = 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1';
  const china = 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1/';
  for (const baseUrl of [current, china, 'https://token-plan.maas.qwencloudapi.com/apps/anthropic']) {
    assert.deepEqual(inspect(request('alibaba-token-plan', 'qwen4-max', { baseUrl })), { ok: true, diagnostics: [] });
  }
  for (const baseUrl of ['https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1']) {
    assert.equal(reason(request('alibaba-token-plan', 'qwen4-max', { baseUrl })), 'qwen-payg-endpoint');
  }
  const old = 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1';
  assert.ok(inspect(request('alibaba-token-plan', 'qwen4-max', { baseUrl: old })).diagnostics.includes('qwen-token-plan-endpoint-unverified'));
  assert.equal(reason(request('alibaba-token-plan', 'qwen4-max', { baseUrl: 'https://token-plan.maas.qwencloudapi.com/other' })), 'qwen-token-plan-endpoint-invalid');
  assert.equal(reason(request('alibaba-token-plan', 'qwen4-max', { baseUrl: 'http://token-plan.maas.qwencloudapi.com/compatible-mode/v1' })), 'invalid-provider-endpoint');
  assert.equal(reason(request('alibaba-token-plan', 'qwen4-max', { baseUrl: 'https://token-plan.maas.qwencloudapi.com:8443/compatible-mode/v1' })), 'invalid-provider-endpoint');
  const local = inspect(request('alibaba-token-plan', 'qwen4-max', { baseUrl: 'http://localhost:9000/v1' }));
  assert.ok(local.ok);
  assert.ok(local.diagnostics.includes('qwen-token-plan-endpoint-unverified'));
});

test('Qwen refuses physical claims for auto, stale preview identity and conflicting controls', () => {
  assert.equal(reason(request('alibaba-token-plan', 'auto', { physicalModel: 'qwen4-max' })), 'qwen-auto-physical-model-unverifiable');
  assert.ok(inspect(request('alibaba-token-plan', 'auto')).diagnostics.includes('physical-model-alias-unverified'));
  assert.equal(reason(request('alibaba-token-plan', 'qwen4-max-preview', { physicalModel: 'qwen4-max-preview' })), 'qwen-retired-model-rerouted');
  assert.ok(inspect(request('alibaba-token-plan', 'qwen4-max-preview', { physicalModel: 'qwen4-max' })).diagnostics.includes('qwen-retired-model-rerouted'));
  assert.equal(reason(request('alibaba-token-plan', 'qwen4-max', { payload: { reasoning_effort: 'low', thinking_budget: 100 } })), 'qwen-conflicting-thinking-controls');
  assert.ok(inspect(request('alibaba-token-plan', 'qwen4-max', { payload: { reasoning_effort: 'low' } })).ok);
});

test('Z.ai rejects the known pay-as-you-go URL and unsupported explicit disabling', () => {
  const baseUrl = 'https://api.z.ai/api/coding/paas/v4';
  assert.deepEqual(inspect(request('zai', 'glm-5.3', { baseUrl, payload: { thinking: { type: 'enabled' } } })),
    { ok: true, diagnostics: [] });
  assert.equal(reason(request('zai', 'glm-5.4', { baseUrl, payload: { thinking: { type: 'disabled' } } })), 'zai-thinking-required');
  assert.equal(reason(request('zai', 'glm-5.3', { baseUrl: 'https://api.z.ai/api/paas/v4' })), 'zai-payg-endpoint');
  assert.equal(reason(request('zai', 'glm-5.3', { baseUrl: 'https://api.z.ai./api/%70aas//v4' })), 'zai-payg-endpoint');
  assert.ok(inspect(request('zai', 'glm-5.3', { baseUrl: 'https://api.z.ai/api/anthropic' })).ok);
  assert.ok(inspect(request('zai', 'glm-5.3', { baseUrl: 'https://proxy.example/v1' })).diagnostics.includes('provider-endpoint-unverified'));
});

test('untrusted URLs and final service tier never leak input', () => {
  const input = request('zai', 'glm-5.3', { baseUrl: 'https://user:private@example.test/v1' });
  const result = inspect(input);
  assert.ok(result.ok);
  assert.ok(result.diagnostics.includes('provider-endpoint-unverified'));
  assert.doesNotMatch(JSON.stringify(result), /private|example/);
  assert.ok(inspect(request('zai', 'glm-5.3', { options: { serviceTier: 'premium' } })).diagnostics.includes('service-tier-not-verified'));
});
