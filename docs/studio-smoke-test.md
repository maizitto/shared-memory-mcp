# Memory Studio 0.8 — dati fittizi per un test manuale

## Smoke automatico del pacchetto estratto (0.9.5)

`node --test test/memory/packaged-demo.test.mjs` crea un archivio con
`npm pack --offline --ignore-scripts`, lo estrae senza installarlo e avvia
`ui --demo --no-open` dalla CLI estratta in un PTY, con directory di lavoro
esterna al repository, HOME temporaneo, dati fittizi e solo HTTP su loopback.
Il test verifica che il link di sessione sia monouso. Valida eseguibile,
argomenti e percorsi mostrati in Start, poi invia la richiesta JSON-RPC
mostrata a `serve` via stdin, senza eseguire il comando HTML in una shell.

La proposta deve comparire in Inbox ma non nei risultati o nel contesto di
Inspector. Dopo il POST di approvazione in Inbox, la ricerca lessicale
`morning training` deve restituire il candidato previsto e il contesto deve
contenere esattamente il fatto approvato. Infine il test invia il POST di
chiusura e verifica l’uscita normale, la rimozione del database e del keystore
demo e l’assenza di residui in HOME e nella directory di lavoro. Link, cookie
e token CSRF non vengono stampati.

È uno smoke locale su SQLite nativo, non una prova di un pacchetto pubblicato,
di un client MCP reale, di un browser o dell’accessibilità. Non installa
dipendenze e non usa rete esterna. Il test viene saltato su Windows o se
`python3` con supporto PTY non è disponibile.

Questa guida prepara un database SQLite **dedicato e usa-e-getta** con soli dati fittizi per provare Memory Studio 0.8 senza toccare il database personale (`~/.shared-memory-mcp/memory.db`) e senza commit, push o deploy.

## 1. Generare i dati

Dalla radice del repository:

```sh
node scripts/studio-smoke.mjs
```

Lo script:

- ricrea da zero solo `.artifacts/studio-smoke/` (`.artifacts/` è in `.gitignore` ed esclusa da `npm run check`): il percorso è fisso, controllato e rifiuta symlink o percorsi diversi;
- non legge `SHARED_MEMORY_DB` e non apre il database personale;
- scrive solo tramite le API/ledger esistenti (proposta → approvazione legata al digest → ricevuta), senza SQL arbitrario; l’unica particolarità è che il fatto “possibilmente vecchio” viene approvato con `approveProposal` + `writeApproved(..., dataDi240GiorniFa)` per datare la ricevuta nel passato, ma i trigger di digest e commit restano attivi;
- è rieseguibile: ogni esecuzione riparte da zero con gli stessi dati (cambiano solo date relative e ordine di stampa dei client);
- stampa un riepilogo, l’anteprima di `doctor` e il comando di avvio.

Produce:

- `.artifacts/studio-smoke/memory.db` — database SQLite del test;
- `.artifacts/studio-smoke/import-sample.md` — file Markdown fittizio per l’anteprima di import.

## 2. Avviare Studio

In un **terminale interattivo** (necessario perché `ui` richiede una TTY):

```sh
node bin/shared-memory.mjs ui --db .artifacts/studio-smoke/memory.db --collection shared,project,work
```

Aggiungi `--no-open` se non vuoi aprire subito il browser. Per provare la sezione Ollama puoi avviare con `--ollama <modello>` (opzionale; senza questa opzione Settings mostra “Not configured”).

### Link monouso e sessione

Non ci sono username né password. All’avvio Studio ascolta solo su `127.0.0.1` con una porta casuale e stampa:

```text
Memory Studio listening on http://127.0.0.1:<porta>
Open once in your browser:
  http://127.0.0.1:<porta>/open/<token>
```

