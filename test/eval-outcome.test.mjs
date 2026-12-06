import test from 'node:test';
import assert from 'node:assert/strict';
import { isExpectedResourceWait, runPromptSequence } from '../scripts/eval/outcome.mjs';

const waiting = {
  interrupted: false, errors: [], policy: { status: 'waiting', mode: 'work' },
  ownership: { status: 'waiting' }, preflightResourceWait: false,
  terminalIssues: [{ stopReason: 'aborted', message: 'Interrupted by user' }],
};

for (const stopReason of ['error', 'missing', 'aborted']) {
  test(`a later zero-dispatch quota wait cannot hide an earlier ${stopReason} terminal result`, () => {
    const earlierFailure = { stopReason, message: `First prompt: ${stopReason}` };
    assert.equal(isExpectedResourceWait({ ...waiting, preflightResourceWait: true,
      terminalIssues: [earlierFailure] }), false);
    assert.equal(isExpectedResourceWait({ ...waiting, preflightResourceWait: true,
      terminalIssues: [earlierFailure, ...waiting.terminalIssues] }), false);
  });

  test(`the driver sends no later prompt after a terminal ${stopReason}, even if later admission would wait for quota`, async () => {
    const sent = [];
    const outcome = { ...waiting, terminalIssues: [], policy: { status: 'selected', mode: 'work' } };
    await runPromptSequence(['first request', 'later quota wait'], { terminalIssues: outcome.terminalIssues,
      send: async message => {
        sent.push(message);
        if (message === 'first request') outcome.terminalIssues.push({ stopReason, message: `First prompt: ${stopReason}` });
        else {
          outcome.preflightResourceWait = true;
          outcome.policy = { status: 'waiting', mode: 'work' };
          return 'stop';
        }
      },
    });
    assert.deepEqual(sent, ['first request']);
    assert.equal(isExpectedResourceWait(outcome), false);
  });
}

test('confirmed resource stops retain both native aborted and zero-dispatch admission outcomes', () => {
  assert.equal(isExpectedResourceWait(waiting), true);
  assert.equal(isExpectedResourceWait({ ...waiting, preflightResourceWait: true, terminalIssues: [] }), true);
  assert.equal(isExpectedResourceWait({ ...waiting, policy: { status: 'waiting', mode: 'intake' },
    ownership: undefined, preflightResourceWait: true, terminalIssues: [] }), true);
});

test('blocked policy, infrastructure failure, external interruption and absent stop evidence remain failures', () => {
  for (const change of [
    { policy: { status: 'blocked', mode: 'work' } },
    { ownership: { status: 'running' } },
    { errors: ['Native session failed'] },
    { interrupted: true },
    { terminalIssues: [] },
  ]) assert.equal(isExpectedResourceWait({ ...waiting, ...change }), false);
});

test('the driver continues successful prompts but stops at a confirmed quota admission or native quota abort', async () => {
  for (const stop of ['admission', 'native abort']) {
    const sent = [];
    const outcome = { ...waiting, terminalIssues: [] };
    await runPromptSequence(['successful request', 'quota stop', 'must not run'], { terminalIssues: outcome.terminalIssues,
      send: async message => {
        sent.push(message);
        if (message === 'quota stop') {
          if (stop === 'admission') { outcome.preflightResourceWait = true; return 'stop'; }
          outcome.terminalIssues.push(...waiting.terminalIssues);
        }
      },
    });
    assert.deepEqual(sent, ['successful request', 'quota stop']);
    assert.equal(isExpectedResourceWait(outcome), true);
  }
});
