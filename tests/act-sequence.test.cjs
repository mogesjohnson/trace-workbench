'use strict';
// Several actions in one act (`then`): order, one image at most, and every reason to stop.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createComputerController } = require('../src/computer/controller.cjs');

const button = (id, x, extra = {}) => ({ id, name: `Button ${id}`, controlType: 'Button', enabled: true, offscreen: false, bounds: { x, y: 10, width: 20, height: 20 }, ...extra });
const click = elementId => ({ type: 'click', elementId });

// `after(n)` changes what the window shows once n inputs were sent; `fail(n)` makes input n fail.
async function setup(t, { after = () => ({}), fail = () => null, on, seen = () => {}, native = {} } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'trace-sequence-'));
  const window = { id: '7', pid: 9, processName: 'app', title: 'App' };
  const sent = [], pictures = [];
  const backend = {
    doctor: async () => ({ ready: true }), listWindows: async () => [{ ...window }],
    observe: async ({ screenshotPath, known, awaitFocus }) => { const told = seen({ known, awaitFocus, inputs: sent.length });
      if (screenshotPath) { pictures.push(sent.length); await fs.copyFile(PNG_FILE, screenshotPath); }
      return { window: { ...window }, bounds: { x: 0, y: 0, width: 200, height: 100 }, depth: 8, elements: [button('a', 0), button('b', 30), button('c', 60)],
        focused: { available: true, hasFocus: true, elementId: 'a' }, targetState: { enabled: true, minimized: false, foreground: true }, relatedWindows: { available: true, windows: [] },
        ...(screenshotPath ? { screenshot: { path: screenshotPath } } : {}), ...after(sent.length), ...told };
    },
    act: async ({ action }) => { const error = fail(sent.length + 1); if (error) throw error; sent.push(action); return { performed: true, type: action.type, ...native }; },
    close: async () => {},
    ...(on ? { elementsAt: async (_, points) => points.map(({ x }) => on(x, sent.length)) } : {}),
  };
  const abort = new AbortController();
  const controller = createComputerController({ backend, runtimeDirectory: directory, observationTtlMs: 60000,
    lease: { acquire: async () => {}, assert: async () => {}, release: async () => {} },
    indicator: { signal: abort.signal, start: async () => ({ active: true }), assertActive() {}, stop: async () => {} } });
  t.after(async () => { await controller.close(); await fs.rm(directory, { recursive: true, force: true }); });
  await controller.listWindows();
  const { sessionId } = await controller.openSession({ windowId: '7' });
  const { observationId } = await controller.observe({ sessionId, screenshot: 'none' });
  const act = (action, then, rest = {}) => controller.act({ sessionId, observationId, action, then, ...rest });
  return { act, sent, pictures, controller, sessionId, observationId, abort };
}
const PNG_FILE = path.join(os.tmpdir(), `trace-sequence-${process.pid}.png`);
test.before(() => { const { encode } = require('../src/computer/png-scale.cjs');
  return fs.writeFile(PNG_FILE, encode({ width: 200, height: 100, channels: 4, colorType: 6, pixels: new Uint8Array(200 * 100 * 4) })); });
test.after(() => fs.rm(PNG_FILE, { force: true }));

test('a sequence runs every action in order and its last observation authorizes one more', async t => {
  const c = await setup(t);
  const result = await c.act(click('a'), [click('b'), { type: 'type_text', text: '12' }, { type: 'click', x: 65, y: 15 }]);
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.sequence, { requested: 4, completed: 4, steps: ['click', 'click', 'type_text', 'click'].map(type => ({ type, outcome: 'completed' })) });
  assert.deepEqual(c.sent.map(item => item.elementId ?? item.text ?? item.x), ['a', 'b', '12', 65]);
  assert.ok(result.summary); assert.equal(c.pictures.length, 0);
  assert.equal((await c.controller.act({ sessionId: c.sessionId, observationId: result.observationId, action: click('a') })).outcome, 'completed');
});

