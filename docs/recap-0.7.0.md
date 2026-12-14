# Shared Memory MCP 0.7.0 — Living Memory: recap operativo

Documento autonomo per capire, usare e verificare la release **0.7.0** (data locale: 14 dicembre 2026).
La release aggiunge la «memoria viva» in modalità locale e cloud: controlli di salute in sola lettura, cambiamenti
incrementali con cursori, suggerimenti consultivi sulle proposte e un blocco di contesto entro un budget stimato.
**Nessuna modifica allo schema, nessuna dipendenza npm a runtime.** I dettagli di comportamento e i limiti di progetto
restano in [Living memory](living-memory.md); qui trovi novità, comandi reali, limiti, verifiche e ciò che non è stato
testato.

## Cosa cambia nella 0.7.0

- **`shared-memory doctor`** — report in sola lettura su ogni collection: duplicati esatti o quasi, possibili conflitti,
  fatti scaduti, in scadenza (default 14 giorni), non ancora validi e possibilmente vecchi (nessuna conferma da 180
  giorni). È un insieme di indizi lessicali: non approva, unisce, riscrive o cancella nulla e non chiama modelli.
- **Cambiamenti incrementali** — `shared-memory changes` per il proprietario e lo strumento MCP `get_memory_changes`
  (locale e cloud) per gli assistenti, con cursori opachi per collection. Le posizioni sono rowid dei ledger
  `memory_receipts` e `memory_purges`, mai timestamp. I fatti eliminati logicamente o cancellati definitivamente
  tornano come tombstone con `id` e `version`, **mai con il testo**. I fatti scaduti o non ancora validi tornano come
  `inactive` senza testo. Una pagina massima di 50 elementi, con `has_more`.
- **Proposte intelligenti** — `propose_fact` su una proposta `pending` di tipo `put` può restituire `suggestions`
  (duplicato esatto, quasi duplicato, possibile conflitto, aggiornamento invariato) calcolate sui fatti approvati
  correnti. È solo un avviso: lo stato resta `pending`, digest e idempotenza non cambiano, approva sempre il
  proprietario. Serve il permesso `memory:read`: un client in sola scrittura non riceve suggerimenti.
- **Contesto con budget** — `shared-memory context --topic T --budget N` e l'argomento `budget` del prompt MCP
  `memory-context`. Con budget (200–32000 token stimati) i fatti ripetuti vengono rimossi e i fatti interi e testuali
  vengono aggiunti in ordine di rilevanza finché il testo intero stimato sta nel budget; un fatto che non entra viene
  omesso e contato, mai tagliato. Senza budget il prompt resta identico alla 0.6.0. La stima è `caratteri / 4`, non un
  tokenizer.
- **Eval dedicata** — `npm run eval:living` su dati fittizi in `evals/living-memory/`; le etichette congelate del
  retrieval non sono state toccate. Istruzioni per gli assistenti aggiornate (`get_memory_changes` e suggerimenti),
  `serverInfo` MCP e versione pacchetto a `0.7.0`, endpoint cloud con sette strumenti.
- **Documentazione** — [Living memory](living-memory.md), [release 0.7.0](releases/0.7.0.md),
  [changelog](../CHANGELOG.md), [verifica](verification.md), README EN/IT e documentazione locale/client aggiornati.

## Comandi reali

Dal repository si usa `node bin/shared-memory.mjs <comando>`; se il pacchetto è installato globalmente si può usare
l'eseguibile `shared-memory`. Il file SQLite predefinito è `~/.shared-memory-mcp/memory.db` (modalità 0600). Le
collection si scelgono con `--collection NOME` (lista separata da virgole, fino a 8 per i client; il proprietario
scopre automaticamente quelle esistenti quando il flag è omesso). Esempi con dati fittizi:

