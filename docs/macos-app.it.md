# App macOS Memory Studio

Versione pubblicata: [1.0.1](https://github.com/maizitto/shared-memory-mcp/releases/tag/v1.0.1).

`scripts/build-macos-app.mjs` impacchetta Memory Studio come applicazione macOS SwiftUI + `WKWebView` autonoma e
come DMG con trascinamento su Applications. La build è per l'architettura host, include il binario Node.js ufficiale
necessario e non richiede Homebrew né Node di sistema a runtime. L'app è firmata solo ad hoc in locale: nessun
Developer ID, nessuna notarizzazione. [English](macos-app.md).

L'app aggiunge alla stessa UI Studio su loopback un elemento nativo nella barra menu di macOS e un menu nativo: icona
template derivata dal simbolo di Memory Studio, conteggi reali dal ledger di fatti e proposte in attesa, Open Memory
Studio, Review proposals (Inbox), Memory health, Settings, notifiche locali solo su opt-in esplicito per nuove proposte
e Quit. Il pulsante rosso e Cmd+W nascondono l'unica finestra senza terminare l'app; l'icona nel Dock o il menu la
riaprono, anche dopo la chiusura della sessione HTTP per inattività. Il pulsante del browser "Done (close server)" è
rimosso solo nel wrapper nativo e resta in `shared-memory ui` e `review --web`.

## Build e verifica

Esegui i comandi di build e verifica dalla radice di un checkout del sorgente:
l'archivio npm e l'app autonoma non includono gli script di build. L'app include
Node per la propria UI, ma non installa il comando `shared-memory` nel PATH.
I comandi da terminale mostrati in Studio richiedono una CLI locale disponibile
separatamente oppure, per gli script di recovery cifrato, un checkout o un
pacchetto npm estratto con Node disponibile separatamente. Gli script operatore
D1 richiedono il checkout del sorgente.

Requisiti sulla macchina di build:

- macOS 13 o successivo con Xcode Command Line Tools (`swiftc`, `swift`, `iconutil`, `codesign`, `hdiutil`, `lipo`,
  `otool`, `ditto`, `tar`) e Node 22.16+ (23.11+ o 24+) per gli script del repository. Nulla viene installato
  globalmente e non si usa `sudo`.
- Rete alla prima build per scaricare l'archivio ufficiale di Node.js da `nodejs.org`. L'archivio è in cache sotto
  `.artifacts/macos-toolchain/` e il suo SHA-256 è verificato contro il valore fissato nello script.

```sh
node scripts/build-macos-app.mjs
node scripts/macos/verify-studio-app.mjs
```

Output, tutti nella directory `.artifacts/` ignorata da git:

- `.artifacts/Memory Studio.app`
- `.artifacts/Memory-Studio-<version>-<arch>.dmg` e il file `.sha256` affiancato
- `.artifacts/Memory-Studio-<version>-<arch>.build.json`

Lo script di build scarica/estrae solo `bin/node` e `LICENSE` ufficiali, verifica il checksum fissato dell'archivio,
l'architettura del binario (`lipo -archs`) e che `otool -L` elenchi solo librerie `/System/` e `/usr/lib/`, esegue i
controlli su versione Node e `node:sqlite`, compila wrapper Swift (incluso UserNotifications) e icona, controlla il
bundle contro una allowlist esplicita, firma l'app ad hoc in locale, crea il DMG compresso, esegue `hdiutil verify`,
monta il DMG in sola lettura, ispeziona app e symlink `/Applications` e lo smonta. Nessun test, fixture,
documentazione, metadato di repository, database o credenziale viene copiato nel bundle.

L'app usa `codesign --force --sign - --timestamp=none` (ad hoc locale). Il binario Node ufficiale mantiene la firma
Developer ID ufficiale nel bundle quando presente; se non disponibile la build ripiega sulla firma ad hoc per la copia
di Node e lo riporta nel JSON di build. In nessun caso l'app viene notarizzata.

## Installazione e avvio

Apri il DMG, trascina `Memory Studio.app` su `Applications` e avviala. Se il DMG è costruito in locale non ha attributi
di quarantena e si apre normalmente. Una copia scaricata dal browser è soggetta a Gatekeeper perché non firmata
Developer ID né notarizzata: è un limite intenzionale di questa build locale, non un canale di pubblicazione.

L'app usa lo stesso percorso SQLite predefinito della CLI (`defaultDatabasePath()`: `~/.shared-memory-mcp/memory.db`,
oppure `SHARED_MEMORY_DB` / `SHARED_MEMORY_HOME` se presenti nell'ambiente dell'app). Le collection vengono scoperte
come in `shared-memory ui`. Ollama segue le variabili d'ambiente della CLI (`SHARED_MEMORY_OLLAMA_MODEL`,
`SHARED_MEMORY_OLLAMA_HOST`); gli host remoti restano rifiutati perché l'app non espone `--allow-remote-ollama`. Le app
avviate dal Finder non ereditano le variabili esportate nella shell, salvo configurazione separata.

