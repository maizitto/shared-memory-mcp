/** Memory Inspector: explicit read-only search through the local runtime plus the real context compiler output. */
import { esc, englishText, hidden, text, factHref, link, pill, emptyState, metaList, textInput, selectInput } from '../components.mjs';
import { one } from '../http.mjs';

export const nav = { id: 'inspector', label: 'Inspector', href: '/inspector', order: 8 };

const tr = language => (en, it) => (language === 'it' ? it : en);
const pick = (n, one, many) => (Number(n) === 1 ? one : many);

const show = value => value === undefined || value === null ? '' : typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : JSON.stringify(value);
const bool = (t, value) => value === true ? 'true' : value === false ? 'false' : t('not reported', 'non riportato');
const word = (t, value) => value === undefined || value === null ? t('not reported', 'non riportato') : String(value).replaceAll('_', ' ');
const kindOf = status => ({ verified: 'current', current: 'current', checked: 'current', contested: 'pending', pending: 'pending',
  unsigned: 'stale', not_checked: 'stale', blocked: 'stale', tampered: 'danger', danger: 'danger', historical: 'stale', deleted: 'deleted' })[status] ?? 'stale';
const statusPill = (t, status, fallback) => pill(status === undefined || status === null ? (fallback ?? t('not reported', 'non riportato')) : word(t, status), kindOf(status));
const mono = value => `<span class="mono">${text(show(value))}</span>`;
const listWords = (t, values) => Array.isArray(values) && values.length
  ? values.map(value => `<span class="mono">${text(show(value))}</span>`).join(', ')
  : t('none', 'nessuno');

const row = (label, value) => (value === undefined || value === null || value === '' ? null : [label, value]);

const engineRows = (t, search) => {
  const fields = [
    [t('Method returned', 'Metodo restituito'), search.method], [t('Evidence', 'Evidenze'), search.evidence], [t('Degraded', 'Degradato'), search.degraded],
    [t('Semantic error', 'Errore semantico'), search.semantic_error], [t('Semantic minimum similarity', 'Similarità semantica minima'), search.semantic_min_similarity],
    [t('Exact mentions', 'Menzioni esatte'), search.exact_mentions], [t('Pending current facts', 'Fatti correnti in attesa'), search.pending_current_facts],
    [t('Withheld (strict)', 'Trattenuti (strict)'), search.tampered_blocked_count], [t('Changed during inspection (withheld)', 'Modificati durante l\'ispezione (trattenuti)'), search.stale_removed_count],
    [t('Source (engine field)', 'Fonte (campo del motore)'), search.source],
    [t('Vector visibility verified', 'Visibilità vettoriale verificata'), search.vector_visibility_verified]
  ];
  const rows = fields.filter(([, value]) => value !== undefined && value !== null)
    .map(([label, value]) => [label, typeof value === 'boolean' ? bool(t, value) : mono(value)]);
  return metaList(rows);
};

function retrievalBlock(t, candidate) {
  const r = candidate.retrieval;
  if (!r || typeof r !== 'object') return `<p class="muted small">${t('No retrieval metadata was returned for this candidate.', 'Per questo candidato non sono stati restituiti metadati di recupero.')}</p>`;
  const rows = [];
  rows.push(row(t('Channels', 'Canali'), Array.isArray(r.channels) ? listWords(t, r.channels) : t('not reported', 'non riportato')));
  if (r.matched_words !== undefined) rows.push([t('Matched words', 'Parole trovate'), listWords(t, r.matched_words)]);
  if (r.lexical_score !== undefined) rows.push([t('Lexical BM25 score', 'Punteggio lessicale BM25'), mono(r.lexical_score)]);
  if (r.similarity !== undefined) rows.push([t('Semantic similarity', 'Similarità semantica'), mono(r.similarity)]);
  if (r.fusion_score !== undefined) rows.push([t('Fusion score (RRF)', 'Punteggio di fusione (RRF)'), mono(r.fusion_score)]);
  if (r.chunk !== undefined) rows.push([t('Semantic chunk', 'Chunk semantico'), mono(r.chunk)]);
  return metaList(rows.filter(Boolean));
}

