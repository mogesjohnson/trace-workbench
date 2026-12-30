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
function fixture({ refuse = {}, ready = true, processName = 'fixture' } = {}) {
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
      finditem: { ...pinned, performed: true, operation: 'finditem', keysReach: null, item: { name: args[6], controlType: 'TreeItem', offscreen: false, selected: false, needsClick: true } },
      keys: { ...pinned, performed: true, operation: 'keys', inputEvents: 2 }, drag: { ...pinned, performed: true, operation: 'drag', inputEvents: 23 }, wheel: { ...pinned, performed: true, operation: 'wheel', inputEvents: 1 },
      hit: { ...pinned, method: 'public-win32-hit', points: Array.from({ length: (args.length - 3) / 2 }, (_, i) => ({ x: Number(args[3 + 2 * i]), y: Number(args[4 + 2 * i]), clear: true })) } }[verb] ?? geometry;
    else value = { status: { hwnd: 1234, processId: 456, processName, coordinateSpace: 'physical-screen-pixels' }, inspect: tree(), 'get-focused': { hasFocus: true, element: button }, invoke: { hwnd: 1234 }, 'send-keys': { hwnd: 1234 } }[verb];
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

// Before an action the bridge reads only the observed control again (targeted). Any doubt reads the whole tree.
const withRoot = (f, element, extra = {}) => { const run = f.backend.supervisor.run;
  f.backend.supervisor.run = async (provider, args, options) => { const result = await run(provider, args, options);
    return provider === 'bridge' && args[0] === 'root' && args.length === 4 ? { stdout: JSON.stringify({ hwnd: '1234', pid: 456, bounds: rect, className: 'App', element, ...extra }), stderr: '', exitCode: 0 } : result; };
  return f; };
