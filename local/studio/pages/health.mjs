/** Health: read-only doctor report (duplicates, possible conflicts, expired, expiring, not yet valid, old). No mutation anywhere. */
import { esc, text, factHref, link, pill, emptyState, tableWrap, textInput, collectionSelect, knownCollection } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';
import { queryOne } from '../http.mjs';

export const nav = { id: 'health', label: 'Health', href: '/health', order: 4 };

const idLink = (col, item) => `${link(factHref(col, item.id), item.id)} <span class="mono small">v${esc(item.version)}</span>`;

function pairRows(col, list, withReasons) {
  return list.map(x => `<tr><td>${idLink(col, x.a)}</td><td>${idLink(col, x.b)}</td><td>${withReasons ? pill('possible conflict', 'pending') : esc(x.relation.replace('_', ' '))}</td><td class="mono">${esc(x.similarity)}</td>${withReasons ? `<td>${x.reasons.map(text).join('; ')}</td>` : ''}</tr>`);
}
const section = (id, title, count, inner) => `<section class="report-section" aria-labelledby="${id}"><h3 id="${id}">${esc(title)} (${count})</h3>${count ? inner : '<p class="muted small">None.</p>'}</section>`;

const REASONS = { missing: 'target is missing', deleted: 'target was deleted', version_changed: 'target version changed', expired: 'target has expired', not_yet_valid: 'target is not yet valid' };
const reasonText = reason => REASONS[reason] ?? String(reason ?? 'unknown');

/** Evidence & Drift: structural findings from declared links and witnesses. Every value is escaped. */
function evidenceSection(c, ev) {
  if (!ev || !ev.summary) return '';
  const drift = Array.isArray(ev.dependency_drift) ? ev.dependency_drift : [];
  const superseded = Array.isArray(ev.superseded_active) ? ev.superseded_active : [];
  const contradictions = Array.isArray(ev.explicit_contradictions) ? ev.explicit_contradictions : [];
  if (!drift.length && !superseded.length && !contradictions.length) return '';
  const pair = list => tableWrap(['Fact', 'Target', 'Target version'], list.map(x => `<tr><td>${link(factHref(c, x.fact_id), x.fact_id)}</td><td class="mono">${text(x.target_id)}</td><td class="mono">${text(x.target_version ?? '')}</td></tr>`));
  return `<section class="report-section" aria-labelledby="ev-${esc(c)}"><h3 id="ev-${esc(c)}">Evidence &amp; Drift (${drift.length + superseded.length + contradictions.length})</h3>
    <p class="muted small">Declared links and witnesses that no longer hold. Read-only: you decide what to update.</p>
    ${section(`drift-${esc(c)}`, 'Dependency drift', drift.length, tableWrap(['Fact', 'Kind', 'Target', 'Why'], drift.map(x => `<tr><td>${link(factHref(c, x.fact_id), x.fact_id)}</td><td>${text(String(x.kind ?? '').replace('_', ' '))}</td><td class="mono">${text(x.collection && x.collection !== c ? `${x.collection}/${x.target_id}` : x.target_id)}</td><td>${text(reasonText(x.reason))}${x.expected_version != null ? ` <span class="mono small">(expected v${esc(x.expected_version)}, now ${x.actual_version == null ? 'none' : `v${esc(x.actual_version)}`})</span>` : ''}</td></tr>`)))}
    ${section(`sup-${esc(c)}`, 'Superseded but still active', superseded.length, pair(superseded))}
    ${section(`ctr-${esc(c)}`, 'Explicit contradictions', contradictions.length, pair(contradictions))}</section>`;
}

/** Local usage hints: facts nobody has read or searched, and facts gone cold. Read-only, every value escaped. */
function usageSection(c, u) {
  if (!u) return '';
  const never = Array.isArray(u.never_accessed) ? u.never_accessed : [], cold = Array.isArray(u.cold_facts) ? u.cold_facts : [];
  if (!never.length && !cold.length) return '';
  const ids = list => `<ul class="content-list">${list.slice(0, 20).map(id => `<li>${link(factHref(c, id), id)}</li>`).join('')}</ul>${list.length > 20 ? `<p class="muted small">and ${list.length - 20} more.</p>` : ''}`;
  return `<section class="report-section" aria-labelledby="use-${esc(c)}"><h3 id="use-${esc(c)}">Unused &amp; cold facts (${never.length} never read, ${cold.length} cold)</h3>
    <p class="muted small">From local usage only, never synced. Read-only: a quiet fact may still be right.</p>
    ${never.length ? `<h4>Never accessed</h4>${ids(never)}` : ''}${cold.length ? `<h4>Cold</h4>${ids(cold)}` : ''}</section>`;
}

