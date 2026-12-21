# Roadmap & Implementation Checklist — Shared Memory MCP (0.9.0 → 1.0.0)

Branch di sviluppo: `dev/0.9-evolution` (diramato da `main` / `v0.8.0`).
Modello di lavoro: **Advisor** (pianificazione, contratti, review e gate) + **Esecutori** (`deepseek` / `sonnet` tramite `hc`, su perimetri file rigorosamente disgiunti).

> **Regola di manutenzione di questo documento:** le caselle `- [ ]` vengono spuntate solo dall'advisor dopo aver verificato codice, test e gate del repository. Ogni milestone deve lasciare il branch verde su tutti i gate richiesti da `AGENTS.md`.

---

## 0. Invarianti non negoziabili (validi per tutte le milestone)

1. **Zero dipendenze npm a runtime** (`dependencies` assente/vuoto) e zero chiamate a modelli generativi dentro il motore di memoria.
2. **Separazione dei ruoli preservata:** ledger canonico, capacità di approvazione dell'owner e indici derivati restano entità distinte; tutte le garanzie di versione (`expected_version`), ricevute transazionali, grant per collection, scadenza, cancellazione logica, purge e idratazione canonica dopo await esterni restano intatte.
3. **Isolamento del Worker pubblico:** `src/**` non importa mai `local/**`, `node:sqlite`, `node:fs`, `node:child_process` o harness di test `workerd`. Tutto ciò che vive in `src/memory/**` usa solo JavaScript standard e WebCrypto (`crypto.subtle`).
4. **Compatibilità retroattiva:** database SQLite/D1 creati con 0.8.0 continuano a funzionare senza rotture; ogni nuovo schema è puramente additivo e rigenerato via `npm run schema`.
5. **Eval congelate intoccabili:** `evals/retrieval/corpus.json`, `evals/retrieval/v3/**`, `evals/living-memory/corpus.json` e `fixtures/**` non vengono mai modificati per inseguire i risultati. Nuove eval usano esclusivamente fixture fittizie dedicate.
6. **Sicurezza e onestà:** nessun dato personale, nessun percorso assoluto locale, nessun segreto/chiave nel repo, nessun deploy automatico. Ogni limite residuo viene documentato esplicitamente.

---

## Milestone 1 (M1) — Cryptographically Signed & Tamper-Evident Memory Ledger

**Obiettivo:** chiudere il limite principale della modalità locale (un agente con accesso alla shell può alterare SQLite o aggirare `review`) e porre le fondamenta per la sincronizzazione zero-trust Local↔Cloud.

**Scelta crittografica:** **ECDSA P-256 + SHA-256 (`ES256`)** come algoritmo primario (supportato nativamente da Node 22 WebCrypto, Cloudflare Workers WebCrypto, WebAuthn/Passkeys, SSH e **macOS Secure Enclave / Touch ID**), con campo `alg` estensibile.

### M1.1 — Core WebCrypto & Hash-Chained Receipt Attestation (`src/memory/`)
- [x] `src/memory/attestation-schema.mjs`: tabelle additive `memory_attestation_keys` e `memory_receipt_attestations` (nessuna modifica distruttiva ai trigger esistenti di `memory_receipts`); integrazione in `src/memory/schema.mjs`, `scripts/schema.mjs`, `migrations/0001_bootstrap.sql` e migrazione incrementale `src/memory/migrations/0003_attestation.sql`.
- [x] `src/memory/attestation.mjs`: modulo puro WebCrypto (Worker-safe):
  - Canonicalizzazione deterministica dell'envelope di receipt (`chain_prev_hash` + campi `memory_receipts`).
  - Calcolo `chain_hash = SHA-256(prev_hash || canonical_receipt)` con genesis `00..00` (64 zeri) per `(owner_id, collection_id)`.
  - Generazione/import/export JWK per chiavi P-256 (`ES256`), `signReceiptEnvelope`, `verifyReceiptSignature`.
  - `registerOwnerKey`, `listOwnerKeys`, `revokeOwnerKey` sul DB.
  - `attachReceiptAttestation`: inserisce `memory_receipt_attestations` verificando coerenza con `memory_receipts` e catena precedente (`seq`, `prev_hash`, `chain_hash`).
  - `verifyCollectionChain(db, owner, collection)`: verifica l'intera catena di receipt, firme contro chiavi attive/valide al momento della firma, e corrispondenza tra `memory_versions.payload_json` e `receipt.digest` (rileva anche manomissioni dirette SQL su `memory_versions` e `memory_facts`!).
  - `verifyFactAttestation(db, owner, collection, factId, version)`: verifica mirata per singola lettura (`verified` | `unsigned` | `tampered`, con codice motivo `SIGNATURE_INVALID`, `CHAIN_BROKEN`, `PAYLOAD_DIGEST_MISMATCH`, `KEY_UNKNOWN`, `UNATTESTED_HEAD`).