test('returnObservation full takes one picture, after the last action', async t => {
  const c = await setup(t);
  await c.controller.observe({ sessionId: c.sessionId }).then(async seen => {
    c.pictures.length = 0;
    const result = await c.controller.act({ sessionId: c.sessionId, observationId: seen.observationId, action: click('a'), then: [click('b'), click('c')], returnObservation: 'full' });
    assert.equal(result.sequence.completed, 3); assert.ok(result.observation.screenshot);
  });
  assert.deepEqual(c.pictures, [3]);
});

test('the summary compares with what the caller saw, not with the previous step', async t => {
  const c = await setup(t, { after: n => n ? { elements: [button('a', 0), button('b', 30), button('c', 60), button('new', 90)] } : {} });
  const result = await c.act(click('a'), [click('b')]);
  assert.deepEqual(result.summary.changes.added.map(item => item.id), ['new']);
});

test('the first action that fails ends the sequence and says which ran', async t => {
  for (const [outcome, whole] of [['not_dispatched', 'partial'], ['unknown', 'unknown']]) {
    const c = await setup(t, { fail: n => n === 2 ? Object.assign(new Error('no'), { code: 'foreground_not_target', details: { outcome } }) : null });
    const result = await c.act(click('a'), [click('b'), click('c')]);
    assert.equal(result.outcome, whole); assert.equal(result.error.code, 'foreground_not_target');
    assert.deepEqual(result.sequence, { requested: 3, completed: 1, stoppedAt: 1, steps: [{ type: 'click', outcome: 'completed' }, { type: 'click', outcome }] });
    assert.equal(c.sent.length, 1); assert.equal(result.observationId, undefined);
  }
});

test('a first action that is not sent keeps the single-action outcome', async t => {
  const c = await setup(t, { fail: () => Object.assign(new Error('no'), { code: 'foreground_not_target', details: { outcome: 'not_dispatched' } }) });
  const result = await c.act(click('a'), [click('b')]);
  assert.equal(result.outcome, 'not_dispatched'); assert.equal(result.sequence.completed, 0); assert.equal(c.sent.length, 0);
});

// The shape the controller passes on: windowId, not id or hwnd.
const popup = (windowId, x, kind) => ({ windowId, kind, bounds: { x, y: 10, width: 40, height: 50 } });
const at = { type: 'click', x: 35, y: 15 };
const changes = {
  sequence_element_changed: [click('b'), { elements: [button('a', 0), button('b', 30, { name: 'Delete' }), button('c', 60)] }],
  sequence_point_changed: [at, { elements: [button('a', 0), button('menu', 30), button('c', 60)] }],
  sequence_window_moved: [at, { bounds: { x: 5, y: 0, width: 200, height: 100 } }],
  sequence_popup_changed: [at, { relatedWindows: { available: true, windows: [popup('99', 30, 'menu')] } }],
  sequence_modal_opened: [{ type: 'press_key', key: 'enter' }, { targetState: { enabled: false } }],
};
for (const [code, [next, state]] of Object.entries(changes)) test(`stops before the next input: ${code}`, async t => {
  const c = await setup(t, { after: n => n ? state : {} });
  const result = await c.act(click('a'), [next, click('c')]);
  assert.equal(result.outcome, 'partial'); assert.equal(result.error.code, code); assert.equal(c.sent.length, 1);
  assert.deepEqual(result.sequence.steps.map(step => step.outcome), ['completed', 'not_dispatched']);
  assert.ok(result.observationId, 'the state after the last input still authorizes one action'); assert.ok(result.summary);
});

