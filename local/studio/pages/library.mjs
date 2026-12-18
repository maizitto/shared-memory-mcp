/** Library: browse and search current facts, create/edit with version checks, full history, logical delete, two-step purge. */
import { esc, hidden, text, enc, factHref, link, pill, emptyState, metaList, preText, clip, textInput, textArea, collectionSelect, knownCollection, selectInput } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { queryOne, one, redirect } from '../http.mjs';
import { intParam } from '../read-model.mjs';

export const nav = { id: 'library', label: 'Library', href: '/library', order: 2 };

const FIELDS = ['collection', 'fact_id', 'expected_version', 'content', 'source', 'observed_at', 'valid_from', 'expires_at', 'links'];
const fromForm = form => Object.fromEntries(FIELDS.map(name => [name, one(form, name) ?? '']));
const dateOnly = value => (value ? String(value) : '');

/** The create/update form. `values` are untrusted strings, `errors` maps a field name to a message. */
function factForm({ csrf, collections, values, errors = {}, creating, idPrefix = 'f' }) {
  const collectionControl = creating
    ? collectionSelect({ id: `${idPrefix}-collection`, collections, selected: values.collection })
    : `${hidden({ collection: values.collection })}`;
  const idControl = creating
    ? textInput({ id: `${idPrefix}-id`, name: 'fact_id', value: values.fact_id, label: 'Fact ID', required: true, maxlength: 128, hint: 'Letters, digits and . _ : - . IDs are never erased, so keep sensitive words out of them.', error: errors.fact_id })
    : hidden({ fact_id: values.fact_id });
  return `<form method="post" action="/library/save">
    ${hidden({ csrf, expected_version: values.expected_version })}
    ${collectionControl}${idControl}
    ${textArea({ id: `${idPrefix}-content`, name: 'content', value: values.content, label: 'Text', rows: 6, maxlength: 8000, required: true, hint: 'One idea, 1 to 8000 characters. It is saved exactly as written.', error: errors.content })}
    ${textInput({ id: `${idPrefix}-source`, name: 'source', value: values.source, label: 'Source', maxlength: 500, error: errors.source, hint: 'Where this comes from. Empty means "owner studio".' })}
    <fieldset><legend>Validity (optional)</legend><div class="form-row">
      ${textInput({ id: `${idPrefix}-observed`, name: 'observed_at', value: values.observed_at, label: 'Observed', placeholder: '2026-12-01', error: errors.observed_at })}
      ${textInput({ id: `${idPrefix}-from`, name: 'valid_from', value: values.valid_from, label: 'Valid from', placeholder: '2026-12-01', error: errors.valid_from })}
      ${textInput({ id: `${idPrefix}-until`, name: 'expires_at', value: values.expires_at, label: 'Valid until', placeholder: 'empty = no expiry', error: errors.expires_at })}
    </div></fieldset>
    ${textArea({ id: `${idPrefix}-links`, name: 'links', value: values.links ?? '', label: 'Links (JSON, optional)', rows: 2, maxlength: 4000, hint: 'Array of {target_id, type} with type depends_on, supersedes, contradicts or scoped_to. Use [] to remove links, for example to resolve a contested conflict.', error: errors.links })}
    <div class="actions"><button class="button button-dark">${creating ? 'Save new fact' : 'Save new version'}</button></div></form>`;
}

const emptyValues = collection => ({ collection, fact_id: '', expected_version: '0', content: '', source: '', observed_at: '', valid_from: '', expires_at: '', links: '' });

function factCard(f) {
  return `<li class="fact-card"><div class="panel-head"><h3>${link(factHref(f.collection, f.id), f.id)}</h3>${pill(`v${f.version}`, 'current')}</div>
    <p class="mono small muted">${text(f.collection)} · ${text(f.actor)} · ${text(f.source)}</p><p>${text(clip(f.content))}</p></li>`;
}

