'use strict';

// Effective TRACE limits for the pinned provider, not every operation its CLI accepts.
const LIMITS = Object.freeze({ text: 8192, elementId: 512, key: 100, wheel: 2400, wheelStep: 120, hoverMs: 2000, pathPoints: 30, findText: 1024, occurrence: 100 });
const KEY_NAMES = ['ENTER', 'RETURN', 'TAB', 'ESC', 'ESCAPE', 'BACKSPACE', 'DELETE', 'HOME', 'END', 'PAGEUP', 'PAGEDOWN', 'LEFT', 'RIGHT', 'UP', 'DOWN', 'SPACE'];
const MODIFIERS = ['CTRL', 'CONTROL', 'ALT', 'SHIFT'];
const alternatives = words => words.map(word => word.replace(/[A-Z]/g, letter => `[${letter}${letter.toLowerCase()}]`)).join('|');
// JSON Schema has no regexp flags; encode case folding in the pattern itself.
const keyPattern = (names, fRange) => `^(?:(?:${alternatives(MODIFIERS)})\\+)*(?:[A-Za-z0-9]|[Ff](?:[1-9]|${fRange})|${alternatives(names)})(?![\\s\\S])`;
const LEGACY_KEY_PATTERN = keyPattern(KEY_NAMES, '1[0-2]');
const KEY_ALIASES = Object.freeze({ INSERT: 'insert', SEMICOLON: 'vk=0xba', EQUAL: 'vk=0xbb', PLUS: 'vk=0xbb',
  COMMA: 'vk=0xbc', MINUS: 'vk=0xbd', PERIOD: 'vk=0xbe', SLASH: 'vk=0xbf', GRAVE: 'vk=0xc0',
  BRACKETLEFT: 'vk=0xdb', BACKSLASH: 'vk=0xdc', BRACKETRIGHT: 'vk=0xdd', APOSTROPHE: 'vk=0xde',
  NUMPAD_ADD: 'vk=0x6b', NUMPAD_SUBTRACT: 'vk=0x6d', NUMPAD_MULTIPLY: 'vk=0x6a', NUMPAD_DECIMAL: 'vk=0x6e',
  ...Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`NUMPAD${n}`, `vk=0x${(0x60 + n).toString(16)}`])) });
const KEY_PATTERN = keyPattern([...KEY_NAMES, ...Object.keys(KEY_ALIASES)], '1[0-6]');
const ACCESSIBILITY_ACTIONS = Object.freeze(['expand', 'collapse', 'toggle', 'focus', 'select', 'scroll_into_view']);
// Text fields take `focus`; it is not listed per element, to keep observations small.
const FOCUS_TYPES = new Set(['Edit', 'Document', 'ComboBox']);
// Not listed per element either: the control itself refuses, before any effect, when it cannot do it.
const SELECT_TYPES = new Set(['ListItem', 'TabItem', 'TreeItem', 'DataItem', 'RadioButton']), SELECT_TEXT_TYPES = new Set(['Edit', 'Document', 'Text', 'ComboBox']);
const CONTAINER_TYPES = new Set(['List', 'Tree', 'DataGrid', 'Table', 'ComboBox', 'Tab']);
const offersAction = (element, name) => name === 'select' ? element.enabled !== false && SELECT_TYPES.has(element.controlType)
  : name === 'scroll_into_view' ? element.enabled !== false
  : name === 'focus' ? element.enabled !== false && FOCUS_TYPES.has(element.controlType)
  : Array.isArray(element.secondaryActions) && element.secondaryActions.includes(name);
