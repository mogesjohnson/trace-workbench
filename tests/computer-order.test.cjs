'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { runOrder, parseOrder } = require('../src/computer/order.cjs');

const box = { x: 1, y: 1, width: 10, height: 10 };
const item = (id, name, controlType = 'Button', more = {}) => ({ id, name, controlType, enabled: true, bounds: box, ...more });
// Each screen is a list of elements; a click on an id listed in `leads` shows the next one.
function fake({ screens, leads = {}, processName = 'notepad', acts = [], popup, relatedWindows }) {
  const log = [], window = { id: '7', title: 'Test', processName };
  let screen = 0, looks = 0;
  return { log,
    launch: async ({ app }) => { log.push(['launch', app]); return { outcome: 'launched', windows: [window] }; },
    listWindows: async () => ({ windows: [window] }),
    openSession: async () => { log.push(['open']); return { sessionId: 's', window }; },
    observe: async () => ({ observationId: `o${looks += 1}`, window, elements: screens[screen], ...(popup ? { relatedWindows: { windows: [{ className: popup }] } } : relatedWindows ? { relatedWindows } : {}) }),
    act: async ({ action }) => {
      log.push([action.type, action.elementId ?? action.text ?? action.key]);
      const next = acts.shift();
      if (next instanceof Error) throw next;
      if (next) return next;
      if (leads[action.elementId] !== undefined) screen = leads[action.elementId];
      return { outcome: 'completed' };
    },
    closeSession: async () => { log.push(['close']); } };
}
const refused = outcome => Object.assign(new Error('no'), { code: 'target_occluded', details: { outcome } });
const run = (controller, steps, more = {}) => runOrder(controller, { app: 'notepad', steps, ...more }, { sleep: async () => {} });

test('a whole order runs in one call and closes its own session', async () => {
  const c = fake({ screens: [[item('a', 'File', 'MenuItem')], [item('b', 'Page setup...', 'MenuItem')], [item('x', 'Orientation', 'Text')]], leads: { a: 1, b: 2 } });
  const result = await run(c, [{ click: 'File' }, { click: 'Page setup' }, { wait: 'orientation' }]);
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(c.log, [['launch', 'notepad'], ['open'], ['click', 'a'], ['click', 'b'], ['close']]);
});

test('a slip anywhere in the order is found before anything is opened', async () => {
  for (const steps of [[], [{ click: 'File' }, { press: 'x' }], [{ click: 'File', key: 'enter' }], [{ click: 'File' }, { go: 'file:///c:/x' }], [{ go: 'https://a:b@example.com' }], [{ click: 'File', kind: 'Pane' }]]) {
    const c = fake({ screens: [[item('a', 'File')]] });
    await assert.rejects(run(c, steps), error => error.details.outcome === 'not_dispatched');
    assert.deepEqual(c.log, []);
  }
  assert.throws(() => parseOrder({ app: 'a', windowId: '1', steps: [{ key: 'enter' }] }), { code: 'invalid_order' });
});

test('a missing or double name stops with nothing sent and the names on screen', async () => {
  const missing = fake({ screens: [[item('a', 'File')]] });
  const first = await run(missing, [{ click: 'Edit', waitMs: 0 }, { click: 'File' }]);
  assert.deepEqual([first.outcome, first.stopped.reason, first.stopped.outcome, first.stopped.names], ['stopped', 'name_not_found', 'not_dispatched', ['File']]);
  assert.deepEqual(missing.log.map(([verb]) => verb), ['launch', 'open', 'close']);
  const screens = [[item('a', 'Home'), item('b', 'Home', 'ListItem'), item('z', 'Home', 'MenuItem', { bounds: { ...box, width: 0 } })]];
  const twice = await run(fake({ screens }), [{ click: 'Home', waitMs: 0 }]);
  assert.deepEqual([twice.stopped.reason, twice.stopped.matches.length], ['name_not_single', 2]);
  const kind = fake({ screens });
  assert.equal((await run(kind, [{ click: 'Home', kind: 'ListItem' }])).outcome, 'completed');
  assert.deepEqual(kind.log[2], ['click', 'b']);
});

test('an item of an open WinUI menu is invoked, the menu itself, a submenu and every other menu are clicked', async () => {
  const file = expandState => item('a', 'File', 'MenuItem', { expandState }), page = item('b', 'Page setup', 'MenuItem'), recent = item('r', 'Recent', 'MenuItem', { expandState: 'collapsed' });
  for (const [popup, verb] of [['Microsoft.UI.Content.PopupWindowSiteBridge', 'invoke'], ['WindowsForms10.Window.20808', 'click'], ['#32768', 'click'], [undefined, 'click']]) {
    const c = fake({ screens: [[file('collapsed')], [file('expanded'), page, recent]], leads: { a: 1 }, popup });
    assert.equal((await run(c, [{ click: 'File' }, { click: 'Recent' }, { click: 'Page setup' }])).outcome, 'completed');
    assert.deepEqual(c.log.slice(2, -1), [['click', 'a'], ['click', 'r'], [verb, 'b']]);
  }
});