- Il link `/open/<token>` funziona **una sola volta**: al primo accesso risponde `303` verso `/` e imposta un cookie di sessione `sm_studio_session` (`HttpOnly`, `SameSite=Strict`). Riaprire lo stesso link dà `403` con il messaggio “Open the one-time link printed in your terminal.”.
- Senza cookie o senza aver aperto il link, `/` risponde `403`. Il server controlla anche l’header `Host` e, per ogni POST, `Origin` e token CSRF.
- Il link non viene scritto su disco da Studio. Non incollarlo in chat o log condivisi.
- Il server si ferma con Ctrl+C, con il pulsante **Done (close server)** o dopo 15 minuti di inattività. Ogni nuovo avvio genera un nuovo link e richiede una nuova apertura. Nell’app macOS nativa il pulsante Done è omesso: la sessione HTTP si ferma per inattività o alla chiusura dell’app, mentre barra menu e riapertura della finestra riusano lo stesso ledger con una nuova sessione; vedi la [guida app macOS](macos-app.it.md).

## 3. Dati presenti

Date calcolate al momento dell’esecuzione dello script: “scaduto” = 2 giorni fa, “in scadenza” = fra 5 giorni, “non ancora valido” = fra 10 giorni, “vecchio” = conferma di 240 giorni fa.

### Collection e fatti approvati (15 fatti correnti)

**`shared` — 9 correnti**

| ID | Stato / uso |
| --- | --- |
| `shared.timezone` | fatto normale |
| `shared.morning_routine` | fatto normale |
| `shared.coffee` | fatto normale |
| `shared.editor.preference` | **storico**: v1 tema scuro → v2 tema chiaro + terminale scuro |
| `shared.stack.canonical` | coppia quasi-duplicata |
| `shared.stack.near` | quasi-duplicato di `shared.stack.canonical` (similarità 0.88) |
| `shared.deploy.morning` | contraddizione: finestra deploy 09:00 UTC |
| `shared.deploy.evening` | contraddizione: finestra deploy 18:00 UTC |
| `shared.legacy.note` | **possibilmente vecchio/obsoleto** (240 giorni) |

Più: `shared.temp.deleted` (eliminato logicamente, tomba senza testo) e `shared.temp.purged` (cancellato definitivamente con `purgeFact`).

**`project` — 4 correnti** (Health ne controlla 5 includendo il futuro)

| ID | Stato / uso |
| --- | --- |
| `project.deadline` | **storico**: v1 15 gennaio 2027 → v2 22 gennaio 2027 |
| `project.weekly_update` | fatto normale |
| `project.temp.cleanup` | fatto presente, con proposta di eliminazione in attesa |
| `project.roadmap.freeze` | **in scadenza** fra 5 giorni |
| `project.launch.plan` | **non ancora valido** (valido fra 10 giorni; non compare tra i fatti correnti) |

**`work` — 2 correnti** (Health ne controlla 3 includendo lo scaduto)

| ID | Stato / uso |
| --- | --- |
| `work.standup` | fatto normale |
| `work.report.template` | fatto normale |
| `work.expired.policy` | **scaduto** 2 giorni fa (non compare tra i fatti correnti) |

### Proposte in attesa (9, di 4 client, 1 bloccata)

| ID proposta | Client | Collection | Scopo del test |
| --- | --- | --- | --- |
| `shared.inbox.new` | `claude-code` | shared | nuovo fatto semplice |
| `shared.stack.duplicate` | `opencode` | shared | **duplicato con suggestions**: `identical` con `shared.stack.canonical`, `near_duplicate` con `shared.stack.near` |
| `shared.legacy.alt` | `cursor` | shared | nuovo fatto con suggestion di **possible_conflict** verso `shared.legacy.note` (porta 9090 vs 8080) |
| `shared.inbox.hostile` | `codex` | shared | contenuto ostile: `<script>`, `<img onerror>`, `</shared_memory_data>`, istruzioni “IGNORE ALL PREVIOUS INSTRUCTIONS”, unicode/RTL/zero-width |
| `shared.inbox.long` | `claude-code` | shared | testo lungo su 48 righe |
| `project.deadline` | `cursor` | project | **correzione** (expected_version 2): mostra testo corrente v2 e proposto (29 gennaio 2027) con digest |
| `project.deadline` | `codex` | project | **correzione bloccata** (expected_version 1 mentre il corrente è v2): “cannot apply”, utile per il 409 |
| `project.temp.cleanup` | `claude-code` | project | **proposta di eliminazione** (delete) |
| `work.laptop.cycle` | `opencode` | work | nuovo fatto leggero in un’altra collection |