### Barra menu e finestra

- L'elemento nella barra menu mostra un'icona template monocromatica originale (tre barre sovrapposte e il puntino
  dell'icona app, senza arancione nel template; macOS la adatta a barre menu chiare e scure) con etichetta di
  accessibilità e tooltip "Memory Studio".
- Il menu nativo mostra conteggi reali dal ledger locale (`Facts: N · Pending proposals: M`), poi **Open Memory
  Studio**, **Review proposals (Inbox)**, **Memory health**, **Settings**, l'opt-in esplicito **Notify Me About New
  Proposals** e **Quit**.
- **Open Memory Studio** mostra l'unica finestra. Review proposals, Memory health e Settings la mostrano su `/inbox`,
  `/health` e `/settings`; se la sessione HTTP di Studio è terminata per inattività, l'helper avvia una sessione nuova
  prima di caricare la route.
- Il pulsante rosso e Cmd+W nascondono la finestra (`orderOut`) senza terminare l'app né l'helper. Chiudere l'ultima
  finestra non chiude l'app. Cmd+W è collegato sia nel menu principale sia come key equivalent della finestra. L'icona
  nel Dock riapre la stessa istanza di finestra; non vengono create finestre duplicate.
- **Quit** e Cmd+Q terminano l'app e solo il proprio helper incluso nel bundle. `applicationWillTerminate` chiude la
  pipe privata, poi invia `SIGTERM` e, dopo attese limitate, `SIGKILL` a quel PID figlio. Non uccide per nome e non
  tocca server MCP stdio indipendenti, altre app o processi estranei.

Modalità browser e CLI invariate:

- `shared-memory ui` esegue ancora `bin/shared-memory.mjs ui` e richiede ancora un terminale interattivo; mantiene il
  pulsante "Done (close server)".
- `shared-memory review --web` e la review da terminale sono invariate e mantengono il loro controllo "Done".
- L'app impacchettata non sostituisce la CLI: avvia l'entrypoint privato del bundle e non passa da alcuna shell.
  `Done` viene omesso solo quando quell'entrypoint privato avvia Studio con l'opzione native-wrapper; la route `/close`
  resta protetta dagli stessi controlli di sessione, Origin e CSRF per test e chiusura programmatica.

### Override database solo per test

Solo per la verifica automatica l'app accetta `--test-db <path>`. Viene rifiutato salvo che il percorso risolva a un
file regolare `fictional-*.db` nella directory temporanea dell'utente (niente symlink, niente percorsi arbitrari,
nessuna opzione `--db`). L'avvio normale usa il database predefinito della CLI. I test non leggono né scrivono il
database personale.

## Design runtime e sicurezza

- L'app avvia `Contents/Resources/node/bin/node` con `Process` e l'entrypoint privato
  `Contents/Resources/app/scripts/macos/studio-entrypoint.mjs`. Nessuna shell, nessun Terminale, nessuna ricerca nel
  PATH.
