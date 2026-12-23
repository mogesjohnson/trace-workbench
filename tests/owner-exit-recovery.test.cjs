'use strict';
// The native owner dies in the middle of input: the controller runs the verified recovery once, by itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { NativeSupervisor } = require('../src/computer/supervisor.cjs');
const safeError = require('../src/computer/controller.cjs').safeError ?? null;

function owner(apply) {
  const calls = [], children = [];
  const native = new NativeSupervisor({
    verify: async () => {}, configure: async () => ({ providers: {}, allowControlled: false }), parentIdentity: async () => '123456789012345678',
    recoverImpl: async mode => { calls.push(mode); return apply(mode); },
    spawnImpl() {
      const child = new EventEmitter(); child.pid = 1234 + children.length; children.push(child);
      child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.stdin = new Writable({ write(chunk, encoding, done) {
        for (const line of String(chunk).split('\n').filter(Boolean)) {
          const message = JSON.parse(line);
          if (message.method === 'configure') queueMicrotask(() => child.stdout.write(JSON.stringify({ id: message.id, result: { ready: true, version: 1, monitors: 1 } }) + '\n'));
          if (message.method === 'close') queueMicrotask(() => { child.stdout.write(JSON.stringify({ id: message.id, result: { closed: true, cleanup: 'confirmed' } }) + '\n'); setImmediate(() => child.emit('close', 0, null)); });
        }
        done();
      } });
      queueMicrotask(() => child.stdout.write(JSON.stringify({ event: 'hello', version: 1, pid: child.pid }) + '\n'));
      return child;
    },
  });
  return { native, calls, children };
}
const RELEASED = { recovered: true, recoveryRequired: false, processExitConfirmed: true, released: true, attempted: [1], remainingDown: [] };
const settled = promise => promise.then(() => null, error => error);

test('an owner that dies during input is recovered once, the act stays unknown and the desktop is free again', async () => {
  const { native, calls, children } = owner(() => RELEASED);
  await native.acquire('s');
  const running = settled(native.run('bridge', ['drag'], { mutating: true }));
  children[0].emit('close', null, 'SIGKILL');
  const error = await running;
  assert.equal(error.code, 'supervisor_exited'); assert.equal(error.details.outcome, 'unknown');
  assert.deepEqual(error.details.recovery, { attempted: true, released: true, processExitConfirmed: true, reason: 'owner_exited' });
  assert.deepEqual(calls, ['--apply']);
  if (safeError) { const seen = safeError(error); assert.equal(seen.inputRecoveryRequired, undefined); assert.equal(seen.recovery.reason, 'owner_exited'); }
  assert.throws(() => native.assertActive());
  assert.deepEqual(await native.release('s'), { cleanup: 'confirmed', recoveredAfterExit: true });
  await native.acquire('t'); assert.equal((await native.release('t')).cleanup, 'confirmed');
  assert.deepEqual(calls, ['--apply'], 'a normal close applies nothing');
});

test('an apply that fails or is refused keeps the quarantine', async () => {
  for (const apply of [() => ({ recovered: false, code: 'desktop_busy' }), () => { throw new Error('x'); }]) {
    const { native, children } = owner(apply);
    await native.acquire('s');
    const running = settled(native.run('bridge', ['drag'], { mutating: true }));
    children[0].stdin.destroy(); children[0].emit('close', 1, null);
    const error = await running;
    assert.equal(error.details.recovery.released, false); assert.equal(error.details.recovery.reason, 'process_exit_unconfirmed');
    await assert.rejects(native.release('s'), { code: 'supervisor_disconnected' });
  }
});

test('after a stop that the owner reported nothing is applied automatically', async () => {
  const { native, calls, children } = owner(() => RELEASED);
  await native.acquire('s');
  children[0].stdout.write(JSON.stringify({ event: 'stopped', code: 'physical_escape' }) + '\n');
  await new Promise(resolve => setImmediate(resolve));
  children[0].stdin.destroy(); children[0].emit('close', 1, null);
  await native.exit;
  assert.deepEqual(calls, []);
  await assert.rejects(native.release('s'));
});
