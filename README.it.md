# Shared Memory MCP

**La memoria che controlli tu. Lo dici a un assistente, lo approvi una volta e riprendi con un altro.**

[English](README.md) · [Inizia qui](#inizia-qui) · [Memory Studio](docs/studio.it.md) · [Configura il cloud](docs/deployment.md) · [Novità](CHANGELOG.md)

Spieghi a Claude Code che per il progetto Aurora usate `pnpm`. Domani apri una nuova sessione in Codex. Come fa a sapere quale comando usare?

Shared Memory mette a disposizione dei tuoi assistenti un taccuino comune tramite il [Model Context Protocol](https://modelcontextprotocol.io/) (MCP). Un assistente propone una nota. Tu ne controlli il testo e la approvi. Un altro assistente può poi consultare la decisione e citarne la fonte senza leggere la conversazione di ieri.

I client MCP non hanno uno strumento per approvare; se attivi la [revisione in chat](docs/local.md#in-chat-review), il client te lo chiede con una finestra di dialogo e riferisce la risposta. In locale, però, un agente con accesso alla shell con il tuo utente potrebbe eseguire il comando di revisione o modificare il database. La [revisione nel cloud](docs/deployment.md) tiene l’approvazione separata dal computer.

![Esempio illustrato: Claude Code propone «Aurora usa pnpm», tu approvi e Codex consulta la nota per suggerire pnpm test.](docs/flow.it.gif)

*L’animazione è illustrativa. Lo stesso passaggio da Claude Code a Codex è stato [provato in locale](docs/verification.md) con dati fittizi.*

## Cosa vale la pena ricordare?

| Cosa salvi | A cosa ti serve |
| --- | --- |
| **Decisioni di progetto** · «Aurora usa pnpm.» | Ogni assistente con accesso ad Aurora può verificare quale comando suggerire. |
| **Preferenze** · «Scrivi le note di rilascio in inglese britannico.» | Mantieni lo stesso stile anche quando cambi strumento, senza ripetere la richiesta. |
| **Cambiamenti** · «Da oggi pubblichiamo il giovedì anziché il martedì.» | La correzione crea una nuova versione. Puoi risalire alla decisione precedente e il sistema rifiuta modifiche basate su una versione superata. |

**È adatta** se vuoi poche decisioni e preferenze che hai letto e approvato, condivise da tutti i tuoi assistenti. **Non è adatta** se vuoi registrare tutto in automatico: qui non si salva nulla finché non lo approvi.

In **[Memory Studio](docs/studio.it.md)** decidi cosa conservare. Puoi modificare, approvare o rifiutare le proposte in arrivo, sfogliare le note in Libreria e individuare possibili duplicati, contraddizioni e informazioni obsolete. Studio si apre nel browser, in locale, in italiano o in inglese.

Sperimentale e spenta di default: [l’anteprima di come cambierebbero le risposte](docs/preview.md) prima di approvare una proposta.

## Inizia qui

Ti serve **Node.js 22.16+ (serie 22), 23.11+ (serie 23) o 24+**. Per il server locale non servono account, chiavi API o `npm install`.

**Client provati:** OpenCode (locale e cloud), ChatGPT (solo cloud), Antigravity, Claude Code e Codex (locale) sono stati provati dal vivo. Claude Desktop e Cursor no. [Verifiche](docs/verification.md)

**1. Collega un assistente.** In **Claude Code** (dalla 2.1.275) basta un comando:

```
/plugin install shared-memory --marketplace maizitto/shared-memory-mcp
```

In **Codex** esegui questi due nel terminale, poi controlla il nuovo hook con `/hooks`:

```sh
codex plugin marketplace add maizitto/shared-memory-mcp
codex plugin add shared-memory@maizitto
```

Il [plugin](https://github.com/maizitto/shared-memory-mcp/tree/main/plugins/shared-memory) porta il server di memoria, le istruzioni per l’assistente e un hook che carica le note approvate all’avvio di una sessione. Così l’assistente può cercare e proporre note senza che tu glielo dica ogni volta. Non riceve nessun comando per approvarle: quello resta a te. Il client può chiederti il permesso al primo uso di ogni strumento di memoria. Se avevi già collegato questa memoria a mano, togli prima quel server e quell’hook. Con il plugin puoi saltare il punto 2.

**Usi un altro client, o non vuoi il plugin?** Questo comando mostra la configurazione senza clonare il repository:

```sh
npx -y github:maizitto/shared-memory-mcp config claude-code
```

Esegui il comando stampato oppure incolla la configurazione nel client. Al posto di `claude-code` puoi usare `codex`, `cursor`, `claude-desktop`, `opencode`, `antigravity` o `json`. Per un secondo client sullo stesso computer, usa lo stesso database e la stessa raccolta. [Guida ai client](docs/clients.md)

Se preferisci lavorare da una copia del repository:

```sh
git clone https://github.com/maizitto/shared-memory-mcp.git
cd shared-memory-mcp
node bin/shared-memory.mjs self-test
node bin/shared-memory.mjs config claude-code
```

Il test usa dati fittizi in memoria, senza aprire il tuo database. Clonare non aggiunge `shared-memory` al `PATH`. I comandi qui sotto valgono dalla cartella clonata; senza, sostituisci `node bin/shared-memory.mjs` con `npx -y github:maizitto/shared-memory-mcp`.

**2. Senza plugin, spiega all’assistente quando usare la memoria.** Aggiungi alle sue istruzioni il testo prodotto da questo comando:

```sh
node bin/shared-memory.mjs instructions
```

Per Claude Code, Google Antigravity e Codex, `config claude-code-hook`, `config antigravity-hook` e `config codex-hook` stampano hook `SessionStart` opzionali che caricano le note approvate all’avvio di una sessione. Codex salta un hook nuovo o modificato, senza avvisi visibili, finché non lo controlli con `/hooks`.

**Hai già un CLAUDE.md o un AGENTS.md?** Trasformalo in proposte da rivedere. Non viene salvato nulla finché non approvi.

```sh
node bin/shared-memory.mjs import /percorso/del/progetto/CLAUDE.md
```

**3. Prova a cambiare assistente.** Chiedi al primo:

> Proponi di salvare con ID `aurora.package-manager` la nota «Aurora usa pnpm». Fonte: guida di configurazione del progetto.

Apri Studio dal terminale:

```sh
node bin/shared-memory.mjs ui
```

Approva la proposta in **Inbox**, poi chiedi al secondo assistente: *«Consulta la memoria condivisa. Come lancio i test di Aurora? Citami la fonte.»* Ora può usare la nota per suggerirti `pnpm test`. Se preferisci il terminale, usa `review` al posto di `ui`.

Facoltativo, solo in locale e disattivato in partenza: con `review --in-chat on` un client che supporta queste finestre può chiederti subito di una proposta breve. La finestra la disegna il client, che potrebbe rispondere senza di te: un’approvazione data lì non prova che tu abbia letto il testo. [Quando compare e con quali limiti](docs/local.md#in-chat-review) (in inglese)

## Dove tenere la memoria

| | [In locale](docs/local.md) | [Nel tuo cloud](docs/deployment.md) |
| --- | --- | --- |
| Quando conviene | Usi più assistenti sullo stesso computer | Lavori su più dispositivi o con client remoti come ChatGPT |
| Dati | Un file SQLite sul computer | Workers e D1 nel tuo account Cloudflare |
| Connessione | MCP tramite stdio | MCP remoto con OAuth |
| Approvazione | Memory Studio o terminale; finestra in chat opzionale | Browser con l’account GitHub che hai autorizzato |
| Ricerca | ID e parole chiave, con ricerca per significato opzionale tramite un modello locale | ID e parole chiave, con Workers AI e Vectorize opzionali |

La ricerca locale confronta le parole. Se la corrispondenza rigorosa non trova nulla, restituisce fino a tre risultati che contengono solo alcune delle parole, indicati come parziali. Per trovare parafrasi e note in altre lingue, attiva la ricerca per significato:

```sh
node bin/shared-memory.mjs embeddings on
```

Il comando chiede conferma, scarica una sola volta un modello multilingue (circa 160 MB) e poi funziona senza rete, account o chiavi API. Sulle nostre 180 domande di prova, fittizie, il recall nei primi tre risultati è passato da 0,76 a 0,95. Su un gruppo precedente di 22 è passato da 0,82 a 0,86. Su 200 domande della raccolta pubblica LongMemEval-S, la sessione giusta era tra le prime cinque nell’89,5% dei casi invece che nel 79%: misura la ricerca, [non le risposte](docs/benchmarks.md). Entrambe le ricerche restituiscono comunque qualcosa per quasi tutte le domande a cui nessuna nota risponde. [Dettagli, memoria usata e Ollama](docs/local.md#search)

Gli archivi sono separati. Collegare un client remoto non carica automaticamente le note locali. Approfondisci [permessi](docs/oauth.md) e [costi del cloud](docs/costs.md).

**App desktop:** [macOS e DMG](docs/macos-app.it.md) · [Pacchetto Ubuntu 24.04 amd64](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/docs/linux-app.md). La versione Ubuntu è stata provata in Docker con uno schermo virtuale. Le notifiche su desktop nativo restano da verificare.

## Quando le note aumentano

- **Trova il contesto giusto.** Cerca per ID o parole chiave, attiva la ricerca semantica per le parafrasi o [prepara un riepilogo di note](docs/living-memory.md) entro un limite stimato di token.
- **Controlla cosa è cambiato.** Consulta la fonte e la cronologia di ogni nota.
- **Porta con te le note.** [Importa Markdown](docs/local.md) come proposte ed esporta in Markdown o JSON.

## Chi può approvare?

Per usare la memoria gli assistenti devono richiamarne gli strumenti; gli hook di sessione opzionali si limitano a caricare le note approvate all’avvio della sessione. Un client MCP può proporre una modifica, ma non ha uno strumento per approvarla; con la revisione in chat attiva, può riferire l’approvazione di una proposta breve. Le proposte restano in attesa di revisione e sono escluse dai risultati di ricerca delle note approvate.

Un programma che esegue comandi con il tuo utente locale può anche accedere ai tuoi file. Per separare l’approvazione dall’accesso al computer, usa il cloud e mantieni privata la sessione del proprietario nel browser. Tratta le note come dati. [Modello di sicurezza](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/SECURITY.md)

## Funzioni avanzate

Per iniziare non ti serve niente di tutto questo.

- [Ricevute firmate e chiavi fidate](docs/trust-anchors.md): la firma è opzionale. Aiuta a rilevare modifiche, ma non certifica che il contenuto sia vero.
- [Sincronizzazione firmata](docs/evolution-0.9.md) tra un database locale e il tuo cloud.
- Riferimenti alle prove e controlli sui file del progetto con [`verify-evidence`](docs/evolution-0.9.md).
- [Archivi di ripristino cifrati](docs/encrypted-recovery.md) che conservano la cronologia verificabile.

## Esplora il progetto

[Esempi](https://github.com/maizitto/shared-memory-mcp/tree/HEAD/examples) · [Architettura](docs/architecture.md) · [Verifiche](docs/verification.md) · [Riproduci i test](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/REPRODUCE.md) · [Progetti affini](docs/scope.md) · [Crediti](THIRD_PARTY.md) · [Licenza Apache 2.0](LICENSE)

<details>
<summary>Risultati della ricerca · quanto spesso si trova la nota giusta?</summary>

## Valutazione della ricerca (v2)

Le prove misurano il recupero di note su dati fittizi con vettori precalcolati. Non misurano l’inferenza dal vivo o la qualità delle risposte degli assistenti. [Metodo e limiti](docs/retrieval-evaluation.md)

<!-- local-default:start -->
**Da leggere prima:** la configurazione locale predefinita usa ricerca per ID esatto, BM25 e ripiego sulle parole parziali (senza embedding). Sul primo holdout di 22 domande, il recall@3 è **0,82** con **0/5** astensioni sulle domande senza risposta (senza ripiego: **0,64** e **4/5**; solo BM25: **0,59** e **4/5**). Sull’holdout v3, il recall@3 è **0,762** con **4/52** astensioni (senza ripiego: **0,215** e **44/52**). Il ripiego trova più risultati, ma restituisce quasi sempre qualcosa: i risultati indicati come parziali possono essere estranei alla domanda. Con il [modello integrato](docs/retrieval-evaluation.md#local-search-with-the-built-in-model), opzionale, il recall@3 è **0,86** sul primo holdout e **0,945** sull’holdout v3; anche così si astiene di rado. I valori più alti nelle tabelle qui sotto sono della ricerca ibrida con BGE-M3.
<!-- local-default:end -->

<!-- eval-results:start -->
**On the 22 answerable holdout questions, hybrid search (exact + BM25 + BGE-M3) puts the relevant fact in the top 3 for 95% of them, against 59% for BM25 alone and 91% for BGE-M3 embeddings alone.**
**On the 22 answerable holdout questions, hybrid search (exact + BM25 + MiniLM-L12) puts the relevant fact in the top 3 for 82% of them, against 59% for BM25 alone and 64% for MiniLM-L12 embeddings alone.**
No mode ever returned a deleted, expired, future, foreign-owner or obsolete fact.

Holdout questions: 27 (22 with an answer, 5 without). Similarity thresholds were chosen on the 27 development questions only.

| Mode | Recall@1 | Recall@3 | Recall@3 Wilson 95% CI | MRR@5 | No-answer abstention | Abstention Wilson 95% CI | Leaked |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID only | 0.27 | 0.27 | 0.13–0.48 | 0.27 | 5/5 | 0.57–1.00 | 0 |
| BM25 only | 0.59 | 0.59 | 0.39–0.77 | 0.59 | 4/5 | 0.38–0.96 | 0 |
| Embeddings only (BGE-M3) | 0.82 | 0.91 | 0.72–0.97 | 0.86 | 2/5 | 0.12–0.77 | 0 |
| Embeddings only (MiniLM-L12) | 0.64 | 0.64 | 0.43–0.80 | 0.64 | 3/5 | 0.23–0.88 | 0 |
| Hybrid: exact + BM25 + BGE-M3 | 0.95 | 0.95 | 0.78–0.99 | 0.95 | 2/5 | 0.12–0.77 | 0 |
| Hybrid: exact + BM25 + MiniLM-L12 | 0.82 | 0.82 | 0.61–0.93 | 0.82 | 3/5 | 0.23–0.88 | 0 |
| Hybrid, embeddings unavailable (fallback) | 0.64 | 0.64 | 0.43–0.80 | 0.64 | 4/5 | 0.38–0.96 | 0 |
| Local default: exact + BM25 + partial words | 0.77 | 0.82 | 0.61–0.93 | 0.79 | 0/5 | 0.00–0.43 | 0 |

The Wilson intervals use one trial per question. Recall@3 uses the answerable questions, each with one labelled fact. Abstention uses the questions without an answer. The intervals reflect sampling uncertainty under a binomial model for these question sets.

Recall@3 by question type, all 54 questions (development + holdout):

| Mode | Exact ID (6) | ID in question (6) | Keyword (10) | Paraphrase (12) | Italian → English (6) | Corrected fact (4) | No answer, abstained (10) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID only | 1.00 | 1.00 | 0.00 | 0.00 | 0.00 | 0.00 | 10/10 |
| BM25 only | 1.00 | 0.83 | 1.00 | 0.17 | 0.00 | 0.75 | 7/10 |
| Embeddings only (BGE-M3) | 1.00 | 0.83 | 1.00 | 0.92 | 1.00 | 1.00 | 5/10 |
| Embeddings only (MiniLM-L12) | 0.17 | 0.50 | 0.90 | 0.67 | 0.83 | 1.00 | 7/10 |
| Hybrid: exact + BM25 + BGE-M3 | 1.00 | 1.00 | 1.00 | 0.92 | 1.00 | 1.00 | 5/10 |
| Hybrid: exact + BM25 + MiniLM-L12 | 1.00 | 1.00 | 1.00 | 0.67 | 0.83 | 1.00 | 6/10 |
| Hybrid, embeddings unavailable (fallback) | 1.00 | 1.00 | 1.00 | 0.17 | 0.00 | 0.75 | 7/10 |
| Local default: exact + BM25 + partial words | 1.00 | 1.00 | 1.00 | 0.42 | 0.33 | 1.00 | 1/10 |

### Paired results for hybrid with BGE-M3

Each cell lists the IDs where that mode scored higher on the same question. Recall and reciprocal rank apply to answerable questions. Abstention wins go to the mode that returned zero results on a no-answer question. Ties are omitted.

| Baseline | Split | Metric | Hybrid wins | Baseline wins |
| --- | --- | --- | --- | --- |
| BM25 only | holdout | Recall@1 | `mention.04`, `paraphrase.02`, `paraphrase.04`, `paraphrase.06`, `paraphrase.08`, `crossling.02`, `crossling.04`, `crossling.06` | – |
| BM25 only | holdout | Recall@3 | `mention.04`, `paraphrase.02`, `paraphrase.04`, `paraphrase.06`, `paraphrase.08`, `crossling.02`, `crossling.04`, `crossling.06` | – |
| BM25 only | holdout | MRR@5 | `mention.04`, `paraphrase.02`, `paraphrase.04`, `paraphrase.06`, `paraphrase.08`, `crossling.02`, `crossling.04`, `crossling.06` | – |
| BM25 only | holdout | Abstention | – | `none.04`, `none.10` |
| BM25 only | development | Recall@1 | `paraphrase.01`, `paraphrase.03`, `paraphrase.05`, `paraphrase.07`, `paraphrase.11`, `crossling.01`, `crossling.03`, `crossling.05`, `correction.03` | – |
| BM25 only | development | Recall@3 | `paraphrase.01`, `paraphrase.03`, `paraphrase.05`, `paraphrase.07`, `paraphrase.11`, `crossling.01`, `crossling.03`, `crossling.05`, `correction.03` | – |
| BM25 only | development | MRR@5 | `paraphrase.01`, `paraphrase.03`, `paraphrase.05`, `paraphrase.07`, `paraphrase.11`, `crossling.01`, `crossling.03`, `crossling.05`, `correction.03` | – |
| BM25 only | development | Abstention | – | – |
| Embeddings only (BGE-M3) | holdout | Recall@1 | `exact.02`, `exact.04`, `mention.04` | – |
| Embeddings only (BGE-M3) | holdout | Recall@3 | `mention.04` | – |
| Embeddings only (BGE-M3) | holdout | MRR@5 | `exact.02`, `exact.04`, `mention.04` | – |
| Embeddings only (BGE-M3) | holdout | Abstention | – | – |
| Embeddings only (BGE-M3) | development | Recall@1 | – | – |
| Embeddings only (BGE-M3) | development | Recall@3 | – | – |
| Embeddings only (BGE-M3) | development | MRR@5 | – | – |
| Embeddings only (BGE-M3) | development | Abstention | – | – |

BGE-M3: `BAAI/bge-m3`, 1024 dimensions, similarity threshold 0.50; MiniLM-L12: `paraphrase-multilingual-MiniLM-L12-v2`, 384 dimensions, similarity threshold 0.45. 45 current facts plus 4 that must never be returned (deleted, future, expired, another owner); "Leaked" counts any of those, or an obsolete version, in the results. Up to 5 results per question.
<!-- eval-results:end -->

<!-- holdout-v3:start -->
## Holdout v3

The approved holdout has 180 questions on 150 new fictional facts. Of the 128 answerable questions, 12 require two facts. The 52 without an answer include 33 topical near misses. One assistant authored the set, including the final 40 questions reviewed by the owner. The labels were frozen before retrieval. Both models kept their published development thresholds (BGE-M3 0.50, MiniLM 0.45).

| Mode | Recall@1 | Recall@3 | Recall@3 95% CI | MRR@5 | Abstained | Abstention Wilson 95% CI | Leaked |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID | 0.055 | 0.055 | 0.024–0.119 | 0.055 | 52/52 | 0.931–1.000 | 0 |
| BM25 | 0.215 | 0.215 | 0.145–0.306 | 0.219 | 44/52 | 0.725–0.920 | 0 |
| BGE-M3 | 0.898 | 0.965 | 0.907–0.987 | 0.960 | 20/52 | 0.265–0.520 | 0 |
| MiniLM | 0.766 | 0.859 | 0.777–0.915 | 0.842 | 22/52 | 0.299–0.558 | 0 |
| Hybrid BGE-M3 | 0.938 | 0.996 | 0.955–0.999 | 0.991 | 20/52 | 0.265–0.520 | 0 |
| Hybrid MiniLM | 0.805 | 0.898 | 0.823–0.944 | 0.879 | 22/52 | 0.299–0.558 | 0 |
| Fallback | 0.215 | 0.215 | 0.145–0.306 | 0.219 | 44/52 | 0.725–0.920 | 0 |

Each answerable question contributes equally. Finding one of two required facts earns half credit. For these labels, mean recall equals the average of the shares of questions with any and all required facts retrieved. The recall interval averages the endpoints of two 97.5% Wilson intervals for those shares (Bonferroni, approximate joint 95% coverage). Abstention uses an ordinary two-sided Wilson interval. The interpretation assumes independent questions, a limitation for hand-written prompts on related topics.

### Paired results on the 150 facts

| Baseline | Metric | Hybrid BGE-M3 wins | Baseline wins |
| --- | --- | --- | --- |
| BGE-M3 | Recall@1 | v3.001, v3.017, v3.041, v3.065, v3.088, v3.165 | v3.025 |
| BGE-M3 | Recall@3 | v3.017, v3.041, v3.088, v3.165 | – |
| BGE-M3 | Reciprocal rank | v3.001, v3.017, v3.041, v3.065, v3.088, v3.165 | v3.025, v3.050 |
| BGE-M3 | Abstention | – | – |
| BM25 | Recall@1 | v3.002, v3.003, v3.004, v3.005, v3.006, v3.007, v3.008, v3.010, v3.011, v3.012, v3.013, v3.014, v3.015, v3.018, v3.020, v3.021, v3.022, v3.023, v3.024, v3.026, v3.027, v3.028, v3.029, v3.030, v3.031, v3.033, v3.034, v3.035, v3.036, v3.037, v3.038, v3.039, v3.040, v3.042, v3.044, v3.045, v3.046, v3.048, v3.051, v3.052, v3.053, v3.054, v3.055, v3.056, v3.057, v3.059, v3.060, v3.061, v3.063, v3.064, v3.066, v3.067, v3.068, v3.071, v3.073, v3.074, v3.075, v3.076, v3.077, v3.078, v3.079, v3.080, v3.082, v3.083, v3.085, v3.089, v3.090, v3.092, v3.093, v3.094, v3.095, v3.096, v3.097, v3.098, v3.099, v3.100, v3.141, v3.142, v3.143, v3.145, v3.146, v3.148, v3.152, v3.153, v3.154, v3.155, v3.156, v3.157, v3.158, v3.159, v3.160, v3.161, v3.162, v3.163, v3.164, v3.166, v3.167, v3.168 | – |
| BM25 | Recall@3 | v3.002, v3.003, v3.004, v3.005, v3.006, v3.007, v3.008, v3.010, v3.011, v3.012, v3.013, v3.014, v3.015, v3.018, v3.020, v3.021, v3.022, v3.023, v3.024, v3.025, v3.026, v3.027, v3.028, v3.029, v3.030, v3.031, v3.033, v3.034, v3.035, v3.036, v3.037, v3.038, v3.039, v3.040, v3.042, v3.044, v3.045, v3.046, v3.048, v3.050, v3.051, v3.052, v3.053, v3.054, v3.055, v3.056, v3.057, v3.059, v3.060, v3.061, v3.063, v3.064, v3.066, v3.067, v3.068, v3.071, v3.073, v3.074, v3.075, v3.076, v3.077, v3.078, v3.079, v3.080, v3.082, v3.083, v3.085, v3.089, v3.090, v3.091, v3.092, v3.093, v3.094, v3.095, v3.096, v3.097, v3.098, v3.099, v3.100, v3.141, v3.142, v3.143, v3.145, v3.146, v3.148, v3.152, v3.153, v3.154, v3.155, v3.156, v3.157, v3.158, v3.159, v3.160, v3.161, v3.162, v3.163, v3.164, v3.166, v3.167, v3.168 | – |
| BM25 | Reciprocal rank | v3.002, v3.003, v3.004, v3.005, v3.006, v3.007, v3.008, v3.010, v3.011, v3.012, v3.013, v3.014, v3.015, v3.018, v3.020, v3.021, v3.022, v3.023, v3.024, v3.025, v3.026, v3.027, v3.028, v3.029, v3.030, v3.031, v3.033, v3.034, v3.035, v3.036, v3.037, v3.038, v3.039, v3.040, v3.042, v3.044, v3.045, v3.046, v3.048, v3.050, v3.051, v3.052, v3.053, v3.054, v3.055, v3.056, v3.057, v3.059, v3.060, v3.061, v3.063, v3.064, v3.066, v3.067, v3.068, v3.071, v3.073, v3.074, v3.075, v3.076, v3.077, v3.078, v3.079, v3.080, v3.082, v3.083, v3.085, v3.089, v3.090, v3.092, v3.093, v3.094, v3.095, v3.096, v3.097, v3.098, v3.099, v3.100, v3.141, v3.142, v3.143, v3.145, v3.146, v3.148, v3.152, v3.153, v3.154, v3.155, v3.156, v3.157, v3.158, v3.159, v3.160, v3.161, v3.162, v3.163, v3.164, v3.166, v3.167, v3.168 | – |
| BM25 | Abstention | – | v3.101, v3.102, v3.103, v3.104, v3.105, v3.107, v3.108, v3.109, v3.111, v3.112, v3.114, v3.115, v3.117, v3.119, v3.120, v3.121, v3.122, v3.123, v3.170, v3.171, v3.173, v3.174, v3.175, v3.176 |

### Scale test with 500 synthetic distractors

Each cell shows macro recall@3 and abstentions on no-answer questions. Each pair of columns uses exactly the same questions. The original published holdout has 27 questions. The all-54 comparison also includes the development split.

| Mode | Original holdout, 45 | Original holdout, 545 | Original all, 45 | Original all, 545 | v3, 150 | v3, 650 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Exact ID | 0.273 · 5/5 | 0.273 · 5/5 | 0.273 · 10/10 | 0.273 · 10/10 | 0.055 · 52/52 | 0.055 · 52/52 |
| BM25 | 0.591 · 4/5 | 0.591 · 4/5 | 0.591 · 7/10 | 0.591 · 7/10 | 0.215 · 44/52 | 0.215 · 44/52 |
| BGE-M3 | 0.909 · 2/5 | 0.909 · 2/5 | 0.955 · 5/10 | 0.955 · 5/10 | 0.965 · 20/52 | 0.965 · 20/52 |
| MiniLM | 0.636 · 3/5 | 0.591 · 3/5 | 0.682 · 7/10 | 0.636 · 7/10 | 0.859 · 22/52 | 0.859 · 19/52 |
| Hybrid BGE-M3 | 0.955 · 2/5 | 0.955 · 2/5 | 0.977 · 5/10 | 0.977 · 5/10 | 0.996 · 20/52 | 0.996 · 20/52 |
| Hybrid MiniLM | 0.818 · 3/5 | 0.773 · 3/5 | 0.886 · 6/10 | 0.841 · 6/10 | 0.898 · 22/52 | 0.898 · 19/52 |
| Fallback | 0.636 · 4/5 | 0.636 · 4/5 | 0.614 · 7/10 | 0.614 · 7/10 | 0.215 · 44/52 | 0.215 · 44/52 |

The scale harness combines canonical reads across local SQLite shards of at most 180 facts and uses one global BM25 ranking and one global vector index per model. The same search code produced identical ranked IDs, methods and fallback flags for all 54 original questions in all seven modes when split into 15-fact shards. The service itself supports 200 live IDs per collection. Synthetic distractors repeat ten operational themes at 50 fictional sites. Authorship, topic repetition and simulated infrastructure limit generalization. Cloud capacity, latency, cost and answer generation remain unmeasured.

Repository sources: [Full statistics and paired scores](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/statistics.json) · [Per-question rankings](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/observations.json) · [Distractor review](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/distractor-review.md) · [Reproduction](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/v3/README.md)
<!-- holdout-v3:end -->

</details>