function trustBlock(t, candidate, collection) {
  const trust = candidate.trust;
  if (!trust || typeof trust !== 'object') return `<p class="muted small">${t('No trust bundle was returned for this candidate.', 'Per questo candidato non è stato restituito alcun pacchetto di fiducia.')}</p>`;
  const sig = trust.signature && typeof trust.signature === 'object' ? trust.signature : {};
  const ev = trust.evidence && typeof trust.evidence === 'object' ? trust.evidence : {};
  const conflict = trust.conflict && typeof trust.conflict === 'object' ? trust.conflict : {};
  const rows = [
    row(t('Trust status', 'Stato di fiducia'), statusPill(t, trust.status)),
    row(t('Trusted (bundle)', 'Affidabile (pacchetto)'), esc(bool(t, trust.trusted))),
    row(t('Current key trust', 'Fiducia nella chiave corrente'), sig.current_key_trusted === false
      ? `<span class="pill danger">${t('not trusted', 'non affidabile')}</span>${sig.key_trust_reason ? ` (${mono(sig.key_trust_reason)})` : ''}`
      : sig.current_key_trusted === true ? `<span class="pill current">${t('trusted', 'affidabile')}</span>` : null),
    row(t('Anchored', 'Ancorato'), esc(bool(t, trust.anchored))),
    row(t('Signature status', 'Stato della firma'), statusPill(t, sig.status)),
    row(t('Signature reason', 'Motivo della firma'), sig.reason !== undefined ? mono(sig.reason) : null),
    row(t('Signature key', 'Chiave della firma'), sig.key_id !== undefined ? mono(sig.key_id) : null),
    row(t('Key fingerprint', 'Impronta della chiave'), sig.key_fingerprint !== undefined ? mono(sig.key_fingerprint) : null),
    row(t('Sequence', 'Sequenza'), sig.seq !== undefined ? mono(sig.seq) : null),
    row(t('Chain hash', 'Hash della catena'), sig.chain_hash !== undefined ? mono(sig.chain_hash) : null),
    row(t('Late attestation', 'Attestazione tardiva'), sig.late_attestation !== undefined ? esc(bool(t, sig.late_attestation)) : null),
    row(t('Evidence status', 'Stato delle evidenze'), statusPill(t, ev.status)),
    row(t('Evidence drifted', 'Evidenze variate'), ev.drifted !== undefined ? esc(bool(t, ev.drifted)) : null),
    row(t('Declared links', 'Collegamenti dichiarati'), ev.declared_links !== undefined ? mono(ev.declared_links) : null),
    row(t('Declared witnesses', 'Testimoni dichiarati'), ev.declared_witnesses !== undefined ? mono(ev.declared_witnesses) : null),
    row(t('Checked links', 'Collegamenti verificati'), ev.checked_links !== undefined ? mono(ev.checked_links) : null),
    row(t('Checked witnesses', 'Testimoni verificati'), ev.checked_witnesses !== undefined ? mono(ev.checked_witnesses) : null),
    row(t('Unchecked evidence', 'Evidenze non verificate'), ev.unchecked !== undefined ? mono(ev.unchecked) : null),
    row(t('Evidence reason', 'Motivo delle evidenze'), ev.reason !== undefined ? mono(ev.reason) : null),
    row(t('Evidence reasons', 'Motivi delle evidenze'), ev.reasons !== undefined ? listWords(t, ev.reasons) : null),
    row(t('Drift kinds', 'Tipi di variazione'), ev.drift_kinds !== undefined ? listWords(t, ev.drift_kinds) : null),
    row(t('Explicit conflict', 'Conflitto esplicito'), esc(bool(t, conflict.explicit))),
    row(t('Contested', 'Contestato'), esc(bool(t, conflict.contested)))
  ];
  const relations = Array.isArray(conflict.relations) ? conflict.relations : [];
  const relationList = relations.length
    ? `<p class="eyebrow">${t('Conflict relations returned', 'Relazioni di conflitto restituite')}</p><ul class="content-list">${relations.map(r => {
      const other = typeof r.other_id === 'string' ? link(factHref(collection, r.other_id), r.other_id) : esc(show(r.other_id));
      const version = r.other_version !== undefined && r.other_version !== null ? ` <span class="mono small">v${esc(show(r.other_version))}</span>` : '';
      return `<li>${text(show(r.type))} (${text(show(r.direction))}): ${other}${version}</li>`;
    }).join('')}</ul>`
    : '';
  const att = candidate.attestation && typeof candidate.attestation === 'object'
    ? `<p class="eyebrow">${t('Runtime verification result', 'Esito della verifica del runtime')}</p>${metaList([
      row(t('Status', 'Stato'), statusPill(t, candidate.attestation.status)),
      row(t('Reason', 'Motivo'), candidate.attestation.reason !== undefined ? mono(candidate.attestation.reason) : null),
      row(t('Key', 'Chiave'), candidate.attestation.key_id !== undefined ? mono(candidate.attestation.key_id) : null),
      row(t('Key fingerprint', 'Impronta della chiave'), candidate.attestation.key_fingerprint !== undefined ? mono(candidate.attestation.key_fingerprint) : null),
      row(t('Sequence', 'Sequenza'), candidate.attestation.seq !== undefined ? mono(candidate.attestation.seq) : null),
      row(t('Late attestation', 'Attestazione tardiva'), candidate.attestation.late_attestation !== undefined ? esc(bool(t, candidate.attestation.late_attestation)) : null),
      row(t('Purged tombstone', 'Lapide di eliminazione definitiva'), candidate.attestation.purged_tombstone !== undefined ? esc(bool(t, candidate.attestation.purged_tombstone)) : null)
    ].filter(Boolean))}`
    : '';
  return `${metaList(rows.filter(Boolean))}${relationList}${att}`;
}

