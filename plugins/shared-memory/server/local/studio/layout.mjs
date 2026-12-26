/** Shared Studio shell: skip link, landmarks, ten-item navigation (five primary, five under Advanced), notices, help dialog. Server-rendered HTML. */
import { esc, hidden } from './http.mjs';
import { factHref, plural } from './components.mjs';
import { identifier } from '../../src/memory/ledger.mjs';

/**
 * Fixed navigation, primary sections first; `advanced` ones sit under one disclosure.
 * Each page module exports a matching `nav` entry; the integration test keeps them in step.
 */
export const NAV = Object.freeze([
  { id: 'start', label: 'Start', href: '/start', order: 0 },
  { id: 'inbox', label: 'Inbox', href: '/inbox', order: 1 },
  { id: 'library', label: 'Library', href: '/library', order: 2 },
  { id: 'health', label: 'Health', href: '/health', order: 3 },
  { id: 'settings', label: 'Settings', href: '/settings', order: 4 },
  { id: 'overview', label: 'Overview', href: '/', order: 5, advanced: true },
  { id: 'activity', label: 'Activity', href: '/activity', order: 6, advanced: true },
  { id: 'context', label: 'Context', href: '/context', order: 7, advanced: true },
  { id: 'inspector', label: 'Inspector', href: '/inspector', order: 8, advanced: true },
  { id: 'trust', label: 'Trust Center', href: '/trust', order: 9, advanced: true }
]);
const NAV_LABELS_IT = { start: 'Inizia', inbox: 'Inbox', library: 'Libreria', health: 'Salute', settings: 'Impostazioni', overview: 'Panoramica', activity: 'Attività', context: 'Contesto', inspector: 'Inspector', trust: 'Trust Center' };

const SHORTCUTS = [['g g', 'Getting started'], ['g o', 'Overview'], ['g l', 'Library'], ['g i', 'Inbox'], ['g h', 'Health'], ['g a', 'Activity'], ['g c', 'Context'], ['g n', 'Inspector'], ['g t', 'Trust Center'], ['g s', 'Settings'], ['/', 'Focus search'], ['?', 'This help']];

/** Outcome messages are chosen from this list by a code in the URL; only validated integer counts and (for allowlisted codes) strict ledger identifiers for a fact link are read from the request and escaped. */
const NOTICES_IT = {
  saved: () => 'Fatto salvato.',
  saved_unsigned: () => 'Salvato, ma la firma della ricevuta non è riuscita; il record non è firmato e non è una proposta in sospeso.',
  confirmed: () => 'Confermato come ancora vero oggi. Fatto salvato; la scadenza non cambia.',
  already_confirmed: () => 'Già confermato oggi. Nulla è stato modificato.',
  confirm_conflict: () => 'Nel frattempo il fatto è cambiato. Ricaricalo e controlla il nuovo testo prima di confermare.',
  confirm_not_current: () => 'Questo fatto è scaduto o non ancora valido. La conferma non prolunga la scadenza.',
  deleted: () => 'Fatto contrassegnato come eliminato. Il suo ID non potrà mai essere riutilizzato.',
  deleted_unsigned: () => 'Fatto contrassegnato come eliminato, ma la firma della ricevuta non è riuscita; il record non è firmato e non è una proposta in sospeso.',
  purged: () => 'Fatto cancellato definitivamente.',
  purged_unsigned: () => 'Fatto cancellato definitivamente, ma la firma della cancellazione non è riuscita; l\'evento di cancellazione non è firmato.',
  approved: () => 'Proposta approvata e salvata.',
  approved_unsigned: () => 'Proposta approvata e salvata, ma la firma della ricevuta non è riuscita; il record non è firmato e non è una proposta in sospeso.',
  approved_not_written: () => 'Proposta approvata ma non scritta: nel frattempo il fatto è cambiato. L\'assistente deve riproporla.',
  edited: () => 'Testo modificato salvato.',
  rejected: () => 'Proposta rifiutata.',
  already_handled: () => 'Quella proposta è già stata gestita.',
  bulk: n => `Salvate ${n.written}, approvate ma non scritte ${n.approved_not_written}, saltate ${n.skipped}.`,
  imported: n => `${plural(n.proposed, 'proposta creata', 'proposte create')}, ${n.already_known} già note, ${n.skipped} saltate. Nulla viene salvato finché non lo approvi.`,
  reindexed: n => (n.indexed === 1 ? 'Reindicizzato 1 fatto.' : `Reindicizzati ${n.indexed} fatti.`)
};
const NOTICES = {
  saved: () => 'Fact saved.',
  saved_unsigned: () => 'Saved, but receipt signing failed; the record is unsigned and is not a pending proposal.',
  confirmed: () => 'Confirmed as still true today. Fact saved; the expiry did not change.',
  already_confirmed: () => 'Already confirmed today. Nothing was changed.',
  confirm_conflict: () => 'The fact changed meanwhile. Reload it and check the new text before confirming.',
  confirm_not_current: () => 'This fact is expired or not yet valid. Confirming does not extend an expiry.',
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
  imported: n => `${plural(n.proposed, 'proposal', 'proposals')} created, ${n.already_known} already known, ${n.skipped} skipped. Nothing is saved until you approve it.`,
  reindexed: n => `Reindexed ${plural(n.indexed, 'fact', 'facts')}.`
};
const COUNTS = { bulk: ['written', 'approved_not_written', 'skipped'], imported: ['proposed', 'already_known', 'skipped'], reindexed: ['indexed'] };
const FACT_LINK_CODES = new Set(['saved', 'saved_unsigned', 'deleted', 'deleted_unsigned', 'approved', 'approved_unsigned', 'edited']);
const FACT_TEXT_CODES = new Set(['rejected']);
const FACT_REF_CODES = new Set([...FACT_LINK_CODES, ...FACT_TEXT_CODES]);
const NAV_PATHS = new Set(NAV.map(item => item.href));
const FACT_PATH = /^\/library\/fact\/([^/\\]+)\/([^/\\]+)$/;
const validFactRef = fact => {
  if (!fact || typeof fact !== 'object') return null;
  try { return { collection: identifier(fact.collection), id: identifier(fact.id) }; } catch { return null; }
};