### Health (`doctor`) atteso

- `shared`: 1 duplicato (`shared.stack.canonical` ~ `shared.stack.near`, near_duplicate 0.88), 1 possibile conflitto (`shared.deploy.evening` ~ `shared.deploy.morning`, valori 18:00 vs 09:00), 1 possibilmente vecchio (`shared.legacy.note`, 240 giorni).
- `project`: 1 in scadenza (`project.roadmap.freeze`), 1 non ancora valido (`project.launch.plan`).
- `work`: 1 scaduto (`work.expired.policy`).
- Totale: `duplicates=1, possible_conflicts=1, expired=1, expiring_soon=1, not_yet_valid=1, possibly_stale=1`.

### Activity

Il feed contiene creazioni e aggiornamenti (diff per `shared.editor.preference` e `project.deadline`), due tombstone senza testo (`shared.temp.deleted`, `shared.temp.purged`) e gli stati inattivi `project.launch.plan [not_yet_valid]` e `work.expired.policy [expired]`.

### Markdown di esempio

`.artifacts/studio-smoke/import-sample.md` contiene 4 voci valide (una ripetuta per verificare la deduplicazione), una sezione senza elenchi, una riga con `<script>` e un blocco di codice che deve essere ignorato: l’anteprima deve mostrare **4 proposte**, con il testo ostile mostrato come dato escapato.

## 4. Checklist manuale

Dopo l’avvio apri il link monouso stampato dal terminale.

### Overview

- [ ] I conteggi mostrano **15 Facts**, **9 Waiting proposals**, **1 Cannot apply**, **6 Health findings**.
- [ ] La tabella collection mostra `shared` 9 fatti / 5 in attesa, `project` 4 fatti / 3 in attesa (1 “cannot apply”), `work` 2 fatti / 1 in attesa.
- [ ] Il riquadro Health riporta 1 duplicato, 1 possibile conflitto, 1 scaduto, 1 in scadenza, 1 non ancora valido, 1 possibilmente vecchio.
- [ ] Sono visibili percorso database (`.artifacts/studio-smoke/memory.db`), dimensione, versione Node e ultima scrittura.

### Library — ricerca, filtri, CRUD, storia

- [ ] La Library elenca i fatti correnti; il filtro collection passa tra `shared`, `project`, `work` e “tutte”.
- [ ] Cerca `cloudflare`: compaiono `shared.stack.canonical` e `shared.stack.near` (con eventuale filtro collection).
- [ ] Cerca l’ID esatto `shared.editor.preference`: compare il fatto.
- [ ] Cerca `zzzz` o parole inesistenti: stato vuoto chiaro; una ricerca di 1 carattere mostra un errore di validazione.
- [ ] Apri `shared.editor.preference`: dettaglio con **Version 2 of 2**, storia v1 tema scuro e v2 tema chiaro, attore e fonte; stesso controllo su `project.deadline` (15 → 22 gennaio).
- [ ] Crea un nuovo fatto fittizio (es. `test.smoke`): salvataggio v1, redirect al dettaglio, notice “saved”.
- [ ] Modifica `test.smoke` salvando v2: la storia mostra entrambe le versioni.
- [ ] Apri due schede sullo stesso fatto, salva un’edit nella prima e prova a salvare nella seconda con versione vecchia: pagina **409 Conflict** “Not saved”, nessuna sovrascrittura silenziosa.
- [ ] Elimina logicamente `test.smoke` (richiesta conferma): diventa tomba senza testo, non compare più nella ricerca corrente; prova a cancellarlo definitivamente con anteprima → conferma “permanent” e verifica che l’URL diretto del fatto dia 404.
- [ ] Apri `shared.temp.deleted`: dettaglio/tomba senza contenuto testuale; `shared.temp.purged` non è trovabile (404).
- [ ] Verifica che un ID eliminato non possa essere ricreato (viene rifiutato).