const treesDuring = async (f, action, change = observation => observation, target = window) => {
  const observation = change(await f.backend.observe({ window: target, includeScreenshot: false })), before = f.calls.filter(call => call.verb === 'tree').length;
  const result = await f.backend.act({ window: target, observation, action }).catch(error => error);
  return { result, trees: f.calls.filter(call => call.verb === 'tree').length - before };
};
test('an unchanged control is checked without reading the whole tree again', async () => {
  const { result, trees } = await treesDuring(withRoot(fixture(), { ...button }), { type: 'invoke', elementId: 'go' });
  assert.equal(result.performed, true); assert.equal(trees, 0);
});
test('a changed name, type or visibility, a missing control and an unserved check all read the whole tree', async () => {
  for (const element of [{ ...button, name: 'Delete' }, { ...button, type: 'CheckBox' }, { ...button, isOffscreen: true }, { ...button, selector: 'other' }, null]) {
    assert.equal((await treesDuring(withRoot(fixture(), element), { type: 'click', elementId: 'go' })).trees, 1, JSON.stringify(element));
  }
  assert.equal((await treesDuring(fixture({ refuse: { root: 'uia_not_served' } }), { type: 'click', elementId: 'go' }).catch(() => ({ trees: 1 }))).trees, 1);
});
test('a control that lost its place in the tree is refused before input', async () => {
  const f = withRoot(fixture(), null), run = f.backend.supervisor.run; let gone = false;
  f.backend.supervisor.run = async (provider, args, options) => { const result = await run(provider, args, options); if (!(gone && args[0] === 'tree')) return result;
    const value = JSON.parse(result.stdout); value.windows[0].elements[0].children = []; return { ...result, stdout: JSON.stringify(value) }; };
  const { result } = await treesDuring(f, { type: 'click', elementId: 'go' }, observation => { gone = true; return observation; });
  assert.equal(result.code, 'stale_element'); assert.equal(f.seen('bridge').includes('click'), false);
});
test('keys are judged on the whole tree wherever a Windows confirmation box is possible, and only there', async () => {
  // Explorer's own boxes and OperationStatusWindow; any other program's dialog (Save As) cannot be one.
  for (const [className, processName, trees] of [['#32770', 'explorer', 1], ['#32770', 'Explorer.EXE', 1], ['OperationStatusWindow', 'explorer', 1], ['OperationStatusWindow', 'fixture', 1], ['#32770', 'fixture', 0]]) {
    const target = { ...window, processName };
    assert.equal((await treesDuring(withRoot(fixture({ processName }), { ...button }, { className }), { type: 'press_key', key: 'escape' }, undefined, target)).trees, trees, `${className} ${processName}`);
  }
});
test('focus that moved away from the observed control is refused before a key is sent', async () => {
  const f = withRoot(fixture(), { ...button }), run = f.backend.supervisor.run; let moved = false;
  f.backend.supervisor.run = async (provider, args, options) => moved && args[0] === 'focus'
    ? { stdout: JSON.stringify({ hwnd: '1234', pid: 456, hasFocus: true, element: { ...button, selector: 'root', type: 'Window', name: '', ...rect } }), stderr: '', exitCode: 0 } : run(provider, args, options);
  const { result, trees } = await treesDuring(f, { type: 'press_key', key: 'a' }, observation => { moved = true; return observation; });
  assert.match(result.code, /^focus_/); assert.equal(trees, 1); assert.equal(f.seen('bridge').includes('keys'), false);
});
test('set_value goes to the bridge once, falls back only when nothing was written, and is unknown after a failed write', async () => {
  const value = { type: 'set_value', elementId: 'go', value: 'x' }, serve = f => { const run = f.backend.supervisor.run;
    f.backend.supervisor.run = async (provider, args, options) => { const result = await run(provider, args, options);
      return provider === 'bridge' && args[0] === 'value' && !result.exitCode ? { ...result, stdout: JSON.stringify({ hwnd: '1234', pid: 456, performed: true, operation: 'value' }) } : result; }; return f; };
  const ok = serve(fixture()), done = await treesDuring(ok, value);
  assert.equal(done.result.engine, 'public-uia'); assert.equal(ok.seen('winapp').includes('set-value'), false);
  assert.deepEqual(ok.calls.find(call => call.verb === 'value').args.slice(1), ['1234', '456', 'go', 'Button', 'Go', 'x']);
  assert.equal(ok.calls.find(call => call.verb === 'value').options.mutating, true);
  const older = fixture({ refuse: { value: 'uia_not_served' } }); await treesDuring(older, value); assert.equal(older.seen('winapp').includes('set-value'), true);
  const broken = fixture({ refuse: { value: 'set_value_failed' } }), failed = await treesDuring(broken, value);
  assert.equal(failed.result.code, 'set_value_failed'); assert.notEqual(failed.result.details?.outcome, 'not_dispatched'); assert.equal(broken.seen('winapp').includes('set-value'), false);
});
// While a menu slides open the focused control's bounds differ between the tree read and the focus read.
test('focus on a moving control is bound by the bridge\'s UI Automation identity, never by it alone', async () => {
  const moving = { ...button, selector: 'transient-7', width: 14 }, twin = { ...button, selector: 'go-2', automationId: '', x: 40 };
  const bindTo = async (reply, elements = [button, twin]) => {
    const f = fixture(), run = f.backend.supervisor.run;
    f.backend.supervisor.run = async (provider, args, options) => args[0] === 'focus'
      ? { stdout: JSON.stringify({ hwnd: '1234', pid: 456, hasFocus: true, element: moving, ...reply }), stderr: '', exitCode: 0 } : run(provider, args, options);
    const items = elements.map(item => ({ id: item.selector, name: item.name, controlType: item.type, automationId: item.automationId, className: item.className, bounds: { x: item.x, y: item.y, width: item.width, height: item.height } }));
    const { elementId, binding } = await f.backend.focused(window, undefined, items);
    return [elementId, binding];
  };
  assert.deepEqual(await bindTo({ treeSelector: 'go' }), ['go', 'observed-control']);
  assert.deepEqual(await bindTo({ treeSelector: 'go-2' }), ['go-2', 'observed-control'], 'a control with the same name is told apart');
  for (const treeSelector of [undefined, null, 'gone', 7]) assert.deepEqual(await bindTo({ treeSelector }), [null, 'unresolved'], String(treeSelector));
  assert.deepEqual(await bindTo({ treeSelector: 'go' }, [{ ...button, name: 'Stop' }]), [null, 'unresolved'], 'another name');
  assert.deepEqual(await bindTo({ treeSelector: 'go' }, [{ ...button, type: 'Edit' }]), [null, 'unresolved'], 'another type');
});
test('a control that vanishes during a read is read again, input never is', async () => {
  for (const [verb, times, code] of [['tree', 1], ['tree', 2], ['focus', 1], ['root', 1], ['tree', 3, 'stale_element']]) {
    const f = fixture(), run = f.backend.supervisor.run; let left = times;
    f.backend.supervisor.run = async (provider, args, options) => provider === 'bridge' && args[0] === verb && left-- > 0
      ? { stdout: '', stderr: JSON.stringify({ error: { code: 'stale_element', message: 'gone' } }), exitCode: 1 } : run(provider, args, options);
    const observed = f.backend.observe({ window, includeScreenshot: false });
    if (code) await assert.rejects(observed, { code }); else assert.equal((await observed).focused.elementId, 'go', verb);
  }
  const f = fixture({ refuse: { keys: 'stale_element' } }), observation = await f.backend.observe({ window, includeScreenshot: false });
  await assert.rejects(f.backend.act({ window, observation, action: { type: 'press_key', key: 'a' } }));
  assert.equal(f.calls.filter(call => call.verb === 'keys').length, 1);
});
test('escape goes to a window without focus only while a menu of it that the caller has seen is still open', async () => {
  const menu = { hwnd: '777', pid: 456, relation: 'owned', kind: 'menu', className: 'Microsoft.UI.Content.PopupWindowSiteBridge', title: 'PopupHost', zOrder: 0, bounds: rect, boundsSource: 'dwm-frame', topmost: false, uia: { available: false, code: 'x' }, image: null };
  const related = windows => ({ hwnd: '1234', pid: 456, method: 'public-win32-related', menuMode: { available: true, active: false }, truncated: false, windows,
    coverage: { ownerChain: true, threadMenu: true, sameThreadPopups: true, otherThreadsAndProcesses: false } });
  const run = async ({ seen = [menu], now = seen, key = 'escape', refuse, focus = { hasFocus: false }, readFails = false }) => {
    const f = fixture({ refuse }), inner = f.backend.supervisor.run; let list = seen;
    f.backend.supervisor.run = async (provider, args, options) => { const reply = await inner(provider, args, options), json = value => ({ stdout: JSON.stringify(value), stderr: '', exitCode: 0 });
      if (provider === 'bridge' && args[0] === 'related') return list ? json(related(list)) : { stdout: '', stderr: JSON.stringify({ error: { code: 'related_failed', message: 'x' } }), exitCode: 1 };
      return provider === 'bridge' && args[0] === 'focus' ? json({ hwnd: '1234', pid: 456, ...focus }) : reply; };
    const observation = await f.backend.observe({ window, includeScreenshot: false, related: true }); f.calls.length = 0; list = readFails ? null : now;
    const result = await f.backend.act({ window, observation, action: { type: 'press_key', key } }).catch(error => error);
    return { result, keys: f.calls.filter(call => call.provider === 'bridge' && call.verb === 'keys').length, engine: f.seen('winapp').includes('send-keys') };
  };
  for (const key of ['escape', 'Esc']) { const ok = await run({ key }); assert.equal(ok.result.performed, true, String(ok.result.message)); assert.deepEqual([ok.keys, ok.engine], [1, false]); }
  // The unfolded list of a Store app: a window of the app's process, owned by the frame of another one.
  const list = { ...menu, kind: 'window', className: 'Xaml_WindowedPopupClass', pid: 9 }, folded = await run({ seen: [list] });
  assert.deepEqual([folded.result.performed, folded.keys, folded.engine], [true, 1, false]);
  // Seen in Clock: Windows says the app's window has the focus, but no control of it does.
  const nameless = await run({ seen: [list], focus: { hasFocus: true, element: null } }), bare = await run({ seen: [], focus: { hasFocus: true, element: null } });
  assert.deepEqual([nameless.result.performed, nameless.keys, nameless.engine], [true, 1, false], String(nameless.result.message));
  assert.deepEqual([bare.result.code, bare.keys, bare.engine], ['focus_not_acquired', 0, false]);
  const cases = { 'a list not owned': { seen: [{ ...list, relation: 'same-thread-popup' }] }, 'a tip of that class': { seen: [{ ...list, kind: 'tooltip' }] }, 'a list that is gone': { seen: [list], now: [] }, 'never seen': { seen: [], now: [menu] }, 'gone': { now: [] }, 'another menu': { now: [{ ...menu, hwnd: '778' }] }, 'other process': { seen: [{ ...menu, pid: 9 }] },
    'not owned': { seen: [{ ...menu, relation: 'same-thread-popup' }] }, 'a tooltip': { seen: [{ ...menu, kind: 'tooltip' }] }, 'other key': { key: 'enter' }, 'chord': { key: 'ctrl+a' }, 'unreadable': { readFails: true } };
  for (const [name, options] of Object.entries(cases)) {
    const { result, keys, engine } = await run(options);
    assert.deepEqual([result.code, result.details?.outcome, keys, engine], ['focus_not_acquired', 'not_dispatched', 0, false], name);
  }
  // The window lost the front: the bridge refuses, and the engine (which would activate it) is not asked.
  const behind = await run({ refuse: { keys: 'input_not_served' } });
  assert.deepEqual([behind.result.code, behind.result.details?.outcome, behind.engine], ['foreground_not_target', 'not_dispatched', false]);
});
test('a known control list replaces the tree read only while the root and the focused control fit it', async () => {
  const look = async ({ root = {}, focus = { hasFocus: true, element: button }, known = state => state, processName, target = window } = {}) => {
    const f = withRoot(fixture({ processName }), { ...button }, { className: 'Main' }), first = await f.backend.observe({ window: target, includeScreenshot: false, related: true });
    const inner = f.backend.supervisor.run; f.calls.length = 0;
    f.backend.supervisor.run = async (provider, args, options) => { const reply = await inner(provider, args, options);
      if (provider === 'bridge' && args[0] === 'focus') return { ...reply, stdout: JSON.stringify({ hwnd: '1234', pid: 456, ...focus }) };
      return provider === 'bridge' && args[0] === 'root' ? { ...reply, stdout: JSON.stringify({ ...JSON.parse(reply.stdout), className: 'Main', ...root }) } : reply; };
    const state = await f.backend.observe({ window: target, includeScreenshot: false, related: true, known: known({ ...first, rootClassName: 'Main' }) }).catch(error => error);
    return { state, trees: sent(f, 'tree').length };
  };
  const reused = await look();
  assert.deepEqual([reused.trees, reused.state.elementsReused, reused.state.focused.elementId], [0, true, 'go'], String(reused.state.message));
  for (const [name, options] of Object.entries({ 'no focus': { focus: { hasFocus: false } }, 'focus on an unknown control': { focus: { hasFocus: true, element: { ...button, selector: 'new', automationId: 'new' } } },
    'renamed control': { focus: { hasFocus: true, element: { ...button, name: 'Stop' } } }, 'another root class': { root: { className: 'Other' } },
    'a scoped list': { known: state => ({ ...state, rootElementId: 'go' }) }, 'no list bounds': { known: ({ uiaBounds, ...state }) => state } })) {
    const { state, trees } = await look(options);
    assert.ok(trees >= 1, name); assert.equal(state.elementsReused, undefined, name);
  }
  const box = await look({ processName: 'explorer', target: { ...window, processName: 'explorer' }, root: { className: '#32770' }, known: state => ({ ...state, rootClassName: '#32770' }) });
  assert.ok(box.trees >= 1); assert.equal(box.state.elementsReused, undefined);
});
test('before a click the known list serves only while the aimed control reads the same, and its place is the current one', async () => {
  const look = async ({ element = {}, root = {}, known = {}, className = 'Main' } = {}) => {
    const f = fixture(), first = await f.backend.observe({ window, includeScreenshot: false, related: true }), inner = f.backend.supervisor.run; f.calls.length = 0;
    f.backend.supervisor.run = async (provider, args, options) => { const reply = await inner(provider, args, options);
      return provider === 'bridge' && args[0] === 'root' ? { ...reply, stdout: JSON.stringify({ hwnd: '1234', pid: 456, bounds: rect, className, ...(args.length === 4 && element ? { element: { ...button, ...element } } : {}), ...root }) } : reply; };
    const state = await f.backend.observe({ window, includeScreenshot: false, related: true, known: { ...first, rootClassName: className, aim: 'go', ...known } }).catch(error => error);
    return { state, trees: sent(f, 'tree').length };
  };
  const same = await look(), moved = await look({ element: { x: button.x + 1 } });
  assert.deepEqual([same.trees, same.state.elementsReused, same.state.aim], [0, true, undefined], String(same.state.message));
  assert.equal(moved.trees, 0); assert.equal(moved.state.elements.find(item => item.id === 'go').bounds.x, button.x + 1);
  for (const [name, options] of Object.entries({ renamed: { element: { name: 'Stop' } }, 'another type': { element: { type: 'Text' } }, 'scrolled away': { element: { isOffscreen: true } }, gone: { element: null }, 'not in the list': { known: { aim: 'other' } },
    'the window moved': { root: { bounds: { ...rect, x: rect.x + 5 } } }, Firefox: { className: 'MozillaWindowClass' }, Edge: { className: 'Chrome_WidgetWin_1' }, 'a page': { known: { elements: [{ id: 'go', name: button.name, controlType: button.type }, { id: 'p', controlType: 'Document' }] } } })) {
    const { state, trees } = await look(options);
    assert.ok(trees >= 1, name); assert.equal(state.elementsReused, undefined, name);
  }
});
test('an item the bridge has just selected and focused is named without a tree read, and a key goes only to it', async () => {
  const row = { ...button, selector: 'row9', name: 'row 9', type: 'ListItem', automationId: undefined };
  const run = async ({ chosen = true, focus = row, later = focus } = {}) => {
    const f = withRoot(fixture(), { ...button }, { className: 'Main' }), first = await f.backend.observe({ window, includeScreenshot: false, related: true });
    const inner = f.backend.supervisor.run; let now = focus; f.calls.length = 0;
    f.backend.supervisor.run = async (provider, args, options) => { const reply = await inner(provider, args, options);
      if (provider === 'bridge' && args[0] === 'focus') return { ...reply, stdout: JSON.stringify({ hwnd: '1234', pid: 456, hasFocus: true, element: now }) };
      return provider === 'bridge' && args[0] === 'root' ? { ...reply, stdout: JSON.stringify({ ...JSON.parse(reply.stdout), className: 'Main' }) } : reply; };
    const state = await f.backend.observe({ window, includeScreenshot: false, related: true, known: { ...first, rootClassName: 'Main', ...(chosen ? { focusOnChosen: true } : {}) } });
    const looked = sent(f, 'tree').length; f.calls.length = 0; now = later;
    const result = await f.backend.act({ window, observation: state, action: { type: 'press_key', key: 'down' } }).catch(error => error);
    return { state, looked, result, trees: sent(f, 'tree').length, keys: sent(f, 'keys').length };
  };
  const good = await run();
  assert.deepEqual([good.looked, good.state.focused.elementId, good.state.focusAdded, good.state.focusOnChosen], [0, 'row9', 'row9', undefined]);
  assert.deepEqual([good.result.performed, good.trees, good.keys], [true, 0, 1], String(good.result.message));
  // Without the proof from the bridge the window is read whole, as before.
  assert.ok((await run({ chosen: false })).looked >= 1);
  // The focus went on to something else before the key: nothing is sent.
  for (const later of [{ ...row, selector: 'row8', name: 'row 8' }, { ...row, name: 'other' }, { ...button }]) {
    const moved = await run({ later }); assert.deepEqual([moved.result.details?.outcome, moved.keys], ['not_dispatched', 0], later.name);
  }
});
test('a found row that the page would not hear of says that it needs a click, and no key follows it', async () => {
  const f = withRoot(fixture(), { ...button, type: 'Tree' }), observation = await f.backend.observe({ window, includeScreenshot: false });
  const result = await f.backend.act({ window, observation, action: { type: 'find_item', elementId: 'go', name: 'leaf 90', select: true } });
  assert.deepEqual(result.item, { name: 'leaf 90', controlType: 'TreeItem', offscreen: false, selected: false, needsClick: true }); assert.equal(result.keysReach, 'unknown');
  const missing = withRoot(fixture({ refuse: { finditem: 'item_not_found' } }), { ...button, type: 'Tree' });
  const seen = await missing.backend.observe({ window, includeScreenshot: false });
  await assert.rejects(missing.backend.act({ window, observation: seen, action: { type: 'find_item', elementId: 'go', name: 'leaf 900' } }), error => error.code === 'item_not_found' && error.details.outcome === 'not_dispatched');
});
test('a key from an item named by its focus alone names the neighbour the same way, but nothing of another kind', async () => {
  const row = n => ({ ...button, selector: 'row' + n, name: 'row ' + n, type: 'ListItem', automationId: undefined, className: 'Row' });
  const run = async (focus, follows = true) => {
    const f = withRoot(fixture(), { ...button }, { className: 'Main' }), first = await f.backend.observe({ window, includeScreenshot: false, related: true });
    const inner = f.backend.supervisor.run, old = { ...first.elements[0], id: 'row9', name: 'row 9', controlType: 'ListItem', className: 'Row' }; f.calls.length = 0;
    f.backend.supervisor.run = async (provider, args, options) => { const reply = await inner(provider, args, options);
      if (provider === 'bridge' && args[0] === 'focus') return { ...reply, stdout: JSON.stringify({ hwnd: '1234', pid: 456, hasFocus: true, element: focus }) };
      return provider === 'bridge' && args[0] === 'root' ? { ...reply, stdout: JSON.stringify({ ...JSON.parse(reply.stdout), className: 'Main' }) } : reply; };
    const state = await f.backend.observe({ window, includeScreenshot: false, related: true, known: { ...first, rootClassName: 'Main', elements: [...first.elements, old], focused: { hasFocus: true, elementId: 'row9' }, focusAdded: 'row9', ...(follows ? { focusFollows: true } : {}) } });
    const trees = sent(f, 'tree').length; f.calls.length = 0;
    const result = await f.backend.act({ window, observation: state, action: { type: 'press_key', key: 'down' } }).catch(error => error);
    return { state, trees, result, keys: sent(f, 'keys').length };
  };
  const good = await run(row(10));
  assert.deepEqual([good.trees, good.state.focused.elementId, good.state.focusAdded, good.state.focusFollows], [0, 'row10', 'row10', undefined]);
  assert.deepEqual([good.result.performed, good.keys, good.state.elements.some(item => item.id === 'row9')], [true, 1, false], String(good.result.message));
  assert.ok((await run(row(10), false)).trees >= 1);
  for (const other of [{ ...row(10), type: 'Edit' }, { ...row(10), className: 'Other' }]) assert.ok((await run(other)).trees >= 1, other.type);
});
// Chromium builds a page's tree only after the first request: that read has no Document at all.
test('the first look at a Chromium window waits for its page, once, and only there', async () => {
  const page = { selector: 'page', type: 'Document', x: 10, y: 20, width: 100, height: 80 }, full = { ...page, children: [{ ...button }] };
  const run = async (className, answers) => {
    const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } }); let reads = 0;
    backend.served = async verb => verb !== 'tree' ? null : { windows: [{ hwnd: 1234, coordinateSpace: 'physical-screen-pixels', elements: [{ selector: 'root', type: 'Window', className, ...rect, children: answers[Math.min(reads++, answers.length - 1)] }] }] };
    const first = await backend.inspect(window, undefined, 32), after = reads; await backend.inspect(window, undefined, 32);
    return { ids: first.elements.map(element => element.id), after, second: reads - after };
  };
  assert.deepEqual(await run('Chrome_WidgetWin_1', [[], [{ ...page }], [full]]), { ids: ['root', 'page', 'go'], after: 3, second: 1 });
  assert.deepEqual(await run('Chrome_WidgetWin_1', [[full]]), { ids: ['root', 'page', 'go'], after: 1, second: 1 });
  assert.deepEqual(await run('Other', [[], [full]]), { ids: ['root'], after: 1, second: 1 });
  const cut = await run('Chrome_WidgetWin_1', [[{ selector: 'pane', type: 'Pane', ...rect, hasMoreChildren: true }], [full], [full]]);
  assert.deepEqual([cut.after, cut.second], [1, 1], 'a read cut at its depth does not wait');
  const none = await run('Chrome_WidgetWin_1', [[]]);
  assert.ok(none.after > 3 && none.second === 1, 'a window without a page waits once');
});