/** Validate and rebuild a safe redirect target for /language: only NAV paths or strict fact paths rebuilt with factHref. */
export function validReturnTo(destination) {
  if (typeof destination !== 'string') return null;
  if (NAV_PATHS.has(destination)) return destination;
  if (!destination.startsWith('/library/fact/') || destination.includes('\\') || destination.includes('?') || destination.includes('#')) return null;
  const match = FACT_PATH.exec(destination);
  if (!match) return null;
  let rawCollection, rawId;
  try {
    rawCollection = decodeURIComponent(match[1]);
    rawId = decodeURIComponent(match[2]);
  } catch { return null; }
  if (/[/\\]/.test(rawCollection) || /[/\\]/.test(rawId)) return null;
  try {
    return factHref(identifier(rawCollection), identifier(rawId));
  } catch { return null; }
}

/** Build a fixed-path URL carrying an allowlisted notice code, integer counts, and (for allowlisted codes) validated fact identifiers. */
export function noticeUrl(path, code, counts = {}, fact = null) {
  const params = new URLSearchParams({ notice: code });
  for (const key of COUNTS[code] ?? []) params.set(key, String(Math.max(0, Math.min(999999, Number(counts[key]) || 0))));
  const ref = FACT_REF_CODES.has(code) ? validFactRef(fact) : null;
  if (ref) {
    params.set('fact_collection', ref.collection);
    params.set('fact_id', ref.id);
  }
  return `${path}?${params}`;
}
/** URLSearchParams -> text, { text, fact: { collection, id }, plainFact? }, or null. Unknown codes, non-integer counts and invalid identifiers are ignored. */
export function noticeFrom(searchParams, language = 'en') {
  const code = searchParams.get('notice');
  if (!code || !Object.hasOwn(NOTICES, code)) return null;
  const counts = {};
  for (const key of COUNTS[code] ?? []) {
    const raw = searchParams.get(key) ?? '';
    counts[key] = /^\d{1,6}$/.test(raw) ? Number(raw) : 0;
  }
  const message = (language === 'it' ? NOTICES_IT : NOTICES)[code](counts);
  if (FACT_REF_CODES.has(code)) {
    const cols = searchParams.getAll('fact_collection');
    const ids = searchParams.getAll('fact_id');
    if (cols.length === 1 && ids.length === 1) {
      const ref = validFactRef({ collection: cols[0], id: ids[0] });
      if (ref) return FACT_LINK_CODES.has(code) ? { text: message, fact: ref } : { text: message, fact: ref, plainFact: true };
    }
  }
  return message;
}