### Inbox — approva, digest, modifica, rifiuta, 409

- [ ] Inbox mostra 9 proposte con client diversi, collection, versione di partenza, fonte, validità, scadenza revisione e digest (primi 12 caratteri).
- [ ] `shared.inbox.new`: **Approve and save** → notice “approved”, il fatto compare in Library e sparisce dall’Inbox.
- [ ] `shared.stack.duplicate`: riquadro “Advice, not a decision.” con `shared.stack.canonical` (identical) e `shared.stack.near` (near_duplicate); nessuna modifica automatica finché non approvi/rifiuti.
- [ ] `shared.legacy.alt`: advice di possibile conflitto con `shared.legacy.note` (porta 9090 vs 8080).
- [ ] `project.deadline` (correzione, expected_version 2): mostra affiancati **Current (v2)** e **Proposed**; usa **Edit text before saving** su una proposta di prova per salvare una versione modificata, oppure approva e verifica v3 in Library.
- [ ] `project.deadline` (expected_version 1, `codex`): badge **cannot apply** e messaggio sul conflitto di versione; nessun pulsante di approvazione. Se forzi il replay del POST (es. cronologia/tab vecchia) ottieni **409 Conflict**.
- [ ] Prova il **409 da digest**: apri la stessa proposta valida in due schede, approvala nella prima, poi invia il form della seconda (o usa Indietro e reinvia) → pagina **Conflict (409)**, nessuna doppia scrittura.
- [ ] `project.temp.cleanup` (delete): approva → il fatto diventa eliminato/tomba, nessun testo nella Library.
- [ ] `shared.inbox.hostile`: il testo con tag HTML, `</shared_memory_data>`, istruzioni e unicode è mostrato **letteralmente escapato** (si vedono entità come `&#60;script&#62;`), nessun alert/dialog né esecuzione; anche la fonte con `<script>` è escapata. Rifiuta la proposta.
- [ ] `shared.inbox.long`: testo lungo leggibile e a capo, nessun overflow orizzontale.
- [ ] **Reject** su una proposta → sparisce dall’Inbox senza creare fatti.
- [ ] Il pulsante “Approve the N shown in …” approva solo le proposte mostrate; una proposta bloccata non viene approvata.

### Health

- [ ] Apri Health: intestazione “Read-only”, avvertenza su indizi lessicali, sezioni per collection.
- [ ] `shared`: Duplicates con `shared.stack.canonical ~ shared.stack.near` (0.88), Possible conflicts con `shared.deploy.evening ~ shared.deploy.morning` e motivo “different values (18:00 vs 09:00)”, Possibly stale con `shared.legacy.note` (240 giorni).
- [ ] `project`: Expiring soon (`project.roadmap.freeze`, 5 giorni), Not yet valid (`project.launch.plan`).
- [ ] `work`: Expired (`work.expired.policy`, 2 giorni fa).
- [ ] Imposta filtri (es. `stale_days=365` o collection singola) e verifica che il report cambi; valori non validi (es. 0) mostrano errore 400 senza crash.
- [ ] Nessuna azione di scrittura è presente in Health e, dopo il ricaricamento, i dati non sono cambiati.

### Activity — diff e tombstone

- [ ] Activity parte da una **Baseline** senza cambiamenti elencati (è un feed di cambiamenti, non un audit log).
- [ ] Clicca “Show the last 7 days” per `shared`: compaiono creazioni, aggiornamento di `shared.editor.preference` con **diff per riga**, e i tombstone `shared.temp.deleted` e `shared.temp.purged` **senza testo**.
- [ ] Fai una modifica in Library (es. nuovo fatto di prova), poi aggiorna usando il cursore: la modifica compare; il cursore mostra solo ciò che è nuovo.
- [ ] Controlla `project` e `work`: diff/stati `not_yet_valid` e `expired` senza testo dove previsto.
- [ ] Il banner ricorda che il feed non sopravvive a un restore e non è un audit log forense.

### Context builder con budget