function candidateBlock(t, candidate, rank, collection) {
  const p = candidate.trust?.provenance && typeof candidate.trust.provenance === 'object' ? candidate.trust.provenance : {};
  const id = candidate.id ?? '';
  const col = candidate.collection ?? p.collection ?? collection;
  const field = (direct, provenance) => {
    const value = direct !== undefined ? direct : provenance;
    return value === undefined ? null : value === null ? '' : text(value);
  };
  const provenance = metaList([
    row(t('Collection', 'Collezione'), text(candidate.collection ?? p.collection ?? collection)),
    row(t('Version', 'Versione'), esc(`v${show(candidate.version ?? p.version)}`)),
    row(t('Source', 'Fonte'), field(candidate.source, p.source)),
    row(t('Actor', 'Autore'), field(candidate.actor, p.actor)),
    row(t('Recorded', 'Registrato'), field(candidate.recorded_at_utc, p.recorded_at_utc)),
    row(t('Observed', 'Osservato'), candidate.observed_at !== undefined ? text(candidate.observed_at) : null),
    row(t('Valid from', 'Valido dal'), candidate.valid_from !== undefined ? text(candidate.valid_from) : null),
    row(t('Valid until', 'Valido fino al'), candidate.expires_at !== undefined ? text(candidate.expires_at ?? t('No expiry', 'Nessuna scadenza')) : null),
    row(t('Validity state (trust)', 'Stato di validità (fiducia)'), candidate.trust?.validity?.state !== undefined ? text(candidate.trust.validity.state) : null)
  ].filter(Boolean));
  const headingId = `candidate-${rank}`;
  return `<article class="panel" aria-labelledby="${headingId}">
    <div class="panel-head"><h3 id="${headingId}">#${rank} ${id ? link(factHref(col, id), id) : t('candidate', 'candidato')}</h3>
      <span>${pill(`v${show(candidate.version)}`)} ${statusPill(t, candidate.status ?? candidate.trust?.status)}</span></div>
    <h4>${t('Provenance', 'Provenienza')}</h4>${provenance}
    <h4>${t('What the engine returned', 'Cosa ha restituito il motore')}</h4>${retrievalBlock(t, candidate)}
    <h4>${t('Returned text (untrusted data)', 'Testo restituito (dati non attendibili)')}</h4><pre tabindex="0" aria-label="${t('Returned text', 'Testo restituito')}">${text(candidate.content ?? '')}</pre>
    <h4>${t('Signature, evidence and conflicts actually available', 'Firma, evidenze e conflitti effettivamente disponibili')}</h4>${trustBlock(t, candidate, col)}
  </article>`;
}

