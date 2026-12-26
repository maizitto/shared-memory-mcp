/** Getting started: a non-blocking, read-only manual onboarding guide. It never creates data or reads client configs/keys. */
import { esc, englishText, text, link, pill, metaList, preText, copyBlock } from '../components.mjs';
import { fictionalDemoProposal } from '../../config.mjs';

export const nav = { id: 'start', label: 'Start', href: '/start', order: 0 };

const tr = language => (en, it) => (language === 'it' ? it : en);
const pick = (n, one, many) => (Number(n) === 1 ? one : many);

export function mount(router, deps) {
  router.get('/start', async () => {
    const language = deps.language;
    const t = tr(language);
    const principal = await deps.principal();
    const o = deps.options ?? {};
    if (o.demo) {
      return deps.render({ title: t('Getting started', 'Per iniziare'), section: 'start', index: `(00) ${t('Getting started', 'Per iniziare')}`, heading: t('Getting started', 'Per iniziare'),
        description: t('Try the approval workflow with fictional data, without connecting a personal client.', 'Prova il flusso di approvazione con dati fittizi, senza collegare un client personale.'),
        body: `<section class="panel" aria-labelledby="demo-h"><h2 id="demo-h">${t('1. Send one fictional proposal', '1. Invia una proposta fittizia')}</h2>
          <p>${t('Run the command below in a second terminal while this Studio is open. It submits one pending proposal over stdio to this temporary database. Do not copy it into a client configuration. No client is installed or configured, no keys are used, and Ollama is disabled.', 'Esegui il comando qui sotto in un secondo terminale mentre Studio è aperto. Invia una proposta in attesa via stdio a questo database temporaneo. Non copiarlo nella configurazione di un client. Non vengono installati o configurati client, non si usano chiavi e Ollama è disattivato.')}</p>
          ${copyBlock('start-demo-proposal', t('fictional stdio proposal', 'proposta fittizia stdio'), fictionalDemoProposal(o.dbPath, o.keysDir), language)}
          </section><section class="panel"><h2>${t('2. Review it in Inbox', '2. Esaminala in Inbox')}</h2><p>${link('/inbox', t('Open Inbox', 'Apri Inbox'))} ${t('and approve the displayed digest. The fact is unsigned in this disposable demo.', 'e approva il digest mostrato. In questa demo usa e getta il fatto non è firmato.')}</p></section>
          <section class="panel"><h2>${t('3. Inspect the result', '3. Ispeziona il risultato')}</h2><p>${link('/inspector', t('Open Inspector', 'Apri Inspector'))} ${t('and search for', 'e cerca')} <span class="mono">onboarding.preference</span>${t('. The demo has no signature trust; it only illustrates the proposal and review workflow.', '. La demo non verifica alcuna firma: illustra solo il flusso di proposta e revisione.')}</p></section>` });
    }
    const model = deps.readModel.gettingStartedModel(deps.db, principal, {
      dbPath: o.dbPath, explicitCollections: o.explicitCollections
    });
    const exampleCollection = model.exampleCollection;
    const studioCollections = model.collections.length ? model.collections.map(text).join(', ') : t('none', 'nessuna');
    const assistantCollections = model.assistantCollections.length ? model.assistantCollections.map(text).join(', ') : t('none', 'nessuna');
    const setupNote = model.setupAvailable
      ? ''
      : `<p class="notice notice-warn" role="note"><strong>${t('No setup snippet or proposal example is shown.', 'Non viene mostrato alcuno snippet di configurazione né alcun esempio di proposta.')}</strong> ${model.explicitCollections
        ? t('This Studio session has no authorized collection to put in an assistant setup.', 'Questa sessione di Studio non ha collezioni autorizzate da inserire nella configurazione di un assistente.')
        : `${t('Automatic mode connects an assistant only to the CLI default collection', 'La modalità automatica collega un assistente solo alla collezione predefinita della CLI')} <span class="mono">shared</span>${t(', which this Studio session cannot read. Studio can still read:', ', che questa sessione di Studio non può leggere. Studio può comunque leggere:')} ${studioCollections}. ${t('To configure an assistant for another collection, restart Studio explicitly with', 'Per configurare un assistente per un’altra collezione, riavvia Studio indicando esplicitamente')} <span class="mono">--collection</span> ${t('naming only the collections you want the assistant to use.', 'con solo le collezioni che vuoi far usare all’assistente.')}`}</p>`;
    const clientBlocks = model.clientConfig.map(item =>
      `<details${item.kind === 'claude-code' ? ' open' : ''}><summary>${esc(item.kind)}</summary>
        <p class="muted small">${englishText(item.title, t)}</p>
        ${copyBlock(`start-cfg-${item.kind}`, t(`${item.kind} setup`, `configurazione ${item.kind}`), item.text, language)}
      </details>`).join('');
    const links = `<ul class="content-list">
      <li><a href="/inbox">${t('Open Inbox', 'Apri Inbox')}</a> — ${t('read a pending proposal and approve, edit or reject it.', 'leggi una proposta in attesa e approvala, modificala o rifiutala.')}</li>
      <li><a href="/inspector">${t('Open Inspector', 'Apri Inspector')}</a> — ${t('run an explicit read-only search and inspect ranking, channels, provenance, signature/evidence/conflict state and the separate context output.', 'esegui una ricerca esplicita in sola lettura e consulta classifica, canali, provenienza, stato di firma/evidenze/conflitti e l’output separato del contesto.')}</li>
      <li><a href="/trust">${t('Open Trust Center', 'Apri Trust Center')}</a> — ${t('see effective attestation mode, chain status and unsigned counts.', 'consulta la modalità di attestazione effettiva, lo stato della catena e i conteggi non firmati.')}</li>
      <li><a href="/settings">${t('Open Settings', 'Apri Impostazioni')}</a> — ${t('read-only client setup for every supported client, instructions, search by meaning and import/export.', 'configurazione in sola lettura per ogni client supportato, istruzioni, ricerca per significato e importazione/esportazione.')}</li>
    </ul>`;
    const examplePrompt = model.setupAvailable
      ? `Use the shared-memory MCP server to propose a fact in collection "${exampleCollection}": fact_id "onboarding.preference", operation "put", expected_version 0, content "In the fictional demo, I prefer morning training.", source "fictional getting-started example". The proposal will stay pending until I review it in Inbox; the fact is not approved memory until I approve it.`
      : null;
    const connectSection = `<section class="panel" aria-labelledby="connect-h"><div class="panel-head"><h2 id="connect-h">${t('1. Connect a supported client (manual)', '1. Collega manualmente un client supportato')}</h2>${pill(t('manual', 'manuale'))}</div>
      <p>${t(
        'Copy one snippet into your own client configuration. Studio never edits that configuration and cannot tell whether a client is already connected. The snippets reuse the existing <span class="mono">shared-memory config &lt;client&gt;</span> output with only the current database and the same effective collection subset shown in <span class="mono">Collections in setup examples</span> above: no extra collections, no secrets and no Ollama option in these minimal examples.',
        'Copia uno snippet nella configurazione del tuo client. Studio non modifica mai quella configurazione e non può sapere se un client è già collegato. Gli snippet riutilizzano l’output esistente di <span class="mono">shared-memory config &lt;client&gt;</span> usando solo il database corrente e lo stesso sottoinsieme effettivo di collezioni mostrato in <span class="mono">Collezioni negli esempi di configurazione</span> qui sopra: nessuna collezione aggiuntiva, nessun segreto e nessuna opzione Ollama in questi esempi minimali.'
      )}</p>
      ${model.setupAvailable ? `${clientBlocks}
        <details><summary>${t('Assistant instructions', 'Istruzioni per l’assistente')}</summary>
        <p class="muted small">${t(
          `Paste this block into your assistant's instructions (for example <span class="mono">AGENTS.md</span> or <span class="mono">CLAUDE.md</span>). It explains propose, owner review and safe use and mentions only the setup ${pick(model.assistantCollections.length, 'collection', 'collections')}.`,
          `Incolla questo blocco nelle istruzioni del tuo assistente (per esempio <span class="mono">AGENTS.md</span> o <span class="mono">CLAUDE.md</span>). Spiega come proporre, la revisione del proprietario e l’uso sicuro, citando solo ${pick(model.assistantCollections.length, 'la collezione configurata', 'le collezioni configurate')}.`
        )}</p>
        ${copyBlock('start-instructions', t('assistant instructions', 'istruzioni per l’assistente'), model.instructions, language)}</details>` : setupNote}
      <p class="muted small">${t('Need a different client option or optional local Ollama? Use', 'Ti serve un’altra opzione client o Ollama locale opzionale? Usa')} ${link('/settings', t('Settings', 'Impostazioni'))} ${t('for the full read-only setup list. This page does not run these commands or contact a client. Snippets and local stdio tests are validated separately from real client versions: see the compatibility matrix in <span class="mono">docs/studio.md</span> (<span class="mono">docs/studio.it.md</span> in Italian).', 'per l’elenco completo di configurazione in sola lettura. Questa pagina non esegue questi comandi né contatta un client. Gli snippet e i test stdio locali sono verificati separatamente rispetto alle versioni reali dei client: consulta la matrice di compatibilità in <span class="mono">docs/studio.md</span> (<span class="mono">docs/studio.it.md</span> in italiano).')}</p>
    </section>`;
    const proposeSection = `<section class="panel" aria-labelledby="propose-h"><div class="panel-head"><h2 id="propose-h">${t('2. Propose a fictional preference', '2. Proponi una preferenza fittizia')}</h2>${pill(t('manual', 'manuale'))}</div>
      ${model.setupAvailable ? `<p>${t(
        'After a client is connected to this database, send it a fictional message like the one below. The assistant must call <span class="mono">propose_fact</span>; the pending proposal is stored until you review it (local proposals expire after 7 days) and is <strong>not</strong> an approved fact. It is not returned by search or Inspector until you approve it in Inbox. <span class="mono">expected_version 0</span> is suggested so an existing fact with this ID is not replaced. This page does not create a proposal and does not call the MCP server.',
        'Dopo aver collegato un client a questo database, inviagli un messaggio fittizio come quello qui sotto. L’assistente deve chiamare <span class="mono">propose_fact</span>; la proposta in attesa viene salvata finché non la esamini (le proposte locali scadono dopo 7 giorni) e <strong>non</strong> è un fatto approvato. Non viene restituita dalla ricerca né da Inspector finché non la approvi in Inbox. <span class="mono">expected_version 0</span> è consigliato per non sostituire un fatto esistente con questo ID. Questa pagina non crea una proposta e non chiama il server MCP.'
      )}</p>
        ${copyBlock('start-example-prompt', t('Example message for your connected assistant', 'Messaggio di esempio per l’assistente collegato'), examplePrompt, language)}
        <p class="muted small">${t(
          `Fictional text only: <span class="mono">onboarding.preference</span> — &quot;In the fictional demo, I prefer morning training.&quot; in collection <span class="mono">${text(exampleCollection)}</span>. If an assistant is not connected, no proposal appears in Studio; you can still read the guide and inspect existing data.`,
          `Solo testo fittizio: <span class="mono">onboarding.preference</span> — <span lang="en">&quot;In the fictional demo, I prefer morning training.&quot;</span> nella collezione <span class="mono">${text(exampleCollection)}</span>. Se nessun assistente è collegato, in Studio non compare alcuna proposta; puoi comunque leggere la guida e ispezionare i dati esistenti.`
        )}</p>`
        : `<p class="muted small">${t('No proposal message is shown because this session has no authorized assistant setup subset. Existing approved facts can still be inspected.', 'Non viene mostrato alcun messaggio di proposta perché questa sessione non ha un sottoinsieme autorizzato per la configurazione dell’assistente. I fatti approvati esistenti possono comunque essere ispezionati.')}</p>`}
    </section>`;
    const body = `<p class="notice" role="note"><strong>${t('Read-only guide.', 'Guida in sola lettura.')}</strong> ${t('This page never inserts facts, edits client configurations, reads personal config files or the keystore, calls the network, or stores progress. It cannot detect whether a client is connected; no connected state is simulated.', 'Questa pagina non inserisce mai fatti, non modifica configurazioni dei client, non legge file di configurazione personali né il keystore, non chiama la rete e non salva progressi. Non può rilevare se un client è collegato; non viene simulato alcuno stato di connessione.')}</p>
      <section class="panel" aria-labelledby="where-h"><h2 id="where-h">${t('Where you are working', 'Dove stai lavorando')}</h2>
        ${metaList([
          [t('Current Studio database', 'Database Studio corrente'), `<span class="mono">${text(model.database)}</span>`],
          [t('Collections this Studio can read', 'Collezioni leggibili da Studio'), studioCollections],
          [t('Collections in setup examples', 'Collezioni negli esempi di configurazione'), assistantCollections],
          [t('Setup scope', 'Ambito della configurazione'), model.explicitCollections
            ? t('explicit <span class="mono">--collection</span> for this session', '<span class="mono">--collection</span> esplicito per questa sessione')
            : t('automatic CLI default: only <span class="mono">shared</span>, when authorized', 'impostazione predefinita automatica della CLI: solo <span class="mono">shared</span>, se autorizzata')]
        ])}
        <p>${t('This Studio is reading the file above. If it is your personal or working database, treat any fact you approve there as real memory.', 'Questo Studio sta leggendo il file indicato sopra. Se è il tuo database personale o di lavoro, considera memoria reale ogni fatto che approvi lì.')}</p>
        <details><summary>${t('Try it with fictional data first', 'Prova prima con dati fittizi')}</summary>
          <p>${t('Isolated demo: a separate SQLite file and empty keystore in a fresh temporary directory; nothing is copied.', 'Demo isolata: un file SQLite separato e un keystore vuoto in una nuova directory temporanea; non viene copiato nulla.')}</p>
          <p>${t('To try the example without touching it, start a second Studio in a terminal on a new, separate fictional file; every invocation creates a brand-new temporary directory, so an existing database can never be reused. Nothing in this page starts that server or creates the file:', 'Per provare l’esempio senza toccarlo, avvia un secondo Studio da terminale su un nuovo file fittizio separato: ogni avvio crea una directory temporanea nuova, quindi un database esistente non può mai essere riutilizzato. Nulla in questa pagina avvia quel server né crea il file:')}</p>
          ${preText('node bin/shared-memory.mjs ui --demo --no-open')}
          <p class="muted small"><strong>${t('Prerequisites:', 'Prerequisiti:')}</strong> ${t('run from the repository root in an interactive terminal with supported Node.js, then open the one-time link it prints. Demo mode ignores inherited database, keystore, attestation and Ollama settings and is unsigned by design. Use only fictional data and the one-shot stdio command on the demo Start page. The disposable files are removed when Studio closes normally. Your ordinary Studio and client settings are not changed.', 'esegui dalla radice del repository in un terminale interattivo con una versione di Node.js supportata, poi apri il link monouso stampato. La modalità demo ignora le impostazioni ereditate di database, keystore, attestazioni e Ollama ed è senza firma per scelta progettuale. Usa solo dati fittizi e il comando stdio monouso nella pagina Inizia della demo. I file temporanei vengono rimossi quando Studio si chiude normalmente. Le impostazioni ordinarie di Studio e dei client non cambiano.')}</p>
        </details>
      </section>
      ${connectSection}${proposeSection}
      <section class="panel" aria-labelledby="review-h"><div class="panel-head"><h2 id="review-h">${t('3. Review it in Inbox', '3. Esaminala in Inbox')}</h2>${link('/inbox', t('Open Inbox', 'Apri Inbox'))}</div>
        <p>${t('When an assistant proposes the fictional preference, it becomes a stored pending proposal. In Inbox you see the exact text and digest; assistants have no MCP tool to approve it. Approving saves the fact in the collection you chose; rejecting or skipping leaves it unapproved and out of search results. If a signing key is configured and the session is locked, Studio stays read-only and refuses writes instead of saving unsigned.', 'Quando un assistente propone la preferenza fittizia, questa diventa una proposta in attesa salvata. In Inbox vedi il testo esatto e il digest; gli assistenti non hanno alcuno strumento MCP per approvarla. L’approvazione salva il fatto nella collezione che hai scelto; rifiutarla o ignorarla la lascia non approvata ed esclusa dai risultati di ricerca. Se è configurata una chiave di firma e la sessione è bloccata, Studio resta in sola lettura e rifiuta le scritture invece di salvare dati non firmati.')}</p>
      </section>
      <section class="panel" aria-labelledby="inspect-h"><div class="panel-head"><h2 id="inspect-h">${t('4. Find it in Inspector', '4. Trovala in Inspector')}</h2>${link('/inspector', t('Open Inspector', 'Apri Inspector'))}</div>
        <p>${t('Before approval the pending proposal is not a fact and is not returned by search. After approval, open Inspector, choose the same collection, and submit an explicit search in the POST form — for example words like', 'Prima dell’approvazione la proposta in attesa non è un fatto e non compare nella ricerca. Dopo l’approvazione, apri Inspector, scegli la stessa collezione e invia una ricerca esplicita nel modulo POST — per esempio parole come')} <span class="mono"${language === 'it' ? ' lang="en"' : ''}>morning training</span> ${t('or the exact ID', 'oppure l’ID esatto')} <span class="mono">onboarding.preference</span>${t('. Inspector shows what the real local engine returns (ranking, channels, provenance, version, trust state) and the separate verbatim context output. Searching is read-only and never changes the ledger or usage counters.', '. Inspector mostra ciò che restituisce il vero motore locale (classifica, canali, provenienza, versione, stato di fiducia) e separatamente l’output letterale del contesto. La ricerca è in sola lettura e non modifica mai il registro né i contatori d’uso.')}</p>
        <p class="muted small">${t('You can also check the signed chain state in', 'Puoi anche controllare lo stato della catena firmata in')} ${link('/trust', t('Trust Center', 'Trust Center'))} ${t('and browse or clean up facts in', 'e sfogliare o riordinare i fatti in')} ${link('/library', t('Library', 'Libreria'))}.</p>
      </section>
      <section class="panel" aria-labelledby="links-h"><h2 id="links-h">${t('Studio pages used in this journey', 'Pagine di Studio usate in questo percorso')}</h2>${links}
        <p class="muted small">${t('No step is tracked: close or leave this page at any time and open it again from Start in the navigation or from the Overview link. Setup, facts and verification remain exactly where you left them.', 'Nessun passaggio viene tracciato: chiudi o lascia questa pagina in qualsiasi momento e riaprila da Inizia nella navigazione o dal link in Panoramica. Configurazione, fatti e verifiche restano esattamente dove li hai lasciati.')}</p>
      </section>`;
    return deps.render({ title: t('Getting started', 'Per iniziare'), section: 'start', index: `(00) ${t('Getting started', 'Per iniziare')}`, heading: t('Getting started', 'Per iniziare'),
      description: t('<span class="marker">A manual path from an empty Studio to a reviewed fact.</span> Non-blocking, read-only and safe to reopen: connect a client, propose a fictional preference, review it in Inbox and find it in Inspector.', '<span class="marker">Un percorso manuale da uno Studio vuoto a un fatto revisionato.</span> Non bloccante, in sola lettura e riapribile senza rischi: collega un client, proponi una preferenza fittizia, esaminala in Inbox e trovala in Inspector.'),
      body });
  });
}
