import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// All provider calls use the fixture transport. In particular, do not consult
// the user's credentials or open a Codex websocket during this test.
process.env.PI_CODEX_WEBSOCKET = '0';
// An isolated agent directory has no cached CLI version. Pin a fixture value
// so the native catalog does not try to refresh the npm dist-tag in the background.
process.env.PI_AI_CODEX_CLIENT_VERSION = '1.0.0';
process.env.AI_SETUP_CONNECT_ONLY = '0';
let unexpectedNetwork = 0;
globalThis.fetch = async () => { unexpectedNetwork++; throw new Error('Network forbidden in request smoke'); };
const { createAgentSession } = await import('@oh-my-pi/pi-coding-agent/sdk');
const { initializeExtensions } = await import('@oh-my-pi/pi-coding-agent/modes/runtime-init');
const { streamOpenAICodexResponses } = await import('@oh-my-pi/pi-ai/providers/openai-codex-responses');
const { AuthStorage } = await import('@oh-my-pi/pi-ai');
const { SessionManager } = await import('@oh-my-pi/pi-coding-agent/session/session-manager');
const { Settings } = await import('@oh-my-pi/pi-coding-agent/config/settings');
const { ModelRegistry } = await import('@oh-my-pi/pi-coding-agent/config/model-registry');
const { loadExtensions } = await import('@oh-my-pi/pi-coding-agent/extensibility/extensions');
const root = process.env.AI_SETUP_REPO_ROOT;
assert.ok(root);
const { approvePayload, guardedOptions } =
  await import(pathToFileURL(join(root, 'src', 'request-policy.mjs')).href);
const managed = await loadExtensions([join(root, 'extensions', 'omp', 'index.ts')], process.cwd());
assert.deepEqual(managed.errors, []);
const compactHandlers = managed.extensions[0].handlers.get('session_before_compact');
assert.equal(compactHandlers?.length, 1, 'The managed extension must register its native compaction guard');

const credential = 'eyJhbGciOiJub25lIn0.' +
  Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-local' } })).toString('base64url') +
  '.fake';
