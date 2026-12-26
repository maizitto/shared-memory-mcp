/** Library: browse and search current facts, create/edit with version checks, full history, logical delete, two-step purge. */
import { esc, englishText, hidden, text, enc, factHref, link, pill, emptyState, metaList, preText, diffPre, timestamp, clip, textInput, textArea, collectionSelect, knownCollection, selectInput } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { queryOne, one, redirect } from '../http.mjs';
import { intParam, wordDiff } from '../read-model.mjs';

export const nav = { id: 'library', label: 'Library', href: '/library', order: 2 };

const tr = language => (en, it) => (language === 'it' ? it : en);
const FIELDS = ['collection', 'fact_id', 'expected_version', 'content', 'source', 'observed_at', 'valid_from', 'expires_at', 'links'];
const fromForm = form => Object.fromEntries(FIELDS.map(name => [name, one(form, name) ?? '']));
const dateOnly = value => (value ? String(value) : '');

/** The create/update form. `values` are untrusted strings, `errors` maps a field name to a message. */
function factForm({ csrf, collections, values, errors = {}, creating, idPrefix = 'f', t }) {
  const collectionControl = creating
    ? collectionSelect({ language: t('en', 'it'), id: `${idPrefix}-collection`, collections, selected: values.collection, label: t('Collection', 'Collezione') })
    : `${hidden({ collection: values.collection })}`;
  const idControl = creating
    ? textInput({ id: `${idPrefix}-id`, name: 'fact_id', value: values.fact_id, label: t('Fact ID', 'ID del fatto'), required: true, maxlength: 128, hint: t('Letters, digits and . _ : - . IDs are never erased, so keep sensitive words out of them.', 'Lettere, cifre e . _ : - . Gli ID non vengono mai cancellati, quindi evita parole sensibili.'), error: errors.fact_id })
    : hidden({ fact_id: values.fact_id });
  return `<form method="post" action="/library/save">
    ${hidden({ csrf, expected_version: values.expected_version })}
    ${collectionControl}${idControl}
    ${textArea({ id: `${idPrefix}-content`, name: 'content', value: values.content, label: t('Text', 'Testo'), rows: 6, maxlength: 8000, required: true, hint: t('One idea, 1 to 8000 characters. It is saved exactly as written.', 'Un’idea, da 1 a 8000 caratteri. Viene salvato esattamente come scritto.'), error: errors.content })}
    ${textInput({ id: `${idPrefix}-source`, name: 'source', value: values.source, label: t('Source', 'Fonte'), maxlength: 500, error: errors.source, hint: t('Where this comes from. Empty means "owner studio".', 'Da dove proviene. Se vuoto, vale "owner studio".') })}
    <fieldset><legend>${t('Validity (optional)', 'Validità (facoltativa)')}</legend><div class="form-row">
      ${textInput({ id: `${idPrefix}-observed`, name: 'observed_at', value: values.observed_at, label: t('Observed', 'Osservato il'), placeholder: '2026-12-01', error: errors.observed_at })}
      ${textInput({ id: `${idPrefix}-from`, name: 'valid_from', value: values.valid_from, label: t('Valid from', 'Valido dal'), placeholder: '2026-12-01', error: errors.valid_from })}
      ${textInput({ id: `${idPrefix}-until`, name: 'expires_at', value: values.expires_at, label: t('Valid until', 'Valido fino al'), placeholder: t('empty = no expiry', 'vuoto = nessuna scadenza'), error: errors.expires_at })}
    </div></fieldset>
    ${textArea({ id: `${idPrefix}-links`, name: 'links', value: values.links ?? '', label: t('Links (JSON, optional)', 'Link (JSON, facoltativo)'), rows: 2, maxlength: 4000, hint: t('Array of {target_id, type} with type depends_on, supersedes, contradicts or scoped_to. Use [] to remove links, for example to resolve a contested conflict.', 'Array di {target_id, type} con type depends_on, supersedes, contradicts o scoped_to. Usa [] per rimuovere i link, per esempio per risolvere un conflitto contestato.'), error: errors.links })}
    <div class="actions"><button class="button button-dark">${creating ? t('Save new fact', 'Salva nuovo fatto') : t('Save new version', 'Salva nuova versione')}</button></div></form>`;
}

