/** Inbox: review proposals (approve, edit with digest, reject, approve what is shown) with advisory suggestions. */
import { esc, englishText, hidden, text, enc, factHref, link, pill, emptyState, metaList, preText, diffPre, clip, timestamp, textArea, textInput, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { queryOne, one, many, redirect } from '../http.mjs';
import { wordDiff } from '../read-model.mjs';
import { MAX_CONTENT } from '../../../src/memory/ledger.mjs';
import { MAX_REASON } from '../../proposal-outcomes.mjs';
import { mountPreview, previewBlock } from '../preview-view.mjs';

export const nav = { id: 'inbox', label: 'Inbox', href: '/inbox', order: 1 };
const SHOWN_MAX = 60;
const RELATION = { unchanged: 'same text', identical: 'identical', possible_conflict: 'possible conflict', near_duplicate: 'near duplicate' };
const RELATION_IT = { unchanged: 'stesso testo', identical: 'identico', possible_conflict: 'possibile conflitto', near_duplicate: 'quasi duplicato' };
const MATCH_ADVICE = {
  unchanged: 'Same text as the current version.',
  identical: 'This looks already covered by the fact below; reject it if it adds nothing.',
  near_duplicate: 'This looks already covered by the fact below; reject it if it adds nothing.',
  possible_conflict: 'Same topic, but may differ. Check which one is right; approving keeps both facts.'
};
const MATCH_ADVICE_IT = {
  unchanged: 'Stesso testo della versione corrente.',
  identical: 'Sembra già coperto dal fatto qui sotto; rifiutalo se non aggiunge nulla.',
  near_duplicate: 'Sembra già coperto dal fatto qui sotto; rifiutalo se non aggiunge nulla.',
  possible_conflict: 'Stesso argomento, ma può differire. Verifica quale sia corretto; approvando restano entrambi i fatti.'
};
const tr = language => (en, it) => (language === 'it' ? it : en);
const inboxBackHref = returnCollection => (returnCollection ? `/inbox?collection=${enc(returnCollection)}` : '/inbox');
const inboxNoticeUrl = (code, counts = {}, fact = null, returnCollection = '') => {
  const url = noticeUrl('/inbox', code, counts, fact);
  return returnCollection ? `${url}&collection=${enc(returnCollection)}` : url;
};
const linksKey = links => {
  const list = Array.isArray(links) ? links : [];
  return JSON.stringify(list.map(l => [String(l?.type ?? ''), String(l?.target_id ?? '')]).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])));
};
const formatLinks = (links, t) => {
  const list = Array.isArray(links) ? links : [];
  if (!list.length) return text(t('none', 'nessuno'));
  return list.map(l => `${text(String(l?.type ?? ''))} -&gt; ${text(String(l?.target_id ?? ''))}`).join(', ');
};
function problemText(problem, t) {
  const s = String(problem ?? '');
  if (s === 'this ID was deleted and cannot be rewritten') {
    return esc(t('This ID was deleted and cannot be rewritten. Reject it.', 'Questo ID è stato eliminato e non può essere riscritto. Rifiutala.'));
  }
  const versionMatch = /^starts from version (\d+), but the current version is (\d+)$/.exec(s);
  if (versionMatch) {
    return esc(t(
      `Starts from version ${versionMatch[1]}, but the current version is ${versionMatch[2]}. Reject it and ask the assistant to propose it again.`,
      `Parte dalla versione ${versionMatch[1]}, ma la versione corrente è ${versionMatch[2]}. Rifiutala e chiedi all’assistente di riproporla.`
    ));
  }
  if (s === 'there is no fact to delete') {
    return esc(t(
      'There is no fact to delete. Reject it and ask the assistant to propose it again.',
      'Non esiste alcun fatto da eliminare. Rifiutala e chiedi all’assistente di riproporla.'
    ));
  }
  return englishText(s, t);
}

