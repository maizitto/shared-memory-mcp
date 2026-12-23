/** Inbox: review proposals (approve, edit with digest, reject, approve what is shown) with advisory suggestions. */
import { esc, englishText, hidden, text, enc, factHref, link, pill, emptyState, metaList, preText, timestamp, textArea, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { queryOne, one, many, redirect } from '../http.mjs';
import { MAX_CONTENT } from '../../../src/memory/ledger.mjs';

export const nav = { id: 'inbox', label: 'Inbox', href: '/inbox', order: 1 };
const SHOWN_MAX = 60;
const RELATION = { unchanged: 'same text', identical: 'identical', possible_conflict: 'possible conflict', near_duplicate: 'near duplicate' };
const RELATION_IT = { unchanged: 'stesso testo', identical: 'identico', possible_conflict: 'possibile conflitto', near_duplicate: 'quasi duplicato' };
const tr = language => (en, it) => (language === 'it' ? it : en);

function suggestionsBlock(s, collection, t) {
  if (!s) return '';
  const rows = s.matches.map(m => `<li>${pill((t(RELATION, RELATION_IT))[m.relation] ?? m.relation, m.relation === 'possible_conflict' ? 'pending' : 'blocked')} ${link(factHref(collection, m.id), m.id)} <span class="mono small">(v${esc(m.version)}, ${t('similarity', 'somiglianza')} ${esc(m.similarity)})</span>${m.reasons?.length ? ` — ${m.reasons.map(r => englishText(r, t)).join('; ')}` : ''}<br><span class="muted small">${englishText(m.suggestion, t)}</span></li>`);
  const explicit = (s.explicit_conflicts ?? []).map(c => `<li>${pill(t('explicit conflict', 'conflitto esplicito'), 'pending')} ${text(c.type)} ${text(c.direction)} ${link(factHref(collection, c.target_id), c.target_id)} <span class="mono small">(v${esc(c.target_version ?? '?')})</span><br><span class="muted small">${t('If approved, both facts will show as contested. Resolve by editing/removing links or by deleting one fact.', 'Se approvato, entrambi i fatti risulteranno contestati. Risolvi modificando o rimuovendo i link, oppure eliminando uno dei fatti.')}</span></li>`);
  return `<aside class="notice notice-warn" aria-label="${t('Advice for this proposal', 'Consiglio per questa proposta')}"><strong>${t('Advice, not a decision.', 'Un consiglio, non una decisione.')}</strong> <span class="small">${englishText(s.note, t)}</span><ul class="content-list">${[...rows, ...explicit].join('')}</ul></aside>`;
}

const evidenceValue = value => text(typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));

function evidenceBlock(command, t) {
  const parts = [];
  if (Array.isArray(command.links)) {
    const items = command.links.length
      ? command.links.map(link => `<li>${text(String(link?.type ?? ''))} -&gt; ${text(String(link?.target_id ?? ''))}</li>`).join('')
      : `<li class="muted">${t('(none)', '(nessuno)')}</li>`;
    parts.push(`<div class="eyebrow">${t('Links', 'Link')}</div><ul class="content-list">${items}</ul>`);
  }
  if (Array.isArray(command.witnesses)) {
    const items = command.witnesses.length
      ? command.witnesses.map(witness => {
        const fields = Object.entries(witness ?? {}).filter(([key]) => key !== 'kind')
          .map(([key, value]) => ` <span class="mono">${esc(key)}=${evidenceValue(value)}</span>`).join('');
        return `<li>${text(String(witness?.kind ?? ''))}${fields}</li>`;
      }).join('')
      : `<li class="muted">${t('(none)', '(nessuno)')}</li>`;
    parts.push(`<div class="eyebrow">${t('Witnesses', 'Testimoni')}</div><ul class="content-list">${items}</ul>`);
  }
  return parts.length ? `<div class="evidence">${parts.join('')}</div>` : '';
}

