/** Settings: collections, local configuration (read-only), optional Ollama check and reindex. Nothing is saved to disk. */
import { esc, hidden, text, link, pill, metaList, tableWrap, emptyState } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { redirect } from '../http.mjs';

export const nav = { id: 'settings', label: 'Settings', href: '/settings', order: 7 };

const copyBlock = (id, label, value) => `<div class="panel-head"><h3>${esc(label)}</h3><button type="button" class="button button-outline button-small" data-copy-target="${esc(id)}" aria-label="Copy ${esc(label)} to the clipboard" hidden>Copy</button></div><pre id="${esc(id)}" tabindex="0" aria-label="${esc(label)}">${text(value)}</pre>`;

export function mount(router, deps) {
  async function page({ url, notice, error, status = 200, probe }) {
    const principal = await deps.principal();
    const o = deps.options;
    const m = await deps.readModel.settingsModel(deps.db, principal, { dbPath: o.dbPath, explicitCollections: o.explicitCollections, ollamaModel: o.ollamaModel, ollamaHost: o.ollamaHost, allowRemoteOllama: o.allowRemoteOllama, keysDir: o.keysDir ?? deps.keysDir });
    const overview = await deps.readModel.collectionsModel(deps.db, principal, {});
    const collections = `<section class="panel" aria-labelledby="col-h"><h2 id="col-h">Collections</h2>
      ${overview.length ? tableWrap(['Collection', 'Facts', 'Waiting'], overview.map(c => `<tr><th scope="row">${text(c.name)}</th><td>${c.facts} of ${c.capacity}</td><td>${c.pending}</td></tr>`)) : emptyState('No collections')}
      <p class="muted small">${o.explicitCollections ? 'Studio was started with fixed collections (--collection).' : 'Studio lists every collection that has facts or waiting proposals in this file.'} To start a new collection, let an assistant propose into it or start Studio with <span class="mono">--collection name</span>. Each collection has a configurable capacity (default 200 facts; raise it with <span class="mono">shared-memory capacity --set N</span>).</p></section>`;
    const config = `<section class="panel" aria-labelledby="cfg-h"><h2 id="cfg-h">Configuration</h2>
      ${metaList([['Database', `<span class="mono">${text(m.database)}</span>`], ['Node', esc(m.node)], ['Where', 'Local file on this computer. No cloud.']])}
      <p class="muted small">Read-only. Studio never edits your assistants' settings or writes a config file. Change them with the command line or environment variables.</p>
      <details><summary>Connect an assistant</summary>${m.clientConfig.map(c => `<h3>${text(c.kind)}</h3><p class="muted small">${text(c.title)}</p>${copyBlock(`cfg-${c.kind}`, `${c.kind} setup`, c.text)}`).join('')}</details>
      <details><summary>Instructions for assistants</summary><p class="muted small">Paste into AGENTS.md or CLAUDE.md.</p>${copyBlock('cfg-instructions', 'assistant instructions', m.instructions)}</details></section>`;
    const keyRows = (m.keys ?? []).map(k => `<tr><th scope="row" class="mono">${text(k.key_id)}</th><td>${text(k.label)}</td><td>${k.revoked_at_ms ? pill('revoked', 'danger') : k.active ? pill('active', 'current') : pill('registered')}</td><td>${k.has_local_private_key ? (k.encrypted ? 'yes, passphrase protected' : 'yes') : 'no'}</td></tr>`);
    const keys = `<section class="panel" aria-labelledby="keys-h"><h2 id="keys-h">Signing keys</h2>
      ${keyRows.length ? tableWrap(['Key', 'Label', 'Status', 'Private key on this computer'], keyRows) : `<p>No signing key yet. Run <span class="mono">shared-memory keys init</span> to sign new receipts.</p>`}
      <p class="muted small">Read-only. Only public keys are stored in the database; private keys stay in a local key folder and are never shown here.</p></section>`;
    const ol = m.ollama;
    const result = probe ? `<div class="notice" role="status">${probe.model_present ? `Ollama answered and the model ${text(ol.model)} is installed.` : `Ollama answered, but the model ${text(ol.model)} was not found.`}<ul class="content-list">${probe.models.map(x => `<li class="mono">${text(x)}</li>`).join('') || '<li>No models listed.</li>'}</ul></div>` : '';
    const ollama = `<section class="panel" aria-labelledby="ol-h"><h2 id="ol-h">Ollama (optional)</h2>
      ${ol.configured ? `${metaList([['Model', `<span class="mono">${text(ol.model)}</span>`], ['Host', `<span class="mono">${text(ol.host ?? 'http://127.0.0.1:11434')}</span>`], ['Loopback', ol.loopback ? pill('yes', 'current') : pill('remote, explicitly allowed', 'pending')]])}
        <p class="muted small">Semantic search is optional. Without it, search stays lexical. Checking only asks Ollama for its list of models and sends none of your text. Reindexing sends fact text to this host to compute embeddings.</p>${result}
        <div class="actions"><form method="post" action="/settings/ollama/check">${hidden({ csrf: deps.csrf })}<button class="button button-outline">Check connection</button></form>
        <form method="post" action="/settings/ollama/reindex">${hidden({ csrf: deps.csrf })}<button class="button button-outline">Rebuild embeddings</button></form></div>`
        : `<p>Not configured. Start Studio with <span class="mono">--ollama &lt;model&gt;</span> (and <span class="mono">--ollama-host</span>) to enable hybrid search. Facts and lexical search do not need it.</p>`}</section>`;
    const transfer = `<section class="panel" aria-labelledby="tr-h"><h2 id="tr-h">Import and export</h2>
      <p>Import a Markdown file as proposals you review, or export a collection.</p><div class="actions">${link('/settings/import', 'Import and export')}</div></section>`;
    return deps.render({ title: 'Settings', section: 'settings', index: '(07) Settings', heading: 'Settings',
      description: '<span class="marker">Your local setup.</span> Collections, how assistants connect, optional Ollama, import and export.', body: `${collections}${config}${keys}${ollama}${transfer}`, notice: notice ?? noticeFrom(url.searchParams), error }, { status });
  }

  router.get('/settings', async ({ url }) => page({ url }));

  router.post('/settings/ollama/check', async ({ url }) => {
    const result = await deps.actions.probeOllama(deps.db, await deps.principal(), deps.ollama());
    return result.ok ? page({ url, probe: result }) : page({ url, error: result.message, status: result.status });
  });

  router.post('/settings/ollama/reindex', async ({ url }) => {
    const principal = await deps.principal();
    const result = await deps.actions.reindexOllama(deps.db, principal, { ...deps.ollama(), collections: [...principal.collections] });
    return result.ok ? redirect(noticeUrl('/settings', 'reindexed', result)) : page({ url, error: result.message, status: result.status });
  });
}
