/** Import (preview, then explicit confirmation -> pending proposals only) and export (JSON/Markdown download). No restore. */
import { esc, englishText, hidden, text, link, pill, emptyState, preText, textInput, textArea, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { queryOne, one, redirect, securityHeaders } from '../http.mjs';

export const nav = { id: 'settings', label: 'Settings', href: '/settings', order: 4 };

const tr = language => (en, it) => (language === 'it' ? it : en);
const pick = (n, one, many) => (Number(n) === 1 ? one : many);
const safeFilename = name => String(name).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 160) || 'export';

export function mount(router, deps) {
  const { db, actions } = deps;

  async function page({ url, collections, values = { collection: '', name: '', text: '' }, error, status = 200, preview }) {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const all = collections ?? [...principal.collections];
    const importForm = `<form method="post" action="/settings/import/preview">${hidden({ csrf: deps.csrf })}
      ${collectionSelect({ language: deps.language, id: 'imp-collection', collections: all, selected: values.collection || all[0], label: t('Collection', 'Collezione') }).replace('name="imp-collection"', 'name="collection"')}
      ${textInput({ id: 'imp-name', name: 'name', value: values.name, label: t('File name', 'Nome file'), maxlength: 120, placeholder: 'notes.md' })}
      <div class="field"><label for="imp-file">${t('Choose a file (optional)', 'Scegli un file (facoltativo)')}</label><input type="file" id="imp-file" accept=".md,.markdown,.txt,text/markdown,text/plain" data-fill-textarea="imp-text" data-fill-name="imp-name"><span class="hint">${t('Read in your browser only to fill the box below. Nothing is sent until you press Preview.', 'Letto solo nel browser per riempire la casella qui sotto. Non viene inviato nulla finché non premi Anteprima.')}</span></div>
      ${textArea({ id: 'imp-text', name: 'text', value: values.text, label: 'Markdown', rows: 12, required: true, hint: t('Each bullet (or section) becomes one proposal. Up to 1 MiB. The text is carried as written; nothing in it is run or obeyed.', 'Ogni elenco puntato (o sezione) diventa una proposta. Fino a 1 MiB. Il testo viene riportato così com’è; nulla al suo interno viene eseguito o seguito.') })}
      <div class="actions"><button class="button button-dark">${t('Preview', 'Anteprima')}</button></div></form>`;
    const previewBlock = preview ? `<section class="panel" aria-labelledby="pv-h"><h2 id="pv-h">${t(`Preview: ${preview.items.length} ${pick(preview.items.length, 'proposal', 'proposals')}`, `Anteprima: ${preview.items.length} ${pick(preview.items.length, 'proposta', 'proposte')}`)}</h2>
      <p class="notice notice-warn" role="note">${t('Nothing is saved yet. Confirming creates <strong>pending proposals</strong> in ', 'Non è stato salvato ancora nulla. Confermando si creano <strong>proposte in attesa</strong> in ')}${text(preview.collection)}${t('. They appear in the Inbox, and only you can approve them.', '. Compaiono nell’Inbox e solo tu puoi approvarle.')}</p>
      ${preview.items.length ? `<ol class="preview-list">${preview.items.map(i => `<li><span class="mono small">${text(i.fact_id)}</span> · <span class="small muted">${text(i.source)}</span>${preText(i.content)}</li>`).join('')}</ol>` : emptyState(t('Nothing to import', 'Niente da importare'), t('No bullet or section was found in this text.', 'In questo testo non è stato trovato alcun elenco puntato o sezione.'))}
      ${preview.skipped.length ? `<h3>${t('Skipped', 'Saltati')} (${preview.skipped.length})</h3><ul class="content-list">${preview.skipped.map(s => `<li>${s.line ? `${t('line', 'riga')} ${esc(s.line)}: ` : ''}${englishText(s.reason, t)}</li>`).join('')}</ul>` : ''}
      ${preview.items.length ? `<form method="post" action="/settings/import">${hidden({ csrf: deps.csrf, collection: preview.collection, name: preview.name, text: values.text, confirm: 'propose' })}<div class="actions"><button class="button button-dark">${t(`Create ${preview.items.length} ${pick(preview.items.length, 'proposal', 'proposals')}`, `Crea ${preview.items.length} ${pick(preview.items.length, 'proposta', 'proposte')}`)}</button></div></form>` : ''}</section>` : '';
    const exports = `<section class="panel" aria-labelledby="ex-h"><h2 id="ex-h">${t('Export', 'Esporta')}</h2>
       <p class="notice notice-warn" role="note">${t('An export can contain personal or sensitive text. Exports are owner audit data, not strict-filtered MCP responses, and can include unsigned or unverified records. JSON holds the full history, including versions of deleted facts and erase records. Markdown holds current approved facts only. There is no restore in Studio.', 'Un’esportazione può contenere testo personale o sensibile. Le esportazioni sono dati di audit del proprietario, non risposte MCP filtrate in modo rigoroso, e possono includere record non firmati o non verificati. Il JSON contiene la cronologia completa, comprese le versioni dei fatti eliminati e i record di cancellazione. Il Markdown contiene solo i fatti approvati correnti. Studio non offre il ripristino.')}</p>
      ${all.length ? `<ul class="content-list">${all.map(c => `<li>${text(c)}: ${link(`/settings/export?collection=${encodeURIComponent(c)}&format=json`, t('JSON download', 'Download JSON'))} · ${link(`/settings/export?collection=${encodeURIComponent(c)}&format=markdown`, t('Markdown download', 'Download Markdown'))}</li>`).join('')}</ul>` : emptyState(t('No collections', 'Nessuna collezione'))}</section>`;
    return deps.render({ title: t('Import and export', 'Importa ed esporta'), section: 'settings', index: t('(04) Settings · Transfer', '(04) Impostazioni · Trasferimento'), heading: t('Import and export', 'Importa ed esporta'),
      description: t('<span class="marker">Bring notes in, take facts out.</span> Imports become proposals; nothing is saved without your approval.', '<span class="marker">Porta dentro le note, porta fuori i fatti.</span> Le importazioni diventano proposte; nulla viene salvato senza la tua approvazione.'),
      body: `<p class="breadcrumb">${link('/settings', t('Settings', 'Impostazioni'))} / ${t('Import and export', 'Importa ed esporta')}</p>${previewBlock}<section class="panel" aria-labelledby="im-h"><h2 id="im-h">${t('Import Markdown', 'Importa Markdown')}</h2>${importForm}</section>${exports}`, notice: noticeFrom(url.searchParams, deps.language), error }, { status });
  }

  const input = form => ({ collection: one(form, 'collection') ?? '', name: one(form, 'name') ?? '', text: one(form, 'text') ?? '' });

  router.get('/settings/import', async ({ url }) => page({ url }));

  router.post('/settings/import/preview', async ({ url, form }) => {
    const values = input(form);
    const result = await actions.importPreview(db, await deps.principal(), values);
    return result.ok ? page({ url, values, preview: result }) : page({ url, values, error: deps.errors.resultError(result, deps.language), status: result.status });
  });

  router.post('/settings/import', async ({ url, form }) => {
    const values = input(form);
    const result = await actions.importPropose(db, await deps.principal(), { ...values, confirm: one(form, 'confirm') });
    return result.ok ? redirect(noticeUrl('/inbox', 'imported', result)) : page({ url, values, error: deps.errors.resultError(result, deps.language), status: result.status });
  });

  router.get('/settings/export', async ({ url }) => {
    const principal = await deps.principal();
    const collection = queryOne(url, 'collection') ?? '';
    if (!knownCollection(collection, [...principal.collections])) throw new deps.errors.StudioError(collection ? 'FORBIDDEN' : 'INVALID_INPUT', { field: 'collection' });
    const out = await deps.readModel.exportModel(db, principal, { collection, format: queryOne(url, 'format') ?? 'json' });
    return new Response(out.body, { status: 200, headers: securityHeaders({ 'content-type': out.contentType, 'content-disposition': `attachment; filename="${safeFilename(out.filename)}"` }) });
  });
}
