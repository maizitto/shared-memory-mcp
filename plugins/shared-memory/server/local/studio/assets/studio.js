// Memory Studio progressive enhancement. Vanilla ES module, no framework, no network, no inline script.
// Every page works without it; shortcuts only navigate, focus or open help and never submit or change data.

export const NAV_KEYS = Object.freeze({ g: '/start', o: '/', l: '/library', i: '/inbox', h: '/health', a: '/activity', c: '/context', n: '/inspector', t: '/trust', s: '/settings' });
export const THEMES = Object.freeze(['system', 'light', 'dark']);
export const THEME_COOKIE = 'sm_studio_theme';
export const normalizeTheme = value => (THEMES.includes(value) ? value : 'system');

const TYPING = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'SUMMARY', 'OPTION']);

/**
 * Decide what a key press means. Returns null (ignore) or { action: 'chord' | 'navigate' | 'help' | 'search', path? }.
 * Ignored: modifiers, key repeat, IME composition, form controls, links, buttons, contenteditable.
 * Nothing here can approve, reject, edit, delete or purge: those need a visible button and an explicit submit.
 */
export function shouldHandleShortcut(event, state = {}) {
  if (!event || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.isComposing) return null;
  const target = event.target ?? {};
  if (target.isContentEditable || TYPING.has(String(target.tagName ?? '').toUpperCase())) return null;
  const key = String(event.key ?? '');
  if (key === '?') return { action: 'help' };
  if (event.shiftKey) return null;
  if (key === '/') return state.hasSearch ? { action: 'search' } : null;
  if (state.chord) {
    const path = NAV_KEYS[key.toLowerCase()];
    return path ? { action: 'navigate', path } : null;
  }
  if (key === 'g') return { action: 'chord' };
  return null;
}

/** Copy with the Clipboard API, else a selection-based fallback. Resolves true on success. */
export async function copyText(text, { clipboard, fallback } = {}) {
  try {
    if (clipboard?.writeText) { await clipboard.writeText(text); return true; }
  } catch { /* fall through */ }
  try { return Boolean(fallback?.(text)); } catch { return false; }
}

function selectionCopy(doc, node) {
  const range = doc.createRange();
  range.selectNodeContents(node);
  const selection = doc.defaultView.getSelection();
  selection.removeAllRanges();
  selection.addRange(range);
  return doc.execCommand?.('copy') ?? false;
}

/** Apply the theme to the document and remember it in the session cookie used by the server before paint. */
export function applyTheme(doc, value) {
  const theme = normalizeTheme(value);
  const root = doc?.documentElement;
  if (root) {
    if (theme === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', theme);
  }
  try { if (doc) doc.cookie = `${THEME_COOKIE}=${theme}; Path=/; SameSite=Strict; Max-Age=31536000`; } catch { /* cookie is only a preference */ }
  return theme;
}

function notifyTheme(doc, theme) {
  try { doc.defaultView?.webkit?.messageHandlers?.studioTheme?.postMessage?.(theme); } catch { /* browser without the macOS bridge */ }
}

export function init(doc = globalThis.document) {
  if (!doc) return;
  const status = doc.getElementById('live-status');
  const say = (message, italian) => { if (status) status.textContent = italian !== undefined && doc.documentElement?.lang === 'it' ? italian : message; };
  let chord = false, chordTimer;

  const themeSelect = doc.querySelector('[data-theme-select]');
  if (themeSelect) {
    const initial = normalizeTheme(themeSelect.value || doc.documentElement?.dataset?.theme);
    themeSelect.value = initial;
    notifyTheme(doc, initial);
    themeSelect.addEventListener('change', () => {
      const theme = applyTheme(doc, themeSelect.value);
      themeSelect.value = theme;
      say(theme === 'system' ? 'Theme follows the system.' : `Theme: ${theme === 'light' ? 'Light' : 'Dark'}.`, theme === 'system' ? 'Il tema segue il sistema.' : `Tema: ${theme === 'light' ? 'Chiaro' : 'Scuro'}.`);
      notifyTheme(doc, theme);
    });
  }

  const openHelp = () => {
    const dialog = doc.getElementById('shortcut-help');
    if (dialog && !dialog.open) dialog.showModal?.();
  };

  doc.addEventListener('keydown', event => {
    const hit = shouldHandleShortcut(event, { chord, hasSearch: Boolean(doc.querySelector('[data-search]')) });
    clearTimeout(chordTimer);
    if (!hit) { chord = false; return; }
    event.preventDefault();
    if (hit.action === 'chord') { chord = true; chordTimer = setTimeout(() => { chord = false; }, 1500); return; }
    chord = false;
    if (hit.action === 'navigate') doc.defaultView.location.assign(hit.path);
    else if (hit.action === 'search') doc.querySelector('[data-search]')?.focus();
    else if (hit.action === 'help') openHelp();
  });

  for (const button of doc.querySelectorAll('[data-open-help]')) button.addEventListener('click', openHelp);
  for (const button of doc.querySelectorAll('[data-close-dialog]')) button.addEventListener('click', () => button.closest('dialog')?.close());

  // Done closes the local server. A rapid second activation must not race the shutdown with a second POST.
  for (const form of doc.querySelectorAll('form[action="/close"]')) {
    let closing = false;
    form.addEventListener('submit', event => {
      if (closing) { event.preventDefault(); return; }
      closing = true;
    });
  }

  for (const button of doc.querySelectorAll('[data-copy-target]')) {
    button.hidden = false;
    button.addEventListener('click', async () => {
      const node = doc.getElementById(button.dataset.copyTarget);
      if (!node) return;
      const ok = await copyText(node.textContent, { clipboard: doc.defaultView.navigator?.clipboard, fallback: () => selectionCopy(doc, node) });
      say(ok ? 'Copied to the clipboard.' : 'Copy failed. Select the text and copy it manually.', ok ? 'Copiato negli appunti.' : 'Copia non riuscita. Seleziona il testo e copialo manualmente.');
    });
  }

  // Reading a local file only after the user picks it; the text goes into the form, nothing is sent until submit.
  for (const input of doc.querySelectorAll('input[data-fill-textarea]')) {
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      const target = doc.getElementById(input.dataset.fillTextarea), name = doc.getElementById(input.dataset.fillName);
      if (target) target.value = await file.text();
      if (name && !name.value) name.value = file.name.slice(0, 120);
    });
  }

  doc.querySelector('[data-autofocus]')?.focus?.();
}

if (typeof document !== 'undefined') init(document);
