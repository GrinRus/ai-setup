// OMP 19.3.0 consumes a following value for these launch flags, even when it
// begins with a dash. Keep this table aligned with the pinned native parser.
const valueOptions = new Set([
  '--cwd', '--config', '--add-dir', '--mode', '--fork', '--provider', '--model', '--smol', '--slow',
  '--goal', '--preset', '--prewalk-into', '--plan-yolo-into', '--max-time', '--warn-cost', '--max-cost',
  '--service-tier', '--spinner-interval', '--max-fps', '--motion', '--prepaint', '--api-key',
  '--system-prompt', '--system-prompt-template', '--append-system-prompt', '--provider-session-id',
  '--prompt-cache-key', '--session-dir', '--models', '--tools', '--thinking', '--export', '--hook',
  '--extension', '-e', '--trusted-extension', '--plugin-dir', '--skills', '--approval-mode',
  '--profile', '--alias',
]);
const optionalSessionOptions = new Set(['--resume', '--session', '-r']);
const protocolModes = new Set(['rpc', 'rpc-ui', 'acp']);

function inspect(args) {
  const pins = {};
  let resume = false, print = false, mode, prompt = false, help = false, ambiguous = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token === '--') {
      prompt ||= args.slice(index + 1).some(value => value.trim().length > 0);
      break;
    }
    if (token === '--help' || token === '-h' || token === '--version' || token === '-v') { help = true; break; }
    if (token === '-' || !token.startsWith('-')) {
      prompt ||= token.trim().length > 0;
      continue;
    }
    const equals = token.startsWith('--') ? token.indexOf('=') : -1;
    const option = equals < 0 ? token : token.slice(0, equals);
    const inline = equals < 0 ? undefined : token.slice(equals + 1);
    if (optionalSessionOptions.has(option)) {
      resume = true;
      if (inline === undefined && args[index + 1] && !args[index + 1].startsWith('-')) index++;
    } else if (option === '--continue' || option === '-c') {
      resume = true;
    } else if ((option === '--print' || option === '-p') && inline === undefined) {
      print = true;
    } else if (option === '--plan') {
      // This flag may be shadowed by a boolean extension. Conservatively allow
      // OMP to decide if the following non-option is a prompt or its value.
      if (inline === undefined && args[index + 1] && !args[index + 1].startsWith('-')) ambiguous = true;
    } else if (valueOptions.has(option)) {
      const value = inline === undefined ? args[++index] : inline;
      if (option === '--mode') mode = value;
      if (option === '--thinking' || option === '--service-tier') {
        const key = option === '--thinking' ? 'reasoningEffort' : 'serviceTier';
        if (!value || Object.hasOwn(pins, key)) throw new Error(`Supply ${option} exactly once with its value.`);
        pins[key] = value;
      }
    }
  }
  return { resume, print, mode, prompt, help, ambiguous, pins };
}

export const launchRequestMode = args => inspect(args).pins;
export const isRpcLaunch = args => inspect(args).mode === 'rpc';

/**
 * Whether an explicitly resumed, single-shot run needs its stdin checked.
 * Positional messages, @file inputs and protocol mode are left to OMP.
 */
export function needsResumePrintInput(args) {
  const { resume, print, mode, prompt, help, ambiguous } = inspect(args);
  return resume && !prompt && !help && !ambiguous && !protocolModes.has(mode) && (print || mode === 'text' || mode === 'json');
}

/** Whether the pinned OMP uses its single-shot runner for these inputs. */
export function isHeadlessPrint(args, stdinIsTTY) {
  const { print, mode, help } = inspect(args);
  return !help && !protocolModes.has(mode) && (print || mode === 'text' || mode === 'json'
    || (mode === undefined && !stdinIsTTY));
}