```sh
# Salute della memoria (sola lettura; --json per l'output strutturato)
node bin/shared-memory.mjs doctor
node bin/shared-memory.mjs doctor --json --stale-days 120 --expiring-days 30

# Cambiamenti: prima sincronizzazione con --since (ISO o relativo), poi si riusa --cursor
node bin/shared-memory.mjs changes --since 7d
node bin/shared-memory.mjs changes --since 2026-12-01T09:00Z
node bin/shared-memory.mjs changes --cursor '<next cursor stampato>'
node bin/shared-memory.mjs changes --since 24h --json --limit 50

# Blocco di contesto per un assistente (una sola collection; default ~2000 token stimati)
node bin/shared-memory.mjs context --topic "preferenze progetto" --budget 400
node bin/shared-memory.mjs context --topic "scadenze" --collection shared --budget 1000
```

Note d'uso:

- `doctor` accetta `--stale-days <n>` (default 180) e `--expiring-days <n>` (default 14), entrambi interi positivi.
- In `changes`, `--since` accetta date ISO (`2026-12-01`), date-ora ISO (`2026-12-01T09:00Z`) oppure età relative
  come `90m`, `24h`, `7d`. `--since` e `--cursor` non vanno insieme. Il cursore è opaco, legato a una collection e va
  riutilizzato così com'è; `--limit` è 1–50.
- `context` lavora su una singola collection: se ne viene scoperta più di una, indicare `--collection`. `--budget`
  accetta 200–32000 (token stimati); con `--ollama <model>` può usare la ricerca ibrida locale, altrimenti lessicale.
  Il riepilogo su stderr riporta token stimati, fatti inclusi/omessi e ripetizioni rimosse.
- `npm run doctor` è un altro strumento: controlla offline la configurazione Cloudflare, non la salute della memoria.

Lato MCP (stessi handler in locale e cloud):

- `get_memory_changes` richiede `collection` e il permesso `memory:read`; senza `cursor` e senza `since` restituisce
  solo un `next_cursor` di baseline. Poi si passa `next_cursor`. `since` va usato solo per la prima sincronizzazione,
  non insieme a `cursor`. `limit` 1–50 (default 20); `has_more` segnala altre pagine. Errori: `INVALID_CURSOR`,
  `INVALID_SINCE`, `INVALID_LIMIT`, `INVALID_ARGUMENTS` (con suggerimenti in `hints`).
- `memory-context` accetta l'argomento opzionale `budget` (200–32000); senza budget il testo è identico alla 0.6.0.
- `propose_fact` può aggiungere `suggestions` consultive; la proposta non viene mai approvata né modificata da queste.

## Limiti dichiarati

- **Solo indizi lessicali.** `doctor`, suggerimenti e deduplicazione del contesto confrontano parole normalizzate
  (sovrapposizione, numeri diversi, negazioni, coppie di opposti EN/IT). Parafrasi e altre lingue **non** vengono
  confrontate; nessun modello viene chiamato. Ogni voce è una domanda per il proprietario, non una conclusione.
- **Nessuna modifica automatica.** Doctor e suggerimenti sono in sola lettura; il contesto non approva né riscrive.
  I conflitti non vengono risolti e nel contesto entrambi i fatti vengono mantenuti.
- **Feed cambiamenti.** La scadenza per passaggio di tempo non è un evento del ledger (usare `valid_from` e
  `expires_at`). `since` confronta timestamp di commit ed è una comodità per la prima sincronizzazione; un commit
  durante una chiamata compare nella chiamata successiva, e le pagine non perdono né ripetono elementi. Il cursore
  rileva cursori di altra collection/ledger, rowid oltre la testa o righe mancanti/diverse nei punti ancorati, ma
  **non** un restore identico, una storia con lo stesso prefisso che diverge dopo la posizione, riscritture in altre
  posizioni o un ledger ricostruito con gli stessi `request_id`. Dopo un restore prendere una nuova baseline e
  rileggere con `get_fact` i fatti su cui si fa affidamento.
- **Budget approssimato.** `caratteri / 4` non è un conteggio token reale e dipende dal modello; il conteggio include
  l'intero testo restituito (istruzioni, riepilogo e busta JSON). I fatti sono interi e testuali (solo caratteri di
  controllo rimossi), mai tagliati.
- **Ambito locale.** Resta valido il confine della 0.6.0: la modalità locale protegge dagli assistenti che parlano
  solo MCP (nessuno strumento di approvazione MCP), non da un processo che gira come il tuo utente e può aprire il file
  SQLite o eseguire `review`. La ricerca locale di default è lessicale (BM25/ID); la semantica richiede Ollama
  opzionale.