const emptyValues = collection => ({ collection, fact_id: '', expected_version: '0', content: '', source: '', observed_at: '', valid_from: '', expires_at: '', links: '' });

function factCard(f) {
  return `<li class="fact-card"><div class="panel-head"><h3>${link(factHref(f.collection, f.id), f.id)}</h3>${pill(`v${f.version}`)}</div>
    <p class="mono small muted">${text(f.collection)} · ${text(f.actor)} · ${text(f.source)}</p><p>${text(clip(f.content))}</p></li>`;
}

export function mount(router, deps) {
  const { db, readModel, actions } = deps;

  router.get('/library', async ({ url }) => {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all);
    const q = (queryOne(url, 'q') ?? '').trim();
    const mode = queryOne(url, 'mode') ?? '';
    let result, error, status = 200;
    try {
      try { intParam(queryOne(url, 'limit'), { name: 'limit', fallback: 50, min: 1, max: 50 }); }
      catch (e) {
        if (e instanceof deps.errors.StudioError && e.field === 'limit') throw new deps.errors.StudioError('INVALID_LIMIT', { field: 'limit' });
        throw e;
      }
      result = await readModel.libraryList(db, principal, { collection: collection || undefined, query: q, mode, ollama: deps.ollama() });
    } catch (e) {
      const d = deps.errors.describeError(e, deps.language);
      if (d.status >= 500) throw e;
      error = d.field ? `${d.message} (${d.field.replace('_', ' ')})` : d.message; status = d.status;
      result = { facts: [], degraded: false, has_more: false, modes: ['lexical'], mode: 'lexical', query: q };
    }
    const filters = `<form class="filters" method="get" action="/library" role="search" aria-label="${t('Search facts', 'Cerca fatti')}">
      ${collectionSelect({ language: deps.language, id: 'filter-collection', collections: all, selected: collection, all: true, label: t('Collection', 'Collezione') }).replace('name="filter-collection"', 'name="collection"')}
      <div class="field"><label for="q">${t('Search', 'Cerca')}</label><input type="search" id="q" name="q" value="${esc(q)}" maxlength="500" data-search placeholder="${t('words or an exact ID', 'parole o un ID esatto')}"></div>
      ${result.modes.length > 1 ? selectInput({ id: 'mode', label: t('Mode', 'Modalità'), selected: result.mode, options: [['hybrid', deps.ollama().ollamaModel ? t('Hybrid (Ollama)', 'Ibrida (Ollama)') : t('Hybrid (built-in model)', 'Ibrida (modello integrato)')], ['lexical', t('Lexical (BM25)', 'Lessicale (BM25)')]] }) : ''}
      <button class="button button-dark">${t('Search', 'Cerca')}</button></form>`;
    const list = error
      ? `<p><a class="button button-outline" href="/library">${t('Back to Library', 'Torna alla Libreria')}</a></p>`
      : (result.facts.length
        ? `<h2 class="visually-hidden">${t('Facts', 'Fatti')}</h2><ul class="fact-list" aria-label="${t('Facts', 'Fatti')}">${result.facts.map(factCard).join('')}</ul>`
        : (q ? emptyState(t('No matching facts', 'Nessun fatto corrispondente'), result.modes.length > 1 ? t('Nothing matched by meaning, words or ID.', 'Nessuna corrispondenza per significato, parole o ID.') : t('Search finds words and exact IDs. Paraphrases and other languages need search by meaning: see <a href="/settings">Settings</a>.', 'La ricerca trova parole e ID esatti. Parafrasi e altre lingue richiedono la ricerca per significato: vedi <a href="/settings">Impostazioni</a>.'))
          : emptyState(t('No facts yet', 'Ancora nessun fatto'), t('Add one below, or approve a proposal in the <a href="/inbox">Inbox</a>.', 'Aggiungine uno qui sotto, oppure approva una proposta nell’<a href="/inbox">Inbox</a>.'))));
    const notes = `${result.degraded ? `<p class="notice notice-warn" role="status">${t('Semantic search is unavailable. These results use lexical matching only.', 'La ricerca semantica non è disponibile. Questi risultati usano solo la corrispondenza lessicale.')}</p>` : ''}${result.has_more ? `<p class="muted small">${t('More facts exist than shown. Narrow by collection or search.', 'Esistono più fatti di quelli mostrati. Restringi per collezione o con la ricerca.')}</p>` : ''}`;
    const create = deps.presenceOnly ? `<p class="muted small">${t('Approve a pending proposal in the <a href="/inbox">Inbox</a> to save a fact with presence confirmation.', 'Approva una proposta in attesa nell’<a href="/inbox">Inbox</a> per salvare un fatto con conferma di presenza.')}</p>`
      : `<h2>${t('Add a fact', 'Aggiungi un fatto')}</h2><details class="panel"><summary>${t('New fact', 'Nuovo fatto')}</summary>${factForm({ csrf: deps.csrf, collections: all, values: emptyValues(collection || all[0]), creating: true, idPrefix: 'new', t })}</details>`;
    return deps.render({ title: t('Library', 'Libreria'), section: 'library', index: t('(02) Library', '(02) Libreria'), heading: t('Library', 'Libreria'),
      description: t('<span class="marker">Read, correct and trace</span> every approved fact. Edits make a new version; nothing is overwritten silently.', '<span class="marker">Leggi, correggi e traccia</span> ogni fatto approvato. Le modifiche creano una nuova versione; nulla viene sovrascritto in silenzio.'),
      body: `${filters}${notes}${list}${create}`, notice: noticeFrom(url.searchParams, deps.language), error }, { status });
  });

  router.get('/library/fact/:collection/:id', async ({ url, params }) => {
    const principal = await deps.principal();
    const d = await readModel.factDetail(db, principal, { collection: params.collection, id: params.id, valid_at: queryOne(url, 'valid_at') ?? undefined, recorded_at: queryOne(url, 'recorded_at') ?? undefined });
    return deps.render(detailPage(d, { csrf: deps.csrf, notice: noticeFrom(url.searchParams, deps.language), presenceOnly: deps.presenceOnly, t: tr(deps.language) }));
  });

  router.post('/library/save', async ({ form }) => {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const values = fromForm(form);
    const result = await actions.saveFactDirect(db, principal, values, deps.signerOptions?.() ?? {});
    if (result.ok) return redirect(noticeUrl(factHref(result.collection, result.id), result.signing_warning ? 'saved_unsigned' : 'saved'));
    const creating = values.expected_version === '0';
    const errors = result.field ? { [result.field]: (m => (typeof m === 'object' ? m.text : m))(deps.errors.resultError(result, deps.language)) } : {};
    const conflict = result.status === 409;
    return deps.render({ title: t('Fact not saved', 'Fatto non salvato'), section: 'library', index: t('(02) Library', '(02) Libreria'), heading: t('Not saved', 'Non salvato'),
      description: conflict ? t('Your text is kept below. Nothing was overwritten.', 'Il tuo testo è conservato qui sotto. Nulla è stato sovrascritto.') : t('Fix the highlighted field and save again.', 'Correggi il campo evidenziato e salva di nuovo.'),
      error: deps.errors.resultError(result, deps.language),
      body: `${conflict && values.fact_id ? `<p>${link(factHref(values.collection, values.fact_id), t('Reload the current version', 'Ricarica la versione corrente'))} ${t('to compare, then paste your text if you still want it.', 'per confrontarla, poi incolla il tuo testo se lo vuoi ancora.')}</p>` : ''}${factForm({ csrf: deps.csrf, collections: [...principal.collections], values, errors, creating, idPrefix: 'retry', t })}` }, { status: result.status });
  });

  router.post('/library/confirm', async ({ form }) => {
    const principal = await deps.principal();
    const values = fromForm(form);
    const result = await actions.confirmFact(db, principal, values, deps.signerOptions?.() ?? {});
    if (result.ok) {
      const code = result.unchanged ? 'already_confirmed' : result.signing_warning ? 'saved_unsigned' : 'confirmed';
      return redirect(noticeUrl(factHref(result.collection, result.id), code));
    }
    if (result.code === 'VERSION_CONFLICT') {
      return failurePage(deps, result, values, noticeFrom(new URLSearchParams({ notice: 'confirm_conflict' }), deps.language));
    }
    if (result.code === 'NOT_CURRENT') {
      return failurePage(deps, result, values, noticeFrom(new URLSearchParams({ notice: 'confirm_not_current' }), deps.language));
    }
    return failurePage(deps, result, values);
  });

  router.post('/library/delete', async ({ form }) => {
    const principal = await deps.principal();
    const values = fromForm(form);
    if (one(form, 'confirm') !== 'delete') throw new deps.errors.StudioError('INVALID_INPUT', { field: 'confirm' });
    const result = await actions.deleteFactDirect(db, principal, values, deps.signerOptions?.() ?? {});
    if (result.ok) return redirect(noticeUrl(factHref(result.collection, result.id), result.signing_warning ? 'deleted_unsigned' : 'deleted'));
    return failurePage(deps, result, values);
  });

  router.post('/library/purge/preview', async ({ form }) => {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const values = fromForm(form);
    const d = await readModel.factDetail(db, principal, { collection: values.collection, id: values.fact_id });
    if (String(d.current_version) !== values.expected_version) throw new deps.errors.StudioError('VERSION_CONFLICT');
    return deps.render({ title: t('Erase for good?', 'Cancellare definitivamente?'), section: 'library', index: t('(02) Library · Erase', '(02) Libreria · Cancellazione'), heading: t('Erase for good?', 'Cancellare definitivamente?'),
      description: t('<span class="marker">This cannot be undone.</span> Every version and every stored text of this fact is destroyed.', '<span class="marker">L’operazione non può essere annullata.</span> Ogni versione e ogni testo conservato di questo fatto viene distrutto.'),
      body: `<section class="panel panel-danger" aria-labelledby="purge-h"><h2 id="purge-h">${t('Confirm erasing', 'Conferma la cancellazione')}</h2>
        ${metaList([[t('Collection', 'Collezione'), text(d.collection)], [t('Fact ID', 'ID del fatto'), `<span class="mono">${text(d.id)}</span>`], [t('Version', 'Versione'), `v${d.current_version}`], [t('State', 'Stato'), esc(stateLabel(d.state, t))], [t('Versions kept', 'Versioni conservate'), String(d.history.length)]])}
        <p>${t('The ID stays reserved forever and a minimal record (ID, last version, time) remains so that it can never be reused. Exports made earlier still contain the old text.', 'L’ID resta riservato per sempre e rimane un record minimo (ID, ultima versione, orario) perché non possa mai essere riutilizzato. Le esportazioni fatte in precedenza contengono ancora il vecchio testo.')}</p>
        <form method="post" action="/library/purge/confirm">${hidden({ csrf: deps.csrf, collection: d.collection, fact_id: d.id, expected_version: String(d.current_version), confirm: 'permanent' })}
        <div class="actions"><button class="button button-danger">${t('Erase permanently', 'Cancella definitivamente')}</button>${link(factHref(d.collection, d.id), t('Cancel, keep it', 'Annulla, conservalo'))}</div></form></section>` });
  });

  router.post('/library/purge/confirm', async ({ form }) => {
    const principal = await deps.principal();
    const values = { ...fromForm(form), confirm: one(form, 'confirm') };
    const result = await actions.purgeFactDirect(db, principal, values, deps.signerOptions?.() ?? {});
    if (result.ok) return redirect(noticeUrl('/library', result.signing_warning ? 'purged_unsigned' : 'purged'));
    return failurePage(deps, result, values);
  });
}

