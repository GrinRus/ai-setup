// Count attempts accepted by the bridge and errors actually reported to the
// model. Hook counters have different semantics: policy-denied tools may never
// reach a later tool_call observer or emit an extension tool_result event.
export function createToolMetrics(baselineMessages = []) {
  const baseline = new Set();
  const attempts = new Set();
  const errors = new Set();
  const validId = id => typeof id === 'string' && id.length > 0;
  const calls = content => Array.isArray(content)
    ? content.filter(block => block?.type === 'toolCall' && validId(block.id)) : [];

  for (const message of baselineMessages) {
    if (message?.role === 'assistant') for (const call of calls(message.content)) baseline.add(call.id);
    if (message?.role === 'toolResult' && validId(message.toolCallId)) baseline.add(message.toolCallId);
  }

  // Call only after the complete bridge response passed validation and IDs
  // were assigned. An attempted batch may be rejected before reaching history.
  const acceptResponse = content => {
    for (const call of calls(content)) if (!baseline.has(call.id)) attempts.add(call.id);
  };
  const observeMessages = messages => {
    for (const message of Array.isArray(messages) ? messages : []) {
      if (message?.role === 'assistant') acceptResponse(message.content);
      if (message?.role === 'toolResult' && validId(message.toolCallId)
        && !baseline.has(message.toolCallId) && message.isError === true) errors.add(message.toolCallId);
    }
  };
  return {
    acceptResponse, observeMessages,
    snapshot: () => ({ attemptedToolCalls: attempts.size, reportedToolErrors: errors.size, toolMetricsBaselineCallIds: baseline.size }),
  };
}
