# Shared Memory MCP

**Una memoria che i tuoi assistenti AI possono leggere e a cui possono proporre. Solo tu puoi approvarla.**

[Read in English](README.md) · Apache-2.0 · pacchetto sperimentale 0.9.0 (0.9.1–0.9.6 non rilasciate) · 0 dipendenze npm a runtime

Dici a Claude Code che il progetto gira su Workers, senza VPS. La settimana dopo Codex ti propone una VPS. Dici a
ChatGPT che ti alleni al mattino; Cursor pianifica una seduta serale. Ogni assistente dimentica ciò che hai detto agli
altri, e le memorie integrate sono private di ciascun prodotto.

Questa è una piccola memoria che usano tutti tramite MCP, con una regola che è il senso del progetto:
**un assistente può proporre un fatto, ma nulla diventa memoria finché non hai visto il testo esatto e lo hai approvato.**

```
assistente ──propose_fact──▶  in attesa  ──tu revisioni──▶  fatto approvato (versionato, con la fonte)
                                                                   ▲
altri assistenti ────────────────get_fact / search_facts───────────┘
```

![Come funziona: proponi, approva nel terminale, leggi da un altro assistente](docs/demo.svg)

## Provalo in due minuti

Nessun account, nessun cloud, nessuna chiave API, nessun `npm install`. Serve Node 22 dalla 22.16, Node 23 dalla 23.11 oppure Node 24 o superiore e usa un solo file SQLite nella tua
cartella home.

```sh
git clone https://github.com/maizitto/shared-memory-mcp.git
cd shared-memory-mcp
node bin/shared-memory.mjs config claude-code      # stampa il comando che collega Claude Code
node bin/shared-memory.mjs instructions            # stampa un blocco da incollare in AGENTS.md / CLAUDE.md
node bin/shared-memory.mjs review                  # poi: approva ciò che gli assistenti hanno proposto
```

`config` stampa anche la configurazione pronta per Claude Desktop, Cursor, Codex e qualunque client che avvia server MCP
su stdio, con i percorsi assoluti già inseriti. Più assistenti condividono lo stesso file; ognuno è registrato come
autore di ciò che propone.

Cosa riceve un assistente quando propone, e cosa vedi tu in revisione (dati inventati; la schermata è un estratto, la terza di tre proposte in attesa):

```json
{ "status": "pending",
  "next_step": "Ask the owner to run \"shared-memory review\" in their own terminal and approve the proposal there." }
```

```
3 proposal(s) waiting.

…

--- 3/3 ---
NEW FACT  aurora.pace  (collection shared)
proposed by connection:claude-code on 2026-12-13T17:10:40.509Z
source: assistant guess from last week, not confirmed
valid from 2026-12-13T00:00:00.000Z

text:
  | Aurora project: easy runs are at 5:40 per km.

digest ff22b1d78cc8

[a]pprove and save, [r]eject, [s]kip, [q]uit >
```

La schermata mostra chi ha proposto, da dove dice di venire e il testo esatto. Una correzione mostra il testo attuale
accanto a quello proposto. L'approvazione lega il digest di ciò che hai visto: una proposta cambiata nel frattempo viene
rifiutata. Per molte proposte insieme c'è `review --all`: stampa prima ogni proposta per intero e approva solo quelle.
L'interfaccia a riga di comando e i messaggi per gli assistenti sono in inglese.

## Cosa ottieni

- **Una memoria di cui fidarti.** L'approvazione è un passo separato dalla proposta. Ogni fatto ha fonte, versione e
  storia; una correzione deve partire dalla versione che modifica. Il testo in memoria viene restituito come dato, mai
  come istruzione, e i test di injection verificano che un "fatto" con ordini dentro resti una proposta in attesa.
- **Tra assistenti diversi.** Qualunque cosa parli MCP può usarla. La modalità locale usa stdio (Claude Code, Claude
  Desktop, Cursor, Codex); quella cloud è un server MCP remoto (provato con OpenCode e ChatGPT). La tabella sotto dice
  cosa è stato verificato dove.
- **Tua.** La modalità locale è un file sul tuo disco. Quella cloud gira nel tuo account Cloudflare (Workers + D1, piani
  gratuiti come punto di partenza). Nessun mio servizio in mezzo: non vedo i tuoi dati.
- **Facile da portare dentro e fuori.** `import note.md` trasforma un file markdown in proposte (nulla viene salvato
  finché non approvi); `export --format markdown` scrive i fatti approvati in un file leggibile; `export` in JSON tiene
  tutta la storia e si abbina al [ripristino offline](docs/recovery.md) se passi al cloud.