export function mount(router, deps) {
  const { db, readModel, actions } = deps;

  router.get('/library', async ({ url }) => {
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all);
    const q = (queryOne(url, 'q') ?? '').trim();
    const mode = queryOne(url, 'mode') ?? '';
    let result, error, status = 200;
    try {
      intParam(queryOne(url, 'limit'), { name: 'limit', fallback: 50, min: 1, max: 50 });
      result = await readModel.libraryList(db, principal, { collection: collection || undefined, query: q, mode, ollama: deps.ollama() });
    } catch (e) {
      const d = deps.errors.describeError(e);
      if (d.status >= 500) throw e;
      error = d.message; status = d.status;
      result = { facts: [], degraded: false, has_more: false, modes: ['lexical'], mode: 'lexical', query: q };
    }
    const filters = `<form class="filters" method="get" action="/library" role="search" aria-label="Search facts">
      ${collectionSelect({ id: 'filter-collection', collections: all, selected: collection, all: true }).replace('name="filter-collection"', 'name="collection"')}
      <div class="field"><label for="q">Search</label><input type="search" id="q" name="q" value="${esc(q)}" maxlength="500" data-search placeholder="words or an exact ID"></div>
      ${result.modes.length > 1 ? selectInput({ id: 'mode', label: 'Mode', selected: result.mode, options: [['hybrid', 'Hybrid (Ollama)'], ['lexical', 'Lexical (BM25)']] }) : ''}
      <button class="button button-dark">Search</button></form>`;
    const list = result.facts.length
      ? `<ul class="fact-list" aria-label="Facts">${result.facts.map(factCard).join('')}</ul>`
      : (q ? emptyState('No matching facts', 'Search finds words and exact IDs. Paraphrases and other languages are not matched without Ollama.')
        : emptyState('No facts yet', 'Add one below, or approve a proposal in the <a href="/inbox">Inbox</a>.'));
    const notes = `${result.degraded ? '<p class="notice notice-warn" role="status">Semantic search is unavailable. These results use lexical matching only.</p>' : ''}${result.has_more ? '<p class="muted small">More facts exist than shown. Narrow by collection or search.</p>' : ''}`;
    const create = deps.presenceOnly ? '<p class="muted small">Approve a pending proposal in the <a href="/inbox">Inbox</a> to save a fact with presence confirmation.</p>'
      : `<h2>Add a fact</h2><details class="panel"${error && !q ? ' open' : ''}><summary>New fact</summary>${factForm({ csrf: deps.csrf, collections: all, values: emptyValues(collection || all[0]), creating: true, idPrefix: 'new' })}</details>`;
    return deps.render({ title: 'Library', section: 'library', index: '(02) Library', heading: 'Library',
      description: '<span class="marker">Read, correct and trace</span> every approved fact. Edits make a new version; nothing is overwritten silently.',
      body: `${filters}${notes}${list}${create}`, notice: noticeFrom(url.searchParams), error }, { status });
  });

  router.get('/library/fact/:collection/:id', async ({ url, params }) => {
    const principal = await deps.principal();
    const d = await readModel.factDetail(db, principal, { collection: params.collection, id: params.id, valid_at: queryOne(url, 'valid_at') ?? undefined, recorded_at: queryOne(url, 'recorded_at') ?? undefined });
    return deps.render(detailPage(d, { csrf: deps.csrf, notice: noticeFrom(url.searchParams), presenceOnly: deps.presenceOnly }));
  });

  router.post('/library/save', async ({ form }) => {
    const principal = await deps.principal();
    const values = fromForm(form);
    const result = await actions.saveFactDirect(db, principal, values, deps.signerOptions?.() ?? {});
    if (result.ok) return redirect(noticeUrl(factHref(result.collection, result.id), result.signing_warning ? 'saved_unsigned' : 'saved'));
    const creating = values.expected_version === '0';
    const errors = result.field ? { [result.field]: result.message } : {};
    const conflict = result.status === 409;
    return deps.render({ title: 'Fact not saved', section: 'library', index: '(02) Library', heading: 'Not saved',
      description: conflict ? 'Your text is kept below. Nothing was overwritten.' : 'Fix the highlighted field and save again.',
      error: result.message,
      body: `${conflict && values.fact_id ? `<p>${link(factHref(values.collection, values.fact_id), 'Reload the current version')} to compare, then paste your text if you still want it.</p>` : ''}${factForm({ csrf: deps.csrf, collections: [...principal.collections], values, errors, creating, idPrefix: 'retry' })}` }, { status: result.status });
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
    const principal = await deps.principal();
    const values = fromForm(form);
    const d = await readModel.factDetail(db, principal, { collection: values.collection, id: values.fact_id });
    if (String(d.current_version) !== values.expected_version) throw new deps.errors.StudioError('VERSION_CONFLICT');
    return deps.render({ title: 'Erase for good?', section: 'library', index: '(02) Library · Erase', heading: 'Erase for good?',
      description: '<span class="marker">This cannot be undone.</span> Every version and every stored text of this fact is destroyed.',
      body: `<section class="panel panel-danger" aria-labelledby="purge-h"><h2 id="purge-h">Confirm erasing</h2>
        ${metaList([['Collection', text(d.collection)], ['Fact ID', `<span class="mono">${text(d.id)}</span>`], ['Version', `v${d.current_version}`], ['State', esc(d.state)], ['Versions kept', String(d.history.length)]])}
        <p>The ID stays reserved forever and a minimal record (ID, last version, time) remains so that it can never be reused. Exports made earlier still contain the old text.</p>
        <form method="post" action="/library/purge/confirm">${hidden({ csrf: deps.csrf, collection: d.collection, fact_id: d.id, expected_version: String(d.current_version), confirm: 'permanent' })}
        <div class="actions"><button class="button button-danger">Erase permanently</button>${link(factHref(d.collection, d.id), 'Cancel, keep it')}</div></form></section>` });
  });

  router.post('/library/purge/confirm', async ({ form }) => {
    const principal = await deps.principal();
    const values = { ...fromForm(form), confirm: one(form, 'confirm') };
    const result = await actions.purgeFactDirect(db, principal, values, deps.signerOptions?.() ?? {});
    if (result.ok) return redirect(noticeUrl('/library', result.signing_warning ? 'purged_unsigned' : 'purged'));
    return failurePage(deps, result, values);
  });
}

