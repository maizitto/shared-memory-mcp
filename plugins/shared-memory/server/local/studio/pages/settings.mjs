/** Settings: collections, local configuration (read-only), search by meaning (built-in model or Ollama). No setting is changed here. */
import { esc, englishText, hidden, text, link, pill, metaList, tableWrap, emptyState, copyBlock } from '../components.mjs';
import { noticeFrom, noticeUrl } from '../layout.mjs';
import { redirect } from '../http.mjs';

export const nav = { id: 'settings', label: 'Settings', href: '/settings', order: 4 };

const tr = language => (en, it) => (language === 'it' ? it : en);

export function mount(router, deps) {
  async function page({ url, notice, error, status = 200, probe }) {
    const t = tr(deps.language);
    const principal = await deps.principal();
    const o = deps.options;
    const m = await deps.readModel.settingsModel(deps.db, principal, { dbPath: o.dbPath, explicitCollections: o.explicitCollections, ollamaModel: o.ollamaModel, ollamaHost: o.ollamaHost, allowRemoteOllama: o.allowRemoteOllama, keysDir: o.keysDir ?? deps.keysDir, modelsDir: o.modelsDir });
    const overview = await deps.readModel.collectionsModel(deps.db, principal, {});
    const collections = `<section class="panel" aria-labelledby="col-h"><h2 id="col-h">${t('Collections', 'Collezioni')}</h2>
      ${overview.length ? tableWrap([t('Collection', 'Collezione'), t('Facts', 'Fatti'), t('Waiting', 'In attesa')], overview.map(c => `<tr><th scope="row">${text(c.name)}</th><td>${c.facts} ${t('of', 'su')} ${c.capacity}</td><td>${c.pending}</td></tr>`)) : emptyState(t('No collections', 'Nessuna collezione'))}
      <p class="muted small">${o.explicitCollections ? t('Studio was started with fixed collections (--collection).', 'Studio è stato avviato con collezioni fisse (--collection).') : t('Studio lists every collection that has facts or waiting proposals in this file.', 'Studio elenca ogni collezione che in questo file ha fatti o proposte in attesa.')} ${t('To start a new collection, let an assistant propose into it or start Studio with', 'Per creare una nuova collezione, lascia che un assistente vi proponga un fatto oppure avvia Studio con')} <span class="mono">--collection name</span>. ${t('Each collection has a configurable capacity (default 200 facts; raise it with', 'Ogni collezione ha una capacità configurabile (predefinita 200 fatti; aumentala con')} <span class="mono">shared-memory capacity --set N</span>).</p></section>`;
    const config = `<section class="panel" aria-labelledby="cfg-h"><h2 id="cfg-h">${t('Configuration', 'Configurazione')}</h2>
      ${metaList([[t('Database', 'Database'), `<span class="mono">${text(m.database)}</span>`], ['Node', esc(m.node)], [t('Where', 'Dove'), t('Local file on this computer. No cloud.', 'File locale su questo computer. Nessun cloud.')]])}
      <p class="muted small">${t('Read-only. Studio never edits your assistants\' settings or writes a config file. Change them with the command line or environment variables.', 'Sola lettura. Studio non modifica mai le impostazioni dei tuoi assistenti né scrive file di configurazione. Cambiale dalla riga di comando o con le variabili d’ambiente.')}</p>
       ${o.demo ? `<p>${t('No personal client setup in demo mode. Use the one-shot fictional command on', 'Nessuna configurazione di client personali in modalità demo. Usa il comando fittizio monouso in')} ${link('/start', t('Start', 'Inizia'))}.</p>`
         : `<details><summary>${t('Connect an assistant', 'Collega un assistente')}</summary>${m.clientConfig.map(c => `<h3>${text(c.kind)}</h3><p class="muted small">${englishText(c.title, t)}</p>${copyBlock(`cfg-${c.kind}`, t(`${c.kind} setup`, `configurazione ${c.kind}`), c.text, deps.language)}`).join('')}<p class="muted small">${t('Snippet formats and local stdio tests are summarized separately from historical real-client evidence in the compatibility matrix in', 'I formati degli snippet e i test stdio locali sono riassunti separatamente dalle evidenze storiche su client reali nella matrice di compatibilità in')} <span class="mono">docs/studio.md</span> (<span class="mono">docs/studio.it.md</span> ${t('in Italian', 'in italiano')}).</p></details>
       <details><summary>${t('Instructions for assistants', 'Istruzioni per gli assistenti')}</summary><p class="muted small">${t('Paste into', 'Incolla in')} AGENTS.md ${t('or', 'o')} CLAUDE.md.</p>${copyBlock('cfg-instructions', t('assistant instructions', 'istruzioni per l’assistente'), m.instructions, deps.language)}</details>`}</section>`;
    const keyRows = (m.keys ?? []).map(k => `<tr><th scope="row" class="mono">${text(k.key_id)}</th><td>${text(k.label)}</td><td>${k.revoked_at_ms ? pill(t('revoked', 'revocata'), 'danger') : k.active ? pill(t('active', 'attiva'), 'current') : pill(t('registered', 'registrata'))}</td><td>${k.has_local_private_key ? (k.encrypted ? t('yes, passphrase protected', 'sì, protetta da passphrase') : t('yes', 'sì')) : t('no', 'no')}</td></tr>`);
    const keys = `<section class="panel" aria-labelledby="keys-h"><h2 id="keys-h">${t('Signing keys', 'Chiavi di firma')}</h2>
       ${keyRows.length ? tableWrap([t('Key', 'Chiave'), t('Label', 'Etichetta'), t('Status', 'Stato'), t('Private key on this computer', 'Chiave privata su questo computer')], keyRows) : o.demo ? `<p>${t('No signing keys are used in this demo.', 'In questa demo non si usano chiavi di firma.')}</p>` : `<p>${t('No signing key yet. Run', 'Nessuna chiave di firma per ora. Esegui')} <span class="mono">shared-memory keys init</span> ${t('to sign new receipts.', 'per firmare le nuove ricevute.')}</p>`}
      <p class="muted small">${t('Read-only. Only public keys are stored in the database; private keys stay in a local key folder and are never shown here.', 'Sola lettura. Nel database sono salvate solo le chiavi pubbliche; le chiavi private restano in una cartella locale e non vengono mai mostrate qui.')}</p></section>`;
    const ol = m.ollama;
    const result = probe ? `<div class="notice" role="status">${probe.model_present ? `${t('Ollama answered and the model', 'Ollama ha risposto e il modello')} ${text(ol.model)} ${t('is installed.', 'è installato.')}` : `${t('Ollama answered, but the model', 'Ollama ha risposto, ma il modello')} ${text(ol.model)} ${t('was not found.', 'non è stato trovato.')}`}<ul class="content-list">${probe.models.map(x => `<li class="mono">${text(x)}</li>`).join('') || `<li>${t('No models listed.', 'Nessun modello elencato.')}</li>`}</ul></div>` : '';
    const ollama = `<section class="panel" aria-labelledby="ol-h"><h2 id="ol-h">${t('Ollama (optional)', 'Ollama (facoltativo)')}</h2>
      ${ol.configured ? `${metaList([[t('Model', 'Modello'), `<span class="mono">${text(ol.model)}</span>`], [t('Host', 'Host'), `<span class="mono">${text(ol.host ?? 'http://127.0.0.1:11434')}</span>`], ['Loopback', ol.loopback ? pill(t('yes', 'sì'), 'current') : pill(t('remote, explicitly allowed', 'remoto, consentito esplicitamente'), 'pending')]])}
        <p class="muted small">${t('Semantic search is optional. Without it, search stays lexical. Checking only asks Ollama for its list of models and sends none of your text. Reindexing sends fact text to this host to compute embeddings.', 'La ricerca semantica è facoltativa. Senza, la ricerca resta lessicale. Il controllo chiede a Ollama solo l’elenco dei modelli e non invia alcun tuo testo. La reindicizzazione invia il testo dei fatti a questo host per calcolare gli embedding.')}</p>${result}
        <div class="actions"><form method="post" action="/settings/ollama/check">${hidden({ csrf: deps.csrf })}<button class="button button-outline">${t('Check connection', 'Verifica connessione')}</button></form>
        <form method="post" action="/settings/ollama/reindex">${hidden({ csrf: deps.csrf })}<button class="button button-outline">${t('Rebuild embeddings', 'Ricostruisci gli embedding')}</button></form></div>`

        : `<p>${t('Not configured. Start Studio with', 'Non configurato. Avvia Studio con')} <span class="mono">--ollama &lt;model&gt;</span> (${t('and', 'e')} <span class="mono">--ollama-host</span>) ${t('to enable hybrid search. Facts and lexical search do not need it.', 'per abilitare la ricerca ibrida. Fatti e ricerca lessicale non ne hanno bisogno.')}</p>`}</section>`;
    const em = m.embeddings;
    const command = `shared-memory embeddings on${em.defaultDatabase ? '' : ` --db '${m.database.replaceAll("'", `'\\''`)}'`}`;
    const emState = !em.enabled ? pill(t('off', 'spento')) : em.files === 'ready' ? pill(t('on', 'attivo'), 'current') : pill(t('files missing or invalid', 'file mancanti o non validi'), 'pending');
    const builtin = o.demo ? '' : `<section class="panel" aria-labelledby="em-h"><h2 id="em-h">${t('Search by meaning (built-in model)', 'Ricerca per significato (modello integrato)')}</h2>
      ${metaList([[t('State', 'Stato'), emState]])}
      <p class="muted small">${t('A model that runs on this computer: no account and no Ollama. It sends your facts nowhere.', 'Un modello che gira su questo computer: senza account e senza Ollama. Non invia i tuoi fatti da nessuna parte.')}${ol.configured ? ` ${t('While an Ollama model is configured, Ollama is used instead.', 'Finché è configurato un modello Ollama, si usa Ollama.')}` : ''}${ol.disabled ? ` ${t('Search by meaning is switched off for this Studio: --ollama or SHARED_MEMORY_OLLAMA_MODEL is empty.', 'La ricerca per significato è disattivata per questo Studio: --ollama o SHARED_MEMORY_OLLAMA_MODEL è vuoto.')}` : ''}</p>
      ${em.enabled && em.files === 'ready'
        ? (ol.configured || ol.disabled ? '' : `<div class="actions"><form method="post" action="/settings/embeddings/reindex">${hidden({ csrf: deps.csrf })}<button class="button button-outline">${t('Rebuild embeddings', 'Ricostruisci gli embedding')}</button></form></div>`)
        : `<p>${em.enabled ? t('Search uses words and exact IDs until the files are restored. Run this in a terminal:', 'La ricerca usa parole e ID esatti finché i file non vengono ripristinati. Esegui in un terminale:') : t('To switch it on, run this in a terminal. It downloads about 162 MB and asks first:', 'Per attivarlo, esegui in un terminale. Scarica circa 162 MB e prima chiede conferma:')} <span class="mono">${text(command)}</span></p>`}</section>`;
    const transfer = `<section class="panel" aria-labelledby="tr-h"><h2 id="tr-h">${t('Import and export', 'Importa ed esporta')}</h2>
      <p>${t('Import a Markdown file as proposals you review, or export a collection.', 'Importa un file Markdown come proposte da rivedere, oppure esporta una collezione.')}</p><div class="actions">${link('/settings/import', t('Import and export', 'Importa ed esporta'))}</div></section>`;
    return deps.render({ title: t('Settings', 'Impostazioni'), section: 'settings', index: t('(04) Settings', '(04) Impostazioni'), heading: t('Settings', 'Impostazioni'),
      description: t('<span class="marker">Your local setup.</span> Collections, how assistants connect, search by meaning, import and export.', '<span class="marker">La tua configurazione locale.</span> Collezioni, collegamento degli assistenti, ricerca per significato, importazione ed esportazione.'), body: `${collections}${config}${keys}${builtin}${ollama}${transfer}`, notice: notice ?? noticeFrom(url.searchParams, deps.language), error }, { status });
  }

  router.get('/settings', async ({ url }) => page({ url }));

  router.post('/settings/embeddings/reindex', async ({ url }) => {
    const principal = await deps.principal();
    const result = await deps.actions.reindexBuiltin(deps.db, principal, { ...deps.ollama(), collections: [...principal.collections] });
    return result.ok ? redirect(noticeUrl('/settings', 'reindexed', result)) : page({ url, error: deps.errors.resultError(result, deps.language), status: result.status });
  });

  router.post('/settings/ollama/check', async ({ url }) => {
    const result = await deps.actions.probeOllama(deps.db, await deps.principal(), deps.ollama());
    return result.ok ? page({ url, probe: result }) : page({ url, error: deps.errors.resultError(result, deps.language), status: result.status });
  });

  router.post('/settings/ollama/reindex', async ({ url }) => {
    const principal = await deps.principal();
    const result = await deps.actions.reindexOllama(deps.db, principal, { ...deps.ollama(), collections: [...principal.collections] });
    return result.ok ? redirect(noticeUrl('/settings', 'reindexed', result)) : page({ url, error: deps.errors.resultError(result, deps.language), status: result.status });
  });
}