const popups = (...windows) => ({ relatedWindows: { available: true, truncated: false, windows } });
const popupCases = {
  'a menu opened beside a position': [[], [popup('m', 150, 'menu')], at, true], 'a menu opened beside a control': [[], [popup('m', 150, 'menu')], click('b'), true],
  'an unknown popup opened beside it': [[], [popup('m', 150, 'other')], at, true], 'one menu replaced by another': [[popup('m', 150, 'menu')], [popup('n', 150, 'menu')], at, true],
  'a popup closed over the target': [[popup('m', 30, 'menu')], [], at, true], 'a tooltip opened over it': [[], [popup('t', 30, 'tooltip')], at, true],
  'a tooltip opened elsewhere': [[], [popup('t', 150, 'tooltip')], at, false], 'a tooltip closed elsewhere': [[popup('t', 150, 'tooltip')], [], at, false],
  'a tooltip closed elsewhere, control': [[popup('t', 150, 'tooltip')], [], click('b'), false], 'a menu closed elsewhere': [[popup('m', 150, 'menu')], [], at, false],
  'nothing changed': [[popup('m', 150, 'menu')], [popup('m', 150, 'menu')], at, false], 'keys use no pointer': [[], [popup('m', 150, 'menu')], { type: 'press_key', key: 'enter' }, false],
};
for (const [name, [was, now, step, stops]] of Object.entries(popupCases)) test(`popup rule, ${stops ? 'stops' : 'runs'}: ${name}`, async t => {
  const c = await setup(t, { after: n => popups(...(n ? now : was)) }), result = await c.act(click('a'), [step]);
  assert.equal(result.error?.code, stops ? 'sequence_popup_changed' : undefined); assert.equal(c.sent.length, stops ? 1 : 2);
});
// Explorer's New menu lies over the first file and is in the tree too: the menu is the reason to name.
test('a menu over the target whose items are in the tree is reported as a menu', async t => {
  const c = await setup(t, { after: n => n ? { ...popups(popup('m', 30, 'menu')), elements: [button('a', 0), button('menu', 30), button('c', 60)] } : popups() });
  const result = await c.act(click('a'), [at]);
  assert.equal(result.error.code, 'sequence_popup_changed'); assert.equal(c.sent.length, 1);
});
test('a shortened popup list cannot clear a step', async t => {
  const c = await setup(t, { after: n => ({ relatedWindows: { available: true, truncated: true, windows: n ? [] : [popup('t', 150, 'tooltip')] } }) });
  assert.equal((await c.act(click('a'), [at])).error.code, 'sequence_popup_changed');
});
test('a covering popup whose state cannot be read stops a position step', async t => {
  const c = await setup(t, { after: () => ({ relatedWindows: { available: false, code: 'x' } }) });
  assert.equal((await c.act(click('a'), [at])).error.code, 'sequence_popup_changed');
});

// A menu drawn inside the window: the buttons under it stay in the tree with their bounds.
const menu = { elements: [button('a', 0), button('b', 30), button('c', 60), { id: 'row', name: 'Row', controlType: 'ListItem', enabled: true, offscreen: false, bounds: { x: 0, y: 0, width: 200, height: 100 } }] };
for (const [name, step] of [['a position', { type: 'click', x: 40, y: 20 }], ['a control', click('b')]]) {
  test(`a menu inside the window stops a step at ${name} it covers, by the hit test and by the tree alone`, async t => {
    for (const on of [(x, sent) => sent ? 'row' : `button-${x}`, undefined]) {
      const { act, sent } = await setup(t, { on, after: n => n ? menu : {} });
      const result = await act(click('a'), [step]);
      assert.equal(result.outcome, 'partial');
      assert.equal(result.error.code, 'sequence_point_changed');
      assert.equal(sent.length, 1);
    }
  });
}
test('the hit test decides over the tree: a new control that is not on top does not stop a step', async t => {
  const { act, sent } = await setup(t, { on: x => `button-${x}`, after: n => n ? menu : {} });
  assert.equal((await act(click('a'), [click('b')])).outcome, 'completed');
  assert.equal(sent.length, 2);
});
test('invoke needs no pointer, so a cover does not stop it', async t => {
  const { act, sent } = await setup(t, { on: (x, n) => n ? 'row' : `button-${x}`, after: n => n ? menu : {} });
  assert.equal((await act(click('a'), [{ type: 'invoke', elementId: 'b' }])).outcome, 'completed');
  assert.equal(sent.length, 2);
});
test('no answer for a place falls back to the tree', async t => {
  const { act } = await setup(t, { on: () => null });
  assert.equal((await act(click('a'), [click('b'), { type: 'click', x: 70, y: 20 }])).outcome, 'completed');
});
test('an unusable later action is refused before anything is sent', async t => {
  const c = await setup(t);
  for (const bad of [click('missing'), { type: 'nope' }, { type: 'click', x: 900, y: 1 }]) await assert.rejects(c.act(click('a'), [bad]), error => error.details.outcome === 'not_dispatched');
  await assert.rejects(c.act(click('a'), []), /1 to 15/); await assert.rejects(c.act(click('a'), Array(16).fill(click('b'))), /1 to 15/);
  assert.equal(c.sent.length, 0);
  assert.equal((await c.act(click('a'))).outcome, 'completed', 'the refusal did not consume the observation');
});