function suggestionsBlock(s, collection, t) {
  if (!s) return '';
  const adviceMap = t(MATCH_ADVICE, MATCH_ADVICE_IT);
  const rows = s.matches.map(m => {
    const advice = Object.hasOwn(adviceMap, m.relation) ? esc(adviceMap[m.relation]) : englishText(m.suggestion, t);
    const matchedText = typeof m.content === 'string' ? preText(clip(m.content, 600)) : '';
    return `<li>${pill((t(RELATION, RELATION_IT))[m.relation] ?? m.relation, m.relation === 'possible_conflict' ? 'pending' : 'blocked')} ${link(factHref(collection, m.id), m.id)} <span class="mono small">(v${esc(m.version)}, ${t('similarity', 'somiglianza')} ${esc(m.similarity)})</span>${m.reasons?.length ? ` — ${m.reasons.map(r => englishText(r, t)).join('; ')}` : ''}<br><span class="muted small">${advice}</span>${matchedText}</li>`;
  });
  const explicit = (s.explicit_conflicts ?? []).map(c => `<li>${pill(t('explicit conflict', 'conflitto esplicito'), 'pending')} ${text(c.type)} ${text(c.direction)} ${link(factHref(collection, c.target_id), c.target_id)} <span class="mono small">(v${esc(c.target_version ?? '?')})</span><br><span class="muted small">${t('If approved, both facts will show as contested. Resolve by editing/removing links or by deleting one fact.', 'Se approvato, entrambi i fatti risulteranno contestati. Risolvi modificando o rimuovendo i link, oppure eliminando uno dei fatti.')}</span></li>`);
  const general = t('Nothing was merged or approved: you decide. Explicit conflicts become contested only if you approve a version that keeps the conflicting link.', 'Nulla è stato unito o approvato: decidi tu. I conflitti espliciti diventano contestati solo se approvi una versione che mantiene il link in conflitto.');
  return `<aside class="notice notice-warn" aria-label="${t('Advice for this proposal', 'Consiglio per questa proposta')}"><strong>${t('Advice, not a decision.', 'Un consiglio, non una decisione.')}</strong> <span class="small">${esc(general)}</span><ul class="content-list">${[...rows, ...explicit].join('')}</ul></aside>`;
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

const reasonHelp = t => t(
  'Optional. Assistants connected to this collection can read it.',
  'Facoltativo. Gli assistenti collegati a questa collezione possono leggerlo.'
);

function priorRejectionBlock(pr, t) {
  if (!pr) return '';
  const when = timestamp(pr.rejected_at);
  let sentence;
  if (pr.match === 'same_text') sentence = t(`You rejected this same text on ${when}.`, `Hai rifiutato questo stesso testo il ${when}.`);
  else if (pr.match === 'same_fact_id') sentence = t(`You rejected another text for this ID on ${when}.`, `Hai rifiutato un altro testo per questo ID il ${when}.`);
  else if (pr.match === 'same_deletion') sentence = t(`You rejected deleting this fact on ${when}.`, `Hai rifiutato l’eliminazione di questo fatto il ${when}.`);
  else sentence = t(`You rejected a similar proposal on ${when}.`, `Hai rifiutato una proposta simile il ${when}.`);
  const reason = pr.reason ? ` <span class="small">${t('Reason', 'Motivo')}: ${text(pr.reason)}</span>` : '';
  return `<aside class="notice notice-warn" aria-label="${t('Previous rejection', 'Rifiuto precedente')}"><strong>${t('Advice, not a decision.', 'Un consiglio, non una decisione.')}</strong> ${sentence}${reason}</aside>`;
}

function waitingTwinsBlock(twins, renderedIds, t) {
  if (!Array.isArray(twins) || !twins.length) return '';
  const items = twins.map(tw => renderedIds.has(tw.proposal_id)
    ? `<a href="#p-${esc(tw.proposal_id)}-h">${text(tw.fact_id)}</a>`
    : text(tw.fact_id)).join(', ');
  return `<aside class="notice notice-warn" aria-label="${t('Similar waiting proposals', 'Proposte simili in attesa')}">${t('Similar proposal waiting:', 'Proposta simile in attesa:')} ${items}</aside>`;
}

function card(p, csrf, presenceOnly, t, returnCollection = '', preview = '', renderedIds = new Set()) {
  const c = p.command, put = c.operation === 'put';
  const statusPill = p.problem ? pill(t('cannot apply', 'non applicabile'), 'blocked') : pill(t('pending', 'in attesa'), 'pending');
  const badge = put ? statusPill : `<span>${statusPill} ${pill(t('deletion', 'eliminazione'), 'danger')}</span>`;
  const was = html => ` <span class="muted small">· ${t('was', 'prima')}: ${html}</span>`;
  const updating = put && Boolean(p.current);
  const sourceChanged = updating && (p.current.source ?? null) !== (c.source ?? null);
  const sourceValue = (c.source != null && c.source !== '' ? text(c.source) : text(t('none', 'nessuno')))
    + (sourceChanged ? was(p.current.source != null && p.current.source !== '' ? text(p.current.source) : text(t('none', 'nessuno'))) : '');
  const validFromChanged = updating && (p.current.valid_from ?? null) !== (c.valid_from ?? null);
  const validFromValue = (c.valid_from != null && c.valid_from !== '' ? timestamp(c.valid_from, { exact: true }) : text(t('none', 'nessuno')))
    + (validFromChanged ? was(p.current.valid_from != null && p.current.valid_from !== '' ? timestamp(p.current.valid_from, { exact: true }) : text(t('none', 'nessuno'))) : '');
  const expiresChanged = updating && (p.current.expires_at ?? null) !== (c.expires_at ?? null);
  const expiresValue = (c.expires_at != null && c.expires_at !== '' ? timestamp(c.expires_at, { exact: true }) : text(t('No expiry', 'Nessuna scadenza')))
    + (expiresChanged ? was(p.current.expires_at != null && p.current.expires_at !== '' ? timestamp(p.current.expires_at, { exact: true }) : text(t('No expiry', 'Nessuna scadenza'))) : '');
  const linksChanged = updating && linksKey(p.current.links) !== linksKey(c.links);
  const versionLabel = put && c.expected_version === 0 ? t('new fact', 'nuovo fatto') : `${t('from', 'da')} v${esc(c.expected_version)}`;
  const meta = metaList([
    put && [t('Source', 'Fonte'), sourceValue],
    [t('Proposed by', 'Proposto da'), text(p.creator)],
    [t('Version', 'Versione'), versionLabel],
    put && [t('Valid from', 'Valido dal'), validFromValue],
    put && [t('Valid until', 'Valido fino al'), expiresValue],
    linksChanged && [t('Links', 'Link'), `${formatLinks(c.links, t)}${was(formatLinks(p.current.links, t))}`],
    [t('Collection', 'Collezione'), text(p.collection)],
    [t('Review by', 'Da rivedere entro'), timestamp(new Date(p.expires_at_ms).toISOString())],
    ['Digest', `<span class="mono">${esc(p.digest.slice(0, 12))}</span>`]
  ]);
  let body;
  if (put) {
    if (p.current) {
      const diff = wordDiff(p.current.content, c.content);
      const currentPre = diff ? diffPre(diff.previous, 'diff-current') : preText(p.current.content, 'diff-current');
      const proposedPre = diff ? diffPre(diff.current, 'proposed-text') : preText(c.content, 'proposed-text');
      body = `<div class="diff"><div><span class="eyebrow">${t('Current', 'Corrente')} (v${esc(c.expected_version)})</span>${currentPre}</div><div><span class="eyebrow">${t('Proposed', 'Proposto')}</span>${proposedPre}</div></div>`;
    } else {
      body = `<span class="eyebrow">${t('Proposed text', 'Testo proposto')}</span>${preText(c.content, 'proposed-text')}`;
    }
  } else {
    body = p.current ? `<span class="eyebrow">${t('Will mark deleted', 'Verrà segnato come eliminato')} (v${esc(c.expected_version)})</span>${preText(p.current.content, 'proposed-text')}` : '';
  }
  const evidence = evidenceBlock(c, t);
  const id = `p-${esc(p.id)}`;
  const isUpdateOrDelete = !put || c.expected_version > 0;
  const heading = isUpdateOrDelete && p.current ? link(factHref(p.collection, c.fact_id), c.fact_id) : text(c.fact_id);
  const returnHidden = returnCollection ? { return_collection: returnCollection } : {};
  const reasonField = textInput({
    id: `${id}-reason`,
    name: 'reason',
    label: t('Reason (optional)', 'Motivo (facoltativo)'),
    maxlength: MAX_REASON,
    hint: reasonHelp(t)
  });
  const reject = `<form class="reject-form" method="post" action="/inbox/reject">${hidden({ csrf, collection: p.collection, proposal_id: p.id, ...returnHidden })}<button class="button button-outline" aria-describedby="${id}-h">${t('Reject', 'Rifiuta')}</button><details><summary>${t('Add a reason', 'Aggiungi un motivo')}</summary>${reasonField}</details></form>`;
  const controls = p.problem
    ? `<p class="small">${problemText(p.problem, t)}</p><div class="actions">${reject}</div>`
    : `<div class="actions"><form method="post" action="/inbox/approve">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest, ...returnHidden })}<button class="button ${put ? 'button-dark' : 'button-danger'}" aria-describedby="${id}-h">${put ? t('Approve and save', 'Approva e salva') : t('Approve deletion', 'Approva eliminazione')}</button></form>${reject}</div>
       ${put && !presenceOnly ? `<details><summary>${t('Edit text before saving', 'Modifica il testo prima di salvare')}</summary><form method="post" action="/inbox/edit">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest, ...returnHidden })}
         ${textArea({ id: `${id}-content`, name: 'content', value: c.content, label: t('Edited text', 'Testo modificato'), rows: 5, maxlength: MAX_CONTENT, required: true })}
         <div class="actions"><button class="button button-dark">${t('Save edited fact', 'Salva il fatto modificato')}</button></div></form></details>` : ''}`;
  return `<article class="panel" aria-labelledby="${id}-h"><div class="panel-head"><h3 id="${id}-h">${heading}</h3>${badge}</div>${body}${priorRejectionBlock(p.previously_rejected, t)}${waitingTwinsBlock(p.already_waiting, renderedIds, t)}${suggestionsBlock(p.suggestions, p.collection, t)}${evidence}${meta}${controls}${preview}</article>`;
}

