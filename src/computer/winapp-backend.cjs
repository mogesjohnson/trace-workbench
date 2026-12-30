'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DEFAULT_INDICATOR, verifyIndicatorFiles } = require('./activity-indicator.cjs');
const { parseAction, normalizeKey, offersAction } = require('./action-contract.cjs');
const { measure, count, providerRequest } = require('./observation-metrics.cjs');
const pin = require('./winapp-pin.json');
const ROOT = path.resolve(__dirname, '../..');
const DEFAULT_BINARY = path.join(ROOT, '.runtime', 'winapp', `v${pin.version}`, 'bin', 'winapp.exe');
const DEFAULT_BRIDGE = path.join(ROOT, '.runtime', 'window-bridge', 'bin', 'TraceWindowBridge.exe');
// interactiveOnly keeps these control types, Text that carries a value, and nodes with a toggle or
// expand state. isInvokable counts only outside STRUCTURAL: Gecko reports it on every node.
// Parts whose action the parent already offers are dropped: a ScrollBar with its line and page
// buttons, the Edit and Text fields inside a list, tree or data item (Explorer lists a Name, Date
// modified, Type and Size field per row), and a ComboBox's own Open button. Explorer also lists
// each file group twice, as the group and its header: a Group with the same name and expand state
// as its nearest kept Group is dropped, with the header's Buttons, because the kept Group already
// offers expand and collapse. The rule never matches on a localized name such as Collapse Group.
const INTERACTIVE_TYPES = new Set(['Button', 'SplitButton', 'MenuItem', 'ComboBox', 'Edit', 'Hyperlink', 'TabItem', 'ListItem', 'TreeItem',
  'CheckBox', 'RadioButton', 'Slider', 'Spinner', 'DataItem', 'HeaderItem', 'Document']);
const ITEM_TYPES = new Set(['ListItem', 'TreeItem', 'DataItem']);
const STRUCTURAL_TYPES = new Set(['Window', 'Pane', 'Group', 'Separator', 'TitleBar', 'MenuBar', 'Menu', 'ToolBar', 'Tab', 'List', 'Tree',
  'Table', 'DataGrid', 'StatusBar', 'Header', 'Text', 'Image']);
// `within` is what the walk is inside: 'skip' (a ScrollBar), 'item', 'header' (a dropped duplicate
// Group), or the type of the kept parent.
function interactiveNode(element, within) {
  if (within === 'skip' || element.type === 'Separator' || element.type === 'ScrollBar') return false;
  if (within === 'header' && element.type === 'Button') return false;
  if (within === 'item' && (element.type === 'Edit' || element.type === 'Text')) return false;
  if (within === 'ComboBox' && element.type === 'Button') return false;
  if (INTERACTIVE_TYPES.has(element.type) || element.hasMoreChildren === true || element.heading === true) return true;
  if (element.type === 'Text') return typeof element.value === 'string' && element.value.trim() !== '';
  return ['on', 'off', 'indeterminate'].includes(element.toggleState) || ['expanded', 'collapsed'].includes(element.expandState)
    || (element.isInvokable === true && !STRUCTURAL_TYPES.has(element.type));
}
function elementItem(element) {
  const item = { id: selector(element.selector), name: element.name || '', controlType: element.type || 'Unknown', enabled: element.isEnabled === true, offscreen: element.isOffscreen === true };
  if (typeof element.automationId === 'string' && element.automationId) item.automationId = element.automationId;
  if (typeof element.className === 'string' && element.className) item.className = element.className;
  if (element.heading === true) item.heading = true;
  // Only the bridge gives this, and never for a password field; the engine's own `value` does not say what it came from.
  // Only an empty text field says something; an empty drop-down list keeps its choice in its rows.
  if (typeof element.fieldValue === 'string' && (element.fieldValue || element.type === 'Edit')) item.value = element.fieldValue;
  const secondaryActions = [];
  if (element.expandState === 'collapsed') secondaryActions.push('expand');
  if (element.expandState === 'expanded') secondaryActions.push('collapse');
  if (['on', 'off', 'indeterminate'].includes(element.toggleState)) secondaryActions.push('toggle');
  if (['on', 'off', 'indeterminate'].includes(element.toggleState)) item.toggleState = element.toggleState;
  if (['expanded', 'collapsed'].includes(element.expandState)) item.expandState = element.expandState;
  if (element.selected === true) item.selected = true;
  item.secondaryActions = item.enabled ? secondaryActions : [];
  if ([element.x, element.y, element.width, element.height].every(Number.isFinite) && element.width > 0 && element.height > 0) item.bounds = bounds(element);
  return item;
}
function duplicateGroup(element, keptParent) {
  return element.type === 'Group' && keptParent?.type === 'Group' && typeof element.name === 'string' && element.name !== ''
    && element.name === keptParent.name && ['expanded', 'collapsed'].includes(element.expandState) && element.expandState === keptParent.expandState;
}
const BRIDGE_SOURCES = ['native/TraceWindowBridge/Program.cs', 'native/TraceWindowBridge/StartMenu.cs', 'native/TraceWindowBridge/TraceWindowBridge.csproj', 'native/TraceWindowBridge/Capture.cs', 'native/TraceWindowBridge/Uia.cs', 'native/TraceWindowBridge/Related.cs', 'native/TraceWindowBridge/Applications.cs', 'native/TraceWindowBridge/Packages.cs'];

// Bridge answers given before any effect, for which the pinned engine is asked instead.
const SAFE_READS = new Set(['tree', 'root', 'focus']);
const ENGINE_FALLBACK = new Set(['uia_not_served', 'input_not_served', 'capture_blank', 'capture_failed']);
// Refusals the bridge's pointer verbs give only before their first input event.
const REFUSED_BEFORE_POINTER = new Set(['foreground_not_target', 'target_occluded', 'invalid_coordinates', 'pointer_not_positioned', 'window_blocked', 'text_not_found', 'text_ambiguous', 'item_not_found', 'item_ambiguous', 'page_not_told']);
// Named actions on one control that only the bridge does, with the receipt each must give.
const ELEMENT_VERBS = Object.freeze({ setfocus: 'This control cannot take the focus through UI Automation. Click it instead.', select: 'This control cannot be selected through UI Automation. Click it instead.',
  reveal: 'This control cannot scroll itself into view. Use scroll instead.', selecttext: 'This control does not offer its text for selection. Drag over the text instead.',
  finditem: 'This list cannot look up its items through UI Automation. Scroll it and observe instead.' });
const NAMED_VERBS = Object.freeze({ focus: 'setfocus', select: 'select', scroll_into_view: 'reveal' });

class BackendError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BackendError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) { throw new BackendError(code, message, details); }
// Windows' own confirmation boxes ("Destination Folder Access Denied", "Replace or Skip Files") open with the
// focus on the button that says yes, so typed text or Enter confirms them unread. Answer one with a click or
// invoke on the button itself. File Explorer's other dialogs have a field or tabs, or a single button.
const CONFIRMATION_KEYS = new Set(['escape', 'esc', 'tab', 'shift+tab']);
// Only these windows can be such a box; what they contain decides, so keys there need the whole tree.
const mayConfirm = (window, className) => className === 'OperationStatusWindow'
  || (className === '#32770' && String(window.processName).toLowerCase().replace(/\.exe$/, '') === 'explorer');
function confirmationBox(window, { rootClassName: className, rootElementId, elements = [] }) {
  if (className === 'OperationStatusWindow') return true;
  if (!mayConfirm(window, className)) return false;
  // A scoped read sees only part of the box, so there the missing field or tab decides alone.
  return (rootElementId !== undefined || elements.filter(element => element.controlType === 'Button' && element.className === 'Button').length >= 2)
    && !elements.some(element => ['Edit', 'ComboBox', 'Tab'].includes(element.controlType));
}
function assertNotConfirmation(window, state) {
  if (confirmationBox(window, state)) fail('confirmation_box', 'Windows is asking for a confirmation, and its confirming button has the focus. Text and Enter are not sent to it. Read the box, then click the button you mean (escape cancels).', { outcome: 'not_dispatched' });
}
function object(value) { return value && typeof value === 'object' && !Array.isArray(value); }
function id(value) {
  const str = String(value);
  if (!/^[1-9]\d*$/.test(str) || !Number.isSafeInteger(Number(str))) fail('invalid_window', 'Expected a positive, safe decimal HWND.');
  return str;
}
function bounds(value) {
  if (!value || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(value[key])) || value.width <= 0 || value.height <= 0) {
    fail('invalid_native_response', 'The engine did not return usable physical-screen bounds.');
  }
  return { x: value.x, y: value.y, width: value.width, height: value.height };
}
function selector(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || value.startsWith('-') || /[\u0000-\u001f]/.test(value)) {
    fail('invalid_element', 'Invalid observed element selector.');
  }
  return value;
}
function sameBounds(a, b) { return object(a) && object(b) && ['x', 'y', 'width', 'height'].every(key => a[key] === b[key]); }
// The picture is always the whole DWM frame, so that frame is the origin of every position too. The UIA
// root need not match it: invisible resize borders make it larger, and Firefox reports one two pixels
// smaller on each side, which used to fail every look with a picture. It must still lie on the frame.
function captureBounds(frame, root) {
  if (Math.min(frame.x + frame.width, root.x + root.width) <= Math.max(frame.x, root.x) || Math.min(frame.y + frame.height, root.y + root.height) <= Math.max(frame.y, root.y)) fail('coordinate_space', 'The control tree lies outside the window frame.');
  return bounds(frame);
}
// R21: menus, tooltips and owned popups above the session window. The native list is checked
// field by field; anything malformed makes the whole list unavailable rather than partly trusted.
const RELATED_LIMIT = 16;
const HOVER_REST_MS = 1200, HOVER_POLL_MS = 50;
const FOCUS_WAIT_MS = 300, FOCUS_POLL_MS = 15;
const RELATED_RELATIONS = new Set(['owned', 'thread-menu', 'same-thread-popup']);
const RELATED_KINDS = new Set(['menu', 'tooltip', 'window', 'other']);
// Whether an item lies wholly inside a popup.
const insideOf = (popup, { bounds: b }) => Boolean(popup && b) && b.x >= popup.x && b.y >= popup.y
  && b.x + b.width <= popup.x + popup.width && b.y + b.height <= popup.y + popup.height;
// The items of the expanded menu item this one is listed under. Windows Forms lists it a second time under the window.
function menuSiblings(elements, id) {
  const parents = new Set(elements.filter(item => item.controlType === 'MenuItem' && item.expandState === 'expanded').map(item => item.treeNodeId));
  const parent = elements.find(item => item.id === id && item.parentNodeId !== undefined && parents.has(item.parentNodeId))?.parentNodeId;
  if (parent !== undefined) return elements.filter(item => item.parentNodeId === parent && item.controlType === 'MenuItem');
  // A right-click menu has no such parent: its items are the rows with this one's left edge and width. See inDropDown.
  const own = elements.find(item => item.id === id && item.bounds);
  const column = own ? elements.filter(item => item.controlType === 'MenuItem' && item.parentNodeId === own.parentNodeId && item.offscreen !== true && item.bounds?.x === own.bounds.x && item.bounds.width === own.bounds.width) : [];
  return column.length > 1 ? Object.assign(column, { rightClick: true }) : null;
}
function normalizeRelated(native, imagePrefix) {
  const invalid = () => fail('invalid_native_response', 'Invalid related-window response.');
  const text = (value, nullable = false) => (nullable && value === null) || (typeof value === 'string' && value.length <= 256) ? value : invalid();
  const flag = value => typeof value === 'boolean' ? value : invalid();
  if (native?.method !== 'public-win32-related' || !Array.isArray(native.windows) || native.windows.length > RELATED_LIMIT
    || !object(native.coverage) || !object(native.menuMode)) invalid();
  const coverage = native.coverage;
  for (const key of ['ownerChain', 'threadMenu', 'sameThreadPopups', 'otherThreadsAndProcesses']) flag(coverage[key]);
  if (flag(native.menuMode.available) && native.menuMode.active !== undefined) flag(native.menuMode.active);
  const windows = native.windows.map((item, index) => {
    if (!object(item) || item.zOrder !== index || !RELATED_RELATIONS.has(item.relation) || !RELATED_KINDS.has(item.kind)
      || !['dwm-frame', 'window-rect'].includes(item.boundsSource) || !Number.isInteger(item.pid) || item.pid <= 0 || !object(item.uia)) invalid();
    const uia = flag(item.uia.available) ? { available: true, controlType: text(item.uia.controlType), name: text(item.uia.name) }
      : { available: false, code: text(item.uia.code) };
    let image;
    if (imagePrefix !== undefined) {
      const raw = item.image;
      if (!object(raw)) invalid();
      image = flag(raw.available)
        ? (path.resolve(raw.filePath ?? '') === path.resolve(`${imagePrefix}-${index}.png`) && Number.isInteger(raw.width) && Number.isInteger(raw.height)
          ? { available: true, path: path.resolve(raw.filePath), width: raw.width, height: raw.height } : invalid())
        : { available: false, code: text(raw.code) };
    } else if (item.image !== null && item.image !== undefined) invalid();
    return { windowId: id(item.hwnd), pid: item.pid, relation: item.relation, kind: item.kind, className: text(item.className),
      ...(item.title === null ? {} : { title: text(item.title) }), zOrder: index, bounds: bounds(item.bounds), boundsSource: item.boundsSource,
      ...(Number.isInteger(item.dpi) && item.dpi > 0 ? { dpi: item.dpi } : {}), ...(typeof item.dpiAwareness === 'string' ? { dpiAwareness: item.dpiAwareness } : {}),
      topmost: flag(item.topmost), uia, ...(image ? { image } : {}) };
  });
  return { available: true, windows, truncated: flag(native.truncated),
    menuMode: native.menuMode.available ? { available: true, active: native.menuMode.active === true } : { available: false },
    coverage: { ownerChain: coverage.ownerChain, threadMenu: coverage.threadMenu, sameThreadPopups: coverage.sameThreadPopups, otherThreadsAndProcesses: coverage.otherThreadsAndProcesses } };
}
function point(x, y, rect) {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x >= rect.width || y >= rect.height) {
    fail('invalid_coordinates', 'Point must be an integer window-local pixel position inside the observed window.');
  }
  return `${rect.x + x},${rect.y + y}`;
}
function parseJson(stdout, stderr, exitCode) {
  let parsed;
  for (const text of [stderr, stdout]) {
    try {
      const candidate = JSON.parse(text.trim());
      if (object(candidate) && candidate.error) {
        fail(candidate.error.code || 'native_error', candidate.error.message || 'Native operation failed.', { native: candidate.error, exitCode });
      }
    } catch (error) { if (error instanceof BackendError) throw error; }
  }
  if (exitCode !== 0) fail('native_error', 'Native command exited unsuccessfully.', { exitCode });
  try { parsed = JSON.parse(stdout.trim()); }
  catch { fail('invalid_native_response', 'Native command did not return a JSON envelope.'); }
  return parsed;
}