- Un solo processo helper possiede il ledger SQLite locale per l'intera vita dell'app. L'entrypoint riusa
  `startStudioServer()` con `openBrowser: false`, callback di log vuota e l'opzione native-wrapper. Il link monouso
  `/open/<token>` viene scritto una volta per sessione come riga JSON sulla pipe privata di stdout. Non finisce mai in
  argv, ambiente, stderr, file temporanei o database. L'app valida rigorosamente ogni handshake: `http`, host
  `127.0.0.1`, porta effimera, niente credenziali/query/fragment, forma del token e prefisso esatto dell'origine.
- La pipe privata trasporta anche piccoli messaggi di controllo per riga: l'app chiede `status` e l'helper risponde con
  `facts`, `pending` reali e chiavi opache delle proposte pending derivate con SHA-256 (nessun testo di fatti, fonte, ID
  grezzo di proposta o token); quando la sessione HTTP è terminata, l'app può chiedere `start` e riceve un nuovo
  handshake con una nuova porta effimera/token monouso. Il timer di stato ogni 30 secondi (con tolleranza), l'apertura
  del menu, l'attivazione dell'app e la navigazione leggono il ledger già aperto attraverso questa pipe. Non fanno
  richieste HTTP, quindi non prolungano artificialmente il timeout di inattività di 15 minuti del server Studio, e non
  avviano alcun server MCP stdio solo per i conteggi.
- `WKWebView` usa `WKWebsiteDataStore.nonPersistent()`. La policy di navigazione consente solo l'origine e la porta
  loopback esatte; schemi/host esterni, URL file e popup (`targetFrame == nil`) vengono annullati. La policy di risposta
  affida a `WKDownload` le risposte con `Content-Disposition: attachment`; la destinazione si sceglie con `NSSavePanel`.
  Gli input file usano `NSOpenPanel`; la copia negli appunti usa il pulsante già presente in Studio
  (`navigator.clipboard` con fallback di selezione). Restano invariati token monouso, cookie `HttpOnly`
  `SameSite=Strict`, controlli Host/Origin/CSRF, CSP rigorosa, approvazione legata al digest, controllo versione e
  timeout di inattività di 15 minuti.
- Quando la sessione Studio si ferma per inattività (o `/close`), l'helper resta vivo con il database aperto per i
  conteggi del menu. URL e cookie della sessione in cache vengono azzerati. La riapertura dal Dock o dal menu avvia un
  nuovo server loopback con un nuovo token monouso e un nuovo cookie di sessione, carica il nuovo link di avvio nella
  WebView non persistente e poi naviga alla route Studio richiesta. Vecchie porte e vecchi cookie di sessione non sono
  più accettati.
- La modalità scura segue il sistema di default e il selettore compatto System/Light/Dark della pagina altrimenti. Il
  cookie del tema vive nello store WebKit non persistente per la sessione ed è renderizzato dal server prima del paint.
  La pagina comunica il tema effettivo a un `WKScriptMessageHandler` locale (`studioTheme`) e
  `WKWebView.underPageBackgroundColor` insieme alla shell SwiftUI usano gli stessi token carta, evitando flash bianchi
  in modalità scura. Anche il pannello di avvio/stato usa i colori invertiti chiaro/scuro.