test('a look while the browser still loads waits for the new page once per load and says so', async () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 }, idle = 'Refresh (Ctrl+R)', busy = 'Stop (Esc)', window = { id: '1234', processId: 7, processCreationTime: '1' };
  const doc = name => [{ selector: name, type: 'Document', value: `http://x/${name}`, ...rect, children: [{ selector: `${name}-text`, type: 'Text', ...rect }] }];
  const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } }); let queue = [], reads = 0;
  backend.served = async verb => { if (verb !== 'tree') return null; reads++; const [reloadHint, children] = queue.length > 1 ? queue.shift() : queue[0];
    return { reloadHint, windows: [{ hwnd: 1234, coordinateSpace: 'physical-screen-pixels', elements: [{ selector: 'root', type: 'Window', className: 'Chrome_WidgetWin_1', ...rect, children }] }] }; };
  const look = async (answers, awaitPage = true) => { queue = answers; reads = 0; const got = await backend.inspect(window, undefined, 32, { awaitPage }); return [got.elements[1]?.id, got.pageLoading === true, reads]; };
  assert.deepEqual(await look([[idle, doc('a')]]), ['a', false, 1]);
  assert.deepEqual(await look([[busy, doc('a')], [busy, doc('a')], [idle, doc('b')]]), ['b', false, 3], 'the page before is not returned when the new one comes in time');
  assert.deepEqual(await look([[busy, []], [busy, doc('c')]]), ['c', true, 2], 'new content ends the wait, the load is still reported');
  assert.deepEqual(await look([[busy, doc('c')]]), ['c', true, 1], 'a new page that loads on costs no wait');
  assert.deepEqual(await look([[idle, doc('c')]]), ['c', false, 1]);
  assert.deepEqual(await look([[busy, doc('c')]], false), ['c', true, 1], 'the check before an action never waits');
  const slow = await look([[busy, doc('c')]]);
  assert.ok(slow[0] === 'c' && slow[1] && slow[2] > 3, 'a slow answer is waited for, bounded, then reported');
  assert.deepEqual(await look([[busy, doc('c')]]), ['c', true, 1], 'and only once per load');
  assert.deepEqual(await look([[undefined, doc('c')]]), ['c', false, 1], 'no reload button, no claim');
});

