'use strict';

// One call for a whole order: named steps, each waited for, on top of the controller's public methods.
// Every lease, identity and dispatch check of a single action therefore still runs for each step.
// A step never guesses: a name that is missing or not single ends the order before anything is sent for it.
const { LIMITS, parseAction } = require('./action-contract.cjs');

const ORDER_LIMITS = Object.freeze({ steps: 20, waitMs: 5000, maxWaitMs: 15000, totalMs: 90000, pollMs: 60, slowLookMs: 300, stillMs: 3000, openMs: 1500, retries: 2, names: 30, reads: 10, headings: 10, controls: 20, switches: 80, pageText: 6000 });
const VERBS = ['click', 'type', 'key', 'wait', 'go', 'read'];
const EXTRA = { click: ['kind', 'waitMs', 'button'], type: ['into', 'waitMs'], key: [], wait: ['waitMs'], go: [], read: ['waitMs'] };
const USABLE = new Set(['Button', 'SplitButton', 'MenuItem', 'ListItem', 'TabItem', 'TreeItem', 'DataItem', 'Hyperlink', 'CheckBox', 'RadioButton', 'ComboBox', 'Edit', 'Document', 'Slider', 'Spinner']);
const STATEFUL = new Set(['CheckBox', 'RadioButton', 'ComboBox', 'Edit', 'Slider', 'Spinner']);
const FIELDS = new Set(['Edit', 'Document', 'ComboBox']);
const KEEP_OUT = new Set(['windowsterminal', 'openconsole', 'conhost', 'cmd', 'powershell', 'pwsh', 'claude', 'wsl', 'mintty']);
const BROWSERS = new Set(['firefox', 'chrome', 'msedge', 'brave', 'opera', 'vivaldi']);