test('an order can right-click, always as a real click, and only with the right button', async () => {
  const sent = [], c = fake({ screens: [[item('a', 'File', 'MenuItem', { expandState: 'expanded' }), item('b', 'Page setup', 'MenuItem')]], popup: 'Microsoft.UI.Content.PopupWindowSiteBridge' }), act = c.act;
  c.act = async input => { sent.push(input.action); return act(input); };
  assert.equal((await run(c, [{ click: 'Page setup', button: 'right' }])).outcome, 'completed');
  assert.deepEqual(sent, [{ type: 'click', elementId: 'b', button: 'right' }]);
  for (const step of [{ click: 'File', button: 'left' }, { wait: 'File', button: 'right' }]) await assert.rejects(run(c, [step]), { code: 'invalid_order' });
});

test('one element listed twice counts once, two elements with one name still stop the order', async () => {
  const open = item('b', 'Open', 'MenuItem'), other = { ...item('c', 'Open', 'MenuItem'), bounds: { x: 900, y: 900, width: 20, height: 20 } };
  const twice = fake({ screens: [[open, { ...open }]] });
  assert.equal((await run(twice, [{ click: 'Open' }])).outcome, 'completed');
  const two = await run(fake({ screens: [[open, other]] }), [{ click: 'Open', waitMs: 0 }]);
  assert.equal(two.stopped.reason, 'name_not_single');
});

test('a refused step is tried again, a step with an unknown outcome never is', async () => {
  const screens = [[item('a', 'File')]], clicks = c => c.log.filter(([verb]) => verb === 'click').length;
  const again = fake({ screens, acts: [refused('not_dispatched')] });
  assert.equal((await run(again, [{ click: 'File' }])).outcome, 'completed');
  assert.equal(clicks(again), 2);
  const always = fake({ screens, acts: [1, 2, 3, 4].map(() => refused('not_dispatched')) });
  assert.equal((await run(always, [{ click: 'File' }])).stopped.outcome, 'not_dispatched');
  assert.equal(clicks(always), 3);
  const unknown = fake({ screens, acts: [refused('unknown')] });
  assert.equal((await run(unknown, [{ click: 'File' }, { click: 'File' }])).stopped.outcome, 'unknown');
  assert.equal(clicks(unknown), 1);
});

test('terminals are refused, and go works only in a browser', async () => {
  const terminal = fake({ screens: [[item('a', 'File')]], processName: 'WindowsTerminal' });
  assert.equal((await run(terminal, [{ click: 'File' }])).stopped.reason, 'protected_window');
  assert.deepEqual(terminal.log, [['launch', 'notepad']]);
  assert.equal((await run(fake({ screens: [[]] }), [{ go: 'https://example.com/' }])).stopped.reason, 'not_a_browser');
  const browser = fake({ screens: [[]], processName: 'firefox' });
  assert.equal((await run(browser, [{ go: 'https://example.com/' }])).outcome, 'completed');
  assert.deepEqual(browser.log.slice(2, -1), [['press_key', 'ctrl+t'], ['type_text', 'https://example.com/'], ['press_key', 'delete'], ['press_key', 'enter']]);
});

test('read gives the chosen entry of a closed drop-down list', async () => {
  const list = item('c', 'Scale', 'ComboBox', { treeNodeId: 'n1', expandState: 'collapsed' }), row = (id, name) => item(id, name, 'ListItem', { parentNodeId: 'n1' });
  const read = async elements => (await run(fake({ screens: [elements] }), [{ read: 'Scale' }])).steps[0].found;
  assert.deepEqual(await read([list, row('r', '150%')]), [{ name: 'Scale', controlType: 'ComboBox', value: '150%' }]);
  assert.deepEqual(await read([list, row('r', '150%'), row('q', '200%')]), [{ name: 'Scale', controlType: 'ComboBox' }]);
  assert.deepEqual(await read([{ ...list, expandState: 'expanded' }, row('r', '150%')]), [{ name: 'Scale', controlType: 'ComboBox' }]);
});