- **Nessuna modifica a schema e dipendenze.** Living memory legge le tabelle esistenti (ricevute, purge, teste
  correnti); nessuna migrazione, nessuna dipendenza npm runtime. Le etichette del retrieval v2/v3 non sono state
  modificate.

## Verifiche eseguite

Ambiente: macOS arm64, Node **22.22.2**, npm 10.9.7, 14 dicembre 2026. Evidenza **nativa SQLite e workerd/D1
locale**; identità GitHub e backend vettoriale simulati; nessuna inferenza live (vettori precomputati); nessuna
risorsa Cloudflare creata o modificata.

| Comando | Esito osservato |
| --- | --- |
| `npm test` | **222** test nativi superati (0 falliti), inclusi feed, cursori, purge, doctor in sola lettura, suggerimenti, budget e il controllo dell'eval living |
| `npm run test:workerd` | **30** test workerd superati, inclusa `get_memory_changes` nel runtime reale D1/workerd |
| `npm run demo` | superato: due client SDK, approvazione separata, replay, lettura canonica; 0 richieste di rete |
| `npm run demo:scenarios` | superato: i tre scenari (preferenza, conflitto di versione, embeddings non disponibili); dati fittizi |
| `npm run eval -- --check` | `eval_results: match`, `readme_tables: match`, 7 righe, 54 domande; etichette invariate |
| `npm run eval:living -- --check` | superato: risultati allineati a [Living memory](living-memory.md), invarianti rispettati |
| `npm run build` | superato: bundle Worker in dry-run (circa 436,32 KiB / 100,20 KiB gzip), nessun deploy |
| `npm run check` | superato: 180 file controllati, hash fixture, schema, link Markdown, confine del bundle pubblico e pattern sensibili noti; nessuna security audit indipendente |
| `git diff --cached --check` | superato sul commit della release (file 0.7 selezionati, incluso questo recap) |

Riproduzione completa da una copia pulita:

```sh
npm ci --ignore-scripts
npm test
npm run test:workerd
npm run demo
npm run demo:scenarios
npm run eval -- --check
npm run eval:living -- --check
npm run build
npm run check
```

Esito eval living documentato: coppie confrontate 105 su 15 fatti fittizi; duplicati 3/3 (precisione e richiamo 1,00);
possibili conflitti 5 veri positivi, 1 falso positivo, 0 mancati (precisione 0,83, richiamo 1,00); nessun testo di fatto
eliminato o cancellato restituito dal feed (0 su 16 voci). Il falso positivo `run.am.near ~ run.pm` e il mancato
rilevamento della parafrasi sono lasciati come etichettati, non modificati per adattarli ai risultati.

## Cosa non è stato testato

- **Ubuntu CI / Node 24** per la 0.7.0 non sono stati eseguiti in questa sessione (il workflow è aggiornato con
  `npm run eval:living -- --check`, ma la matrice CI non è stata lanciata qui); Node 24 non è installato localmente.
- **Windows** non è stato provato.
- **Nessun deploy cloud, nessuna osservazione cloud** e nessun test con risorse Cloudflare reali; la parità cloud è
  coperta dall'handler MCP condiviso e dal test workerd/D1 locale.
- **Nessuna inferenza live** (nessun modello o Ollama reale avviato in queste verifiche): i vettori sono fixture
  precomputate e le prove semantiche usano mock loopback.
- **Nessuno studio di qualità** su corpus reali: doctor, suggerimenti e eval living usano un piccolo corpus fittizio
  scritto a mano, non un benchmark. Il comportamento con parafrasi, altre lingue o collection grandi non è misurato.
- **Nessun collaudo manuale multi-sessione** con assistenti reali su `get_memory_changes`, suggerimenti o contesto
  budgettato; la copertura è tramite test nativi/workerd e handler condiviso.
- **Nessun restore o verifica di disaster recovery** in questa release; i limiti dei cursori dopo restore sono
  documentati ma non esercitati su un backup reale.
- **Nessuna security audit indipendente** (come dichiarato da `npm run check`).
