/** Trust Center: read-only local attestation modes, chain status, unsigned counts, conflicts, public keys and safe CLI actions. */
import { esc, hidden, text, factHref, link, pill, tableWrap, metaList, emptyState, preText } from '../components.mjs';

export const nav = { id: 'trust', label: 'Trust Center', href: '/trust', order: 9 };

const tr = language => (en, it) => (language === 'it' ? it : en);
const pick = (n, one, many) => (Number(n) === 1 ? one : many);

/** Trust posture strings come from the read model; map the known fixed English texts, fall back to the original. */
const POSTURE_LABEL_IT = { 'not checked': 'non verificato', tampered: 'manomesso', partial: 'parziale', unsigned: 'non firmato', contested: 'contestato', verified: 'verificato', 'nothing to verify': 'nulla da verificare' };
const POSTURE_REASON_IT = {
  'Lightweight summary only: signatures, receipts, purge events and hash chains have not been cryptographically verified yet. Run full verification explicitly.': 'Solo riepilogo leggero: firme, ricevute, eventi di eliminazione e catene di hash non sono ancora state verificate in modo crittografico. Esegui esplicitamente la verifica completa.',
  'Attestation tables are not available in this file; full chain verification could not run.': 'Le tabelle di attestazione non sono disponibili in questo file; la verifica completa della catena non ha potuto essere eseguita.',
  'Full chain verification did not complete; no verification result is shown.': 'La verifica completa della catena non è stata completata; non viene mostrato alcun esito di verifica.',
  'At least one authorized collection chain does not match its signed records. Do not trust this file until you know why.': 'Almeno una catena di una collezione autorizzata non corrisponde ai suoi record firmati. Non fidarti di questo file finché non ne conosci il motivo.',
  'Some collection checks were unavailable; the overall state is not reported as verified.': 'Alcuni controlli sulle collezioni non erano disponibili; lo stato complessivo non è riportato come verificato.',
  'Some signed records verify, but unsigned or partial history remains. This is not a verified overall state.': 'Alcuni record firmati risultano verificati, ma restano cronologia non firmata o parziale. Non è uno stato complessivo verificato.',
  'The signed chain is only partly verified for the authorized collections.': 'La catena firmata è verificata solo in parte per le collezioni autorizzate.',
  'Unsigned receipt or purge events exist; the chain is not fully signed and verified.': 'Esistono eventi di ricevuta o eliminazione non firmati; la catena non è completamente firmata e verificata.',
  'Explicit conflicts exist between eligible facts; review them below.': 'Esistono conflitti espliciti tra fatti idonei; rivedili qui sotto.',
  'Every authorized collection chain verified with no unsigned records or explicit conflicts.': 'Ogni catena delle collezioni autorizzate è verificata, senza record non firmati né conflitti espliciti.',
  'No receipt or purge events are recorded yet, so there is no signed history to verify.': 'Non è ancora registrato alcun evento di ricevuta o eliminazione, quindi non c\'è cronologia firmata da verificare.',
  'No complete verification result is available.': 'Non è disponibile alcun esito di verifica completo.'
};

const iso = value => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  try { return new Date(value).toISOString(); } catch { return null; }
};
const chainKind = status => ({ verified: 'current', partial: 'pending', unsigned: 'stale', tampered: 'danger' })[status] ?? 'stale';
const chainLabel = (t, status) => ({ verified: t('verified', 'verificata'), partial: t('partial', 'parziale'), unsigned: t('unsigned', 'non firmata'), tampered: t('tampered', 'manomessa'), not_checked: t('not checked', 'non verificata') })[status] ?? String(status ?? t('not checked', 'non verificata')).replaceAll('_', ' ');
const revocationWord = (t, mode) => ({ none: t('not revoked', 'non revocata'), sequence: t('revoked (sequence)', 'revocata (sequenza)'), legacy_time: t('revoked (legacy time)', 'revocata (tempo legacy)') })[mode] ?? String(mode ?? t('none', 'nessuna')).replaceAll('_', ' ');