function failurePage(deps, result, values) {
  const back = values.collection && values.fact_id ? link(factHref(values.collection, values.fact_id), 'Reload this fact') : link('/library', 'Back to Library');
  return deps.render({ title: 'Not done', section: 'library', index: '(02) Library', heading: 'Not done', error: result.message, body: `<p>${back}</p>` }, { status: result.status });
}

function historyList(d) {
  const items = [...d.history].reverse().map(v => {
    const body = v.operation === 'delete' ? '<p class="muted">Marked as deleted. No text.</p>'
      : v.content === null ? '<p class="muted">Text not shown: this fact was deleted.</p>'
        : `${preText(v.content)}<p class="mono small muted">source: ${text(v.source)} · valid ${text(v.valid_from ?? '')}${v.expires_at ? ` → ${text(v.expires_at)}` : ''}</p>`;
    return `<li${v.version === d.current_version ? ' aria-current="true"' : ''}><div class="panel-head"><h3>Version ${v.version}</h3>${pill(v.operation, v.operation === 'delete' ? 'deleted' : '')}</div>
      <p class="mono small muted">${text(v.recorded_at_utc)} · ${text(v.actor)}</p>${body}</li>`;
  });
  return `<ol class="history" aria-label="Version history, newest first">${items.join('')}</ol>`;
}

function relationsPanel(d) {
  const rows = [...d.relations.duplicates.map(r => ['Duplicate', r]), ...d.relations.conflicts.map(r => ['Possible conflict', r])];
  if (!rows.length) return '';
  const other = r => (r.a.id === d.id ? r.b : r.a);
  return `<section class="panel" aria-labelledby="rel-h"><h2 id="rel-h">Related facts</h2><ul class="content-list">${rows.map(([label, r]) => `<li>${esc(label)} (${esc(r.similarity)}): ${link(factHref(d.collection, other(r).id), other(r).id)}${r.reasons.length ? ` — ${r.reasons.map(text).join('; ')}` : ''}</li>`).join('')}</ul>
    <p class="muted small">Lexical hints only. You decide.</p></section>`;
}

/** Declared links and witnesses of the current version. Every value is untrusted text and escaped. */
function evidencePanel(d) {
  const links = Array.isArray(d.links) ? d.links : [], witnesses = Array.isArray(d.witnesses) ? d.witnesses : [];
  if (!links.length && !witnesses.length) return '';
  const linkItems = links.map(l => `<li>${text(String(l.type ?? '').replace('_', ' '))}: ${link(factHref(d.collection, l.target_id), l.target_id)}</li>`);
  const witnessItems = witnesses.map(w => `<li>${text(String(w.kind ?? '').replace('_', ' '))}${Object.entries(w).filter(([k, v]) => k !== 'kind' && ['string', 'number', 'boolean'].includes(typeof v)).map(([k, v]) => ` <span class="mono small">${text(k)}=${text(clip(v, 120))}</span>`).join('')}</li>`);
  return `<section class="panel" aria-labelledby="ev-h"><h2 id="ev-h">Links &amp; evidence</h2>
    ${linkItems.length ? `<h3>Links</h3><ul class="content-list">${linkItems.join('')}</ul>` : ''}
    ${witnessItems.length ? `<h3>Witnesses</h3><ul class="content-list">${witnessItems.join('')}</ul>` : ''}
    <p class="muted small">Declared by the fact. Read-only here; drift shows up in Health.</p></section>`;
}

const ASOF_ERRORS = { NOT_FOUND: 'No version of this fact was recorded then.', NOT_CURRENT: 'A version existed, but it was not valid at that time.', INVALID_TIME: 'That date is not valid. Use 2026-12-01 or 2026-12-01T10:00:00Z.' };

