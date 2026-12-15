/** Small HTML builders shared by the Studio pages. Everything dynamic goes through esc(); `sanitize` also replaces control characters. */
import { esc, hidden } from './http.mjs';
import { sanitize } from '../review.mjs';

export { esc, hidden, sanitize };
export const text = value => esc(sanitize(value));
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

export function textArea({ id, name = id, value = '', label, hint, error, rows = 6, maxlength, required = false }) {
  const desc = describedBy(id, { hint, error });
  return field({ id, label, hint, error, control: `<textarea id="${esc(id)}" name="${esc(name)}" rows="${rows}"${maxlength ? ` maxlength="${maxlength}"` : ''}${required ? ' required' : ''}${desc ? ` aria-describedby="${desc}"` : ''}${error ? ' aria-invalid="true"' : ''}>${esc(value)}</textarea>` });
}

export function selectInput({ id, name = id, label, options, selected, hint }) {
  const body = options.map(([value, text]) => `<option value="${esc(value)}"${value === selected ? ' selected' : ''}>${esc(text)}</option>`).join('');
  return field({ id, label, hint, control: `<span class="select-wrap"><select id="${esc(id)}" name="${esc(name)}"${hint ? ` aria-describedby="${esc(id)}-hint"` : ''}>${body}</select><svg class="select-chevron" viewBox="0 0 20 20" aria-hidden="true" focusable="false"><path d="M5 7.5 10 12.5 15 7.5"/></svg></span>` });
}

export const collectionSelect = ({ id = 'collection', collections, selected, all = false, label = 'Collection' }) =>
  selectInput({ id, label, selected: selected ?? (all ? '' : collections[0]), options: [...(all ? [['', 'All collections']] : []), ...collections.map(c => [c, c])] });

/** Selected value of a collection filter, or '' when it is not one of the known collections. */
export const knownCollection = (value, collections) => (collections.includes(value) ? value : '');

export const metaList = rows => `<dl class="meta">${rows.filter(Boolean).map(([k, v, cls]) => `<div><dt>${esc(k)}</dt><dd${cls ? ` class="${cls}"` : ''}>${v}</dd></div>`).join('')}</dl>`;

export const preText = value => `<pre>${text(value)}</pre>`;

export const tableWrap = (headers, rows) => `<div class="table-wrap"><table class="data"><thead><tr>${headers.map(h => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;

export const clip = (value, max = 600) => { const s = String(value ?? ''); return s.length > max ? `${s.slice(0, max)}…` : s; };

/** Render a StudioError/MemoryError thrown by a read model into the page's own error state. */
export const errorStatus = (deps, error) => deps.errors.describeError(error);
