// Provider-specific observations at the native request boundary. This module
// never resolves aliases by guesswork, performs network access, rewrites
// requests or treats a provider ID as evidence of account or billing status.
// The caller still enforces the configured model, subscription and quota.

const KIMI_CODE = new Set(['kimi-code', 'kimi-code-global']);
const QWEN_TOKEN_PLAN = 'alibaba-token-plan';
const KIMI_MODELS = new Set([
  'k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'k3-256k',
  'kimi-for-coding', 'kimi-for-coding-highspeed',
]);
const KIMI_REQUIRED_THINKING = new Set(['k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed']);
const KIMI_REROUTES_WHEN_DISABLED = new Set(['k3', 'k3-256k', 'kimi-for-coding-highspeed']);
const QWEN_PLAN_HOST = 'token-plan.maas.qwencloudapi.com';
const QWEN_CHINA_PLAN_HOST = 'token-plan.maas.qianwenaiapi.com';

function endpoint(value) {
  if (value === undefined || value === null || value === '') return;
  if (typeof value !== 'string') return { invalid: true };
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) return { invalid: true };
    const path = decodeURIComponent(url.pathname).replace(/\/{2,}/gu, '/').replace(/\/+$/u, '');
    return { host: url.hostname.toLowerCase().replace(/\.$/u, ''), path,
      secure: url.protocol === 'https:', port: url.port,
      hasExtra: Boolean(url.username || url.password || url.search || url.hash) };
  } catch { return { invalid: true }; }
}

function headersByName(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return;
  const result = {};
  if (typeof headers.get === 'function' && typeof headers.entries === 'function') {
    for (const name of ['user-agent', 'x-msh-platform']) {
      const value = headers.get(name);
      if (value === null) continue;
      if (typeof value !== 'string') return;
      result[name] = value.toLowerCase().trim();
    }
    return result;
  }
  for (const [key, value] of Object.entries(headers)) {
    const name = key.toLowerCase();
    if (!['user-agent', 'x-msh-platform'].includes(name)) continue;
    if (typeof value !== 'string' || Object.hasOwn(result, name)) return;
    result[name] = value.toLowerCase().trim();
  }
  return result;
}

const has = (obj, key) => Object.hasOwn(obj ?? {}, key) && obj[key] !== undefined && obj[key] !== null;
function thinkingDisabled(payload) {
  return payload?.thinking === false || payload?.thinking?.type === 'disabled' ||
    payload?.enable_thinking === false || ['none', 'off', 'disabled'].includes(payload?.reasoning_effort);
}

/**
 * Inspect known, provider-specific conflicts in an already prepared request.
 *
 * A diagnostic is evidence of an unresolved detail, never proof that a
 * subscription, physical model, service tier, or client identity is valid.
 * The native request boundary must supply actual headers and client context
 * to evaluate Kimi client identity; these values are never returned or saved.
 *
 * @returns {{ok: boolean, reason?: string, diagnostics: string[]}}
 */