function modeNotice(t, mode) {
  if (mode === 'off') return `<p class="notice notice-warn" role="note"><strong>${t('Effective mode: off.', 'Modalità effettiva: off.')}</strong> ${t('Read verification is off: signatures are not checked and unsigned or tampered records are not withheld by the runtime. This is an explicit or default-because-empty state, not a verified one.', 'La verifica in lettura è disattivata: le firme non vengono controllate e i record non firmati o manomessi non sono trattenuti dal runtime. È uno stato esplicito o predefinito perché vuoto, non uno stato verificato.')}</p>`;
  if (mode === 'advisory') return `<p class="notice" role="note"><strong>${t('Effective mode: advisory.', 'Modalità effettiva: advisory.')}</strong> ${t('Verified signatures are labelled; unsigned and tampered records stay visible and labelled, not hidden. Strict reads refuse them with', 'Le firme verificate sono etichettate; i record non firmati e manomessi restano visibili ed etichettati, non nascosti. Le letture strict li rifiutano con')} TAMPERED_RECORD.</p>`;
  return `<p class="notice" role="note"><strong>${t('Effective mode: strict.', 'Modalità effettiva: strict.')}</strong> ${t('In this Studio session, Inspector search and its context, and Overview’s recent-facts list, withhold unverified facts. The standalone Context preview is unavailable; use Inspector instead. Library, Activity, Health and exports are owner audit views, not strict-filtered MCP responses. Trust reports ledger metadata, not content clearance. An independent MCP', 'In questa sessione di Studio, la ricerca di Inspector con il suo contesto e l’elenco dei fatti recenti della Panoramica trattengono i fatti non verificati. L’anteprima autonoma del Contesto non è disponibile: usa invece Inspector. Libreria, Attività, Salute ed esportazioni sono viste di audit del proprietario, non risposte MCP filtrate in modalità strict. Trust Center riporta metadati del registro, non l’autorizzazione del contenuto. Un processo MCP')} <span class="mono">serve</span> ${t('process uses its own mode; in strict it refuses or withholds unsigned and tampered facts.', 'indipendente usa una propria modalità; in strict rifiuta o trattiene i fatti non firmati e manomessi.')}</p>`;
}

function countsBlock(t, report) {
  const c = report.counts;
  if (!c) return `<p class="notice notice-warn" role="note">${t('Unsigned receipt/purge counts are not available for this collection; nothing is claimed.', 'I conteggi di ricevute/eliminazioni non firmate non sono disponibili per questa collezione; non si afferma nulla.')}</p>`;
  const rows = [
    [t('Receipt and purge events', 'Eventi di ricevuta ed eliminazione'), `${c.receipt_count}`],
    [`${t('Signed events', 'Eventi firmati')} (${report.chain_checked ? t('verified separately below', 'verificati separatamente più sotto') : t('signatures not checked in this summary', 'firme non verificate in questo riepilogo')})`, `${c.signed_count}`],
    [t('Unsigned events', 'Eventi non firmati'), `${c.unsigned_count}`],
    [t('Unsigned: intentional --unsigned', 'Non firmati: --unsigned intenzionale'), `${c.unsigned_voluntary_count ?? 0}`],
    [t('Unsigned: observed signing failure', 'Non firmati: errore di firma osservato'), `${c.unsigned_observed_failure_count ?? 0}`],
    [t('Unsigned: legacy / unknown', 'Non firmati: legacy / sconosciuto'), `${c.unsigned_legacy_unknown_count ?? 0}`]
  ];
  return metaList(rows.map(([label, value]) => [label, `<span class="mono">${esc(value)}</span>`]))
    + `<p class="muted small">${t('These are database aggregates (receipt/purge rows and the local failure trace), not a cryptographic verdict. Only full verification below checks signatures, chain links and payload digests.', 'Sono aggregati del database (righe di ricevuta/eliminazione e traccia locale degli errori), non un verdetto crittografico. Solo la verifica completa qui sotto controlla firme, collegamenti della catena e digest dei payload.')}</p>`;
}

