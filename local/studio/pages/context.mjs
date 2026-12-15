/** Context Builder: the memory block an assistant would receive, with budget, statistics and copy. Read-only. */
import { esc, text, factHref, link, pill, metaList, textInput, selectInput, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';
import { queryOne } from '../http.mjs';

export const nav = { id: 'context', label: 'Context', href: '/context', order: 6 };

export function mount(router, deps) {
  router.get('/context', async ({ url }) => {
    const principal = await deps.principal();
    const all = [...principal.collections];
    const submitted = ['collection', 'topic', 'budget'].some(k => url.searchParams.has(k));
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all) || all[0];
    const topic = queryOne(url, 'topic') ?? '';
    const budget = url.searchParams.has('budget') ? (queryOne(url, 'budget') ?? '') : '2000';
    let model, error, status = 200;
    if (submitted) {
      try { model = await deps.readModel.contextModel(deps.db, principal, { collection, topic, budget, ollama: deps.ollama() }); }
      catch (e) {
        const d = deps.errors.describeError(e);
        if (d.status >= 500) throw e;
        error = d.message; status = d.status;
      }
    }
    const form = `<form class="filters" method="get" action="/context" aria-label="Context settings">
      ${collectionSelect({ id: 'filter-collection', collections: all, selected: collection }).replace('name="filter-collection"', 'name="collection"')}
      ${textInput({ id: 'topic', value: topic, label: 'Topic (optional)', maxlength: 500, placeholder: 'words to look for', attrs: 'data-search' })}
      ${textInput({ id: 'budget', value: budget, label: 'Budget (estimated tokens)', placeholder: '200–32000, empty = legacy text', attrs: 'inputmode="numeric"' })}
      <button class="button button-dark">Build</button></form>`;
    let result = '';
    if (model) {
      const s = model.stats;
      const stats = s ? `<dl class="stats" aria-label="Statistics"><div class="stat"><dt>Estimated tokens</dt><dd>${s.estimated_tokens}<small class="muted"> / ${s.budget}</small></dd></div>
        <div class="stat"><dt>Included</dt><dd>${s.included.length}<small class="muted"> of ${s.candidates}</small></dd></div>
        <div class="stat"><dt>Left out for budget</dt><dd>${s.omitted_for_budget.length}</dd></div>
        <div class="stat"><dt>Repeated, removed</dt><dd>${s.deduplicated.length}</dd></div></dl>
        <p class="small">${s.within_budget ? pill('within budget', 'current') : pill('over budget', 'danger')} Facts are included whole and verbatim; one that does not fit is left out, never cut.</p>`
        : '<p class="notice" role="note">No budget: this is the legacy text, up to 50 facts or 10 search candidates, with no size limit.</p>';
      const omitted = s?.omitted_for_budget.length ? `<details><summary>Left out for budget (${s.omitted_for_budget.length})</summary><ul class="content-list">${s.omitted_for_budget.map(id => `<li>${link(factHref(model.collection, id), id)}</li>`).join('')}</ul></details>` : '';
      const repeated = s?.deduplicated.length ? `<details><summary>Repeated facts removed (${s.deduplicated.length})</summary><ul class="content-list">${s.deduplicated.map(d => `<li>${link(factHref(model.collection, d.id), d.id)} repeats ${link(factHref(model.collection, d.same_as), d.same_as)}</li>`).join('')}</ul></details>` : '';
      result = `<section class="panel" aria-labelledby="ctx-h"><div class="panel-head"><h2 id="ctx-h">Result</h2>
          <button type="button" class="button button-outline button-small" data-copy-target="context-text" aria-label="Copy the context text to the clipboard" hidden>Copy text</button></div>
        <p class="muted small">${text(model.description)}. Token counts are an estimate (characters ÷ 4), not a tokenizer. Everything inside the block is untrusted data.</p>
        ${stats}<pre id="context-text" tabindex="0" aria-label="Context text">${text(model.text)}</pre>${omitted}${repeated}</section>`;
    } else if (!submitted) result = '<p class="muted">Choose a collection, an optional topic and a budget, then Build.</p>';
    return deps.render({ title: 'Context', section: 'context', index: '(06) Context', heading: 'Context',
      description: '<span class="marker">Exactly what an assistant would get</span> from the <span class="mono">memory-context</span> prompt. Nothing is saved.', body: `${form}${result}`, notice: noticeFrom(url.searchParams), error }, { status });
  });
}
