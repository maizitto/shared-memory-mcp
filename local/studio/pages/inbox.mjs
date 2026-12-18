/** Inbox: review proposals (approve, edit with digest, reject, approve what is shown) with advisory suggestions. */
import { esc, hidden, text, enc, factHref, link, pill, emptyState, metaList, preText, textArea, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { queryOne, one, many, redirect } from '../http.mjs';
import { MAX_CONTENT } from '../../../src/memory/ledger.mjs';

export const nav = { id: 'inbox', label: 'Inbox', href: '/inbox', order: 3 };
const SHOWN_MAX = 60;
const RELATION = { unchanged: 'same text', identical: 'identical', possible_conflict: 'possible conflict', near_duplicate: 'near duplicate' };

function suggestionsBlock(s, collection) {
  if (!s) return '';
  const rows = s.matches.map(m => `<li>${pill(RELATION[m.relation] ?? m.relation, m.relation === 'possible_conflict' ? 'pending' : 'blocked')} ${link(factHref(collection, m.id), m.id)} <span class="mono small">(v${esc(m.version)}, ${esc(m.similarity)})</span>${m.reasons?.length ? ` — ${m.reasons.map(text).join('; ')}` : ''}<br><span class="muted small">${text(m.suggestion)}</span></li>`);
  const explicit = (s.explicit_conflicts ?? []).map(c => `<li>${pill('explicit conflict', 'pending')} ${text(c.type)} ${text(c.direction)} ${link(factHref(collection, c.target_id), c.target_id)} <span class="mono small">(v${esc(c.target_version ?? '?')})</span><br><span class="muted small">If approved, both facts will show as contested. Resolve by editing/removing links or by deleting one fact.</span></li>`);
  return `<aside class="notice notice-warn" aria-label="Advice for this proposal"><strong>Advice, not a decision.</strong> <span class="small">${text(s.note)}</span><ul class="content-list">${[...rows, ...explicit].join('')}</ul></aside>`;
}

const evidenceValue = value => text(typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));

function evidenceBlock(command) {
  const parts = [];
  if (Array.isArray(command.links)) {
    const items = command.links.length
      ? command.links.map(link => `<li>${text(String(link?.type ?? ''))} -&gt; ${text(String(link?.target_id ?? ''))}</li>`).join('')
      : '<li class="muted">(none)</li>';
    parts.push(`<div class="eyebrow">Links</div><ul class="content-list">${items}</ul>`);
  }
  if (Array.isArray(command.witnesses)) {
    const items = command.witnesses.length
      ? command.witnesses.map(witness => {
        const fields = Object.entries(witness ?? {}).filter(([key]) => key !== 'kind')
          .map(([key, value]) => ` <span class="mono">${esc(key)}=${evidenceValue(value)}</span>`).join('');
        return `<li>${text(String(witness?.kind ?? ''))}${fields}</li>`;
      }).join('')
      : '<li class="muted">(none)</li>';
    parts.push(`<div class="eyebrow">Witnesses</div><ul class="content-list">${items}</ul>`);
  }
  return parts.length ? `<div class="evidence">${parts.join('')}</div>` : '';
}

function card(p, csrf, presenceOnly) {
  const c = p.command, put = c.operation === 'put';
  const badge = p.problem ? pill('cannot apply', 'blocked') : pill('pending', 'pending');
  const meta = metaList([
    ['Collection', text(p.collection)], ['Proposed by', text(p.creator)], ['Version', `from v${esc(c.expected_version)}`],
    put && ['Source', text(c.source)], put && ['Valid from', text(c.valid_from)], put && ['Valid until', text(c.expires_at ?? 'No expiry')],
    ['Review by', esc(new Date(p.expires_at_ms).toISOString())], ['Digest', `<span class="mono">${esc(p.digest.slice(0, 12))}</span>`]]);
  const body = put
    ? (p.current
      ? `<div class="diff"><div><span class="eyebrow">Current (v${esc(c.expected_version)})</span>${preText(p.current.content)}</div><div><span class="eyebrow">Proposed</span>${preText(c.content)}</div></div>`
      : `<span class="eyebrow">Proposed text</span>${preText(c.content)}`)
    : (p.current ? `<span class="eyebrow">Will mark deleted (v${esc(c.expected_version)})</span>${preText(p.current.content)}` : '');
  const evidence = evidenceBlock(c);
  const id = `p-${esc(p.id)}`;
  const reject = `<form method="post" action="/inbox/reject">${hidden({ csrf, collection: p.collection, proposal_id: p.id })}<button class="button button-outline">Reject</button></form>`;
  const controls = p.problem
    ? `<p class="mono small">${text(p.problem)}</p><div class="actions">${reject}</div>`
    : `<div class="actions"><form method="post" action="/inbox/approve">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest })}<button class="button button-dark">Approve and save</button></form>${reject}</div>
       ${put && !presenceOnly ? `<details><summary>Edit text before saving</summary><form method="post" action="/inbox/edit">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest })}
         ${textArea({ id: `${id}-content`, name: 'content', value: c.content, label: 'Edited text', rows: 5, maxlength: MAX_CONTENT, required: true })}
         <div class="actions"><button class="button button-dark">Save edited fact</button></div></form></details>` : ''}`;
  return `<article class="panel" aria-labelledby="${id}-h"><div class="panel-head"><h3 id="${id}-h">${text(c.fact_id)}</h3>${badge}</div>${meta}${suggestionsBlock(p.suggestions, p.collection)}${body}${evidence}${controls}</article>`;
}

