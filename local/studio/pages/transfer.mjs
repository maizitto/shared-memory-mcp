/** Import (preview, then explicit confirmation -> pending proposals only) and export (JSON/Markdown download). No restore. */
import { esc, hidden, text, link, pill, emptyState, preText, textInput, textArea, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { queryOne, one, redirect, securityHeaders } from '../http.mjs';

export const nav = { id: 'settings', label: 'Settings', href: '/settings', order: 7 };

const safeFilename = name => String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 160) || 'export';

export function mount(router, deps) {
  const { db, actions } = deps;

  async function page({ url, collections, values = { collection: '', name: '', text: '' }, error, status = 200, preview }) {
    const principal = await deps.principal();
    const all = collections ?? [...principal.collections];
    const importForm = `<form method="post" action="/settings/import/preview">${hidden({ csrf: deps.csrf })}
      ${collectionSelect({ id: 'imp-collection', collections: all, selected: values.collection || all[0] }).replace('name="imp-collection"', 'name="collection"')}
      ${textInput({ id: 'imp-name', name: 'name', value: values.name, label: 'File name', maxlength: 120, placeholder: 'notes.md' })}
      <div class="field"><label for="imp-file">Choose a file (optional)</label><input type="file" id="imp-file" accept=".md,.markdown,.txt,text/markdown,text/plain" data-fill-textarea="imp-text" data-fill-name="imp-name"><span class="hint">Read in your browser only to fill the box below. Nothing is sent until you press Preview.</span></div>
      ${textArea({ id: 'imp-text', name: 'text', value: values.text, label: 'Markdown', rows: 12, required: true, hint: 'Each bullet (or section) becomes one proposal. Up to 1 MiB. The text is carried as written; nothing in it is run or obeyed.' })}
      <div class="actions"><button class="button button-dark">Preview</button></div></form>`;
    const previewBlock = preview ? `<section class="panel" aria-labelledby="pv-h"><h2 id="pv-h">Preview: ${preview.items.length} proposal(s)</h2>
      <p class="notice notice-warn" role="note">Nothing is saved yet. Confirming creates <strong>pending proposals</strong> in ${text(preview.collection)}. They appear in the Inbox, and only you can approve them.</p>
      ${preview.items.length ? `<ol class="preview-list">${preview.items.map(i => `<li><span class="mono small">${text(i.fact_id)}</span> · <span class="small muted">${text(i.source)}</span>${preText(i.content)}</li>`).join('')}</ol>` : emptyState('Nothing to import', 'No bullet or section was found in this text.')}
      ${preview.skipped.length ? `<h3>Skipped (${preview.skipped.length})</h3><ul class="content-list">${preview.skipped.map(s => `<li>${s.line ? `line ${esc(s.line)}: ` : ''}${text(s.reason)}</li>`).join('')}</ul>` : ''}
      ${preview.items.length ? `<form method="post" action="/settings/import">${hidden({ csrf: deps.csrf, collection: preview.collection, name: preview.name, text: values.text, confirm: 'propose' })}<div class="actions"><button class="button button-dark">Create ${preview.items.length} proposal(s)</button></div></form>` : ''}</section>` : '';
    const exports = `<section class="panel" aria-labelledby="ex-h"><h2 id="ex-h">Export</h2>
      <p class="notice notice-warn" role="note">An export can contain personal or sensitive text. JSON holds the full history, including versions of deleted facts and erase records. Markdown holds current approved facts only. There is no restore in Studio.</p>
      ${all.length ? `<ul class="content-list">${all.map(c => `<li>${text(c)}: ${link(`/settings/export?collection=${encodeURIComponent(c)}&format=json`, 'JSON download')} · ${link(`/settings/export?collection=${encodeURIComponent(c)}&format=markdown`, 'Markdown download')}</li>`).join('')}</ul>` : emptyState('No collections')}</section>`;
    return deps.render({ title: 'Import and export', section: 'settings', index: '(07) Settings · Transfer', heading: 'Import and export',
      description: '<span class="marker">Bring notes in, take facts out.</span> Imports become proposals; nothing is saved without your approval.',
      body: `<p class="breadcrumb">${link('/settings', 'Settings')} / Import and export</p>${previewBlock}<section class="panel" aria-labelledby="im-h"><h2 id="im-h">Import Markdown</h2>${importForm}</section>${exports}`, notice: noticeFrom(url.searchParams), error }, { status });
  }

  const input = form => ({ collection: one(form, 'collection') ?? '', name: one(form, 'name') ?? '', text: one(form, 'text') ?? '' });

  router.get('/settings/import', async ({ url }) => page({ url }));

  router.post('/settings/import/preview', async ({ url, form }) => {
    const values = input(form);
    const result = await actions.importPreview(db, await deps.principal(), values);
    return result.ok ? page({ url, values, preview: result }) : page({ url, values, error: result.message, status: result.status });
  });

  router.post('/settings/import', async ({ url, form }) => {
    const values = input(form);
    const result = await actions.importPropose(db, await deps.principal(), { ...values, confirm: one(form, 'confirm') });
    return result.ok ? redirect(noticeUrl('/inbox', 'imported', result)) : page({ url, values, error: result.message, status: result.status });
  });

  router.get('/settings/export', async ({ url }) => {
    const principal = await deps.principal();
    const collection = queryOne(url, 'collection') ?? '';
    if (!knownCollection(collection, [...principal.collections])) throw new deps.errors.StudioError(collection ? 'FORBIDDEN' : 'INVALID_INPUT', { field: 'collection' });
    const out = await deps.readModel.exportModel(db, principal, { collection, format: queryOne(url, 'format') ?? 'json' });
    return new Response(out.body, { status: 200, headers: securityHeaders({ 'content-type': out.contentType, 'content-disposition': `attachment; filename="${safeFilename(out.filename)}"` }) });
  });
}
