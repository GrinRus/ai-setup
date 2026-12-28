import path from 'node:path';

// Only launch settings whose interpretation is stable in the pinned OMP are
// retained. In particular, --restore would replay interrupted native work.
const booleanOptions = new Map([
  ['--no-skills', '--no-skills'],
  ['--no-rules', '--no-rules'],
  ['--no-prewalk', '--no-prewalk'],
  ['--no-lsp', '--no-lsp'],
  ['--no-pty', '--no-pty'],
  ['--no-context-files', '--no-context-files'],
  ['--no-title', '--no-title'],
  ['--hide-thinking', '--hide-thinking'],
  ['--print-thoughts', '--print-thoughts'],
  ['--wait-async', '--wait-async'],
  ['--print', '--print'],
  ['-p', '--print'],
]);
const valueOptions = new Set([
  '--mode', '--config', '--tools', '--thinking', '--service-tier', '--session-dir', '--append-system-prompt',
]);
const sessionOptions = new Set(['--resume', '--session', '-r']);
const repeatableOptions = new Set(['--config']);

export const RECOVERY_PROMPT = 'Follow the recovery handoff. Earlier reads and interrupted tool calls may predate confirmed writes. ' +
  'Read the current protected files again before drawing conclusions about their contents. ' +
  'If the required effects are present, continue with verification and review. Complete only remaining work, without repeating completed effects.';

// Keep the saved transcript intact. A read from a previous OMP process can
// show the input to an edit whose receipt was reconstructed on a later boot.
// Retain the call/result pair, but do not feed those bytes back as current.
export function recoveryMessages(messages, cwd, protectedPaths) {
  if (!protectedPaths?.length) return messages;
  const boundary = messages.findLastIndex(message => message.role === 'user' &&
    (message.content === RECOVERY_PROMPT || Array.isArray(message.content) &&
      message.content.some(part => part.type === 'text' && part.text === RECOVERY_PROMPT)));
  if (boundary < 1) return messages;
  const sealed = new Set(protectedPaths.map(file => path.resolve(cwd, file)));
  const stale = new Set();
  return messages.map((message, index) => {
    if (index >= boundary) return message;
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const call of message.content) {
        if (call.type !== 'toolCall' || !call.id) continue;
        const file = call.arguments?.path;
        if (call.name === 'read' && typeof file === 'string' && sealed.has(path.resolve(cwd, file))) stale.add(call.id);
        else stale.delete(call.id);
      }
    }
    if (message.role !== 'toolResult' || message.toolName !== 'read' || !stale.delete(message.toolCallId) || message.isError) return message;
    return { ...message, details: undefined, content: [{ type: 'text',
      text: 'This read predates recovery of a confirmed file. Read it again for its current contents.' }] };
  });
}

/** Build the arguments for reopening the exact saved session after a crash.
 *
 * This function validates arguments, not the identity or contents of the
 * session. The caller must establish that it owns a recoverable session and
 * reconcile its effects before starting the process.
 */
export function restartArgs(originalArgs, sessionPath) {
  if (!Array.isArray(originalArgs) || originalArgs.some(arg => typeof arg !== 'string' || arg.includes('\0'))) {
    throw new Error('Invalid original OMP arguments.');
  }
  if (typeof sessionPath !== 'string' || !sessionPath.endsWith('.jsonl') || !path.isAbsolute(sessionPath)
    || path.normalize(sessionPath) !== sessionPath || /[\x00-\x1f\x7f]/u.test(sessionPath)) {
    throw new Error('Recovery requires an absolute, normalized OMP session path.');
  }

  const kept = [];
  const seen = new Set();
  for (let index = 0; index < originalArgs.length; index++) {
    const token = originalArgs[index];
    // OMP treats everything after its delimiter as literal messages, including
    // strings that look like flags. Those messages already belong to history.
    if (token === '--') break;
    if (token === '-' || token.startsWith('@')) {
      throw new Error('Automatic recovery does not support stdin or file arguments.');
    }
    if (!token.startsWith('-')) continue;

    const equals = token.startsWith('--') ? token.indexOf('=') : -1;
    const option = equals < 0 ? token : token.slice(0, equals);
    const inline = equals < 0 ? undefined : token.slice(equals + 1);
    if (sessionOptions.has(option)) {
      if (seen.has('session')) throw new Error('Ambiguous OMP session selectors.');
      seen.add('session');
      if (inline !== undefined) {
        if (!inline) throw new Error('Empty OMP session selector.');
      } else if (index + 1 < originalArgs.length && originalArgs[index + 1] !== ''
        && !originalArgs[index + 1].startsWith('-')) {
        // These flags have an optional value in OMP, consumed only when the
        // next token is nonempty and does not start with a dash.
        index++;
      }
      continue;
    }
    if (booleanOptions.has(option)) {
      const key = booleanOptions.get(option);
      if (inline !== undefined || seen.has(key)) throw new Error(`Ambiguous OMP option ${key}.`);
      seen.add(key);
      kept.push(token);
      continue;
    }
    if (!valueOptions.has(option)) throw new Error(`Unsupported OMP restart option ${option}.`);
    if (!repeatableOptions.has(option) && seen.has(option)) throw new Error(`Ambiguous OMP option ${option}.`);
    seen.add(option);
    let value = inline;
    if (value === undefined) {
      value = originalArgs[index + 1];
      if (value === undefined || value.startsWith('-')) throw new Error(`Missing or ambiguous value for ${option}.`);
      index++;
    }
    if (!value || value.includes('\0')) throw new Error(`Missing or invalid value for ${option}.`);
    if (option === '--mode' && !['text', 'json'].includes(value)) {
      throw new Error('Automatic recovery supports only OMP text or JSON mode.');
    }
    kept.push(token);
    if (inline === undefined) kept.push(value);
  }
  return [...kept, '--resume', sessionPath, '--', RECOVERY_PROMPT];
}