function chainBlock(t, report) {
  if (!report.chain) return `<p class="muted small"><strong>${t('Chain: not checked.', 'Catena: non verificata.')}</strong> ${t('Run full verification to check receipts, purge events, keys, revocations and hash-chain links cryptographically. The counts below are database aggregates only.', 'Esegui la verifica completa per controllare in modo crittografico ricevute, eventi di eliminazione, chiavi, revoche e collegamenti della catena di hash. I conteggi qui sotto sono solo aggregati del database.')}</p>`;
  const chain = report.chain;
  const issues = Object.entries(chain.issues ?? {});
  const issueBlock = issues.length
    ? `<p class="eyebrow">${t('Verification issue codes (counts only; no identifiers)', 'Codici dei problemi di verifica (solo conteggi; nessun identificatore)')}</p><ul class="content-list">${issues.map(([code, count]) => `<li><span class="mono">${text(code)}</span> <span class="muted small">× ${esc(String(count))}</span></li>`).join('')}</ul>`
    : `<p class="muted small">${t('No verification issue codes were reported.', 'Non è stato riportato alcun codice di problema di verifica.')}</p>`;
  return `${metaList([
    [t('Chain status', 'Stato della catena'), pill(chainLabel(t, chain.status), chainKind(chain.status))],
    [t('Verified receipts', 'Ricevute verificate'), `<span class="mono">${esc(String(chain.verified_count))}</span>`],
    [t('Verified redacted receipts', 'Ricevute oscurate verificate'), `<span class="mono">${esc(String(chain.redacted_receipt_count))}</span>`],
    [t('Verified purge events', 'Eventi di eliminazione verificati'), `<span class="mono">${esc(String(chain.verified_purge_count))}</span>`],
    [t('Unsigned events reported by verifier', 'Eventi non firmati riportati dal verificatore'), `<span class="mono">${esc(String(chain.unsigned_count))}</span>`],
    [t('Chain tip sequence', 'Sequenza della testa della catena'), `<span class="mono">${esc(String(chain.tip_seq))}</span>`]
  ])}${issueBlock}`;
}

function conflictsBlock(t, report, index) {
  const heading = `conf-${index}`;
  if (report.conflicts === null) return `<section class="report-section" aria-labelledby="${heading}"><h3 id="${heading}">${t('Explicit conflicts', 'Conflitti espliciti')}</h3><p class="muted small">${t('Conflict detection is not available for this collection.', 'Il rilevamento dei conflitti non è disponibile per questa collezione.')}</p></section>`;
  if (!report.conflicts.length) return `<section class="report-section" aria-labelledby="${heading}"><h3 id="${heading}">${t('Explicit conflicts', 'Conflitti espliciti')} (0)</h3><p class="muted small">${t('No explicit conflicts among eligible current facts in this collection. Deleted, purged, expired, future or foreign facts are not reported here.', 'Nessun conflitto esplicito tra i fatti correnti idonei di questa collezione. I fatti eliminati, cancellati definitivamente, scaduti, futuri o esterni non sono riportati qui.')}</p></section>`;
  const items = report.conflicts.map(item => {
    const relations = (item.relations ?? []).map(relation => {
      const other = typeof relation.other_id === 'string'
        ? `${link(factHref(report.collection, relation.other_id), relation.other_id)}${relation.other_version !== undefined && relation.other_version !== null ? ` <span class="mono small">v${esc(String(relation.other_version))}</span>` : ''}`
        : `<span class="muted small">${t('other fact not reported', 'altro fatto non riportato')}</span>`;
      return `${text(String(relation.type ?? '').replaceAll('_', ' '))} (${text(String(relation.direction ?? ''))}): ${other}`;
    }).join('; ');
    return `<li>${link(factHref(report.collection, item.id), item.id)}${item.version !== null ? ` <span class="mono small">v${esc(String(item.version))}</span>` : ''}${relations ? ` — ${relations}` : ''}</li>`;
  });
  return `<section class="report-section" aria-labelledby="${heading}"><h3 id="${heading}">${t('Explicit conflicts', 'Conflitti espliciti')} (${report.conflicts.length})</h3>
    <p class="muted small">${t('From approved current links (contradicts / supersedes) between eligible visible facts. Deterministic; no lexical or model guess. You decide how to resolve them.', 'Da collegamenti correnti approvati (contradicts / supersedes) tra fatti visibili idonei. Deterministico; nessuna ipotesi lessicale o del modello. Sei tu a decidere come risolverli.')}</p>
    <ul class="content-list">${items.join('')}</ul></section>`;
}

