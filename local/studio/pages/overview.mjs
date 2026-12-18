/** Overview: local file, collections, waiting proposals, health summary, quick links. Read-only. */
import { esc, text, link, pill, emptyState, metaList, tableWrap } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';

export const nav = { id: 'overview', label: 'Overview', href: '/', order: 1 };

const bytesText = n => n === null ? 'unknown' : n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`;

const TRUST = { verified: ['verified', 'current'], partial: ['partial', 'pending'], unsigned: ['unsigned', ''], tampered: ['tampered', 'danger'], deferred: ['deferred', 'pending'] };
const TRUST_HINT = {
  verified: 'Every receipt is signed and the hash chain checks out.',
  partial: 'Some receipts are signed, others are not yet. Nothing is broken.',
  unsigned: 'No signed receipts yet. Run shared-memory keys init to start signing new writes.',
  tampered: 'The signed chain does not match the stored data. Do not trust this file until you know why.',
  deferred: 'Full ledger verification is deferred for this large collection to bound one request. Run shared-memory verify when you need the complete check.'
};
/** Compact ledger-integrity row. Status words come from a fixed table, counts are numbers; nothing user-supplied is rendered. */
function trustPanel(trust) {
  if (!trust) return '';
  const cols = Array.isArray(trust.collections) ? trust.collections : [];
  const sum = key => cols.reduce((n, c) => n + (Number(c[key]) || 0), 0);
  const total = sum('verified_count') + sum('unsigned_count') + sum('purged_count');
  if (!total && trust.status !== 'tampered' && trust.status !== 'deferred') return '';
  const [label, kind] = TRUST[trust.status] ?? TRUST.unsigned;
  return `<section class="panel" aria-labelledby="trust-h"><h2 id="trust-h">Ledger integrity</h2>
    <p>${pill(label, kind)} <span class="muted small">${sum('verified_count')} verified, ${sum('unsigned_count')} unsigned</span></p>
    <p class="muted small">${esc(TRUST_HINT[trust.status] ?? TRUST_HINT.unsigned)}</p></section>`;
}

export function mount(router, deps) {
  router.get('/', async ({ url }) => {
    const principal = await deps.principal();
    const m = await deps.readModel.overviewModel(deps.db, principal, {});
    const empty = m.totals.facts === 0 && m.totals.pending === 0;
    const stats = `<dl class="stats" aria-label="Totals">
      <div class="stat"><dt>Facts</dt><dd>${m.totals.facts}<small class="muted"> / ${m.totals.capacity}</small></dd></div>
      <div class="stat"><dt>Waiting proposals</dt><dd>${m.totals.pending}</dd></div>
      <div class="stat"><dt>Cannot apply</dt><dd>${m.totals.blocked}</dd></div>
      <div class="stat"><dt>Health findings</dt><dd>${m.healthSummary.findings}</dd></div></dl>`;
    const rows = m.collections.map(c => `<tr><th scope="row">${link(`/library?collection=${encodeURIComponent(c.name)}`, c.name)}</th><td>${c.facts} of ${c.capacity}</td><td>${c.pending ? link(`/inbox?collection=${encodeURIComponent(c.name)}`, String(c.pending)) : '0'}</td><td>${c.blocked}</td></tr>`);
    const h = m.healthSummary;
    const partialCollections = Number(h.relations_incomplete || 0);
    const body = `${empty ? emptyState('Nothing here yet', 'Ask an assistant to propose a fact, <a href="/library">add one in Library</a>, or <a href="/settings/import">import a Markdown file</a>. Proposals appear in the <a href="/inbox">Inbox</a>.') : ''}
      ${stats}
      ${trustPanel(m.trust)}
      <section class="panel" aria-labelledby="file-h"><div class="panel-head"><h2 id="file-h">Local memory file</h2>${link('/settings', 'Settings')}</div>
        ${metaList([['Database', `<span class="mono">${text(m.database)}</span>`], ['Size', esc(bytesText(m.bytes))], ['Node', esc(m.node)], ['Last write', esc(m.recentHint.last_write_utc ?? 'none yet')]])}
        <p class="muted small"><strong>Local only.</strong> This page and everything it shows stay on this computer. There is no cloud service in Studio.</p></section>
      <section aria-labelledby="col-h"><h2 id="col-h">Collections</h2>
        ${tableWrap(['Collection', 'Facts', 'Waiting', 'Cannot apply'], rows)}</section>
      <section class="panel" aria-labelledby="health-h"><div class="panel-head"><h2 id="health-h">Health</h2>${link('/health', 'Open Health')}</div>
        <p>${h.findings ? `${h.findings} item(s) to look at: ${h.duplicates} duplicate, ${h.possible_conflicts} possible conflict, ${h.expired} expired, ${h.expiring_soon} expiring soon, ${h.not_yet_valid} not yet valid, ${h.possibly_stale} possibly stale${partialCollections ? `, relation analysis incomplete in ${partialCollections} collection(s)` : ''}.` : 'No findings with the default settings.'}</p>
        ${partialCollections ? `<p class="notice" role="note"><strong>Partial relation analysis.</strong> Duplicate/conflict results are incomplete for ${partialCollections} collection(s); an empty or short list does not prove there are no matches. <a href="/health">Open Health</a> for the reason.</p>` : ''}
        <p class="muted small">Lexical hints only. Nothing is changed for you.</p></section>
      <section aria-labelledby="go-h"><h2 id="go-h">Go to</h2><ul class="quick-links">
        <li><a href="/library">Library<small>Search, read, edit, history</small></a></li>
        <li><a href="/inbox">Inbox<small>${m.pending} waiting for you</small></a></li>
        <li><a href="/health">Health<small>Duplicates, conflicts, expiry</small></a></li>
        <li><a href="/activity">Activity<small>What changed</small></a></li>
        <li><a href="/context">Context<small>What an assistant would receive</small></a></li>
        <li><a href="/settings">Settings<small>Config, Ollama, import, export</small></a></li></ul></section>`;
    return deps.render({ title: 'Overview', section: 'overview', index: '(01) Overview', heading: 'Memory Studio',
      description: '<span class="marker">Assistants propose, only you approve.</span> Everything here reads your local SQLite file.', body, notice: noticeFrom(url.searchParams) });
  });
}