test('a stop signal between two actions sends nothing more', async t => {
  const c = await setup(t, { after: n => { if (n === 1) c.abort.abort(); return {}; } });
  const result = await c.act(click('a'), [click('b'), click('c')]);
  assert.equal(c.sent.length, 1); assert.notEqual(result.outcome, 'completed'); assert.equal(result.sequence.stoppedAt, 0);
});

test('the MCP tool takes a full sequence and refuses a malformed step before input', async t => {
  const { Client, InMemoryTransport } = require('@modelcontextprotocol/client');
  const { createComputerServer } = require('../src/computer/server.cjs');
  const c = await setup(t);
  const [near, far] = InMemoryTransport.createLinkedPair();
  const server = createComputerServer({ controller: { ...c.controller, close: async () => {} } }); await server.connect(far);
  const client = new Client({ name: 'sequence', version: '1.0.0' }); await client.connect(near);
  t.after(async () => { await client.close(); await server.close(); });
  const call = then => client.callTool({ name: 'trace_computer_act', arguments: { sessionId: c.sessionId, observationId: c.observationId, action: click('a'), then } });
  const bad = await call([{ type: 'click', elementId: 'b', count: 4 }]).catch(error => ({ isError: true, error }));
  assert.equal(bad.isError, true); assert.equal(c.sent.length, 0);
  const full = await call(Array.from({ length: 15 }, (_, i) => i % 2 ? { type: 'click', x: 35, y: 15, button: 'left', count: 1 } : { type: 'drag', fromX: 1, fromY: 11, toX: 31, toY: 12 }));
  assert.equal(full.isError, undefined, JSON.stringify(full.content?.[0])); assert.equal(full.structuredContent.sequence.completed, 16); assert.equal(c.sent.length, 16);
});