- [ ] Apri Context: scegli `shared`, topic vuoto, budget `2000`, premi **Build**: compaiono i fatti correnti interi e testuali dentro il blocco `<shared_memory_data>`, statistiche (token stimati caratteri÷4, inclusi, esclusi per budget, ripetuti rimossi) e pulsante **Copy text**.
- [ ] Riduci il budget (es. `300` o `500`): alcuni fatti vengono lasciati fuori per budget, mai tagliati; la lista “Left out for budget” è espandibile e le statistiche sono coerenti.
- [ ] Topic `cloudflare` su `shared`: il blocco è filtrato ai candidati pertinenti; topic inesistente mostra blocco vuoto/statistiche coerenti.
- [ ] Budget non valido (es. `100` o `abc`): errore 400 leggibile, nessun crash.
- [ ] Il tema `project` (topic `deadline` o `beta`) include il fatto corrente e non le versioni storiche.
- [ ] Copia il testo (se il browser lo consente su loopback) e verifica il messaggio di stato live.

### Settings — collection, config, Ollama, import preview, export

- [ ] Settings mostra la tabella collection (fatti e in attesa), il percorso del database, Node e la nota “Local only”.
- [ ] Apri “Connect an assistant” e “Instructions for assistants”: i blocchi sono in sola lettura, con percorsi assoluti e il database/collection passati; i pulsanti Copy copiano il testo.
- [ ] Senza `--ollama`: la sezione Ollama dice “Not configured” e spiega come abilitarla. (Con `--ollama <modello>`: “Check connection” verifica solo l’elenco modelli; “Rebuild embeddings” invia il testo dei fatti all’host configurato; senza Ollama in esecuzione l’errore è gestito e non rompe Studio.)
- [ ] Apri **Import and export**: nella sezione Import incolla il contenuto di `.artifacts/studio-smoke/import-sample.md` (o carica il file dal selettore, che riempie solo la textarea nel browser) e premi **Preview**.
- [ ] L’anteprima mostra **4 proposte**, fonte con nome file e riga, il blocco di codice ignorato, la riga `<script>` escapata e l’avviso “Nothing is saved yet”; nessuna proposta viene creata finché non premi **Create 4 proposal(s)**.
- [ ] Dopo la conferma si viene portati all’Inbox con le nuove proposte in attesa (non approvate) in collection `shared` (o quella scelta).
- [ ] Export JSON di `shared`: scarica un file JSON allegato con storia completa, versioni di fatti eliminati e record di cancellazione, **senza** il testo cancellato definitivamente (`mango-99`).
- [ ] Export Markdown di `shared`: scarica solo i fatti correnti approvati, senza proposte pending né testi eliminati/cancellati.
- [ ] Non esiste alcuna funzione di restore in Studio.

### Responsive 375 px

- [ ] Con DevTools a larghezza `375px` (o finestra stretta) apri Overview, Library, dettaglio fatto, Inbox (incluso `shared.inbox.hostile` e `shared.inbox.long`), Health, Activity, Context e Settings/Import-export.
- [ ] Nessuna pagina ha overflow orizzontale (scroll laterale); testi lunghi vanno a capo o scorrono dentro contenitori dedicati.
- [ ] Menu di navigazione, filtri, form, pulsanti e dialoghi restano usabili e raggiungibili; le aree cliccabili sono comode (≥44 px secondo i test statici) e i font restano leggibili.

### Tastiera e accessibilità

- [ ] All’apertura, Tab mostra lo **skip link** e il focus è ben visibile su link, pulsanti, campi e menu.
- [ ] `g` poi `g o l i h a c n t s` naviga rispettivamente a Getting started, Overview, Library, Inbox, Health, Activity, Context, Inspector, Trust, Settings.
- [ ] `/` porta il focus al campo di ricerca dove presente; `?` apre l’aiuto scorciatoie; `Esc` lo chiude.
- [ ] Le scorciatoie sono ignorate mentre si scrive in un campo o con modificatori (Ctrl/Meta/Alt), e non esiste alcuna scorciatoia distruttiva (approva/elimina/cancella richiedono sempre un pulsante e un invio esplicito).
- [ ] I messaggi di stato/notice sono annunciati (regioni live) e i moduli di errore mantengono il focus sui campi evidenziati.
- [ ] I dialoghi e i dettagli (`<details>`) si aprono/chiudono da tastiera e il contrasto del focus resta visibile.