test('read * names the rows of an unfolded drop-down list', async () => {
  const at = (x, y, width = 100, height = 20) => ({ bounds: { x, y, width, height } });
  const root = item('w', 'Setup', 'Window', { treeNodeId: 'n0' }), box = item('c', 'Font', 'ComboBox', { treeNodeId: 'n1', parentNodeId: 'n0', expandState: 'expanded', ...at(10, 10) });
  const frame = item('l', 'Font', 'List', { treeNodeId: 'n2', parentNodeId: 'n1', ...at(10, 30, 100, 200) }), row = (i, more = {}) => item(`r${i}`, `Row ${i}`, 'ListItem', { treeNodeId: `r${i}`, parentNodeId: 'n2', ...at(10, 30 + i * 20), ...more });
  const read = async (elements, accessibility = {}, relatedWindows) => {
    const c = fake({ screens: [elements], relatedWindows }), look = c.observe;
    c.observe = async request => ({ ...await look(request), accessibility: { truncated: false, ...accessibility } });
    return (await run(c, [{ read: '*' }])).steps[0];
  };
  const names = [{ name: 'Row 0' }, { name: 'Row 1', selected: true }], two = [row(0), row(1, { selected: true })];
  const whole = await read([root, box, frame, ...two]);
  assert.deepEqual(whole.list, { name: 'Font', items: names });
  assert.equal(whole.complete, true);
  // A list without a name is only in the hierarchy; a box or a row listed twice counts once.
  assert.deepEqual((await read([root, box, ...two], { hierarchy: [{ nodeId: 'n2', parentNodeId: 'n1', controlType: 'List' }] })).list.items, names);
  assert.deepEqual((await read([root, box, { ...box, treeNodeId: 'n9' }, frame, ...two, { ...two[0], id: 'again' }])).list.items, names);
  // Rows out of sight, wherever the count comes from, and more rows than an answer holds.
  const part = { name: 'Font', items: names, more: true };
  for (const [elements, more] of [[two, { offscreenOmitted: 40, offscreenUnder: { n2: 40 } }], [two, { offscreenOmitted: 40 }], [[...two, row(2, { offscreen: true })], {}], [[...two, row(2, { name: '' })], {}]]) {
    const answer = await read([root, box, frame, ...elements], more);
    assert.deepEqual(answer.list, part); assert.equal(answer.complete, undefined);
  }
  assert.deepEqual((await read([root, box, { ...frame, hasMoreChildren: true }, ...two])).list, part);
  assert.equal((await read([root, box, frame, ...two], { offscreenOmitted: 3, offscreenUnder: { n0: 3 } })).list.more, undefined);
  const long = await read([root, box, frame, ...Array.from({ length: 31 }, (_, i) => row(i))]);
  assert.equal(long.list.items.length, 30); assert.equal(long.list.more, true); assert.equal(long.complete, undefined);
  // A Store app hangs the list elsewhere in its tree, inside a popup window.
  const popup = { available: true, windows: [{ kind: 'other', className: 'Xaml_WindowedPopupClass', ...at(0, 25, 200, 300) }] }, away = { ...frame, parentNodeId: 'n0' };
  assert.deepEqual((await read([root, box, away, ...two], {}, popup)).list, { name: 'Font', items: names });
  assert.equal((await read([root, box, away, ...two])).list, undefined);
  assert.equal((await read([root, box, away, ...two, row(5, { parentNodeId: 'n0' })], {}, popup)).list, undefined);
  // Folded, two unfolded, or no rows: nothing is claimed.
  assert.equal((await read([root, { ...box, expandState: 'collapsed' }, frame, ...two])).list, undefined);
  assert.equal((await read([root, box, { ...box, id: 'd', treeNodeId: 'n8', ...at(300, 10) }, frame, ...two])).list, undefined);
  assert.equal((await read([root, box])).list, undefined);
});

test('read * says complete only when nothing is left out', async () => {
  const root = item('w', 'Setup', 'Window', { treeNodeId: 'n0' }), bar = item('tb', '', 'TitleBar', { treeNodeId: 'n1', parentNodeId: 'n0' });
  const plainOne = [root, bar, item('x', 'Close', 'Button', { parentNodeId: 'n1' }), item('t', 'Orientation', 'Text', { parentNodeId: 'n0' }), item('c', 'Cancel', 'Button', { parentNodeId: 'n0' })];
  const complete = async (elements, truncated = false, offscreenOmitted = 0) => {
    const c = fake({ screens: [elements] }), look = c.observe;
    c.observe = async request => ({ ...await look(request), accessibility: { truncated, ...(offscreenOmitted ? { offscreenOmitted } : {}) } });
    return (await run(c, [{ read: '*' }])).steps[0].complete;
  };
  assert.equal(await complete(plainOne), true);
  assert.equal(await complete(plainOne, true), undefined);
  const many = (count, type) => Array.from({ length: count }, (_, i) => item(`m${i}`, `Line ${i}`, type, { parentNodeId: 'n0' }));
  assert.equal(await complete([...plainOne, ...many(25, 'Text')]), true);
  assert.equal(await complete([...plainOne, ...many(20, 'CheckBox')]), undefined);
  assert.equal(await complete([...plainOne, item('b', 'x'.repeat(6001), 'Text', { parentNodeId: 'n0' })]), undefined);
  assert.equal(await complete(plainOne, false, 2), undefined);
  assert.equal(await complete([...plainOne, item('p', '', 'Pane', { parentNodeId: 'n0' })]), undefined);
  assert.equal(await complete([...plainOne, item('r', '', 'RadioButton', { parentNodeId: 'n0' })]), undefined);
  assert.equal(await complete([...plainOne, item('l', 'Row', 'ListItem', { parentNodeId: 'n0' })]), undefined);
});