function keyRow(t, key) {
  const revoked = key.revoked_at_ms !== null;
  const status = revoked ? pill(t('revoked', 'revocata'), 'danger') : pill(t('registered', 'registrata'), 'stale');
  const created = iso(key.created_at_ms), revokedAt = iso(key.revoked_at_ms);
  const keyCell = `<span class="mono">${text(key.key_id)}</span><br><span class="small">${text(key.label)}</span><br><span class="mono small muted">${text(key.alg)}${created ? ` · ${esc(created)}` : ''}</span>`;
  const fingerprint = key.fingerprint
    ? `<span class="mono">${text(key.fingerprint)}</span>`
    : pill(t('not checked', 'non verificata'), 'stale');
  const thresholds = key.thresholds ?? [];
  const thresholdList = thresholds.length
    ? `<ul class="content-list">${thresholds.map(threshold => `<li><span class="mono">${text(threshold.collection_id)}</span>: ${t('cutoff seq', 'sequenza di taglio')} <span class="mono">${esc(String(threshold.cutoff_seq))}</span>, ${t('hash', 'hash')} <span class="mono">${text(threshold.cutoff_hash ?? '')}</span></li>`).join('')}</ul>`
    : '';
  let revocation = `<p class="small">${esc(revocationWord(t, key.revocation_mode))}</p>`;
  if (revoked && revokedAt) revocation += `<p class="mono small muted">${t('revoked', 'revocata')} ${esc(revokedAt)}</p>`;
  if (key.revocation_mode === 'sequence') {
    revocation += `<p class="small muted">${t('Sequence revocation uses a captured cutoff and chain hash per collection, separately from any local pin.', 'La revoca per sequenza usa un taglio e un hash di catena acquisiti per ogni collezione, separatamente da qualsiasi pin locale.')}</p>`;
    revocation += thresholdList || `<p class="small muted">${t('No threshold recorded for authorized collections (the key fails closed there).', 'Nessuna soglia registrata per le collezioni autorizzate (lì la chiave fallisce in modo chiuso).')}</p>`;
  } else if (key.revocation_mode === 'legacy_time') {
    revocation += `<p class="small muted">${t('Legacy time revocation; no sequence thresholds recorded.', 'Revoca a tempo legacy; nessuna soglia di sequenza registrata.')}</p>`;
    revocation += `<p class="small muted">${t('The rule uses the signing time declared by the signer, not an independently verified timestamp. A pin does not turn it into sequence protection.', 'La regola usa l\'ora di firma dichiarata dal firmatario, non un timestamp verificato in modo indipendente. Un pin non la trasforma in una protezione per sequenza.')}</p>`;
  }
  const local = `${pill(t('not checked', 'non verificato'), 'stale')}<br><span class="small muted">${t('keystore not read', 'keystore non letto')}</span>`;
  const anchor = `${pill(t('not checked', 'non verificato'), 'stale')}<br><span class="small muted">${t('Studio does not consume local anchors', 'Studio non usa gli ancoraggi locali')}</span>`;
  return `<tr>
    <th scope="row">${keyCell}</th>
    <td>${fingerprint}</td>
    <td>${status}</td>
    <td>${revocation}</td>
    <td>${local}</td>
    <td>${anchor}</td>
  </tr>`;
}

function keysBlock(t, model) {
  if (!model.keysAvailable) return `<p class="notice notice-warn" role="note">${t('Public key metadata could not be read from this file (attestation tables unavailable or unreadable). Nothing is claimed about keys or revocations.', 'I metadati delle chiavi pubbliche non si sono potuti leggere da questo file (tabelle di attestazione non disponibili o illeggibili). Non si afferma nulla su chiavi o revoche.')}</p>`;
  if (!model.keys.length) return `<p class="muted">${t('No registered public keys in the database.', 'Nessuna chiave pubblica registrata nel database.')}</p>`;
  return `${tableWrap([t('Key', 'Chiave'), t('Fingerprint', 'Impronta'), t('Status', 'Stato'), t('Revocation', 'Revoca'), t('Local state', 'Stato locale'), t('Anchor', 'Ancoraggio')], model.keys.map(key => keyRow(t, key)))}
    <p class="muted small">${t('Database public key metadata only. Studio does not read the keystore, the active-key pointer or any private key material for this page: local keystore/signer state is explicitly', 'Solo metadati delle chiavi pubbliche dal database. Studio non legge il keystore, il puntatore alla chiave attiva né alcun materiale di chiave privata per questa pagina: lo stato locale di keystore/firmatario è esplicitamente')} <strong>${t('not checked', 'non verificato')}</strong>${t('. Revocation thresholds are shown only for collections authorized to this session; no thresholds or counts for other collections are shown.', '. Le soglie di revoca sono mostrate solo per le collezioni autorizzate in questa sessione; non sono mostrate soglie né conteggi per altre collezioni.')}</p>`;
}

