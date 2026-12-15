/** Overview: local file, collections, waiting proposals, health summary, quick links. Read-only. */
import { esc, text, link, emptyState, metaList, tableWrap } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';

export const nav = { id: 'overview', label: 'Overview', href: '/', order: 1 };

const bytesText = n => n === null ? 'unknown' : n < 1024 ? `${n} bytes` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`;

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
    const body = `${empty ? emptyState('Nothing here yet', 'Ask an assistant to propose a fact, <a href="/library">add one in Library</a>, or <a href="/settings/import">import a Markdown file</a>. Proposals appear in the <a href="/inbox">Inbox</a>.') : ''}
      ${stats}
      <section class="panel" aria-labelledby="file-h"><div class="panel-head"><h2 id="file-h">Local memory file</h2>${link('/settings', 'Settings')}</div>
        ${metaList([['Database', `<span class="mono">${text(m.database)}</span>`], ['Size', esc(bytesText(m.bytes))], ['Node', esc(m.node)], ['Last write', esc(m.recentHint.last_write_utc ?? 'none yet')]])}
        <p class="muted small"><strong>Local only.</strong> This page and everything it shows stay on this computer. There is no cloud service in Studio.</p></section>
      <section aria-labelledby="col-h"><h2 id="col-h">Collections</h2>
        ${tableWrap(['Collection', 'Facts', 'Waiting', 'Cannot apply'], rows)}</section>
      <section class="panel" aria-labelledby="health-h"><div class="panel-head"><h2 id="health-h">Health</h2>${link('/health', 'Open Health')}</div>
        <p>${h.findings ? `${h.findings} item(s) to look at: ${h.duplicates} duplicate, ${h.possible_conflicts} possible conflict, ${h.expired} expired, ${h.expiring_soon} expiring soon, ${h.not_yet_valid} not yet valid, ${h.possibly_stale} possibly stale.` : 'No findings with the default settings.'}</p>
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
