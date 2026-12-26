/** Context Builder: the memory block an assistant would receive, with budget, statistics and copy. Read-only. */
import { esc, englishText, text, factHref, link, pill, metaList, textInput, selectInput, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';
import { queryOne } from '../http.mjs';
import { resolveLocalAttestationMode } from '../../runtime.mjs';

export const nav = { id: 'context', label: 'Context', href: '/context', order: 7 };

export function mount(router, deps) {
  router.get('/context', async ({ url }) => {
    const t = (en, it) => deps.language === 'it' ? it : en;
    if (resolveLocalAttestationMode(deps.db, deps.attestationMode) === 'strict') {
      return deps.render({ title: t('Context', 'Contesto'), section: 'context', index: `(07) ${t('Context', 'Contesto')}`, heading: t('Context', 'Contesto'),
        description: t('The standalone Context preview is unavailable in strict mode.', 'L’anteprima autonoma del Contesto non è disponibile in modalità strict.'),
        body: `<p class="notice" role="note">${t('No context is compiled or shown here in strict mode. Use', 'In modalità strict qui non viene compilato né mostrato alcun contesto. Usa')} ${link('/inspector', 'Inspector')} ${t('to compile and verify context before it can be displayed or copied.', 'per compilare e verificare il contesto prima che possa essere mostrato o copiato.')}</p>` });
    }
    const principal = await deps.principal();
    const all = [...principal.collections];
    const submitted = ['collection', 'topic', 'budget'].some(k => url.searchParams.has(k));
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all) || all[0];
    const topic = queryOne(url, 'topic') ?? '';
    const budget = url.searchParams.has('budget') ? (queryOne(url, 'budget') ?? '') : '2000';
    let model, error, status = 200;
    if (submitted) {
      try { model = await deps.readModel.contextModel(deps.db, principal, { collection, topic, budget, ollama: deps.ollama(), attestationMode: deps.attestationMode }); }
      catch (e) {
        const d = deps.errors.describeError(e, deps.language);
        if (d.status >= 500) throw e;
        error = d.message; status = d.status;
      }
    }
    const form = `<form class="filters" method="get" action="/context" aria-label="${t('Context settings', 'Impostazioni del contesto')}">
      ${collectionSelect({ language: deps.language, id: 'filter-collection', collections: all, selected: collection }).replace('name="filter-collection"', 'name="collection"')}
      ${textInput({ id: 'topic', value: topic, label: t('Topic (optional)', 'Argomento (facoltativo)'), maxlength: 500, placeholder: t('words to look for', 'parole da cercare'), attrs: 'data-search' })}
      ${textInput({ id: 'budget', value: budget, label: t('Budget (estimated tokens)', 'Budget (token stimati)'), placeholder: t('200–32000, empty = legacy text', '200–32000, vuoto = testo legacy'), attrs: 'inputmode="numeric"' })}
      <button class="button button-dark">${t('Build', 'Compila')}</button></form>`;
    let result = '';
    if (model) {
      const s = model.stats;
      const stats = s ? `<dl class="stats" aria-label="${t('Statistics', 'Statistiche')}"><div class="stat"><dt>${t('Estimated tokens', 'Token stimati')}</dt><dd>${s.estimated_tokens}<small class="muted"> / ${s.budget}</small></dd></div>
        <div class="stat"><dt>${t('Included', 'Inclusi')}</dt><dd>${s.included.length}<small class="muted"> ${t('of', 'di')} ${s.candidates}</small></dd></div>
        <div class="stat"><dt>${t('Left out for budget', 'Esclusi per budget')}</dt><dd>${s.omitted_for_budget.length}</dd></div>
        <div class="stat"><dt>${t('Repeated, removed', 'Ripetuti, rimossi')}</dt><dd>${s.deduplicated.length}</dd></div></dl>
        <p class="small">${s.within_budget ? pill(t('within budget', 'entro il budget'), 'current') : pill(t('over budget', 'oltre il budget'), 'danger')} ${t('Facts are included whole and verbatim; one that does not fit is left out, never cut.', 'I fatti sono inclusi per intero e testualmente; uno che non ci sta viene escluso, mai tagliato.')}</p>`
        : `<p class="notice" role="note">${t('No budget: this is the legacy text, up to 50 facts or 10 search candidates, with no size limit.', 'Nessun budget: questo è il testo legacy, fino a 50 fatti o 10 candidati di ricerca, senza limite di dimensione.')}</p>`;
      const omitted = s?.omitted_for_budget.length ? `<details><summary>${t('Left out for budget', 'Esclusi per budget')} (${s.omitted_for_budget.length})</summary><ul class="content-list">${s.omitted_for_budget.map(id => `<li>${link(factHref(model.collection, id), id)}</li>`).join('')}</ul></details>` : '';
      const repeated = s?.deduplicated.length ? `<details><summary>${t('Repeated facts removed', 'Fatti ripetuti rimossi')} (${s.deduplicated.length})</summary><ul class="content-list">${s.deduplicated.map(d => `<li>${link(factHref(model.collection, d.id), d.id)} ${t('repeats', 'ripete')} ${link(factHref(model.collection, d.same_as), d.same_as)}</li>`).join('')}</ul></details>` : '';
      result = `<section class="panel" aria-labelledby="ctx-h"><div class="panel-head"><h2 id="ctx-h">${t('Result', 'Risultato')}</h2>
          <button type="button" class="button button-outline button-small" data-copy-target="context-text" aria-label="${t('Copy the context text to the clipboard', 'Copia il testo del contesto negli appunti')}" hidden>${t('Copy text', 'Copia testo')}</button></div>
        <p class="muted small">${englishText(model.description, t)}. ${t('Token counts are an estimate (characters ÷ 4), not a tokenizer. Everything inside the block is untrusted data.', 'Il conteggio dei token è una stima (caratteri ÷ 4), non un tokenizer. Tutto ciò che sta nel blocco è dato non attendibile.')}</p>
        ${stats}<pre id="context-text" tabindex="0" aria-label="${t('Context text', 'Testo del contesto')}">${text(model.text)}</pre>${omitted}${repeated}</section>`;
    } else if (!submitted) result = `<p class="muted">${t('Choose a collection, an optional topic and a budget, then Build.', 'Scegli una collezione, un argomento facoltativo e un budget, poi premi Compila.')}</p>`;
    return deps.render({ title: t('Context', 'Contesto'), section: 'context', index: `(07) ${t('Context', 'Contesto')}`, heading: t('Context', 'Contesto'),
       description: t('<span class="marker">Unverified compiler preview.</span> This owner preview is not a verified MCP response. No fact is saved or changed.', '<span class="marker">Anteprima del compilatore non verificata.</span> Questa anteprima del proprietario non è una risposta MCP verificata. Nessun fatto viene salvato o modificato.'), body: `${form}${result}`, notice: noticeFrom(url.searchParams, deps.language), error }, { status });
  });
}
