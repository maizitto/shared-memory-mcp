# Memory Studio (0.8.0)

Memory Studio è un'app web locale per chi possiede un file SQLite di shared-memory. Gli assistenti propongono fatti; li approvi solo tu. Non cambia lo schema, non aggiunge dipendenze a runtime e non esiste in cloud: legge e scrive lo stesso file locale della CLI. [English](studio.md).

## Avvio

```sh
shared-memory ui [--collection shared,project] [--db percorso] [--ollama modello] [--no-open]
```

Richiede un terminale interattivo, ascolta su `127.0.0.1` con una porta casuale, stampa un link monouso e lo apre nel browser (`--no-open` per non aprirlo). Su macOS puoi fare doppio clic su `scripts/macos/Shared Memory Studio.command`: serve Node 22.16+ (o 23.11+/24+) già installato, parte dal percorso del repository e apre Terminale. Non è firmato né impacchettato come app. Chiudi con "Done (close server)" o Ctrl+C; il server si ferma anche dopo 15 minuti di inattività.

Un'app SwiftUI + WKWebView autonoma e un DMG (Node.js ufficiale incluso, firma ad hoc locale, nessun Homebrew a runtime, elemento nativo nella barra menu con conteggi e sezioni, finestra che si nasconde alla chiusura) si costruiscono in locale con `node scripts/build-macos-app.mjs`; vedi la [guida app macOS](macos-app.it.md). Il wrapper nativo nasconde il pulsante del browser "Done (close server)"; `shared-memory ui` e `review --web` lo mantengono.

Per una prova manuale su un database fittizio usa-e-getta, vedi la [guida smoke](studio-smoke-test.md).

## Sezioni

| Sezione | Cosa fa |
| --- | --- |
| Overview (Panoramica) | Conteggi, collection, file del database, riepilogo Health, scorciatoie. |
| Library | Cerca e filtra i fatti, leggi dettaglio e storia, crea, modifica (con controllo versione), elimina e cancella definitivamente (anteprima, poi conferma). |
| Inbox | Proposte in attesa con digest e suggerimenti consultivi; approva (legato al digest esatto), modifica e approva, rifiuta, approva tutte in una collection. I conflitti mostrano una pagina 409, mai una sovrascrittura silenziosa. |
| Health | Il report `doctor` della 0.7: duplicati, possibili conflitti, scaduti, in scadenza, non ancora validi, vecchi. Sola lettura; indizi lessicali. |
| Activity | Il feed `changes` della 0.7 con baseline, cursori, diff per riga e tombstone senza testo. È un feed di cambiamenti, non un registro di audit, e non sopravvive a un restore. |
| Context | Ciò che un assistente riceverebbe per argomento e budget: fatti interi e testuali, token stimati (caratteri ÷ 4), pulsante copia. |
| Settings | Collection, configurazione client e istruzioni in sola lettura, verifica e reindex Ollama opzionali, Import/Export. |

L'import trasforma elenchi o sezioni Markdown in proposte in attesa dopo un'anteprima; importare non approva nulla. L'export scarica JSON (storia completa, comprese versioni di fatti eliminati e record di cancellazione) o Markdown (fatti correnti). In Studio non esiste il restore.

## Modello di sicurezza

- Solo loopback; si controlla l'header Host, su porta casuale. Il link `/open/<token>` funziona una volta e imposta un cookie di sessione `HttpOnly`, `SameSite=Strict`.
- Ogni POST richiede l'header `Origin` della stessa origine e un token CSRF; si accetta solo `application/x-www-form-urlencoded` (256 KiB, import 1 MiB).
- Content-Security-Policy `default-src 'none'` con `'self'` per script, stili, font, immagini e connect; niente script o stili inline, richieste esterne o frame.
- Testi salvati, proposte e file importati sono mostrati come dati: l'HTML è escapato, mai eseguito, e nulla in essi viene obbedito.
- Studio usa lo stesso registro (proposta, approvazione con digest, ricevuta) con il principal del proprietario; il confine di fiducia è lo stesso di `review`: chi può usare un terminale come te può usarlo. I font (Inter Tight, IBM Plex Mono) sono serviti dal pacchetto con licenza SIL OFL (`licenses/`).
- Quando è configurata una chiave di firma locale, le scritture richiedono una firma. Con una chiave cifrata, `shared-memory ui` chiede la passphrase con prompt nascosto nel terminale di avvio; il firmatario resta in memoria per la sessione e la passphrase non viene mai inviata al browser, via HTTP, argv, log o disco. Se il prompt viene annullato o la chiave è bloccata/revocata, Studio resta disponibile per la lettura sicura con un avviso "Read-only session" e rifiuta ogni modifica prima di mutare nulla, senza mai ripiegare su scritture non firmate. Ogni scrittura ricontrolla la revoca. L'helper nativo macOS non ha TTY, quindi con una chiave cifrata parte in sola lettura sicura con quell'avviso. In Studio non esiste un'opzione unsigned e `review --web --unsigned` viene rifiutato.
- Ollama è opzionale e spento di default. La verifica legge solo l'elenco dei modelli; il reindex invia il testo dei fatti all'host configurato. Gli host remoti richiedono `--allow-remote-ollama`.