test('the control list is only carried over to a step that is a key or text, and never handed out', async t => {
  const reads = [], seen = ({ known, inputs }) => { reads.push([inputs, Boolean(known)]); return known ? { elementsReused: true } : {}; };
  const c = await setup(t, { seen }); reads.length = 0;
  const done = await c.act(click('a'), [{ type: 'press_key', key: 'ctrl+a' }, { type: 'type_text', text: '12' }, click('b'), click('c')]);
  assert.equal(done.outcome, 'completed');
  assert.deepEqual(reads, [[1, true], [2, true], [3, false], [4, false], [5, false]]);
  // Stopped on a carried-over list: the window is read whole before the caller gets an observation.
  const s = await setup(t, { seen, after: n => n ? { targetState: { enabled: false, minimized: false, foreground: true } } : {} }); reads.length = 0;
  const stopped = await s.act(click('a'), [{ type: 'type_text', text: '12' }]);
  assert.deepEqual([stopped.outcome, stopped.error.code, s.sent.length], ['partial', 'sequence_modal_opened', 1]);
  assert.deepEqual(reads, [[1, true], [1, false]]);
  assert.ok(stopped.observationId); assert.ok(stopped.summary);
});
test('the look before a click reads only its control when what lies on top there is known, else the whole window', async t => {
  const run = async (then, options = {}) => { const aims = [], c = await setup(t, { on: x => `top${x}`, ...options, seen: ({ known }) => { aims.push(known?.aim); return known ? { elementsReused: true } : {}; } });
    aims.length = 0; const done = await c.act(click('a'), then); return { aims, done, sent: c.sent.length }; };
  const point = { type: 'click', x: 65, y: 15 };
  const all = await run([click('b'), point, { type: 'hover', elementId: 'a' }]);
  assert.equal(all.done.outcome, 'completed'); assert.deepEqual(all.aims, ['b', 'c', 'a', undefined]);
  // No answer about the place, a place without a control, or another kind of step: the whole window.
  assert.deepEqual((await run([click('b')], { on: () => null })).aims, [undefined, undefined]);
  assert.deepEqual((await run([click('b')], { on: undefined })).aims, [undefined, undefined]);
  assert.deepEqual((await run([{ type: 'click', x: 150, y: 80 }])).aims, [undefined, undefined]);
  assert.deepEqual((await run([{ type: 'drag', fromX: 1, fromY: 11, toX: 31, toY: 12 }])).aims, [undefined, undefined]);
  // Something new on top still stops the click, and the caller gets a whole look.
  const covered = await run([click('b')], { on: (x, sent) => sent ? 'menu' : 'b' });
  assert.deepEqual([covered.done.error.code, covered.sent, covered.aims], ['sequence_point_changed', 1, ['b', undefined]]);
});
test('only a key right after the focus was proven on the chosen item may name that item without a whole read', async t => {
  const run = async (keysReach, next) => { const told = [], c = await setup(t, { native: keysReach ? { keysReach } : {}, seen: ({ known }) => { told.push(known?.focusOnChosen); return {}; } });
    told.length = 0; await c.act(click('a'), [next]); return told[0]; };
  const key = { type: 'press_key', key: 'down' };
  assert.equal(await run('item', key), true);
  for (const reach of ['list', 'elsewhere', 'unknown', undefined]) assert.equal(await run(reach, key), undefined, String(reach));
  assert.equal(await run('item', { type: 'type_text', text: 'x' }), undefined);
  assert.equal(await run('item', click('b')), undefined);
});
test('a second key after a chosen item may follow the focus to its neighbour, other steps may not', async t => {
  const run = async (then, after) => { let acts = 0; const told = [], c = await setup(t, { native: { get keysReach() { return acts++ ? undefined : 'item'; } }, seen: ({ known }) => { told.push(known?.focusFollows); return {}; }, after: () => after }); told.length = 0; await c.act(click('a'), then); return told; };
  const key = { type: 'press_key', key: 'down' }, added = { focusAdded: 'a' };
  assert.deepEqual(await run([key, key, key], added), [undefined, true, true, undefined]);
  assert.equal((await run([key, { type: 'type_text', text: 'x' }], added))[1], undefined);
  assert.equal((await run([key, click('b')], added))[1], undefined);
  assert.equal((await run([key, key], {}))[1], undefined);
});
test('only a plain click on a text field followed by typing asks the look to wait for the focus', async t => {
  const waits = [], elements = [button('a', 0), button('b', 30, { controlType: 'Edit' }), button('c', 60)], seen = ({ awaitFocus }) => { waits.push(awaitFocus); return { elements }; };
  const run = async (first, next) => { const c = await setup(t, { seen }); waits.length = 0; const done = await c.act(first, [next]); assert.equal(done.outcome, 'completed'); return waits[0]; };
  const type = { type: 'type_text', text: '12' };
  assert.equal(await run(click('b'), type), 'b');
  assert.equal(await run({ type: 'click', x: 35, y: 15 }, type), 'b');
  assert.equal(await run(click('a'), type), undefined);
  assert.equal(await run({ ...click('b'), button: 'right' }, type), undefined);
  assert.equal(await run(click('b'), click('c')), undefined);
});
test('a key after a selection is sent only when the focus went to the item or its list', () => {
  const { sequenceChange } = require('../src/computer/controller.cjs'), seen = { elements: [], bounds: { x: 0, y: 0, width: 9, height: 9 } };
  const after = (keysReach, action) => sequenceChange(action, seen, seen, { outcome: 'completed', ...(keysReach ? { keysReach } : {}) })?.code;
  const key = { type: 'press_key', key: 'delete' }, text = { type: 'type_text', text: 'a' };
  for (const action of [key, text]) {
    for (const reach of ['elsewhere', 'unknown']) assert.equal(after(reach, action), 'sequence_focus_elsewhere');
    for (const reach of ['item', 'list', undefined]) assert.equal(after(reach, action), undefined);
  }
  assert.equal(after('elsewhere', { type: 'scroll', deltaX: 0, deltaY: 120 }), undefined);
});