function card(p, csrf, presenceOnly, t) {
  const c = p.command, put = c.operation === 'put';
  const statusPill = p.problem ? pill(t('cannot apply', 'non applicabile'), 'blocked') : pill(t('pending', 'in attesa'), 'pending');
  const badge = put ? statusPill : `<span>${statusPill} ${pill(t('deletion', 'eliminazione'), 'danger')}</span>`;
  const meta = metaList([
    [t('Collection', 'Collezione'), text(p.collection)], [t('Proposed by', 'Proposto da'), text(p.creator)], [t('Version', 'Versione'), `${t('from', 'da')} v${esc(c.expected_version)}`],
    put && [t('Source', 'Fonte'), text(c.source)], put && [t('Valid from', 'Valido dal'), timestamp(c.valid_from, { exact: true })], put && [t('Valid until', 'Valido fino al'), c.expires_at != null ? timestamp(c.expires_at, { exact: true }) : text(t('No expiry', 'Nessuna scadenza'))],
    [t('Review by', 'Da rivedere entro'), timestamp(new Date(p.expires_at_ms).toISOString())], ['Digest', `<span class="mono">${esc(p.digest.slice(0, 12))}</span>`]]);
  const body = put
    ? (p.current
      ? `<div class="diff"><div><span class="eyebrow">${t('Current', 'Corrente')} (v${esc(c.expected_version)})</span>${preText(p.current.content, 'diff-current')}</div><div><span class="eyebrow">${t('Proposed', 'Proposto')}</span>${preText(c.content, 'proposed-text')}</div></div>`
      : `<span class="eyebrow">${t('Proposed text', 'Testo proposto')}</span>${preText(c.content, 'proposed-text')}`)
    : (p.current ? `<span class="eyebrow">${t('Will mark deleted', 'Verrà segnato come eliminato')} (v${esc(c.expected_version)})</span>${preText(p.current.content, 'proposed-text')}` : '');
  const evidence = evidenceBlock(c, t);
  const id = `p-${esc(p.id)}`;
  const reject = `<form method="post" action="/inbox/reject">${hidden({ csrf, collection: p.collection, proposal_id: p.id })}<button class="button button-outline" aria-describedby="${id}-h">${t('Reject', 'Rifiuta')}</button></form>`;
  const controls = p.problem
    ? `<p class="mono small">${text(p.problem)}</p><div class="actions">${reject}</div>`
    : `<div class="actions"><form method="post" action="/inbox/approve">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest })}<button class="button ${put ? 'button-dark' : 'button-danger'}" aria-describedby="${id}-h">${put ? t('Approve and save', 'Approva e salva') : t('Approve deletion', 'Approva eliminazione')}</button></form>${reject}</div>
       ${put && !presenceOnly ? `<details><summary>${t('Edit text before saving', 'Modifica il testo prima di salvare')}</summary><form method="post" action="/inbox/edit">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest })}
         ${textArea({ id: `${id}-content`, name: 'content', value: c.content, label: t('Edited text', 'Testo modificato'), rows: 5, maxlength: MAX_CONTENT, required: true })}
         <div class="actions"><button class="button button-dark">${t('Save edited fact', 'Salva il fatto modificato')}</button></div></form></details>` : ''}`;
  return `<article class="panel" aria-labelledby="${id}-h"><div class="panel-head"><h3 id="${id}-h">${text(c.fact_id)}</h3>${badge}</div>${body}${suggestionsBlock(p.suggestions, p.collection, t)}${evidence}${meta}${controls}</article>`;
}

