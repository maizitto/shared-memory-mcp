/** Shared Studio shell: skip link, landmarks, fixed seven-item navigation, notices, help dialog. Server-rendered HTML. */
import { esc, hidden } from './http.mjs';

/** Fixed navigation. Each page module exports a matching `nav` entry; the integration test keeps them in step. */
export const NAV = Object.freeze([
  { id: 'overview', label: 'Overview', href: '/', order: 1 },
  { id: 'library', label: 'Library', href: '/library', order: 2 },
  { id: 'inbox', label: 'Inbox', href: '/inbox', order: 3 },
  { id: 'health', label: 'Health', href: '/health', order: 4 },
  { id: 'activity', label: 'Activity', href: '/activity', order: 5 },
  { id: 'context', label: 'Context', href: '/context', order: 6 },
  { id: 'settings', label: 'Settings', href: '/settings', order: 7 }
]);

const SHORTCUTS = [['g o', 'Overview'], ['g l', 'Library'], ['g i', 'Inbox'], ['g h', 'Health'], ['g a', 'Activity'], ['g c', 'Context'], ['g s', 'Settings'], ['/', 'Focus search'], ['?', 'This help']];

/** Outcome messages are chosen from this list by a code in the URL; nothing from the request is echoed. */
const NOTICES = {
  saved: () => 'Fact saved.',
  saved_unsigned: () => 'Saved, but receipt signing failed; the record is unsigned and is not a pending proposal.',
  deleted: () => 'Fact marked as deleted. Its ID can never be reused.',
  deleted_unsigned: () => 'Fact marked as deleted, but receipt signing failed; the record is unsigned and is not a pending proposal.',
  purged: () => 'Fact erased for good.',
  purged_unsigned: () => 'Fact erased for good, but purge signing failed; the purge event is unsigned.',
  approved: () => 'Proposal approved and saved.',
  approved_unsigned: () => 'Proposal approved and saved, but receipt signing failed; the record is unsigned and is not a pending proposal.',
  approved_not_written: () => 'Proposal approved but not written: the fact changed meanwhile. The assistant must propose again.',
  edited: () => 'Edited text saved.',
  rejected: () => 'Proposal rejected.',
  already_handled: () => 'That proposal was already handled.',
  bulk: n => `Saved ${n.written}, approved but not written ${n.approved_not_written}, skipped ${n.skipped}.`,
  imported: n => `${n.proposed} proposal(s) created, ${n.already_known} already known, ${n.skipped} skipped. Nothing is saved until you approve it.`,
  reindexed: n => `Reindexed ${n.indexed} fact(s).`
};
const COUNTS = { bulk: ['written', 'approved_not_written', 'skipped'], imported: ['proposed', 'already_known', 'skipped'], reindexed: ['indexed'] };

/** Build a fixed-path URL carrying an allowlisted notice code and integer counts. */
export function noticeUrl(path, code, counts = {}) {
  const params = new URLSearchParams({ notice: code });
  for (const key of COUNTS[code] ?? []) params.set(key, String(Math.max(0, Math.min(999999, Number(counts[key]) || 0))));
  return `${path}?${params}`;
}
/** URLSearchParams -> text or null. Unknown codes and non-integer counts are ignored. */
export function noticeFrom(searchParams) {
  const code = searchParams.get('notice');
  if (!code || !Object.hasOwn(NOTICES, code)) return null;
  const counts = {};
  for (const key of COUNTS[code] ?? []) {
    const raw = searchParams.get(key) ?? '';
    counts[key] = /^\d{1,6}$/.test(raw) ? Number(raw) : 0;
  }
  return NOTICES[code](counts);
}

const notice = ({ text, error }) => text ? `<p class="notice${error ? ' notice-error' : ''}" role="${error ? 'alert' : 'status'}"${error ? ' data-autofocus tabindex="-1"' : ''}>${esc(text)}</p>` : '';