const BUTTONS = Object.freeze(['left', 'right', 'middle']), POINTER_MODIFIERS = Object.freeze(['ctrl', 'shift', 'alt']);
const FIELDS = {
  activate: [], click: ['x', 'y', 'elementId', 'button', 'count', 'modifiers'], hover: ['x', 'y', 'elementId', 'ms'], type_text: ['text', 'expectedFocusElementId'], press_key: ['key'],
  scroll: ['x', 'y', 'deltaX', 'deltaY', 'placement'], drag: ['fromX', 'fromY', 'toX', 'toY', 'button', 'modifiers', 'path'],
  invoke: ['elementId'], set_value: ['elementId', 'value'],
  accessibility_action: ['elementId', 'action'], select_text: ['elementId', 'text', 'occurrence'], find_item: ['elementId', 'name', 'select'],
};
const reject = (code, message) => { throw Object.assign(new Error(message), { code, details: { outcome: 'not_dispatched' } }); };
function normalizeKey(key) {
  const tokens = key.toLowerCase().split('+').map(token => token === 'control' ? 'ctrl' : token === 'return' ? 'enter' : token);
  const name = tokens.pop(), mapped = KEY_ALIASES[name.toUpperCase()];
  if (name === 'plus' && !tokens.includes('shift')) tokens.push('shift');
  return [...tokens, mapped ?? name].join('+');
}

// Static support checks run before observation consumption or native helper work.
function parseAction(action) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) reject('invalid_action', 'Provide an action object.');
  const fields = Object.hasOwn(FIELDS, action.type) ? FIELDS[action.type] : null;
  if (!fields || Object.keys(action).some(key => key !== 'type' && !fields.includes(key))) reject('invalid_action', 'Unknown action type or field.');
  const text = (key, maximum, empty = false) => {
    if (typeof action[key] !== 'string' || (!empty && !action[key].length) || action[key].length > maximum || action[key].includes('\0')) reject('invalid_action', `${key} must be a bounded string without NUL.`);
  };
  const point = (x, y) => {
    if (![action[x], action[y]].every(value => Number.isInteger(value) && value >= 0)) reject('invalid_coordinates', 'Use nonnegative integer coordinates.');
  };
  const gesture = () => {
    if (action.button !== undefined && !BUTTONS.includes(action.button)) reject('unsupported_action', 'Choose left, right or middle.');
    if (action.modifiers !== undefined && (!Array.isArray(action.modifiers) || !action.modifiers.length || new Set(action.modifiers).size !== action.modifiers.length
      || action.modifiers.some(name => !POINTER_MODIFIERS.includes(name)))) reject('unsupported_action', 'Choose ctrl, shift or alt, each at most once.');
  };
  const place = () => {
    if (action.elementId === undefined) return point('x', 'y');
    if (action.x !== undefined || action.y !== undefined) reject('invalid_action', 'Choose elementId or coordinates, not both.');
    text('elementId', LIMITS.elementId);
  };
  switch (action.type) {
    case 'hover':
      if (action.ms !== undefined && (!Number.isInteger(action.ms) || action.ms < 0 || action.ms > LIMITS.hoverMs)) reject('invalid_action', 'ms must be a whole number from 0 to 2000.');
      place(); break;
    case 'click':
      gesture();
      if (action.count !== undefined && ![1, 2, 3].includes(action.count)) reject('unsupported_action', 'Click count must be 1, 2 or 3.');
      if (action.count > 1 && (action.button ?? 'left') !== 'left') reject('unsupported_action', 'Repeated clicks support the left button only.');
      place(); break;
    case 'type_text':
      text('text', LIMITS.text);
      if (action.expectedFocusElementId !== undefined) text('expectedFocusElementId', LIMITS.elementId);
      break;
    case 'press_key':
      text('key', LIMITS.key);
      if (!new RegExp(KEY_PATTERN, 'i').test(action.key)) reject('invalid_key', 'Use a supported key or Ctrl/Alt/Shift chord.');
      break;
    case 'scroll':
      point('x', 'y');
      if (![action.deltaX, action.deltaY].every(value => Number.isInteger(value) && Math.abs(value) <= LIMITS.wheel)) reject('invalid_action', 'Scroll deltas exceed the supported integer limits.');
      if (action.placement !== undefined) {
        if (action.placement !== 'point' || (!action.deltaX && !action.deltaY)
          || action.deltaX % LIMITS.wheelStep || action.deltaY % LIMITS.wheelStep) reject('unsupported_action', 'Point wheel requires a nonzero pair of bounded 120-unit deltas.');
        break;
      }
      if (action.deltaX !== 0 || !action.deltaY || action.deltaY % LIMITS.wheelStep) reject('unsupported_action', 'Use vertical 120-unit wheel notches, positive down; horizontal scroll is unavailable.');
      break;
    case 'drag': gesture(); point('fromX', 'fromY'); point('toX', 'toY');
      if (action.path !== undefined) {
        if (!Array.isArray(action.path) || !action.path.length || action.path.length > LIMITS.pathPoints
          || action.path.some(item => !item || typeof item !== 'object' || Object.keys(item).sort().join() !== 'x,y')) reject('invalid_action', 'path holds 1 to 30 points {x, y} between the start and the end.');
        if (action.path.some(({ x, y }) => ![x, y].every(value => Number.isInteger(value) && value >= 0))) reject('invalid_coordinates', 'Use nonnegative integer coordinates.');
      }
      break;
    case 'select_text':
      text('elementId', LIMITS.elementId); text('text', LIMITS.findText);
      if (action.occurrence !== undefined && (!Number.isInteger(action.occurrence) || action.occurrence < 1 || action.occurrence > LIMITS.occurrence)) reject('invalid_action', 'occurrence counts from 1 to 100.');
      break;
    case 'find_item':
      text('elementId', LIMITS.elementId); text('name', LIMITS.findText);
      if (action.select !== undefined && typeof action.select !== 'boolean') reject('invalid_action', 'select must be a boolean.');
      break;
    case 'invoke': text('elementId', LIMITS.elementId); break;
    case 'accessibility_action':
      text('elementId', LIMITS.elementId);
      if (!ACCESSIBILITY_ACTIONS.includes(action.action)) reject('unsupported_action', 'Choose an observed named accessibility action.');
      break;
    case 'set_value': text('elementId', LIMITS.elementId); text('value', LIMITS.text, true); break;
  }
  return { ...action };
}

