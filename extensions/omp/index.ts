import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { findScopedSettings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { heldShellProcesses } from '@oh-my-pi/pi-coding-agent/exec/bash-executor';
import { listLeftoverProcesses } from '@oh-my-pi/pi-coding-agent/exec/session-processes';
import { registerFlowExtension } from '../../src/omp-adapter.mjs';
import { createDispatcher } from '../../src/dispatch.mjs';
import { guardedOptions } from '../../src/request-policy.mjs';

const completionsProviders = ['zai', 'alibaba-token-plan', 'kimi-code', 'kimi-code-global'];

/**
 * Pinned to OMP 19.3.0 / f2e65d97; these internal imports are a live acceptance gate.
 * The managed launcher installs the native hint quarantine before construction.
 * session_start preserves it and fences later role edits; loading this extension
 * in an arbitrary SDK session is not a protected replacement for that launch.
 */
export default async function aiSetup(pi: ExtensionAPI) {
  // OMP 19.3.0 has a separate six-attempt SSE loop below retry.enabled.
  // The host clears a source's provider hooks when it loads that extension
  // for another session, including a child. Rebind in every managed session.
  // The native stream still owns option mapping, cancellation and responses.
  const managed = process.env.AI_SETUP_CONNECT_ONLY === '0';
  if (managed) {
    // OMP's separate V2 summarizer does not run the inference payload hook.
    // Register before the host considers speculative compaction as well.
    pi.on('session_before_compact', (_event, ctx) => {
      ctx.ui.notify('ai-setup blocked unguarded compaction. Save progress and start a fresh session.', 'warning');
      return { cancel: true };
    });
    const bind = async (providers: Set<string>) => {
      for (const name of completionsProviders) {
        if (!providers.has(name)) continue;
        const { streamOpenAICompletions } = await import('@oh-my-pi/pi-ai/providers/openai-completions');
        pi.registerProvider(name, {
          stream(model, context, options) {
            if (model.api !== 'openai-completions') throw new Error('Unsupported subscription transport for guarded requests.');
            return streamOpenAICompletions(model as Parameters<typeof streamOpenAICompletions>[0],
              context, guardedOptions(model, options));
          },
        });
      }
      if (!providers.has('openai-codex')) return;
      const { streamOpenAICodexResponses } = await import('@oh-my-pi/pi-ai/providers/openai-codex-responses');
      pi.registerProvider('openai-codex', {
        stream(model, context, options) {
          if (model.api !== 'openai-codex-responses') throw new Error('Unsupported Codex transport for single-attempt mode.');
          return streamOpenAICodexResponses({ ...model, preferWebsockets: false } as Parameters<typeof streamOpenAICodexResponses>[0],
            context, guardedOptions(model, options));
        },
      });
    };
    // OMP 19.3.0 clears hooks and applies pending registrations synchronously.
    // Waiting for session_start alone leaves a gap for a parallel sibling.
    // Only the launcher's enabled providers are queued. Registry visibility,
    // authentication and the actual payload are still checked per request.
    await bind(new Set<string>(JSON.parse(process.env.AI_SETUP_TRANSPORTS ?? '[]')));
    pi.on('session_start', async (_event, ctx) => {
      await bind(new Set(ctx.models.list().map(model => model.provider)));
    });
  }
  registerFlowExtension(pi, {
    lookup,
    dispatcher: managed ? createDispatcher() : undefined,
    guardedProviders: managed ? new Set(['openai-codex', ...completionsProviders]) : new Set(),
    launchMode: JSON.parse(process.env.AI_SETUP_REQUEST_MODE || '{}'),
    // OMP wraps event, command and tool execution in the owning session's async scope.
    // pi.pi.settings is process-global and must not be used for per-stage overrides.
    getSettingsScope: () => findScopedSettings(),
    inspectNativeProcesses: (sessionId: string) =>
      listLeftoverProcesses(sessionId, heldShellProcesses(sessionId), []),
  });
}