- **Misurata, non dichiarata.** Sulle 54 domande inventate del progetto si confrontano ID esatto, BM25, embedding e un
  ibrido nella [tabella dei risultati](#valutazione-della-ricerca-v2), generata da `npm run eval` e controllata in CI.

| Comando | Cosa fa |
| --- | --- |
| `serve` | Server MCP su stdio; lo avvia l'assistente |
| `config <client>` | Configurazione per `claude-code`, `claude-desktop`, `cursor`, `codex`, `opencode`, `antigravity`, `json` |
| `instructions` | Il blocco che insegna a un assistente quando proporre e cosa non salvare mai |
| `review [--all \| --web]` | Approva, modifica (`$EDITOR` / multi-riga) o rifiuta le proposte dal terminale o da una pagina locale su `127.0.0.1` |
| `ui` | [Memory Studio](docs/studio.it.md): app web locale su `127.0.0.1` (Start, Overview, Library, Inbox, Health, Activity, Context, Inspector, Trust, Settings; ogni pagina in inglese o italiano — inglese predefinito, scelta solo per sessione, testi runtime in inglese marcati `lang="en"`; modalità chiara/scura) |
| `set <id> <text>` / `history <id>` | Salva direttamente un fatto approvato o leggi tutte le versioni salvate di un fatto |
| `import file.md` | Da markdown a proposte (scadenza a 7 giorni in modalità locale) |
| `facts`, `search`, `reindex`, `export`, `status` | Leggi, cerca (BM25 o ibrida con `--ollama <model>`), indicizza localmente, esporta e controlla cosa c'è |
| `self-test [--json]` | Diagnostica locale con una fixture temporanea in memoria: Node.js supportato, SQLite integrato, avvio e strumenti MCP locali e una proposta fittizia che resta in attesa; non apre database o keystore, non controlla connessioni o cloud e non scrive nulla |
| `doctor`, `changes`, `context` | [Memoria viva](docs/living-memory.md): controllo in sola lettura (duplicati, conflitti, fatti vecchi), cambiamenti incrementali, blocco di contesto entro un budget di token stimato |
| `keys`, `verify` | [Registro firmato](docs/evolution-0.9.md): chiavi di firma ES256 con keystore locale, firma automatica all'approvazione e sugli eventi di purge, verifica della catena di ricevute ed eventi di purge (`--strict` fallisce se una ricevuta o un purge non è firmato) |
| `keys anchor <key-id> --fingerprint <sha256>` / `keys anchor-status <key-id>` | [Ancore locali](docs/trust-anchors.md) (0.9.2, non rilasciata): fissa una chiave registrata con impronta verificata fuori banda e conferma del digest completo da terminale; consulta l'ancora separatamente dalla revoca |
| `verify-evidence`, `as-of`, `layer`, `git` | [Evoluzione 0.9](docs/evolution-0.9.md): deriva delle evidenze e witness del workspace, letture bitemporali, overlay a livelli, ledger di team Git deterministico (`export` / `diff` / `import`) |
| `sync` | [Sync firmato](docs/evolution-0.9.md): pull/push di ricevute attestate ed eventi di purge firmati con un endpoint `/memory/sync` (scope dedicato `memory:sync`); token da variabile d'ambiente o file, mai stampato |
| `purge <id>` | Cancella un fatto per sempre |
| `sign-now <request-id>` | Attesta UNA ricevuta già committata e non attestata con chiave locale su file da terminale interattivo (nessuna nuova versione/ricevuta, niente batch/MCP/web/passphrase d'ambiente); mostra contenuto, provenienza e digest completi e chiede conferma del digest |

`self-test` è distinto da `status` e `doctor`: non legge i fatti salvati né alcun file di database. Usa una fixture nuova in memoria per controllare la versione di Node.js, l'usabilità di SQLite, l'avvio MCP locale e gli strumenti necessari, e verifica che una proposta fittizia resti in attesa e non possa essere scritta senza approvazione. Non apre né crea mai il tuo database di memoria, il keystore o la configurazione personale e non contatta servizi. `--json` stampa un risultato stabile `shared-memory-local-self-test-v1`; il comando termina con 0 se ogni controllo passa, 1 se un controllo fallisce e 2 se viene passata un'opzione su database, keystore o altro non pertinente. In caso di errore stampa suggerimenti in linguaggio semplice e non include mai percorsi, valori d'ambiente, dati utente, stack trace o credenziali. Non dichiara lo stato del tuo database, delle connessioni dei client o del deployment cloud.

## Locale o cloud

| | Locale | Cloud |
| --- | --- | --- |
| Avvio | due minuti, nessun account, `--collection a,b` per più raccolte | account Cloudflare, GitHub OAuth App, [guida al deploy](docs/deployment.md) |
| Ricerca | ID esatto e BM25, più embedding locali facoltativi con Ollama (`--ollama`) | la stessa, più embedding facoltativi (BGE-M3) |
| Più dispositivi, ChatGPT, client remoti | no | sì |
| Chi può approvare | chiunque possa usare un terminale come te (`review` o `review --web`) | l'account GitHub configurato, in un browser |
| Verificato con | OpenCode 1.19.5 e Antigravity sullo stesso file, più il client MCP SDK (strumenti, risorse e prompt) | OpenCode e ChatGPT; Claude previsto |

[La modalità locale nel dettaglio](docs/local.md) · `npm run init` scrive per te il file di configurazione cloud
(offline: non contatta Cloudflare e non pubblica nulla).

## Limiti, senza giri di parole

- **La modalità locale protegge dagli assistenti che parlano solo MCP.** Non hanno uno strumento né un permesso per
  approvare. Non protegge da un assistente che ha anche una shell sul tuo computer (Claude Code e Codex possono eseguire
  comandi come te): potrebbe aprire il file SQLite o lanciare `review`. `review` rifiuta di partire senza un terminale
  interattivo, il che evita gli incidenti ma non ferma un processo determinato. Contro un assistente che usa solo MCP,
  l'approvazione è un confine reale: non esiste uno strumento MCP per approvare. Contro un programma che gira con lo
  stesso utente del sistema operativo e ha accesso alla shell, la modalità locale non è un confine: quel programma può
  leggere e scrivere il database e i file delle chiavi. Ciò che Shared Memory garantisce in quel caso è rendere visibile
  l'alterazione. I fatti approvati senza la tua firma risultano `unsigned`. I fatti firmati con una chiave diversa dalla
  tua mostrano un'impronta diversa. Un'approvazione non può essere firmata a tuo nome senza il segreto della tua chiave.
  Il controllo del terminale (`isTTY`) evita errori accidentali e non è una protezione. Se per te conta, usa la modalità
  cloud, dove l'approvazione è un login GitHub nel browser che l'assistente non possiede.
- **La ricerca locale di default è lessicale.** Trova parole (BM25) e ID senza modelli; per parafrasi e altre lingue servono gli embedding, opzionali in locale con [Ollama](docs/local.md#search) (`--ollama bge-m3`) oppure nella modalità cloud.
- **Non è un richiamo magico.** Gli assistenti usano solo la memoria di cui sono informati. `instructions` fornisce il
  testo; una prova da 5 richieste con OpenCode è riportata in [verifica](docs/verification.md), mentre l'affidabilità tra client e modelli diversi resta non misurata.
- **Sperimentale.** Provata su macOS (arm64, Node 22.22.2); la CI su Ubuntu (Node 22.22.2 e 24.x) è stata osservata fino alla 0.7.0 e non ancora per la 0.9.0; Windows non è stato provato. La modalità cloud è stata verificata su risorse
  nuove nell'account dell'autore con dati inventati e non ha una revisione indipendente. Nessun audit di sicurezza
  esterno indipendente.
- La memoria per agenti è un tema già esplorato. L'angolo di questo progetto è un flusso di approvazione ispezionabile e
  misure oneste; vedi [progetti affini](docs/scope.md).

## 0.9.4 — Trust Completeness (non rilasciata)

Il working tree include hardening R4/R8/R9; non è un pacchetto rilasciato né evidenza di rilascio.
L'importazione delle revoche firmate prepara e verifica gli input prima di una sezione critica
sincrona sullo stesso handle. La migrazione legacy ora offre un'anteprima di uno snapshot
indipendente e vincola l'applicazione all'esatto digest esaminato. L'autenticazione dello stato
delle revoche legacy è distinta dalla nuova approvazione del proprietario per ogni versione
migrata: autenticare non approva i fatti. Se i timestamp legacy non bastano a stabilire l'ordine
delle revoche, l'importazione fallisce in modo prudenziale o richiede la scelta esplicita di
procedere senza verifica; non può dedurre tempi affidabili. I test locali non sostituiscono la
verifica con utenti del sistema separati, ancora richiesta prima della 1.0. Vedi
[ripristino](docs/recovery.md), [revoca firmata](docs/signed-revocation.md) e
[segnali di fiducia](docs/trust-signals.md).

## 0.9.1 — non rilasciata, in corso

La prossima tornata 0.9.1 **non è ancora rilasciata** ed è ancora nel working tree. Aggiunge segnali di fiducia
deterministici (`trust` evidence bundle e stato `contested`; `supersedes` marca provvisoriamente contestati entrambi
i fatti), revoca per sequenza legata al proprietario, verifica locale `advisory` predefinita con firma obbligatoria
quando è configurata una chiave locale (`--unsigned` solo per review/set/purge da terminale; `review --web` lo
rifiuta e Studio/`review --web` sbloccano una chiave cifrata con prompt nascosto nel terminale oppure restano in
sola lettura sicura se bloccata/senza TTY, mai non firmati), policy deprecata per la passphrase d'ambiente
(`--allow-env-passphrase`; la variabile viene rimossa dall'ambiente dei processi figli), impronte complete delle
chiavi nei segnali di fiducia e conteggio aggregato di non firmati/modalità in `doctor` e Studio Health, separato in
errori osservati, `--unsigned` volontari e legacy/ignoti/crash.

### 0.9.2 — lavoro sui confini di fiducia non rilasciato

Il working tree contiene anche lavoro 0.9.2, non un pacchetto rilasciato. Il firmatario su file sbloccato ha una durata di
sessione dedicata in `ui` e `review --web`: 10 minuti senza una firma effettiva (configurabile 1..60 con
`--session-idle-minutes`), un limite assoluto fisso di 60 minuti dallo sblocco, un'azione esplicita "Block
signing" protetta da CSRF in Studio e web review, e il rilascio del riferimento al firmatario alla chiusura del
server/SIGINT. Scadenza o blocco rendono subito la sessione in sola lettura (ogni scrittura rifiutata, anche con
chiave su file non cifrata), senza sblocco dal browser e senza riapertura automatica; serve riavviare dal
terminale. GET e polling non rinnovano la sessione del firmatario; i firmatari esterni/hardware mantengono la
presenza a ogni firma invece del timeout di sessione. Il timeout separato di 15 minuti del server web continua a
fermare il server effimero: è distinto dalla sessione del firmatario nel processo, e JavaScript non può garantire
l'azzeramento di ogni copia in memoria. Il comando locale `sign-now` attesta **una** ricevuta già committata e non
attestata con chiave locale su file sbloccata solo da prompt nascosto nel terminale: ricostruisce e mostra
contenuto esatto di proposta/versione/ricevuta, provenienza, link/witness e digest, richiede di digitare l'intero
digest, non crea nuove versioni o ricevute, rifiuta purge, cancellazioni non ricostruibili, revoche, timestamp
invalidi e race dopo gli await, e rifiuta conservativamente se una firma tardiva renderebbe il delta di sync
ordinato per seq non riproducibile su una replica. Le firme verificate con ritardo superiore a 10 minuti sono
marcate `late_attestation: true`, indizio e non prova di riapprovazione. Un ponte JS interno opt-in per il
protocollo locale `shared-memory-presence-signer-v1` è disponibile per chiamanti locali fidati
(`local/presence-signer.mjs`): `authorize(P,D)` prima di approvazione/commit di una singola proposta, `sign(R,E)`
sullo stesso processo helper dopo, una sola firma, verifica della chiave pubblica attesa prima di allegare,
timeout/cancellazione/kill e cleanup, rifiuto esplicito di batch/edit/purge o fallback a signer generico. Non ci
sono provisioning CLI, scelta eseguibile via MCP/web né attivazione hardware reale finché E2/E8 non saranno
disponibili; vedi [presence signer](docs/presence-signer.md), [segnali di fiducia](docs/trust-signals.md) e
[Studio](docs/studio.md). Note di rilascio e conteggi di verifica saranno registrati alla chiusura e revisione
della tornata.

#### Ancore locali delle chiavi

Il server MCP locale `serve` espone `trust.anchored` e `trust.trusted_anchored`
nelle letture verificate in modalità `advisory` e `strict`. Solo il comando
dell'operatore da terminale può aggiungere un'ancora; non è biometria. Un
database ripristinato richiede un nuovo ancoraggio esplicito, anche se riusa
lo stesso keystore. L'ancora non scavalca la revoca e non protegge da un
attaccante che opera con lo stesso account del sistema operativo. Vedi
[ancore locali](docs/trust-anchors.md).
Guide correlate: [ripristino cifrato di una collection](docs/encrypted-recovery.md)
e [revoca firmata](docs/signed-revocation.md).

### 0.9.3 — lavoro su Studio non rilasciato

Il working tree aggiunge a Studio locale una guida Start, la dashboard Overview, Inspector e Trust Center, accanto
a Library e Inbox. Inspector è una ricerca esplicita in sola lettura; il riepilogo Trust non verifica le firme
finché non si richiede la verifica completa. Studio non rileva le connessioni dei client e non esegue backup.
L'app macOS autonoma non installa una CLI o Node nel PATH dell'operatore; le azioni da terminale richiedono
strumenti separati. Le modifiche restano in revisione: non sono un rilascio né un audit di sicurezza indipendente;
vedi [Studio](docs/studio.it.md).

## Novità della 0.9.0

Guida ingegneristica completa, risultati registrati e limiti onesti (in inglese): [evoluzione 0.9](docs/evolution-0.9.md).

- **Registro firmato e a prova di manomissione**: firme ES256 (P-256) su una catena hash SHA-256 per collection di input JSON canonici (`prev_hash` come ultimo campo) con envelope v2 che vincola `seq`, `key_id`, `alg`, `signed_at_ms` e, per le ricevute, i metadati di provenienza della storia redatta (`prev_hash`, owner, collection, richiesta, proposta, approvazione, fatto, operazione, versione, istante di commit); eventi di purge firmati che condividono la stessa sequenza (`memory_purge_attestations`). Le firme precedenti sul solo hash o con envelope compatto non verificano e non hanno fallback automatico. Keystore locale (permessi 0600/0700, passphrase opzionale PBKDF2 + AES-256-GCM), contratto di signer pluggabile (`local/keys.mjs`), bridge esterno a comando (`local/external-signer.mjs`) e sorgente helper macOS Secure Enclave / Touch ID per lo stesso contratto, comandi `keys init|list|revoke` e `verify [--strict]`. I normali ingressi `review`, `review --web`, Studio e `purge` (CLI e Studio) firmano automaticamente quando una chiave attiva è configurata. Le letture supportano le modalità `off`, `advisory` e `strict`; `strict` copre strumenti, risorse, prompt e changes (`TAMPERED_RECORD` nasconde i record alterati o non firmati, con conteggi degli esclusi nelle liste filtrate). La registrazione di chiavi esterne è programmatica, l'helper hardware non è coperto dalla CI Node, e la protezione dalla sostituzione dell'intero database e la firma in blocco delle ricevute storiche non sono ancora implementate. Nessun audit di sicurezza esterno indipendente.
- **Memoria legata a evidenze e rilevamento della deriva**: `links` opzionali (`depends_on`, `supersedes`, `contradicts`, `scoped_to`) e `witnesses` deterministiche (`fact_version`, controlli su file/hash/JSON/sottostringa nel workspace) vincolate al digest di approvazione senza cambiare i digest legacy; le anteprime (terminale, review --web, Studio Inbox e pagina di revisione cloud) mostrano links e witnesses escapati prima del digest; valutatore sicuro del workspace; `verify-evidence`, `doctor --workspace` e `npm run eval:evidence -- --check` (9/9, precisione 1.00, richiamo 1.00).
- **Astensione calibrata**: policy opt-in senza modelli per la ricerca semantica/ibrida e `npm run eval:abstention`. Su Holdout v2 l'astensione passa da 2/5 a 4/5 con Recall@3 invariata (0.955); su Holdout v3 passa da 20/52 a 28/52 ma Recall@3 scende da 0.996 a 0.867. Il check segnala quel requisito di richiamo come fallito invece di nascondere il compromesso.
- **Letture bitemporali e context compiler**: `as_of` (`valid_at` / `recorded_at`) sugli strumenti MCP `get_fact`/`list_facts` e su `shared-memory as-of`; per `memory:read` i fatti logicamente cancellati sono assenti, mentre l'opzione owner-side `include_deleted` che richiede `memory:approve` permette di ispezionare la storia precedente alla cancellazione e non è esposta sugli strumenti MCP; chiusura transitiva di `depends_on` in `context` con manifest deterministico; telemetria d'uso solo locale (`doctor --usage`).
- **Sync firmato con verifica prima della scrittura**: endpoint Worker `/memory/sync` opt-in (`MEMORY_SYNC_ENABLED=true`) con formato `shared-memory-signed-delta-v1`; un peer replica richiede lo scope dedicato `memory:sync` più i grant per collection. Ogni firma v2, legame della catena e hash di payload o purge viene verificato prima di qualsiasi scrittura, gli eventi di purge firmati rimuovono il testo nei riceventi e richiedono `memory:purge`, la storia redatta non firmata viene rifiutata e le scritture divergenti diventano proposte `sync:conflict` in attesa invece di sovrascrivere. CLI `sync --remote ... [--direction pull|push|both] [--owner-id ID]` con token da `--token-file` o variabile d'ambiente (mai stampato; token mancante esce con codice 2).
- **Overlay a livelli e ledger di team su Git**: `layer resolve` su uno stack ordinato di collection con provenienza degli override; `.memory/ledger.jsonl` deterministico con `git export|diff|import`, dove l'import crea soltanto proposte in attesa.
- **Capacità di collection configurabile**: tabella per-collection `memory_collection_settings` (predefinita 200, fino a 10.000) applicata dal trigger del ledger e dal percorso di scrittura; il comando CLI `capacity` la mostra o la imposta, `status` mostra la capacità configurata e l'indice lessicale derivato scala con la capacità configurata invece di un tetto fisso di 201 fatti.

## Novità della 0.8.0

- **Memory Studio**: `shared-memory ui` apre un'app web locale su `127.0.0.1` con Panoramica (Overview), Library, Inbox, Health, Activity, Context e Settings (import/export inclusi). Gli assistenti propongono, approvi solo tu. Nessuna modifica allo schema, zero dipendenze a runtime, nessun Studio in cloud. [Guida](docs/studio.it.md).
- **Modalità chiara e scura**: selettore compatto `System` (predefinito), `Light` e `Dark` nell'header, salvato in un cookie di sessione `sm_studio_theme` applicato prima del primo paint, con token carta/inchiostro invertiti verificati WCAG (`--on-accent`).
- Un launcher macOS con doppio clic, `scripts/macos/Shared Memory Studio.command` (richiede Node già installato; non firmato, non impacchettato).
- Un'app macOS autonoma e un DMG (`scripts/build-macos-app.mjs`): wrapper SwiftUI + WKWebView con binario Node.js ufficiale incluso, solo firma ad hoc locale, nessun Developer ID né notarizzazione. Aggiunge un'icona template nativa nella barra menu con conteggi reali di fatti/proposte pending, azioni Open/Inbox/Health/Settings, chiusura/Cmd+W che nasconde senza uscire, riapertura da Dock/menu dopo idle, notifiche locali opt-in per nuove proposte (nessun prompt permessi automatico) e Cmd+Q che ferma solo l'helper dell'app (mai server MCP stdio indipendenti). Il wrapper nativo nasconde Done, che resta nello Studio del browser. [Guida app macOS](docs/macos-app.it.md).
- La sicurezza di sessione condivisa (`local/web-security.mjs`) ora serve anche `review --web`, che mantiene route e comportamento.
- Inter Tight e IBM Plex Mono self-hosted (licenze OFL in `licenses/`); nessuna richiesta esterna.
- Post di rilascio e poster diviso chiaro/scuro in [posts/0.8.0/linkedin-en.md nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/posts/0.8.0/linkedin-en.md), con indice in [posts/README.md nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/posts/README.md).

## Novità della 0.7.0

- **Memoria viva**, in locale e in cloud, senza modifiche allo schema e senza dipendenze a runtime. [Dettagli e limiti](docs/living-memory.md) (in inglese).
- `shared-memory doctor`: report in sola lettura su duplicati esatti o quasi, possibili conflitti, fatti scaduti, in scadenza o vecchi (indizi lessicali; non cambia nulla).
- `changes --since` e lo strumento MCP `get_memory_changes`: cambiamenti incrementali con cursori per collection; i fatti eliminati o cancellati non restituiscono mai il testo.
- Proposte intelligenti: `propose_fact` può restituire `suggestions` (duplicati, possibili conflitti). La proposta resta in attesa: approva solo il proprietario.
- `context --topic --budget` e l'argomento `budget` del prompt `memory-context`: fatti interi e testuali entro un budget stimato (caratteri/4), senza ripetizioni.
- Nuova valutazione con dati fittizi (`npm run eval:living`); le etichette congelate del retrieval non sono toccate.

## Novità della 0.6.0

- **Zero dipendenze npm a runtime** (`@cloudflare/workers-oauth-provider` spostato in `devDependencies`) e diagramma [`docs/demo.svg`](docs/demo.svg) allargato.
- **Risorse e Prompt MCP**: `memory://<collection>`, `memory://<collection>/<fact_id>`, `memory-context` e `propose-memory` (disponibili sia in locale sia in cloud).
- **Più raccolte in locale e scadenza a 7 giorni**: `--collection shared,project` (fino a 8 raccolte), scoperta automatica in `review`/`status`/`facts`/`search` e proposte locali valide per 7 giorni.
- **Nuovi comandi CLI e revisione web locale**: `set <id> <text>`, `history <id>`, modifica multi-riga con `$VISUAL`/`$EDITOR` in `review` e interfaccia locale effimera `review --web` su `127.0.0.1` (`--no-open`).
- **Ricerca semantica locale facoltativa via Ollama**: `--ollama <model>` e `reindex` (vettori su SQLite + ripiego automatico su BM25 quando Ollama non è attivo).

## Novità della 0.5.0

Modalità locale (`bin/shared-memory.mjs`): file SQLite, server MCP su stdio, revisione da terminale. Comandi `config`,
`instructions`, `import`, `export --format markdown`, `status`, `review --all`. `npm run init` per la configurazione
cloud. Vedi il [changelog](CHANGELOG.md).

Le guide, il prompt, gli esempi e l’interfaccia di revisione sono in inglese.
Le fixture semantiche italiane restano abbinate ai loro embedding precalcolati.

La 0.3.0 aggiunge scadenza bearer a 30 giorni, sessioni di revisione da 12 ore,
consenso OAuth con permessi minimi, controllo preventivo della configurazione,
backup D1 cifrati e un confronto ripetibile delle ricerche. I backup periodici
richiedono una pianificazione scelta dall’operatore. Il confronto usa dati
inventati e non dimostra un vantaggio sul corpus personale.
Vedi [backup](docs/backup.md), [ricerca](docs/retrieval-evaluation.md) e
[aggiornamento dalla 0.2.x](docs/deployment.md#upgrading-02x-to-030).

## Novità della v2

- **Ricerca ibrida misurata.** Ricerca per ID esatto, BM25 per parole,
  embedding e un ibrido dei tre rispondono alle stesse 54 domande inventate.
  La [tabella dei risultati](#valutazione-della-ricerca-v2) è generata da
  `npm run eval` e la CI fallisce se non corrisponde più al codice.
- **ID dentro le domande.** "Cosa dice decision.002?" trova direttamente
  `decision.002`. La nuova modalità `exact` usa solo gli ID e non chiama
  nessun modello.
- **Un ripiego dichiarato.** Senza embedding, la ricerca ibrida risponde con
  ID esatti e BM25 e lo dichiara (`degraded: true`). La valutazione misura
  questa modalità e fallisce se una risposta di ripiego non è segnalata.
- **Test di prompt injection.** Un "fatto" proposto che contiene istruzioni
  resta una proposta in attesa. MCP non ha strumenti di approvazione, i campi
  falsificati vengono rifiutati, il proprietario approva un digest esatto e il
  testo approvato torna come dato.
- **Test del flusso di approvazione.** Proposta, approvazione, rifiuto,
  correzione con storico, conflitto di versione, scadenza e cancellazione,
  dall'inizio alla fine attraverso MCP JSON-RPC.
- **Due modelli di embedding a confronto.** BGE-M3, il modello del deploy
  cloud, gira in locale dalla sua esportazione ONNX ufficiale; un MiniLM
  multilingue più piccolo mostra quanto conta la scelta del modello. I vettori
  sono inclusi nel repository, quindi la valutazione non richiede modelli né
  account. [Un comando nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/evals/retrieval/embed-workers-ai.mjs) aggiunge BGE-M3
  servito da Workers AI nel tuo account Cloudflare.

Guida, prompt riusabile e tre esempi eseguibili restano invariati.

## Parti da qui

| Se vuoi… | Apri |
| --- | --- |
| Usarla con i tuoi assistenti, sul tuo computer, in due minuti | [Provalo in due minuti](#provalo-in-due-minuti) e [modalità locale](docs/local.md) |
| Capire il risultato senza installare nulla | [I tre esempi nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/examples/README.md) e [l'output registrato nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/examples/sample-output.json) |
| Vederli funzionare sul tuo computer | [Riproduzione passo per passo nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/REPRODUCE.md) |
| Farti accompagnare da un assistente di programmazione | [Prompt da copiare nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/PROMPT.md) |
| Preparare una tua istanza cloud | [Installazione](docs/deployment.md) e [costi](docs/costs.md) |
| Confrontare le modalità di ricerca | [Valutazione della ricerca](#valutazione-della-ricerca-v2) e [metodo](docs/retrieval-evaluation.md) |
| Leggere il funzionamento interno | [Architettura](docs/architecture.md), [client MCP](docs/clients.md) e [verifiche](docs/verification.md) |

## Il problema, con un esempio

Immagina di aver confermato con un assistente una preferenza o una decisione di
progetto. Vuoi che un secondo assistente recuperi lo stesso dato, sappia da dove
arriva e riconosca una correzione successiva.

Nell'esempio inventato del repository il client A propone una preferenza del
progetto Aurora. Il proprietario la approva. Il client B può allora leggere:

```json
{
  "read_by_client_b": "In the fictional Aurora project, I prefer training in the morning.",
  "version": 1,
  "source": "fictional walkthrough"
}
```

La memoria è conservata dal servizio comune. I client devono essere configurati
per usarlo: non vengono importate automaticamente le chat e non si sincronizzano
le memorie native di qualunque applicazione.

## Perché questa ricetta

| Componente | Cosa fa | Perché l'ho scelto per questo caso |
| --- | --- | --- |
| Cloudflare Workers | Riceve le richieste MCP e serve la pagina di revisione | Il servizio di memoria non richiede una VM o un computer personale sempre acceso |
| D1 | Conserva testi dei fatti, fonti, versioni, approvazioni e lavori da completare | Mantiene lo stato persistente in un database interrogabile e separato dalle chat |
| MCP | Offre strumenti come proporre, leggere e cercare un fatto | Più client compatibili possono usare lo stesso contratto |
| Revisione del proprietario | Decide quali proposte diventano memoria | Una proposta del modello rimane distinguibile da una decisione confermata |
| Ricerca lessicale | Trova per parole e identificativi | Permette di iniziare con Workers e D1, senza inferenza per la ricerca |
| Workers AI, facoltativo | Calcola gli embedding, le rappresentazioni numeriche dei testi | Aggiunge la trasformazione necessaria alla ricerca per significato |
| Vectorize, facoltativo | Conserva i vettori e trova quelli semanticamente vicini alla domanda | Offre l'indice di ricerca semantica, ricostruibile dai fatti in D1 |

**In pratica: testi e stato in D1, vettori in Vectorize.** Il Worker coordina le
operazioni; Workers AI calcola gli embedding quando la ricerca semantica è
attivata. I risultati vengono poi verificati contro la versione corrente in D1.
La configurazione di base usa D1 e ricerca lessicale, senza indice vettoriale.

Il modello cloud BGE-M3 produce vettori da **1.024 componenti**; la demo locale
usa invece vettori MiniLM precalcolati da **384 componenti**. Sono modelli e
indici distinti, come descritto nell'[architettura](docs/architecture.md).
La [valutazione v2](#valutazione-della-ricerca-v2) li misura entrambi sulle stesse domande.

Ogni persona installa la propria istanza nel proprio account e ne può adattare
il codice. L'account, il database e gli accessi sono gestiti da chi la usa;
Cloudflare fornisce l'infrastruttura e tratta i dati del servizio.

Il piano gratuito offre risorse utili per iniziare, con quote finite. La misura
dei consumi della propria istanza è parte della verifica: richieste, CPU,
database e inferenza hanno limiti diversi. Ho raccolto i riferimenti e il loro
perimetro nella [pagina sui costi](docs/costs.md). L'assistente che produce le
risposte continua ad avere i propri requisiti e gli eventuali propri costi.

## Come si muove un'informazione

```mermaid
flowchart LR
  A[Assistente A] -->|Propone un fatto| W[Worker MCP]
  U[Proprietario] -->|Revisiona nel browser| W
  W -->|Salva versione e fonte| D[(D1)]
  B[Assistente B] -->|Legge o cerca| W
  D --> W
  D -->|Lavoro di indicizzazione| I[Vectorize: indice vettoriale facoltativo]
  I -->|Candidati da verificare in D1| W
```

Un fatto contiene testo, fonte, data di osservazione, validità e versione.
Quando un client propone una modifica indica la versione da cui parte. Il
proprietario revisiona il contenuto; il salvataggio aggiorna registro, ricevuta
e lavoro di indicizzazione nella stessa transazione.

Un'altra applicazione può leggere quel fatto usando i propri permessi. Una
ricerca può aiutare a trovarlo, ma il testo restituito viene verificato contro
la versione corrente del database.

## Esegui le demo e i test

Servono **Node 22.22.x** e npm. Non servono account Cloudflare, chiavi API o dati
personali per la demo. L'API SQLite di questa versione Node emette un avviso
sperimentale: è previsto.

Da una copia locale del repository:

```sh
npm ci --ignore-scripts
npm run demo:scenarios
```

Il primo comando scarica le dipendenze fissate nel lockfile. La demo usa poi
SQLite in memoria, due client dell'SDK MCP e un revisore simulato. Non apre porte
e non chiama servizi remoti. Ogni caso parte da un database nuovo e contiene
asserzioni che controllano l'esito.

Per un singolo caso o un output JSON:

```sh
npm run demo:scenarios -- --case 1
npm run demo:scenarios -- --case 2
npm run demo:scenarios -- --case 3
npm run demo:scenarios -- --json
```

### 1. Una preferenza passa da un client all'altro

Prima dell'approvazione il client B vede zero fatti correnti. Dopo la conferma
simulata, legge la stessa preferenza proposta da A, con fonte e versione 1.
Questo è il comportamento di base che volevo rendere riutilizzabile.

### 2. Una decisione viene corretta

Due client lavorano sulla versione 1 di una scadenza. Il primo salva la versione
2; il tentativo del secondo, rimasto sulla vecchia versione, riceve
`VERSION_CONFLICT`. La lettura corrente mostra la decisione aggiornata e la
vecchia rimane consultabile come storica.

### 3. Gli embedding non rispondono

Il fatto risulta `stored` mentre l'indice è `pending`. La lettura per ID rimane
disponibile; la ricerca ibrida usa il canale lessicale e dichiara la degradazione.
Al ripristino del componente simulato, il job indicizza il fatto senza duplicare
la scrittura.

La demo usa vettori MiniLM **precalcolati** su testi inventati e un indice locale
di prova. Non esegue inferenza dal vivo e non misura la qualità generale della
ricerca. I dettagli e i risultati attesi sono negli [esempi nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/examples/README.md).

## Valutazione della ricerca (v2)

```sh
npm run eval
```

Il comando crea un database in memoria e fa passare 45 fatti inventati dal
percorso normale: proposta, approvazione del proprietario, salvataggio. Aggiunge
quattro fatti che non devono mai tornare: uno cancellato, uno non ancora valido,
uno scaduto e uno di un altro proprietario. Poi pone 54 domande etichettate in
sette gruppi: ID da soli, ID dentro una domanda, parole chiave, parafrasi,
domande in italiano su fatti in inglese, fatti corretti e domande senza risposta.

Le etichette sono state salvate prima della prima esecuzione. La metà di sviluppo
delle domande sceglie la soglia di similarità; la metà di verifica (holdout) viene
solo misurata. Tutto gira offline da vettori inclusi nel repository, senza modelli
né rete. Le tabelle qui sotto, in inglese come l'output dello script, sono
scritte da `npm run eval -- --write`; `npm run eval -- --check` in CI fallisce
se non corrispondono a una nuova esecuzione.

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

**Come leggerla.** Ogni canale sbaglia a modo suo. BM25 ha bisogno di parole in
comune: perde parafrasi e altre lingue. La ricerca per ID risponde solo agli ID.
Il modello di embedding conta più della fusione: MiniLM perde gli ID nudi e molte
parafrasi, mentre BGE-M3 da solo trova già la maggior parte delle risposte.
L'ibrida tiene ciò che trova ciascun canale e porta più spesso il fatto giusto in
prima posizione. Il costo: si astiene meno sulle domande senza risposta, perché
restituisce l'unione dei candidati, e con BGE-M3 si astiene ancora meno. I
candidati non sono risposte: il client deve comunque leggere il fatto con
`get_fact` e verificarlo.

**Limiti.** Il corpus è piccolo e inventato, e lo stesso autore ha scritto fatti,
domande ed etichette. Mostra come si comporta questo codice su questo corpus; non
è un benchmark generale. Qui BGE-M3 gira dall'esportazione ONNX ufficiale su CPU;
Workers AI serve lo stesso modello, ma i numeri possono differire di poco, e la
soglia di similarità di un deploy va scelta sui suoi dati. La [pagina del metodo](docs/retrieval-evaluation.md)
descrive anche il runner v1 più piccolo (`npm run evaluate:retrieval`), che accetta
un dataset etichettato scelto da te.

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

## Il prompt per riprodurlo e adattarlo

[PROMPT.md nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/PROMPT.md) contiene un blocco da incollare in un assistente di
programmazione dopo aver aperto il repository. Gli chiede di:

1. Leggere il codice e spiegare il percorso dell'informazione.
2. Riprodurre la demo e riportare gli esiti effettivi.
3. Verificare la compatibilità dei client che vuoi collegare.
4. Preparare una configurazione per il tuo account, mantenendo i controlli.

Il prompt lavora sulla versione presente dei sorgenti. Così le modifiche possono
essere confrontate e i risultati verificati dagli stessi esempi. La procedura
completa è in [REPRODUCE.md nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/REPRODUCE.md).

## Una scelta che vale la pena discutere

**Salvare il fatto e indicizzarlo sono due responsabilità distinte.** È una delle
scelte centrali del progetto: dopo un salvataggio riuscito, un guasto del modello
di embedding deve lasciare il dato leggibile e il lavoro di ricerca recuperabile.

Per questo il database conserva anche un job durevole. Il costo è dover gestire
retry, versioni dell'indice e richieste ripetute. L'esempio 3 rende visibile questo
compromesso. L'[architettura](docs/architecture.md) spiega transazioni, ricevute,
lease e controlli dei risultati per chi vuole approfondire.

## Dal computer al proprio account Cloudflare

Il [template](config/wrangler.example.json) è disattivato e contiene identificativi
di esempio. La [guida](docs/deployment.md) spiega come preparare un database nuovo,
un indirizzo HTTPS e il login GitHub per la revisione. Per una prova personale è
possibile usare il nome host Workers; un dominio acquistato è facoltativo.

L'endpoint `/memory/mcp` accetta **bearer revocabili** e **OAuth facoltativo**
per i connector remoti: discovery, identità pubblicata (CIMD), registrazione
dinamica, PKCE e refresh. I primi client previsti sono Claude, ChatGPT e OpenCode.
Il proprietario sceglie collection e permessi; collegare un'app non approva
automaticamente i fatti che proporrà. Vedi [client](docs/clients.md) e
[configurazione OAuth](docs/oauth.md).

**Testato con OpenCode e ChatGPT. Test con Claude da fare.**
Le [verifiche](docs/verification.md) e il
[resoconto ChatGPT](docs/chatgpt-rehearsal.md) documentano flussi osservati ed evidenze.

Gli strumenti esposti sono `propose_fact`, `put_fact`, `delete_fact`, `get_fact`,
`list_facts`, `get_memory_changes` e `search_facts` (modalità `hybrid`, `lexical`, `semantic` ed `exact`). Il [contratto dei client](docs/clients.md) descrive
trasporto, conferme e permessi. La ricerca semantica e il suo cron si attivano
esplicitamente dopo aver valutato bisogno, trattamento dei dati e consumi.

## Stato delle prove e limiti

Il repository comprende test nativi SQLite, prove nel runtime workerd/D1 locale,
una demo con due client SDK e i tre scenari descritti qui. Puoi ripeterli con:

```sh
npm test
npm run test:workerd
npm run demo
npm run demo:scenarios
npm run eval -- --check
npm run build
npm run check
npm run check:release-local
```

`npm run check:release-local` esegue dieci controlli locali e stampa un report JSON; non installa, pubblica né esegue il deploy.

Le prove workerd aprono soltanto porte loopback temporanee e includono un riavvio.
Identità GitHub e backend vettoriale restano simulati. `build` usa `--dry-run`;
`check` controlla fixture, schema, link e separazione dei moduli pubblici.
Gli esiti osservati sono nelle [verifiche](docs/verification.md).

Il [workflow Verify](https://github.com/maizitto/shared-memory-mcp/actions/workflows/ci.yml)
esegue su Ubuntu con Node 22.22.2: test nativi e workerd, demo SDK,
tre scenari, confronto della ricerca v1, controllo delle valutazioni v2 e della memoria viva, build
dry-run e controlli del pacchetto. La CI su Ubuntu è stata osservata l'ultima volta con esito positivo per
la 0.7.0 e non è ancora stata osservata per la 0.9.0. Le [verifiche](docs/verification.md) riportano i
conteggi osservati in locale e distinguono risultati osservati, prove cloud e collaudi nelle app.

Il perimetro iniziale è un proprietario con i propri client, fino a 200 ID di
fatti non cancellati per collection per impostazione predefinita (configurabile fino a 10.000) e 8.000 unità UTF-16 per testo. Le letture e
ricerche sono limitate. Un risultato di ricerca vuoto non dimostra l'assenza di
un fatto. Capacità cloud a pieno carico e costi a regime restano da qualificare.

I dati sono leggibili dal servizio; non c'è cifratura end-to-end. I contenuti
letti da un'app AI possono arrivare al suo fornitore di modelli. Sono disponibili
versioni, cancellazione, purge ed export; il [recupero offline](docs/recovery.md)
copre una collection e il suo lavoro di ricostruzione, con limiti espliciti.
Aggiornamento e rollback locali sono descritti nella
[checklist per l'operatore](docs/backup.md#upgrading-and-rolling-back-a-local-installation).
Un fatto approvato può comunque portare prompt injection in un'app che lo legge.
I test mostrano che il server non esegue mai il testo salvato e che solo il
proprietario approva; non possono impedire a un'app di seguire istruzioni lette.
Per le altre separazioni di fiducia vedi [SECURITY.md nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/SECURITY.md).

## Riferimenti e contributi

Esistono approcci vicini, tra cui
[Second Brain su Cloudflare](https://github.com/rahilp/second-brain-cloudflare),
[Open Brain on Cloudflare](https://github.com/aspitz/open-brain-cf),
[MemHeaven](https://github.com/nazar256/memheaven) e
[MCP Memory Service](https://github.com/doobidoo/mcp-memory-service).
La sezione [scope](docs/scope.md) contestualizza il progetto e le prove precedenti.

Il repository conserva
[provenienza dell'estrazione](docs/extraction.json), [riferimenti di terze parti](THIRD_PARTY.md)
e [licenza Apache-2.0](LICENSE). Il codice applicativo dei progetti citati non è
incluso in questa distribuzione.

Mi interessa confrontarmi su tre aspetti: quanto è chiaro il setup, quando serve
una memoria comune tra strumenti e quali informazioni vale davvero la pena
conservare. Se provi la procedura, un esempio riproducibile o un passaggio che
non si capisce sono contributi utili. Le indicazioni per proporre modifiche sono
in [CONTRIBUTING.md nel repository](https://github.com/maizitto/shared-memory-mcp/blob/HEAD/CONTRIBUTING.md).