const provider = 'openai-codex', id = 'fixture-model';
const item = { id: 'fixture-message', type: 'message', role: 'assistant', content: [] };
const events = [
  { type: 'response.output_item.added', output_index: 0, item },
  { type: 'response.content_part.added', item_id: item.id, output_index: 0,
    part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'OK' },
  { type: 'response.output_item.done', output_index: 0, item: { ...item,
    content: [{ type: 'output_text', text: 'OK', annotations: [] }] } },
  { type: 'response.completed', response: { id: 'fixture', status: 'completed', output: [],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
];
const sse = events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('');

async function exercise(scenario: string) {
  const dir = await mkdtemp(join(tmpdir(), 'omp-request-smoke-'));
  const authStorage = await AuthStorage.create(':memory:');
  await authStorage.credentials.set(provider, {
    type: 'oauth', access: credential, refresh: 'fixture', expires: Date.now() + 60_000,
  });
  const settings = Settings.isolated({ 'retry.enabled': true, 'retry.maxRetries': scenario === 'rate-limit' ? 1 : 0,
    'retry.modelFallback': false, 'lsp.enabled': false, 'task.workerThreads': 0,
    'providers.cacheWarming': 'off', 'compaction.enabled': false, 'compaction.keepRecentTokens': 1 });
  const registry = new ModelRegistry(authStorage, join(dir, 'models.yml'), { settings, ignoreLocalModelConfig: true });
  registry.registerProvider(provider, {
    api: 'openai-codex-responses', baseUrl: 'https://fixture.invalid/v1',
    oauth: { name: 'Offline fixture', login: async () => { throw new Error('No login'); },
      refreshToken: async () => { throw new Error('No refresh'); }, getApiKey: (value: any) => value.access },
    models: [{ id, name: id, reasoning: false, input: ['text'], contextWindow: 32_000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
  });
  let wireRequests = 0, approved = 0, observed = 0, current = true, compactCalls = 0;
  const fakeFetch: typeof fetch = async (input, init) => {
    // Count before validating. A rejected payload reaching this function is
    // already a dispatched request, even if a fixture assertion then fails.
    wireRequests++;
    const url = new URL(input instanceof Request ? input.url : String(input));
    assert.equal(url.hostname, 'fixture.invalid');
    assert.equal(url.pathname, '/v1/codex/responses');
    assert.equal(JSON.parse(String(init?.body)).model, id);
    // OMP may retry at the session level. Each wire attempt must have passed
    // its own callback; the internal Codex HTTP loop has no such callback.
    assert.ok(wireRequests <= approved, 'A wire request bypassed its approval');
    if (scenario === 'rate-limit') {
      return new Response(JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Fixture limit' } }), {
        status: 429, headers: { 'content-type': 'application/json', 'retry-after': '0' },
      });
    }
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const policy = (pi: any) => {
    pi.registerProvider(provider, {
      stream(model: any, context: any, options: any) {
        const forwarded = { ...options, fetch: fakeFetch };
        if (scenario === 'missing-hook') delete forwarded.onPayload;
        return streamOpenAICodexResponses(model, context, guardedOptions(model, forwarded));
      },
    });
    pi.on('before_provider_request', async (event: any, ctx: any) => {
      observed++;
      if (scenario !== 'missing-approval') {
        await approvePayload(event.payload, ctx.model, () => current);
        approved++;
      }
    });
  };
  const laterExtension = (pi: any) => {
    pi.on('before_provider_request', (event: any) => {
      if (scenario === 'replace') return { ...event.payload, model: 'replaced-model' };
      if (scenario === 'mutate') event.payload.model = 'mutated-model';
      if (scenario === 'stale') current = false;
    });
  };
  // Register the exact handler loaded from the managed extension, without its
  // unrelated task and provider registrations. The native session invokes it.
  const managedCompaction = (pi: any) => {
    for (const handler of compactHandlers!) pi.on('session_before_compact', (event: any, ctx: any) => {
      compactCalls++;
      return handler(event, ctx);
    });
  };
  const { session } = await createAgentSession({
    cwd: dir, agentDir: join(dir, 'agent'), settings, model: registry.find(provider, id),
    modelRegistry: registry, authStorage, getApiKey: async () => credential,
    sessionManager: SessionManager.inMemory(dir), extensions: [policy, laterExtension, managedCompaction],
    disableExtensionDiscovery: true, enableMCP: false, noContextFiles: true,
    toolNames: [], skills: [], rules: [], contextFiles: [], promptTemplates: [], slashCommands: [],
    cacheWarming: 'off', deferHintCompression: true, autoTitle: false,
  });
  try {
    await initializeExtensions(session, { reportSendError: (_action: any, error: any) => { throw error; },
      reportRuntimeError: (error: any) => { throw error; } });
    if (scenario === 'compact') {
      for (let turn = 0; turn < 5; turn++) await session.prompt('Fixture ' + turn + ' ' + 'text '.repeat(400));
      const before = wireRequests;
      await assert.rejects(session.compact(), /compaction cancelled/i);
      assert.equal(compactCalls, 1);
      assert.equal(wireRequests, before, 'Cancelled compaction cannot send a provider request');
    } else await session.prompt('Return the fixture response.');
    const assistants = session.messages.filter(message => message.role === 'assistant');
    if (scenario === 'valid' || scenario === 'compact') {
      assert.equal(wireRequests, scenario === 'compact' ? 5 : 1);
      assert.equal(approved, wireRequests);
      assert.equal(assistants.at(-1)?.stopReason, 'stop');
      assert.equal(assistants.at(-1)?.usage?.input, 1);
      assert.equal(assistants.at(-1)?.usage?.output, 1);
    } else if (scenario === 'rate-limit') {
      assert.equal(wireRequests, 2, 'The fixture requires the native retry to execute');
      assert.equal(wireRequests, approved, 'Every native retry needs a fresh approval');
      assert.equal(assistants.at(-1)?.stopReason, 'error');
    } else {
      assert.equal(wireRequests, 0, scenario + ' must fail before network dispatch');
      assert.equal(assistants.at(-1)?.stopReason, 'error');
    }
    if (scenario !== 'missing-hook') assert.ok(observed >= 1);
    assert.equal(unexpectedNetwork, 0);
    return { scenario, observed, approved, wireRequests, ...(scenario === 'compact' && { compactCalls }) };
  } finally {
    session.dispose();
    await rm(dir, { recursive: true, force: true });
  }
}

const results = [];
for (const scenario of ['valid', 'replace', 'mutate', 'missing-hook', 'missing-approval', 'stale', 'rate-limit', 'compact']) {
  results.push(await exercise(scenario));
}
assert.equal(unexpectedNetwork, 0);
process.stdout.write(JSON.stringify({ nativeRequestBoundary: 'passed', cases: results, unexpectedNetwork }) + '\n');
