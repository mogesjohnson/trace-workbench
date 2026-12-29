'use strict';
// Which Start menu entry a launch name means. The rules follow Moo (freefall-win start.rs, choose and
// near): only an exact name starts, two different programs of one name are refused, and terminals,
// Claude and uninstallers never start. A near name is offered in the error and never opened.
const path = require('node:path');
const fail = (code, message) => Object.assign(new Error(message), { code });
const plain = value => String(value ?? '').trim().toLowerCase().replace(/\.exe$/, '');
const KEPT_OUT = new Set(['windowsterminal', 'wt', 'openconsole', 'conhost', 'cmd', 'powershell', 'powershell_ise', 'pwsh', 'claude', 'wsl', 'mintty', 'bash', 'git-bash', 'git-cmd']);
const REASONS = {
  arguments: 'This Start menu entry starts its program with arguments, which launch does not pass on.',
  administrator: 'Task Manager runs as administrator: its window takes no input from here and stops all other work while it is in front. It was not started.',
  console: 'This Start menu entry is a console program and would open in a terminal.',
  other: 'This Start menu entry is no local program (a document, a web address or a system page).',
};
// Explorer.exe also shows a page such as Control Panel; that file name means File Explorer alone.
const fileName = entry => entry.page ? '' : plain(path.win32.basename(entry.executable ?? ''));
function keptOut(entry) {
  const name = plain(entry.name), target = `${name} ${fileName(entry)} ${String(entry.aumid ?? '').toLowerCase()}`;
  if (name.startsWith('uninstall') || /(^|\s)unins/.test(target)) return 'uninstaller';
  return KEPT_OUT.has(fileName(entry)) || KEPT_OUT.has(name) || name === 'command prompt' || /terminal|powershell|claude/.test(target) ? 'terminal' : null;
}
// Names in which every wanted word begins a word, or the reverse; the shortest first.
function near(entries, wanted) {
  const words = value => plain(value).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const want = words(wanted), covers = (few, many) => few.length > 0 && few.every(word => many.some(other => other.startsWith(word)));
  const hits = entries.filter(entry => !keptOut(entry) && entry.name.length <= 60)
    .filter(entry => covers(want, words(entry.name)) || covers(words(entry.name), want)).map(entry => entry.name.trim());
  return [...new Set(hits)].sort((a, b) => a.length - b.length || a.localeCompare(b)).slice(0, 5);
}
function chooseStartMenu(listed, wanted, { unverified = false } = {}) {
  const others = listed.others ?? [], entries = [...listed.applications, ...others];
  // A shown name goes before a file name: "msinfo32" is only asked of the files when no entry is called so.
  const shown = entries.filter(entry => plain(entry.name) === wanted);
  const hits = shown.length ? shown : listed.applications.filter(entry => fileName(entry) === wanted);
  if (!hits.length) {
    const offered = near([...(listed.names ?? []), ...others.filter(entry => entry.kind === 'store')], wanted);
    throw fail('unknown_application', unverified || listed.skipped
      ? 'This app is registered, but its EXE cannot be verified (packaged apps under WindowsApps may be unreadable).'
      : `No App Paths registration or Start menu entry has exactly this name.${offered.length ? ` Near names: ${offered.join(' | ')}.` : ''}`);
  }
  const blocked = hits.map(keptOut).find(Boolean);
  if (blocked === 'terminal') throw fail('protected_window', 'That app is a terminal or Claude; it is not started by name.');
  if (blocked) throw fail('application_unsupported', 'That entry is an uninstaller and is not started.');
  const usable = hits.filter(entry => entry.appId || entry.kind === 'store');
  if (!usable.length) throw fail('application_unsupported', REASONS[hits[0].kind] ?? REASONS.other);
  if (new Set(hits.map(entry => entry.appId ?? entry.aumid ?? entry.kind)).size > 1) throw fail('ambiguous_application', 'Different Start menu entries have this name.');
  return usable[0];
}
module.exports = { chooseStartMenu, keptOut };