export function inspectProviderContract({ model, configured, payload, reasoningEffort, serviceTier,
  headers, client, interactive } = {}) {
  const diagnostics = [];
  const deny = reason => ({ ok: false, reason, diagnostics });
  const provider = model?.provider;
  const known = KIMI_CODE.has(provider) || provider === 'zai' || provider === QWEN_TOKEN_PLAN;
  if (!known) return { ok: true, diagnostics };
  const url = endpoint(model?.baseUrl);
  if (url?.invalid) return deny('invalid-provider-endpoint');
  if (url && (!url.secure || url.port) &&
      ['api.z.ai', 'api.kimi.com', 'api.kimi.ai', QWEN_PLAN_HOST, QWEN_CHINA_PLAN_HOST].includes(url.host))
    return deny('invalid-provider-endpoint');
  if (!url) diagnostics.push('provider-endpoint-unverified');
  if (url && (!url.secure || url.port || url.hasExtra)) diagnostics.push('provider-endpoint-unverified');
  const request = payload && typeof payload === 'object' ? payload : {};
  const id = typeof request.model === 'string' && request.model ? request.model :
    typeof configured?.modelId === 'string' ? configured.modelId : model?.id;

  if (KIMI_CODE.has(provider)) {
    // Unknown Kimi IDs silently route to a different physical model.
    if (typeof id !== 'string' || !KIMI_MODELS.has(id)) return deny('kimi-model-id-unverified');
    if (interactive === false) return deny('kimi-noninteractive-unsupported');
    if (interactive !== true) diagnostics.push('kimi-interactivity-unverified');
    const visibleHeaders = headersByName(headers);
    const platform = visibleHeaders?.['x-msh-platform'];
    const agent = visibleHeaders?.['user-agent'];
    const nativeIdentity = platform === 'kimi_cli' || /^kimicli(?:\/|$)/u.test(agent ?? '');
    if (nativeIdentity && client === 'omp') return deny('kimi-client-identity-conflict');
    if (!visibleHeaders || !client || nativeIdentity) diagnostics.push('kimi-client-identity-unverified');
    if (url && !['api.kimi.com', 'api.kimi.ai'].includes(url.host)) diagnostics.push('provider-endpoint-unverified');
    if (thinkingDisabled(request)) {
      if (KIMI_REQUIRED_THINKING.has(id)) return deny('kimi-thinking-required');
      if (KIMI_REROUTES_WHEN_DISABLED.has(id)) return deny('kimi-thinking-changes-model');
    }
    if (id === 'kimi-for-coding' || id === 'kimi-for-coding-highspeed') {
      diagnostics.push('physical-model-alias-unverified');
    }
    if (id === 'kimi-for-coding-highspeed' && reasoningEffort !== undefined)
      diagnostics.push('kimi-effort-control-unverified');
  }

  if (provider === 'zai') {
    if (url?.host === 'api.z.ai' && /^(?:\/api\/paas\/v4|\/api\/v1\/paas)(?:\/|$)/u.test(url.path))
      return deny('zai-payg-endpoint');
    if (url && !(url.host === 'api.z.ai' &&
        (url.path === '/api/coding/paas/v4' || url.path === '/api/anthropic')))
      diagnostics.push('provider-endpoint-unverified');
    if ((id === 'glm-5.3' || id === 'glm-5.4') && thinkingDisabled(request))
      return deny('zai-thinking-required');
  }

  if (provider === QWEN_TOKEN_PLAN) {
    // General Qwen Cloud and ModelStudio PAYG addresses are distinct from
    // the dedicated Token Plan endpoint. An unknown custom proxy stays unknown.
    if (url && (url.host === 'ap-southeast-1.maas.qwencloudapi.com' ||
        url.host === 'dashscope.aliyuncs.com' || url.host === 'dashscope-intl.aliyuncs.com'))
      return deny('qwen-payg-endpoint');
    if (url && ![QWEN_PLAN_HOST, QWEN_CHINA_PLAN_HOST].includes(url.host))
      diagnostics.push('qwen-token-plan-endpoint-unverified');
    if (url && [QWEN_PLAN_HOST, QWEN_CHINA_PLAN_HOST].includes(url.host) &&
        !['/compatible-mode/v1', '/apps/anthropic'].includes(url.path))
      return deny('qwen-token-plan-endpoint-invalid');
    if (id === 'auto' && configured?.physicalModel) return deny('qwen-auto-physical-model-unverifiable');
    if (id === 'auto') diagnostics.push('physical-model-alias-unverified');
    if (id === 'qwen4-max-preview') {
      if (configured?.physicalModel === 'qwen4-max-preview') return deny('qwen-retired-model-rerouted');
      diagnostics.push('qwen-retired-model-rerouted');
    }
    if ((id === 'qwen4-max' || id === 'qwen4-max-preview') &&
        has(request, 'reasoning_effort') && has(request, 'thinking_budget')) {
      return deny('qwen-conflicting-thinking-controls');
    }
  }
  if (serviceTier !== undefined) diagnostics.push('service-tier-not-verified');
  return { ok: true, diagnostics };
}