const STATES = { current: 'current', inactive: 'inactive', deleted: 'deleted' };
const STATES_IT = { current: 'corrente', inactive: 'inattivo', deleted: 'eliminato' };
const stateLabel = (state, t) => t(STATES[state] ?? String(state ?? ''), STATES_IT[state] ?? String(state ?? ''));

function failurePage(deps, result, values, error = deps.errors.resultError(result, deps.language)) {
  const t = tr(deps.language);
  const back = values.collection && values.fact_id ? link(factHref(values.collection, values.fact_id), t('Reload this fact', 'Ricarica questo fatto')) : link('/library', t('Back to Library', 'Torna alla Libreria'));
  return deps.render({ title: t('Not done', 'Non eseguito'), section: 'library', index: t('(02) Library', '(02) Libreria'), heading: t('Not done', 'Non eseguito'), error, body: `<p>${back}</p>` }, { status: result.status });
}

function historyList(d, t) {
  const MAX_HISTORY_DIFFS = 20;
  const total = d.history.length;
  const items = [...d.history].reverse().map((v, revIdx) => {
    const opLabel = v.operation === 'delete' ? t('deleted', 'eliminato') : v.operation === 'put' ? t('saved', 'salvato') : v.operation;
    const prevIdx = total - 1 - revIdx - 1;
    const prev = prevIdx >= 0 ? d.history[prevIdx] : null;
    let rendered;
    if (d.state !== 'deleted' && revIdx < MAX_HISTORY_DIFFS && v.operation !== 'delete' && typeof v.content === 'string' && prev && prev.operation !== 'delete' && typeof prev.content === 'string') {
      const diff = wordDiff(prev.content, v.content);
      rendered = diff ? diffPre(diff.current, '', { showDel: false }) : preText(v.content);
    } else {
      rendered = preText(v.content);
    }
    const body = v.operation === 'delete' ? `<p class="muted">${t('Marked as deleted. No text.', 'Segnato come eliminato. Nessun testo.')}</p>`
      : v.content === null ? `<p class="muted">${t('Text not shown: this fact was deleted.', 'Testo non mostrato: questo fatto è stato eliminato.')}</p>`
        : `${rendered}<p class="mono small muted">${t('source', 'fonte')}: ${text(v.source)} · ${t('valid', 'valido dal')} ${timestamp(v.valid_from ?? '', { exact: true })}${v.expires_at ? ` → ${timestamp(v.expires_at, { exact: true })}` : ''}</p>`;
    return `<li${v.version === d.current_version ? ' aria-current="true"' : ''}><div class="panel-head"><h3>${t('Version', 'Versione')} ${v.version}</h3>${pill(opLabel, v.operation === 'delete' ? 'deleted' : '')}</div>
      <p class="mono small muted">${timestamp(v.recorded_at_utc)} · ${text(v.actor)}</p>${body}</li>`;
  });
  return `<ol class="history" aria-label="${t('Version history, newest first', 'Cronologia delle versioni, dalla più recente')}">${items.join('')}</ol>`;
}

