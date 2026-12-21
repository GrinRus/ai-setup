import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { findScopedSettings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { heldShellProcesses } from '@oh-my-pi/pi-coding-agent/exec/bash-executor';
import { listLeftoverProcesses } from '@oh-my-pi/pi-coding-agent/exec/session-processes';
import { registerFlowExtension } from '../../src/omp-adapter.mjs';

/**
 * Pinned to OMP 19.3.0 / f2e65d97; these internal imports are a live acceptance gate.
 * The managed launcher installs the native hint quarantine before construction.
 * session_start preserves it and fences later role edits; loading this extension
 * in an arbitrary SDK session is not a protected replacement for that launch.
 */
export default function aiSetup(pi: ExtensionAPI) {
  // OMP 19.3.0 has a separate six-attempt SSE loop below retry.enabled.
  // The host clears a source's provider hooks when it loads that extension
  // for another session, including a child. Rebind in every managed session.
  // The native stream still owns option mapping, cancellation and responses.
  if (process.env.AI_SETUP_CONNECT_ONLY === '0') {
    pi.on('session_start', async (_event, ctx) => {
      const scope = findScopedSettings();
      if (!scope || (lookup('retry.enabled')?.get(scope) !== false && lookup('retry.maxRetries')?.get(scope) !== 0)) return;
      if (!ctx.models.list().some(model => model.provider === 'openai-codex')) return;
      const { streamOpenAICodexResponses } = await import('@oh-my-pi/pi-ai/providers/openai-codex-responses');
      pi.registerProvider('openai-codex', {
        stream(model, context, options) {
          if (model.api !== 'openai-codex-responses') throw new Error('Unsupported Codex transport for single-attempt mode.');
          return streamOpenAICodexResponses(model as Parameters<typeof streamOpenAICodexResponses>[0],
            context, { ...options, codexSseMaxAttempts: 1 });
        },
      });
    });
  }
  registerFlowExtension(pi, {
    lookup,
    // OMP wraps event, command and tool execution in the owning session's async scope.
    // pi.pi.settings is process-global and must not be used for per-stage overrides.
    getSettingsScope: () => findScopedSettings(),
    inspectNativeProcesses: (sessionId: string) =>
      listLeftoverProcesses(sessionId, heldShellProcesses(sessionId), []),
  });
}