export function mount(router, deps) {
  router.get('/inbox', async ({ url }) => {
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all);
    const model = await deps.readModel.inboxModel(deps.db, principal, { collection: collection || undefined });
    const ready = Map.groupBy(model.items.filter(p => !p.problem), p => p.collection);
    const bulk = deps.presenceOnly ? '' : [...ready].filter(([, list]) => list.length > 1).map(([col, list]) => {
      const shown = list.slice(0, SHOWN_MAX);
      return `<form method="post" action="/inbox/approve-all">${hidden({ csrf: deps.csrf, collection: col })}${shown.map(p => `<input type="hidden" name="item" value="${esc(`${p.id}:${p.digest}`)}">`).join('')}
        <button class="button button-outline">Approve the ${shown.length} shown in ${esc(col)}</button></form>`;
    }).join('');
    const filters = all.length > 1 ? `<form class="filters" method="get" action="/inbox" aria-label="Filter proposals">${collectionSelect({ id: 'filter-collection', collections: all, selected: collection, all: true }).replace('name="filter-collection"', 'name="collection"')}<button class="button button-outline">Filter</button></form>` : '';
    const body = `${filters}
      <h2>Waiting (${model.items.length})</h2>
      ${deps.presenceOnly ? '<p class="muted small">Presence confirmation is available for one unedited proposal at a time. Requests are not queued.</p>' : ''}
      ${model.items.length ? model.items.map(p => card(p, deps.csrf, deps.presenceOnly)).join('') : emptyState('Nothing is waiting', 'When an assistant proposes a fact, or you import a file, it shows up here for you to approve, edit or reject.')}
      ${bulk ? `<h2>Approve everything shown</h2><p class="muted small">Only the proposals listed above, exactly as displayed. A proposal that changed meanwhile is skipped.</p><div class="actions">${bulk}</div>` : ''}`;
    return deps.render({ title: 'Inbox', section: 'inbox', index: '(03) Inbox', heading: 'Inbox',
      description: '<span class="marker">Nothing is memory until you approve it.</span> Each approval is bound to the exact text and digest you see.', body, notice: noticeFrom(url.searchParams) });
  });

  const back = '<p><a class="button button-outline" href="/inbox">Back to Inbox</a></p>';
  const fail = (result, extra = '') => deps.render({ title: 'Not done', section: 'inbox', index: '(03) Inbox', heading: 'Not done', error: result.message, body: `${extra}${back}` }, { status: result.status });
  const ids = form => ({ collection: one(form, 'collection') ?? '', proposal_id: one(form, 'proposal_id') ?? '', expected_digest: one(form, 'expected_digest') ?? '' });

  router.post('/inbox/approve', async ({ form, approvalOptions }) => {
    if (deps.presenceOnly && !approvalOptions?.presence) throw new deps.errors.StudioError('PRESENCE_CONFIGURATION_INVALID');
    const result = await deps.actions.inboxApprove(deps.db, await deps.principal(), ids(form), approvalOptions ?? deps.signerOptions?.() ?? {});
    if (!result.ok) return fail(result);
    if (result.outcome === 'saved') return redirect(noticeUrl('/inbox', result.signing_warning ? 'approved_unsigned' : 'approved'));
    return redirect(noticeUrl('/inbox', result.outcome));
  });
  router.post('/inbox/edit', async ({ form }) => {
    const input = { ...ids(form), content: one(form, 'content') ?? '' };
    const result = await deps.actions.inboxEdit(deps.db, await deps.principal(), input, deps.signerOptions?.() ?? {});
    if (!result.ok) return fail(result, result.code === 'INVALID_TEXT' ? `<p class="muted small">Your text was not saved. The proposal is unchanged and still waiting.</p>` : '');
    return redirect(noticeUrl('/inbox', result.signing_warning ? 'approved_unsigned' : 'edited'));
  });
  router.post('/inbox/reject', async ({ form }) => {
    const result = await deps.actions.inboxReject(deps.db, await deps.principal(), ids(form), deps.signerOptions?.() ?? {});
    return result.ok ? redirect(noticeUrl('/inbox', result.outcome)) : fail(result);
  });
  router.post('/inbox/approve-all', async ({ form }) => {
    const result = await deps.actions.inboxApproveAll(deps.db, await deps.principal(), { collection: one(form, 'collection') ?? '', items: many(form, 'item', SHOWN_MAX) }, deps.signerOptions?.() ?? {});
    if (!result.ok) return fail(result);
    if (result.signing_warning) return redirect(noticeUrl('/inbox', 'approved_unsigned'));
    return redirect(noticeUrl('/inbox', 'bulk', result));
  });
}