test('alt+f4 finds the X of a window without a title bar, never a Close elsewhere', async () => {
  const at = (x, y = 0) => ({ bounds: { x, y, width: 70, height: 44 } }), root = item('w', 'Files', 'Window', { treeNodeId: 'n0', parentNodeId: null });
  const min = item('a', 'Minimize', 'Button', { parentNodeId: 'n0', ...at(100) }), max = item('b', 'Maximize', 'Button', { parentNodeId: 'n0', ...at(170) });
  const x = item('x', 'Close', 'Button', { parentNodeId: 'n0', ...at(240) }), inside = item('p', 'Close', 'Button', { parentNodeId: 'n5', ...at(240) });
  const pressed = async elements => { const c = fake({ screens: [elements] }); await run(c, [{ key: 'alt+f4' }]); return c.log.filter(([verb]) => verb === 'click' || verb === 'press_key'); };
  assert.deepEqual(await pressed([root, inside, min, max, x]), [['click', 'x']]);
  for (const elements of [[root, min, max, inside], [root, x], [root, min, max, { ...x, ...at(240, 90) }]]) assert.deepEqual(await pressed(elements), [['press_key', 'alt+f4']]);
});
test('alt+f4 finds the X of a Store app, named after the window, and no other', async () => {
  const at = (x, y = 0) => ({ bounds: { x, y, width: 69, height: 48 } }), root = item('w', 'Settings', 'Window', { treeNodeId: 'n0', parentNodeId: undefined });
  const button = (id, name, x, more = {}) => item(id, name, 'Button', { automationId: name.split(' ')[0].replace('Restore', 'Maximize'), parentNodeId: 'n1', ...at(x), ...more });
  const min = button('a', 'Minimize Settings', 100), max = button('b', 'Restore Settings', 170), x = button('x', 'Close Settings', 240);
  const pressed = async elements => { const c = fake({ screens: [elements] }); await run(c, [{ key: 'alt+f4' }]); return c.log.filter(([verb]) => verb === 'click' || verb === 'press_key'); };
  assert.deepEqual(await pressed([root, min, max, x]), [['click', 'x']]);
  for (const elements of [[root, x], [root, min, max, { ...x, name: 'Close Bluetooth' }], [root, min, max, { ...x, parentNodeId: 'n7' }], [root, min, max, { ...x, ...at(240, 90) }]])
    assert.deepEqual(await pressed(elements), [['press_key', 'alt+f4']]);
});
test('alt+f4 presses the X of the window and never sends the key when there is one', async () => {
  const bar = item('tb', '', 'TitleBar', { treeNodeId: 'n1' }), x = item('x', 'Close', 'Button', { parentNodeId: 'n1' });
  const c = fake({ screens: [[bar, x, item('y', 'Close')]], acts: [{ outcome: 'target_closed_after_dispatch' }] });
  const result = await run(c, [{ key: 'alt+f4' }]);
  assert.deepEqual([result.outcome, result.window.closed, result.steps[0].pressed], ['completed', true, 'Close button of the window']);
  assert.deepEqual(c.log.filter(([verb]) => verb === 'click' || verb === 'press_key'), [['click', 'x']]);
  const none = fake({ screens: [[item('y', 'Close')]] });
  await run(none, [{ key: 'alt+f4' }]);
  assert.deepEqual(none.log.filter(([verb]) => verb === 'click' || verb === 'press_key'), [['press_key', 'alt+f4']]);
});

test('a page is reported with its headings, and read * gives the text on screen', async () => {
  const page = [item('h', 'Example Domains', 'Text', { heading: true }), item('t', 'We provide a service.', 'Text'), item('u', 'Below', 'Text', { offscreen: true }), item('b', 'More')];
  const result = await run(fake({ screens: [page] }), [{ read: '*' }]);
  assert.deepEqual(result.headings, ['Example Domains']);
  assert.equal(result.steps[0].text, 'Example Domains\nWe provide a service.');
  const long = await run(fake({ screens: [[item('t', 'x'.repeat(7000), 'Text')]] }), [{ read: '*' }]);
  assert.deepEqual([long.steps[0].text.length, long.steps[0].cut, long.headings], [6000, true, undefined]);
});