- Le notifiche locali sono solo opt-in. Il permesso di notificazione non viene mai richiesto all'avvio, alla creazione
  del menu o dal refresh ogni 30 secondi: solo il clic su **Notify Me About New Proposals** chiama
  `UNUserNotificationCenter` `requestAuthorization([.alert])`. Un rifiuto o un errore mantiene la preferenza spenta.
  Quando è attiva, il primo snapshot è una baseline: le proposte già in attesa non notificano, ogni nuovo hash di
  proposta pending genera al massimo una notifica passiva discreta per il gruppo (`title` "Memory Studio", corpo fisso
  "New proposals are waiting for review.", senza suono né badge), il polling ripetuto non la duplica, e disattivando
  l'opzione vengono rimosse le notifiche Studio consegnate e pendenti. Il contenuto non include mai testo di fatti,
  contenuto di proposte, ID, fonti o conteggi. La build locale ad hoc non ha Developer ID/notarizzazione e potrebbe non
  essere in `/Applications`: su alcune versioni di macOS l'autorizzazione o la consegna dei banner UserNotifications per
  una build così può essere rifiutata o comportarsi diversamente. Quel percorso è best-effort; se macOS rende le
  notifiche impraticabili, l'opt-in del menu resta sicuro (non chiede mai permessi automaticamente e non mostra dati) e
  menu/conteggi restano pienamente utilizzabili. Non concedere permessi di sistema automaticamente; i test usano un
  client finto iniettato e non mostrano prompt.
- L'app non è in App Sandbox e non ha permessi di rete oltre all'HTTP loopback; ATS consente solo il networking locale.
  Non ha meccanismi di aggiornamento, analytics o richieste esterne. Il confine di fiducia locale è lo stesso di
  CLI/Studio: chi può eseguire comandi o aprire il database come il tuo utente macOS può usarlo.

## Allowlist del bundle

`Contents/MacOS/Memory Studio`, `Contents/Info.plist`, `Contents/Resources/AppIcon.icns`,
`Contents/Resources/node/bin/node`, `Contents/Resources/app/` con soli `bin/shared-memory.mjs`, i file runtime/Studio/asset
in `local/**`, la chiusura runtime in `src/**` e l'entrypoint privato, più `Contents/Resources/licenses/` con le licenze
del progetto, i testi OFL dei font e la licenza Node.js. Il bundle è verificato con insieme esatto di file, senza
symlink, e rifiutato se contiene test, docs, fixture, eval, database, token o file di ambiente.

## Evidenze di verifica