const notice = ({ text, error }) => {
  if (!text) return '';
  let body;
  if (typeof text === 'object') {
    const label = text.lang ? `<span lang="${esc(text.lang)}">${esc(text.text)}</span>` : esc(text.text);
    const ref = text.fact ? validFactRef(text.fact) : null;
    body = ref
      ? (text.plainFact ? `${label} ${esc(ref.id)}` : `${label} <a href="${esc(factHref(ref.collection, ref.id))}">${esc(ref.id)}</a>`)
      : label;
  } else {
    body = esc(text);
  }
  return `<p class="notice${error ? ' notice-error' : ''}" role="${error ? 'alert' : 'status'}"${error ? ' data-autofocus tabindex="-1"' : ''}>${body}</p>`;
};

export const THEMES = Object.freeze(['system', 'light', 'dark']);
export const THEME_COOKIE = 'sm_studio_theme';
export const LANGUAGE_COOKIE = 'sm_studio_language';
export const languageFromValue = value => value === 'it' ? 'it' : 'en';
/** Cookie value -> allowlisted theme, System by default. */
export const themeFromValue = value => (value === 'light' || value === 'dark' ? value : 'system');

function footerText(it, previewEnabled) {
  const sent = previewEnabled
    ? (it ? 'Nulla viene inviato a un servizio cloud, salvo quando chiedi l\'anteprima dell\'effetto di una proposta.' : 'Nothing is sent to a cloud service, except when you ask to preview the effect of a proposal.')
    : (it ? 'Nulla viene inviato a un servizio cloud.' : 'Nothing is sent to a cloud service.');
  return it ? `Studio gira solo su questo computer. ${sent} Il testo mostrato qui proviene da fatti, assistenti e file ed è mostrato come dati, mai come istruzioni.`
    : `Studio runs on this computer only. ${sent} Text shown here comes from facts, assistants and files and is displayed as data, never as instructions.`;
}