test('read * of a dialog gives its title and its controls with their state', async () => {
  const bar = item('tb', '', 'TitleBar', { treeNodeId: 'n1' }), dialog = [bar, item('x', 'Close', 'Button', { parentNodeId: 'n1' }), item('t', 'Source', 'Text'),
    item('l', 'Local', 'RadioButton', { selected: true }), item('r', 'Network', 'RadioButton'), item('m', 'Machine', 'Edit', { enabled: false, value: '' }), item('c', 'Cancel')];
  const [step] = (await run(fake({ screens: [dialog] }), [{ read: '*' }])).steps;
  assert.deepEqual([step.title, step.text], ['Test', 'Source']);
  assert.deepEqual(step.controls, [{ name: 'Local', controlType: 'RadioButton', selected: true }, { name: 'Network', controlType: 'RadioButton' },
    { name: 'Machine', controlType: 'Edit', value: '', enabled: false }, { name: 'Cancel', controlType: 'Button' }]);
  assert.equal((await run(fake({ screens: [dialog], processName: 'firefox' }), [{ read: '*' }])).steps[0].controls, undefined);
  const many = Array.from({ length: 30 }, (_, at) => item('b' + at, 'Key ' + at));
  assert.deepEqual((await run(fake({ screens: [[...many, item('k', 'Loop', 'CheckBox', { toggleState: 'on' })]] }), [{ read: '*' }])).steps[0].controls, [{ name: 'Loop', controlType: 'CheckBox', toggleState: 'on' }]);
});

test('read * keeps on/off switches in a window full of buttons', async () => {
  const many = Array.from({ length: 30 }, (_, at) => item('b' + at, 'Key ' + at)), on = item('s', 'OneDrive', 'Button', { toggleState: 'on' });
  const [step] = (await run(fake({ screens: [[...many, on]] }), [{ read: '*' }])).steps;
  assert.deepEqual(step.controls, [{ name: 'OneDrive', controlType: 'Button', toggleState: 'on' }]);
  assert.equal(step.outOfView, undefined);
  const c = fake({ screens: [[...many, on]] }), plain = c.observe;
  c.observe = async (request, ...rest) => { const seen = await plain.call(c, request, ...rest);
    return request.includeOffscreen ? { ...seen, elements: [...seen.elements, item('z', 'Steam', 'Button', { toggleState: 'off', offscreen: true })] } : { ...seen, accessibility: { ...seen.accessibility, truncated: false, offscreenOmitted: 1 } }; };
  assert.deepEqual((await run(c, [{ read: '*' }])).steps[0].outOfView, [{ name: 'Steam', toggleState: 'off' }]);
});

test('read * looks deeper than the usual 8 levels, where Settings keeps its switches', async () => {
  const many = Array.from({ length: 30 }, (_, at) => item('b' + at, 'Key ' + at)), deep = item('s', 'OneDrive', 'Button', { toggleState: 'on' });
  const c = fake({ screens: [many] }), plain = c.observe;
  c.observe = async (request, ...rest) => { const seen = await plain.call(c, request, ...rest); return (request.accessibilityDepth ?? 8) > 8 ? { ...seen, elements: [...seen.elements, deep] } : seen; };
  assert.deepEqual((await run(c, [{ read: '*' }])).steps[0].controls, [{ name: 'OneDrive', controlType: 'Button', toggleState: 'on' }]);
});

test('a wait for words a finished page does not have ends early and brings the text of the page', async () => {
  const words = [item('h', 'Serendipity', 'Text', { heading: true }), item('t', 'Horace Walpole made the word.', 'Text')];
  const go = async (look, processName = 'firefox') => {
    let time = 0, looks = 0; const c = fake({ screens: [words], processName }), seen = c.observe;
    c.observe = async () => ({ ...await seen(), ...look(looks += 1) });
    const result = await runOrder(c, { app: 'firefox', steps: [{ wait: 'coined by', waitMs: 15000 }] }, { now: () => time, sleep: async ms => { time += ms; } });
    return { ...result, time };
  };
  const still = await go(() => ({}));
  assert.deepEqual([still.stopped.reason, still.stopped.outcome, still.stopped.headings], ['name_not_found', 'not_dispatched', ['Serendipity']]);
  assert.equal(still.stopped.text, 'Serendipity\nHorace Walpole made the word.');
  assert.ok(still.time >= 3000 && still.time < 3200, String(still.time));
  // A running counter is no change; a page still loading, changing words and other programs get the whole time.
  assert.ok((await go(n => ({ elements: [...words, item('c', `${n} views`, 'Text')] }))).time < 3200);
  assert.ok((await go(() => ({ accessibility: { pageLoading: true } }))).time >= 15000);
  assert.ok((await go(n => ({ elements: [...words, item('c', 'x'.repeat(n), 'Text')] }))).time >= 15000);
  const program = await go(() => ({}), 'notepad');
  assert.ok(program.time >= 15000); assert.equal(program.stopped.text, undefined);
});

test('a failed close stays an error and still says which steps are done', async () => {
  const c = fake({ screens: [[item('a', 'File')]] });
  c.closeSession = async () => { throw Object.assign(new Error('no'), { code: 'input_recovery_required' }); };
  await assert.rejects(run(c, [{ click: 'File' }, { key: 'enter' }]), error => {
    assert.equal(error.code, 'input_recovery_required');
    assert.deepEqual([error.order.outcome, error.order.steps.length], ['completed', 2]);
    return true;
  });
});