function validateAction(action, observation) {
  const checked = parseAction(action);
  if (action.expectedFocusElementId !== undefined && (observation.focused?.available !== true
    || observation.focused.hasFocus !== true || observation.focused.elementId !== action.expectedFocusElementId
    || (observation.elements ?? []).filter(item => item.id === action.expectedFocusElementId && item.enabled !== false).length !== 1)) {
    reject('focus_changed', 'Expected typing focus must match one enabled control in the current observation.');
  }
  const points = action.type === 'drag' ? [['fromX', 'fromY'], ['toX', 'toY']]
    : action.type === 'scroll' || (['click', 'hover'].includes(action.type) && action.elementId === undefined) ? [['x', 'y']] : [];
  for (const [x, y] of points) {
    if (action[x] >= observation.bounds.width || action[y] >= observation.bounds.height) reject('invalid_coordinates', 'Use integer coordinates inside the observed window.');
  }
  for (const { x, y } of action.path ?? []) {
    if (x >= observation.bounds.width || y >= observation.bounds.height) reject('invalid_coordinates', 'Every path point must be inside the observed window.');
  }
  if (action.elementId !== undefined && !(observation.elements ?? []).some(item => item.id === action.elementId && item.enabled !== false)) reject('unknown_element', 'Choose an enabled element from the latest observation.');
  if (action.type === 'accessibility_action') {
    const matches = (observation.elements ?? []).filter(item => item.id === action.elementId);
    if (matches.length !== 1 || !offersAction(matches[0], action.action)) reject('unsupported_action', 'This exact control did not offer that action in the observation.');
  }
  if (action.type === 'select_text') {
    const matches = (observation.elements ?? []).filter(item => item.id === action.elementId);
    if (matches.length !== 1 || !SELECT_TEXT_TYPES.has(matches[0].controlType)) reject('unsupported_action', 'select_text needs one Edit, Document, Text or ComboBox control.');
  }
  if (action.type === 'find_item') {
    const matches = (observation.elements ?? []).filter(item => item.id === action.elementId);
    if (matches.length !== 1 || matches[0].enabled === false || !CONTAINER_TYPES.has(matches[0].controlType)) reject('unsupported_action', 'find_item needs the one enabled List, Tree, DataGrid, Table, ComboBox or Tab that holds the item.');
  }
  return checked;
}

