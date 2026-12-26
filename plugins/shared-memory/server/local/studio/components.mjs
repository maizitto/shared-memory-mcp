/** Small HTML builders shared by the Studio pages. Everything dynamic goes through esc(); `sanitize` also replaces control characters. */
import { esc, hidden } from './http.mjs';
import { sanitize } from '../review.mjs';

export { esc, hidden, sanitize };
export const text = value => esc(sanitize(value));
/** Text that comes from the runtime or read model and is only available in English: marked lang="en" inside an Italian page (WCAG 3.1.2). `language` is 'it' or a translator function t(en, it). */
export const englishText = (value, language) => (typeof language === 'function' ? language('en', 'it') : language) === 'it' ? `<span lang="en">${text(value)}</span>` : text(value);
export const enc = value => encodeURIComponent(String(value));
export const factHref = (collection, id) => `/library/fact/${enc(collection)}/${enc(id)}`;
export const link = (href, label) => `<a href="${esc(href)}">${esc(label)}</a>`;

export const pill = (label, kind = '') => `<span class="status-pill${kind ? ` pill-${kind}` : ''}">${esc(label)}</span>`;

export const emptyState = (title, hint = '') => `<div class="empty"><strong>${esc(title)}</strong>${hint ? `<span>${hint}</span>` : ''}</div>`;

/** A labelled control. `control` is trusted markup built by the caller; `error` is a message for this field. */
export const field = ({ id, label, control, hint, error }) =>
  `<div class="field"><label for="${esc(id)}">${esc(label)}</label>${control}${hint ? `<span class="hint" id="${esc(id)}-hint">${esc(hint)}</span>` : ''}${error ? `<span class="field-error" id="${esc(id)}-error" role="alert">${esc(error)}</span>` : ''}</div>`;

export const describedBy = (id, { hint, error }) => [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');

export function textInput({ id, name = id, value = '', type = 'text', label, hint, error, required = false, maxlength, placeholder, attrs = '' }) {
  const desc = describedBy(id, { hint, error });
  return field({ id, label, hint, error, control: `<input type="${type}" id="${esc(id)}" name="${esc(name)}" value="${esc(value)}"${required ? ' required' : ''}${maxlength ? ` maxlength="${maxlength}"` : ''}${placeholder ? ` placeholder="${esc(placeholder)}"` : ''}${desc ? ` aria-describedby="${desc}"` : ''}${error ? ' aria-invalid="true"' : ''}${attrs ? ' ' + attrs : ''}>` });
}

export function textArea({ id, name = id, value = '', label, hint, error, rows = 6, maxlength, required = false, readonly = false }) {
  const desc = describedBy(id, { hint, error });
  return field({ id, label, hint, error, control: `<textarea id="${esc(id)}" name="${esc(name)}" rows="${rows}"${maxlength ? ` maxlength="${maxlength}"` : ''}${required ? ' required' : ''}${readonly ? ' readonly' : ''}${desc ? ` aria-describedby="${desc}"` : ''}${error ? ' aria-invalid="true"' : ''}>${esc(value)}</textarea>` });
}

export function selectInput({ id, name = id, label, options, selected, hint }) {
  const body = options.map(([value, text]) => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(text)}</option>`).join('');
  return field({ id, label, hint, control: `<span class="select-wrap"><select id="${esc(id)}" name="${esc(name)}"${hint ? ` aria-describedby="${esc(id)}-hint"` : ''}>${body}</select><svg class="select-chevron" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5 7.5 10 12.5 15 7.5"/></svg></span>` });
}

export const collectionSelect = ({ id = 'collection', collections, selected, all = false, language = 'en', label = language === 'it' ? 'Collezione' : 'Collection' }) =>
  selectInput({ id, label, selected: selected ?? (all ? '' : collections[0]), options: [...(all ? [['', language === 'it' ? 'Tutte le collezioni' : 'All collections']] : []), ...collections.map(c => [c, c])] });

/** Selected value of a collection filter, or '' when it is not one of the known collections. */
export const knownCollection = (value, collections) => (collections.includes(value) ? value : '');

export const metaList = rows => `<dl class="meta">${rows.filter(Boolean).map(([k, v, cls]) => `<div><dt>${esc(k)}</dt><dd${cls ? ` class="${cls}"` : ''}>${v}</dd></div>`).join('')}</dl>`;

export const preText = (value, cls = '') => `<pre${cls ? ` class="${esc(cls)}"` : ''}>${text(value)}</pre>`;

const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/;
/** Format a valid full ISO UTC timestamp as a <time> element; otherwise return sanitized escaped text unchanged. With `{ exact: true }`, non-zero seconds or milliseconds keep the full ISO string visible. */
export function timestamp(value, { exact = false } = {}) {
  if (typeof value !== 'string') return text(value);
  const iso = value.trim();
  const m = ISO_UTC.exec(iso);
  if (!m) return text(value);
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return text(value);
  const d = new Date(parsed);
  if (d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() + 1 !== Number(m[2]) || d.getUTCDate() !== Number(m[3])
    || d.getUTCHours() !== Number(m[4]) || d.getUTCMinutes() !== Number(m[5]) || d.getUTCSeconds() !== Number(m[6])) {
    return text(value);
  }
  const hasSubminute = Number(m[6]) !== 0 || Boolean(m[7] && /[1-9]/.test(m[7]));
  const display = exact && hasSubminute ? iso : `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]} UTC`;
  return `<time datetime="${esc(iso)}">${esc(display)}</time>`;
}

/** Copyable code block with the progressive-enhancement copy button used by Settings and Getting started. */
export const copyBlock = (id, label, value, language = 'en') => `<div class="panel-head"><h3>${esc(label)}</h3><button type="button" class="button button-outline button-small" data-copy-target="${esc(id)}" aria-label="${language === 'it' ? `Copia ${esc(label)} negli appunti` : `Copy ${esc(label)} to the clipboard`}" hidden>${language === 'it' ? 'Copia' : 'Copy'}</button></div><pre id="${esc(id)}" tabindex="0" aria-label="${esc(label)}">${text(value)}</pre>`;

export const tableWrap = (headers, rows) => `<div class="table-wrap"><table class="data"><thead><tr>${headers.map(h => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;

export const clip = (value, max = 600) => { const s = String(value ?? ''); return s.length > max ? `${s.slice(0, max)}…` : s; };

/** Format a count with its singular or plural noun. */
export const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

/** Render wordDiff segments inside a <pre> element. Set `showDel: false` to mark only additions (e.g. history). */
export const diffPre = (segments, cls = '', { showDel = true, showAdd = true } = {}) =>
  `<pre${cls ? ` class="${esc(cls)}"` : ''}>${segments.map(s => (s.type === 'del' && showDel ? `<del>${text(s.text)}</del>` : s.type === 'add' && showAdd ? `<ins>${text(s.text)}</ins>` : text(s.text))).join('')}</pre>`;

/** Render a StudioError/MemoryError thrown by a read model into the page's own error state. */
export const errorStatus = (deps, error) => deps.errors.describeError(error, deps.language);