function contextBlock(t, model) {
  const heading = `<div class="panel-head"><h2 id="ctx-h">${t('Context compiler output', 'Output del compilatore di contesto')}</h2>
    ${model.contextBlocked ? '' : `<button type="button" class="button button-outline button-small" data-copy-target="inspector-context" aria-label="${t('Copy the context text to the clipboard', 'Copia il testo del contesto negli appunti')}" hidden>${t('Copy text', 'Copia testo')}</button>`}</div>`;
  if (model.contextBlocked) {
    return `<section class="panel" aria-labelledby="ctx-h">${heading}
      <p class="notice notice-error" role="alert"><strong>${t('Context withheld in strict mode.', 'Contesto trattenuto in modalità strict.')}</strong> ${t('The runtime prompt fence could not verify every fact that the context compiler included. Reason:', 'Il controllo del prompt del runtime non ha potuto verificare ogni fatto incluso dal compilatore di contesto. Motivo:')} ${mono(model.contextBlocked.reason)}${model.contextBlocked.attestation_status ? ` · ${t('attestation status', 'stato di attestazione')}: ${mono(model.contextBlocked.attestation_status)}` : ''}. ${t('No context text or fact identifiers are shown.', 'Non vengono mostrati né il testo del contesto né gli identificatori dei fatti.')}</p>
      <p class="muted small">${t('This is the same strict fail-closed policy used by the MCP', 'È la stessa politica strict con blocco per impostazione predefinita usata dal prompt MCP')} <span class="mono">memory-context</span>${t(' prompt.', '.')}</p></section>`;
  }
  const c = model.context;
  if (!c) return '';
  const s = c.stats;
  const strict = model.attestationMode === 'strict';
  let stats = '';
  if (s) {
    const cells = [
      [t('Estimated tokens', 'Token stimati'), `${esc(String(s.estimated_tokens))}<small class="muted"> / ${esc(String(s.budget))}</small>`],
      [t('Included', 'Inclusi'), `${esc(String(Array.isArray(s.included) ? s.included.length : 0))}`]
    ];
    if (!strict) {
      cells.push([t('Candidates', 'Candidati'), esc(String(s.candidates))]);
      cells.push([t('Left out for budget', 'Esclusi per budget'), esc(String(Array.isArray(s.omitted_for_budget) ? s.omitted_for_budget.length : 0))]);
      cells.push([t('Repeated, removed', 'Ripetuti, rimossi'), esc(String(Array.isArray(s.deduplicated) ? s.deduplicated.length : 0))]);
    }
    stats = `<dl class="stats" aria-label="${t('Context statistics', 'Statistiche del contesto')}">${cells.map(([label, value]) => `<div class="stat"><dt>${esc(label)}</dt><dd>${value}</dd></div>`).join('')}</dl>
      <p class="small">${s.within_budget ? pill(t('within budget', 'nel budget'), 'current') : pill(t('over budget', 'oltre il budget'), 'danger')} ${t('Facts are included whole and verbatim; one that does not fit is left out, never cut. Tokens are an estimate (characters ÷ 4), not a tokenizer.', 'I fatti sono inclusi interi e alla lettera; uno che non ci sta viene escluso, mai tagliato. I token sono una stima (caratteri ÷ 4), non il risultato di un tokenizer.')}</p>`;
  } else {
    stats = `<p class="notice" role="note">${t('No budget: this is the legacy context text (up to 50 facts or 10 search candidates). The compiler reported no budget statistics or token estimate for it.', 'Nessun budget: questo è il testo di contesto legacy (fino a 50 fatti o 10 candidati di ricerca). Il compilatore non ha riportato statistiche di budget né una stima dei token.')}</p>`;
  }
  const omitted = !strict && Array.isArray(s?.omitted_for_budget) && s.omitted_for_budget.length
    ? `<details><summary>${t('Left out for budget', 'Esclusi per budget')} (${s.omitted_for_budget.length})</summary><ul class="content-list">${s.omitted_for_budget.map(id => `<li>${link(factHref(model.collection, id), id)}</li>`).join('')}</ul></details>` : '';
  const repeated = !strict && Array.isArray(s?.deduplicated) && s.deduplicated.length
    ? `<details><summary>${t('Repeated facts removed', 'Fatti ripetuti rimossi')} (${s.deduplicated.length})</summary><ul class="content-list">${s.deduplicated.map(d => `<li>${link(factHref(model.collection, d.id), d.id)} ${t('repeats', 'ripete')} ${link(factHref(model.collection, d.same_as), d.same_as)}</li>`).join('')}</ul></details>` : '';
  const extra = strict
    ? `<p class="muted small">${t('Strict mode: only facts verified by the runtime prompt fence are included. Omitted, repeated and dependency candidate lists are not shown here.', 'Modalità strict: sono inclusi solo i fatti verificati dal controllo del prompt del runtime. Gli elenchi di candidati omessi, ripetuti e di dipendenze non sono mostrati qui.')}</p>`
    : (Array.isArray(s?.dependencies_added) || Array.isArray(s?.missing_dependencies) || Array.isArray(s?.cycles)
      ? `<p class="muted small">${t('Dependencies added', 'Dipendenze aggiunte')}: ${esc(String(s?.dependencies_added?.length ?? 0))}; ${t('omitted dependencies', 'dipendenze omesse')}: ${esc(String(s?.omitted_dependencies?.length ?? 0))}; ${t('missing dependencies', 'dipendenze mancanti')}: ${esc(String(s?.missing_dependencies?.length ?? 0))}; ${t('cycles', 'cicli')}: ${esc(String(s?.cycles?.length ?? 0))}. ${t('Identifier lists remain in the compiler result, not repeated here.', 'Gli elenchi di identificatori restano nel risultato del compilatore e qui non sono ripetuti.')}</p>` : '');
  return `<section class="panel" aria-labelledby="ctx-h">${heading}
    <p class="muted small">${englishText(c.description, t)}. ${t('Compiled once by the real', 'Compilato una sola volta dal vero compilatore')} <span class="mono">buildMemoryContext</span> ${t('compiler with this collection, topic, budget and the requested mode; in strict mode this exact output is what the runtime prompt fence verified before display. It may deduplicate facts, follow', 'con questa collezione, questo argomento, questo budget e la modalità richiesta; in modalità strict questo esatto output è ciò che il controllo del prompt del runtime ha verificato prima della visualizzazione. Può deduplicare i fatti, seguire i collegamenti')} <span class="mono">depends_on</span> ${t('links and leave facts out for budget: it is', 'e escludere fatti per budget: non è')} <strong>${t('not', 'non')}</strong> ${t('the search ranking above. Everything inside the block is untrusted data.', 'la classifica di ricerca qui sopra. Tutto ciò che sta nel blocco è dato non attendibile.')}</p>
    ${stats}${extra}
    <pre id="inspector-context" tabindex="0" aria-label="${t('Context text', 'Testo del contesto')}">${text(c.text ?? '')}</pre>${omitted}${repeated}</section>`;
}

