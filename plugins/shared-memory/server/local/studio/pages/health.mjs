/** Health: read-only doctor report (duplicates, possible conflicts, expired, expiring, not yet valid, old). No mutation anywhere. */
import { esc, englishText, text, factHref, link, pill, emptyState, metaList, tableWrap, textInput, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';
import { queryOne } from '../http.mjs';

export const nav = { id: 'health', label: 'Health', href: '/health', order: 3 };

const pick = (n, one, many) => (Number(n) === 1 ? one : many);
const idLink = (col, item) => `${link(factHref(col, item.id), item.id)} <span class="mono small">v${esc(item.version)}</span>`;

function pairRows(col, list, withReasons, t) {
  return list.map(x => `<tr><td>${idLink(col, x.a)}</td><td>${idLink(col, x.b)}</td><td>${withReasons ? pill(t('possible conflict', 'possibile conflitto'), 'pending') : esc(t(x.relation.replace('_', ' '), RELATION_IT[x.relation] ?? x.relation.replace('_', ' ')))}</td><td class="mono">${esc(x.similarity)}</td>${withReasons ? `<td>${x.reasons.map(r => englishText(r, t)).join('; ')}</td>` : ''}</tr>`);
}
const RELATION_IT = { identical: 'identico', near_duplicate: 'quasi duplicato' };
const section = (id, title, count, inner) => `<section class="report-section" aria-labelledby="${id}"><h3 id="${id}">${esc(title)} (${count})</h3>${inner}</section>`;

const REASONS = { missing: 'target is missing', deleted: 'target was deleted', version_changed: 'target version changed', expired: 'target has expired', not_yet_valid: 'target is not yet valid' };
const REASONS_IT = { missing: 'il bersaglio manca', deleted: 'il bersaglio è stato eliminato', version_changed: 'la versione del bersaglio è cambiata', expired: 'il bersaglio è scaduto', not_yet_valid: 'il bersaglio non è ancora valido' };
const reasonText = (reason, t) => t(REASONS[reason] ?? String(reason ?? 'unknown'), REASONS_IT[reason] ?? String(reason ?? 'sconosciuto'));

/** Evidence & Drift: structural findings from declared links and witnesses. Every value is escaped. */
function evidenceSection(c, ev, t, zeroChecks) {
  if (!ev || !ev.summary) return '';
  const drift = Array.isArray(ev.dependency_drift) ? ev.dependency_drift : [];
  const superseded = Array.isArray(ev.superseded_active) ? ev.superseded_active : [];
  const contradictions = Array.isArray(ev.explicit_contradictions) ? ev.explicit_contradictions : [];
  if (!drift.length && !superseded.length && !contradictions.length) return '';
  const pair = list => tableWrap([t('Fact', 'Fatto'), t('Target', 'Bersaglio'), t('Target version', 'Versione del bersaglio')], list.map(x => `<tr><td>${link(factHref(c, x.fact_id), x.fact_id)}</td><td class="mono">${text(x.target_id)}</td><td class="mono">${text(x.target_version ?? '')}</td></tr>`));
  const subchecks = [
    [`drift-${esc(c)}`, t('Dependency drift', 'Scostamento delle dipendenze'), drift.length, () => tableWrap([t('Fact', 'Fatto'), t('Kind', 'Tipo'), t('Target', 'Bersaglio'), t('Why', 'Perché')], drift.map(x => `<tr><td>${link(factHref(c, x.fact_id), x.fact_id)}</td><td>${text(String(x.kind ?? '').replace('_', ' '))}</td><td class="mono">${text(x.collection && x.collection !== c ? `${x.collection}/${x.target_id}` : x.target_id)}</td><td>${text(reasonText(x.reason, t))}${x.expected_version != null ? ` <span class="mono small">(${t('expected', 'attesa')} v${esc(x.expected_version)}, ${t('now', 'ora')} ${x.actual_version == null ? t('none', 'nessuna') : `v${esc(x.actual_version)}`})</span>` : ''}</td></tr>`))],
    [`sup-${esc(c)}`, t('Superseded but still active', 'Sostituiti ma ancora attivi'), superseded.length, () => pair(superseded)],
    [`ctr-${esc(c)}`, t('Explicit contradictions', 'Contraddizioni esplicite'), contradictions.length, () => pair(contradictions)]
  ];
  const rendered = [];
  for (const [id, title, count, inner] of subchecks) {
    if (count) rendered.push(section(id, title, count, inner()));
    else zeroChecks.push(title);
  }
  return `<section class="report-section" aria-labelledby="ev-${esc(c)}"><h3 id="ev-${esc(c)}">${t('Evidence &amp; Drift', 'Evidenze e scostamenti')} (${drift.length + superseded.length + contradictions.length})</h3>
    <p class="muted small">${t('Declared links and witnesses that no longer hold. Read-only: you decide what to update.', 'Collegamenti e testimoni dichiarati che non reggono più. Sola lettura: sei tu a decidere cosa aggiornare.')}</p>
    ${rendered.join('')}</section>`;
}

/** Local usage hints: facts nobody has read or searched, and facts gone cold. Read-only, every value escaped. */
function usageSection(c, u, t) {
  if (!u) return '';
  const never = Array.isArray(u.never_accessed) ? u.never_accessed : [], cold = Array.isArray(u.cold_facts) ? u.cold_facts : [];
  if (!never.length && !cold.length) return '';
  const ids = list => `<ul class="content-list">${list.slice(0, 20).map(id => `<li>${link(factHref(c, id), id)}</li>`).join('')}</ul>${list.length > 20 ? `<p class="muted small">${t(`and ${list.length - 20} more.`, `e altri ${list.length - 20}.`)}</p>` : ''}`;
  return `<section class="report-section" aria-labelledby="use-${esc(c)}"><h3 id="use-${esc(c)}">${t(`Unused &amp; cold facts (${never.length} never read, ${cold.length} cold)`, `Fatti inutilizzati e freddi (${never.length} mai letti, ${cold.length} freddi)`)}</h3>
    <p class="muted small">${t('From local usage only, never synced. Read-only: a quiet fact may still be right.', 'Solo dall’uso locale, mai sincronizzato. Sola lettura: un fatto poco usato può essere comunque corretto.')}</p>
    ${never.length ? `<h4>${t('Never accessed', 'Mai consultati')}</h4>${ids(never)}` : ''}${cold.length ? `<h4>${t('Cold', 'Freddi')}</h4>${ids(cold)}` : ''}</section>`;
}

function report(r, t) {
  const c = r.collection, o = r.obsolescence;
  const simple = (list, cols, row) => tableWrap(cols, list.map(row));
  const checks = [
    [`dup-${esc(c)}`, t('Duplicates', 'Duplicati'), r.duplicates.length, () => tableWrap([t('Fact', 'Fatto'), t('Fact', 'Fatto'), t('Relation', 'Relazione'), t('Similarity', 'Somiglianza')], pairRows(c, r.duplicates, false, t))],
    [`con-${esc(c)}`, t('Possible conflicts', 'Possibili conflitti'), r.conflicts.length, () => tableWrap([t('Fact', 'Fatto'), t('Fact', 'Fatto'), t('Relation', 'Relazione'), t('Similarity', 'Somiglianza'), t('Why', 'Perché')], pairRows(c, r.conflicts, true, t))],
    [`exp-${esc(c)}`, t('Expired', 'Scaduti'), o.expired.length, () => simple(o.expired, [t('Fact', 'Fatto'), t('Expired', 'Scaduto il'), t('Days ago', 'Giorni fa')], x => `<tr><td>${idLink(c, x)}</td><td class="mono">${text(x.expires_at)}</td><td>${x.days_ago}</td></tr>`)],
    [`soon-${esc(c)}`, t('Expiring soon', 'In scadenza a breve'), o.expiring_soon.length, () => simple(o.expiring_soon, [t('Fact', 'Fatto'), t('Expires', 'Scade il'), t('Days left', 'Giorni rimasti')], x => `<tr><td>${idLink(c, x)}</td><td class="mono">${text(x.expires_at)}</td><td>${x.days_left}</td></tr>`)],
    [`nyv-${esc(c)}`, t('Not yet valid', 'Non ancora validi'), o.not_yet_valid.length, () => simple(o.not_yet_valid, [t('Fact', 'Fatto'), t('Valid from', 'Valido dal')], x => `<tr><td>${idLink(c, x)}</td><td class="mono">${text(x.valid_from)}</td></tr>`)],
    [`old-${esc(c)}`, t('Possibly stale', 'Forse obsoleti'), o.possibly_stale.length, () => `<p class="muted small">${t('Open a fact to confirm it is still true or correct it.', 'Apri un fatto per confermare che è ancora vero o per correggerlo.')}</p>${simple(o.possibly_stale, [t('Fact', 'Fatto'), t('Last confirmed', 'Ultima conferma'), t('Days old', 'Giorni di età')], x => `<tr><td>${idLink(c, x)}</td><td class="mono">${text(x.last_confirmed)}</td><td>${x.days_old}</td></tr>`)}`]
  ];
  const activeSections = [];
  const zeroChecks = [];
  for (const [id, title, count, inner] of checks) {
    if (count) activeSections.push(section(id, title, count, inner()));
    else zeroChecks.push(title);
  }
  const evHtml = evidenceSection(c, r.evidence, t, zeroChecks);
  const useHtml = usageSection(c, r.usage, t);
  const noFindings = Object.values(r.summary).every(n => n === 0);
  const zeroList = metaList(zeroChecks.map(label => [label, '<span class="mono">0</span>']));
  const zeroSection = zeroChecks.length
    ? (r.partial
      ? `<section class="report-section" aria-labelledby="zero-${esc(c)}"><h3 id="zero-${esc(c)}">${t('Checks with 0 items listed', 'Controlli con 0 elementi elencati')}</h3>${zeroList}</section>`
      : noFindings
        ? `<details class="report-section"><summary>${t(`Checks with no findings (${zeroChecks.length})`, `Controlli senza segnalazioni (${zeroChecks.length})`)}</summary>${zeroList}</details>`
        : `<section class="report-section" aria-labelledby="zero-${esc(c)}"><h3 id="zero-${esc(c)}">${t('Checked, nothing found', 'Controllati, nessuna segnalazione')}</h3>${zeroList}</section>`)
    : '';
  const pairs = Number(r.compared_pairs ?? 0);
  return `<article class="panel" aria-labelledby="h-${esc(c)}"><div class="panel-head"><h2 id="h-${esc(c)}">${text(c)}</h2><span class="mono small muted">${t(`${r.facts_checked} ${pick(r.facts_checked, 'fact checked', 'facts checked')}`, `${r.facts_checked} ${pick(r.facts_checked, 'fatto controllato', 'fatti controllati')}`)}</span></div>
    ${r.partial ? `<p class="notice" role="note"><strong>${t('Partial relation analysis.', 'Analisi delle relazioni parziale.')}</strong> ${esc(String(r.reason ?? 'LIMIT'))}: ${t(`${esc(String(pairs))} ${pick(pairs, 'pair checked.', 'pairs checked.')} Duplicate/conflict lists are incomplete; empty or short lists do not prove absence.`, `${esc(String(pairs))} ${pick(pairs, 'coppia controllata.', 'coppie controllate.')} Gli elenchi di duplicati/conflitti sono incompleti; elenchi vuoti o brevi non provano l’assenza.`)}</p>` : ''}
    ${noFindings ? emptyState(t('No findings', 'Nessuna segnalazione'), t('Nothing to look at in this collection with these settings.', 'Niente da guardare in questa collezione con queste impostazioni.')) : ''}
    ${activeSections.join('')}
    ${evHtml}
    ${useHtml}
    ${zeroSection}
  </article>`;
}

export function mount(router, deps) {
  router.get('/health', async ({ url }) => {
    const t = (en, it) => deps.language === 'it' ? it : en;
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all);
    const stale = queryOne(url, 'stale_days') ?? '', expiring = queryOne(url, 'expiring_days') ?? '';
    let model, error, status = 200;
    try { model = await deps.readModel.healthModel(deps.db, principal, { collection: collection || undefined, staleDays: stale, expiringDays: expiring, attestationMode: deps.attestationMode }); }
    catch (e) {
      const d = deps.errors.describeError(e, deps.language);
      if (d.status >= 500) throw e;
      error = d.field ? `${d.message} (${d.field.replace('_', ' ')})` : d.message; status = d.status;
    }
    const form = `<form class="filters" method="get" action="/health" aria-label="${t('Health settings', 'Impostazioni di Salute')}">
      ${all.length > 1 ? collectionSelect({ language: deps.language, id: 'filter-collection', collections: all, selected: collection, all: true }).replace('name="filter-collection"', 'name="collection"') : ''}
      ${textInput({ id: 'stale', name: 'stale_days', type: 'number', value: stale || '180', label: t('Stale after (days)', 'Obsoleto dopo (giorni)'), attrs: 'min="1" max="3650" inputmode="numeric"' })}
      ${textInput({ id: 'expiring', name: 'expiring_days', type: 'number', value: expiring || '14', label: t('Expiring within (days)', 'In scadenza entro (giorni)'), attrs: 'min="1" max="3650" inputmode="numeric"' })}
      <button class="button button-dark">${t('Check', 'Controlla')}</button></form>`;
    const a = model?.attestation;
    const obs = a?.unsigned_observed_failure_count ?? 0, vol = a?.unsigned_voluntary_count ?? 0, leg = a?.unsigned_legacy_unknown_count ?? 0;
    const attestationSummary = a
      ? (a.unavailable
        ? `<p class="notice" role="note"><strong>${t('Attestation verification', 'Verifica delle attestazioni')}: ${esc(a.mode)}.</strong> ${t('Receipt tables are not available in this file.', 'Le tabelle delle ricevute non sono disponibili in questo file.')}</p>`
        : `<div class="notice" role="note"><p><strong>${t('Attestation verification', 'Verifica delle attestazioni')}: ${esc(a.mode)}.</strong> ${t(`${a.unsigned_count} unsigned of ${a.receipt_count} receipt/purge ${pick(a.receipt_count, 'event', 'events')} (${a.signed_count} signed, signatures are checked by "shared-memory verify" and strict reads).`, `${a.unsigned_count} ${pick(a.unsigned_count, 'non firmato', 'non firmati')} su ${a.receipt_count} ${pick(a.receipt_count, 'evento', 'eventi')} di ricevuta/eliminazione (${a.signed_count} ${pick(a.signed_count, 'firmato', 'firmati')}; le firme sono controllate da "shared-memory verify" e dalle letture strict).`)}</p>${a.unsigned_count > 0 ? `<details class="about-view"><summary>${t('About unsigned events', 'Informazioni sugli eventi non firmati')}</summary><p>${t(`Unsigned breakdown: ${obs} observed signing ${pick(obs, 'failure', 'failures')}, ${vol} intentional CLI --unsigned, ${leg} legacy/unknown (including a crash before the failure was recorded). They stay visible in advisory mode and strict mode blocks them.`, `Dettaglio dei non firmati: ${obs} ${pick(obs, 'errore di firma osservato', 'errori di firma osservati')}, ${vol} ${pick(vol, 'voluto', 'voluti')} con CLI --unsigned, ${leg} ${pick(leg, 'legacy/sconosciuto', 'legacy/sconosciuti')} (incluso un arresto anomalo prima che l’errore fosse registrato). Restano visibili in modalità advisory e la modalità strict li blocca.`)}</p></details>` : ''}</div>`)
      : '';
    const body = `${form}${model ? `<div class="notice" role="note"><p><strong>${t('Read-only.', 'Sola lettura.')}</strong> ${t('Items are questions for you, not conclusions.', 'Gli elementi sono domande per te, non conclusioni.')}</p><details class="about-view"><summary>${t('About these checks', 'Informazioni su questi controlli')}</summary><p>${englishText(model.note, t)}</p></details></div>${model.reports.map(r => report(r, t)).join('')}${attestationSummary}` : ''}`;
    return deps.render({ title: t('Health', 'Salute'), section: 'health', index: `(03) ${t('Health', 'Salute')}`, heading: t('Health', 'Salute'),
      description: t('<span class="marker">Hints, not verdicts.</span> Duplicates, possible conflicts and facts that may be out of date. Studio changes nothing here.', '<span class="marker">Suggerimenti, non verdetti.</span> Duplicati, possibili conflitti e fatti che potrebbero essere obsoleti. Studio qui non modifica nulla.'), body, notice: noticeFrom(url.searchParams, deps.language), error }, { status });
  });
}