/** Runs only an exact executable/argv; never invokes a shell or prints native output. */
function runProcess(executable, args, { signal, timeoutMs = 15000, maxOutputBytes = 8 * 1024 * 1024, env = process.env, spawnImpl = spawn, drainMs = 0, interruptionRecovery } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new BackendError('cancelled', 'Operation cancelled before dispatch.', { outcome: 'not_dispatched' }));
    let child;
    let timer;
    let drainTimer;
    let terminationTimer;
    let finished = false;
    let forcedError;
    let terminationRequested = false;
    let bytes = 0;
    const chunks = { stdout: [], stderr: [] };
    const cleanup = () => { clearTimeout(timer); clearTimeout(drainTimer); clearTimeout(terminationTimer); signal?.removeEventListener('abort', abort); };
    const terminate = () => {
      if (finished) return;
      terminationRequested = true;
      // The pinned self-contained CLI performs UI work in-process. Its finally blocks cannot run
      // after TerminateProcess, so mouse commands supply a separate source-owned release below.
      try { child.kill(); }
      catch (error) { forcedError.details.terminationCode = error.code || 'termination_failed'; }
      terminationTimer = setTimeout(() => {
        if (finished) return;
        finished = true; cleanup();
        forcedError.details.recovery = { attempted: false, reason: 'process_exit_unconfirmed' };
        reject(forcedError);
      }, 2000);
    };
    const stop = (code, message) => {
      if (finished || forcedError) return;
      forcedError = new BackendError(code, message, { outcome: 'unknown', pid: child?.pid });
      // Give an already dispatched finite gesture a short chance to finish its own button-up.
      // A drain is not a release guarantee: forced termination still requires explicit recovery.
      if (drainMs > 0) drainTimer = setTimeout(terminate, Math.min(drainMs, 1000));
      else terminate();
    };
    const abort = () => stop('cancelled', 'Operation cancelled; native action outcome is unknown.');
    try {
      child = spawnImpl(executable, args, {
        shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, WINAPP_CLI_TELEMETRY_OPTOUT: '1', WINAPP_UI_WORKFLOW_ID: undefined }
      });
    } catch (error) { cleanup(); return reject(new BackendError('engine_unavailable', 'Unable to start the pinned engine.', { cause: error.code })); }
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    for (const stream of ['stdout', 'stderr']) child[stream].on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxOutputBytes) stop('native_output_limit', 'Native output exceeded the bounded buffer.');
      else if (!forcedError) chunks[stream].push(chunk);
    });
    child.once('error', error => {
      if (finished) return;
      if (forcedError && Number.isSafeInteger(child.pid) && child.pid > 0) {
        forcedError.details.terminationCode = error.code || 'termination_failed';
        return; // Wait for confirmed exit or the bounded termination deadline before recovery.
      }
      finished = true; cleanup();
      reject(new BackendError('engine_unavailable', 'Unable to start the pinned engine.', { cause: error.code }));
    });
    child.once('close', async (exitCode, exitSignal) => {
      if (finished) return;
      finished = true; cleanup();
      const interruption = forcedError || (exitSignal ? new BackendError('native_terminated', 'Native command was terminated.', { outcome: 'unknown' }) : null);
      if (interruption) {
        if (interruptionRecovery && (terminationRequested || exitSignal) && Number.isSafeInteger(child.pid) && child.pid > 0) {
          // The owned input process has exited. Never inherit its already-aborted signal for the
          // bounded release operation, and do not release buttons for a process that never started.
          let recoveryTimer;
          try {
            const recovery = await Promise.race([
              Promise.resolve().then(interruptionRecovery),
              new Promise((_, rejectRecovery) => { recoveryTimer = setTimeout(() => rejectRecovery(new BackendError('input_recovery_timeout', 'Button release recovery timed out.')), 4000); })
            ]);
            interruption.details.recovery = { attempted: true, ...recovery };
          } catch (error) {
            interruption.details.recovery = { attempted: true, released: false, code: error.code || 'input_recovery_failed' };
          } finally { clearTimeout(recoveryTimer); }
        } else if (interruptionRecovery) {
          interruption.details.recovery = { attempted: false, reason: terminationRequested ? 'not_dispatched' : 'native_drained' };
        }
        return reject(interruption);
      }
      resolve({ stdout: Buffer.concat(chunks.stdout).toString('utf8'), stderr: Buffer.concat(chunks.stderr).toString('utf8'), exitCode });
    });
    timer = setTimeout(() => stop('native_timeout', 'Native command timed out; action outcome is unknown.'), timeoutMs);
    timer.unref?.();
  });
}

function pngSize(buffer) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buffer.length < 33 || !buffer.subarray(0, 8).equals(signature) || buffer.toString('ascii', 12, 16) !== 'IHDR') {
    fail('invalid_screenshot', 'Engine output is not a PNG image.');
  }
  const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20);
  if (!width || !height || width > 32768 || height > 32768) fail('invalid_screenshot', 'PNG dimensions are invalid.');
  return { width, height };
}

async function readPngHeader(filePath, open = fs.open) {
  const file = await open(filePath, 'r');
  const header = Buffer.alloc(33);
  let offset = 0, failure;
  try {
    while (offset < header.length) {
      const { bytesRead } = await file.read(header, offset, header.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return header.subarray(0, offset);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await file.close(); }
    catch (error) { if (!failure) throw error; }
  }
}

async function verifyFiles(binaryPath = DEFAULT_BINARY) {
  await Promise.all(Object.entries(pin.files).map(async ([name, expected]) => {
    let digest;
    try { digest = await fileDigest(path.join(path.dirname(binaryPath), name)); }
    catch { fail('engine_unavailable', 'Pinned Windows engine is missing. Run npm run computer:setup -- --apply.'); }
    if (digest !== expected) fail('engine_integrity', `Pinned engine file failed integrity verification: ${name}.`);
  }));
  return pin.files;
}
// SHA-256 on Node's worker threads, so several files are hashed side by side.
async function fileDigest(file) {
  return Buffer.from(await crypto.webcrypto.subtle.digest('SHA-256', await fs.readFile(file))).toString('hex');
}

async function bridgeSourceHashes() {
  return Object.fromEntries(await Promise.all(BRIDGE_SOURCES.map(async file => [file, await fileDigest(path.join(ROOT, file))])));
}

async function verifyBridgeFiles(bridgePath = DEFAULT_BRIDGE) {
  try {
    const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(path.dirname(bridgePath)), 'manifest.json'), 'utf8'));
    const sources = await bridgeSourceHashes();
    if (manifest.version !== 1 || JSON.stringify(sources) !== JSON.stringify(manifest.sources)) fail('bridge_stale', 'Window bridge source changed; rebuild with computer setup.');
    await Promise.all(['TraceWindowBridge.exe', 'TraceWindowBridge.dll', 'TraceWindowBridge.runtimeconfig.json', 'TraceWindowBridge.deps.json'].map(async name => {
      if (await fileDigest(path.join(path.dirname(bridgePath), name)) !== manifest.files?.[name]) fail('bridge_integrity', 'Window bridge build output differs from its setup manifest.');
    }));
    return manifest.files;
  } catch (error) {
    if (error instanceof BackendError) throw error;
    fail('bridge_unavailable', 'Window bridge is not built. Computer setup requires the .NET 10 SDK; running it requires .NET 10.');
  }
}

