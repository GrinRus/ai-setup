import assert from 'node:assert/strict';
import test from 'node:test';
import { RECOVERY_PROMPT, recoveryMessages, restartArgs } from '../src/restart-args.mjs';

const session = '/private/tmp/omp-sessions/2026-12-14_fixture.jsonl';
const suffix = ['--resume', session, '--', RECOVERY_PROMPT];

test('only pre-restart reads of protected files are retired from the next model context', () => {
  const read = (id, path) => ({ type: 'toolCall', id, name: 'read', arguments: { path } });
  const result = (toolCallId, text) => ({ role: 'toolResult', toolCallId, toolName: 'read', details: { text }, content: [{ type: 'text', text }] });
  const messages = [
    { role: 'user', content: RECOVERY_PROMPT },
    { role: 'assistant', content: [read('a', './reserved.json'), read('b', 'aisles.md'), read('c', '/lab/history.tsv')] },
    result('a', 'old count'), result('b', 'aisle'), result('c', 'old history'),
    { role: 'user', content: [{ type: 'text', text: RECOVERY_PROMPT }] },
    { role: 'assistant', content: [read('d', 'reserved.json')] }, result('d', 'new count'),
  ];
  const saved = structuredClone(messages);
  const current = recoveryMessages(messages, '/lab', ['reserved.json', 'history.tsv']);
  assert.deepEqual(messages, saved);
  assert.doesNotMatch(JSON.stringify(current), /old count|old history/);
  assert.equal(current[2].toolCallId, 'a');
  assert.match(current[4].content[0].text, /Read it again/);
  for (const index of [0, 1, 3, 5, 6, 7]) assert.equal(current[index], messages[index]);
  assert.equal(recoveryMessages(messages, '/lab', []), messages);
  const noBoundary = messages.slice(1, 5);
  assert.equal(recoveryMessages(noBoundary, '/lab', ['reserved.json']), noBoundary);
});

test('an interactive launch resumes the exact session with one continuation prompt', () => {
  assert.deepEqual(restartArgs([], session), suffix);
  assert.match(RECOVERY_PROMPT, /recovery handoff/u);
  assert.match(RECOVERY_PROMPT, /without repeating completed effects/u);
});

test('a print JSON launch preserves its settings and discards all original messages', () => {
  const args = ['--config', '/tmp/overlay.json', '--mode', 'json', '--no-skills', '--no-rules', '--no-prewalk',
    '--no-lsp', '--no-pty', '--tools', 'read,edit,task', '--thinking', 'medium', '--session-dir', '/tmp/sessions',
    '--append-system-prompt', 'Stay within the fixture.', '--wait-async', '--print', '--',
    'Original operation', '--resume', '/other/session.jsonl'];
  const original = [...args];
  assert.deepEqual(restartArgs(args, session), [...args.slice(0, args.indexOf('--')), ...suffix]);
  assert.deepEqual(args, original, 'The launch arguments are not mutated');
});

test('options interspersed with original messages survive without replaying those messages', () => {
  const result = restartArgs(['old message', '--thinking=medium', 'another message', '--print', '--mode=json'], session);
  assert.deepEqual(result, ['--thinking=medium', '--print', '--mode=json', ...suffix]);
});

test('repeated config overlays retain their order and inline syntax', () => {
  const args = ['--config', '/tmp/one.json', '--config=/tmp/two.json', '--append-system-prompt=--literal'];
  assert.deepEqual(restartArgs(args, session), [...args, ...suffix]);
});

for (const selector of ['--resume', '--session', '-r']) {
  test(`replace an explicit ${selector} selector and drop the following prompt`, () => {
    const args = [selector, '/old/session.jsonl', '--print', 'initial message'];
    assert.deepEqual(restartArgs(args, session), ['--print', ...suffix]);
  });
  test(`replace a bare ${selector} selector`, () => {
    assert.deepEqual(restartArgs([selector, '--print'], session), ['--print', ...suffix]);
  });
}

test('replace an inline selector and treat the end-of-options marker literally', () => {
  const args = ['--session=/old/session.jsonl', '-p', '--', '--no-session', '@prompt.txt'];
  assert.deepEqual(restartArgs(args, session), ['-p', ...suffix]);
});

test('reject duplicate selectors and ambiguous duplicate options', () => {
  for (const args of [
    ['--resume', '/one.jsonl', '--session', '/two.jsonl'], ['--resume', '-r'],
    ['--mode', 'json', '--mode=text'], ['-p', '--print'], ['--thinking', 'low', '--thinking', 'high'],
  ]) assert.throws(() => restartArgs(args, session), /Ambiguous/u);
});

test('reject modes and flags that do not permit safe session restart', () => {
  for (const args of [
    ['--mode', 'rpc'], ['--mode=rpc-ui'], ['--mode', 'acp'], ['--mode', 'unexpected'],
    ['--no-session'], ['--restore', '/old.jsonl'], ['--continue'], ['--fork', '/old.jsonl'],
    ['--no-tools'], ['--no-extensions'], ['--trusted-extension', '/tmp/extension.ts'],
    ['--api-key=do-not-log-this'], ['--unknown-option', 'value'],
    ['@attachment.txt'], ['-'],
  ]) assert.throws(() => restartArgs(args, session));
  assert.throws(() => restartArgs(['--api-key=do-not-log-this'], session), error => {
    assert.doesNotMatch(error.message, /do-not-log-this/u);
    return true;
  });
});

test('reject malformed values rather than consuming the next option or a delimiter', () => {
  for (const args of [
    ['--thinking'], ['--tools', '--print'], ['--config', '--'], ['--config='],
    ['--mode='], ['--resume='], ['--session='], ['--print=true'],
    ['--tools', 'read\0write'], [null], ['--print', undefined], 'not-an-array',
  ]) assert.throws(() => restartArgs(args, session));
});

test('reject missing, relative, non-session and control-character paths', () => {
  for (const invalid of [undefined, '', 'relative/file.jsonl', '/tmp/../tmp/file.jsonl', '/tmp/file.json',
    '/tmp/line\nbreak.jsonl', '/tmp/file\0name.jsonl']) assert.throws(() => restartArgs([], invalid), /session path/u);
});
