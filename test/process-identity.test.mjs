import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { captureProcessIdentity, inspectProcessIdentity, isProcessIdentity } from '../src/process-identity.mjs';
import { processAlive } from '../src/state.mjs';

const uuid = '11111111-2222-4333-8444-555555555555';
const nextUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const linux = { version: 1, platform: 'linux', boot: uuid, start: '123456' };
const darwin = { version: 1, platform: 'darwin', bootKind: 'uuid', boot: uuid,
  bootClock: '1796885143:595496', start: 'Sun Dec 27 07:42:45 2026' };
const inspect = (saved, current, status = 'present') =>
  inspectProcessIdentity(123, saved, { probe: () => status, read: () => current });

test('a live local PID is observed without sending it a signal', () => {
  const identity = captureProcessIdentity(process.pid);
  if (!['darwin', 'linux'].includes(process.platform)) {
    assert.equal(identity, undefined);
    assert.equal(processAlive(process.pid), true);
    return;
  }
  assert.ok(isProcessIdentity(identity));
  assert.equal(inspectProcessIdentity(process.pid, identity), 'same');
  assert.equal(processAlive(process.pid, identity), true);
  assert.equal(processAlive(process.pid), true, 'An old record with a live PID remains fenced');
  assert.equal(processAlive(process.pid, { ...identity, start: process.platform === 'linux'
    ? String(BigInt(identity.start) + 1n) : 'Mon Dec 28 07:42:45 2026' }), false);
});

test('a process started by this test becomes absent after it is reaped', async t => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); });
  await once(child, 'spawn');
  const identity = captureProcessIdentity(child.pid);
  if (['darwin', 'linux'].includes(process.platform)) {
    assert.ok(isProcessIdentity(identity));
    assert.equal(inspectProcessIdentity(child.pid, identity), 'same');
  }
  const closed = once(child, 'close');
  child.stdin.end();
  await closed;
  assert.equal(inspectProcessIdentity(child.pid, identity), 'absent');
});

test('Linux distinguishes PID reuse and reboot from a live, unknown or absent owner', () => {
  assert.equal(inspect(linux, { ...linux }), 'same');
  assert.equal(inspect(linux, { ...linux, start: '123457' }), 'different');
  assert.equal(inspect(linux, { ...linux, boot: nextUuid }), 'different');
  assert.equal(inspect(linux, undefined), 'unknown');
  assert.equal(inspect(undefined, linux), 'unknown');
  assert.equal(inspect(linux, linux, 'absent'), 'absent');
  assert.equal(inspect(linux, linux, 'unknown'), 'unknown');
  assert.equal(inspect(linux, darwin), 'unknown');
  assert.equal(inspectProcessIdentity(123, linux, { probe() { throw new Error('inaccessible'); } }), 'unknown');
  assert.equal(inspectProcessIdentity(123, linux, { probe: () => 'present', read() { throw new Error('inaccessible'); } }), 'unknown');
});

test('macOS needs a stable boot UUID and clock basis before comparing process start', () => {
  assert.equal(inspect(darwin, { ...darwin }), 'same');
  assert.equal(inspect(darwin, { ...darwin, start: 'Mon Dec 28 07:42:45 2026' }), 'different');
  assert.equal(inspect(darwin, { ...darwin, boot: nextUuid }), 'different');
  assert.equal(inspect(darwin, { ...darwin, bootClock: '1796885144:595496',
    start: 'Mon Dec 28 07:42:45 2026' }), 'unknown');
  const legacy = { ...darwin, bootKind: 'boottime', boot: darwin.bootClock };
  assert.equal(inspect(legacy, { ...legacy }), 'same');
  assert.equal(inspect(legacy, { ...legacy, start: 'Mon Dec 28 07:42:45 2026' }), 'unknown');
  assert.equal(inspect(legacy, { ...legacy, boot: '1796885144:595496', bootClock: '1796885144:595496' }), 'unknown');
  assert.equal(inspect(legacy, darwin), 'unknown');
});

test('malformed or missing process evidence cannot prove that a live owner disappeared', () => {
  for (const identity of [null, {}, { ...linux, boot: 'bad' }, { ...linux, start: '-1' },
    { ...darwin, bootKind: 'wrong' }, { ...darwin, start: 'bad' },
    { ...darwin, bootClock: '1:1000000' }, { ...darwin, bootKind: 'boottime' }]) {
    assert.equal(isProcessIdentity(identity), false);
    assert.equal(inspect(identity, linux), 'unknown');
  }
  assert.equal(inspectProcessIdentity(0, linux), 'unknown');
});

test('macOS process start evidence does not depend on the caller timezone', { skip: process.platform !== 'darwin' }, () => {
  const saved = process.env.TZ;
  try {
    process.env.TZ = 'UTC';
    const utc = captureProcessIdentity();
    process.env.TZ = 'Pacific/Honolulu';
    const pacific = captureProcessIdentity();
    assert.deepEqual(pacific, utc);
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
});