function cliBlock(t) {
  return `<section class="panel" aria-labelledby="cli-h"><h2 id="cli-h">${t('Safe actions from a terminal', 'Azioni sicure da terminale')}</h2>
    <p class="muted small">${t('Studio does not run these commands, unlock keys, request biometrics or claim backup state. Each is an explicit operator action on your own machine or account; use fictional or private paths of your choice and never share passphrases or keys. The standalone macOS app does not install a CLI or Node on your PATH.', 'Studio non esegue questi comandi, non sblocca chiavi, non richiede biometria e non dichiara lo stato dei backup. Ognuno è un\'azione esplicita dell\'operatore sul tuo computer o account; usa percorsi fittizi o privati a tua scelta e non condividere mai passphrase o chiavi. L\'app macOS autonoma non installa una CLI né Node nel tuo PATH.')}</p>
    <h3>${t('Verify the ledger', 'Verifica il registro')}</h3>
    ${preText('shared-memory verify\nshared-memory verify --strict\nshared-memory verify --collection <collection> --json')}
    <p class="muted small">${t('The', 'I comandi')} <span class="mono">shared-memory</span> ${t('commands require a separately available local CLI. Use the same', 'richiedono una CLI locale disponibile separatamente. Usa gli stessi')} <span class="mono">--db</span> ${t('and', 'e')} <span class="mono">--keys-dir</span> ${t('as your local setup.', 'della tua configurazione locale.')} <span class="mono">--strict</span> ${t('also fails when receipts or purges are unsigned. A full verification here checks signatures and hash chains; it cannot protect against an attacker who controls both the database and the keystore as your OS user.', 'fallisce anche quando ricevute o eliminazioni non sono firmate. Una verifica completa controlla firme e catene di hash; non può proteggere da un attaccante che controlla sia il database sia il keystore come tuo utente del sistema operativo.')}</p>
    <h3>${t('Inspect and pin a local key anchor', 'Ispeziona e fissa un ancoraggio locale della chiave')}</h3>
    ${preText('shared-memory keys anchor-status <key-id> --json\nshared-memory keys anchor <key-id> --fingerprint <64-lowercase-hex>')}
    <p class="muted small">${t('Obtain the fingerprint through an independent channel, not from this page, the database or a backup. Anchoring is terminal-only with digest confirmation, not biometric presence; anchors are tied to this local database instance and must be re-created after a restore. Status values include matched, absent, mismatch, error and key_missing.', 'Ottieni l\'impronta tramite un canale indipendente, non da questa pagina, dal database o da un backup. L\'ancoraggio si fa solo da terminale con conferma del digest, non con presenza biometrica; gli ancoraggi sono legati a questa istanza locale del database e vanno ricreati dopo un ripristino. I valori di stato includono matched, absent, mismatch, error e key_missing.')}</p>
    <h3>${t('Encrypted backups (operator actions)', 'Backup cifrati (azioni dell\'operatore)')}</h3>
    <p class="notice" role="note"><strong>${t('Local encrypted recovery scripts:', 'Script locali di ripristino cifrato:')}</strong> ${t('run from a source checkout or extracted npm package root with Node available separately. They are not included in the standalone macOS app.', 'eseguili da un checkout dei sorgenti o dalla radice del pacchetto npm estratto, con Node disponibile separatamente. Non sono inclusi nell\'app macOS autonoma.')}</p>
    ${preText('node --experimental-sqlite src/memory/recovery/cli.mjs backup-verifiable-encrypted --database <sqlite-file> --owner <owner-id> --collection <collection> --output <new-archive.smenc>\nnode --experimental-sqlite src/memory/recovery/cli.mjs verify-verifiable-encrypted --archive <archive.smenc> --owner <owner-id> --collection <collection> --target <new-target>')}
    <p class="muted small">${t('Local encrypted verifiable archive: AES-256-GCM container, passphrase read only from an interactive terminal, new output paths only.', 'Archivio locale cifrato verificabile: contenitore AES-256-GCM, passphrase letta solo da un terminale interattivo, solo nuovi percorsi di output.')}</p>
    <p class="notice" role="note"><strong>${t('D1 backup commands: source checkout only.', 'Comandi di backup D1: solo checkout dei sorgenti.')}</strong> ${t('Run these from the repository root. The npm package does not include the D1 backup script.', 'Eseguili dalla radice del repository. Il pacchetto npm non include lo script di backup D1.')}</p>
    ${preText('npm run backup -- keygen --key-file <private-key-file>\nnpm run backup -- snapshot --config <operator-config> --database <database-name> --key-file <private-key-file> --output <new-snapshot.smbak>\nnpm run backup -- inspect --input <snapshot.smbak> --key-file <private-key-file>')}
    <p class="muted small">${t('Store the backup key separately. Studio does not create, schedule, inspect or verify backups and no backup status is claimed here.', 'Conserva la chiave di backup separatamente. Studio non crea, pianifica, ispeziona né verifica backup e qui non si dichiara alcuno stato dei backup.')}</p>
  </section>`;
}