`Memory-Studio-1.0.0-arm64.dmg` (build `1001.0.0`) ha superato i controlli sull’immagine disco, su WKWebView e sul ciclo di vita dell’app. L’app ha firma ad hoc e non è notarizzata. [Scarica SHA256SUMS](https://github.com/maizitto/shared-memory-mcp/releases/download/v1.0.0/SHA256SUMS).

### Verifiche storiche: 0.8.0

Osservato su macOS 27.0.1 arm64, Node host 22.22.2, 15 dicembre 2026, solo dati fittizi (copie temporanee della fixture
fittizia smoke; nessun database personale, nessuna app dell'utente chiusa o modificata):

- `node scripts/build-macos-app.mjs`: riuscito. Archivio Node ufficiale v22.22.2 SHA-256
  `db4b275b83736df67533529a18cc55de2549a8329ace6c7bcc68f8d22d3c9000`; binario SHA-256
  `5c899797c4eb8f1db5563eea56538342ddb3e9276ee1b04a5a1f0f1023d2b011`; architettura `arm64`; link solo a
  CoreFoundation, Security, `libc++.1.dylib` e `libSystem.B.dylib`; firma app `adhoc`, firma Node Developer ID
  ufficiale. DMG `.artifacts/Memory-Studio-0.8.0-arm64.dmg` creato (42.097.284 byte, SHA-256
  `1b6973088c6515763c617af00f6b3a5603bac4fdbf0cb9f1bc733baf178ce546`; 67 file del bundle prima del file di firma;
  `hdiutil verify` valido), montato con `Applications -> /Applications` e smontato.
- `node scripts/macos/verify-studio-app.mjs`: riuscito. Ricontrollati allowlist/architettura/dylib/licenze,
  `codesign --verify --deep --strict`, `hdiutil verify`, mount/symlink/ispezione/detach, ed eseguiti due harness nativi
  reali compilati dalle sorgenti Swift dell'app contro il payload dell'app nel DMG montato:
  - Harness WKWebView: caricamento overview/library; selezione tema scuro e persistenza del cookie attraverso la
    navigazione nello store non persistente con `underPageBackgroundColor` scuro; sequenza rapida di navigazione
    conclusa sulla tab Inbox attiva; POST reale di approvazione Inbox con redirect; input file locale; anteprima e
    conferma import (solo proposta pending); copia negli appunti; download JSON e Markdown tramite `WKDownload`;
    **il wrapper nativo nasconde Done**; helper vivo prima della chiusura controllata e assente dopo; store WebKit non
    persistente. Il DB temporaneo risultava con `shared.inbox.new` approvato a v1, una proposta pending importata e
    zero fatti approvati importati.
  - Harness nativo lifecycle: icona template del menu (`isTemplate`), tutte le voci del menu e dispatch delle azioni,
    conteggi reali dal ledger `Facts: 15 · Pending proposals: 9` dalla copia fittizia del dataset smoke via pipe
    privata, opt-in notifiche esplicito con zero richieste di permesso all'avvio, contenuto fisso sicuro e nessuna
    notifica duplicata, rifiuto che resta spento, unica finestra Studio, chiusura rossa che nasconde, Cmd+W da menu e
    key equivalent che nascondono, riapertura Dock della stessa finestra senza duplicati né uscita dell'helper, fine
    sessione (`/close` equivalente all'idle) che mantiene vivo l'helper e disponibili i conteggi, riapertura che avvia
    una nuova sessione monouso e carica `/inbox` senza Done, chiusura pulita dell'helper. Usa un client di notifiche
    finto iniettato, quindi non tocca permessi di sistema.
- Ciclo di vita del binario `.app` reale: avviato con DB fittizio temporaneo; l'uscita pulita tramite il percorso Quit
  AppleEvent dell'app (stesso percorso di terminazione NSApplication di Cmd+Q) ha fermato app e figlio Node mentre un
  **server MCP stdio indipendente sullo stesso DB fittizio** è rimasto vivo; dopo il quit quel server indipendente ha
  completato `tools/list` con **7** strumenti, `get_fact` (`shared.timezone`), `list_facts` (5 fatti) e `propose_fact`
  (pending `shared.after.quit` persistita) ed è uscito pulito; il `SIGKILL` dell'app ha fermato il figlio entro il
  timeout. Nessun token in stdout/stderr dell'app.
- Gate del repository (vedi [verifica](verification.md)): `npm test` (355 test), `npm run test:workerd` (30 test),
  `npm run demo`, `npm run demo:scenarios`, `npm run eval -- --check`, `npm run eval:living -- --check`, `npm run build`,
  `npm run check` e `git diff --check` passati. `test/memory/macos-app.test.mjs` copre su ogni piattaforma entrypoint
  privato/rimozione Done nativa, conteggi di stato con hash opachi, stop/restart sessione con nuovo token, auth, rifiuto
  DB di test, percorso predefinito CLI, cleanup orfani su morte padre, server MCP stdio indipendente sullo stesso DB
  dopo quit dell'helper e contratti statici menu/finestra/notifiche/sicurezza/allowlist.

Non verificati automaticamente: il dialogo/banner reale di autorizzazione macOS UserNotifications sulla build ad hoc (i
test usano un client finto e non cambiano permessi di sistema; il percorso di permesso è best-effort e documentato
sopra), il clic visivo con il mouse su status item e menu, una pressione fisica di Cmd+W/Cmd+Q (sono verificati il
collegamento key equivalent/menu e il percorso di quit NSApplication), i pannelli nativi `NSOpenPanel`/`NSSavePanel`,
macOS x64 o versioni precedenti, Ollama reale, database personali, accettazione Gatekeeper con Developer ID/notarizzazione,
App Sandbox, packaging Windows/Linux. App e DMG sono artefatti locali sotto `.artifacts/`, non committati né pubblicati.