/** Read-only bitemporal view: what was valid at a date, as recorded at a date. Never writes. */
function timeTravelPanel(d) {
  const a = d.asOf;
  let result = '';
  if (a) {
    result = a.fact
      ? `<div class="notice" role="status"><strong>Version ${esc(a.fact.version)}</strong> was valid at ${text(a.fact.as_of.valid_at)} as recorded by ${text(a.fact.as_of.recorded_at)}${a.fact.current_version !== a.fact.version ? ` (now v${esc(a.fact.current_version)})` : ''}.</div>${preText(a.fact.content)}<p class="mono small muted">source: ${text(a.fact.source)} · valid ${text(a.fact.valid_from)}${a.fact.expires_at ? ` → ${text(a.fact.expires_at)}` : ''} · ${text(a.fact.actor)}</p>`
      : `<p class="notice" role="status">${text(ASOF_ERRORS[a.error] ?? 'Nothing to show for that time.')}</p>`;
  }
  return `<details class="panel"${a ? ' open' : ''}><summary>Time-travel (as_of)</summary>
    <form class="filters" method="get" action="${esc(factHref(d.collection, d.id))}" aria-label="Time-travel">
      ${textInput({ id: 'valid_at', name: 'valid_at', value: a?.valid_at ?? '', label: 'Valid at', placeholder: '2026-12-01', required: true })}
      ${textInput({ id: 'recorded_at', name: 'recorded_at', value: a?.recorded_at ?? '', label: 'Recorded by', placeholder: 'empty = now' })}
      <button class="button button-outline">Show</button></form>${result}
    <p class="muted small">Read-only. Nothing is changed by looking.</p></details>`;
}

function detailPage(d, { csrf, notice, presenceOnly }) {
  const crumb = `<p class="breadcrumb">${link('/library', 'Library')} / ${text(d.collection)} / ${text(d.id)}</p>`;
  if (d.state === 'deleted') {
    return { title: d.id, section: 'library', index: '(02) Library · Fact', heading: d.id, notice,
      description: `<span class="marker">Deleted.</span> The ID stays reserved. No text is shown for a deleted fact.`,
      body: `${crumb}<section class="panel"><div class="panel-head"><h2>Tombstone</h2>${pill('deleted', 'deleted')}</div>
        ${metaList([['Collection', text(d.collection)], ['Last version', `v${d.current_version}`]])}
        ${presenceOnly ? '' : `<form method="post" action="/library/purge/preview">${hidden({ csrf, collection: d.collection, fact_id: d.id, expected_version: String(d.current_version) })}
        <div class="actions"><button class="button button-danger">Erase history for good…</button></div></form>`}</section>
        ${d.asOf ? timeTravelPanel(d) : ''}<h2>History</h2>${historyList(d)}` };
  }
  const f = d.fact;
  const values = { collection: f.collection, fact_id: f.id, expected_version: String(f.version), content: f.content, source: f.source, observed_at: dateOnly(f.observed_at), valid_from: dateOnly(f.valid_from), expires_at: dateOnly(f.expires_at), links: f.links !== undefined ? JSON.stringify(f.links, null, 1) : '' };
  return { title: f.id, section: 'library', index: '(02) Library · Fact', heading: f.id, notice,
    description: `${d.state === 'inactive' ? '<span class="marker">Not valid right now</span> (expired or not yet valid). ' : ''}Version ${f.version} of ${esc(d.history.length)}.`,
    body: `${crumb}<section class="panel" aria-labelledby="fact-h"><div class="panel-head"><h2 id="fact-h">Current text</h2>${pill(`v${f.version}`, 'current')}</div>
      ${metaList([['Collection', text(f.collection)], ['Source', text(f.source)], ['Actor', text(f.actor)], ['Recorded', text(f.recorded_at_utc)], ['Observed', text(f.observed_at)], ['Valid from', text(f.valid_from)], ['Valid until', text(f.expires_at ?? 'No expiry')]])}
      ${preText(f.content)}</section>
      ${relationsPanel(d)}${evidencePanel(d)}${timeTravelPanel(d)}
      ${presenceOnly ? '' : `<section class="panel" aria-labelledby="edit-h"><h2 id="edit-h">Edit</h2>${factForm({ csrf, collections: [f.collection], values, creating: false, idPrefix: 'edit' })}</section>
      <section class="panel" aria-labelledby="danger-h"><h2 id="danger-h">Delete or erase</h2>
        <details><summary>Delete this fact</summary><p>The fact is marked as deleted and stops appearing in lists and search. Its ID can never be rewritten. Older versions stay in the ledger until you erase them.</p>
        <form method="post" action="/library/delete">${hidden({ csrf, collection: f.collection, fact_id: f.id, expected_version: String(f.version), confirm: 'delete' })}<div class="actions"><button class="button button-outline">Mark as deleted</button></div></form></details>
        <details><summary>Erase for good</summary><p>Destroys every version. You will be asked to confirm on the next screen.</p>
        <form method="post" action="/library/purge/preview">${hidden({ csrf, collection: f.collection, fact_id: f.id, expected_version: String(f.version) })}<div class="actions"><button class="button button-danger">Continue to erase…</button></div></form></details></section>`}
      <h2>History</h2>${historyList(d)}` };
}