export function mount(router, deps) {
  router.get('/inbox', async ({ url }) => {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all);
    const model = await deps.readModel.inboxModel(deps.db, principal, { collection: collection || undefined });
    const ready = Map.groupBy(model.items.filter(p => !p.problem), p => p.collection);
    const bulk = deps.presenceOnly ? '' : [...ready].filter(([, list]) => list.length > 1).map(([col, list]) => {
      const shown = list.slice(0, SHOWN_MAX);
      const deletions = shown.filter(p => p.command.operation !== 'put').length;
      const enDel = deletions === 1 ? '1 deletion' : `${deletions} deletions`;
      const itDel = deletions === 1 ? 'inclusa 1 eliminazione' : `incluse ${deletions} eliminazioni`;
      const label = deletions
        ? t(`Approve the ${shown.length} shown in ${esc(col)}, including ${enDel}`, `Approva le ${shown.length} mostrate in ${esc(col)}, ${itDel}`)
        : t(`Approve the ${shown.length} shown in ${esc(col)}`, `Approva le ${shown.length} mostrate in ${esc(col)}`);
      return `<form method="post" action="/inbox/approve-all">${hidden({ csrf: deps.csrf, collection: col })}${shown.map(p => `<input type="hidden" name="item" value="${esc(`${p.id}:${p.digest}`)}">`).join('')}
        <button class="button button-outline">${label}</button></form>`;
    }).join('');
    const filters = all.length > 1 ? `<form class="filters" method="get" action="/inbox" aria-label="${t('Filter proposals', 'Filtra le proposte')}">${collectionSelect({ language: deps.language, id: 'filter-collection', collections: all, selected: collection, all: true, label: t('Collection', 'Collezione') }).replace('name="filter-collection"', 'name="collection"')}<button class="button button-outline">${t('Filter', 'Filtra')}</button></form>` : '';
    const body = `${filters}
      <h2>${t('Waiting', 'In attesa')} (${model.items.length})</h2>
      ${deps.presenceOnly ? `<p class="muted small">${t('Presence confirmation is available for one unedited proposal at a time. Requests are not queued.', 'La conferma di presenza è disponibile per una sola proposta non modificata alla volta. Le richieste non vengono messe in coda.')}</p>` : ''}
      ${model.items.length ? model.items.map(p => card(p, deps.csrf, deps.presenceOnly, t)).join('') : emptyState(t('Nothing is waiting', 'Nulla in attesa'), t('When an assistant proposes a fact, or you import a file, it shows up here for you to approve, edit or reject.', 'Quando un assistente propone un fatto, o importi un file, compare qui per essere approvato, modificato o rifiutato.'))}
      ${bulk ? `<h2>${t('Approve everything shown', 'Approva tutto ciò che è mostrato')}</h2><p class="muted small">${t('Only the proposals listed above, exactly as displayed. A proposal that changed meanwhile is skipped.', 'Solo le proposte elencate sopra, esattamente come mostrate. Una proposta cambiata nel frattempo viene saltata.')}</p><div class="actions">${bulk}</div>` : ''}`;
    return deps.render({ title: 'Inbox', section: 'inbox', index: '(01) Inbox', heading: 'Inbox',
      description: t('<span class="marker">Nothing is memory until you approve it.</span> Each approval is bound to the exact text and digest you see.', '<span class="marker">Nulla diventa memoria finché non lo approvi.</span> Ogni approvazione è legata al testo e al digest esatti che vedi.'), body, notice: noticeFrom(url.searchParams, deps.language) });
  });

  const fail = (result, extra = '') => {
    const t = tr(deps.language);
    const back = `<p><a class="button button-outline" href="/inbox">${t('Back to Inbox', 'Torna all’Inbox')}</a></p>`;
    return deps.render({ title: t('Not done', 'Non eseguito'), section: 'inbox', index: '(01) Inbox', heading: t('Not done', 'Non eseguito'), error: deps.errors.resultError(result, deps.language), body: `${extra}${back}` }, { status: result.status });
  };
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
    if (!result.ok) return fail(result, result.code === 'INVALID_TEXT' ? `<p class="muted small">${tr(deps.language)('Your text was not saved. The proposal is unchanged and still waiting.', 'Il tuo testo non è stato salvato. La proposta è invariata e resta in attesa.')}</p>` : '');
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