- [x] Integrazione non distruttiva in `src/memory/ledger.mjs` / `local/runtime.mjs`:
  - Supporto opzionale `attestationMode: 'off' | 'advisory' | 'strict'` (default `'off'` per backward compatibility; opt-in `'advisory'` / `'strict'`).
  - In modalità `'strict'`, `get_fact` / `list_facts` / `search_facts` rifiutano/filtrano record manomessi/non firmati (`TAMPERED_RECORD`), senza mai restituire testo alterato.
  - In modalità `'advisory'`, le letture includono `attestation: { status, key_id?, reason? }` come metadato verificato.
- [x] Test unitari nativi (`test/memory/attestation.test.mjs`, `test/memory/local-attestation.test.mjs`) e test `workerd` (`test/workerd/sync.test.mjs`): firma valida, tamper su `memory_versions.payload_json`, tamper su `memory_facts`, tamper su `memory_receipts`, rimozione riga intermedia nella catena, chiave sconosciuta/revocata, modalità `off`/`advisory`/`strict`.

### M1.2 — Local Keystore, CLI & Firma nelle approvazioni (`local/`, `bin/`)
- [x] `local/keys.mjs`: gestione keystore locale (`~/.shared-memory/keys/` o path configurabile), file chiave privata con permessi `0600`, cifratura opzionale con passphrase (PBKDF2-SHA256 + AES-256-GCM, zero dipendenze) + interfaccia signer pluggabile (pronta per Touch ID / Secure Enclave / SSH agent / WebAuthn).
- [x] Comandi CLI in `bin/shared-memory.mjs`:
  - `shared-memory keys init [--label ...] [--no-passphrase]`
  - `shared-memory keys list`
  - `shared-memory keys revoke <key-id>`
  - `shared-memory verify [--collection ...] [--strict] [--json]`