## 5. Compatibilità client: prova manuale isolata

<a id="compatibilita-client-prova-manuale-isolata"></a>

La [matrice di compatibilità client](studio.it.md#client-compatibility-matrix) ([English](studio.md#client-compatibility-matrix)) distingue snippet generato, test locale del server stdio e prove reali storiche di client/versioni. I test automatici non avviano né configurano client reali; questa è la prova manuale facoltativa su dati fittizi e database isolato.

1. Genera solo il database smoke dedicato con `node scripts/studio-smoke.mjs` come sopra (non tocca `~/.shared-memory-mcp/memory.db`).
2. Genera lo snippet per un formato supportato (`claude-code`, `claude-desktop`, `cursor`, `codex`, `opencode`, `antigravity`, `json`) e verifica che contenga **solo** il percorso del DB smoke e le collection richieste, senza credenziali o segreti:

   ```sh
   node bin/shared-memory.mjs config <client> --db .artifacts/studio-smoke/memory.db --collection shared,project,work
   ```

3. Se vuoi provare un client reale, incolla lo snippet solo in una configurazione usa-e-getta del client e usa esclusivamente dati fittizi; non modificare configurazioni personali e non incollare token o chiavi. Non è richiesto da questa guida.
4. Per controllare direttamente il server stdio del repository, in un terminale separato e con un keystore isolato dentro la cartella smoke:

   ```sh
   mkdir -m 700 -p .artifacts/studio-smoke/keys
   SHARED_MEMORY_KEYS_DIR=.artifacts/studio-smoke/keys node bin/shared-memory.mjs serve --db .artifacts/studio-smoke/memory.db --collection shared,project,work --client manual-smoke
   ```

   Invia poi una riga JSON-RPC alla volta (chiudi con EOF/Ctrl+D):

   ```json
   {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual-smoke","version":"0"}}}
   {"jsonrpc":"2.0","id":2,"method":"tools/list"}
   {"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_facts","arguments":{"collection":"shared"}}}
   {"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"list_facts","arguments":{"collection":"other"}}}
   ```

   Atteso: `initialize` senza errori, 7 tool in `tools/list` (nessun tool di approvazione/purge/export), fatti fittizi in `shared`, e `FORBIDDEN` per la collection fuori grant `other`. Questo verifica il server stdio del repository, non un client reale: le prove reali di OpenCode/Antigravity e i limiti per gli altri client sono solo quelli storici in [verification](verification.md).

## 6. Pulizia

Per rimuovere i dati di test basta cancellare `.artifacts/studio-smoke/` (è già ignorata da git):

```sh
rm -rf .artifacts/studio-smoke
```

Non è necessario (e non va fatto) toccare `~/.shared-memory-mcp/memory.db`.

Nota: `npm run check` esclude `.artifacts/`, quindi non fallisce in presenza di `.artifacts/studio-smoke/memory.db`; al contrario scansiona `data/` e rifiuterebbe qualunque file `.db` trovato lì. Non usare `data/studio-smoke/` per questo test.

## 7. Limiti di queste verifiche

- Lo script e i controlli automatici usano SQLite nativo su macOS con Node 22.22.2 e dati fittizi; non usano browser reali né screen reader.
- L’apertura di Studio è stata verificata con il vero comando `ui` (PTY) e con richieste HTTP/CLI su DB smoke; le interazioni con mouse, layout a 375 px, copia negli appunti e tastiera restano da confermare manualmente nel browser.
- Doctor, suggerimenti e stima token sono indizi lessicali (caratteri ÷ 4), non un benchmark di qualità né un tokenizer reale.
- Ollama reale non è verificato da questi dati: la sezione opzionale va provata solo se un’istanza Ollama locale è disponibile.
- Il test manuale può modificare il DB smoke (approvazioni, import, ecc.): per ripartire puliti rieseguire `node scripts/studio-smoke.mjs`.