function relationsPanel(d, t) {
  const rows = [...d.relations.duplicates.map(r => [t('Duplicate', 'Duplicato'), r]), ...d.relations.conflicts.map(r => [t('Possible conflict', 'Possibile conflitto'), r])];
  if (!rows.length) return '';
  const other = r => (r.a.id === d.id ? r.b : r.a);
  return `<section class="panel" aria-labelledby="rel-h"><h2 id="rel-h">${t('Related facts', 'Fatti correlati')}</h2><ul class="content-list">${rows.map(([label, r]) => `<li>${esc(label)} (${esc(r.similarity)}): ${link(factHref(d.collection, other(r).id), other(r).id)}${r.reasons.length ? ` — ${r.reasons.map(reason => englishText(reason, t)).join('; ')}` : ''}</li>`).join('')}</ul>
    <p class="muted small">${t('Lexical hints only. You decide.', 'Solo indizi lessicali. Decidi tu.')}</p></section>`;
}

/** Declared links and witnesses of the current version. Every value is untrusted text and escaped. */
function evidencePanel(d, t) {
  const links = Array.isArray(d.links) ? d.links : [], witnesses = Array.isArray(d.witnesses) ? d.witnesses : [];
  if (!links.length && !witnesses.length) return '';
  const linkItems = links.map(l => `<li>${text(String(l.type ?? '').replace('_', ' '))}: ${link(factHref(d.collection, l.target_id), l.target_id)}</li>`);
  const witnessItems = witnesses.map(w => `<li>${text(String(w.kind ?? '').replace('_', ' '))}${Object.entries(w).filter(([k, v]) => k !== 'kind' && ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => ` <span class="mono small">${text(k)}=${text(clip(v, 120))}</span>`).join('')}</li>`);
  return `<section class="panel" aria-labelledby="ev-h"><h2 id="ev-h">${t('Links &amp; evidence', 'Link ed evidenze')}</h2>
    ${linkItems.length ? `<h3>${t('Links', 'Link')}</h3><ul class="content-list">${linkItems.join('')}</ul>` : ''}
    ${witnessItems.length ? `<h3>${t('Witnesses', 'Testimoni')}</h3><ul class="content-list">${witnessItems.join('')}</ul>` : ''}
    <p class="muted small">${t('Declared by the fact. Read-only here; drift shows up in Health.', 'Dichiarati dal fatto. Qui in sola lettura; le deviazioni compaiono in Salute.')}</p></section>`;
}

