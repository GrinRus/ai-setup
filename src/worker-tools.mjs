// Limit what a restricted child sees without ever adding capabilities to its
// native session. OMP's execution-time check remains the authority for calls.
const controls = new Set(['task', 'flow_stage', 'flow_task']);
const isName = name => typeof name === 'string' && /^[a-z][a-z0-9_-]*$/u.test(name) && !controls.has(name);

function allowedSet(allowed) {
  if (!Array.isArray(allowed) || !allowed.every(isName)) {
    throw new Error('Invalid worker tool assignment.');
  }
  return new Set(allowed);
}

/** Match the provenance and unconditional denials used by tool_call. */
export function runnableWorkerTools(pi, allowed, { readOnly = false } = {}) {
  const permitted = allowedSet(allowed);
  const metadata = readOnly ? pi.getAllTools?.() : undefined;
  return [...permitted].filter(name => {
    if (name === 'web_search') return false;
    if (!readOnly) return true;
    const matches = Array.isArray(metadata) ? metadata.filter(tool => tool?.name === name) : [];
    return matches.length === 1 && matches[0].sourceInfo?.source === 'builtin';
  });
}

/** Narrow the OMP session's enabled set. Old native hosts can still be fenced
 * at the request and execution boundaries, but cannot update their prompt. */
export async function narrowWorkerTools(pi, allowed) {
  const permitted = allowedSet(allowed);
  if (typeof pi.getActiveTools !== 'function' || typeof pi.setActiveTools !== 'function') return false;
  const current = pi.getActiveTools();
  if (!Array.isArray(current) || !current.every(name => typeof name === 'string')) {
    throw new Error('Cannot inspect the worker tool set.');
  }
  const target = current.filter(name => permitted.has(name));
  // The host may add these built-in meta-tools back automatically. They are
  // filtered from the wire payload and denied by the tool-call boundary.
  const automatic = new Set(['report_issue', 'resolve', 'reject', 'propose']);
  if (current.some(name => !permitted.has(name) && !automatic.has(name))) await pi.setActiveTools(target);
  // OMP may automatically reactivate internal special tools. They are removed
  // from the actual provider payload and are still blocked on execution.
  return true;
}

function nameOf(tool) {
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return undefined;
  if (!['function', 'custom'].includes(tool.type)) return undefined;
  const direct = typeof tool.name === 'string' ? tool.name : undefined;
  const nested = typeof tool.function?.name === 'string' ? tool.function.name : undefined;
  return direct && nested && direct !== nested ? undefined : direct ?? nested;
}

/** Restrict both normal Responses/Completions tools and Codex Responses Lite
 * additional_tools. The original object must be kept for transport approval. */
export function scopeWorkerPayload(payload, allowed, { nativeEditAlias = false } = {}) {
  const permitted = allowedSet(allowed);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('Missing worker request payload.');
  const names = [];
  const select = tools => {
    if (!Array.isArray(tools)) throw new Error('Invalid worker tool declarations.');
    return tools.filter(tool => {
      const name = nameOf(tool);
      const editAlias = tool?.type === 'custom' && name === 'apply_patch' && nativeEditAlias && permitted.has('edit');
      if (!name || !permitted.has(name) && !editAlias) return false;
      names.push(name);
      return true;
    });
  };
  if (payload.tools !== undefined) payload.tools = select(payload.tools);
  if (Array.isArray(payload.input)) for (const item of payload.input) {
    if (item?.type === 'additional_tools') item.tools = select(item.tools);
  }
  const choice = payload.tool_choice;
  const chosen = choice && typeof choice === 'object' ? nameOf(choice) : undefined;
  if (choice && typeof choice === 'object' && (!chosen || !names.includes(chosen))) {
    payload.tool_choice = names.length ? 'auto' : 'none';
  } else if (choice === 'required' && !names.length) {
    payload.tool_choice = 'none';
  }
  return [...new Set(names)].sort();
}