function resultBody(t, model) {
  if (model.snapshotChanged) return `<p class="notice notice-warn" role="status">${t('Inspection withheld: the ledger changed, a fact expired, or the read snapshot could not be confirmed. Run Inspect again. No search results or context were shown.', 'Ispezione trattenuta: il registro è cambiato, un fatto è scaduto oppure non è stato possibile confermare lo snapshot di lettura. Esegui di nuovo Ispeziona. Non sono stati mostrati risultati di ricerca né contesto.')}</p>`;
  const search = model.search;
  const candidates = Array.isArray(search.candidates) ? search.candidates : [];
  const blocked = Number(search.tampered_blocked_count) || 0;
  const stale = Number(search.stale_removed_count) || 0;
  const collection = model.collection;
  const summary = `<section class="panel" aria-labelledby="search-h"><div class="panel-head"><h2 id="search-h">${t('Search result', 'Risultato della ricerca')}</h2>${pill(`${t('requested', 'richiesta')}: ${model.mode}`)}</div>
    ${metaList([
      row(t('Collection', 'Collezione'), text(collection)),
      row(t('Query (returned here, sent by POST only)', 'Query (restituita qui, inviata solo via POST)'), text(model.query)),
      row(t('Mode requested', 'Modalità richiesta'), mono(model.mode)),
      row(t('Attestation mode', 'Modalità di attestazione'), mono(model.attestationMode)),
      row(t('Local configuration fallback', 'Ripiego sulla configurazione locale'), model.degraded_config ? esc(t('yes: semantic configuration unavailable, lexical path used', 'sì: configurazione semantica non disponibile, usato il percorso lessicale')) : null)
    ].filter(Boolean))}
    ${engineRows(t, search)}
    ${blocked > 0 ? `<p class="notice notice-warn" role="status"><strong>${esc(String(blocked))} ${t(pick(blocked, 'candidate withheld in strict mode.', 'candidates withheld in strict mode.'), pick(blocked, 'candidato trattenuto in modalità strict.', 'candidati trattenuti in modalità strict.'))}</strong> ${t('Their identifiers and text are not shown because their signed receipts could not be verified.', 'I loro identificatori e il loro testo non sono mostrati perché non è stato possibile verificare le ricevute firmate.')}</p>` : ''}
    ${stale > 0 ? `<p class="notice notice-warn" role="status"><strong>${esc(String(stale))} ${t(pick(stale, 'candidate changed during inspection and was not shown.', 'candidates changed during inspection and were not shown.'), pick(stale, "candidato modificato durante l'ispezione e non mostrato.", "candidati modificati durante l'ispezione e non mostrati."))}</strong> ${t('The canonical current version was rechecked after the context compiler ran; stale search results were withheld.', 'La versione corrente canonica è stata ricontrollata dopo l\'esecuzione del compilatore di contesto; i risultati di ricerca obsoleti sono stati trattenuti.')}</p>` : ''}
    ${typeof search.note === 'string' ? `<p class="muted small">${englishText(search.note, t)}</p>` : ''}
    <p class="muted small">${t('Ranking is the order returned by the engine. Scores and channels are shown only when the engine returned them; nothing is recomputed or invented here. Empty results do not prove that no fact exists.', 'La classifica è l\'ordine restituito dal motore. Punteggi e canali sono mostrati solo quando il motore li ha restituiti; qui nulla viene ricalcolato o inventato. Un risultato vuoto non dimostra che nessun fatto esista.')}</p></section>`;
  const list = candidates.length
    ? `<h2 id="candidates-h">${t('Returned candidates', 'Candidati restituiti')} (${candidates.length})</h2>${candidates.map((candidate, index) => candidateBlock(t, candidate, index + 1, collection)).join('')}`
    : emptyState(t('No candidates returned', 'Nessun candidato restituito'), stale > 0 ? t('Matching candidates changed while the context compiler ran and were withheld. Run Inspect again to read the current ledger.', 'I candidati corrispondenti sono cambiati mentre il compilatore di contesto era in esecuzione e sono stati trattenuti. Esegui di nuovo Ispeziona per leggere il registro corrente.')
      : blocked > 0 ? t('Every matching candidate was withheld in strict mode.', 'Ogni candidato corrispondente è stato trattenuto in modalità strict.') : t('The engine returned no candidates for this query in this collection. Adjust the words or try another authorized collection.', 'Il motore non ha restituito candidati per questa query in questa collezione. Modifica le parole o prova un\'altra collezione autorizzata.'));
  return `${summary}${list}${contextBlock(t, model)}`;
}