const ASOF_ERRORS = { NOT_FOUND: 'No version of this fact was recorded then.', NOT_CURRENT: 'A version existed, but it was not valid at that time.', INVALID_TIME: 'That date is not valid. Use 2026-12-01 or 2026-12-01T10:00:00Z.' };
const ASOF_ERRORS_IT = { NOT_FOUND: 'Allora non era stata registrata alcuna versione di questo fatto.', NOT_CURRENT: 'Esisteva una versione, ma non era valida in quel momento.', INVALID_TIME: 'Quella data non è valida. Usa 2026-12-01 oppure 2026-12-01T10:00:00Z.' };

/** Read-only bitemporal view: what was valid at a date, as recorded at a date. Never writes. */
function timeTravelPanel(d, t) {
  const a = d.asOf;
  let result = '';
  if (a) {
    result = a.fact
      ? `<div class="notice" role="status"><strong>${t('Version', 'Versione')} ${esc(a.fact.version)}</strong> ${t('was valid at', 'era valida il')} ${text(a.fact.as_of.valid_at)} ${t('as recorded by', 'come registrata entro')} ${text(a.fact.as_of.recorded_at)}${a.fact.current_version !== a.fact.version ? ` (${t('now', 'ora')} v${esc(a.fact.current_version)})` : ''}.</div>${preText(a.fact.content)}<p class="mono small muted">${t('source', 'fonte')}: ${text(a.fact.source)} · ${t('valid', 'valido dal')} ${text(a.fact.valid_from)}${a.fact.expires_at ? ` → ${text(a.fact.expires_at)}` : ''} · ${text(a.fact.actor)}</p>`
      : `<p class="notice" role="status">${text(t(ASOF_ERRORS, ASOF_ERRORS_IT)[a.error] ?? t('Nothing to show for that time.', 'Niente da mostrare per quel momento.'))}</p>`;
  }
  return `<details class="panel"${a ? ' open' : ''}><summary>${t('Time travel', 'Viaggio nel tempo')}</summary>
    <form class="filters" method="get" action="${esc(factHref(d.collection, d.id))}" aria-label="${t('Time travel', 'Viaggio nel tempo')}">
      ${textInput({ id: 'valid_at', name: 'valid_at', value: a?.valid_at ?? '', label: t('Valid at', 'Valido il'), placeholder: '2026-12-01', required: true })}
      ${textInput({ id: 'recorded_at', name: 'recorded_at', value: a?.recorded_at ?? '', label: t('Recorded by', 'Registrato entro'), placeholder: t('empty = now', 'vuoto = adesso') })}
      <button class="button button-outline">${t('Show', 'Mostra')}</button></form>${result}
    <p class="muted small">${t('Read-only. Nothing is changed by looking.', 'Sola lettura. Guardare non cambia nulla.')}</p></details>`;
}