## Tastiera e layout

Skip link, focus visibile, controlli etichettati e messaggi di stato live. Scorciatoie (ignorate mentre scrivi o con modificatori; nessuna distruttiva): `g` poi `o l i h a c s` per spostarsi, `/` per cercare, `?` per l'aiuto, Esc per chiuderlo. Il layout funziona a 375 px.

## Tema e comportamento dell'header

- Il selettore compatto nell'header offre **System** (predefinito), **Light** e **Dark**. System segue `prefers-color-scheme` in tempo reale; le scelte esplicite lo sovrascrivono.
- La scelta è salvata in un piccolo cookie di sessione non sensibile `sm_studio_theme` e renderizzata dal server su `<html data-theme="…">`, così i token giusti si applicano prima del primo paint senza script o stili inline. Nella WKWebView non persistente dell'app macOS lo stesso cookie vive in memoria e resta durante la navigazione della sessione.
- La modalità scura inverte i token carta/inchiostro, mantiene un unico accento arancione e usa sempre testo nero su arancio (`--on-accent`). Tutti i componenti, form, stati e il dialogo scorciatoie usano gli stessi token; le coppie chiare e scure sono verificate per contrasto WCAG in `test/memory/studio-assets.test.mjs`.
- I controlli dell'header usano un selettore compatto a larghezza fissa e non si selezionano con clic ripetuti. Gli asset statici sono in cache per la sessione (`private, max-age=3600`) così la navigazione non riscarica i font e non fa saltare l'header; l'HTML resta `no-store`. `?`/Shortcuts ripetuti aprono un solo dialogo e una seconda attivazione rapida di "Done (close server)" non invia un secondo POST mentre il server si sta chiudendo. Il wrapper macOS nativo omette quel pulsante; Studio nel browser e `review --web` lo mantengono.
- Il selettore entra a 375 px senza overflow orizzontale e il cambio tema non sposta né ridimensiona l'header a 375 px o 1280 px.

## Evidenze e limiti

Evidenza: SQLite nativo su macOS (arm64, Node 22.22.2), 15 dicembre 2026, solo dati fittizi:

- `npm test`: 355 test passano, inclusi test end-to-end HTTP black-box su un vero server effimero (`fetch` di Node), test di chiusura keep-alive con socket pooled simile a un browser, verifiche di uscita del processo figlio per Studio e `review --web` (client HTTP Node, non un browser completo) e i test dell'entrypoint macOS su wrapper nativo/stato/riavvio sessione/MCP indipendente.
- Verifica manuale in Chrome headless 159 su macOS con una copia temporanea del database fittizio: tutte le pagine a 1280 px e 375 px in Light e Dark senza overflow orizzontale, controlli di almeno 44 px, tre font caricati, ordine di tabulazione, scorciatoie e copia negli appunti funzionanti, reduced motion rispettato, e il POST reale del form "Done (close server)" che restituisce la pagina di conferma completa prima dell'uscita del processo. La stessa prova ha verificato cambio System/Light/Dark (anche con emulazione `prefers-color-scheme`), persistenza prima del paint attraverso la navigazione, stabilità del selettore, clic rapidi su tab attive e consecutive, attivazioni ripetute di Shortcuts/Done, nessun errore console/CSP e riuso degli asset in cache dopo il primo caricamento.
- Harness WKWebView e lifecycle nativo reali (`scripts/macos/verify-studio-app.mjs`, compilati dalle sorgenti dell'app contro il payload del DMG montato): cambio tema scuro persistito attraverso la navigazione nello store non persistente, `underPageBackgroundColor` allineato al colore carta scuro e sequenza rapida di navigazione conclusa sulla tab attiva corretta senza errori di cancellazione segnalati. L'harness copre approvazione, anteprima/conferma import, appunti, download JSON/Markdown, rimozione di Done nel wrapper nativo e uscita controllata del processo figlio; il "Done" del browser resta coperto dai test Node. Conteggi/menu della barra menu, finestra unica nascondi/riapri, opt-in/deduplicazione notifiche (client finto, nessun prompt di sistema), riavvio sessione dopo idle e server MCP stdio indipendente dopo il quit reale dell'app sono coperti da `verify-studio-app.mjs` e `test/memory/macos-app.test.mjs`; vedi [app macOS](macos-app.it.md).
- Non provati: Safari e Firefox, screen reader, Windows, Node 24, CI Ubuntu per la 0.8.0, il launcher macOS via doppio clic nel Finder (solo la logica dello script), deploy cloud, Ollama reale (solo embedding simulati).
- Doctor, suggerimenti e stima dei token sono indizi lessicali, non un benchmark di qualità.
