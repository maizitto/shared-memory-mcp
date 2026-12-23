/** Activity: the change feed (get_memory_changes). Not an audit log. Tombstones carry no text; updates carry a diff. */
import { esc, hidden, text, enc, factHref, link, pill, emptyState, metaList, preText, timestamp, textInput, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';
import { queryOne } from '../http.mjs';

export const nav = { id: 'activity', label: 'Activity', href: '/activity', order: 6 };

const qs = params => `/activity?${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== ''))}`;

function diffBlock(diff, t) {
  if (!diff) return '';
  const lines = diff.map(d => `<li class="${d.type === 'add' ? 'diff-add' : d.type === 'del' ? 'diff-del' : ''}"><span class="visually-hidden">${d.type === 'add' ? t('Added: ', 'Aggiunto: ') : d.type === 'del' ? t('Removed: ', 'Rimosso: ') : t('Unchanged: ', 'Invariato: ')}</span><span aria-hidden="true">${d.type === 'add' ? '+ ' : d.type === 'del' ? '− ' : '  '}</span>${text(d.text)}</li>`);
  return `<span class="eyebrow">${t('Changes from the previous version', 'Modifiche rispetto alla versione precedente')}</span><ul class="diff-lines">${lines.join('')}</ul>`;
}

const CHANGE_IT = { created: 'creato', updated: 'aggiornato', deleted: 'eliminato' };
function entry(col, c, t) {
  const head = (kind) => `<div class="panel-head"><h3>${c.change === 'deleted' ? esc(c.id) : link(factHref(col, c.id), c.id)}</h3><span>${kind}${c.version ? ` ${pill(`v${c.version}`)}` : ''}</span></div>`;
  if (c.change === 'deleted') return `<article class="panel">${head(pill(t('deleted', 'eliminato'), 'deleted'))}<p class="muted">${t('Deleted or erased. Studio shows no text for it.', 'Eliminato o cancellato. Studio non ne mostra il testo.')}</p></article>`;
  if (c.change === 'inactive') return `<article class="panel">${head(pill(c.reason === 'expired' ? t('expired', 'scaduto') : t('not yet valid', 'non ancora valido'), 'stale'))}<p class="muted">${t('Not valid right now. No text shown in the feed; open the fact to read it.', 'Non valido in questo momento. Nel registro non viene mostrato il testo; apri il fatto per leggerlo.')}</p></article>`;
  return `<article class="panel">${head(pill(t(c.change, CHANGE_IT[c.change] ?? c.change), c.change === 'created' ? 'current' : 'pending'))}
    ${metaList([[t('Source', 'Origine'), text(c.source)], [t('Actor', 'Autore'), text(c.actor)], [t('Recorded', 'Registrato'), timestamp(c.recorded_at_utc)], [t('Valid from', 'Valido dal'), timestamp(c.valid_from, { exact: true })], [t('Valid until', 'Valido fino al'), c.expires_at != null ? timestamp(c.expires_at, { exact: true }) : text(t('No expiry', 'Nessuna scadenza'))]])}
    ${diffBlock(c.diff, t)}${preText(c.content)}</article>`;
}

export function mount(router, deps) {
  router.get('/activity', async ({ url }) => {
    const t = (en, it) => deps.language === 'it' ? it : en;
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all) || all[0];
    const since = queryOne(url, 'since') ?? '', cursor = queryOne(url, 'cursor') ?? '', limit = queryOne(url, 'limit') ?? '';
    let model, error, status = 200, restart = false;
    try { model = await deps.readModel.activityModel(deps.db, principal, { collection, since, cursor, limit }); }
    catch (e) {
      const d = deps.errors.describeError(e, deps.language);
      if (d.status >= 500) throw e;
      error = d.message; status = d.status; restart = d.code === 'INVALID_CURSOR' || d.code === 'INVALID_SINCE';
    }
    const form = `<form class="filters" method="get" action="/activity" aria-label="${t('Choose what to show', 'Scegli cosa mostrare')}">
      ${collectionSelect({ language: deps.language, id: 'filter-collection', collections: all, selected: collection }).replace('name="filter-collection"', 'name="collection"')}
      ${textInput({ id: 'since', name: 'since', value: since, label: t('Since', 'Da'), placeholder: t('24h, 7d or 2026-12-01', '24h, 7d o 2026-12-01'), attrs: 'autocomplete="off"' })}
      ${textInput({ id: 'cursor', name: 'cursor', value: cursor, label: t('Cursor (from a previous page)', 'Cursore (da una pagina precedente)'), attrs: 'autocomplete="off" spellcheck="false"' })}
      ${textInput({ id: 'limit', name: 'limit', type: 'number', value: limit, label: t('Entries per page', 'Voci per pagina'), placeholder: '20', attrs: 'min="1" max="50" inputmode="numeric"' })}
      <button class="button button-dark">${t('Show', 'Mostra')}</button></form>`;
    const banner = `<div class="notice" role="note"><p><strong>${t('Activity is a change feed, not an audit log.', 'Attività è un registro delle modifiche, non un audit.')}</strong></p><details class="about-view"><summary>${t('About this feed', 'Informazioni su questo registro')}</summary><p>${t('It is read from the ledger and proves nothing forensically: a fact is shown as it is now, deleted or erased facts show no text, and expiry by the passage of time is not a change. A cursor does not survive a restore: take a new baseline then.', 'È letto dal registro e non prova nulla a livello forense: un fatto è mostrato com’è adesso, i fatti eliminati o cancellati non mostrano testo e la scadenza per il passare del tempo non è una modifica. Un cursore non sopravvive a un ripristino: in quel caso crea un nuovo punto di partenza.')}</p></details></div>`;
    let result = '';
    if (model) {
      if (model.mode === 'baseline') {
        result = `<section class="panel" aria-labelledby="base-h"><h2 id="base-h">${t('Baseline', 'Punto di partenza')}</h2><p>${t('No changes are listed yet. This is only a starting point: changes made from now on appear after it.', 'Non ci sono ancora modifiche elencate. Questo è solo un punto di partenza: le modifiche fatte da ora in poi compariranno dopo di esso.')}</p>
          <p class="mono small">${t('next cursor', 'cursore successivo')}: ${esc(model.next_cursor)}</p>
          <div class="actions">${link(qs({ collection, cursor: model.next_cursor }), t('Show changes from this point', 'Mostra le modifiche da questo punto'))} ${link(qs({ collection, since: '7d' }), t('Show the last 7 days', 'Mostra gli ultimi 7 giorni'))}</div></section>`;
      } else {
        const list = model.changes.length ? model.changes.map(c => entry(model.collection, c, t)).join('') : emptyState(t('No changes', 'Nessuna modifica'), t('Nothing was committed after this point.', 'Dopo questo punto non è stato registrato nulla.'));
        const next = qs({ collection, cursor: model.next_cursor, limit: limit || undefined });
        result = `<h2>${model.mode === 'since' ? t('Changes since your time', 'Modifiche dall’orario indicato') : t('Changes since the cursor', 'Modifiche dal cursore')} (${model.changes.length}${model.has_more ? '+' : ''})</h2>${list}
          <p class="muted small">${model.has_more ? t('There are more entries.', 'Ci sono altre voci.') : t('You are caught up.', 'Sei aggiornato.')}</p>
          <div class="actions">${link(next, model.has_more ? t('Next page', 'Pagina successiva') : t('Keep this point and check again later', 'Conserva questo punto e ricontrolla più tardi'))}</div><p class="mono small muted">${t('next cursor', 'cursore successivo')}: ${esc(model.next_cursor)}</p>`;
      }
    } else if (restart) result = `<p>${link(qs({ collection }), t('Start a new baseline', 'Crea un nuovo punto di partenza'))}</p>`;
    return deps.render({ title: t('Activity', 'Attività'), section: 'activity', index: `(06) ${t('Activity', 'Attività')}`, heading: t('Activity', 'Attività'),
       description: t('<span class="marker">What changed.</span> An owner view of the ledger feed, before any strict filtering applied to MCP responses.', '<span class="marker">Cosa è cambiato.</span> Una vista del proprietario sul registro delle modifiche, prima di qualsiasi filtro strict applicato alle risposte MCP.'), body: `${banner}${form}${result}`, notice: noticeFrom(url.searchParams, deps.language), error }, { status });
  });
}