function renderTrust(t, { csrf, model, demo }) {
  const summary = `<section class="panel" id="trust-summary" aria-labelledby="trust-summary-h">
    <div class="panel-head"><h2 id="trust-summary-h">${t('Trust posture', 'Livello di fiducia')}</h2><span id="trust-posture">${pill(t(model.posture.label, POSTURE_LABEL_IT[model.posture.label] ?? model.posture.label), model.posture.kind)}</span></div>
    <p>${text(t(model.posture.reason, POSTURE_REASON_IT[model.posture.reason] ?? model.posture.reason))}</p>
    ${metaList([
      [t('Effective attestation mode', 'Modalità di attestazione effettiva'), `<span class="mono">${esc(model.effectiveMode)}</span> <span class="muted small">(${esc(model.modeSource === 'explicit' ? t('explicit setting', 'impostazione esplicita') : t('default from local keys/attestations', 'predefinita da chiavi/attestazioni locali'))})</span>`],
      [t('Authorized collections (history scope)', 'Collezioni autorizzate (ambito della cronologia)'), model.collections.length ? model.collections.map(text).join(', ') : t('none', 'nessuna')],
      [t('Full chain verification', 'Verifica completa della catena'), model.verification.performed ? t('completed on this request (read-only, not stored)', 'completata in questa richiesta (sola lettura, non salvata)') : model.verification.unavailable ? t('unavailable', 'non disponibile') : model.verification.error ? t('did not complete', 'non completata') : t('not checked', 'non verificata')],
      [t('Unsigned records (authorized collections)', 'Record non firmati (collezioni autorizzate)'), `<span class="mono">${esc(String(model.totals.unsigned))}</span>`],
      [t('Explicitly contested facts', 'Fatti contestati esplicitamente'), `<span class="mono">${esc(String(model.totals.contested))}</span>`],
      [t('Public keys', 'Chiavi pubbliche'), model.keysAvailable ? `<span class="mono">${esc(String(model.keys.length))}</span>` : t('not checked', 'non verificate')],
      [t('Local anchors', 'Ancoraggi locali'), `${pill(t('not checked', 'non verificati'), 'stale')} <span class="small muted">${t('Studio does not consume local anchors', 'Studio non usa gli ancoraggi locali')}</span>`]
    ])}
    ${modeNotice(t, model.effectiveMode)}
    <div class="notice" role="note"><p><strong>${t('Read-only summary.', 'Riepilogo in sola lettura.')}</strong> ${t('This page makes no writes, no external calls and never unlocks a key or asks for biometrics.', 'Questa pagina non scrive nulla, non fa chiamate esterne e non sblocca mai una chiave né chiede la biometria.')}</p><details class="about-view"><summary>${t('About verification', 'Informazioni sulla verifica')}</summary><p>${t('The lightweight summary does not verify signatures; full chain verification is an explicit CSRF-protected POST with', 'Il riepilogo leggero non verifica le firme; la verifica completa della catena è una POST esplicita protetta da CSRF con')} <span class="mono">no-store</span>${t(', is not saved, and the next GET returns to the summary.', ', non viene salvata e la GET successiva torna al riepilogo.')}</p></details></div>
    <form method="post" action="/trust/verify">${hidden({ csrf })}
      <div class="actions"><button class="button button-dark">${t('Run full verification', 'Esegui la verifica completa')}</button></div></form>
    <p class="muted small">${t('Full verification checks every authorized collection receipt, purge event, key, revocation threshold and hash-chain link with the real local verifier. It can be lengthy on large files.', 'La verifica completa controlla con il vero verificatore locale ogni ricevuta, evento di eliminazione, chiave, soglia di revoca e collegamento della catena di hash delle collezioni autorizzate. Può richiedere tempo su file di grandi dimensioni.')}</p>
  </section>`;
  const collections = `<section aria-labelledby="collections-h"><h2 id="collections-h">${t('Collections', 'Collezioni')}</h2>
    ${model.reports.length ? model.reports.map((report, index) => `<article class="panel" aria-labelledby="tc-${index}">
      <div class="panel-head"><h2 id="tc-${index}">${text(report.collection)}</h2>${pill(report.chain ? chainLabel(t, report.chain.status) : t('not checked', 'non verificata'), report.chain ? chainKind(report.chain.status) : 'stale')}</div>
      ${chainBlock(t, report)}${countsBlock(t, report)}${conflictsBlock(t, report, index)}
    </article>`).join('') : emptyState(t('No authorized collections', 'Nessuna collezione autorizzata'), t('No collection is readable for this session; nothing is claimed.', 'Nessuna collezione è leggibile in questa sessione; non si afferma nulla.'))}</section>`;
  const keys = `<section class="panel" aria-labelledby="keys-h"><div class="panel-head"><h2 id="keys-h">${t('Public keys &amp; revocations', 'Chiavi pubbliche e revoche')}</h2><span class="mono small muted">${model.keysAvailable ? `${model.keys.length} ${t(pick(model.keys.length, 'key', 'keys'), pick(model.keys.length, 'chiave', 'chiavi'))}` : t('not checked', 'non verificate')}</span></div>
    ${keysBlock(t, model)}
    <div class="notice" role="note"><p><strong>${t('Anchors: not checked.', 'Ancoraggi: non verificati.')}</strong> ${t('No pin state is claimed on this page.', 'In questa pagina non si dichiara alcuno stato dei pin.')}</p><details class="about-view"><summary>${t('About anchors', 'Informazioni sugli ancoraggi')}</summary><p>${t('A pin confirms key identity, not a revocation cutoff or signing time. Studio and web review do not consume local trust anchors; only local MCP', 'Un pin conferma l\'identità della chiave, non un taglio di revoca né l\'ora di firma. Studio e la revisione web non usano gli ancoraggi di fiducia locali; solo l\'MCP locale')} <span class="mono">serve</span> ${t('reads them in advisory/strict mode. Use', 'li legge in modalità advisory/strict. Usa')} <span class="mono">shared-memory keys anchor-status &lt;key-id&gt; --json</span> ${t('for explicit anchor status (matched / absent / mismatch / error / key_missing).', 'per lo stato esplicito dell\'ancoraggio (matched / absent / mismatch / error / key_missing).')}</p></details></div>
  </section>`;
  return `${summary}${collections}${keys}${demo ? '' : cliBlock(t)}`;
}