test('Firefox: the stop button says a page is loading, and only the page in front counts', async () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 }, window = { id: '1234', processId: 7, processCreationTime: '1' };
  const doc = (name, more) => ({ selector: name, name, type: 'Document', value: `http://x/${name}`, ...rect, children: [{ selector: `${name}-text`, type: 'Text', ...rect }], ...more });
  const bar = (id, ...pages) => [{ selector: 'bar', type: 'ToolBar', ...rect, children: [{ selector: 'load', type: 'Button', automationId: id, ...rect }] }, ...pages];
  const idle = (...pages) => bar('reload-button', ...pages), busy = (...pages) => bar('stop-button', ...pages);
  const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } }); let queue = [], reads = 0;
  backend.served = async verb => { if (verb !== 'tree') return null; reads++; const children = queue.length > 1 ? queue.shift() : queue[0];
    return { windows: [{ hwnd: 1234, coordinateSpace: 'physical-screen-pixels', elements: [{ selector: 'root', type: 'Window', className: 'MozillaWindowClass', ...rect, children }] }] }; };
  const look = async (...answers) => { queue = answers; reads = 0; const got = await backend.inspect(window, undefined, 32, { awaitPage: true }); return [got.elements.some(e => e.id === 'b-text'), got.pageLoading === true, reads]; };
  assert.deepEqual(await look(idle(doc('a', { children: [] })), idle(doc('a', { name: '' })), idle(doc('a'))), [false, false, 3], 'the first look waits for the content of the page');
  assert.deepEqual(await look(busy(doc('a')), busy(doc('a')), idle(doc('b'))), [true, false, 3], 'the page before is not returned when the new one comes in time');
  const back = { selector: 'panel', type: 'Pane', ...rect, isOffscreen: true, children: [doc('b')] };
  assert.equal((await look(idle(back, doc('c'))))[0], false, 'nor is what is still marked on screen inside it');
  await look(idle(doc('b')));
  assert.deepEqual((await look(busy(back, doc('blank', { children: [] })), busy(back, doc('c')))).slice(1), [true, 2], 'a tab in the background is not the page');
  const slow = await look(busy(doc('c'), back), busy(doc('c'), back));
  assert.deepEqual([slow[1], slow[2]], [true, 1], 'content of the load is not waited for again');
  await look(idle(doc('c')));
  const late = await look(busy(doc('c')));
  assert.ok(late[1] && late[2] > 3, 'a slow answer is waited for, bounded, then reported');
  assert.deepEqual((await look(busy(doc('c')))).slice(1), [true, 1], 'and only once per load');
});