test('through the server, a failed close names the native reason and still carries the step report', async t => {
  const { Client, InMemoryTransport } = require('@modelcontextprotocol/client');
  const { createComputerServer } = require('../src/computer/server.cjs');
  const c = fake({ screens: [[item('a', 'File')]] });
  c.closeSession = async () => { throw Object.assign(new Error('no'), { code: 'input_recovery_required', details: { native: { phase: 'quarantined', reason: 'foreground_changed' } } }); };
  const [near, far] = InMemoryTransport.createLinkedPair();
  const server = createComputerServer({ controller: { doctor: async () => ({}), ...c, close: async () => {} } }); await server.connect(far);
  const client = new Client({ name: 'order', version: '1.0.0' }); await client.connect(near);
  t.after(async () => { await client.close(); await server.close(); });
  const answer = await client.callTool({ name: 'trace_computer_do', arguments: { windowTitle: 'Test', steps: [{ click: 'File' }, { key: 'enter' }] } });
  assert.equal(answer.isError, true);
  assert.equal(answer.structuredContent.error.code, 'input_recovery_required');
  assert.deepEqual(answer.structuredContent.error.native, { phase: 'quarantined', reason: 'foreground_changed' });
  assert.deepEqual([answer.structuredContent.order.outcome, answer.structuredContent.order.steps.length], ['completed', 2]);
});

test('read gives what a field holds, and a wait is not met by words that only stand in a field', async () => {
  const width = item('w', 'Width', 'Edit', { value: '2304' }), long = item('n', 'Note', 'Edit', { value: 'x'.repeat(300) });
  assert.deepEqual((await run(fake({ screens: [[width]] }), [{ read: 'Width' }])).steps[0].found, [{ name: 'Width', controlType: 'Edit', value: '2304' }]);
  const all = (await run(fake({ screens: [[width, long]] }), [{ read: '*' }])).steps[0];
  assert.deepEqual([all.controls[0].value, all.controls[1].value.length, all.complete], ['2304', 201, undefined]);
  assert.equal((await run(fake({ screens: [[item('s', 'Search', 'Edit', { value: 'dogs' })]] }), [{ wait: 'dogs', waitMs: 100 }])).outcome, 'stopped');
});

test('read * says which menu is open and lists only its items', async () => {
  const entry = (name, x, y, width, height, more = {}) => ({ ...item(name, name, 'MenuItem'), bounds: { x, y, width, height }, ...more });
  const bar = state => [entry('System', 86, 86, 33, 33, { expandState: 'collapsed' }), entry('File', 86, 120, 48, 29, { expandState: state }), entry('Edit', 134, 120, 52, 29, { expandState: 'collapsed' })];
  const drop = [entry('Save as', 89, 187, 242, 35, { expandState: 'collapsed' }), entry('Open...', 89, 152, 242, 35), entry('Print...', 89, 222, 242, 35, { enabled: false })];
  const menu = async (elements, more) => (await run(fake({ screens: [elements], ...more }), [{ read: '*' }])).steps[0].menu;
  assert.deepEqual(await menu([...drop, ...bar('expanded')]), { name: 'File', items: [{ name: 'Open...' }, { name: 'Save as', submenu: true }, { name: 'Print...', enabled: false }] });
  // At the lower edge of the screen it opens upward; the title bar's "System" alone is no menu.
  const up = drop.map(one => ({ ...one, bounds: { ...one.bounds, y: one.bounds.y - 140 } }));
  assert.deepEqual((await menu([...up, ...bar('expanded')])).items.map(one => one.name), ['Open...', 'Save as', 'Print...']);
  assert.equal(await menu(bar('expanded')), undefined);
  // A submenu lies beside its entry, on either side; the name is the way there. Its own submenu goes on from it.
  const opened = [drop[1], { ...drop[0], expandState: 'expanded' }, drop[2], ...bar('expanded')];
  const right = [entry('PNG', 339, 192, 153, 35), entry('Other', 339, 227, 153, 35, { expandState: 'collapsed' })];
  assert.deepEqual(await menu([...right, ...opened]), { name: 'File > Save as', items: [{ name: 'PNG' }, { name: 'Other', submenu: true }] });
  assert.equal((await menu([...right.map(one => ({ ...one, bounds: { ...one.bounds, x: 89 - 153 } })), ...opened])).name, 'File > Save as');
  assert.deepEqual(await menu([entry('TIFF', 492, 230, 100, 35), right[0], { ...right[1], expandState: 'expanded' }, ...opened]), { name: 'File > Save as > Other', items: [{ name: 'TIFF' }] });
  assert.equal(await menu([...right.map(one => ({ ...one, bounds: { ...one.bounds, x: 700 } })), ...opened]), undefined);
  // A right-click menu: nothing is expanded, a popup of kind "menu" holds the items. Without that popup nothing is claimed.
  const related = { available: true, windows: [{ windowId: '9', kind: 'menu', bounds: { x: 88, y: 150, width: 244, height: 110 } }] }, context = [...drop, ...bar('collapsed')];
  assert.deepEqual(await menu(context, { relatedWindows: related }), { name: 'right-click menu', items: [{ name: 'Open...' }, { name: 'Save as', submenu: true }, { name: 'Print...', enabled: false }] });
  // File Explorer: one menu in two windows (icons, list), and every item listed twice with two ids.
  const icon = { id: 'cut1', name: 'Cut', controlType: 'MenuItem', bounds: { x: 910, y: 910, width: 40, height: 40 } }, row = { id: 'open1', name: 'Open', controlType: 'MenuItem', bounds: { x: 910, y: 1010, width: 200, height: 30 } };
  const two = { available: true, windows: [{ kind: 'menu', bounds: { x: 900, y: 1000, width: 220, height: 90 } }, { kind: 'menu', bounds: { x: 900, y: 900, width: 220, height: 60 } }] };
  assert.deepEqual(await menu([icon, { ...icon, id: 'cut2' }, row, { ...row, id: 'open2' }], { relatedWindows: two }), { name: 'right-click menu', items: [{ name: 'Cut' }, { name: 'Open' }] });
  assert.equal(await menu(context, { relatedWindows: { available: true, windows: [{ ...related.windows[0], kind: 'tooltip' }] } }), undefined);
  assert.equal(await menu(context, { relatedWindows: { available: false } }), undefined);
  // Its submenu, also with one row level with the entry (By name was left out).
  const sort = [entry('By name', 331, 187, 207, 35), entry('By date', 331, 222, 207, 35)], sorted = [{ ...drop[0], expandState: 'expanded' }, ...drop.slice(1), ...bar('collapsed')];
  assert.deepEqual(await menu([...sort, ...sorted]), { name: 'right-click menu > Save as', items: [{ name: 'By name' }, { name: 'By date' }] });
  // Closed, a submenu whose items are not there yet: nothing is claimed.
  assert.equal(await menu([...drop, ...bar('collapsed')]), undefined);
  assert.equal(await menu([{ ...drop[0], expandState: 'expanded' }, ...drop.slice(1), ...bar('expanded')]), undefined);
  assert.equal(await menu(drop.map(one => ({ ...one, expandState: undefined }))), undefined);
});