- [x] Firma automatica delle nuove receipt quando si approva tramite `local/review.mjs` e `setFactDirect` (se l'owner ha configurato una chiave attiva) + enforcement `advisory`/`strict` in `local/runtime.mjs`.
- [x] Firma automatica anche in `local/studio/actions.mjs` + Memory Studio (M1 UI): badge stato integrità ledger in Overview e sezione Signing keys in Settings (`local/studio/`). (`test/memory/studio-evolution.test.mjs` verdi)
- [x] Test locali completi (`test/memory/local-attestation.test.mjs`): ciclo `keys init` -> `propose` -> `approve` -> `verify` OK -> modifica malevola diretta su SQLite (`UPDATE memory_versions ...`) -> `verify` e lettura strict rilevano `TAMPERED_RECORD`.

---

## Milestone 2 (M2) — Evidence-Bound Memory, Fact Relations & Deterministic Drift Detection

**Obiettivo:** evitare che fatti approvati diventino silenziosamente falsi mentre codice, configurazioni o altre decisioni evolvono ("memoria che sa quando rischia di essere sbagliata").

### M2.1 — Schema payload retrocompatibile, Relazioni & Core Evidence (`src/memory/`)
- [x] `src/memory/evidence.mjs` (puro, Worker-safe, zero `node:fs`):
  - Validazione rigorosa di due campi opzionali nel payload `put`:
    - `links`: array opzionale (max 16) di `{ target_id, type }` con `type ∈ ['depends_on', 'supersedes', 'contradicts', 'scoped_to']`.
    - `witnesses`: array opzionale (max 8) di prove deterministiche:
      - `{ kind: 'fact_version', collection?, fact_id, version }` (verificabile ovunque, anche in cloud D1!)
      - `{ kind: 'file_exists', path }`
      - `{ kind: 'file_sha256', path, sha256 }`
      - `{ kind: 'json_path', path, pointer, expected }`
      - `{ kind: 'text_contains', path, needle }`
  - Invariante di retrocompatibilità: se `links` e `witnesses` sono omessi, `normalizeCommand()` produce **esattamente** lo stesso oggetto e lo stesso SHA-256 digest della 0.8.0 (zero impatto su fixture/eval/client esistenti).
  - `checkFactDependencies(db, owner, collection, rows)`: rileva in modo puro drift di `fact_version`, `depends_on` verso fatti modificati/cancellati/scaduti, `supersedes` attivi contemporaneamente, e `contradicts` espliciti.
- [x] Estensione `src/memory/ledger.mjs` e `src/memory/mcp.mjs`:
  - `propose_fact` accetta `links` e `witnesses` opzionali (inclusi nel digest e quindi vincolati all'approvazione dell'owner; se omessi il digest legacy resta identico bit-a-bit!).
  - `factView` espone `links` e `witnesses` solo quando presenti.
- [x] Estensione `src/memory/living.mjs`: integrazione dei segnali di drift strutturale (`dependency_drift`, `superseded_active`, `explicit_contradictions`) nel report `diagnoseCollection` senza rompere `evals/living-memory/corpus.json`.

### M2.2 — Valutatore locale Workspace Witnesses, CLI, Studio & Eval (`local/`, `evals/`)
- [x] `local/witnesses.mjs`: valutatore sicuro su workspace locale:
  - Risoluzione path relativa a `--workspace` (blocco path traversal `..`, blocco symlink fuori dal workspace, blocco file speciali/directory, limite lettura 1 MiB).
  - Restituisce per ogni witness `{ status: 'ok' | 'drifted' | 'unverifiable', reason, observed? }`.
- [x] CLI: `shared-memory verify-evidence [--workspace DIR] [--json]` e opzione `--workspace DIR` (e `--usage`) in `shared-memory doctor`.
- [x] Integrazione Memory Studio: sezione **Evidence & Drift** in Health (`local/studio/pages/health.mjs` + `read-model.mjs`).
- [x] Nuova eval fittizia dedicata `evals/evidence/run.mjs` (`npm run eval:evidence -- --check`: 9/9 TP, Precision 1.00, Recall 1.00) + test unitari `test/memory/evidence.test.mjs`, `test/memory/local-witnesses.test.mjs` e `test/memory/cli-evolution.test.mjs`.

---

## Milestone 3 (M3) — Calibrated Abstention, Bitemporal Queries (`as_of`) & Context Compiler

**Obiettivo:** risolvere l'abstention debole su domande senza risposta (20/52 su Holdout v3) con risultati riproducibili e trasformare la lettura in un vero **Context Compiler** deterministico e bitemporale.

### M3.1 — Calibrated Abstention per Hybrid/Semantic Retrieval
- [x] `src/memory/abstention.mjs`: modulo puro di gating/calibrazione (zero LLM):
  - Strategie esplicite e componibili: semantic threshold calibrato + **score-margin / gap gating** + **lexical-support confirmation** (per distinguere topical near-misses da match reali senza distruggere il cross-lingual).
  - Parametri calibrati **esclusivamente** sul development split (mai sul holdout!).
- [x] Integrazione opzionale in `src/memory/search.mjs` e `src/memory/indexed-search.mjs` (opt-in tramite opzione/policy `abstentionPolicy`, così tutti i baseline v2 e v3 esistenti restano 100% identici e riproducibili).
- [x] Nuova eval riproducibile `evals/retrieval/abstention.mjs` che confronta Baseline Hybrid BGE-M3 vs Calibrated Hybrid BGE-M3 su Holdout v2 (2/5 -> 4/5 abstention, Recall@3 0.955 invariata) e Holdout v3 (20/52 -> 28/52 abstention, Leaked=0, evidenziando onestamente il trade-off Recall@3 0.996 -> 0.867 quando calibrato su sole 5 domande negative di dev v2).

### M3.2 — Query Bitemporali (`as_of`)
- [x] `src/memory/bitemporal.mjs`:
  - `getFactAsOf(db, principal, { collection, id, valid_at, recorded_at })` e `listFactsAsOf(db, principal, { collection, valid_at, recorded_at, limit })`.
  - Semantica rigorosa: seleziona l'ultima versione con `recorded_at_ms <= recorded_at` per ogni fatto; se quella versione è `delete`, il fatto era assente; controlla `valid_from <= valid_at < expires_at`. Fatti purgati (`memory_purges`) non restituiscono mai testo (snapshot atomico via `db.batch`).
- [x] Esposizione in `src/memory/mcp.mjs` (parametri opzionali `valid_at` / `recorded_at` su `get_fact` e `list_facts`, mantenendo i 7 tool MCP esatti).
- [x] Comando CLI `shared-memory as-of --at <ISO> [--recorded-at <ISO>] [--id <fact-id>]`.
- [x] Test completi (`test/memory/bitemporal.test.mjs`) inclusi edge case: correzioni retroattive, cancellazioni, purge, fusi orari, limiti di grant.

### M3.3 — Dependency-Aware Context Compiler & Local Usage Telemetry
- [x] Evoluzione di `src/memory/context.mjs`:
  - Risoluzione della chiusura transitiva `depends_on` (con rilevazione cicli e limite profondità) e ordinamento topologico (prima le dipendenze, poi i fatti dipendenti).
  - Manifest deterministico di compilazione nelle `stats`: `included`, `omitted_for_budget`, `dependencies_added`, `missing_dependencies`, `cycles`.
- [x] `local/usage.mjs`: tabella locale `memory_local_usage(owner_id, collection_id, fact_id, read_count, search_hit_count, last_accessed_ms)` (solo locale, mai nel Worker pubblico, mai sincronizzata; `test/memory/local-usage.test.mjs` verdi).
- [x] Aggiornamento automatico `local/usage.mjs` su `get_fact` / `search_facts` locali (`local/db.mjs`, `local/runtime.mjs`) e rilevazione "never accessed" / "cold" in `doctor --usage` (`local/living.mjs`).

---

## Milestone 4 (M4) — Zero-Trust Local↔Cloud Sync & Layered Memory (Personal + Git Team Ledger)

**Obiettivo:** unificare il mondo locale (Memory Studio) con quello cloud (Cloudflare D1 / ChatGPT / multi-device) senza fidarsi ciecamente del server, e abilitare la memoria condivisa di team tramite Git.

### M4.1 — Signed Receipt Sync Protocol (`src/memory/sync.mjs`, `local/sync.mjs`)
- [x] Formato canonico bundle di sync (`shared-memory-signed-delta-v1`): lista ordinata di `{ receipt, version_row, attestation, purged }` + cursore `last_seq` + `tip_hash`.
- [x] `src/memory/sync.mjs` (Worker-safe, `test/memory/sync.test.mjs` verdi):
  - `exportSignedDelta(db, principal, { collection, since_seq, limit })`
  - `applySignedDelta(db, principal, bundle)`: verifica firme e hash chain *prima* di scrivere; applica ricevute nuove idempotentemente via trigger canonici; preserva i tombstone purgati senza testo; se rileva divergenza sulla stessa `fact_id`, non sovrascrive mai silenziosamente ma crea una proposta pendente `sync:conflict` per la review dell'owner.
- [x] Endpoint remoto protetto sul Worker (`/memory/sync` via `src/memory/review/sync-route.mjs` + `facade.mjs`, opt-in `MEMORY_SYNC_ENABLED='true'`, rate limiter `AUTH_API_LIMIT`, limite body 512 KiB) + client locale `local/sync.mjs` (`pullSignedDelta` / `pushSignedDelta`) + test reali `workerd` (`test/workerd/sync.test.mjs`).
- [x] Comando CLI `shared-memory sync --remote <url> [--direction pull|push|both] [--token-env VAR | --token-file FILE]` (`bin/shared-memory.mjs`, `test/memory/cli-sync.test.mjs`).

### M4.2 — Layered Memory Overlays & Git-Backed Team Ledger
- [x] `src/memory/layers.mjs`: risoluzione in lettura su stack ordinato di collection/layer (es. `['personal', 'team', 'branch']`) con precedenza deterministica e metadati di override (`layer`, `overrides`). (`test/memory/layers.test.mjs` verdi)
- [x] `local/git-ledger.mjs`: export/import canonico deterministico in formato `.memory/ledger.jsonl` (ordinato per `fact_id`, diff-friendly per Pull Request Git, sync esclusivamente tramite proposte `proposeFact`; `test/memory/git-ledger.test.mjs` verdi).
- [x] Comandi CLI: `shared-memory layer resolve`, `shared-memory git export|import|diff` (`bin/shared-memory.mjs`, `test/memory/cli-evolution.test.mjs`).

---

## Milestone 5 (M5) — Scaling, Distribution & 1.0.0 Release Readiness

**Obiettivo:** abbattere l'attrito di adozione per la community e completare la lucidatura della UI, della documentazione e della portabilità.

### M5.1 — Scaling oltre i 200 fatti per collection
- [x] Capacità configurabile per collection (`memory_collection_settings`, `0004_capacity.sql`, `getCollectionCapacity` / `setCollectionCapacity` in `src/memory/ledger.mjs`, default 200 invariato, espandibile fino a 10.000, CLI `shared-memory capacity [--set N]`, `local/status.mjs` e Studio dinamici).
- [x] Verifica scala e compatibilità con `evals/retrieval/v3` scale test e `test/memory/capacity-and-signer.test.mjs`.

### M5.2 — Memory Studio 1.0 & macOS Touch ID Bridge
- [x] Integrazione completa in Memory Studio & `local/web-review.mjs`: Trust/Attestation badge in Overview, Signing Keys in Settings, Evidence/Drift + Unused/Cold facts in Health, Links/Witnesses + Time-travel `as_of` in Library, auto-signing in Studio e `web-review`.
- [x] Bridge esterno & Secure Enclave / Touch ID: `local/external-signer.mjs` (`shared-memory-external-signer-v1`), `scripts/macos/app/StudioKeychainSigner.swift` (`ES256` P-256 `biometryCurrentSet` DER->IEEE P1363 base64url) e aggiornamento `RUNTIME_FILES` + `SWIFT_SOURCES` in `scripts/build-macos-app.mjs`.

### M5.3 — Distribuzione & Release Gates
- [x] Packaging Memory Studio Linux 1.0 per Ubuntu 24.04 amd64 (`.deb`): GTK3/WebKitGTK 4.1 con Node incluso. Build, installazione, avvio, arresto e rimozione verificati in Docker/Xvfb. Copertura accettata per la 1.0; verifica su desktop nativo e notifiche rinviata.
- [x] Preparazione pacchetto npm `0.9.0` (zero runtime dependencies, `npm pack --dry-run` verificato su `shared-memory-mcp-0.9.0.tgz`; `private: true` preservato finché l'operatore non decide di pubblicare).
- [x] Documentazione EN/IT aggiornata (`docs/evolution-0.9.md`, `README.md`, `README.it.md`, `docs/architecture.md`, `CHANGELOG.md`).
- [x] Gate completi verificati su `dev/0.9-evolution`:
  - `npm test`
  - `npm run test:workerd`
  - `npm run demo`
  - `npm run demo:scenarios`
  - `npm run eval -- --check`
  - `npm run eval:living -- --check`
  - `npm run eval:evidence -- --check`
  - `npm run eval:abstention` (report onesto riproducibile su Holdout v2 + v3)
  - `npm run build`
  - `npm run check`
  - `npm run check:package`
  - `npm run check:release-local`
  - `npm run evaluate:retrieval`
  - `npm pack --dry-run`
- [ ] Test pre-release 1.0 dell'operatore (vedi docs/verification.md)