test('off-screen nodes are not sent unless asked for, and stay counted', async () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 }, window = { id: '1234', processId: 7, processCreationTime: '1' }, asked = [];
  const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } });
  backend.served = async (verb, at, signal, parameters) => { asked.push(parameters[0]); return { offscreenLeftOut: 7000, windows: [{ hwnd: 1234, coordinateSpace: 'physical-screen-pixels',
    elements: [{ selector: 'root', type: 'Window', className: 'X', ...rect, children: [{ selector: 'gone', type: 'Document', isOffscreen: true, ...rect }] }] }] }; };
  const lean = await backend.inspect(window, undefined, 32);
  await backend.inspect(window, undefined, 32, { includeOffscreen: true });
  assert.deepEqual(asked, ['32v', '32']);
  assert.deepEqual([lean.offscreenOmitted, lean.elements.length], [7001, 1]);
});

test('a row of an open drop-down list may be clicked inside its own popup, anything else there may not', async () => {
  const window = { id: '1234', processId: 7, processCreationTime: '1' }, point = [{ x: 5, y: 6 }], row = { controlType: 'ListItem', name: 'Greek' };
  const run = async (top, target, points = point, list = null) => {
    const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } });
    backend.bridge = async () => ({ method: 'public-win32-hit', points: points.map(item => ({ ...item, clear: false, coveredBy: { related: true } })) });
    backend.served = async () => top && { points: [{ ...point[0], ...top }] };
    return backend.assertNoOwnPopup(window, undefined, points, target, list).then(() => 'clear', error => error.code);
  };
  assert.equal(await run({ type: 'ListItem', name: 'Greek' }, row), 'clear');
  assert.equal(await run({ type: 'ListItem', name: 'French' }, row), 'target_occluded');
  assert.equal(await run({ type: 'MenuItem', name: 'Greek' }, row), 'target_occluded');
  const item = { controlType: 'MenuItem', name: 'Page setup' };
  assert.equal(await run({ type: 'MenuItem', name: 'Page setup' }, item), 'clear', 'an item of an open menu');
  assert.equal(await run({ type: 'MenuItem', name: 'Exit' }, item), 'target_occluded');
  assert.equal(await run({ type: 'Button', name: 'Page setup' }, item), 'target_occluded');
  assert.equal(await run({ type: 'Text', name: 'Page setup' }, item), 'clear', 'WinUI names the label inside the item');
  assert.equal(await run({ type: 'Text', name: 'Exit' }, item), 'target_occluded');
  assert.equal(await run({ type: 'Text', name: 'Greek' }, { controlType: 'Button', name: 'Greek' }), 'target_occluded');
  assert.equal(await run({ type: 'List', name: 'English' }, row, point, { controlType: 'List', name: 'English' }), 'clear', 'Firefox names the list');
  assert.equal(await run({ type: 'List', name: 'Other' }, row, point, { controlType: 'List', name: 'English' }), 'target_occluded');
  assert.equal(await run({ type: 'ListItem', name: 'Greek' }, null), 'target_occluded', 'a click by position');
  assert.equal(await run(null, row), 'target_occluded', 'the bridge cannot tell');
  assert.equal(await run({ type: 'ListItem', name: 'Greek' }, row, [...point, ...point]), 'target_occluded', 'a drag');
});

