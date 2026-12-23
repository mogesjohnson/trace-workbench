'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
const { WinappBackend } = require('../src/computer/winapp-backend.cjs');
const rect = { x: 10, y: 20, width: 100, height: 100 }, window = { id: '1234', pid: 456, processName: 'fixture', bounds: rect };
const button = { selector: 'go', name: 'Go', type: 'Button', automationId: 'go', className: 'Button', isEnabled: true, x: 20, y: 30, width: 10, height: 10 };
function png(width, height) {
  const data = Buffer.alloc(33); Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(data); data.writeUInt32BE(width, 16); data.writeUInt32BE(height, 20); return data;
}
// Answers like the native supervisor: `refuse` maps a bridge verb to the error code it reports.
function fixture({ refuse = {}, ready = true } = {}) {
  const calls = [], tree = () => ({ windows: [{ hwnd: 1234, coordinateSpace: 'physical-screen-pixels', elements: [{ selector: 'root', type: 'Window', ...rect, children: [{ ...button }] }] }] });
  const geometry = { hwnd: '1234', pid: 456, frameBounds: rect, windowBounds: rect, minimized: false, enabled: true, foreground: true };
  const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); }, supervisor: { ready, async run(provider, args, options) {
    const verb = provider === 'bridge' ? args[0] : args[1]; calls.push({ provider, verb, args, options });
    if (provider === 'bridge' && refuse[verb]) return { stdout: '', stderr: JSON.stringify({ error: { code: refuse[verb], message: verb } }), exitCode: 1 };
    const pinned = { hwnd: '1234', pid: 456 };
    let value;
    if (verb === 'capture') { await fs.writeFile(args[3], png(100, 100), { flag: 'wx' }); value = { ...pinned, filePath: args[3], width: 100, height: 100 }; }
    else if (verb === 'screenshot') { const file = args[args.indexOf('--output') + 1]; await fs.writeFile(file, png(100, 100)); value = { hwnd: 1234, processId: 456, filePath: file, width: 100, height: 100 }; }
    else if (provider === 'bridge') value = { tree: { ...pinned, ...tree() }, root: { ...pinned, bounds: rect }, focus: { ...pinned, hasFocus: true, element: button }, invoke: { ...pinned, pattern: 'InvokePattern' },
      keys: { ...pinned, performed: true, operation: 'keys', inputEvents: 2 }, drag: { ...pinned, performed: true, operation: 'drag', inputEvents: 23 }, wheel: { ...pinned, performed: true, operation: 'wheel', inputEvents: 1 },
      hit: { ...pinned, method: 'public-win32-hit', points: Array.from({ length: (args.length - 3) / 2 }, (_, i) => ({ x: Number(args[3 + 2 * i]), y: Number(args[4 + 2 * i]), clear: true })) } }[verb] ?? geometry;
    else value = { status: { hwnd: 1234, processId: 456, processName: 'fixture', coordinateSpace: 'physical-screen-pixels' }, inspect: tree(), 'get-focused': { hasFocus: true, element: button }, invoke: { hwnd: 1234 }, 'send-keys': { hwnd: 1234 } }[verb];
    return { stdout: JSON.stringify(value), stderr: '', exitCode: 0 };
  } } });
  const seen = provider => [...new Set(calls.filter(call => call.provider === provider).map(call => call.verb))];
  return { backend, calls, seen };
}
async function shot(t) { const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-uia-')); t.after(() => fs.rm(directory, { recursive: true, force: true })); return path.join(directory, 'shot.png'); }
const reads = ['tree', 'root', 'focus', 'capture'];

test('a supervised observation takes tree, root, focus and picture from the resident bridge', async t => {
  const f = fixture(), state = await f.backend.observe({ window, screenshotPath: await shot(t) });
  for (const verb of reads) assert.ok(f.seen('bridge').includes(verb), verb);
  assert.equal(f.seen('winapp').some(verb => ['inspect', 'get-focused', 'screenshot'].includes(verb)), false);
  assert.equal(state.focused.elementId, 'go'); assert.equal(state.elements[1].id, 'go'); assert.equal(state.screenshot.width, 100);
});
test('a read the bridge does not serve is asked of the pinned engine and gives the same observation', async t => {
  const served = fixture(), refused = fixture({ refuse: { tree: 'uia_not_served', root: 'uia_not_served', focus: 'uia_not_served', capture: 'capture_blank' } });
  const a = await served.backend.observe({ window, screenshotPath: await shot(t) }), b = await refused.backend.observe({ window, screenshotPath: await shot(t) });
  assert.deepEqual(refused.seen('winapp').filter(verb => verb !== 'status').sort(), ['get-focused', 'inspect', 'screenshot']);
  assert.deepEqual([a.elements, a.focused, a.bounds], [b.elements, b.focused, b.bounds]);
});
test('other bridge failures end the observation instead of asking the engine', async () => {
  for (const verb of ['tree', 'root']) {
    const f = fixture({ refuse: { [verb]: 'window_identity_changed' } });
    await assert.rejects(f.backend.observe({ window, includeScreenshot: false }), { code: 'window_identity_changed' });
    assert.equal(f.seen('winapp').includes('inspect'), false);
  }
});
test('the root check at the end still rejects a window that moved', async () => {
  const f = fixture(), run = f.backend.supervisor.run;
  f.backend.supervisor.run = async (provider, args, options) => provider === 'bridge' && args[0] === 'root'
    ? { stdout: JSON.stringify({ hwnd: '1234', pid: 456, bounds: { ...rect, x: 11 } }), stderr: '', exitCode: 0 } : run(provider, args, options);
  await assert.rejects(f.backend.observe({ window, includeScreenshot: false }), { code: 'window_moved' });
});
test('invoke is dispatched once: served, refused before any effect, or failed with an unknown outcome', async () => {
  const act = async f => { const observation = await f.backend.observe({ window, includeScreenshot: false }); return f.backend.act({ window, observation, action: { type: 'invoke', elementId: 'go' } }); };
  const count = (f, provider) => f.calls.filter(call => call.provider === provider && call.verb === 'invoke').length;
  const served = fixture(), receipt = await act(served);
  assert.deepEqual(served.calls.find(call => call.verb === 'invoke').args, ['invoke', '1234', '456', 'go', 'Button', 'Go']);
  assert.equal(served.calls.find(call => call.verb === 'invoke').options.mutating, true);
  assert.deepEqual([receipt.engine, count(served, 'bridge'), count(served, 'winapp')], ['public-uia', 1, 0]);
  const refused = fixture({ refuse: { invoke: 'uia_not_served' } });
  assert.deepEqual([(await act(refused)).engine, count(refused, 'bridge'), count(refused, 'winapp')], ['winapp', 1, 1]);
  for (const code of ['invoke_failed', 'stale_element']) {
    const failed = fixture({ refuse: { invoke: code } });
    await assert.rejects(act(failed), error => error.code === code && error.details.outcome === 'unknown');
    assert.deepEqual([count(failed, 'bridge'), count(failed, 'winapp')], [1, 0]);
  }
});

const input = async (f, action) => { const observation = await f.backend.observe({ window, includeScreenshot: false }); return f.backend.act({ window, observation, action }); };
const sent = (f, verb) => f.calls.filter(call => call.verb === verb);
test('typing, keys, drag and wheel go through the resident bridge once, and winapp is not started', async () => {
  for (const [action, verb, rest] of [
    [{ type: 'type_text', text: 'aB\n' }, 'keys', ['text', 'aB\n']], [{ type: 'press_key', key: 'Ctrl+A' }, 'keys', ['chord', 'ctrl+a']],
    [{ type: 'drag', fromX: 1, fromY: 2, toX: 30, toY: 40 }, 'drag', ['11', '22', '40', '60']],
    [{ type: 'scroll', x: 12, y: 12, deltaX: 0, deltaY: -240 }, 'wheel', ['25', '35', '0', '-240']]]) {
    const f = fixture(), receipt = await input(f, action);
    assert.deepEqual(sent(f, verb).map(call => call.args), [[verb, '1234', '456', ...rest]], action.type);
    assert.equal(sent(f, verb)[0].options.mutating, true); assert.equal(receipt.engine, 'public-win32-sendinput');
    assert.equal(f.seen('winapp').some(name => ['send-keys', 'drag', 'scroll', 'click'].includes(name)), false);
  }
});
test('winapp types only when the bridge sent nothing; a failure after that is unknown and never repeated', async () => {
  const refused = fixture({ refuse: { keys: 'input_not_served' } });
  assert.equal((await input(refused, { type: 'press_key', key: 'alt+f' })).engine, 'winapp');
  assert.deepEqual([sent(refused, 'keys').length, sent(refused, 'send-keys').length], [1, 1]);
  for (const code of ['foreground_lost', 'input_rejected']) {
    const failed = fixture({ refuse: { keys: code } });
    await assert.rejects(input(failed, { type: 'type_text', text: 'abc' }), error => error.code === code && error.details.outcome === 'unknown');
    assert.deepEqual([sent(failed, 'keys').length, sent(failed, 'send-keys').length], [1, 0]);
  }
});