export const THEMES = Object.freeze(['system', 'light', 'dark']);
export const THEME_COOKIE = 'sm_studio_theme';
/** Cookie value -> allowlisted theme, System by default. */
export const themeFromValue = value => (value === 'light' || value === 'dark' ? value : 'system');

export function renderPage({ title, section, csrf, index, heading, description, body, notice: message, error, actions = '', theme = 'system', nativeWrapper = false, sessionNotice = null, lockable = false }) {
  const currentTheme = themeFromValue(theme);
  const items = NAV.map(item => `<li><a href="${esc(item.href)}"${item.id === section ? ' aria-current="page"' : ''}>${esc(item.label)}</a></li>`).join('');
  const shortcuts = SHORTCUTS.map(([keys, text]) => `<dt>${keys.split(' ').map(k => `<kbd>${esc(k)}</kbd>`).join(' ')}</dt><dd>${esc(text)}</dd>`).join('');
  const themeOptions = THEMES.map(value => `<option value="${value}"${value === currentTheme ? ' selected' : ''}>${value === 'system' ? 'System' : value === 'light' ? 'Light' : 'Dark'}</option>`).join('');
  return `<!doctype html>
<html lang="en"${currentTheme === 'system' ? '' : ` data-theme="${currentTheme}"`}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="same-origin">
<title>${esc(title)} — Memory Studio</title>
<link rel="preload" href="/assets/fonts/InterTight-400-700-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/assets/fonts/IBMPlexMono-400-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="preload" href="/assets/fonts/IBMPlexMono-500-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/studio.css">
<script type="module" src="/assets/studio.js"></script>
</head>
<body>
<a class="skip-link" href="#main">Skip to content</a>
<header class="site-header">
  <div class="brand"><span class="brand-name">Memory Studio<i>.</i></span><span class="eyebrow">Local only · 127.0.0.1</span></div>
  <nav class="site-nav" aria-label="Main"><ul>${items}</ul></nav>
  <div class="site-actions">
    <div class="theme-picker">
      <label class="visually-hidden" for="theme-select">Theme</label>
      <span class="select-wrap"><select id="theme-select" data-theme-select>${themeOptions}</select><svg class="select-chevron" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5 7.5 10 12.5 15 7.5"/></svg></span>
    </div>
    <button type="button" class="button button-quiet button-small" data-open-help aria-haspopup="dialog">Shortcuts <kbd>?</kbd></button>
    ${lockable ? `<form method="post" action="/lock">${hidden({ csrf })}<button class="button button-outline button-small">Block signing</button></form>` : ''}
    ${nativeWrapper ? '' : `<form method="post" action="/close">${hidden({ csrf })}<button class="button button-outline button-small">Done (close server)</button></form>`}
  </div>
</header>
<main id="main" class="page" tabindex="-1">
  <header class="page-heading">
    <div>
      <span class="page-index">${esc(index)}</span>
      <h1>${esc(heading)}</h1>
      ${description ? `<p class="page-description">${description}</p>` : ''}
    </div>
    ${actions}
  </header>
  ${sessionNotice ? `<p class="notice notice-warn" role="note"><strong>Read-only session.</strong> ${esc(sessionNotice)}</p>` : ''}
  ${notice({ text: message })}${notice({ text: error, error: true })}
  ${body}
</main>
<footer class="site-footer"><p>Studio runs on this computer only. Nothing is sent to a cloud service. Text shown here comes from facts, assistants and files and is displayed as data, never as instructions.</p></footer>
<p id="live-status" class="visually-hidden" role="status" aria-live="polite"></p>
<dialog id="shortcut-help" class="help-dialog" aria-labelledby="help-title">
  <h2 id="help-title">Keyboard shortcuts</h2>
  <p class="muted small">They only move around. Approving, rejecting, editing, deleting and erasing always need a button.</p>
  <dl class="shortcut-list">${shortcuts}</dl>
  <button type="button" class="button button-dark" data-close-dialog>Close</button>
</dialog>
</body>
</html>`;
}

/** Plain page for requests without a session: no navigation, no token, no assets. */
export function bareDocument(title, message) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p></main></body></html>`;
}