test('an item of an open Windows Forms menu may be clicked inside its own drop-down, a hidden one may not', async () => {
  const window = { id: '1234', pid: 7, processId: 7 }, box = (y, more) => ({ controlType: 'MenuItem', name: 'Open', bounds: { x: 10, y, width: 100, height: 20 }, ...more });
  const row = box(40), items = [box(20, { name: 'New' }), row], menu = { x: 8, y: 18, width: 104, height: 50 };
  const run = async ({ type = 'ToolBar', target = row, siblings = items, popup = menu, windowId = '99', pid = 7 } = {}) => {
    const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } });
    backend.bridge = async () => ({ method: 'public-win32-hit', points: [{ x: 60, y: 50, clear: false, coveredBy: { related: true, windowId: '99' } }] });
    backend.served = async () => ({ points: [{ x: 60, y: 50, type, name: 'FileDropDown' }] });
    backend.relatedWindows = async () => popup ? { available: true, windows: [{ windowId, pid, bounds: popup }] } : { available: false };
    return backend.assertNoOwnPopup(window, undefined, [{ x: 60, y: 50 }], target, null, siblings).then(id => id, error => error.code);
  };
  assert.equal(await run(), '99');
  assert.equal(await run({ type: 'Menu' }), '99', 'older programs name it a Menu');
  assert.equal(await run({ type: 'Menu', popup: { ...menu, y: 38, height: 200 } }), 'target_occluded');
  assert.equal(await run({ siblings: null }), 'target_occluded', 'a menu bar item under another drop-down');
  assert.equal(await run({ siblings: Object.assign([...items], { rightClick: true }) }), '99', 'a right-click menu, as wide as its popup');
  assert.equal(await run({ siblings: Object.assign([...items], { rightClick: true }), popup: { ...menu, width: 200 } }), 'target_occluded', 'a narrower column behind a popup');
  assert.equal(await run({ popup: { ...menu, y: 38, height: 200 } }), 'target_occluded', 'a popup that does not hold the whole menu');
  assert.equal(await run({ siblings: [box(20, { expandState: 'expanded' }), row] }), 'target_occluded', 'a submenu may lie on top');
  assert.equal(await run({ target: box(400) }), 'target_occluded', 'the item has moved');
  assert.equal(await run({ target: { ...row, controlType: 'ListItem' } }), 'target_occluded');
  assert.equal(await run({ type: 'Pane' }), 'target_occluded');
  assert.equal(await run({ popup: null }), 'target_occluded', 'the popups cannot be read');
  assert.equal(await run({ windowId: '98' }), 'target_occluded'); assert.equal(await run({ pid: 8 }), 'target_occluded');
});