const fail = (code, message) => Object.assign(new Error(message), { code });
const program = window => String(window?.processName ?? '').toLowerCase().replace(/\.exe$/, '');
// "Save as...", "&Save", "Bold (Ctrl+B)" and "Copy\tCtrl+C" are the names a person would say without the extras.
const plain = name => String(name ?? '').replace(/\t.*$/, '').replace(/\s*\((?:(?:ctrl|alt|shift|win)\+)+[^)]*\)\s*$/i, '')
  .replace(/&(?=\S)/g, '').replace(/\s*(?:\.{3}|\u2026)\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase();
const bare = name => plain(name).replace(/(\S)\s*[:\uff1a]$/, '$1');
const visible = item => item.offscreen !== true && !(item.bounds && (item.bounds.width <= 0 || item.bounds.height <= 0));

// Windows can list one element twice, by two paths (an item of an open MenuStrip menu): same id, same place. Two elements never share both.
const once = items => items.filter((item, at) => items.findIndex(other => other.id === item.id && JSON.stringify(other.bounds) === JSON.stringify(item.bounds)) === at);

function matching(elements, name, { kind, types = USABLE } = {}) {
  const able = once((elements ?? []).filter(item => visible(item) && item.enabled !== false && types.has(item.controlType) && (!kind || item.controlType === kind)));
  const exact = able.filter(item => item.name === name);
  if (exact.length) return exact;
  const same = able.filter(item => item.name && plain(item.name) === plain(name));
  // "Font :" is the name of the box a person calls Font. Asked last, so a name without the colon always wins.
  return same.length ? same : able.filter(item => item.name && bare(item.name) === bare(name));
}
// Looking harms nothing, so wait and read also accept a name that only contains the words. What a field
// holds does not count: words just typed into a search box would pass for the result.
function containing(elements, words) {
  const wanted = plain(words), shown = (elements ?? []).filter(item => visible(item) && item.name);
  const same = shown.filter(item => plain(item.name) === wanted);
  return same.length ? same : shown.filter(item => plain(item.name).includes(wanted));
}
// A closed drop-down list that has no value of its own holds the chosen entry as its only row.
function shownValue(item, elements) {
  if (item.value !== undefined) return item.value;
  if (item.controlType !== 'ComboBox' || item.expandState === 'expanded' || item.treeNodeId === undefined) return undefined;
  const rows = elements.filter(row => row.parentNodeId === item.treeNodeId && row.controlType === 'ListItem');
  return rows.length === 1 ? rows[0].name : undefined;
}
function described(item, elements) {
  const value = shownValue(item, elements);
  return { name: String(item.name ?? '').slice(0, 500), controlType: item.controlType, ...(value === undefined ? {} : { value: String(value).slice(0, 2000) }),
    ...(item.toggleState === undefined ? {} : { toggleState: item.toggleState }), ...(item.selected ? { selected: true } : {}), ...(item.enabled === false ? { enabled: false } : {}) };
}
// A list with columns (File Explorer) holds each value as an Edit named after its column, under its row. Loose, nobody
// can tell which size belongs to which file, and without them the caller has to look again. A value that Windows does not report is left out.
function shownRows(elements) {
  const list = elements ?? [], rows = new Map(once(list.filter(item => visible(item) && item.name && item.treeNodeId !== undefined && ['ListItem', 'DataItem'].includes(item.controlType))).map(item => [item.treeNodeId, { name: item.name.slice(0, 200) }]));
  const cells = new Set(list.filter(item => item.controlType === 'Edit' && item.name && item.value !== undefined && rows.has(item.parentNodeId)));
  for (const cell of cells) {
    const row = rows.get(cell.parentNodeId), value = String(cell.value).replace(/[\u200e\u200f\u202a-\u202e]/g, '').trim();
    if (visible(cell) && value && value !== row.name) (row.columns ??= {})[cell.name.slice(0, 80)] = value.slice(0, 200);
  }
  const all = [...rows.values()], shown = all.some(row => row.columns) ? all.filter(row => row.columns) : [];
  return { cells, ...(shown.length ? { rows: { rows: shown.slice(0, ORDER_LIMITS.names), ...(shown.length > ORDER_LIMITS.names ? { moreRows: true } : {}) } } : {}) };
}
const isSwitch = item => item.toggleState !== undefined && ['Button', 'CheckBox'].includes(item.controlType);
// What a dialog offers is mostly in its controls, not in its text. Pages have hundreds, so a browser gets text only.
// The frame's own buttons say nothing; the buttons of a window full of them (Calculator) are in the answer's names.
function shownControls(elements) {
  const parents = new Map((elements ?? []).filter(item => item.treeNodeId !== undefined).map(item => [item.treeNodeId, item]));
  const shown = once((elements ?? []).filter(item => visible(item) && item.name && parents.get(item.parentNodeId)?.controlType !== 'TitleBar'));
  const states = shown.filter(item => STATEFUL.has(item.controlType) && !isSwitch(item)), all = shown.filter(item => STATEFUL.has(item.controlType) || item.controlType === 'Button');
  // The on/off switches of Settings are Buttons with a state: in a window full of buttons they stay in the answer.
  const kept = new Set([...states.slice(0, ORDER_LIMITS.controls), ...shown.filter(isSwitch).slice(0, ORDER_LIMITS.switches)]);
  const listed = (all.length <= ORDER_LIMITS.controls ? all : shown.filter(item => kept.has(item))).map(item => described(item, elements));
  return listed.length ? { controls: listed.map(item => item.value === undefined ? item : { ...item, value: item.value.length > 200 ? `${item.value.slice(0, 200)}…` : item.value }) } : {};
}
// True only when everything Windows reports in the window has a name and is in the answer, so a further look would show no more.
function allShown(elements, { truncated, offscreenOmitted } = {}, rows = new Set()) {
  const list = elements ?? [], byNode = new Map(list.filter(item => item.treeNodeId !== undefined).map(item => [item.treeNodeId, item])), parents = new Set(list.map(item => item.parentNodeId));
  const framed = item => { for (let at = item, turn = 0; at && turn < 50; at = byNode.get(at.parentNodeId), turn += 1) if (at.controlType === 'TitleBar') return true; return false; };
  const inside = list.filter(item => visible(item) && !rows.has(item) && !framed(item) && !(item.treeNodeId !== undefined && parents.has(item.treeNodeId) && !USABLE.has(item.controlType)));
  return truncated === false && !offscreenOmitted && !list.some(item => item.offscreen === true && !framed(item)) && inside.length > 0 && !shownText(list).cut && inside.filter(item => item.controlType !== 'Text').length <= ORDER_LIMITS.controls && inside.every(item => item.name?.trim() && !(item.value?.length > 200) && (item.controlType === 'Text' || item.controlType === 'Button' || STATEFUL.has(item.controlType)));
}
// A WinUI dialog is no window of its own: it is a named Popup with buttons in the program's window. While one is
// open the controls behind it are out of reach, and listed with it they pass for its own. Two of them: no choice.
// `accessibility` then says what was cut or left out in the dialog alone; what has no known place counts as in it.
function openDialog(elements, { offscreenOmitted = 0, offscreenUnder = {}, hierarchy = [] } = {}) {
  const list = elements ?? [], bare = hierarchy.map(node => ({ ...node, treeNodeId: node.nodeId }));
  const byNode = new Map([...list, ...bare].filter(item => item.treeNodeId !== undefined).map(item => [item.treeNodeId, item]));
  const within = (item, root) => { for (let at = byNode.get(item.parentNodeId), turn = 0; at && turn < 50; at = byNode.get(at.parentNodeId), turn += 1) if (at === root) return true; return false; };
  const hits = list.filter(item => item.controlType === 'Window' && item.className === 'Popup' && item.treeNodeId !== undefined && byNode.has(item.parentNodeId) && visible(item) && item.name?.trim() && item.name !== 'Popup')
    .map(root => ({ root, name: root.name, elements: list.filter(item => within(item, root)) })).filter(hit => hit.elements.some(item => visible(item) && item.controlType === 'Button'));
  if (hits.length !== 1) return undefined;
  const { root, name, elements: own } = hits[0], bareIn = bare.filter(node => within(node, root));
  const elsewhere = Object.entries(offscreenUnder).filter(([id]) => byNode.has(id) && byNode.get(id) !== root && !within(byNode.get(id), root)).reduce((sum, [, count]) => sum + count, 0);
  return { name, elements: own, accessibility: { truncated: bareIn.length > 0 || [root, ...own].some(item => item.hasMoreChildren === true), offscreenOmitted: offscreenOmitted - elsewhere } };
}
// An open menu hides what is behind it, and its items come mixed with the menu bar and the title bar's own "System".
// Its entry is the one "expanded" menu item; what it dropped is the longest column (same left edge, same width) under
// it, or above it at the screen's lower edge. With a submenu open several are expanded: each one's column lies right
// beside it, the last column is the open submenu, and name is the way there. A right-click menu (none): nothing is claimed.
function submenu(items, open) {
  const columns = new Map();
  for (const item of items) if (item.name?.trim()) { const key = `${item.bounds.x} ${item.bounds.width}`; columns.set(key, [...(columns.get(key) ?? []), item]); }
  const all = [...columns.values()], home = item => all.find(column => column.includes(item)), near = (a, b) => Math.abs(a - b) <= 16;
  const beside = ({ bounds: b }, used) => all.filter(column => { const c = column[0].bounds, rows = column.map(item => item.bounds.y);
    return !used.has(column) && (near(c.x, b.x + b.width) || near(c.x + c.width, b.x)) && Math.min(...rows) <= b.y + b.height && Math.max(...rows) + c.height >= b.y; });
  const walk = (column, path, used) => {
    while (column) {
      used.add(column);
      const next = column.filter(item => open.includes(item));
      if (!next.length) return path.length === open.length ? { path, column } : undefined;
      if (next.length > 1) return undefined;
      path.push(next[0]);
      const found = beside(next[0], used); if (found.length !== 1) return undefined;
      [column] = found;
    }
    return undefined;
  };
  // A right-click menu has no entry in a menu bar: every expanded item has others above or below it. The way starts there.
  if (open.every(item => home(item)?.length > 1)) {
    const ways = [...new Set(open.map(home))].map(column => walk(column, [], new Set())).filter(Boolean);
    return ways.length === 1 ? { ...ways[0], path: [{ name: 'right-click menu' }, ...ways[0].path] } : undefined;
  }
  if (open.length === 1) return undefined;
  // The menu bar's entry is the expanded one with no other expanded one above it, to its left or in line with it.
  const tops = open.filter(item => home(item) && !open.some(other => other !== item && other.bounds.y + other.bounds.height <= item.bounds.y + 2 && other.bounds.x <= item.bounds.x + item.bounds.width));
  if (tops.length !== 1) return undefined;
  const [at] = tops, column = all.filter(one => one !== home(at) && one.some(item => open.includes(item)))
    .sort((a, b) => Math.abs(a[0].bounds.x - at.bounds.x) - Math.abs(b[0].bounds.x - at.bounds.x))[0];
  return walk(column, [at], new Set([home(at)]));
}
const listed = column => [...column].sort((a, b) => a.bounds.y - b.bounds.y).slice(0, ORDER_LIMITS.names)
  .map(item => ({ name: item.name.slice(0, 200), ...(item.enabled === false ? { enabled: false } : {}), ...(item.toggleState === 'on' ? { toggleState: 'on' } : {}), ...(item.expandState === 'collapsed' ? { submenu: true } : {}) }));
function openMenu(elements, related) {
  // File Explorer lists every item of its right-click menu twice, with two ids at the very same place.
  const items = once((elements ?? []).filter(item => item.controlType === 'MenuItem' && item.bounds && visible(item)))
    .filter((item, at, all) => all.findIndex(other => other.name === item.name && JSON.stringify(other.bounds) === JSON.stringify(item.bounds)) === at);
  const open = items.filter(item => item.expandState === 'expanded');
  if (!open.length) {
    // File Explorer draws one menu in two windows: the row of icons and the list.
    const boxes = related?.available ? related.windows.filter(item => item.kind === 'menu').map(item => item.bounds) : [];
    const inside = items.filter(({ name, bounds: b }) => name?.trim() && boxes.some(box => b.x >= box.x && b.y >= box.y && b.x + b.width <= box.x + box.width && b.y + b.height <= box.y + box.height));
    return inside.length ? { name: 'right-click menu', items: listed(inside) } : undefined;
  }
  if (open.some(item => !item.name?.trim())) return undefined;
  const deeper = submenu(items, open);
  if (open.length > 1 && !deeper) return undefined;
  const { y, height } = open[0].bounds, below = new Map(), above = new Map();
  for (const item of items) {
    const at = item.bounds, side = at.y >= y + height - 2 ? below : at.y + at.height <= y + 2 ? above : undefined, column = `${at.x} ${at.width}`;
    if (side && item.name?.trim()) side.set(column, [...(side.get(column) ?? []), item]);
  }
  const longest = side => [...side.values()].sort((a, b) => b.length - a.length)[0] ?? [];
  const under = longest(below), over = longest(above), column = deeper?.column ?? (under.length ? under : over.length > 1 ? over : []);
  if (!column.length) return undefined;
  return { name: (deeper?.path ?? open).map(item => item.name).join(' > ').slice(0, 200), items: listed(column) };
}
// The unfolded drop-down list: its rows hang under the one expanded box, or (Store apps) in a popup window of its own.
// Two unfolded boxes, or rows of two lists in the popup: nothing is claimed. more: some rows are out of sight or not named here.
function openList(elements, related, { offscreenOmitted = 0, offscreenUnder, hierarchy = [] } = {}) {
  const all = elements ?? [], boxes = all.filter(item => item.controlType === 'ComboBox' && item.expandState === 'expanded' && visible(item));
  if (once(boxes).length !== 1) return undefined;
  const byNode = new Map([...all, ...hierarchy.map(node => ({ ...node, treeNodeId: node.nodeId }))].filter(item => item.treeNodeId !== undefined).map(item => [item.treeNodeId, item]));
  const above = item => { const way = []; for (let at = byNode.get(item?.parentNodeId); at && way.length < 50; at = byNode.get(at.parentNodeId)) way.push(at); return way; };
  const rows = all.filter(item => item.controlType === 'ListItem');
  let own = rows.filter(row => above(row).some(at => boxes.includes(at))), roots = boxes;
  if (!own.some(visible)) {
    const popups = related?.available ? related.windows.filter(item => item.kind !== 'menu' && item.kind !== 'tooltip' && item.bounds).map(item => item.bounds) : [];
    const inside = ({ bounds: b }) => b && popups.some(at => b.x >= at.x && b.y >= at.y && b.x + b.width <= at.x + at.width && b.y + b.height <= at.y + at.height);
    const lists = new Set(rows.filter(row => visible(row) && inside(row)).map(row => row.parentNodeId));
    if (lists.size !== 1 || !byNode.has([...lists][0])) return undefined;
    own = rows.filter(row => lists.has(row.parentNodeId)); roots = [byNode.get([...lists][0])];
  }
  const seen = own.filter(visible), named = once(seen.filter(row => row.name?.trim()))
    .filter((row, at, list) => list.findIndex(other => other.name === row.name && other.bounds && JSON.stringify(other.bounds) === JSON.stringify(row.bounds)) === at || !row.bounds);
  if (!named.length) return undefined;
  const under = id => roots.includes(byNode.get(id)) || above(byNode.get(id)).some(at => roots.includes(at));
  const hidden = own.length > seen.length || (offscreenUnder ? Object.keys(offscreenUnder).some(under) : offscreenOmitted > 0)
    || [...byNode.values()].some(item => item.hasMoreChildren === true && under(item.treeNodeId));
  const more = hidden || seen.some(row => !row.name?.trim()) || named.length > ORDER_LIMITS.names, name = boxes[0].name?.trim();
  const items = named.slice(0, ORDER_LIMITS.names).map(row => ({ name: row.name.slice(0, 200), ...(row.selected ? { selected: true } : {}), ...(row.enabled === false ? { enabled: false } : {}) }));
  return { rows: new Set(seen), list: { ...(name ? { name: name.slice(0, 200) } : {}), items, ...(more ? { more: true } : {}) } };
}
// The window's own X. A title bar has one; a tab's or a page's "Close" is not in it.
function closeButton(elements) {
  const bars = new Set((elements ?? []).filter(item => item.controlType === 'TitleBar' && item.treeNodeId !== undefined).map(item => item.treeNodeId));
  const hits = once((elements ?? []).filter(item => visible(item) && item.enabled !== false && item.controlType === 'Button' && bars.has(item.parentNodeId) && (item.automationId === 'Close' || item.name === 'Close')));
  if (hits.length) return hits.length === 1 ? hits[0] : undefined;
  // File Explorer lists no title bar: its X sits on the window itself, in one row with Minimize and Maximize.
  // Only there: a page's or a tab's "Close" is deeper, and a lone "Close" of a window's content has no such neighbours.
  const root = (elements ?? []).find(item => item.controlType === 'Window' && item.treeNodeId !== undefined && item.parentNodeId == null);
  const row = root ? once((elements ?? []).filter(item => visible(item) && item.controlType === 'Button' && item.parentNodeId === root.treeNodeId && item.bounds)) : [];
  const own = row.filter(item => item.enabled !== false && item.name === 'Close' && ['Minimize', /^(Maximize|Restore)$/].every(name => row.some(other => (name.test ? name.test(other.name) : other.name === name)
    && other.bounds.y === item.bounds.y && other.bounds.height === item.bounds.height && other.bounds.x < item.bounds.x)));
  if (own.length) return own.length === 1 ? own[0] : undefined;
  // Store apps (Settings, Calculator) list no title bar either and name the X after the window: "Close Settings".
  // Taken only with that exact title and with the window's Minimize and Maximize beside it, in one row under one parent.
  const store = root?.name ? once((elements ?? []).filter(item => visible(item) && item.enabled !== false && item.controlType === 'Button' && item.bounds && item.parentNodeId != null
    && item.automationId === 'Close' && item.name === `Close ${root.name}`
    && ['Minimize', 'Maximize'].every(id => elements.some(other => other.controlType === 'Button' && other.automationId === id && other.parentNodeId === item.parentNodeId && other.bounds
      && other.bounds.y === item.bounds.y && other.bounds.height === item.bounds.height && other.bounds.x < item.bounds.x)))) : [];
  return store.length === 1 ? store[0] : undefined;
}
// Pages mark their headings, so a page can be told apart and quoted without a further look.
function headings(elements) {
  return (elements ?? []).filter(item => item.heading === true && visible(item) && item.name).slice(0, ORDER_LIMITS.headings).map(item => item.name.slice(0, 200));
}
function shownText(elements) {
  const lines = (elements ?? []).filter(item => visible(item) && item.controlType === 'Text' && item.name?.trim()).map(item => item.name.trim());
  const text = lines.filter((line, index) => line !== lines[index - 1]).join('\n');
  return { text: text.slice(0, ORDER_LIMITS.pageText), ...(text.length > ORDER_LIMITS.pageText ? { cut: true } : {}) };
}
function webAddress(text) {
  let url;
  try { url = new URL(text); } catch { throw fail('invalid_order', 'go needs a complete http or https address.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[\u0000-\u0020]/.test(text)) throw fail('invalid_order', 'go needs a complete http or https address without a login.');
  return url.href;
}
// Notepad's open menu took a mouse click on an item and did nothing (17 of 17 in a window with many tabs), at rest too.
// An item without a submenu is therefore invoked; the menu's own entry (File) and submenus keep the click.
// Only there: in a Windows Forms menu an invoke does not return until the dialog it opens is closed again.
const inOpenMenu = (target, look) => target.controlType === 'MenuItem' && target.expandState === undefined
  && (look.relatedWindows?.windows ?? []).some(item => item.className?.startsWith('Microsoft.UI.Content.'))
  && (look.elements ?? []).some(item => item.controlType === 'MenuItem' && item.expandState === 'expanded');

// The whole order is checked before the first step, so a slip in step 5 leaves nothing half done.
function parseOrder({ app, windowId, windowTitle, steps } = {}) {
  if ([app, windowId, windowTitle].filter(item => item !== undefined).length !== 1) throw fail('invalid_order', 'Give exactly one of app, windowId or windowTitle.');
  if (!Array.isArray(steps) || !steps.length || steps.length > ORDER_LIMITS.steps) throw fail('invalid_order', `steps holds 1 to ${ORDER_LIMITS.steps} steps.`);
  return steps.map((step, index) => {
    const at = `Step ${index + 1}`, verbs = step && typeof step === 'object' ? VERBS.filter(verb => Object.hasOwn(step, verb)) : [];
    if (verbs.length !== 1) throw fail('invalid_order', `${at} needs exactly one of ${VERBS.join(', ')}.`);
    const [verb] = verbs, value = step[verb];
    if (Object.keys(step).some(key => key !== verb && !EXTRA[verb].includes(key))) throw fail('invalid_order', `${at} has an unknown field.`);
    if (typeof value !== 'string' || !value || value.length > LIMITS.text || value.includes('\0')) throw fail('invalid_order', `${at} needs text.`);
    if (step.waitMs !== undefined && (!Number.isInteger(step.waitMs) || step.waitMs < 0 || step.waitMs > ORDER_LIMITS.maxWaitMs)) throw fail('invalid_order', `${at}: waitMs is 0 to ${ORDER_LIMITS.maxWaitMs}.`);
    if (step.kind !== undefined && !USABLE.has(step.kind)) throw fail('invalid_order', `${at}: unknown kind.`);
    if (step.into !== undefined && (typeof step.into !== 'string' || !step.into)) throw fail('invalid_order', `${at}: into is a name.`);
    if (step.button !== undefined && step.button !== 'right') throw fail('invalid_order', `${at}: button is "right" or left out.`);
    if (verb === 'key') parseAction({ type: 'press_key', key: value });
    return { verb, value: verb === 'go' ? webAddress(value) : value, into: step.into, kind: step.kind, button: step.button, waitMs: step.waitMs ?? ORDER_LIMITS.waitMs };
  });
}

async function runOrder(controller, order, { signal, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  let steps;
  try { steps = parseOrder(order); } catch (error) { error.details = { ...error.details, outcome: 'not_dispatched' }; throw error; }
  const started = now(), done = [], options = { signal };
  let session, look, window, before, acted = 0, at = 0, after, calm = false, slow = false;
  const parents = [], opened = [];
  const stop = (reason, more = {}) => Object.assign(fail(reason, reason), { stop: { reason, ...more } });
  const names = (elements, types = USABLE) => [...new Set((elements ?? []).filter(item => visible(item) && types.has(item.controlType) && item.name).map(item => item.name.slice(0, 80)))].slice(0, ORDER_LIMITS.names);
  async function enter(target) {
    const old = session; session = undefined;
    if (old) { try { await controller.closeSession({ sessionId: old.sessionId }); } catch (error) { session = old; throw error; } }
    session = await controller.openSession({ windowId: target.id }, options);
    window = session.window ?? target;
  }
  // A step can open a window of its own (Properties of a file), and the next step means that one. Only a window that was not
  // there before the order, of the very same process and in front, is taken; one the person brings forward never is.
  async function openedWindow() {
    const end = now() + ORDER_LIMITS.openMs;
    for (;;) {
      signal?.throwIfAborted();
      let listed; try { ({ windows: listed } = await controller.listWindows({ ...options, verbose: true })); } catch (error) { if (signal?.aborted) throw error; return undefined; }
      const front = (listed ?? []).find(item => item.foreground);
      if (front?.id === window.id) return undefined;
      // Another window can be in front for a moment while the new one is still being made, so only the time ends the search.
      if (front?.title && !before.windows.has(front.id) && front.pid === before.pid && front.processCreationTime === before.created) return front;
      if (now() >= end) return undefined;
      await sleep(ORDER_LIMITS.pollMs);
    }
  }
  async function observe(all = false) {
    signal?.throwIfAborted();
    if (now() - started > ORDER_LIMITS.totalMs) throw stop('order_time_over');
    // A look at everything goes to the bottom: the switches of Settings lie deeper than the usual 8 levels, and the window is read in one piece anyway.
    const request = { sessionId: session.sessionId, screenshot: 'none', interactiveOnly: !all, ...(all ? { accessibilityDepth: 32 } : {}) };
    // Every input ends with a fresh look of the same kind: it serves once as the next look, so a big list is not read twice.
    const ready = all ? undefined : after; after = undefined;
    const began = now(); look = ready ?? await controller.observe(request, options);
    // Only where a look is slow: on a quick window a second one costs nothing and lets a menu finish opening.
    if (!ready) slow = now() - began >= ORDER_LIMITS.slowLookMs;
    // A dialog blocks its owner, so the rest of the order can only mean the dialog.
    if (look.ownedModal) look = await controller.observe({ ...request, followModal: true }, options);
    else if (acted && before && look.targetState?.foreground === false) {
      const step = acted, next = await openedWindow(); acted = 0;
      if (next) {
        const parent = window; await enter(next); parents.push(parent); before.windows.add(next.id);
        opened.push({ step, id: next.id, title: String(next.title).slice(0, 200) });
        return observe(all);
      }
    }
    window = look.window ?? window;
    if (!all) look.scopeInteractive = true;
    return look;
  }
  // A long page of switches (Settings, startup apps) goes on below the edge: their state is read there without scrolling.
  // Then a usual look again, so the next step does not act on this one.
  async function switchesBelow() {
    let all;
    try { all = await controller.observe({ sessionId: session.sessionId, screenshot: 'none', interactiveOnly: true, includeOffscreen: true, accessibilityDepth: 32 }, options); } catch { signal?.throwIfAborted(); }
    await observe(true);
    return once((all?.elements ?? []).filter(item => item.offscreen === true && item.name?.trim() && isSwitch(item))).slice(0, ORDER_LIMITS.switches).map(item => ({ name: item.name.slice(0, 200), toggleState: item.toggleState }));
  }
  // Words that are not on a finished page will not come by waiting: when a web page has loaded and
  // its text has stood still for a while, the wait ends early (a wrong guess cost 15 s). Figures
  // are left out, so a running clock or counter does not count as a change.
  async function until(find, waitMs, all) {
    const end = now() + waitMs, page = all && BROWSERS.has(program(window));
    for (let before, since; ;) {
      const { elements, accessibility } = await observe(all), hits = find(elements);
      if (hits.length === 1 || (all && hits.length) || now() >= end) return hits;
      if (page) {
        const state = accessibility?.pageLoading ? undefined : (elements ?? []).filter(visible).map(item => item.name ?? '').join('\n').replace(/\d+/g, '');
        if (state === undefined || state !== before) { before = state; since = now(); }
        else if (now() - since >= ORDER_LIMITS.stillMs) return hits;
      }
      await sleep(ORDER_LIMITS.pollMs);
    }
  }
  // Keys go to whatever has the focus, so they wait until the window has stopped changing.
  async function settle(all = false) {
    const end = now() + 1500;
    for (let before; ;) {
      const { elements, focused, accessibility, window: seen } = await observe(all);
      const state = JSON.stringify([seen?.id, seen?.title, elements?.length, focused?.elementId]);
      if ((state === before && !accessibility?.pageLoading) || now() >= end) return look;
      before = state; await sleep(ORDER_LIMITS.pollMs);
    }
  }
  async function act(action) {
    let result; acted = at; after = undefined; calm = false;
    try { result = await controller.act({ sessionId: session.sessionId, observationId: look.observationId, action, returnObservation: 'full' }, options); }
    catch (error) {
      if (signal?.aborted) throw error;
      throw stop('step_failed', { outcome: error.details?.outcome === 'not_dispatched' ? 'not_dispatched' : 'unknown', error: { code: error.code, message: error.message } });
    }
    if (result.outcome === 'completed') { if (slow && look.scopeInteractive) after = result.observation; return; }
    if (result.outcome === 'target_closed_after_dispatch' && result.returnedToOwner) return;
    if (result.outcome === 'target_closed_after_dispatch') { session.gone = true; return; }
    throw stop('step_failed', { outcome: result.outcome, error: result.error });
  }
  async function pick(name, waitMs, settings) {
    const hits = await until(elements => matching(elements, name, settings), waitMs);
    if (hits.length === 1) return hits[0];
    throw stop(hits.length ? 'name_not_single' : 'name_not_found', { name, outcome: 'not_dispatched',
      ...(hits.length ? { matches: hits.slice(0, 10).map(({ name: label, controlType, bounds }) => ({ name: label, controlType, bounds })) } : {}), names: names(look.elements) });
  }
  // A refusal proves that nothing was sent (a menu still moving, say), so the name is looked up afresh.
  async function onName(name, waitMs, settings, action) {
    for (let turn = 0; ; turn += 1) {
      const target = await pick(name, waitMs, settings);
      try { return await act(action(target)); }
      catch (error) {
        if (error.stop?.outcome !== 'not_dispatched' || turn >= ORDER_LIMITS.retries) throw error;
        await sleep(ORDER_LIMITS.pollMs);
      }
    }
  }
  async function run({ verb, value, into, kind, button, waitMs }) {
    if (verb === 'click') return onName(value, waitMs, { kind }, target => button ? { type: 'click', elementId: target.id, button } : { type: inOpenMenu(target, look) ? 'invoke' : 'click', elementId: target.id });
    if (verb === 'key' && /^alt\+f4$/i.test(value.replace(/\s/g, ''))) {
      // The system key is never sent: it goes to whatever is in front. The X belongs to this exact window.
      await settle();
      const target = closeButton((await observe(true)).elements);
      if (target) { await act({ type: 'click', elementId: target.id }); return { pressed: 'Close button of the window' }; }
    }
    if (verb === 'key') { await settle(); return act({ type: 'press_key', key: value }); }
    if (verb === 'type') {
      if (into === undefined) { await settle(); return act({ type: 'type_text', text: value }); }
      await onName(into, waitMs, { types: FIELDS }, target => ({ type: 'accessibility_action', elementId: target.id, action: 'focus' }));
      const target = await pick(into, waitMs, { types: FIELDS });
      return act({ type: 'type_text', text: value, expectedFocusElementId: target.id });
    }
    if (verb === 'go') {
      if (!BROWSERS.has(program(window))) throw stop('not_a_browser', { outcome: 'not_dispatched' });
      // A tab of its own: the page the person has open stays. Delete drops the ending the browser may have added from its history.
      for (const action of [{ type: 'press_key', key: 'ctrl+t' }, { type: 'type_text', text: value }, { type: 'press_key', key: 'delete' }, { type: 'press_key', key: 'enter' }]) { await settle(); await act(action); }
      return settle();
    }
    if (verb === 'read' && value === '*') {
      const { elements, accessibility } = await settle(true); calm = true;
      const page = BROWSERS.has(program(window)), dialog = page ? undefined : openDialog(elements, accessibility), seen = dialog?.elements ?? elements, menu = page || dialog ? undefined : openMenu(elements, look.relatedWindows), open = page ? undefined : openList(elements, look.relatedWindows, accessibility);
      const table = page ? undefined : shownRows(seen), below = page || dialog || menu || open || !accessibility?.offscreenOmitted || !seen.some(item => visible(item) && isSwitch(item)) ? [] : await switchesBelow();
      return { title: String(window.title ?? '').slice(0, 200), ...(dialog ? { dialog: dialog.name.slice(0, 200) } : {}), ...(menu ? { menu } : {}), ...(open ? { list: open.list } : {}), ...shownText(seen), ...(page ? {} : { ...table?.rows, ...shownControls(table?.rows ? seen.filter(item => !table.cells.has(item)) : seen), ...(below.length ? { outOfView: below } : {}), ...(!open?.list.more && allShown(seen, dialog?.accessibility ?? accessibility, open?.rows) ? { complete: true } : {}) }) };
    }
    const hits = await until(elements => containing(elements, value), waitMs, true);
    // The page's own words go with the miss: the answer is often there in other words, so no further look is needed.
    if (!hits.length) throw stop('name_not_found', { name: value, outcome: 'not_dispatched', names: names(look.elements),
      ...(BROWSERS.has(program(window)) ? { headings: headings(look.elements), ...shownText(look.elements) } : {}) });
    if (verb === 'read') return { found: hits.slice(0, ORDER_LIMITS.reads).map(item => described(item, look.elements)) };
  }
  async function start() {
    let found;
    if (order.app !== undefined) {
      const launched = await controller.launch({ app: order.app }, options);
      if (launched.outcome !== 'launched') throw stop('not_opened', { outcome: launched.outcome, code: launched.code, nextStep: launched.nextStep });
      found = launched.windows ?? [];
    } else {
      const listed = (await controller.listWindows({ ...options, ...(order.windowTitle === undefined ? {} : { title: order.windowTitle }) })).windows;
      found = order.windowId === undefined ? listed : listed.filter(item => item.id === order.windowId);
    }
    if (found.length !== 1) throw stop(found.length ? 'window_not_single' : 'window_not_found', { outcome: 'not_dispatched', windows: found.slice(0, 10) });
    [window] = found;
    if (KEEP_OUT.has(program(window))) throw stop('protected_window', { outcome: 'not_dispatched' });
    try {
      const listed = (await controller.listWindows({ ...options, verbose: true })).windows ?? [], own = listed.find(item => item.id === window.id);
      if (own?.pid && own.processCreationTime) before = { windows: new Set(listed.map(item => item.id)), pid: own.pid, created: own.processCreationTime };
    } catch (error) { if (signal?.aborted) throw error; }
    await enter(window);
  }

  let stopped, closeError, table;
  try {
    await start();
    for (const step of steps) {
      at += 1;
      const began = now();
      if (session.gone && parents.length) await enter(parents.pop());
      if (session.gone) throw stop('window_closed', { outcome: 'not_dispatched' });
      const result = await run(step);
      done.push({ step: at, [step.verb]: step.value.slice(0, 80), ms: now() - began, ...result });
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    stopped = { step: at, ...(error.stop ?? { reason: 'step_failed', outcome: 'unknown', error: { code: error.code, message: error.message } }) };
  } finally {
    // The names on screen at the end let the next call be written without another look.
    if (!stopped && session && !session.gone && !calm) { try { await settle(); } catch { look = null; } }
    // The quick look leaves out the cells of a list, so a window with a list is read once more in full, for its rows only.
    if (!stopped && look && session && !session.gone && !BROWSERS.has(program(window))) {
      const last = look;
      try { if (look.scopeInteractive && look.elements?.some(item => visible(item) && ['ListItem', 'DataItem'].includes(item.controlType))) await observe(true); table = shownRows(look.elements).rows; } catch { table = undefined; }
      look = last;
    }
    if (session) { try { await controller.closeSession({ sessionId: session.sessionId }); } catch (error) { closeError = error; } }
    if (closeError && signal?.aborted) throw closeError;
  }
  const report = { outcome: stopped ? 'stopped' : 'completed', ms: now() - started, steps: done, ...(stopped ? { stopped, nextStep: 'The steps listed are done; send only the rest. Never repeat a step whose outcome is unknown before looking.' } : {}),
    ...(opened.length ? { opened } : {}), ...(window ? { window: { id: window.id, title: window.title, ...(session?.gone ? { closed: true } : {}) } } : {}), ...(!stopped && look && !session?.gone ? { names: names(look.elements), ...table, ...(headings(look.elements).length ? { headings: headings(look.elements) } : {}) } : {}) };
  // A failed close stays an error, for no further input is safe; the steps already done go with it.
  if (closeError) throw Object.assign(closeError, { order: report });
  return report;
}

module.exports = { ORDER_LIMITS, USABLE, runOrder, parseOrder, matching, containing, plain };