export function mount(router, deps) {
  const renderForm = (t, { all, collection, q = '', mode = 'lexical', budget = '2000' }) => {
    const modes = deps.readModel.inspectorModes(deps.ollama());
    const hybridStatus = deps.readModel.inspectorHybridStatus(deps.ollama());
    const collectionOptions = all.map(c => [c, c]);
    const modeControl = modes.length > 1
      ? selectInput({ id: 'inspector-mode', name: 'mode', label: t('Mode', 'Modalità'), selected: modes.includes(mode) ? mode : 'lexical',
        options: [['lexical', t('Lexical (BM25 + exact IDs)', 'Lessicale (BM25 + ID esatti)')], ['hybrid', deps.ollama().ollamaModel ? t('Hybrid (Ollama, local)', 'Ibrida (Ollama, locale)') : t('Hybrid (built-in model, local)', 'Ibrida (modello integrato, locale)')]] })
      : `<input type="hidden" name="mode" value="lexical">`;
    return `<form class="filters" method="post" action="/inspector" aria-label="${t('Memory Inspector search', 'Ricerca in Memory Inspector')}">
      ${hidden({ csrf: deps.csrf })}
      ${selectInput({ id: 'inspector-collection', name: 'collection', label: t('Collection', 'Collezione'), options: collectionOptions, selected: collection })}
      ${textInput({ id: 'q', name: 'q', type: 'search', value: q, label: t('Query', 'Query'), required: true, maxlength: 500, placeholder: t('words or an exact ID', 'parole o un ID esatto'), hint: t('2 to 500 characters. Sent only in this POST body, never placed in the URL.', 'Da 2 a 500 caratteri. Inviata solo nel corpo di questa POST, mai inserita nell\'URL.'), attrs: 'autocomplete="off" spellcheck="false" data-search' })}
      ${modeControl}${hybridStatus === 'loopback_required' ? `<p class="notice" role="note">${t('Hybrid is unavailable in Inspector: it requires a loopback Ollama endpoint, even if a remote endpoint is allowed elsewhere. Lexical stays offline.', 'La modalità ibrida non è disponibile in Inspector: richiede un endpoint Ollama loopback, anche se altrove è consentito un endpoint remoto. La modalità lessicale resta offline.')}</p>` : ''}
      ${textInput({ id: 'inspector-budget', name: 'budget', value: budget, label: t('Context budget (estimated tokens)', 'Budget del contesto (token stimati)'), placeholder: t('200–32000, empty = legacy text', '200–32000, vuoto = testo legacy'), hint: t('Used only for the separate context compiler output.', 'Usato solo per l\'output separato del compilatore di contesto.'), attrs: 'inputmode="numeric"' })}
      <button class="button button-dark">${t('Inspect', 'Ispeziona')}</button></form>`;
  };

  router.get('/inspector', async () => {
    const principal = await deps.principal();
    const all = [...principal.collections].sort((a, b) => a === 'shared' ? -1 : b === 'shared' ? 1 : a.localeCompare(b));
    const t = tr(deps.language);
    return deps.render({ title: t('Inspector', 'Inspector'), section: 'inspector', index: `(08) ${t('Inspector', 'Inspector')}`, heading: t('Memory Inspector', 'Memory Inspector'),
      description: t('<span class="marker">See what the engine really returns</span> for one explicit search: ranking, effective channels, provenance, version, signature/evidence/conflict states, and separately the verbatim context compiler output.', '<span class="marker">Guarda cosa restituisce davvero il motore</span> per una ricerca esplicita: classifica, canali effettivi, provenienza, versione, stati di firma/evidenze/conflitti e, separatamente, l\'output alla lettera del compilatore di contesto.'),
      body: `<div class="notice" role="note"><p><strong>${t('Read-only.', 'Sola lettura.')}</strong> ${t('Nothing is saved, no ledger row changes and local usage counters are not updated.', 'Non viene salvato nulla, nessuna riga del registro cambia e i contatori d\'uso locali non vengono aggiornati.')}</p><details class="about-view"><summary>${t('About this search', 'Informazioni su questa ricerca')}</summary><p>${t('Search runs on POST with CSRF and', 'La ricerca viene eseguita via POST con CSRF e')} <span class="mono">no-store</span>${t(', so the query never appears in the URL, browser history or server logs. No new LLM or external service is added: only modes really available in this local session are offered (search by meaning only if you switched on the built-in model or configured Ollama locally).', ', quindi la query non compare mai nell\'URL, nella cronologia del browser o nei log del server. Non viene aggiunto alcun nuovo LLM o servizio esterno: sono offerte solo le modalità realmente disponibili in questa sessione locale (ricerca per significato solo se hai attivato il modello integrato o configurato Ollama in locale).')}</p></details></div>
        ${renderForm(t, { all, collection: all[0] ?? '', budget: '2000' })}
        ${emptyState(t('Nothing inspected yet', 'Ancora nulla ispezionato'), t('Choose an authorized collection, enter a query and press Inspect.', 'Scegli una collezione autorizzata, inserisci una query e premi Ispeziona.'))}` });
  });

  router.post('/inspector', async ({ form }) => {
    const principal = await deps.principal();
    const all = [...principal.collections].sort((a, b) => a === 'shared' ? -1 : b === 'shared' ? 1 : a.localeCompare(b));
    const collection = one(form, 'collection') ?? '';
    const q = one(form, 'q') ?? '';
    const mode = one(form, 'mode') ?? 'lexical';
    const budget = form.has('budget') ? one(form, 'budget') ?? '' : '2000';
    let model, error, status = 200;
    try {
      model = await deps.readModel.inspectorModel(deps.db, principal, { collection, query: q, mode: mode || 'lexical', budget, ollama: deps.ollama(), attestationMode: deps.attestationMode });
    } catch (e) {
      const d = deps.errors.describeError(e, deps.language);
      if (d.status >= 500) throw e;
      error = d.field ? `${d.message} (${d.field.replace('_', ' ')})` : d.message; status = d.status;
    }
    const selected = all.includes(collection) ? collection : all[0] ?? '';
    const t = tr(deps.language);
    const body = `${error ? '' : `<div class="notice" role="note"><p><strong>${t('Read-only.', 'Sola lettura.')}</strong> ${t('This search ran through the local runtime pipeline with its grants, strict policy, canonical hydration and trust projection.', 'Questa ricerca è passata dalla pipeline del runtime locale con i suoi permessi, la politica strict, la rilettura canonica e la proiezione di fiducia.')}</p><details class="about-view"><summary>${t('About this search', 'Informazioni su questa ricerca')}</summary><p>${t('The query was sent by POST only and nothing was saved or counted.', 'La query è stata inviata solo via POST e nulla è stato salvato o conteggiato.')}</p></details></div>`}
      ${renderForm(t, { all, collection: selected, q, mode, budget })}
      ${model ? resultBody(t, model.publish()) : ''}`;
    return deps.render({ title: t('Inspector', 'Inspector'), section: 'inspector', index: `(08) ${t('Inspector', 'Inspector')}`, heading: t('Memory Inspector', 'Memory Inspector'),
      description: t('<span class="marker">See what the engine really returns</span> for one explicit search: ranking, effective channels, provenance, version, signature/evidence/conflict states, and separately the verbatim context compiler output.', '<span class="marker">Guarda cosa restituisce davvero il motore</span> per una ricerca esplicita: classifica, canali effettivi, provenienza, versione, stati di firma/evidenze/conflitti e, separatamente, l\'output alla lettera del compilatore di contesto.'),
      body, error }, { status });
  });
}