test('read * covers an open dialog inside the window and leaves out the controls behind it', async () => {
  const node = (id, parentNodeId, name, controlType, more = {}) => ({ ...item(id, name, controlType), treeNodeId: id, parentNodeId, ...more });
  const popup = (id, name) => node(id, 'w', name, 'Window', { className: 'Popup' });
  const behind = [node('w', null, 'Test', 'Window'), popup('p', 'Popup'), node('c', 'w', 'Color 1: Black', 'RadioButton', { selected: true })];
  const dialog = [popup('d', 'Image Properties'), node('g', 'd', 'Units', 'Group'), node('r', 'g', 'Pixels', 'RadioButton', { selected: true }), node('o', 'd', 'OK', 'Button')];
  const read = async elements => (await run(fake({ screens: [elements] }), [{ read: '*' }])).steps[0];
  const open = await read([...behind, ...dialog]);
  assert.equal(open.dialog, 'Image Properties');
  assert.deepEqual(open.controls.map(control => control.name), ['Pixels', 'OK']);
  for (const other of [behind, [...behind, popup('t', 'Tip')], [...behind, ...dialog, popup('d2', 'Second'), node('o2', 'd2', 'Yes', 'Button')]]) {
    const plain = await read(other);
    assert.equal(plain.dialog, undefined);
    assert.ok(plain.controls.some(control => control.name === 'Color 1: Black'));
  }
  // What is cut or offscreen behind the dialog does not make the dialog incomplete; in it, or without a known place, it does.
  const full = [...behind, popup('d', 'Image Properties'), node('r', 'd', 'Pixels', 'RadioButton'), node('o', 'd', 'OK', 'Button')];
  const complete = async (accessibility, elements = full) => {
    const c = fake({ screens: [elements] }), look = c.observe;
    c.observe = async request => ({ ...await look(request), accessibility });
    return (await run(c, [{ read: '*' }])).steps[0].complete;
  };
  const cut = id => full.map(item => item.id === id ? { ...item, hasMoreChildren: true } : item);
  assert.equal(await complete({ truncated: true, offscreenOmitted: 2, offscreenUnder: { w: 1, c: 1 } }, cut('c')), true);
  assert.equal(await complete({ truncated: true }, cut('r')), undefined);
  assert.equal(await complete({ truncated: true }, cut('d')), undefined);
  assert.equal(await complete({ truncated: false, offscreenOmitted: 2, offscreenUnder: { w: 1, d: 1 } }), undefined);
  assert.equal(await complete({ truncated: false, offscreenOmitted: 3, offscreenUnder: { w: 2 } }), undefined);
  assert.equal(await complete({ truncated: false, hierarchy: [{ nodeId: 'h', parentNodeId: 'd', name: 'Hint', controlType: 'Text' }] }), undefined);
});