function pendingNotice(d, t) {
  const pending = Array.isArray(d.pending) ? d.pending : [];
  if (!pending.length) return '';
  const href = `/inbox?collection=${enc(d.collection)}#p-${enc(pending[0].id)}-h`;
  const count = pending.length;
  const label = count === 1
    ? t('1 pending proposal for this fact.', '1 proposta in attesa per questo fatto.')
    : t(`${count} pending proposals for this fact.`, `${count} proposte in attesa per questo fatto.`);
  return `<p class="notice notice-warn" role="status">${esc(label)} ${link(href, t('Review in Inbox', 'Esamina nell’Inbox'))}</p>`;
}

function detailPage(d, { csrf, notice, presenceOnly, t }) {
  const crumb = `<p class="breadcrumb">${link('/library', t('Library', 'Libreria'))} / ${text(d.collection)} / ${text(d.id)}</p>`;
  const pending = pendingNotice(d, t);
  const returnTo = factHref(d.collection, d.id);
  if (d.state === 'deleted') {
    return { title: d.id, section: 'library', index: t('(02) Library · Fact', '(02) Libreria · Fatto'), heading: d.id, headingIsId: true, notice, returnTo,
      description: t('<span class="marker">Deleted.</span> The ID stays reserved. No text is shown for a deleted fact.', '<span class="marker">Eliminato.</span> L’ID resta riservato. Di un fatto eliminato non viene mostrato alcun testo.'),
      body: `${crumb}${pending}<section class="panel"><div class="panel-head"><h2>${t('Tombstone', 'Lapide')}</h2>${pill(t('deleted', 'eliminato'), 'deleted')}</div>
        ${metaList([[t('Collection', 'Collezione'), text(d.collection)], [t('Last version', 'Ultima versione'), `v${d.current_version}`]])}
        ${presenceOnly ? '' : `<form method="post" action="/library/purge/preview">${hidden({ csrf, collection: d.collection, fact_id: d.id, expected_version: String(d.current_version) })}
        <div class="actions"><button class="button button-danger">${t('Erase history for good…', 'Cancella la cronologia definitivamente…')}</button></div></form>`}</section>
        ${d.asOf ? timeTravelPanel(d, t) : ''}<h2>${t('History', 'Cronologia')}</h2>${historyList(d, t)}` };
  }
  const f = d.fact;
  const values = { collection: f.collection, fact_id: f.id, expected_version: String(f.version), content: f.content, source: f.source, observed_at: dateOnly(f.observed_at), valid_from: dateOnly(f.valid_from), expires_at: dateOnly(f.expires_at), links: f.links !== undefined ? JSON.stringify(f.links, null, 1) : '' };
  const confirmForm = !presenceOnly && d.state === 'current'
    ? `<form method="post" action="/library/confirm">${hidden({ csrf, collection: f.collection, fact_id: f.id, expected_version: String(f.version) })}<div class="actions"><button class="button button-outline" aria-describedby="confirm-help">${t('Still true', 'È ancora vero')}</button></div></form><p id="confirm-help" class="muted small">${t("Saves the same text again with today's date as last confirmed. The expiry does not change.", 'Salva di nuovo lo stesso testo con la data di oggi come ultima conferma. La scadenza non cambia.')}</p>`
    : '';
  return { title: f.id, section: 'library', index: t('(02) Library · Fact', '(02) Libreria · Fatto'), heading: f.id, headingIsId: true, notice, returnTo,
    description: `${d.state === 'inactive' ? t('<span class="marker">Not valid right now</span> (expired or not yet valid). ', '<span class="marker">Non valido in questo momento</span> (scaduto o non ancora valido). ') : ''}${t('Version', 'Versione')} ${f.version} ${t('of', 'di')} ${esc(d.history.length)}.`,
    body: `${crumb}${pending}<section class="panel" aria-labelledby="fact-h"><div class="panel-head"><h2 id="fact-h">${t('Current text', 'Testo corrente')}</h2>${pill(`v${f.version}`, 'current')}</div>
      ${preText(f.content, 'proposed-text')}
      ${metaList([[t('Collection', 'Collezione'), text(f.collection)], [t('Source', 'Fonte'), text(f.source)], [t('Actor', 'Autore'), text(f.actor)], [t('Recorded', 'Registrato'), timestamp(f.recorded_at_utc)], [t('Observed', 'Osservato'), timestamp(f.observed_at, { exact: true })], [t('Valid from', 'Valido dal'), timestamp(f.valid_from, { exact: true })], [t('Valid until', 'Valido fino al'), f.expires_at != null ? timestamp(f.expires_at, { exact: true }) : text(t('No expiry', 'Nessuna scadenza'))]])}${confirmForm}</section>
      ${relationsPanel(d, t)}${evidencePanel(d, t)}
      <h2>${t('History', 'Cronologia')}</h2>${historyList(d, t)}
      ${timeTravelPanel(d, t)}
      ${presenceOnly ? '' : `<section class="panel" aria-labelledby="edit-h"><h2 id="edit-h">${t('Edit', 'Modifica')}</h2>${factForm({ csrf, collections: [f.collection], values, creating: false, idPrefix: 'edit', t })}</section>
      <section class="panel" aria-labelledby="danger-h"><h2 id="danger-h">${t('Delete or erase', 'Elimina o cancella')}</h2>
        <details><summary>${t('Delete this fact', 'Elimina questo fatto')}</summary><p>${t('The fact is marked as deleted and stops appearing in lists and search. Its ID can never be rewritten. Older versions stay in the ledger until you erase them.', 'Il fatto viene segnato come eliminato e non compare più negli elenchi e nella ricerca. Il suo ID non può mai essere riscritto. Le versioni precedenti restano nel registro finché non le cancelli.')}</p>
        <form method="post" action="/library/delete">${hidden({ csrf, collection: f.collection, fact_id: f.id, expected_version: String(f.version), confirm: 'delete' })}<div class="actions"><button class="button button-outline">${t('Mark as deleted', 'Segna come eliminato')}</button></div></form></details>
        <details><summary>${t('Erase for good', 'Cancella definitivamente')}</summary><p>${t('Destroys every version. You will be asked to confirm on the next screen.', 'Distrugge ogni versione. Ti verrà chiesta conferma nella schermata successiva.')}</p>
        <form method="post" action="/library/purge/preview">${hidden({ csrf, collection: f.collection, fact_id: f.id, expected_version: String(f.version) })}<div class="actions"><button class="button button-danger">${t('Continue to erase…', 'Continua con la cancellazione…')}</button></div></form></details></section>`}` };
}