// The largest k such that `after` is `before` with one span (the caret, or a replaced selection)
// replaced by the first k characters of `text`, or -1 when no span fits. Only the changed span
// counts, so text already in the control cannot stand in for dropped input.
function deliveredPrefix(before, after, text) {
  const limit = Math.min(before.length, after.length);
  let prefix = 0, suffix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix++;
  while (suffix < limit && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  let best = -1;
  for (let start = 0; start <= prefix && best < text.length; start++) {
    let match = 0;
    while (match < text.length && start + match < after.length && after[start + match] === text[match]) match++;
    // The kept tail must be a common suffix and must not overlap the kept head.
    const least = Math.max(0, after.length - start - suffix, after.length - before.length);
    if (match >= least && match > best) best = match;
  }
  return best;
}

const FIREFOX = 'MozillaWindowClass';
// The outermost pages on screen in a tree of a Chromium window, and whether the read ended above something.
const pagesOf = node => node?.isOffscreen === true ? [] : node?.type === 'Document' ? [node] : (node?.children ?? []).flatMap(pagesOf);
// The pages of tabs in the background. In Firefox the panel around such a page is offscreen at once; the page
// and what is on it say so only about 0.2 s later.
const awayPages = (node, off = false) => node?.type === 'Document' ? (off || node.isOffscreen === true ? [node] : []) : (node?.children ?? []).flatMap(child => awayPages(child, off || node.isOffscreen === true));
const cutShort = node => node?.hasMoreChildren === true || (node?.children ?? []).some(cutShort);
const BROWSER = /^(?:Chrome_WidgetWin|MozillaWindowClass$)/;
const pageMissing = node => { const pages = pagesOf(node); return !cutShort(node) && (!pages.length || pages.some(page => !page.children?.length)); };
// Firefox's first answer has the page's elements without their names and text, the page's own name included.
const pageUnnamed = node => node?.className === FIREFOX && pagesOf(node).some(page => !page.name);
// A page is on its way: the browser's reload button stops the load now (its description, see ReloadHint
// in the bridge). Known for Edge in languages whose Escape key is Esc or Échap, and for Chrome in English.
// Firefox has a stop button in place of its reload button then, known by its id in every language.
const loadButton = node => node?.isOffscreen === true || node?.type === 'Document' ? null : /^(?:stop|reload)-button$/.test(node?.automationId ?? '') ? node.automationId
  : (node?.children ?? []).reduce((found, child) => found ?? loadButton(child), null);
const loadHint = entry => entry.elements[0]?.className === FIREFOX ? loadButton(entry.elements[0]) : entry.reloadHint;
const pageLoading = entry => { const hint = loadHint(entry) ?? ''; return hint === 'stop-button' || /\b(?:esc|stop loading)\b|échap/i.test(hint); };
const pageKey = node => pagesOf(node).map(page => `${page.selector} ${page.value ?? ''}`).join('\n');
// A link says where it leads. Many sites (GitHub) then change the page in place: the browser never shows
// a load, the address changes first and the content after it. Until both did, it is the page before.
const pageIds = node => { const ids = new Set(); const walk = item => { if (item.selector) ids.add(item.selector); for (const child of item.children ?? []) walk(child); }; pagesOf(node).forEach(walk); return ids; };
const samePage = (before, node) => { if (pageKey(node) === before.settled) return true; const now = pageIds(node); let kept = 0; for (const one of before.ids) if (now.has(one)) kept++; return before.ids.size > 0 && kept >= before.ids.size * 0.9; };
const webAddress = value => { try { const url = new URL(value); return /^https?:$/.test(url.protocol) ? url.href.split('#')[0] : null; } catch { return null; } };
const PAGE_WAIT_MS = 600, PAGE_POLL_MS = 25, NEXT_PAGE_WAIT_MS = 1000, LINK_PAGE_MS = 3000;
class WinappBackend {
  constructor({ binaryPath = DEFAULT_BINARY, bridgePath = DEFAULT_BRIDGE, indicatorPath = DEFAULT_INDICATOR, run = runProcess, platform = process.platform, arch = process.arch, verify = verifyFiles, verifyBridge = verifyBridgeFiles, verifyIndicator = verifyIndicatorFiles, supervisor } = {}) {
    this.pagesAsked = new Set();
    this.pagesSeen = new Map();
    this.links = new Map();
    this.browserWindows = new Set();
    this.binaryPath = binaryPath;
    this.bridgePath = bridgePath;
    this.indicatorPath = indicatorPath;
    this.run = run;
    this.platform = platform;
    this.arch = arch;
    this.verify = verify;
    this.verifyBridge = verifyBridge;
    this.verifyIndicator = verifyIndicator;
    this.supervisor = supervisor === undefined && run === runProcess && platform === 'win32'
      ? new (require('./supervisor.cjs').NativeSupervisor)() : supervisor || null;
    this.inputRecoveryRequired = null;
  }
  async command(verb, args, signal) {
    const mutating = !['list-windows', 'status', 'inspect', 'get-focused', 'get-property', 'get-value', 'screenshot'].includes(verb);
    if (verb === 'screenshot') count('captureRequests');
    if (this.supervisor) {
      if (this.supervisor.ready) {
        const result = await providerRequest(true, () => this.supervisor.run('winapp', ['ui', verb, '--json', ...args], { signal, mutating }));
        return parseJson(result.stdout, result.stderr, result.exitCode);
      }
      if (mutating) fail('session_stopped', 'A ready native session is required before input.', { outcome: 'not_dispatched' });
    }
    const mouseGesture = verb === 'drag' || verb === 'click';
    let result;
    try { result = await providerRequest(false, () => this.run(this.binaryPath, ['ui', verb, '--json', ...args], {
      signal,
      ...(mouseGesture ? { drainMs: 250, interruptionRecovery: async () => {
        const released = await this.run(this.bridgePath, ['release-left'], { timeoutMs: 1500, maxOutputBytes: 1024 });
        const receipt = parseJson(released.stdout, released.stderr, released.exitCode);
        if (receipt.released !== true || receipt.button !== 'left') fail('input_recovery_failed', 'The bridge did not confirm a left-button release.');
        return { released: true, button: 'left', method: 'public-win32-sendinput' };
      } } : {})
    })); } catch (error) {
      const recovery = error.details?.recovery;
      if (mouseGesture && recovery && ((recovery.attempted && recovery.released !== true) || recovery.reason === 'process_exit_unconfirmed')) {
        this.inputRecoveryRequired = recovery.code || recovery.reason || 'input_recovery_failed';
      }
      throw error;
    }
    return parseJson(result.stdout, result.stderr, result.exitCode);
  }
  async bridge(verb, window, signal, parameters = []) {
    const pointer = ['click', 'wheel', 'drag', 'keys'].includes(verb);
    if (pointer && !this.supervisor?.ready) fail('supervision_required', 'New pointer input requires a ready native owner.', { outcome: 'not_dispatched' });
    const standalone = ['info', 'apps', 'start-menu', 'process', 'packaged', 'packaged-identities', 'activate-package'].includes(verb);
    const args = standalone ? [verb, ...parameters] : [verb, id(window.id), String(window.pid), ...parameters];
    const mutating = verb === 'activate' || verb === 'invoke' || Object.hasOwn(ELEMENT_VERBS, verb) || verb === 'value' || pointer;
    if (this.supervisor && mutating && !this.supervisor.ready) fail('session_stopped', 'A ready native session is required before activation.', { outcome: 'not_dispatched' });
    const result = await providerRequest(this.supervisor?.ready === true, () => this.supervisor?.ready
      ? this.supervisor.run('bridge', args, { signal, timeoutMs: verb === 'keys' ? 15000 : 10000, mutating })
      : this.run(this.bridgePath, args, { signal, timeoutMs: 10000 }));
    const parsed = parseJson(result.stdout, result.stderr, result.exitCode);
    if (!standalone && (parsed.hwnd !== window.id || parsed.pid !== window.pid)) fail('window_identity_changed', 'Window bridge returned a different HWND/PID.');
    return parsed;
  }
  // A verb the resident bridge answers for the pinned engine, or null when the engine has to be asked:
  // without a ready native session, or when the bridge refused before any effect.
  async served(verb, window, signal, parameters = []) {
    if (!this.supervisor?.ready) return null;
    try {
      // Reading sends nothing, so a control that vanished while the window was being read is read
      // again. Without this an action that worked was reported as unknown.
      for (let again = SAFE_READS.has(verb) ? 2 : 0; ; again--) {
        try { return await this.bridge(verb, window, signal, parameters); }
        catch (error) { if (!again || signal?.aborted || error?.code !== 'stale_element') throw error; }
        await new Promise(resolve => setTimeout(resolve, 15));
      }
    } catch (error) {
      if (!signal?.aborted && error instanceof BackendError && ENGINE_FALLBACK.has(error.code)) return null;
      throw error;
    }
  }
  // Context only: a failed or malformed read leaves the observation intact and says why the list
  // is missing. Cancellation still propagates.
  async relatedWindows(window, signal, imagePrefix) {
    if (imagePrefix !== undefined && (typeof imagePrefix !== 'string' || !path.isAbsolute(imagePrefix) || path.extname(imagePrefix).toLowerCase() === '.png')) fail('invalid_observation', 'Related image prefix must be an absolute path without an extension.');
    try { return normalizeRelated(await this.bridge('related', window, signal, imagePrefix === undefined ? [] : [imagePrefix]), imagePrefix); }
    catch (error) { if (signal?.aborted) throw error; return { available: false, code: error?.code || 'related_unavailable' }; }
  }
  // Whether this action is Escape for a menu or an unfolded list of this window that the observation listed and that is
  // still open: same popup window, owned by the target. A menu is in the same process; the list of a Store app
  // (Xaml_WindowedPopupClass) is in the app's own, its frame in ApplicationFrameHost. A failed read says no.
  async closesSeenMenu(window, signal, observation, action) {
    if (action.type !== 'press_key' || !['escape', 'esc'].includes(normalizeKey(action.key).toLowerCase())) return false;
    const menus = state => state?.available === true ? state.windows.filter(item => item.relation === 'owned' && ((item.kind === 'menu' && item.pid === window.pid)
      || (item.className === 'Xaml_WindowedPopupClass' && item.kind !== 'tooltip'))) : [];
    const seen = new Set(menus(observation.relatedWindows).map(item => item.windowId));
    return seen.size > 0 && menus(await this.relatedWindows(window, signal)).some(item => seen.has(item.windowId));
  }
  // Hover texts and hover menus come after a delay of the app's own. The rest ends once a popup opens
  // that was not there when the cursor arrived, so the look that follows shows it; `ms` is the longest rest.
  async hoverRest(window, ms, signal) {
    const until = performance.now() + ms, rest = time => new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(time, until - performance.now()))));
    // Apps reuse one tip window: its place and text count too.
    const shown = async () => { const list = await this.relatedWindows(window, signal); return list.available === false ? null : new Set(list.windows.map(item => JSON.stringify([item.windowId, item.bounds, item.uia.name]))); };
    const before = ms > HOVER_POLL_MS ? await shown() : null;
    while (before && performance.now() < until) {
      await rest(HOVER_POLL_MS);
      const now = await shown();
      if (!now) break;
      if ([...now].some(popup => !before.has(popup))) return rest(HOVER_POLL_MS); // Its text is drawn a moment later.
    }
    return rest(ms);
  }
  // Refuses before dispatch when one of the window's own popups (owner chain or UI thread) covers a
  // point. Other applications' windows are left to activation, as before; a malformed reply refuses.
  // A row of an open drop-down list or an item of an open menu lies in such a popup itself: it may be clicked when what is on top at
  // the point is that very row, or (Firefox) the list the row is in, or (WinUI) the row's own label: a Text with the very same name.
  // Windows Forms names only the drop-down itself, a ToolBar (older programs: a Menu): see inDropDown.
  // Any other control may lie in such a popup too (the floating Text toolbar of Paint): see inOwnPopup.
  async assertNoOwnPopup(window, signal, points, row = null, list = null, siblings = null, elements = []) {
    const result = await this.bridge('hit', window, signal, points.flatMap(item => [String(item.x), String(item.y)]));
    if (result.method !== 'public-win32-hit' || !Array.isArray(result.points) || result.points.length !== points.length
      || result.points.some((item, index) => !object(item) || item.x !== points[index].x || item.y !== points[index].y || typeof item.clear !== 'boolean'
        || (!item.clear && (!object(item.coveredBy) || typeof item.coveredBy.related !== 'boolean'))))
      fail('invalid_native_response', 'Invalid occlusion check response.', { outcome: 'not_dispatched' });
    const covered = result.points.find(item => !item.clear && item.coveredBy.related);
    if (covered && ['ListItem', 'MenuItem'].includes(row?.controlType) && row.name && points.length === 1) {
      const top = (await this.served('at', window, signal, [String(covered.x), String(covered.y)]))?.points?.[0];
      if (top?.x === covered.x && top.y === covered.y && ([row, list].some(item => item && top.type === item.controlType && top.name === item.name.slice(0, 120))
        || (top.type === 'Text' && top.name === row.name.slice(0, 120))
        || (['ToolBar', 'Menu'].includes(top.type) && await this.inDropDown(window, signal, covered.coveredBy.windowId, row, siblings)))) return covered.coveredBy.windowId;
    }
    else if (covered && row?.name && points.length === 1 && await this.inOwnPopup(window, signal, covered, row, elements)) return covered.coveredBy.windowId;
    if (covered) fail('target_occluded', 'A menu, tooltip or popup of this window covers the point. Close it (for example with escape) or choose its item with the keyboard, then observe again.',
      { outcome: 'not_dispatched', coveredBy: { windowId: covered.coveredBy.windowId, className: covered.coveredBy.className } });
  }
  // Whether the covering popup holds this control itself: what is on top at the point has its type and name, it lies wholly
  // inside the popup, and no other control seen (`elements`) with that type and name lies at the point, which could be the one on top.
  async inOwnPopup(window, signal, { x, y, coveredBy }, row, elements) {
    const same = item => item.controlType === row.controlType && item.name === row.name;
    const holds = b => b && x >= b.x && y >= b.y && x < b.x + b.width && y < b.y + b.height;
    if (elements.some(item => item.id !== row.id && same(item) && holds(item.bounds))) return false;
    const top = (await this.served('at', window, signal, [String(x), String(y)]))?.points?.[0];
    if (top?.x !== x || top.y !== y || top.type !== row.controlType || top.name !== row.name.slice(0, 120)) return false;
    return insideOf(await this.popupBounds(window, signal, coveredBy.windowId), row);
  }
  async popupBounds(window, signal, windowId) {
    const related = await this.relatedWindows(window, signal);
    return related.available === true ? related.windows.find(item => item.windowId === windowId && item.pid === window.pid)?.bounds : null;
  }
  // Whether the covering popup is the Windows Forms drop-down that holds this item: the item is listed under an expanded
  // menu item (`siblings`: all items there), and every one of them lies inside the popup. An open submenu among them
  // could be the popup on top instead, so that is a no.
  async inDropDown(window, signal, windowId, row, siblings) {
    if (row.controlType !== 'MenuItem' || !siblings?.length || siblings.some(item => item.expandState === 'expanded')) return false;
    const popup = await this.popupBounds(window, signal, windowId);
    // Without a parent the width must fit too (153 of 155 px seen): a menu bar entry behind a popup is far narrower.
    if (popup && siblings.rightClick && row.bounds.width < popup.width * 0.9) return false;
    return [row, ...siblings].every(item => insideOf(popup, item));
  }
  // The identity of the control UI Automation finds on top at each screen point, null where there is none.
  // Null as a whole when the bridge cannot tell; the caller then judges from the tree.
  async elementsAt(window, points, { signal } = {}) {
    const result = await this.served('at', window, signal, points.flatMap(item => [String(item.x), String(item.y)]));
    if (!result) return null;
    if (result.method !== 'uia-element-from-point' || !Array.isArray(result.points) || result.points.length !== points.length
      || result.points.some((item, index) => !object(item) || item.x !== points[index].x || item.y !== points[index].y)) return null;
    return result.points.map(item => typeof item.key === 'string' && item.key ? item.key : null);
  }
  async identities(windows, signal) {
    const args = ['identities', ...windows.map(window => `${id(window.id)}:${window.pid}`)];
    const result = this.supervisor?.ready
      ? await this.supervisor.run('bridge', args, { signal, timeoutMs: 10000, mutating: false })
      : await this.run(this.bridgePath, args, { signal, timeoutMs: 10000 });
    const parsed = parseJson(result.stdout, result.stderr, result.exitCode);
    if (!Array.isArray(parsed.windows) || parsed.windows.length !== windows.length) fail('invalid_native_response', 'Identity batch did not return every requested window.');
    const expected = new Set(windows.map(window => `${window.id}:${window.pid}`));
    for (const item of parsed.windows) {
      const key = `${item.hwnd}:${item.pid}`;
      if (!expected.delete(key)) fail('window_identity_changed', 'Identity batch returned a different or duplicate HWND/PID.');
    }
    return new Map(parsed.windows.map(item => [item.hwnd, item]));
  }
  async doctor({ signal } = {}) {
    if (this.platform !== pin.platform || this.arch !== pin.architecture) return { ready: false, engine: 'winapp', version: pin.version, reason: 'Windows x64 is required by this pinned build.' };
    if (this.inputRecoveryRequired) return { ready: false, engine: 'winapp', version: pin.version, code: 'input_recovery_required', reason: 'Input is quarantined after incomplete mouse recovery. Check the owned input process and button state before restarting TRACE.' };
    try {
      await this.verify(this.binaryPath);
      await this.verifyBridge(this.bridgePath);
      const activityIndicator = await this.verifyIndicator(this.indicatorPath);
      let supervision;
      if (this.supervisor) {
        await this.supervisor.verify(this.supervisor.binaryPath);
        const inspected = await this.run(this.supervisor.binaryPath, ['status'], { signal, maxOutputBytes: 32768 });
        supervision = parseJson(inspected.stdout, inspected.stderr, inspected.exitCode);
        if (supervision.recoveryRequired === true) fail('input_recovery_required', 'Durable native recovery is required. Inspect computer recover --check before --apply.');
        if (this.supervisor.releaseErrors?.size) supervision = { ...supervision, code: 'release_pending_recovery',
          nextStep: 'A session release failed earlier. Recovery is clear now; close that session to release the desktop.' };
      }
      const runtimes = await this.run('dotnet', ['--list-runtimes'], { signal, maxOutputBytes: 128 * 1024 });
      if (runtimes.exitCode !== 0 || !/^Microsoft\.WindowsDesktop\.App 10\.\d+\.\d+\s+\[/m.test(runtimes.stdout)) fail('indicator_runtime', 'The .NET 10 Windows Desktop runtime is required by the visible activity indicator.');
      const bridge = await this.bridge('info', null, signal);
      if (bridge.version !== 1) fail('bridge_version', 'Unexpected window bridge version.');
      const result = await this.run(this.binaryPath, ['--version'], { signal });
      if (result.exitCode !== 0 || !new RegExp(`(^|\\s)${pin.version.replaceAll('.', '\\.')}($|\\s)`).test(result.stdout)) fail('engine_version', 'Unexpected Windows engine version.');
      return { ready: true, engine: 'winapp', version: pin.version, platform: this.platform, architecture: this.arch, transport: 'public-cli', integrity: 'verified', bridge: { version: 1, runtime: '.NET 10', method: 'public-win32-dwm' }, activityIndicator, ...(supervision ? { supervision } : {}), limitations: ['Windows x64', 'observing restores a minimized window', 'unlocked interactive desktop for input', 'point/horizontal wheel requires native supervision', 'no secure desktop or elevation bypass'] };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { ready: false, engine: 'winapp', version: pin.version, code: error.code || 'engine_unavailable', reason: error.message };
    }
  }
  async listWindows({ signal } = {}) {
    const windows = await this.command('list-windows', [], signal);
    if (!Array.isArray(windows)) fail('invalid_native_response', 'Expected native window array.');
    const discovered = windows.map(window => {
      if (!Number.isSafeInteger(window.processId) || window.processId <= 0 || typeof window.processName !== 'string' || !Number.isFinite(window.width) || !Number.isFinite(window.height)) fail('invalid_native_response', 'Invalid native window identity.');
      return { id: id(window.hwnd), pid: window.processId, processName: window.processName, title: window.title || '', bounds: { x: null, y: null, width: window.width, height: window.height },
        // Listing-only hints for the default noise filter; they are not part of the session identity.
        ...(typeof window.className === 'string' && window.className ? { className: window.className.slice(0, 256) } : {}),
        ...(window.isForeground === true ? { foreground: true } : {}) };
    });
    this.browserWindows = new Set(discovered.filter(window => BROWSER.test(window.className ?? '')).map(window => window.id));
    const enriched = [];
    // One read-only process per bounded batch replaces one .NET process per window. Selected
    // targets are still individually revalidated immediately before capture and primary input.
    for (let offset = 0; offset < discovered.length; offset += 100) {
      const batch = discovered.slice(offset, offset + 100);
      const identities = await this.identities(batch, signal);
      for (const window of batch) {
        const native = identities.get(window.id);
        const code = native.identityError?.code;
        if (['window_closed', 'window_identity_changed'].includes(code)) continue;
        if (code) {
          if (!['window_bridge_failed', 'identity_unavailable', 'window_access_denied'].includes(code)) fail('invalid_native_response', 'Identity batch reported an unexpected target error.');
          enriched.push({ ...window, identity: { available: false, code } });
          continue;
        }
        enriched.push({ ...window,
          ...(typeof native.executable === 'string' ? { executable: native.executable } : {}),
          ...(typeof native.processCreationTime === 'string' ? { processCreationTime: native.processCreationTime } : {}),
          ...(Number.isInteger(native.sessionId) ? { sessionId: native.sessionId } : {}),
          ...(native.ownerWindowId !== undefined ? { ownerWindowId: native.ownerWindowId } : {}),
        });
      }
    }
    return enriched;
  }
  currentWindow(window, { signal } = {}) { return this.identity(window, signal); }
  // True only when the bridge proves the HWND is gone or now belongs to another process.
  async targetClosed(window, { signal } = {}) {
    try { await this.bridge('bounds', window, signal); return false; }
    catch (error) {
      if (signal?.aborted) throw error;
      return ['window_closed', 'window_identity_changed'].includes(error.code);
    }
  }
  openWindow(window, options) { return this.currentVisualWindow(window, options); }
  async currentVisualWindow(window, { signal } = {}) {
    const native = await this.bridge('identity', window, signal);
    if (typeof native.processCreationTime !== 'string' || !/^\d+$/.test(native.processCreationTime) || !Number.isInteger(native.sessionId)
      || (window.processCreationTime !== undefined && native.processCreationTime !== window.processCreationTime)
      || (window.sessionId !== undefined && native.sessionId !== window.sessionId)) fail('window_identity_changed', 'Native window lifetime changed.');
    return { ...window, processCreationTime: native.processCreationTime, sessionId: native.sessionId };
  }
  // A pinned window (every session window: openWindow records the generation) is checked by the
  // bridge guard, which proves the HWND still belongs to that process generation and session and
  // returns the title. A bounds receipt carries the same guarded fields, so a check right after a
  // bounds read reuses it instead of launching a provider. Every UIA read still rejects a coordinate
  // space other than physical-screen-pixels before its bounds are used. An unpinned window keeps the
  // engine's status read, the only check that binds its PID to the process name.
  async identity(window, signal, adjacentBounds) {
    if (!object(window) || !Number.isSafeInteger(window.pid) || window.pid <= 0 || typeof window.processName !== 'string') fail('invalid_window', 'A pinned HWND, PID and process name are required.');
    if (adjacentBounds !== undefined && !object(adjacentBounds)) fail('invalid_native_response', 'Expected the observation bounds receipt.');
    if (window.processCreationTime === undefined) {
      const current = await this.command('status', ['-w', id(window.id)], signal);
      if (id(current.hwnd) !== window.id || current.processId !== window.pid || current.processName !== window.processName) fail('window_identity_changed', 'Window no longer belongs to the selected process.');
      if (current.coordinateSpace !== 'physical-screen-pixels') fail('coordinate_space', 'Engine coordinate space is not physical-screen-pixels.');
      return { ...window, title: current.windowTitle || '' };
    }
    const native = adjacentBounds ?? await this.bridge('identity', window, signal);
    if (native.hwnd !== window.id || native.pid !== window.pid || native.processCreationTime !== window.processCreationTime || native.sessionId !== window.sessionId) fail('window_identity_changed', 'The selected process identity changed.');
    return { ...window, title: typeof native.title === 'string' ? native.title : window.title || '' };
  }
  // The tree is serialized once: every selector-backed node is an element carrying its
  // treeNodeId/parentNodeId; `hierarchy` holds only selectorless structural nodes.
  // Offscreen nodes are omitted unless requested; kept descendants attach to the
  // nearest kept ancestor. The root is always kept.
  // Scoping: `rootElementId` walks only that element's subtree (winapp's selector argument) and
  // `interactiveOnly` reads the same tree and keeps only interactiveNode() nodes; survivors attach to
  // their nearest kept ancestor. TRACE filters instead of winapp -i, because -i drops Documents and
  // keeps every Gecko node. A subtree drops the window root, so a depth-1 read supplies it: bounds,
  // the capture selector and the movement guards stay window-level, and the window root stays the
  // first element unless a subtree is requested.
  // After a click on a link to another address, the next looks wait for that page and say while it is not there.
  linkFollowed(window, elementId) {
    const key = `${window.id}:${window.processCreationTime ?? ''}`, to = this.links.get(key)?.get(elementId), before = this.pagesSeen.get(key);
    if (!to || !before?.ids || before.settled.split('\n').some(page => webAddress(page.slice(page.indexOf(' ') + 1)) === to)) return;
    this.pagesSeen.set(key, { ...before, waited: false, link: performance.now() });
  }
  // What a look at a browser window returns when the caller chose neither depth nor filter: pages nest
  // deeper than windows (3 to 50 % of long pages at depth 8), and the filter keeps the answer small.
  pageDefaults(window) { return this.browserWindows.has(window.id) ? { depth: 32, interactiveOnly: true } : null; }
  async inspect(window, signal, depth = 8, { includeOffscreen = false, rootElementId, interactiveOnly = false, awaitPage = false } = {}) {
    // Off-screen nodes are not sent at all unless asked for: a long page has too many for one reply.
    const scoped = rootElementId !== undefined, seen = includeOffscreen ? '' : 'v';
    const read = async (args, missing) => {
      const result = part ?? (args.length === 2 ? await this.served('tree', window, signal, [args[1] + seen]) : null)
        ?? await this.command('inspect', ['-w', id(window.id), ...args], signal);
      const entry = result.windows?.find(candidate => String(candidate.hwnd) === window.id);
      if (!entry || entry.coordinateSpace !== 'physical-screen-pixels' || !Array.isArray(entry.elements) || (missing && !entry.elements.length)) fail('invalid_native_response', missing || 'Exact target UIA root was not returned.');
      if (typeof result.reloadHint === 'string') entry.reloadHint = result.reloadHint;
      if (Number.isInteger(result.offscreenLeftOut)) entry.leftOut = result.offscreenLeftOut;
      return entry;
    };
    // winapp 0.7.1 can answer an unresolved selector with the window root, or fail with a generic
    // error. A subtree read therefore counts only when its single top node is the requested element.
    const scopeLost = () => fail('element_not_found', 'The scope root is not in this window now. Observe without rootElementId.');
    let part = null;
    if (scoped) {
      try { part = await this.served('tree', window, signal, [depth + seen, selector(rootElementId)]); }
      catch (error) { if (signal?.aborted || error.code !== 'element_not_found') throw error; scopeLost(); }
      if (part && !object(part.window)) fail('invalid_native_response', 'Exact target UIA root was not returned.');
    }
    const windowEntry = !scoped ? null : part ? { elements: [part.window] } : await read(['--depth', '1'], 'Exact target UIA root was not returned.');
    const deep = ['--depth', String(depth)];
    let entry;
    if (scoped) {
      try { entry = await read([...deep, '--', selector(rootElementId)]); }
      catch (error) { if (signal?.aborted || !['element_not_found', 'stale_element', 'internal_error'].includes(error.code)) throw error; scopeLost(); }
      if (entry.elements.length !== 1 || entry.elements[0]?.selector !== rootElementId) scopeLost();
    } else {
      entry = await read(deep, 'Exact target UIA root was not returned.');
      // Chromium (Edge, Chrome, Electron) and Firefox build a page's tree only once somebody asks: the first read
      // has no Document at all (Firefox: an empty one), a later one has it with its content. Wait for it once per window; a window that
      // really has no page costs that wait once. A read cut at its depth says nothing about the page.
      const key = `${window.id}:${window.processCreationTime ?? ''}`;
      if (BROWSER.test(entry.elements[0]?.className ?? '') && !this.pagesAsked.has(key) && !cutShort(entry.elements[0])) {
        for (const until = performance.now() + PAGE_WAIT_MS; (pageMissing(entry.elements[0]) || pageUnnamed(entry.elements[0])) && performance.now() < until && !signal?.aborted;) {
          await new Promise(resolve => setTimeout(resolve, PAGE_POLL_MS));
          entry = await read(deep, 'Exact target UIA root was not returned.');
        }
        if (!signal?.aborted) this.pagesAsked.add(key);
      }
      // Later a page can be on its way: after a link, a new tab, an address. Until the browser has the
      // answer it shows the page before, or nothing. Wait for the new one once per load, not on every
      // look; what is still loading then is said in the observation.
      const before = this.pagesSeen.get(key);
      if (loadHint(entry) || before?.link) {
        const top = () => entry.elements[0], due = () => before?.link !== undefined && performance.now() - before.link < LINK_PAGE_MS && !pageMissing(top()) && samePage(before, top());
        const late = () => (pageLoading(entry) && (pageMissing(top()) || pageKey(top()) === before?.settled)) || due();
        let waited = before?.waited === true;
        if (awaitPage && !waited && late()) {
          for (const until = performance.now() + NEXT_PAGE_WAIT_MS; late() && performance.now() < until && !signal?.aborted;) {
            await new Promise(resolve => setTimeout(resolve, PAGE_POLL_MS));
            entry = await read(deep, 'Exact target UIA root was not returned.');
          }
          waited = true;
        }
        entry.due = due();
        this.pagesSeen.set(key, pageLoading(entry) || entry.due ? { ...before, waited } : { settled: pageKey(top()), ids: pageIds(top()), waited: false });
      }
      if (BROWSER.test(entry.elements[0]?.className ?? '')) {
        const links = new Map(), collect = node => { if (node.type === 'Hyperlink' && node.selector && webAddress(node.value)) links.set(node.selector, webAddress(node.value)); for (const child of node.children ?? []) collect(child); };
        entry.elements.forEach(collect); this.links.set(key, links);
      }
    }
    const root = (windowEntry ?? entry).elements[0];
    const flat = [], hierarchy = [], active = new WeakSet();
    let visited = 0, kept = 0, offscreenOmitted = entry.leftOut ?? 0, filteredOut = 0, truncated = false;
    // Under which listed node the offscreen ones hang, those included that the bridge left out itself.
    const offscreenUnder = {}, under = (nodeId, count) => { if (Number.isInteger(count) && count > 0) offscreenUnder[nodeId] = (offscreenUnder[nodeId] ?? 0) + count; };
    // The top node of a walk (window root or scope root) is always kept.
    const starts = entry.elements, tops = new Set(scoped ? starts : [starts[0]]);
    const inside = (element, within) => within === 'skip' || within === 'item' ? within
      : element.type === 'ScrollBar' ? 'skip' : ITEM_TYPES.has(element.type) ? 'item' : element.type;
    // Nothing on the page of a tab in the background is on screen, whatever it says itself.
    let behind = 0;
    const away = new Set((windowEntry ?? entry).elements[0]?.className === FIREFOX ? starts.flatMap(top => awayPages(top)) : []);
    // keptParent is the nearest kept ancestor's raw node, for the duplicate Group rule.
    const visit = (element, parentNodeId = null, nestingDepth = 0, within = undefined, keptParent = null) => {
      if (!object(element) || active.has(element)) fail('invalid_native_response', 'UIA tree contains an invalid node or cycle.');
      if (visited >= 10000 || nestingDepth > 32) fail('native_output_limit', 'UIA tree exceeds its node/depth bounds.');
      if (element.children != null && !Array.isArray(element.children)) fail('invalid_native_response', 'UIA children must be an array.');
      active.add(element);
      visited++;
      const offscreen = !includeOffscreen && (element.isOffscreen === true || behind > 0 || away.has(element)), hides = offscreen && away.has(element);
      const duplicate = interactiveOnly && !offscreen && duplicateGroup(element, keptParent);
      if ((offscreen || (interactiveOnly && (duplicate || !interactiveNode(element, within)))) && !tops.has(element)) {
        if (offscreen) { offscreenOmitted++; under(parentNodeId, 1); } else filteredOut++;
        under(parentNodeId, element.offscreenLeftOut);
        const below = interactiveOnly && (within === 'skip' || element.type === 'ScrollBar') ? 'skip' : duplicate ? 'header' : within;
        if (hides) behind++;
        for (const child of element.children || []) visit(child, parentNodeId, nestingDepth + 1, below, keptParent);
        if (hides) behind--;
        active.delete(element);
        return;
      }
      const nodeId = `n${kept++}`;
      under(nodeId, element.offscreenLeftOut);
      const more = element.hasMoreChildren === true;
      if (more) truncated = true;
      if (!element.selector) {
        hierarchy.push({ nodeId, parentNodeId, name: String(element.name || '').slice(0, 512), controlType: element.type || 'Unknown',
          ...(more ? { hasMoreChildren: true } : {}) });
      } else {
        flat.push({ ...elementItem(element), treeNodeId: nodeId, parentNodeId, ...(more ? { hasMoreChildren: true } : {}) });
      }
      for (const child of element.children || []) visit(child, nodeId, nestingDepth + 1, interactiveOnly ? inside(element, within) : undefined, element);
      active.delete(element);
    };
    for (const element of starts) visit(element);
    return { bounds: bounds(root), rootSelector: selector(root.selector), rootClassName: typeof root.className === 'string' ? root.className : '', elements: flat, hierarchy,
      coordinateSpace: entry.coordinateSpace, depth, truncated, includeOffscreen, offscreenOmitted, nodeCount: kept,
      ...(!interactiveOnly && Object.keys(offscreenUnder).length && Object.keys(offscreenUnder).length <= 16 ? { offscreenUnder } : {}),
      ...(pageLoading(entry) || entry.due ? { pageLoading: true } : {}), ...(scoped ? { rootElementId } : {}), ...(interactiveOnly ? { interactiveOnly: true, filteredOut } : {}) };
  }
  // The focused control itself, as a tree read would list it, or null when the bridge cannot tell.
  async focusedItem(window, signal) {
    const read = await this.served('focus', window, signal);
    return read?.hasFocus === true && object(read.element) && typeof read.element.selector === 'string' && read.element.selector ? elementItem(read.element) : null;
  }
  // What an action needs of the window now, without a whole tree: the root's bounds and class, and the one
  // control the action names (for keys, the control seen with the focus), which the bridge reads again as
  // the same UIA element. Null whenever that cannot be told exactly; the caller then reads the tree.
  async targeted(window, signal, observation, action) {
    const keys = action.type === 'type_text' || action.type === 'press_key';
    const elementId = keys ? observation.focused?.hasFocus ? observation.focused.elementId : undefined : action.elementId;
    const points = action.type === 'activate' || action.type === 'drag' || (['click', 'hover'].includes(action.type) && !elementId) || (action.type === 'scroll' && action.placement === 'point');
    if (!elementId && !points) return null;
    if (keys && action.expectedFocusElementId !== undefined && action.expectedFocusElementId !== elementId) return null;
    const old = elementId ? observation.elements?.filter(element => element.id === elementId) : [];
    if (elementId && old?.length !== 1) return null;
    // A control named from the focus alone is in no tree of the bridge, so the focus is asked for it again.
    const added = keys && elementId === observation.focusAdded;
    const read = await this.served('root', window, signal, elementId && !added ? [elementId] : []);
    if (!read || typeof read.className !== 'string' || (keys && mayConfirm(window, read.className))) return null;
    const elements = [];
    if (elementId) {
      const now = added ? await this.focusedItem(window, signal) : object(read.element) && read.element.selector === elementId ? elementItem(read.element) : null;
      if (!now || now.id !== elementId || now.name !== old[0].name || now.controlType !== old[0].controlType || (now.offscreen && !old[0].offscreen)) return null;
      elements.push(now);
    }
    return { bounds: bounds(read.bounds), rootClassName: read.className, elements, targeted: true };
  }
  // The common file dialog (#32770) keeps its own copy of the File name; a UIA ValuePattern write
  // changes the edit text but not that copy, so Save uses the previous name (seen live 2026-11-02).
  // Only an Edit 1001 of class Edit pays for the confirming unscoped read.
  async fileDialogNameBox(window, signal, target) {
    if (target?.controlType !== 'Edit' || target.automationId !== '1001' || target.className !== 'Edit') return false;
    const tree = await this.inspect(window, signal, 3);
    if (tree.elements[0]?.className !== '#32770') return false;
    const hosts = new Set(tree.elements.filter(element => element.automationId === 'FileNameControlHost' && element.controlType === 'ComboBox').map(element => element.treeNodeId));
    return tree.elements.some(element => element.id === target.id && hosts.has(element.parentNodeId));
  }
  // Root-first UIA chain from the window root to the element the selector resolves to.
  async ancestors(window, signal, nativeSelector) {
    const result = await this.served('tree', window, signal, ['path', selector(nativeSelector)])
      ?? await this.command('inspect', ['-w', id(window.id), '--ancestors', '--', selector(nativeSelector)], signal);
    const entry = result.windows?.find(candidate => String(candidate.hwnd) === window.id);
    if (!entry || entry.coordinateSpace !== 'physical-screen-pixels' || !Array.isArray(entry.elements) || entry.elements.length !== 1) fail('invalid_native_response', 'Focus ancestor chain was not returned for the exact target.');
    const chain = [];
    for (let node = entry.elements[0]; node; node = node.children?.[0]) {
      if (!object(node) || chain.length > 64 || (node.children != null && (!Array.isArray(node.children) || node.children.length > 1))) fail('invalid_native_response', 'Focus ancestor chain must be a single bounded path.');
      chain.push(node);
    }
    return chain;
  }
  // Adds the focused control and its ancestors to an inspected tree that stopped above them.
  // Nodes already present (same selector, or same AutomationId, type and bounds) are reused, so
  // nothing is listed twice. Returns the target's element id, or null when nothing can be merged.
  // A scoped tree merges only the part of the chain below its scope root; focus outside the scope
  // stays unresolved.
  mergeFocusPath(state, chain) {
    if (!chain.length || chain[0].selector !== state.rootSelector) return null;
    const anchor = state.rootElementId === undefined ? 0 : chain.findIndex(node => node.selector === state.rootElementId);
    if (anchor < 0) return null;
    let next = Number.isInteger(state.nodeCount) ? state.nodeCount : state.elements.length + state.hierarchy.length;
    const anchorElement = state.elements.find(item => item.id === chain[anchor].selector);
    let parentNodeId = anchorElement?.treeNodeId ?? null, targetId = anchor === chain.length - 1 && anchorElement ? anchorElement.id : null;
    for (let index = anchor + 1; index < chain.length; index++) {
      const node = chain[index], last = index === chain.length - 1;
      const nodeBounds = [node.x, node.y, node.width, node.height].every(Number.isFinite) && node.width > 0 && node.height > 0 ? bounds(node) : null;
      const existing = node.selector ? state.elements.find(item => item.id === node.selector
        || (node.automationId && item.automationId === node.automationId && item.controlType === (node.type || 'Unknown') && nodeBounds && sameBounds(item.bounds, nodeBounds))) : null;
      if (existing) { parentNodeId = existing.treeNodeId; if (last) targetId = existing.id; continue; }
      if (!state.includeOffscreen && node.isOffscreen === true && !last) continue;
      const nodeId = `n${next++}`;
      if (!node.selector) state.hierarchy.push({ nodeId, parentNodeId, name: String(node.name || '').slice(0, 512), controlType: node.type || 'Unknown', focusPath: true });
      else {
        const item = { id: selector(node.selector), name: node.name || '', controlType: node.type || 'Unknown', enabled: node.isEnabled === true, offscreen: node.isOffscreen === true };
        if (typeof node.automationId === 'string' && node.automationId) item.automationId = node.automationId;
        if (typeof node.className === 'string' && node.className) item.className = node.className;
        if (nodeBounds) item.bounds = nodeBounds;
        item.secondaryActions = [];
        state.elements.push({ ...item, treeNodeId: nodeId, parentNodeId, focusPath: true });
        if (last) targetId = item.id;
      }
      parentNodeId = nodeId;
    }
    state.nodeCount = next;
    return targetId;
  }
  // With `state`, an unresolved focus outside the inspected depth is completed with its ancestor
  // chain and bound again. The unique-binding rule is unchanged.
  async focused(window, signal, elements, state) {
    const result = await this.served('focus', window, signal) ?? await this.command('get-focused', ['-w', window.id], signal);
    if (typeof result.hasFocus !== 'boolean') fail('invalid_native_response', 'Invalid focused-element envelope.');
    if (!result.hasFocus) return { available: true, hasFocus: false, provenance: 'winapp-get-focused' };
    const native = result.element ?? {};
    const focused = { available: true, hasFocus: true, elementId: native.selector || null, name: native.name || '', controlType: native.type || 'Unknown', provenance: 'winapp-get-focused' };
    if (!elements) return focused;
    const nativeBounds = [native.x, native.y, native.width, native.height].every(Number.isFinite) && native.width > 0 && native.height > 0 ? bounds(native) : null;
    const bind = (items, chainTarget) => {
      const candidates = items.filter(item => {
        const exactSelector = item.id === native.selector;
        const automationIdentity = native.automationId && item.automationId === native.automationId && nativeBounds && sameBounds(item.bounds, nativeBounds)
          && (!native.className || item.className === native.className);
        // The chain target is the element winapp resolved from this focus selector in this capture.
        const resolved = chainTarget !== undefined && item.id === chainTarget && nativeBounds && sameBounds(item.bounds, nativeBounds);
        const sameControl = typeof result.treeSelector === 'string' && item.id === result.treeSelector;
        return (exactSelector || automationIdentity || resolved || sameControl) && item.name === focused.name && item.controlType === focused.controlType;
      });
      // get-focused generates a transient selector while inspect can use AutomationId. Bind only a
      // unique same-control match from this capture; a shared label alone never identifies focus.
      return { ...focused, elementId: candidates.length === 1 ? candidates[0].id : null,
        binding: candidates.length === 1 ? 'observed-control' : 'unresolved', nativeSelector: native.selector || null };
    };
    const bound = bind(elements);
    if (bound.binding !== 'unresolved' || !state || !native.selector) return bound;
    let target = null;
    // A failed chain read leaves focus unresolved: observation still succeeds and keyboard input
    // still fails closed with focus_not_acquired.
    try { target = this.mergeFocusPath(state, await this.ancestors(window, signal, native.selector)); }
    catch (error) { if (signal?.aborted) throw error; }
    return target === null ? bound : { ...bind(state.elements, target), focusPath: true };
  }
  // A restored window animates from its minimized state; capture only after two equal geometry reads.
  async settledBounds(window, signal, { attempts = 15, intervalMs = 100 } = {}) {
    let previous = await this.bridge('bounds', window, signal);
    for (let attempt = 0; attempt < attempts; attempt++) {
      await new Promise(resolve => setTimeout(resolve, intervalMs));
      const next = await this.bridge('bounds', window, signal);
      if (!next.minimized && !previous.minimized && sameBounds(next.frameBounds, previous.frameBounds) && sameBounds(next.windowBounds, previous.windowBounds)) return next;
      previous = next;
    }
    fail('window_moved', 'The restored window did not settle; observe again.');
  }
  async readDocument(window, signal, elements, elementId) {
    const candidates = elements.filter(element => element.id === elementId);
    // An ID absent from this observation is usually below the observed depth or outside rootElementId.
    // The code stays stale_element for compatibility; reason and message name the fix.
    if (!candidates.length) fail('stale_element', 'documentElementId is not in the tree observed now. Raise accessibilityDepth until the control is listed, or set rootElementId to its parent control, then read again.', { reason: 'not_in_observed_tree' });
    if (candidates.length !== 1) fail('ambiguous_element', 'Document target must be a unique currently observed control.');
    const element = candidates[0], rect = element.bounds;
    const unavailable = reason => ({ available: false, reason });
    if (!/^[A-Za-z]{1,64}$/.test(element.controlType) || !rect || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(rect[key])) || rect.width <= 0 || rect.height <= 0)
      return { elementId, document: unavailable('binding_unavailable'), selection: unavailable('binding_unavailable') };
    if (typeof element.automationId !== 'string' || !element.automationId || element.automationId.length > 512
      || typeof element.className !== 'string' || element.className.length > 512) {
      // The bridge binds by AutomationId. Notepad's RichEdit document has none, so its text is read
      // through the engine's own selector instead.
      if (['Document', 'Edit'].includes(element.controlType)) return this.readDocumentValue(window, signal, element);
      return { elementId, document: unavailable('binding_unavailable'), selection: unavailable('binding_unavailable') };
    }
    const result = await this.bridge('document', window, signal,
      [element.automationId, element.controlType, element.className, ...['x', 'y', 'width', 'height'].map(key => String(rect[key]))]);
    const invalid = () => fail('invalid_native_response', 'Invalid bounded TextPattern response.');
    const text = (value, limit) => {
      if (!object(value) || typeof value.text !== 'string' || value.text.length > limit || typeof value.truncated !== 'boolean') invalid();
      return { text: value.text, truncated: value.truncated };
    };
    const read = (value, selection) => {
      if (!object(value) || typeof value.available !== 'boolean') invalid();
      if (!value.available) {
        if (!['password_or_unknown', 'text_pattern_unavailable', 'selection_unavailable'].includes(value.reason)) invalid();
        return unavailable(value.reason);
      }
      if (!selection) return { available: true, ...text(value, 4096) };
      if (!Array.isArray(value.ranges) || value.ranges.length > 4 || typeof value.truncated !== 'boolean') invalid();
      return { available: true, ranges: value.ranges.map(range => text(range, 1024)), truncated: value.truncated };
    };
    if (result.method !== 'public-uia-textpattern') invalid();
    return { elementId, provenance: result.method, document: read(result.document, false), selection: read(result.selection, true) };
  }
  // TextPattern readback by engine selector, for documents without an AutomationId. get-value falls
  // back to ValuePattern, SelectionPattern and finally the Name (a label), so it runs only after
  // get-property shows that the exact observed control answers TextPattern and is not a password
  // field. This path cannot read the selection.
  async readDocumentValue(window, signal, element) {
    const elementId = element.id, slug = selector(elementId);
    const unavailable = reason => ({ available: false, reason });
    const result = document => ({ elementId, provenance: 'winapp-textpattern-value', document, selection: unavailable('selection_unavailable') });
    const invalid = () => fail('invalid_native_response', 'Invalid document value response.');
    const read = await this.command('get-property', ['-w', id(window.id), '--', slug], signal);
    const node = read?.element, properties = read?.properties;
    if (!object(node) || !object(properties) || read.elementId !== slug) invalid();
    if (node.selector !== slug || (node.type || 'Unknown') !== element.controlType
      || ![node.x, node.y, node.width, node.height].every(Number.isFinite) || !sameBounds(bounds(node), element.bounds)) fail('stale_element', 'The document control changed after the observation.');
    if (properties.IsPassword !== 'False') return result(unavailable('password_or_unknown'));
    // Whole-document formatting is read through TextPattern; every value is "Unavailable" without it.
    const formatting = ['FontName', 'FontSize', 'FontWeight', 'ForegroundColor', 'IsItalic', 'StrikethroughStyle'];
    if (!formatting.some(name => typeof properties[name] === 'string' && properties[name] !== 'Unavailable')) return result(unavailable('text_pattern_unavailable'));
    const value = await this.command('get-value', ['-w', id(window.id), '--', slug], signal);
    if (!object(value) || value.elementId !== slug || typeof value.text !== 'string') invalid();
    let text = value.text.slice(0, 4096);
    const last = text.charCodeAt(text.length - 1);
    if (text.length < value.text.length && last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
    return result({ available: true, text, truncated: text.length < value.text.length });
  }
  async observeVisual({ window, screenshotPath, signal, related = false, relatedImagePrefix }) {
    if (typeof screenshotPath !== 'string' || !path.isAbsolute(screenshotPath) || path.extname(screenshotPath).toLowerCase() !== '.png') fail('invalid_screenshot_path', 'An absolute PNG output path is required.');
    await this.currentVisualWindow(window, { signal });
    let geometry = await this.bridge('bounds', window, signal);
    const restored = geometry.minimized === true;
    if (restored) { await this.bridge('activate', window, signal); geometry = await this.settledBounds(window, signal); }
    const frame = bounds(geometry.frameBounds), outer = bounds(geometry.windowBounds);
    const capture = await this.bridge('capture', window, signal, [screenshotPath]);
    if (capture.method !== 'public-win32-printwindow-dwm' || capture.uiaRequired !== false
      || path.resolve(capture.filePath || '') !== screenshotPath || !sameBounds(capture.bounds, frame)) fail('invalid_capture', 'Native visual capture provenance differs.');
    const png = await readPngHeader(screenshotPath); count('backendPngRead', png.length);
    const size = pngSize(png);
    if (size.width !== capture.width || size.height !== capture.height || size.width !== frame.width || size.height !== frame.height) fail('capture_mismatch', 'Native PNG dimensions differ from exact DWM frame.');
    const relatedWindows = related ? await measure('related', () => this.relatedWindows(window, signal, relatedImagePrefix)) : undefined;
    const current = await this.currentVisualWindow(window, { signal }), after = await this.bridge('bounds', window, signal);
    if (after.processCreationTime !== current.processCreationTime || after.sessionId !== current.sessionId) fail('window_identity_changed', 'Native lifetime changed after visual capture.');
    if (after.minimized || !sameBounds(after.frameBounds, frame) || !sameBounds(after.windowBounds, outer)) fail('window_moved', 'Window moved during visual observation.');
    return { window: { ...current, bounds: frame }, bounds: frame, elements: [],
      focused: { available: false, code: 'visual_only' },
      targetState: { enabled: after.enabled, minimized: after.minimized, foreground: after.foreground, provenance: 'public-win32-dwm' },
      restoredFromMinimized: restored, captureMethod: capture.method, screenshot: { path: screenshotPath, mimeType: 'image/png', ...size },
      ...(relatedWindows ? { relatedWindows } : {}) };
  }
  async observe({ window, screenshotPath, signal, depth = 8, includeScreenshot = true, documentElementId, visualOnly = false, includeOffscreen = false, rootElementId, interactiveOnly = false, related = false, relatedImagePrefix, known, awaitFocus }) {
    if (typeof related !== 'boolean' || (relatedImagePrefix !== undefined && !related)) fail('invalid_observation', 'related must be a boolean, and related images need related.');
    if (typeof includeOffscreen !== 'boolean' || typeof interactiveOnly !== 'boolean') fail('invalid_observation', 'includeOffscreen and interactiveOnly must be booleans.');
    if (rootElementId !== undefined && (visualOnly || selector(rootElementId) !== rootElementId)) fail('invalid_observation', 'rootElementId needs an accessibility tree.');
    if (typeof visualOnly !== 'boolean' || (visualOnly && (!includeScreenshot || documentElementId !== undefined))) fail('invalid_observation', 'Visual-only capture cannot include document reads or omit PNG.');
    if (visualOnly) return this.observeVisual({ window, screenshotPath, signal, related, relatedImagePrefix });
    if (typeof includeScreenshot !== 'boolean') fail('invalid_observation', 'includeScreenshot must be a boolean.');
    if (documentElementId !== undefined && (includeScreenshot || selector(documentElementId) !== documentElementId)) fail('invalid_document_request', 'Document reads require accessibility-only observation.');
    if (includeScreenshot && (typeof screenshotPath !== 'string' || !path.isAbsolute(screenshotPath) || path.extname(screenshotPath).toLowerCase() !== '.png')) fail('invalid_screenshot_path', 'An absolute PNG output path is required.');
    if (!includeScreenshot && screenshotPath !== undefined) fail('invalid_screenshot_path', 'A screenshot path is not allowed when capture is omitted.');
    // The controller has just run the guard, so the opening bounds receipt re-proves a pinned identity.
    // An unpinned window is checked by name before its geometry is read.
    const pinned = window.processCreationTime !== undefined;
    if (!pinned) await measure('identity', () => this.identity(window, signal));
    let geometry = await measure('geometry', () => this.bridge('bounds', window, signal));
    if (pinned) await measure('identity', () => this.identity(window, signal, geometry));
    const restored = geometry.minimized === true;
    if (restored) {
      await measure('restore', () => this.bridge('activate', window, signal));
      geometry = await measure('settle', () => this.settledBounds(window, signal));
    }
    // Between two steps of one call, when the next one is a key or text, the control list is only needed
    // to name the focused control. The list the caller already has serves for that; everything else here
    // is read fresh. When the next one is a click, the control it is aimed at is read again as well.
    // Whatever does not fit that list exactly gets the whole read below.
    const reused = known && !restored && rootElementId === undefined ? await measure('uia', () => this.knownState(window, signal, known)) : null;
    const state = reused ?? await measure('uia', () => this.inspect(window, signal, depth, { includeOffscreen, rootElementId, interactiveOnly, awaitPage: true }));
    geometry = await measure('geometry', () => this.bridge('bounds', window, signal));
    const captured = captureBounds(bounds(geometry.frameBounds), state.bounds);
    await measure('identity', () => this.identity(window, signal, geometry));
    // DWM exposes the exact source origin of the picture. One with other bounds is rejected by the exact
    // dimension check below.
    let size;
    if (includeScreenshot) {
      const shoot = () => measure('capture', async () => {
        const served = await this.served('capture', window, signal, [screenshotPath]);
        if (served) { count('captureRequests'); return { ...served, processId: served.pid }; }
        return this.command('screenshot', ['-w', window.id, '--output', screenshotPath, '--', state.rootSelector], signal);
      });
      let screenshot;
      // winapp's GetDIBits fails now and then on a window that captures fine a moment later. A read-only
      // capture is repeated once; the checks around it still bracket the picture that is used.
      try { screenshot = await shoot(); }
      catch (error) {
        if (signal?.aborted || error.code !== 'internal_error' || !/GetDIBits/.test(error.message)) throw error;
        screenshot = await shoot();
      }
      if (String(screenshot.hwnd) !== window.id || screenshot.processId !== window.pid || path.resolve(screenshot.filePath || '') !== path.resolve(screenshotPath) || screenshot.windows?.length > 1) fail('invalid_screenshot', 'Screenshot provenance does not match the selected window.');
      const png = await measure('backendPngRead', () => readPngHeader(screenshotPath));
      count('backendPngRead', png.length);
      size = measure('pngHeader', () => pngSize(png));
      if (size.width !== screenshot.width || size.height !== screenshot.height) fail('invalid_screenshot', 'PNG dimensions disagree with native capture metadata.');
      if (size.width !== captured.width || size.height !== captured.height) fail('coordinate_space', 'PNG dimensions do not match exact DWM capture bounds. No scaling is assumed.');
    }
    // Read next to the capture: popups are transient. The identity and geometry checks below still bracket it.
    const relatedWindows = related ? await measure('related', () => this.relatedWindows(window, signal, relatedImagePrefix)) : undefined;
    const documentRead = documentElementId === undefined ? undefined
      : await measure('document', () => this.readDocument(window, signal, state.elements, documentElementId));
    const current = await measure('identity', () => this.identity(window, signal));
    const after = await measure('uia', async () => await this.served('root', window, signal) ?? this.inspect(window, signal, 1));
    const afterGeometry = await measure('geometry', () => this.bridge('bounds', window, signal));
    if (!sameBounds(state.bounds, after.bounds) || !sameBounds(bounds(geometry.frameBounds), bounds(afterGeometry.frameBounds)) || !sameBounds(bounds(geometry.windowBounds), bounds(afterGeometry.windowBounds))) fail('window_moved', 'Window moved during observation; request a fresh observation.');
    let focused;
    const readFocus = () => measure('focus', () => this.focused(window, signal, state.elements, reused ? undefined : state));
    try {
      focused = await readFocus();
      // The field that was just clicked may get the focus late. Only the look waits: the typing step
      // still checks the focus itself, and when it never arrives the look says where it is instead.
      for (const end = performance.now() + FOCUS_WAIT_MS; awaitFocus !== undefined && focused.elementId !== awaitFocus && performance.now() < end;) {
        await new Promise(resolve => setTimeout(resolve, FOCUS_POLL_MS)); signal?.throwIfAborted();
        focused = await readFocus();
      }
    }
    catch (error) { if (signal?.aborted) throw error; focused = { available: false, code: error.code || 'focus_query_failed' }; }
    if (reused && (known.focusOnChosen || known.focusFollows) && focused.hasFocus && !focused.elementId) {
      const chosen = await measure('focus', () => this.focusedItem(window, signal));
      // A key can also open an editor or a dialog in the window. Only a neighbour of the same kind is named this way.
      const last = known.elements?.find(item => item.id === known.focused?.elementId), kin = known.focusOnChosen || last && chosen?.controlType === last.controlType && chosen.className === last.className;
      if (chosen && kin && !state.elements.some(item => item.id === chosen.id)) {
        // One control at a time is named from the focus alone: the bridge can only read that one again.
        const elements = [...state.elements.filter(item => item.id !== known.focusAdded), chosen], again = await measure('focus', () => this.focused(window, signal, elements));
        if (again.elementId === chosen.id) { state.elements = elements; state.focusAdded = chosen.id; focused = again; }
      }
    }
    if (reused && !focused.elementId && known.aim === undefined) return this.observe({ window, screenshotPath, signal, depth, includeScreenshot, documentElementId, visualOnly, includeOffscreen, rootElementId, interactiveOnly, related, relatedImagePrefix });
    if (window.processCreationTime !== undefined && afterGeometry.processCreationTime !== window.processCreationTime) fail('window_identity_changed', 'The selected process was replaced.');
    return { ...state, ...(documentRead ? { documentRead } : {}), window: { ...current, bounds: captured }, bounds: captured, uiaBounds: state.bounds, nativeWindowBounds: bounds(geometry.windowBounds), frameBounds: bounds(geometry.frameBounds), ...(Number.isInteger(afterGeometry.dpi) && afterGeometry.dpi > 0 ? { dpi: afterGeometry.dpi } : {}), ...(typeof afterGeometry.dpiAwareness === 'string' ? { dpiAwareness: afterGeometry.dpiAwareness } : {}), focused,
      targetState: { enabled: afterGeometry.enabled, minimized: afterGeometry.minimized, foreground: afterGeometry.foreground, ownerWindowId: afterGeometry.ownerWindowId ?? null, provenance: 'public-win32-dwm' },
      restoredFromMinimized: restored, ...(includeScreenshot ? { captureMethod: 'window-capture-dwm-bounds', actionCoordinateSpace: 'window-local-pixels', screenshot: { path: screenshotPath, mimeType: 'image/png', ...size } } : {}),
      ...(relatedWindows ? { relatedWindows } : {}) };
  }
  // The control list of an earlier observation under the window's root as it is now, or null when the
  // root moved, changed its class, or can be a confirmation box, which is judged on the whole tree.
  async knownState(window, signal, known) {
    if (known.rootElementId !== undefined || !known.uiaBounds || typeof known.rootClassName !== 'string') return null;
    const { aim } = known, old = known.elements?.filter(item => item.id === aim) ?? [];
    // A click can start a page load; only the whole read waits for the new page.
    if (aim !== undefined && (old.length !== 1 || BROWSER.test(known.rootClassName) || known.elements.some(item => item.controlType === 'Document'))) return null;
    const root = await this.served('root', window, signal, aim === undefined ? [] : [aim]);
    if (!root || root.className !== known.rootClassName || mayConfirm(window, root.className) || !sameBounds(bounds(root.bounds), known.uiaBounds)) return null;
    const { screenshot, captureMethod, actionCoordinateSpace, documentRead, relatedWindows, focused, focusOnChosen, focusFollows, aim: aimed, ...state } = known;
    if (aim !== undefined) {
      const now = object(root.element) && root.element.selector === aim ? elementItem(root.element) : null;
      if (!now || now.name !== old[0].name || now.controlType !== old[0].controlType || now.offscreen || !now.bounds) return null;
      // Its place and state are the current ones: the click goes to where the control is now.
      state.elements = known.elements.map(item => item === old[0] ? { ...item, ...now } : item);
    }
    // What the fields held then may have been typed over since.
    state.elements = state.elements?.map(({ value, ...item }) => item);
    return { ...state, bounds: bounds(root.bounds), elementsReused: true };
  }
  // Any rejection before the requested primary mutation begins is provably not dispatched. Once it
  // may have begun, the outcome stays unknown even if an error code was raised before input.
  async act(request) {
    const progress = { primary: false, preparation: [] };
    try { return await this.dispatch(request, progress); }
    catch (error) {
      const failure = error instanceof BackendError ? error : new BackendError(error?.code || 'backend_error', String(error?.message || 'Native action failed.'), error?.details ?? {});
      const provenNativeRejection = (failure.details?.nativeSupervision === true || failure.details?.refusedBeforeSend === true) && failure.details?.outcome === 'not_dispatched';
      failure.details = { ...failure.details, outcome: progress.primary && !provenNativeRejection ? 'unknown' : 'not_dispatched', preparation: progress.preparation };
      throw failure;
    }
  }
  async dispatch({ window, observation, action, signal }, progress) {
    if (this.inputRecoveryRequired) fail('input_recovery_required', 'Input is quarantined after incomplete mouse recovery. Check the owned input process and button state before restarting TRACE.', { outcome: 'not_dispatched', cause: this.inputRecoveryRequired });
    if (!object(observation) || !sameBounds(bounds(observation.bounds), bounds(observation.window?.bounds)) || observation.window.id !== window.id || observation.window.pid !== window.pid) fail('invalid_observation', 'Action requires an observation of this exact window.');
    action = parseAction(action);
    const pointerClick = action.type === 'click' && ((action.button ?? 'left') !== 'left' || (action.count ?? 1) !== 1 || action.modifiers !== undefined) || action.type === 'hover';
    const gesture = [...(action.modifiers ?? []), action.button ?? 'left'].join('+');
    const pointWheel = action.type === 'scroll' && action.placement === 'point';
    if (['accessibility_action', 'select_text', 'find_item'].includes(action.type) && !this.supervisor?.ready) fail('supervision_required', 'Named UIA actions require native supervision.', { outcome: 'not_dispatched' });
    if ((pointerClick || pointWheel || (action.type === 'drag' && (gesture !== 'left' || action.path))) && !this.supervisor?.ready) fail('supervision_required', 'Extended pointer input requires declared-input native supervision.', { outcome: 'not_dispatched' });
    // The controller has just run the guard; the bounds receipt after this read re-proves identity.
    // Reinspect at the server-retained depth and scope so deeply or narrowly observed controls remain targetable.
    const fresh = await this.targeted(window, signal, observation, action) ?? await this.inspect(window, signal, observation.depth ?? 8, { includeOffscreen: observation.includeOffscreen === true,
      ...(observation.rootElementId !== undefined ? { rootElementId: observation.rootElementId } : {}), interactiveOnly: observation.interactiveOnly === true });
    const geometry = await this.bridge('bounds', window, signal);
    await this.identity(window, signal, geometry);
    if (geometry.enabled === false) fail('window_blocked', 'The selected window is disabled. Select its enabled dialog explicitly before input.', { outcome: 'not_dispatched' });
    const captured = captureBounds(bounds(geometry.frameBounds), fresh.bounds);
    if (geometry.minimized || !sameBounds(observation.uiaBounds, fresh.bounds) || !sameBounds(observation.frameBounds, geometry.frameBounds) || !sameBounds(observation.nativeWindowBounds, geometry.windowBounds) || !sameBounds(observation.bounds, captured)) fail('window_moved', 'Window moved or resized since observation. Observe again.');
    const choose = elementId => {
      const old = observation.elements?.find(element => element.id === elementId);
      const now = fresh.elements.find(element => element.id === elementId);
      if (!old || !now || !now.enabled || old.enabled !== now.enabled || old.name !== now.name || old.controlType !== now.controlType || (old.bounds && (!now.bounds || !sameBounds(old.bounds, now.bounds)))) fail('stale_element', 'Element changed since observation. Observe again.');
      return selector(elementId);
    };
    // Screen points where winapp will press or wheel; checked against the window's own popups before dispatch.
    let verb, positional = [], options = [], transport, pointerArgs, keyArgs, hitPoints = [];
    // With a ready native session the resident bridge sends the input itself; without one winapp does.
    const resident = this.supervisor?.ready === true;
    const center = rect => ({ x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2) });
    const screen = (x, y) => ({ x: captured.x + x, y: captured.y + y });
    switch (action.type) {
      case 'activate': {
        // Activation is the primary mutation of an activate action.
        progress.primary = true;
        const activated = await this.bridge('activate', window, signal);
        if (activated.enabled === false) fail('window_blocked', 'The selected window became disabled during activation.');
        if (!activated.foreground) fail('foreground_not_target', 'Windows did not activate the selected window.');
        return { performed: true, type: action.type, engine: 'public-win32-dwm', version: 1, native: activated };
      }
      case 'click': case 'hover':
        if (pointerClick) {
          let x = action.x, y = action.y;
          if (action.elementId) {
            choose(action.elementId);
            const rect = fresh.elements.find(item => item.id === action.elementId)?.bounds;
            if (!rect) fail('unsupported_action', 'An extended element click needs current physical bounds.');
            x = Math.floor(rect.x + rect.width / 2) - captured.x; y = Math.floor(rect.y + rect.height / 2) - captured.y;
          }
          pointerArgs = [...point(x, y, captured).split(','), ...(action.type === 'hover' ? ['none', '0'] : [gesture, String(action.count ?? 1)])];
          verb = 'click'; transport = 'supervised-public-win32'; break;
        }
        if (action.elementId) {
          verb = 'click'; positional = [choose(action.elementId)];
          const rect = fresh.elements.find(item => item.id === action.elementId)?.bounds;
          if (rect) hitPoints = [center(rect)];
          if (resident && rect) pointerArgs = [String(hitPoints[0].x), String(hitPoints[0].y), 'left', '1'];
        }
        else {
          const p = point(action.x, action.y, captured); hitPoints = [screen(action.x, action.y)];
          // The public drag command documents same-point, zero-hold button down/up gestures.
          verb = 'drag'; positional = [p, p]; options = ['--hold-ms', '0']; transport = 'same-point-button-down-up';
          if (resident) { verb = 'click'; pointerArgs = [...p.split(','), 'left', '1']; }
        }
        if (pointerArgs) transport = 'supervised-public-win32';
        break;
      case 'type_text':
        assertNotConfirmation(window, fresh);
        if (action.expectedFocusElementId !== undefined) {
          if (observation.focused?.available !== true || observation.focused.hasFocus !== true
            || observation.focused.elementId !== action.expectedFocusElementId) {
            fail('focus_changed', 'Expected typing focus differs from the observed bound control.', { outcome: 'not_dispatched' });
          }
          choose(action.expectedFocusElementId);
        }
        verb = 'send-keys'; positional = [action.text]; options = ['--via', 'send-input', '--verbatim']; keyArgs = ['text', action.text]; break;
      case 'press_key': {
        const key = normalizeKey(action.key);
        if (!CONFIRMATION_KEYS.has(key.toLowerCase())) assertNotConfirmation(window, fresh);
        verb = 'send-keys'; positional = [key]; options = ['--via', 'send-input']; keyArgs = ['chord', key.toLowerCase()]; break;
      }
      case 'drag': verb = 'drag'; positional = [point(action.fromX, action.fromY, captured), point(action.toX, action.toY, captured)];
        hitPoints = [screen(action.fromX, action.fromY), ...(action.path ?? []).map(({ x, y }) => screen(x, y)), screen(action.toX, action.toY)];
        if (resident) { pointerArgs = [...positional.flatMap(item => item.split(',')), ...(gesture === 'left' && !action.path ? [] : [gesture]), ...(action.path ? [action.path.map(({ x, y }) => point(x, y, captured)).join(';')] : [])]; transport = 'supervised-public-win32'; } break;
      case 'scroll': {
        if (pointWheel) {
          pointerArgs = [...point(action.x, action.y, captured).split(','), String(action.deltaX), String(action.deltaY)];
          verb = 'wheel'; transport = 'supervised-public-win32'; break;
        }
        point(action.x, action.y, captured);
        const physicalX = captured.x + action.x, physicalY = captured.y + action.y;
        const candidates = fresh.elements.filter(element => element.enabled && !element.offscreen && element.bounds && physicalX >= element.bounds.x && physicalY >= element.bounds.y && physicalX < element.bounds.x + element.bounds.width && physicalY < element.bounds.y + element.bounds.height).sort((a, b) => a.bounds.width * a.bounds.height - b.bounds.width * b.bounds.height);
        if (!candidates.length) fail('unsupported_action', 'No observed element is available under the wheel position.');
        verb = 'scroll'; positional = [choose(candidates[0].id)]; options = ['--wheel', String(-action.deltaY / 120)]; transport = 'wheel-at-element-center';
        hitPoints = [center(candidates[0].bounds)];
        if (resident) { verb = 'wheel'; pointerArgs = [String(hitPoints[0].x), String(hitPoints[0].y), '0', String(action.deltaY)]; } break;
      }
      case 'invoke': verb = 'invoke'; positional = [choose(action.elementId)]; break;
      case 'accessibility_action': {
        const old = observation.elements.filter(item => item.id === action.elementId), current = fresh.elements.filter(item => item.id === action.elementId);
        if (old.length !== 1 || current.length !== 1 || !offersAction(old[0], action.action) || !offersAction(current[0], action.action) || old[0].automationId !== current[0].automationId
          || old[0].className !== current[0].className) fail('stale_element', 'Named action or exact control binding changed. Observe again.');
        if (action.action === 'toggle' && old[0].toggleState !== current[0].toggleState) fail('stale_element', 'Toggle state changed since observation. Observe again.');
        positional = [choose(action.elementId)]; transport = 'exact-uia-pattern';
        verb = NAMED_VERBS[action.action] ?? 'invoke'; options = ['--action', action.action];
        break;
      }
      case 'select_text': {
        const old = observation.elements.filter(item => item.id === action.elementId), current = fresh.elements.filter(item => item.id === action.elementId);
        if (old.length !== 1 || current.length !== 1 || old[0].automationId !== current[0].automationId || old[0].className !== current[0].className) fail('stale_element', 'The control holding the text changed. Observe again.');
        positional = [choose(action.elementId)]; transport = 'exact-uia-pattern'; verb = 'selecttext'; break;
      }
      case 'find_item': {
        const old = observation.elements.filter(item => item.id === action.elementId), current = fresh.elements.filter(item => item.id === action.elementId);
        if (old.length !== 1 || current.length !== 1 || old[0].automationId !== current[0].automationId || old[0].className !== current[0].className) fail('stale_element', 'The list changed. Observe again.');
        positional = [choose(action.elementId)]; transport = 'exact-uia-pattern'; verb = 'finditem'; break;
      }
      case 'set_value': {
        positional = [choose(action.elementId), action.value];
        if (await this.fileDialogNameBox(window, signal, fresh.elements.find(element => element.id === action.elementId)))
          fail('unsupported_action', 'The file dialog ignores a File name value set through UI Automation and would save under its previous name. In one call: accessibility_action focus on this box, then ctrl+a and type_text.', { outcome: 'not_dispatched' });
        verb = 'set-value'; break;
      }
      default: fail('unsupported_action', `Unsupported action type: ${action.type}.`);
    }
    // Recheck PID immediately before launching the mutating native command. The CLI also pins the
    // HWND/PID during its native foreground/input operation; the discovery check alone is not relied on.
    await this.identity(window, signal);
    if (verb !== 'set-value') {
      // Preparatory activation changes the foreground but is not the requested input. A window the bridge
      // has just seen in front needs none: its input verbs check the foreground again before sending.
      const step = { step: 'activation', status: 'started' };
      progress.preparation.push(step);
      const activated = resident && geometry.foreground === true && (pointerArgs || keyArgs) ? geometry : await this.bridge('activate', window, signal);
      step.status = activated.foreground ? 'foreground' : 'not_foreground';
      if (activated.enabled === false) fail('window_blocked', 'The selected window became disabled before input.', { outcome: 'not_dispatched' });
    }
    else {
      // UIA values skip foreground activation; recheck the native owner immediately before dispatch.
      const ready = await this.bridge('bounds', window, signal);
      if (ready.enabled === false) fail('window_blocked', 'The selected window became disabled before its value operation.', { outcome: 'not_dispatched' });
    }
    // R21: activation leaves an open menu or tooltip in place, and winapp presses at screen points
    // without an occlusion check, so a popup of this window over a point would take the input.
    if (hitPoints.length) {
      const named = elements => action.type === 'click' && action.elementId !== undefined ? elements?.find(element => element.id === action.elementId) : null;
      // The fresh read may hold this one control only; the list around it is in the look it came from.
      const row = named(fresh.elements), seenRow = named(observation.elements);
      const popup = await this.assertNoOwnPopup(window, signal, hitPoints, row, seenRow && observation.elements.find(element => element.treeNodeId === seenRow.parentNodeId && element.controlType === 'List'),
        row?.controlType === 'MenuItem' ? menuSiblings(observation.elements, row.id) : null, observation.elements);
      if (popup && pointerArgs) pointerArgs.push(`in:${popup}`);
    }
    // Typed text is checked against the focused control's text (D1: SendInput reported success while
    // Notepad dropped the second 16-character chunk). Enter and Tab may submit or move focus, so text
    // holding them is not checked.
    const checkText = action.type === 'type_text' && !/[\r\n\t]/.test(action.text);
    let typedTarget, textBefore, menuEscape = false;
    if (action.type === 'type_text' || action.type === 'press_key') {
      // The text is read before focus is verified, so focus cannot move unchecked between the read
      // and input: the observed focus must match the verified one. Without an observed focus, the
      // focus is verified again after the read.
      const expected = observation.focused?.hasFocus ? observation.focused.elementId : undefined;
      if (checkText && expected) textBefore = await this.typedText(window, signal, fresh.elements, expected);
      let focused = await this.focused(window, signal, fresh.elements, fresh.targeted ? undefined : fresh);
      if (fresh.targeted && focused.hasFocus && !focused.elementId) {
        // The focus is elsewhere than observed: name it from the whole tree, as before.
        const whole = await this.inspect(window, signal, observation.depth ?? 8, { includeOffscreen: observation.includeOffscreen === true, interactiveOnly: observation.interactiveOnly === true });
        focused = await this.focused(window, signal, whole.elements, whole);
      }
      // An open WinUI menu holds the focus in its own popup window, so the target has none, or none on a control (Store apps). Escape is
      // the key that closes it, and it is sent only while a menu the caller has seen is still there.
      menuEscape = !focused.elementId && await this.closesSeenMenu(window, signal, observation, action);
      if (!focused.hasFocus && !menuEscape) fail('focus_not_acquired', 'Keyboard focus could not be verified inside the exact selected window.');
      if (observation.focused?.hasFocus && observation.focused.elementId !== focused.elementId) fail('focus_changed', 'Focused control changed since observation. Observe again.');
      if (!focused.elementId && !menuEscape) fail('focus_not_acquired', 'Keyboard focus could not be bound to an observed control inside the exact selected window.');
      if (action.expectedFocusElementId !== undefined && focused.elementId !== action.expectedFocusElementId) {
        fail('focus_changed', 'Activation did not preserve the intended typing control.', { outcome: 'not_dispatched' });
      }
      typedTarget = focused.elementId;
      if (checkText && !expected) {
        textBefore = await this.typedText(window, signal, fresh.elements, typedTarget);
        const again = await this.focused(window, signal, fresh.elements, fresh);
        if (!again.hasFocus || again.elementId !== typedTarget) fail('focus_changed', 'Focus moved while the control text was read. Observe again.', { outcome: 'not_dispatched' });
      }
    }
    progress.primary = true;
    let result, invokedByBridge = false, typedByBridge = false;
    try {
      const target = action.type === 'invoke' || action.type === 'set_value' || Object.hasOwn(ELEMENT_VERBS, verb) ? fresh.elements.find(element => element.id === action.elementId) : null;
      if (target && target.name.length <= 1024 && !target.name.includes('\0')) {
        result = verb !== 'set-value' ? await this.served(verb, window, signal, [target.id, target.controlType, target.name, ...(verb === 'selecttext' ? [action.text, String(action.occurrence ?? 0)] : verb === 'finditem' ? [action.name, action.select ? 'select' : 'show'] : [])])
          : await this.served('value', window, signal, [target.id, target.controlType, target.name, action.value]);
        if (action.type === 'set_value' && result && (result.performed !== true || result.operation !== 'value')) fail('invalid_native_response', 'Value receipt did not confirm the write.', { outcome: 'unknown' });
      }
      if (Object.hasOwn(ELEMENT_VERBS, verb) && !result) fail('unsupported_action', ELEMENT_VERBS[verb], { outcome: 'not_dispatched', refusedBeforeSend: true });
      if (Object.hasOwn(ELEMENT_VERBS, verb) && (result.performed !== true || result.operation !== verb)) fail('invalid_native_response', `The receipt did not confirm ${verb}.`, { outcome: 'unknown' });
      invokedByBridge = Boolean(result);
      if (keyArgs) { result = await this.served('keys', window, signal, keyArgs); typedByBridge = Boolean(result); }
      // The engine would bring the window to the front by itself; only the bridge refuses when it is not.
      if (menuEscape && !typedByBridge) fail('foreground_not_target', 'Escape for the open menu was not sent: the exact window is not in front.', { outcome: 'not_dispatched', refusedBeforeSend: true });
      result ??= pointerArgs ? await this.bridge(verb, window, signal, pointerArgs)
        : await this.command(verb, ['-w', window.id, ...options, '--', ...positional], signal);
    } catch (error) {
      // winapp 0.7.1 refuses system-reserved combos (alt+f4, win+<key>, ctrl+alt+del) during
      // argument checks and exits before sending any input (UiSendKeysCommand), so nothing was sent.
      if (verb === 'send-keys' && error.code === 'invalid_arguments' && /^Refusing to synthesize /.test(error.message)) {
        error.details = { ...error.details, outcome: 'not_dispatched', refusedBeforeSend: true };
      }
      if ((pointerArgs || Object.hasOwn(ELEMENT_VERBS, verb) || error?.code === 'page_not_told') && error instanceof BackendError && REFUSED_BEFORE_POINTER.has(error.code)) error.details = { ...error.details, outcome: 'not_dispatched', refusedBeforeSend: true };
      throw error;
    }
    if (typedByBridge && (result.performed !== true || result.operation !== 'keys')) fail('invalid_native_response', 'Key receipt did not confirm the complete sequence.', { outcome: 'unknown' });
    const keyEvents = 2 * (action.modifiers?.length ?? 0);
    const expectedEvents = action.type === 'hover' ? 4 : verb === 'drag' ? 3 + keyEvents + (action.path ? (action.path.length + 1) * Math.max(4, Math.ceil(20 / (action.path.length + 1))) : 20) : action.type === 'scroll' && !pointWheel ? 1 : pointWheel ? Number(action.deltaX !== 0) + Number(action.deltaY !== 0) : 2 * (action.count ?? 1) + keyEvents;
    if (pointerArgs && (result.performed !== true || result.operation !== verb || result.inputEvents !== expectedEvents)) {
      fail('invalid_native_response', 'Pointer receipt did not confirm the complete sequence.', { outcome: 'unknown' });
    }
    if (action.elementId !== undefined && !pointerClick && ['click', 'invoke'].includes(action.type)) this.linkFollowed(window, action.elementId);
    if (action.type === 'hover') await this.hoverRest(window, action.ms ?? HOVER_REST_MS, signal);
    if (result.hwnd !== undefined && String(result.hwnd) !== window.id) fail('window_identity_changed', 'Native action receipt targets another window.', { outcome: 'unknown' });
    const textDelivery = action.type !== 'type_text' ? undefined
      : !checkText ? { status: 'not_checked', reason: 'control_characters' }
      : typeof textBefore !== 'string' ? { status: 'not_checked', reason: 'text_unreadable' }
      : await this.textDelivery(window, signal, fresh.elements, typedTarget, textBefore, action.text);
    // A shortfall (status missing) is returned, not thrown: the controller still refreshes the
    // observation, then reports the act as unknown with text_not_delivered.
    return { performed: true, type: action.type, engine: pointerArgs || typedByBridge ? 'public-win32-sendinput' : invokedByBridge ? 'public-uia' : 'winapp', version: pointerArgs || invokedByBridge || typedByBridge ? 1 : pin.version, ...(transport ? { transport } : {}), preparation: progress.preparation, native: result,
      ...(textDelivery ? { textDelivery } : {}), ...(verb === 'finditem' && result.item ? { item: Object.fromEntries(Object.entries(result.item).filter(([, value]) => value !== null)) } : {}),
      ...(verb === 'select' || verb === 'finditem' && action.select ? { keysReach: result.keysReach ?? 'unknown' } : {}) };
  }
  // The focused control's text, or undefined when it cannot be read exactly (no TextPattern, a
  // password field, truncated at the read bound, or a control that changed).
  async typedText(window, signal, elements, elementId) {
    try {
      const read = await this.readDocument(window, signal, elements, elementId);
      return read.document?.available && !read.document.truncated ? read.document.text.replace(/\r\n?/g, '\n') : undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
  }
  // SendInput returns before the target has processed its queue, so the text is polled briefly.
  // Polling stops at once when the text cannot be read: it will not become readable.
  async textDelivery(window, signal, elements, elementId, before, text, { timeoutMs = 1500, intervalMs = 100 } = {}) {
    const started = Date.now();
    let after, pause = 10;
    for (;;) {
      after = await this.typedText(window, signal, elements, elementId);
      if (typeof after !== 'string') return { status: 'not_checked', reason: 'text_unreadable' };
      if (after !== before && deliveredPrefix(before, after, text) === text.length) return { status: 'verified' };
      if (Date.now() - started >= timeoutMs) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, pause)));
      pause *= 2;
      signal?.throwIfAborted();
    }
    // Unchanged text that already holds the typed text cannot tell delivery over an identical
    // selection from a drop. Otherwise unchanged text means nothing arrived.
    if (after === before) return deliveredPrefix(before, after, text) === text.length
      ? { status: 'not_checked', reason: 'text_unchanged' } : { status: 'missing', prefixFound: 0, unchanged: true };
    return { status: 'missing', prefixFound: Math.max(0, deliveredPrefix(before, after, text)) };
  }
  async close() {
    if (this.supervisor?.child && this.supervisor.owner) await this.supervisor.release(this.supervisor.owner);
  }
}

module.exports = { WinappBackend, deliveredPrefix, BackendError, DEFAULT_BINARY, DEFAULT_BRIDGE, pin, runProcess, parseJson, pngSize, readPngHeader, verifyFiles, verifyBridgeFiles, bridgeSourceHashes };