// Two windows of one program: a click on "Properties" in the first opens the second (or another window comes forward).
function twoWindows(second) {
  const first = { id: '7', title: 'Folder', processName: 'explorer', pid: 5, processCreationTime: 'a' }, log = [];
  let front = '7', at, shown = [first, ...(second.old ? [second] : [])];
  const at7 = [item('p', 'Properties', 'MenuItem'), item('q', 'Refresh')], at8 = [item('ok', 'OK'), item('s', 'Size: 6 bytes', 'Text')];
  return { log,
    listWindows: async () => ({ windows: shown.map(window => ({ ...window, foreground: window.id === front })) }),
    openSession: async ({ windowId }) => { log.push(['open', windowId]); at = windowId; front = windowId; return { sessionId: windowId, window: shown.find(window => window.id === windowId) }; },
    observe: async () => ({ observationId: 'o', window: shown.find(window => window.id === at), elements: at === '7' ? at7 : at8, targetState: { foreground: front === at } }),
    act: async ({ action }) => {
      log.push([action.type, action.elementId ?? action.key]);
      if (action.elementId === 'p') { shown = [first, second]; front = second.id; }
      if (action.elementId === 'ok') { shown = [first]; front = '7'; return { outcome: 'target_closed_after_dispatch' }; }
      return { outcome: 'completed' };
    },
    closeSession: async ({ sessionId }) => { log.push(['close', sessionId]); } };
}
const properties = { id: '8', title: 'alpha.txt Properties', processName: 'explorer', pid: 5, processCreationTime: 'a' };
test('an order goes on in the window its own step opened, says so, and comes back when it closes', async () => {
  const c = twoWindows(properties);
  const result = await runOrder(c, { windowId: '7', steps: [{ click: 'Properties' }, { read: 'size' }, { click: 'OK' }, { click: 'Refresh' }] }, { sleep: async () => {} });
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(result.opened, [{ step: 1, id: '8', title: 'alpha.txt Properties' }]);
  assert.deepEqual(c.log, [['open', '7'], ['click', 'p'], ['close', '7'], ['open', '8'], ['click', 'ok'], ['close', '8'], ['open', '7'], ['click', 'q'], ['close', '7']]);
});
test('a window that was there before, or of another process, is never taken over', async () => {
  for (const other of [{ ...properties, old: true }, { ...properties, pid: 6 }, { ...properties, processCreationTime: 'b' }]) {
    const c = twoWindows(other), result = await runOrder(c, { windowId: '7', steps: [{ click: 'Properties' }, { click: 'Refresh' }] }, { sleep: async () => {} });
    assert.equal(result.opened, undefined);
    assert.deepEqual(c.log.filter(([what]) => what === 'open'), [['open', '7']]);
  }
});

test('a control is found without the colon its name ends with; the name without a colon wins', async () => {
  const c = fake({ screens: [[item('a', 'Font :', 'ComboBox')], [item('b', 'Size', 'ComboBox'), item('d', 'Size:', 'ComboBox')], [item('x', 'done', 'Text')]], leads: { a: 1, b: 2 } });
  const r = await run(c, [{ click: 'font' }, { click: 'size' }]);
  assert.equal(r.outcome, 'completed', JSON.stringify(r));
  const two = await run(fake({ screens: [[item('a', 'Size :', 'ComboBox'), item('b', 'Size:', 'ComboBox')]] }), [{ click: 'size', waitMs: 1 }]);
  assert.equal(two.stopped.reason, 'name_not_single');
});

test('an order and read * give the rows of a list with their columns', async () => {
  const cell = (id, name, value, parentNodeId) => item(id, name, 'Edit', { value, parentNodeId });
  const files = [item('a', 'film.mp4', 'ListItem', { treeNodeId: 'n1' }), cell('a1', 'Name', 'film.mp4', 'n1'), cell('a2', 'Size', '\u200e41.0 MB', 'n1'),
    item('b', 'setup.exe', 'ListItem', { treeNodeId: 'n2' }), cell('b1', 'Size', '33.0 MB', 'n2'), item('p', 'Pictures', 'ListItem', { treeNodeId: 'n3' }), item('s', 'Search', 'Edit', { value: 'x' })];
  const wanted = [{ name: 'film.mp4', columns: { Size: '41.0 MB' } }, { name: 'setup.exe', columns: { Size: '33.0 MB' } }];
  const read = await run(fake({ screens: [files] }), [{ read: '*' }]);
  assert.deepEqual(read.steps[0].rows, wanted);
  assert.deepEqual(read.steps[0].controls, [{ name: 'Search', controlType: 'Edit', value: 'x' }]);
  assert.deepEqual((await run(fake({ screens: [files] }), [{ wait: 'film.mp4' }])).rows, wanted);
  assert.equal((await run(fake({ screens: [[item('p', 'Pictures', 'ListItem', { treeNodeId: 'n3' })]] }), [{ read: '*' }])).steps[0].rows, undefined);
});