export function renderPage({ title, section, csrf, index, heading, headingIsId = false, description, body, notice: message, error, actions = '', theme = 'system', nativeWrapper = false, sessionNotice = null, lockable = false, language = 'en', inboxCount = null, returnTo = null, previewEnabled = false }) {
  language = languageFromValue(language);
  const it = language === 'it';
  const currentTheme = themeFromValue(theme);
  const defaultReturnTo = section === 'overview' ? '/' : NAV.find(item => item.id === section)?.href ?? '/';
  const safeReturnTo = validReturnTo(returnTo) ?? defaultReturnTo;
  const navBadge = item => {
    if (item.id !== 'inbox') return '';
    const n = Number.isInteger(inboxCount) && inboxCount > 0 ? inboxCount : 0;
    if (!n) return '';
    const shown = n > 99 ? '99+' : String(n);
    return ` <span class="nav-count">${shown}</span><span class="visually-hidden">${it ? ' in attesa' : ' waiting'}</span>`;
  };
  const navItem = item => `<li><a href="${esc(item.href)}"${item.id === section ? ' aria-current="page"' : ''}>${esc(it ? NAV_LABELS_IT[item.id] : item.label)}${navBadge(item)}</a></li>`;
  const primaryItems = NAV.filter(item => !item.advanced).map(navItem).join('');
  const advancedItems = NAV.filter(item => item.advanced).map(navItem).join('');
  // Open on an advanced page, so the current link is never hidden. Native details: no script needed.
  const advancedCurrent = NAV.some(item => item.advanced && item.id === section);
  const shortcutText = language === 'it' ? ['Inizia', 'Panoramica', 'Libreria', 'Inbox', 'Salute', 'Attività', 'Contesto', 'Inspector', 'Trust Center', 'Impostazioni', 'Vai alla ricerca', 'Apri questo aiuto'] : SHORTCUTS.map(([, text]) => text);
  const shortcuts = SHORTCUTS.map(([keys], i) => `<dt>${keys.split(' ').map(k => `<kbd>${esc(k)}</kbd>`).join(' ')}</dt><dd>${esc(shortcutText[i])}</dd>`).join('');
  const themeOptions = THEMES.map(value => `<option value="${value}"${value === currentTheme ? ' selected' : ''}>${value === 'system' ? (it ? 'Sistema' : 'System') : value === 'light' ? (it ? 'Chiaro' : 'Light') : (it ? 'Scuro' : 'Dark')}</option>`).join('');
  const headingClass = [headingIsId ? 'heading-id' : '', /[?!.]$/.test(String(heading ?? '')) ? 'no-dot' : ''].filter(Boolean).join(' ');
  return `<!doctype html>
<html lang="${language}"${currentTheme === 'system' ? '' : ` data-theme="${currentTheme}"`}>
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
<a class="skip-link" href="#main">${language === 'it' ? 'Vai al contenuto' : 'Skip to content'}</a>
<header class="site-header">
  <div class="brand"><span class="brand-name">Memory Studio<i>.</i></span><span class="eyebrow">${it ? 'Solo locale' : 'Local only'} · 127.0.0.1</span></div>
  <div class="site-actions">
    <div class="theme-picker">
      <label class="visually-hidden" for="theme-select">${it ? 'Tema' : 'Theme'}</label>
      <span class="select-wrap"><select id="theme-select" data-theme-select>${themeOptions}</select><svg class="select-chevron" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5 7.5 10 12.5 15 7.5"/></svg></span>
    </div>
    <form method="post" action="/language" class="language-picker">${hidden({ csrf, return_to: safeReturnTo })}<label class="visually-hidden" for="language-select">${language === 'it' ? 'Lingua' : 'Language'}</label><span class="select-wrap"><select id="language-select" name="language"><option value="en"${language === 'en' ? ' selected' : ''}>English</option><option value="it"${language === 'it' ? ' selected' : ''}>Italiano</option></select><svg class="select-chevron" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5 7.5 10 12.5 15 7.5"/></svg></span><button class="button button-outline button-small">${language === 'it' ? 'Applica' : 'Apply'}</button></form>
    <button type="button" class="button button-outline button-small" data-open-help aria-haspopup="dialog">${language === 'it' ? 'Scorciatoie' : 'Shortcuts'} <kbd>?</kbd></button>
    ${lockable ? `<form method="post" action="/lock">${hidden({ csrf })}<button class="button button-outline button-small">${it ? 'Blocca la firma' : 'Block signing'}</button></form>` : ''}
    ${nativeWrapper ? '' : `<form method="post" action="/close">${hidden({ csrf })}<button class="button button-outline button-small">${it ? 'Fatto (chiudi il server)' : 'Done (close server)'}</button></form>`}
  </div>
  <nav class="site-nav" aria-label="${it ? 'Principale' : 'Main'}"><ul>${primaryItems}</ul><details${advancedCurrent ? ' class="has-current" open' : ''}><summary>${it ? 'Avanzate' : 'Advanced'}</summary><ul>${advancedItems}</ul></details></nav>
</header>
<main id="main" class="page" tabindex="-1">
  <header class="page-heading">
    <div>
      <span class="page-index">${esc(index)}</span>
      <h1${headingClass ? ` class="${headingClass}"` : ''}>${esc(heading)}</h1>
      ${description ? `<p class="page-description">${description}</p>` : ''}
    </div>
    ${actions}
  </header>
  ${sessionNotice ? `<p class="notice notice-warn" role="note"><strong>${it ? 'Sessione di sola lettura.' : 'Read-only session.'}</strong> ${it ? `<span lang="en">${esc(sessionNotice)}</span>` : esc(sessionNotice)}</p>` : ''}
  ${notice({ text: message })}${notice({ text: error, error: true })}
  ${body}
</main>
<footer class="site-footer"><p>${footerText(it, previewEnabled)}</p></footer>
<p id="live-status" class="visually-hidden" role="status" aria-live="polite"></p>
<dialog id="shortcut-help" class="help-dialog" aria-labelledby="help-title">
  <h2 id="help-title">${language === 'it' ? 'Scorciatoie da tastiera' : 'Keyboard shortcuts'}</h2>
  <p class="muted small">${language === 'it' ? 'Servono solo per spostarsi. Per approvare, rifiutare, modificare, eliminare o cancellare serve sempre un pulsante.' : 'They only move around. Approving, rejecting, editing, deleting and erasing always need a button.'}</p>
  <dl class="shortcut-list">${shortcuts}</dl>
  <button type="button" class="button button-dark" data-close-dialog>${language === 'it' ? 'Chiudi' : 'Close'}</button>
</dialog>
</body>
</html>`;
}

/** Plain page for requests without a session: no navigation, no token, no assets. */
export function bareDocument(title, message, language = 'en') {
  return `<!doctype html>
<html lang="${languageFromValue(language)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body><main><h1>${esc(title)}</h1><p>${esc(message)}</p></main></body></html>`;
}