// Names each pixel space in one observation. An action point = image pixel * physicalPerImagePixel;
// add windowOrigin for a physical screen position. Logical scale is reported, never assumed: an
// unaware or system-aware window's DPI is virtualized, so only a per-monitor-aware window has one.
function coordinateContract(bounds, dpi, screenshot, dpiAwareness) {
  const known = Number.isInteger(dpi) && dpi > 0 && dpiAwareness === 'per-monitor';
  return { actionPoints: 'window-local-physical-pixels', elementBounds: 'physical-screen-pixels',
    windowOrigin: { x: bounds.x, y: bounds.y },
    ...(screenshot ? { image: { origin: 'window-top-left', physicalPerImagePixel: screenshot.scale?.factor ?? 1 } } : {}),
    logical: known ? { available: true, dpi, physicalPerLogicalPixel: dpi / 96 }
      : { available: false, ...(typeof dpiAwareness === 'string' ? { dpiAwareness } : {}) } };
}

function actionSupport(observationTtlMs = 60000) {
  return {
    contractVersion: 1, scope: 'trace-wrapper-contract', engine: { name: 'winapp', version: require('./winapp-pin.json').version },
    platform: 'win32', architecture: 'x64', limits: { ...LIMITS }, stringUnits: 'utf-16-code-units',
    coordinateSpace: 'window-local-physical-pixels', origin: 'validated-intersection-crop',
    actions: {
      activate: { target: 'session-window' },
      click: { targets: ['point', 'elementId'], button: 'left', count: 1, pointTransport: 'same-point-button-down-up',
        variants: { buttons: ['left', 'right', 'middle'], counts: [1, 2, 3], doubleButton: 'left', modifiers: [...POINTER_MODIFIERS], transport: 'supervised-public-win32', requiresSupervisor: true } },
      type_text: { minLength: 1, maxLength: LIMITS.text, nul: false },
      press_key: { pattern: LEGACY_KEY_PATTERN, maxLength: LIMITS.key, caseSensitive: false,
        modifiers: [...MODIFIERS], namedKeys: [...KEY_NAMES], normalization: { CONTROL: 'ctrl', RETURN: 'enter' },
        extended: { pattern: KEY_PATTERN, aliases: { ...KEY_ALIASES }, functionKeys: 16, plusAddsShift: true,
          semantics: 'physical-virtual-key-layout-dependent', unavailable: ['NUMPAD_DIVIDE', 'NUMPAD_ENTER', 'side-specific modifiers'] } },
      scroll: { deltaX: 0, minDeltaY: -LIMITS.wheel, maxDeltaY: LIMITS.wheel, step: LIMITS.wheelStep,
        nonzero: true, positive: 'down', target: 'smallest-enabled-onscreen-element-containing-point', placement: 'element-center',
        point: { maxAbsDelta: LIMITS.wheel, step: LIMITS.wheelStep, nonzeroPair: true, positiveX: 'right', positiveY: 'down',
          order: ['y', 'x'], placement: 'requested-point', requiresSupervisor: true, transport: 'supervised-public-win32' } },
      drag: { targets: ['fromPoint', 'toPoint'], button: 'left', buttons: [...BUTTONS], modifiers: [...POINTER_MODIFIERS], maxPathPoints: LIMITS.pathPoints },
      hover: { targets: ['point', 'elementId'], maxMs: LIMITS.hoverMs, requiresSupervisor: true },
      invoke: { target: 'enabled-elementId' },
      accessibility_action: { target: 'unique-observed-enabled-elementId', actions: [...ACCESSIBILITY_ACTIONS],
        requiresObservedAction: true, focusControlTypes: [...FOCUS_TYPES], selectControlTypes: [...SELECT_TYPES], requiresSupervisor: true, fallback: false },
      select_text: { target: 'unique-observed-enabled-elementId', controlTypes: [...SELECT_TEXT_TYPES], maxLength: LIMITS.findText,
        maxOccurrence: LIMITS.occurrence, uniqueUnlessOccurrence: true, caseSensitive: true, requiresSupervisor: true, fallback: false },
      find_item: { target: 'unique-observed-enabled-elementId', controlTypes: [...CONTAINER_TYPES], maxLength: LIMITS.findText, exactName: true, unique: true, requiresSupervisor: true, fallback: false },
      set_value: { target: 'enabled-elementId', minLength: 0, maxLength: LIMITS.text, nul: false },
    },
    observation: { defaultDepth: 8, minDepth: 1, maxDepth: 32, ttlMs: observationTtlMs,
      maxImageBytes: 6 * 1024 * 1024, requiresReadableUiaRoot: true },
  };
}

