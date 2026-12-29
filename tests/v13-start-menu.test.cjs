'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { chooseStartMenu } = require('../src/computer/start-menu.cjs');
const app = (name, file, appId = file) => ({ appId, name, executable: `C:\\Synthetic\\${file}` });
const listed = (applications, others = []) => ({ applications, others, names: applications, skipped: 0 });
const code = (list, wanted) => { try { chooseStartMenu(list, wanted); return null; } catch (error) { return error.code; } };

test('a Start menu entry is chosen by its shown name first, then by its file name', () => {
  const list = listed([app('System Information', 'msinfo32.exe'), app('Notes', 'other.exe'), app('Other', 'notes.exe')]);
  assert.equal(chooseStartMenu(list, 'system information').appId, 'msinfo32.exe');
  assert.equal(chooseStartMenu(list, 'msinfo32').appId, 'msinfo32.exe');
  assert.equal(chooseStartMenu(list, 'notes').appId, 'other.exe');
});
test('Control Panel is found by its shown name, and explorer still means File Explorer alone', () => {
  const list = listed([{ ...app('Control Panel', 'explorer.exe', 'page'), page: 'control-panel' }, app('File Explorer', 'explorer.exe', 'files')]);
  assert.equal(chooseStartMenu(list, 'control panel').appId, 'page');
  assert.equal(chooseStartMenu(list, 'explorer').appId, 'files');
});
test('two different programs of one name are refused, the same program twice is not', () => {
  assert.equal(code(listed([app('Tool', 'a.exe'), app('Tool', 'b.exe')]), 'tool'), 'ambiguous_application');
  assert.equal(code(listed([app('Tool', 'a.exe'), app('Tool', 'a.exe')]), 'tool'), null);
  assert.equal(code(listed([app('Tool', 'a.exe')], [{ name: 'Tool', kind: 'arguments' }]), 'tool'), 'ambiguous_application');
});
test('terminals, Claude, uninstallers and entries that are no plain program never start', () => {
  for (const entry of [app('Windows PowerShell ISE', 'powershell_ise.exe'), app('Command Prompt', 'x.exe'), app('Git Bash', 'git-bash.exe'), app('Claude', 'claude.exe')])
    assert.equal(code(listed([entry]), entry.name.toLowerCase()), 'protected_window', entry.name);
  assert.equal(code(listed([], [{ name: 'Terminal', kind: 'store', aumid: 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App' }]), 'terminal'), 'protected_window');
  assert.equal(code(listed([app('Uninstall Tool', 'unins000.exe')]), 'uninstall tool'), 'application_unsupported');
  for (const kind of ['arguments', 'console', 'administrator', 'other']) assert.equal(code(listed([], [{ name: 'Thing', kind }]), 'thing'), 'application_unsupported');
});
test('a near name is offered and never chosen', () => {
  const list = listed([app('System Information', 'msinfo32.exe'), app('Claude Information', 'claude.exe')]);
  assert.throws(() => chooseStartMenu(list, 'system info'), error => error.code === 'unknown_application' && /Near names: System Information\./.test(error.message));
});