export function mount(router, deps) {
  if (deps.preview) mountPreview(router, deps);
  router.get('/inbox', async ({ url }) => {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all);
    const model = await deps.readModel.inboxModel(deps.db, principal, { collection: collection || undefined });
    const ready = Map.groupBy(model.items.filter(p => !p.problem && p.command.operation === 'put'), p => p.collection);
    const hasDeletions = model.items.some(p => p.command.operation !== 'put');
    const bulk = deps.presenceOnly ? '' : [...ready].filter(([, list]) => list.length > 1).map(([col, list]) => {
      const shown = list.slice(0, SHOWN_MAX);
      const label = t(`Approve the ${shown.length} shown in ${esc(col)}`, `Approva le ${shown.length} mostrate in ${esc(col)}`);
      return `<form method="post" action="/inbox/approve-all">${hidden({ csrf: deps.csrf, collection: col, ...(collection ? { return_collection: collection } : {}) })}${shown.map(p => `<input type="hidden" name="item" value="${esc(`${p.id}:${p.digest}`)}">`).join('')}
        <button class="button button-outline">${label}</button></form>`;
    }).join('');
    const jumpList = model.items.length > 3
      ? `<nav class="inbox-jump" aria-label="${t('Proposals waiting', 'Proposte in attesa')}"><ul>${model.items.map(p => {
        const id = `p-${esc(p.id)}-h`;
        const isDeletion = p.command.operation !== 'put';
        return `<li><a href="#${id}">${text(p.command.fact_id)}${isDeletion ? ` <span class="muted">(${t('deletion', 'eliminazione')})</span>` : ''}</a></li>`;
      }).join('')}</ul></nav>`
      : '';
    const filters = all.length > 1 ? `<form class="filters" method="get" action="/inbox" aria-label="${t('Filter proposals', 'Filtra le proposte')}">${collectionSelect({ language: deps.language, id: 'filter-collection', collections: all, selected: collection, all: true, label: t('Collection', 'Collezione') }).replace('name="filter-collection"', 'name="collection"')}<button class="button button-outline">${t('Filter', 'Filtra')}</button></form>` : '';
    const previews = new Map();
    for (const p of deps.preview ? model.items.filter(item => !item.problem) : []) {
      previews.set(p.id, previewBlock(p, await deps.preview.view(deps.db, principal, p.collection, p.id), { csrf: deps.csrf, language: deps.language, returnCollection: collection }));
    }
    const unavailable = deps.previewUnavailable === 'presence'
      ? t('Effect preview is not available in presence-only mode.', 'L’anteprima dell’effetto non è disponibile in modalità solo presenza.')
      : deps.previewUnavailable === 'strict' ? t('Effect preview is not available in strict attestation mode.', 'L’anteprima dell’effetto non è disponibile in modalità di attestazione strict.') : '';
    const renderedIds = new Set(model.items.map(p => p.id));
    const body = `${filters}${unavailable ? `<p class="muted small">${unavailable}</p>` : ''}
      <h2>${t('Waiting', 'In attesa')} (${model.items.length})</h2>
      ${jumpList}
      ${deps.presenceOnly ? `<p class="muted small">${t('Presence confirmation is available for one unedited proposal at a time. Requests are not queued.', 'La conferma di presenza è disponibile per una sola proposta non modificata alla volta. Le richieste non vengono messe in coda.')}</p>` : ''}
      ${model.items.length ? model.items.map(p => card(p, deps.csrf, deps.presenceOnly, t, collection, previews.get(p.id), renderedIds)).join('') : emptyState(t('Nothing is waiting', 'Nulla in attesa'), t('When an assistant proposes a fact, or you import a file, it shows up here for you to approve, edit or reject.', 'Quando un assistente propone un fatto, o importi un file, compare qui per essere approvato, modificato o rifiutato.'))}
      ${bulk ? `<h2>${hasDeletions ? t('Approve all except deletions', 'Approva tutto tranne le eliminazioni') : t('Approve everything shown', 'Approva tutto ciò che è mostrato')}</h2><p class="muted small">${t('Only the proposals listed above, exactly as displayed. A proposal that changed meanwhile is skipped.', 'Solo le proposte elencate sopra, esattamente come mostrate. Una proposta cambiata nel frattempo viene saltata.')}${hasDeletions ? ` ${t('Deletions are not included: approve each one on its own.', 'Le eliminazioni non sono incluse: approva ognuna singolarmente.')}` : ''}</p><div class="actions">${bulk}</div>` : ''}`;
    return deps.render({ title: 'Inbox', section: 'inbox', index: '(01) Inbox', heading: 'Inbox',
      description: t('<span class="marker">Nothing is memory until you approve it.</span> Each approval is bound to the exact text and digest you see.', '<span class="marker">Nulla diventa memoria finché non lo approvi.</span> Ogni approvazione è legata al testo e al digest esatti che vedi.'), body, notice: noticeFrom(url.searchParams, deps.language) });
  });

  const fail = (result, extra = '', returnCollection = '') => {
    const t = tr(deps.language);
    const back = `<p><a class="button button-outline" href="${esc(inboxBackHref(returnCollection))}">${t('Back to Inbox', 'Torna all’Inbox')}</a></p>`;
    return deps.render({ title: t('Not done', 'Non eseguito'), section: 'inbox', index: '(01) Inbox', heading: t('Not done', 'Non eseguito'), error: deps.errors.resultError(result, deps.language), body: `${extra}${back}` }, { status: result.status });
  };
  const ids = form => ({ collection: one(form, 'collection') ?? '', proposal_id: one(form, 'proposal_id') ?? '', expected_digest: one(form, 'expected_digest') ?? '' });
  const returnCol = (form, principal) => knownCollection(one(form, 'return_collection') ?? '', principal.collections);

  router.post('/inbox/approve', async ({ form, approvalOptions }) => {
    if (deps.presenceOnly && !approvalOptions?.presence) throw new deps.errors.StudioError('PRESENCE_CONFIGURATION_INVALID');
    const principal = await deps.principal();
    const rc = returnCol(form, principal);
    const result = await deps.actions.inboxApprove(deps.db, principal, ids(form), approvalOptions ?? deps.signerOptions?.() ?? {});
    if (!result.ok) return fail(result, '', rc);
    if (result.outcome === 'saved') {
      const code = result.operation === 'delete'
        ? (result.signing_warning ? 'deleted_unsigned' : 'deleted')
        : (result.signing_warning ? 'approved_unsigned' : 'approved');
      return redirect(inboxNoticeUrl(code, {}, result.fact ?? null, rc));
    }
    return redirect(inboxNoticeUrl(result.outcome, {}, null, rc));
  });
  router.post('/inbox/edit', async ({ form }) => {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const rc = returnCol(form, principal);
    const input = { ...ids(form), content: one(form, 'content') ?? '' };
    const result = await deps.actions.inboxEdit(deps.db, principal, input, deps.signerOptions?.() ?? {});
    if (!result.ok) {
      let extra;
      if (result.code === 'INVALID_TEXT') {
        const err = (m => (typeof m === 'object' ? m.text : m))(deps.errors.resultError(result, deps.language));
        extra = `<p class="muted small">${t('Your text was not saved. The proposal is unchanged and still waiting.', 'Il tuo testo non è stato salvato. La proposta è invariata e resta in attesa.')}</p>
          <form method="post" action="/inbox/edit">${hidden({ csrf: deps.csrf, collection: input.collection, proposal_id: input.proposal_id, expected_digest: input.expected_digest, ...(rc ? { return_collection: rc } : {}) })}
          ${textArea({ id: 'retry-edit-content', name: 'content', value: input.content, label: t('Edited text', 'Testo modificato'), rows: 6, maxlength: MAX_CONTENT, required: true, error: err })}
          <div class="actions"><button class="button button-dark">${t('Save edited fact', 'Salva il fatto modificato')}</button></div></form>`;
      } else if (result.code === 'SIGNING_FAILED_AFTER_COMMIT') {
        extra = textArea({ id: 'edit-text-copy', name: 'content', value: input.content, label: t('Submitted text (read-only copy)', 'Testo inviato (copia in sola lettura)'), rows: 6, readonly: true });
      } else {
        extra = `<p class="muted small">${t('Your text was not saved. You can copy it below.', 'Il tuo testo non è stato salvato. Puoi copiarlo qui sotto.')}</p>
          ${textArea({ id: 'edit-text-copy', name: 'content', value: input.content, label: t('Submitted text (read-only copy)', 'Testo inviato (copia in sola lettura)'), rows: 6, readonly: true })}`;
      }
      return fail(result, extra, rc);
    }
    return redirect(inboxNoticeUrl(result.signing_warning ? 'approved_unsigned' : (result.outcome === 'saved' ? 'approved' : 'edited'), {}, result.fact ?? null, rc));
  });
  router.post('/inbox/reject', async ({ form }) => {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const rc = returnCol(form, principal);
    const reason = one(form, 'reason');
    const input = { ...ids(form), ...(reason !== undefined ? { reason } : {}) };
    const result = await deps.actions.inboxReject(deps.db, principal, input, deps.signerOptions?.() ?? {});
    if (!result.ok) {
      let extra = '';
      if (result.code === 'INVALID_REASON') {
        const err = (m => (typeof m === 'object' ? m.text : m))(deps.errors.resultError(result, deps.language));
        extra = `<p class="muted small">${t('The proposal was not rejected and is still waiting.', 'La proposta non è stata rifiutata e resta in attesa.')}</p>
          <form method="post" action="/inbox/reject">${hidden({ csrf: deps.csrf, collection: input.collection, proposal_id: input.proposal_id, ...(rc ? { return_collection: rc } : {}) })}
          ${textInput({ id: 'retry-reject-reason', name: 'reason', value: reason ?? '', label: t('Reason (optional)', 'Motivo (facoltativo)'), maxlength: MAX_REASON, hint: reasonHelp(t), error: err })}
          <div class="actions"><button class="button button-outline">${t('Reject', 'Rifiuta')}</button></div></form>`;
      }
      return fail(result, extra, rc);
    }
    return redirect(inboxNoticeUrl(result.outcome, {}, result.outcome === 'rejected' ? (result.fact ?? null) : null, rc));
  });
  router.post('/inbox/approve-all', async ({ form }) => {
    const principal = await deps.principal();
    const rc = returnCol(form, principal);
    const result = await deps.actions.inboxApproveAll(deps.db, principal, { collection: one(form, 'collection') ?? '', items: many(form, 'item', SHOWN_MAX) }, deps.signerOptions?.() ?? {});
    if (!result.ok) return fail(result, '', rc);
    if (result.signing_warning) return redirect(inboxNoticeUrl('approved_unsigned', {}, null, rc));
    return redirect(inboxNoticeUrl('bulk', result, null, rc));
  });
}