test('a control inside a popup of its own window (a floating toolbar) may be clicked when it is itself on top there', async () => {
  const window = { id: '1234', pid: 7, processId: 7 }, bar = { x: 0, y: 0, width: 200, height: 40 };
  const box = { id: 'bold', controlType: 'Button', name: 'Bold', bounds: { x: 10, y: 5, width: 30, height: 30 } };
  const run = async ({ type = 'Button', name = 'Bold', target = box, twins = [], popup = bar, windowId = '99', pid = 7, related = true, points = [{ x: 25, y: 20 }] } = {}) => {
    const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } });
    backend.bridge = async () => ({ method: 'public-win32-hit', points: points.map(item => ({ ...item, clear: false, coveredBy: { related: true, windowId: '99' } })) });
    backend.served = async () => type && { points: [{ x: 25, y: 20, type, name }] };
    backend.relatedWindows = async () => related ? { available: true, windows: [{ windowId, pid, bounds: popup }] } : { available: false };
    return backend.assertNoOwnPopup(window, undefined, points, target, null, null, [box, ...twins]).then(id => id, error => error.code);
  };
  assert.equal(await run(), '99');
  assert.equal(await run({ twins: [{ ...box }] }), '99', 'Paint lists the same control twice');
  assert.equal(await run({ twins: [{ ...box, id: 'other', bounds: { x: 100, y: 5, width: 30, height: 30 } }] }), '99', 'a control of that name elsewhere');
  assert.equal(await run({ name: 'Italic' }), 'target_occluded');
  assert.equal(await run({ type: 'CheckBox' }), 'target_occluded');
  assert.equal(await run({ type: 'Text' }), 'target_occluded', 'a label is not the control');
  assert.equal(await run({ name: '', target: { ...box, name: '' } }), 'target_occluded', 'no name, no proof');
  assert.equal(await run({ target: { ...box, bounds: { x: 10, y: 5, width: 30, height: 60 } } }), 'target_occluded', 'it sticks out: it lies behind');
  assert.equal(await run({ twins: [{ ...box, id: 'other' }] }), 'target_occluded', 'two of that name at the point: either could be on top');
  assert.equal(await run({ target: null }), 'target_occluded', 'a click by position');
  assert.equal(await run({ type: null }), 'target_occluded', 'the bridge cannot tell');
  assert.equal(await run({ related: false }), 'target_occluded', 'the popups cannot be read');
  assert.equal(await run({ windowId: '98' }), 'target_occluded'); assert.equal(await run({ pid: 8 }), 'target_occluded');
  assert.equal(await run({ points: [{ x: 25, y: 20 }, { x: 26, y: 20 }] }), 'target_occluded', 'a drag');
});

