// Classify the complete eval session, including terminal issues from earlier
// prompts. Native policy stops may report aborted; other failures must remain
// visible even when the last prompt stops before model dispatch.
export function isExpectedResourceWait({ interrupted, errors, policy, ownership, preflightResourceWait, terminalIssues }) {
  return !interrupted && !errors.length && policy?.status === 'waiting'
    && (policy.mode === 'intake' || ownership?.status === 'waiting')
    && (preflightResourceWait ? terminalIssues.length === 0
      : terminalIssues.length > 0 && terminalIssues.every(issue => issue.stopReason === 'aborted'));
}

export async function runPromptSequence(messages, { terminalIssues, send }) {
  for (const message of messages) {
    // Keep the final policy tied to the prompt that stopped. A later prompt
    // must not replace a failed/aborted result with a different quota outcome.
    if (terminalIssues.length) break;
    if (await send(message) === 'stop') break;
  }
}