function report(r) {
  const c = r.collection, o = r.obsolescence;
  const simple = (list, cols, row) => tableWrap(cols, list.map(row));
  return `<article class="panel" aria-labelledby="h-${esc(c)}"><div class="panel-head"><h2 id="h-${esc(c)}">${text(c)}</h2><span class="mono small muted">${r.facts_checked} fact(s) checked</span></div>
    ${r.partial ? `<p class="notice" role="note"><strong>Partial relation analysis.</strong> ${esc(String(r.reason ?? 'LIMIT'))}: ${esc(String(r.compared_pairs ?? 0))} pair(s) checked. Duplicate/conflict lists are incomplete; empty or short lists do not prove absence.</p>` : ''}
    ${Object.values(r.summary).every(n => n === 0) ? emptyState('No findings', 'Nothing to look at in this collection with these settings.') : ''}
    ${section(`dup-${esc(c)}`, 'Duplicates', r.duplicates.length, tableWrap(['Fact', 'Fact', 'Relation', 'Similarity'], pairRows(c, r.duplicates, false)))}
    ${section(`con-${esc(c)}`, 'Possible conflicts', r.conflicts.length, tableWrap(['Fact', 'Fact', 'Relation', 'Similarity', 'Why'], pairRows(c, r.conflicts, true)))}
    ${section(`exp-${esc(c)}`, 'Expired', o.expired.length, simple(o.expired, ['Fact', 'Expired', 'Days ago'], x => `<tr><td>${idLink(c, x)}</td><td class="mono">${text(x.expires_at)}</td><td>${x.days_ago}</td></tr>`))}
    ${section(`soon-${esc(c)}`, 'Expiring soon', o.expiring_soon.length, simple(o.expiring_soon, ['Fact', 'Expires', 'Days left'], x => `<tr><td>${idLink(c, x)}</td><td class="mono">${text(x.expires_at)}</td><td>${x.days_left}</td></tr>`))}
    ${section(`nyv-${esc(c)}`, 'Not yet valid', o.not_yet_valid.length, simple(o.not_yet_valid, ['Fact', 'Valid from'], x => `<tr><td>${idLink(c, x)}</td><td class="mono">${text(x.valid_from)}</td></tr>`))}
    ${evidenceSection(c, r.evidence)}
    ${usageSection(c, r.usage)}
    ${section(`old-${esc(c)}`, 'Possibly stale', o.possibly_stale.length, simple(o.possibly_stale, ['Fact', 'Last confirmed', 'Days old'], x => `<tr><td>${idLink(c, x)}</td><td class="mono">${text(x.last_confirmed)}</td><td>${x.days_old}</td></tr>`))}
  </article>`;
}

export function mount(router, deps) {
  router.get('/health', async ({ url }) => {
    const principal = await deps.principal();
    const all = [...principal.collections];
    const collection = knownCollection(queryOne(url, 'collection') ?? '', all);
    const stale = queryOne(url, 'stale_days') ?? '', expiring = queryOne(url, 'expiring_days') ?? '';
    let model, error, status = 200;
    try { model = await deps.readModel.healthModel(deps.db, principal, { collection: collection || undefined, staleDays: stale, expiringDays: expiring }); }
    catch (e) {
      const d = deps.errors.describeError(e);
      if (d.status >= 500) throw e;
      error = d.field ? `${d.message} (${d.field.replace('_', ' ')})` : d.message; status = d.status;
    }
    const form = `<form class="filters" method="get" action="/health" aria-label="Health settings">
      ${all.length > 1 ? collectionSelect({ id: 'filter-collection', collections: all, selected: collection, all: true }).replace('name="filter-collection"', 'name="collection"') : ''}
      ${textInput({ id: 'stale', name: 'stale_days', type: 'number', value: stale || '180', label: 'Stale after (days)', attrs: 'min="1" max="3650" inputmode="numeric"' })}
      ${textInput({ id: 'expiring', name: 'expiring_days', type: 'number', value: expiring || '14', label: 'Expiring within (days)', attrs: 'min="1" max="3650" inputmode="numeric"' })}
      <button class="button button-dark">Check</button></form>`;
    const a = model?.attestation;
    const attestationSummary = a
      ? `<p class="notice" role="note"><strong>Attestation verification: ${esc(a.mode)}.</strong> ${a.unavailable ? 'Receipt tables are not available in this file.' : `${a.unsigned_count} unsigned of ${a.receipt_count} receipt/purge event(s) (${a.signed_count} signed, signatures are checked by "shared-memory verify" and strict reads).`}${a.unsigned_count > 0 ? ` Unsigned breakdown: ${a.unsigned_observed_failure_count ?? 0} observed signing failure(s), ${a.unsigned_voluntary_count ?? 0} intentional CLI --unsigned, ${a.unsigned_legacy_unknown_count ?? 0} legacy/unknown (including a crash before the failure was recorded). They stay visible in advisory mode and strict mode blocks them.` : ''}</p>`
      : '';
    const body = `${form}${model ? `<p class="notice" role="note"><strong>Read-only.</strong> ${text(model.note)} Items are questions for you, not conclusions.</p>${attestationSummary}${model.reports.map(report).join('')}` : ''}`;
    return deps.render({ title: 'Health', section: 'health', index: '(04) Health', heading: 'Health',
      description: '<span class="marker">Hints, not verdicts.</span> Duplicates, possible conflicts and facts that may be out of date. Studio changes nothing here.', body, notice: noticeFrom(url.searchParams), error }, { status });
  });
}
