/** Activity: the change feed (get_memory_changes). Not an audit log. Tombstones carry no text; updates carry a diff. */
import { esc, hidden, text, enc, factHref, link, pill, emptyState, metaList, preText, textInput, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';
import { queryOne } from '../http.mjs';

export const nav = { id: 'activity', label: 'Activity', href: '/activity', order: 5 };

const qs = params => `/activity?${new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== ''))}`;

function diffBlock(diff) {
  if (!diff) return '';
  const lines = diff.map(d => `<li class="${d.type === 'add' ? 'diff-add' : d.type === 'del' ? 'diff-del' : ''}"><span class="visually-hidden">${d.type === 'add' ? 'Added: ' : d.type === 'del' ? 'Removed: ' : 'Unchanged: '}</span><span aria-hidden="true">${d.type === 'add' ? '+ ' : d.type === 'del' ? '− ' : '  '}</span>${text(d.text)}</li>`);
  return `<span class="eyebrow">Changes from the previous version</span><ul class="diff-lines">${lines.join('')}</ul>`;
}

function entry(col, c) {
  const head = (kind) => `<div class="panel-head"><h3>${c.change === 'deleted' ? esc(c.id) : link(factHref(col, c.id), c.id)}</h3><span>${kind}${c.version ? ` ${pill(`v${c.version}`)}` : ''}</span></div>`;
  if (c.change === 'deleted') return `<article class="panel">${head(pill('deleted', 'deleted'))}<p class="muted">Deleted or erased. Studio shows no text for it.</p></article>`;
  if (c.change === 'inactive') return `<article class="panel">${head(pill(c.reason === 'expired' ? 'expired' : 'not yet valid', 'stale'))}<p class="muted">Not valid right now. No text shown in the feed; open the fact to read it.</p></article>`;
  return `<article class="panel">${head(pill(c.change, c.change === 'created' ? 'current' : 'pending'))}
    ${metaList([['Source', text(c.source)], ['Actor', text(c.actor)], ['Recorded', text(c.recorded_at_utc)], ['Valid from', text(c.valid_from)], ['Valid until', text(c.expires_at ?? 'No expiry')]])}
    ${diffBlock(c.diff)}${preText(c.content)}</article>`;
}

export function mount(router, deps) {
  router.get('/activity', async ({ url }) => {
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all) || all[0];
    const since = queryOne(url, 'since') ?? '', cursor = queryOne(url, 'cursor') ?? '', limit = queryOne(url, 'limit') ?? '';
    let model, error, status = 200, restart = false;
    try { model = await deps.readModel.activityModel(deps.db, principal, { collection, since, cursor, limit }); }
    catch (e) {
      const d = deps.errors.describeError(e);
      if (d.status >= 500) throw e;
      error = d.message; status = d.status; restart = d.code === 'INVALID_CURSOR' || d.code === 'INVALID_SINCE';
    }
    const form = `<form class="filters" method="get" action="/activity" aria-label="Choose what to show">
      ${collectionSelect({ id: 'filter-collection', collections: all, selected: collection }).replace('name="filter-collection"', 'name="collection"')}
      ${textInput({ id: 'since', name: 'since', value: since, label: 'Since', placeholder: '24h, 7d or 2026-12-01', attrs: 'autocomplete="off"' })}
      ${textInput({ id: 'cursor', name: 'cursor', value: cursor, label: 'Cursor (from a previous page)', attrs: 'autocomplete="off" spellcheck="false"' })}
      ${textInput({ id: 'limit', name: 'limit', type: 'number', value: limit, label: 'Entries per page', placeholder: '20', attrs: 'min="1" max="50" inputmode="numeric"' })}
      <button class="button button-dark">Show</button></form>`;
    const banner = `<p class="notice" role="note"><strong>Activity is a change feed, not an audit log.</strong> It is read from the ledger and proves nothing forensically: a fact is shown as it is now, deleted or erased facts show no text, and expiry by the passage of time is not a change. A cursor does not survive a restore: take a new baseline then.</p>`;
    let result = '';
    if (model) {
      if (model.mode === 'baseline') {
        result = `<section class="panel" aria-labelledby="base-h"><h2 id="base-h">Baseline</h2><p>No changes are listed yet. This is only a starting point: changes made from now on appear after it.</p>
          <p class="mono small">next cursor: ${esc(model.next_cursor)}</p>
          <div class="actions">${link(qs({ collection, cursor: model.next_cursor }), 'Show changes from this point')} ${link(qs({ collection, since: '7d' }), 'Show the last 7 days')}</div></section>`;
      } else {
        const list = model.changes.length ? model.changes.map(c => entry(model.collection, c)).join('') : emptyState('No changes', 'Nothing was committed after this point.');
        const next = qs({ collection, cursor: model.next_cursor, limit: limit || undefined });
        result = `<h2>${model.mode === 'since' ? 'Changes since your time' : 'Changes since the cursor'} (${model.changes.length}${model.has_more ? '+' : ''})</h2>${list}
          <p class="muted small">${model.has_more ? 'There are more entries.' : 'You are caught up.'}</p>
          <div class="actions">${link(next, model.has_more ? 'Next page' : 'Keep this point and check again later')}</div><p class="mono small muted">next cursor: ${esc(model.next_cursor)}</p>`;
      }
    } else if (restart) result = `<p>${link(qs({ collection }), 'Start a new baseline')}</p>`;
    return deps.render({ title: 'Activity', section: 'activity', index: '(05) Activity', heading: 'Activity',
      description: '<span class="marker">What changed.</span> The same feed an assistant reads with <span class="mono">get_memory_changes</span>.', body: `${banner}${form}${result}`, notice: noticeFrom(url.searchParams), error }, { status });
  });
}