export function mount(router, deps) {
  const render = async ({ verify, error, status = 200 }) => {
    const t = tr(deps.language);
    const principal = await deps.historyPrincipal(await deps.principal());
    const model = await deps.readModel.trustCenterModel(deps.db, principal, {
      attestationMode: deps.attestationMode, verify
    });
    return deps.render({ title: t('Trust Center', 'Trust Center'), section: 'trust', index: `(09) ${t('Trust Center', 'Trust Center')}`, heading: t('Trust Center', 'Trust Center'),
      description: t('<span class="marker">What is actually signed, verified and contested</span> in this local file, with explicit not-checked states and no key or biometric access.', '<span class="marker">Cosa è davvero firmato, verificato e contestato</span> in questo file locale, con stati espliciti di non verificato e senza accesso a chiavi o biometria.'),
      body: renderTrust(t, { csrf: deps.csrf, model, demo: deps.options.demo }), error }, { status });
  };

  router.get('/trust', async () => render({ verify: false }));

  router.post('/trust/verify', async () => {
    let error, status = 200;
    try { return await render({ verify: true }); }
    catch (e) {
      const described = deps.errors.describeError(e, deps.language);
      if (described.status >= 500) throw e;
      error = described.message; status = described.status;
      return render({ verify: false, error, status });
    }
  });
}