// Doctor's default view. The full descriptor (two key regexes, alias table, every action rule)
// was most of a 6 kB doctor response; the compact view names the actions and carries the full
// descriptor's digest, so a caller can still check the exact contract without reading it.
const sorted = value => value === null || typeof value !== 'object' ? value
  : Array.isArray(value) ? value.map(sorted) : Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
const supportDigest = support => require('node:crypto').createHash('sha256').update(JSON.stringify(sorted(support))).digest('hex');
function compactSupport(observationTtlMs = 60000) {
  const { actions, ...rest } = actionSupport(observationTtlMs);
  return { ...rest, detail: 'compact', sha256: supportDigest(actionSupport(observationTtlMs)), actions: Object.keys(actions),
    verbose: 'doctor verbose: true lists every rule' };
}

// The local descriptor a declared one stands for, or null when the declaration is unsupported.
// 1.x servers and verbose doctor send the full descriptor, which may lack later optional
// features; a compact declaration must match the full local descriptor's digest exactly.
function effectiveSupport(support) {
  const ttl = support?.observation?.ttlMs;
  if (!Number.isFinite(ttl) || ttl < 0) return null;
  const expected = actionSupport(ttl);
  if (support.detail === 'compact') return support.contractVersion === 1 && support.sha256 === supportDigest(expected) ? expected : null;
  const matches = (actual, wanted) => {
    if (wanted === null || typeof wanted !== 'object') return actual === wanted;
    if (!actual || typeof actual !== 'object' || Array.isArray(actual) !== Array.isArray(wanted)) return false;
    if (Array.isArray(wanted) && actual.length !== wanted.length) return false;
    return Object.keys(wanted).every(key => Object.hasOwn(actual, key) && matches(actual[key], wanted[key]));
  };
  if (!Object.hasOwn(support?.actions ?? {}, 'accessibility_action')) delete expected.actions.accessibility_action;
  if (!Object.hasOwn(support?.actions?.click ?? {}, 'variants')) delete expected.actions.click.variants;
  if (!Object.hasOwn(support?.actions?.scroll ?? {}, 'point')) delete expected.actions.scroll.point;
  if (!Object.hasOwn(support?.actions?.press_key ?? {}, 'extended')) delete expected.actions.press_key.extended;
  return matches(support, expected) ? expected : null;
}
const compatibleSupport = support => effectiveSupport(support) !== null;

module.exports = { LIMITS, KEY_PATTERN, ACCESSIBILITY_ACTIONS, offersAction, normalizeKey, parseAction, validateAction, actionSupport, coordinateContract, compactSupport, supportDigest, effectiveSupport, compatibleSupport };