test('after a click on a link the look waits for that page, also when the browser shows no load', async () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 }, window = { id: '1234', processId: 7, processCreationTime: '1' };
  const texts = name => Array.from({ length: 10 }, (_, i) => ({ selector: `${name}-${i}`, type: 'Text', ...rect }));
  const link = (selector, value) => ({ selector, name: selector, type: 'Hyperlink', value, ...rect });
  const doc = (address, content) => ({ selector: 'page', name: 'page', type: 'Document', value: `https://x.test/${address}`, ...rect,
    children: [link('next', 'https://x.test/b'), link('here', 'https://x.test/a#part'), link('script', 'javascript:void(0)'), ...texts(content)] });
  const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } }); let queue = [], reads = 0;
  backend.served = async verb => { if (verb !== 'tree') return null; reads++; const page = queue.length > 1 ? queue.shift() : queue[0];
    return { windows: [{ hwnd: 1234, coordinateSpace: 'physical-screen-pixels', elements: [{ selector: 'root', type: 'Window', className: 'MozillaWindowClass', ...rect,
      children: [{ selector: 'load', type: 'Button', automationId: 'reload-button', ...rect }, page] }] }] }; };
  const look = async (...pages) => { queue = pages; reads = 0; const got = await backend.inspect(window, undefined, 32, { awaitPage: true }); return [got.elements.some(e => e.id === 'b-1'), got.pageLoading === true, reads]; };
  assert.deepEqual(await look(doc('a', 'a')), [false, false, 1]);
  for (const id of ['here', 'script', 'unknown']) { backend.linkFollowed(window, id); assert.deepEqual(await look(doc('a', 'a')), [false, false, 1], `${id} leads to no other page`); }
  backend.linkFollowed(window, 'next');
  assert.deepEqual(await look(doc('a', 'a'), doc('b', 'a'), doc('b', 'b')), [true, false, 3], 'a new address with the old content is not the new page yet');
  assert.deepEqual(await look(doc('b', 'b')), [true, false, 1], 'and the wait is over');
  await look(doc('a', 'a')); backend.linkFollowed(window, 'next');
  const slow = await look(doc('a', 'a'));
  assert.ok(!slow[0] && slow[1] && slow[2] > 3, 'a page that does not come is waited for, bounded, then reported');
  assert.deepEqual(await look(doc('a', 'a')), [false, true, 1], 'and waited for only once');
  backend.pagesSeen.get('1234:1').link -= 4000;
  assert.deepEqual(await look(doc('a', 'a')), [false, false, 1], 'after three seconds nothing is claimed');
});

test('a browser window is read deep and filtered by default, with the headings of its page', async () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 }, window = { id: '1234', processId: 7, processCreationTime: '1' };
  const backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } });
  assert.equal(backend.pageDefaults(window), null); backend.browserWindows.add('1234');
  assert.deepEqual(backend.pageDefaults(window), { depth: 32, interactiveOnly: true });
  backend.served = async () => ({ windows: [{ hwnd: 1234, coordinateSpace: 'physical-screen-pixels', elements: [{ selector: 'root', type: 'Window', className: 'MozillaWindowClass', ...rect,
    children: [{ selector: 'page', name: 'p', type: 'Document', ...rect, children: [{ selector: 'title', name: 'Title', type: 'Text', heading: true, ...rect }, { selector: 'text', name: 'words', type: 'Text', ...rect }] }] }] }] });
  const got = await backend.inspect(window, undefined, 32, { interactiveOnly: true });
  assert.deepEqual(got.elements.map(e => [e.id, e.heading]), [['root', undefined], ['page', undefined], ['title', true]]);
});

test('only the field value the bridge vouches for is passed on, never the engine\'s bare value', async () => {
  const rect = { x: 0, y: 0, width: 100, height: 100 }, backend = new WinappBackend({ run: async () => { throw new Error('No unsupervised calls'); } });
  backend.served = async () => ({ windows: [{ hwnd: 1234, coordinateSpace: 'physical-screen-pixels', elements: [{ selector: 'root', type: 'Window', className: 'X', ...rect, children: [
    { selector: 'width', type: 'Edit', name: 'Width', value: '2304', fieldValue: '2304', ...rect }, { selector: 'empty', type: 'Edit', name: 'Empty', fieldValue: '', ...rect },
    { selector: 'zoom', type: 'ComboBox', name: 'Zoom', fieldValue: '', ...rect }, { selector: 'secret', type: 'Edit', name: 'Password', value: 'hunter2', ...rect }] }] }] });
  const { elements } = await backend.inspect({ id: '1234', processId: 7, processCreationTime: '1' }, undefined, 32);
  const held = id => elements.find(element => element.id === id).value;
  assert.deepEqual([held('width'), held('empty'), held('zoom'), held('secret')], ['2304', '', undefined, undefined]);
});
