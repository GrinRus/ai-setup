import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import { findScopedSettings } from '@oh-my-pi/pi-coding-agent/config/settings';
import { registerFlowExtension } from '../../src/omp-adapter.mjs';

/** Pinned to OMP 19.3.0 / f2e65d97; these internal imports are a live acceptance gate. */
export default function aiSetup(pi: ExtensionAPI) {
  registerFlowExtension(pi, {
    lookup,
    // OMP wraps event, command and tool execution in the owning session's async scope.
    // pi.pi.settings is process-global and must not be used for per-stage overrides.
    getSettingsScope: () => findScopedSettings(),
  });
}
