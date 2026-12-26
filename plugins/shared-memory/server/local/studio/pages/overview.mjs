/** Overview dashboard: needs attention, recent current facts, chain outcome vs trust signals, health, file and shortcuts. */
import { esc, text, factHref, link, pill, emptyState, metaList, tableWrap, timestamp, clip } from '../components.mjs';
import { noticeFrom } from '../layout.mjs';

export const nav = { id: 'overview', label: 'Overview', href: '/', order: 5 };

const pick = (n, one, many) => (Number(n) === 1 ? one : many);
const bytesText = (n, t) => n === null ? t('unknown', 'sconosciuta') : n < 1024 ? `${n} ${t('bytes', 'byte')}` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`;

const CHAIN_KIND = { verified: 'current', partial: 'pending', unsigned: '', tampered: 'danger', deferred: 'pending', not_checked: 'stale', no_data: 'stale' };
const CHAIN_LABEL = { verified: 'verified', partial: 'partial', unsigned: 'unsigned', tampered: 'tampered', deferred: 'deferred', not_checked: 'not checked', no_data: 'no data' };
const CHAIN_LABEL_IT = { verified: 'verificata', partial: 'parziale', unsigned: 'non firmata', tampered: 'manomessa', deferred: 'rinviata', not_checked: 'non verificata', no_data: 'nessun dato' };
const chainLabel = (status, t) => t(CHAIN_LABEL[status], CHAIN_LABEL_IT[status]);

function chainSummary(m, t) {
  const trust = m.trust;
  const cols = Array.isArray(trust?.collections) ? trust.collections : [];
  const sum = key => cols.reduce((n, c) => n + (Number(c[key]) || 0), 0);
  const verified = sum('verified_count'), unsigned = sum('unsigned_count'), redacted = sum('purged_count'), purges = sum('verified_purge_count');
  const events = verified + unsigned + redacted + purges;
  if (!trust) return { status: 'not_checked', events,
    hint: t('Chain verification was not checked or is unavailable for this file. Unknown is not reported as unsigned or as a healthy state.', 'La verifica della catena non è stata eseguita o non è disponibile per questo file. Lo stato sconosciuto non è segnalato come non firmato né come stato sano.') };
  if (trust.status === 'deferred') return { status: 'deferred', events,
    hint: t(`Full chain verification is deferred above the per-request history budget (${trust.limit} collection/row units). Open Trust Center and select Run full verification.`, `La verifica completa della catena è rinviata oltre il limite di cronologia per richiesta (${trust.limit} unità collezione/riga). Apri Trust Center e scegli Esegui verifica completa.`) };
  const status = Object.hasOwn(CHAIN_LABEL, trust.status) ? trust.status : 'not_checked';
  if (status === 'verified' && events === 0) return { status: 'no_data', events,
    hint: t('No signed receipt or purge events are recorded yet, so there is no verified chain outcome to report.', 'Non è ancora registrata alcuna ricevuta firmata né evento di eliminazione, quindi non c’è un esito verificato della catena da riportare.') };
  const hints = {
    verified: t('Every checked receipt and purge chain link verified, with no unsigned records.', 'Ogni anello controllato della catena di ricevute ed eliminazioni è verificato, senza record non firmati.'),
    partial: t('Some signed records verify, but unsigned or incomplete history remains. Treat this as a partial chain outcome, not as fully verified.', 'Alcuni record firmati risultano verificati, ma restano cronologia non firmata o incompleta. Considera questo un esito parziale della catena, non una verifica completa.'),
    unsigned: t('Unsigned receipt or purge events exist; those records have no verified signature chain. Unsigned is not used as a fallback for an unknown state.', 'Esistono ricevute o eventi di eliminazione non firmati; questi record non hanno una catena di firme verificata. “Non firmato” non è usato come ripiego per uno stato sconosciuto.'),
    tampered: t('At least one signed chain does not match the stored data. Do not trust this file until you know why.', 'Almeno una catena firmata non corrisponde ai dati archiviati. Non fidarti di questo file finché non ne conosci il motivo.'),
    not_checked: t('The chain verification status is unknown; it is not reported as unsigned or as a healthy state.', 'Lo stato della verifica della catena è sconosciuto; non è segnalato come non firmato né come stato sano.')
  };
  return { status, verified, unsigned, redacted, purges, events, hint: hints[status] };
}

/** Combined Ledger integrity panel: chain outcome and trust signals kept visually separate as two h3 sub-sections. */
function trustPanel(m, t) {
  const chain = chainSummary(m, t);
  const showHint = chain.status === 'not_checked' || chain.status === 'deferred' || chain.status === 'tampered';
  const countsText = chain.verified === undefined ? '' : ` <span class="muted small">${t(
    `${chain.verified} ${pick(chain.verified, 'verified receipt', 'verified receipts')}, ${chain.unsigned} ${pick(chain.unsigned, 'unsigned event', 'unsigned events')}, ${chain.redacted} ${pick(chain.redacted, 'verified redacted receipt', 'verified redacted receipts')}, ${chain.purges} ${pick(chain.purges, 'verified purge event', 'verified purge events')}`,
    `${chain.verified} ${pick(chain.verified, 'ricevuta verificata', 'ricevute verificate')}, ${chain.unsigned} ${pick(chain.unsigned, 'evento non firmato', 'eventi non firmati')}, ${chain.redacted} ${pick(chain.redacted, 'ricevuta oscurata verificata', 'ricevute oscurate verificate')}, ${chain.purges} ${pick(chain.purges, 'evento di eliminazione verificato', 'eventi di eliminazione verificati')}`
  )}</span>`;
  const conflictLine = m.conflictsUnavailable
    ? `${pill(t('not checked', 'non verificato'), 'stale')} ${t('Explicit conflict detection was unavailable for this request.', 'Il rilevamento dei conflitti espliciti non era disponibile per questa richiesta.')}`
    : `<span class="mono">${esc(String(m.explicitConflicts))}</span> ${t(
      pick(m.explicitConflicts, 'explicitly contested fact among eligible current facts', 'explicitly contested facts among eligible current facts'),
      pick(m.explicitConflicts, 'fatto esplicitamente contestato tra i fatti correnti idonei', 'fatti esplicitamente contestati tra i fatti correnti idonei')
    )}${m.explicitConflicts > 0 ? ` ${pill(t('review', 'da rivedere'), 'pending')}` : ''}.`;
  const historyScope = `<p class="muted small">${t('History scope', 'Ambito della cronologia')}: ${m.auditNames.length ? m.auditNames.map(text).join(', ') : t('no authorized collections', 'nessuna collezione autorizzata')}. ${t('This may include collections with no current facts.', 'Può includere collezioni senza fatti correnti.')}</p>`;
  const chainCaveat = showHint ? '' : `<p class="muted small">${esc(chain.hint)}</p>`;
  const signalsCaveat = `<p class="muted small">${t('A verified chain does not make every fact trusted: fact trust also needs checked evidence and no explicit conflict. This Overview does not run per-fact trust verification; Health conflict hints are lexical and separate. Use Trust Center for the full read-only view.', 'Una catena verificata non rende affidabile ogni fatto: la fiducia nel fatto richiede anche evidenze verificate e nessun conflitto esplicito. Questa Panoramica non esegue la verifica di fiducia per singolo fatto; i suggerimenti di conflitto di Salute sono lessicali e separati. Usa il Trust Center per la vista completa in sola lettura.')}</p>`;
  return `<section class="panel" aria-labelledby="trust-h"><div class="panel-head"><h2 id="trust-h">${t('Ledger integrity', 'Integrità del registro')}</h2>${link('/trust', t('Open Trust Center', 'Apri Trust Center'))}</div>
    <div class="report-section" aria-labelledby="chain-h"><h3 id="chain-h">${t('Chain outcome', 'Esito della catena')}</h3>
      <p>${pill(chainLabel(chain.status, t), CHAIN_KIND[chain.status])}${countsText}</p>
      ${showHint ? `<p class="muted small">${esc(chain.hint)}</p>` : ''}
      <p class="muted small"><strong>${t('Chain outcome only.', 'Solo esito della catena.')}</strong> ${t('It is not a statement of fact-level trust: trust also depends on checked evidence and explicit conflicts. Open Trust Center for the separate trust view.', 'Non è un giudizio di fiducia sul singolo fatto: la fiducia dipende anche dalle evidenze verificate e dai conflitti espliciti. Apri Trust Center per la vista di fiducia separata.')}</p></div>
    <div class="report-section" aria-labelledby="trust-signals-h"><h3 id="trust-signals-h">${t('Trust signals (separate from chain outcome)', 'Segnali di fiducia (separati dall’esito della catena)')}</h3>
      <p>${conflictLine}</p></div>
    <details class="about-view"><summary>${t('About ledger integrity', 'Informazioni sull’integrità del registro')}</summary>${historyScope}${chainCaveat}${signalsCaveat}</details></section>`;
}

function needsAttention(m, t) {
  const items = [];
  const chain = chainSummary(m, t);
  const OT = t('Open Trust Center', 'Apri Trust Center'), OI = t('Open Inbox', 'Apri Inbox'), OH = t('Open Health', 'Apri Salute');
  const incomplete = Number(m.healthSummary.relations_incomplete || 0);
  if (chain.status === 'tampered') items.push(['danger', t('tampered', 'manomessa'), t('Signed chain does not match stored data.', 'La catena firmata non corrisponde ai dati archiviati.'), '/trust', OT]);
  if (m.totals.blocked > 0) items.push(['danger', String(m.totals.blocked), t(pick(m.totals.blocked, 'proposal cannot apply (outdated version or conflict).', 'proposals cannot apply (outdated version or conflict).'), pick(m.totals.blocked, 'proposta non applicabile (versione obsoleta o conflitto).', 'proposte non applicabili (versione obsoleta o conflitto).')), '/inbox', OI]);
  if (m.totals.pending > 0) items.push(['pending', String(m.totals.pending), t(pick(m.totals.pending, 'pending proposal waiting for review.', 'pending proposals waiting for review.'), pick(m.totals.pending, 'proposta in sospeso in attesa di revisione.', 'proposte in sospeso in attesa di revisione.')), '/inbox', OI]);
  if (m.conflictsUnavailable) items.push(['stale', t('not checked', 'non verificato'), t('Explicit conflict detection was unavailable for this request.', 'Il rilevamento dei conflitti espliciti non era disponibile per questa richiesta.'), '/trust', OT]);
  else if (m.explicitConflicts > 0) items.push(['pending', String(m.explicitConflicts), t(pick(m.explicitConflicts, 'explicitly contested fact among eligible current facts.', 'explicitly contested facts among eligible current facts.'), pick(m.explicitConflicts, 'fatto esplicitamente contestato tra i fatti correnti idonei.', 'fatti esplicitamente contestati tra i fatti correnti idonei.')), '/trust', OT]);
  if (m.healthSummary.findings > 0) items.push(['pending', String(m.healthSummary.findings), t(pick(m.healthSummary.findings, 'health finding from lexical checks.', 'health findings from lexical checks.'), pick(m.healthSummary.findings, 'segnalazione di salute dai controlli lessicali.', 'segnalazioni di salute dai controlli lessicali.')), '/health', OH]);
  if (m.healthPartial) items.push(['pending', t('partial', 'parziale'), t(`relation analysis is incomplete in ${incomplete} ${pick(incomplete, 'collection', 'collections')}.`, `l’analisi delle relazioni è incompleta in ${incomplete} ${pick(incomplete, 'collezione', 'collezioni')}.`), '/health', OH]);
  if (chain.status === 'partial') items.push(['pending', t('partial', 'parziale'), t(`chain verification is partial: ${chain.verified} verified, ${chain.unsigned} unsigned.`, `la verifica della catena è parziale: ${chain.verified} verificati, ${chain.unsigned} non firmati.`), '/trust', OT]);
  else if (chain.status === 'unsigned') items.push(['pending', t('unsigned', 'non firmata'), t(`${chain.unsigned} unsigned receipt/purge ${pick(chain.unsigned, 'event is', 'events are')} not covered by a verified signature chain.`, `${chain.unsigned} ${pick(chain.unsigned, 'evento di ricevuta/eliminazione non firmato non è coperto', 'eventi di ricevuta/eliminazione non firmati non sono coperti')} da una catena di firme verificata.`), '/trust', OT]);
  else if (chain.status === 'deferred') items.push(['pending', t('deferred', 'rinviata'), t('full chain verification is deferred above the per-request history budget.', 'la verifica completa della catena è rinviata oltre il limite di cronologia per richiesta.'), '/trust', OT]);
  else if ((chain.status === 'not_checked' || chain.status === 'no_data') && (m.totals.facts > 0 || m.totals.pending > 0 || chain.events > 0)) {
    items.push(['stale', chainLabel(chain.status, t), t('chain verification has no verified outcome to report.', 'la verifica della catena non ha un esito verificato da riportare.'), '/trust', OT]);
  }
  const body = items.length
    ? `<ul class="content-list">${items.map(([kind, label, textValue, href, linkText]) =>
      `<li>${pill(label, kind)} ${esc(textValue)} ${link(href, linkText)}</li>`).join('')}</ul>`
    : `<p class="muted">${t('No attention items were raised by the checks that ran. This is not an all-clear: review partial, deferred, not-checked and no-data states below.', 'I controlli eseguiti non hanno segnalato elementi da guardare. Non è un via libera: controlla qui sotto gli stati parziali, rinviati, non verificati e senza dati.')}</p>`;
  return `<section class="panel" id="attention" aria-labelledby="attention-h"><div class="panel-head"><h2 id="attention-h">${t('Needs attention', 'Richiede attenzione')}</h2>${pill(t(`${items.length} ${pick(items.length, 'item', 'items')}`, `${items.length} ${pick(items.length, 'elemento', 'elementi')}`), items.length ? 'pending' : 'stale')}</div>${body}</section>`;
}

function recentPanel(m, t) {
  if (m.recentSnapshotChanged) return `<section class="panel" aria-labelledby="recent-h"><h2 id="recent-h">${t('Recent current facts', 'Fatti correnti recenti')}</h2>
    <p class="notice notice-warn" role="status">${t('Recent facts withheld: the ledger changed, a fact expired, or the read snapshot could not be confirmed. Refresh Overview to try again.', 'Fatti recenti non mostrati: il registro è cambiato, un fatto è scaduto o non è stato possibile confermare l’istantanea di lettura. Aggiorna la Panoramica per riprovare.')}</p></section>`;
  const notes = [];
  if (m.effectiveMode === 'strict') {
    notes.push(m.strictRecentUnavailable
      ? `<p class="notice notice-warn" role="note"><strong>${t('Strict mode:', 'Modalità strict:')}</strong> ${t('recent current facts are hidden because full chain verification is deferred or unavailable. No content or identifiers are shown.', 'i fatti correnti recenti sono nascosti perché la verifica completa della catena è rinviata o non disponibile. Non vengono mostrati contenuti né identificatori.')}</p>`
      : `<p class="notice" role="note"><strong>${t('Strict mode:', 'Modalità strict:')}</strong> ${t('only current facts whose receipt was verified by the chain check are listed', 'sono elencati solo i fatti correnti la cui ricevuta è stata verificata dal controllo della catena')}${m.recentWithheldStrict > 0 ? `; ${esc(String(m.recentWithheldStrict))} ${t(pick(m.recentWithheldStrict, 'eligible current fact was withheld', 'eligible current facts were withheld'), pick(m.recentWithheldStrict, 'fatto corrente idoneo non mostrato', 'fatti correnti idonei non mostrati'))}` : ''}. ${t('Unverified, tampered, deleted, expired and out-of-grant facts are excluded.', 'I fatti non verificati, manomessi, eliminati, scaduti o fuori dalle autorizzazioni sono esclusi.')}</p>`);
  }
  if (m.recent.length) {
    const rows = m.recent.map(item => `<tr><td>${link(factHref(item.collection, item.id), item.id)}</td><td class="cell-text">${text(clip(item.content, 140))}</td><td>${text(item.collection)}</td><td class="mono">v${esc(String(item.version))}</td><td class="mono">${timestamp(item.recorded_at_utc ?? t('unknown', 'sconosciuta'))}</td></tr>`);
    return `<section class="panel" aria-labelledby="recent-h"><div class="panel-head"><h2 id="recent-h">${t('Recent current facts', 'Fatti correnti recenti')}</h2><span class="mono small muted">max ${esc(String(m.recentLimit))}</span></div>
      ${notes.join('')}${tableWrap([t('Fact', 'Fatto'), t('Content (excerpt)', 'Contenuto (estratto)'), t('Collection', 'Collezione'), t('Version', 'Versione'), t('Recorded', 'Registrato')], rows)}
      <p class="muted small">${t('Derived from eligible current canonical facts already loaded for this dashboard, newest recorded first; this is not an audit log. Deleted, expired, not-yet-valid, out-of-grant and strict-withheld facts are not shown.', 'Ricavato dai fatti canonici correnti idonei già caricati per questa dashboard, dal più recente; non è un registro di audit. I fatti eliminati, scaduti, non ancora validi, fuori dalle autorizzazioni o trattenuti in modalità strict non vengono mostrati.')}</p></section>`;
  }
  return `<section class="panel" aria-labelledby="recent-h"><h2 id="recent-h">${t('Recent current facts', 'Fatti correnti recenti')}</h2>
    ${notes.join('')}<p class="muted">${t('No eligible current facts to list. Eligible means authorized, current, not deleted, valid now and, in strict mode, verified.', 'Nessun fatto corrente idoneo da elencare. Idoneo significa autorizzato, corrente, non eliminato, valido adesso e, in modalità strict, verificato.')}</p>
    <p class="muted small">${t('This is not an audit log; nothing is invented when no eligible current fact is available.', 'Non è un registro di audit; non viene inventato nulla quando non ci sono fatti correnti idonei.')}</p></section>`;
}

export function mount(router, deps) {
  router.get('/', async ({ url }) => {
    const t = (en, it) => deps.language === 'it' ? it : en;
    const principal = await deps.principal();
    const prepared = await deps.readModel.overviewModel(deps.db, principal, {
      attestationMode: deps.attestationMode, historyPrincipal: await deps.historyPrincipal(principal)
    });
    const m = prepared.publish();
    const empty = m.totals.facts === 0 && m.totals.pending === 0;
    const stats = `<dl class="stats" aria-label="${t('Totals', 'Totali')}">
      <div class="stat"><dt>${t('Facts', 'Fatti')}</dt><dd>${m.totals.facts}<small class="muted"> / ${m.totals.capacity}</small></dd></div>
      <div class="stat"><dt>${t('Waiting proposals', 'Proposte in attesa')}</dt><dd>${m.totals.pending}</dd></div>
      <div class="stat"><dt>${t('Cannot apply', 'Non applicabili')}</dt><dd>${m.totals.blocked}</dd></div>
      <div class="stat"><dt>${t('Health findings', 'Segnalazioni di salute')}</dt><dd>${m.healthSummary.findings}</dd></div></dl>`;
    const rows = m.collections.map(c => `<tr><th scope="row">${link(`/library?collection=${encodeURIComponent(c.name)}`, c.name)}</th><td>${c.facts} ${t('of', 'di')} ${c.capacity}</td><td>${c.pending ? link(`/inbox?collection=${encodeURIComponent(c.name)}`, String(c.pending)) : '0'}</td><td>${c.blocked}</td></tr>`);
    const h = m.healthSummary;
    const partialCollections = Number(h.relations_incomplete || 0);
    const healthLine = m.healthChecked === 0
      ? t('No facts to check yet.', 'Ancora nessun fatto da controllare.')
      : h.findings
        ? t(
          `${h.findings} ${pick(h.findings, 'item', 'items')} to look at: ${h.duplicates} ${pick(h.duplicates, 'duplicate', 'duplicates')}, ${h.possible_conflicts} ${pick(h.possible_conflicts, 'possible conflict', 'possible conflicts')}, ${h.expired} expired, ${h.expiring_soon} expiring soon, ${h.not_yet_valid} not yet valid, ${h.possibly_stale} possibly stale${partialCollections ? `, relation analysis incomplete in ${partialCollections} ${pick(partialCollections, 'collection', 'collections')}` : ''}.`,
          `${h.findings} ${pick(h.findings, 'elemento', 'elementi')} da guardare: ${h.duplicates} ${pick(h.duplicates, 'duplicato', 'duplicati')}, ${h.possible_conflicts} ${pick(h.possible_conflicts, 'possibile conflitto', 'possibili conflitti')}, ${h.expired} ${pick(h.expired, 'scaduto', 'scaduti')}, ${h.expiring_soon} in scadenza a breve, ${h.not_yet_valid} ${pick(h.not_yet_valid, 'non ancora valido', 'non ancora validi')}, ${h.possibly_stale} ${pick(h.possibly_stale, 'forse obsoleto', 'forse obsoleti')}${partialCollections ? `, analisi delle relazioni incompleta in ${partialCollections} ${pick(partialCollections, 'collezione', 'collezioni')}` : ''}.`
        )
        : t(
          `No lexical findings with the default settings across ${m.healthChecked} ${pick(m.healthChecked, 'fact', 'facts')} checked. This is a lexical hint, not a trust verdict.`,
          `Nessuna segnalazione lessicale con le impostazioni predefinite su ${m.healthChecked} ${pick(m.healthChecked, 'fatto controllato', 'fatti controllati')}. È un suggerimento lessicale, non un verdetto di fiducia.`
        );
    const goTo = empty
      ? `<section aria-labelledby="go-h"><h2 id="go-h">${t('Go to', 'Vai a')}</h2><ul class="quick-links">
        <li><a href="/start">${t('Getting started', 'Per iniziare')}<small>${t('Connect a client, propose, review, inspect', 'Collega un client, proponi, rivedi, ispeziona')}</small></a></li>
        <li><a href="/inbox">${t('Inbox', 'Inbox')}<small>${t(`${m.pending} waiting for you`, `${m.pending} in attesa di te`)}</small></a></li>
        <li><a href="/library">${t('Library', 'Libreria')}<small>${t('Search, read, edit, history', 'Cerca, leggi, modifica, cronologia')}</small></a></li></ul></section>`
      : `<p class="small">${link('/start', t('Getting started', 'Per iniziare'))}</p>`;
    const body = `${empty ? emptyState(t('Nothing here yet', 'Ancora niente qui'), t('New here? Follow <a href="/start">Getting started</a>: connect a client, propose a fictional preference, review it in Inbox and find it in Inspector. Or <a href="/library">add a fact in Library</a>, <a href="/settings/import">import a Markdown file</a>, or ask an assistant to propose one; proposals appear in the <a href="/inbox">Inbox</a>.', 'Sei nuovo? Segui <a href="/start">Per iniziare</a>: collega un client, proponi una preferenza fittizia, rivedila nell’Inbox e trovala in Inspector. Oppure <a href="/library">aggiungi un fatto nella Libreria</a>, <a href="/settings/import">importa un file Markdown</a> o chiedi a un assistente di proporne uno; le proposte compaiono nell’<a href="/inbox">Inbox</a>.')) : ''}
      ${needsAttention(m, t)}${stats}${recentPanel(m, t)}${trustPanel(m, t)}
      <section class="panel" aria-labelledby="file-h"><div class="panel-head"><h2 id="file-h">${t('Local memory file', 'File di memoria locale')}</h2>${link('/settings', t('Settings', 'Impostazioni'))}</div>
         ${metaList([[t('Database', 'Database'), `<span class="mono">${text(m.database)}</span>`], [t('Size', 'Dimensione'), esc(bytesText(m.bytes, t))], ['Node', esc(m.node)], [t('Last write', 'Ultima scrittura'), timestamp(m.recentHint.last_write_utc ?? (m.recentHint.last_write_checked ? t('none yet', 'nessuna finora') : t('not checked', 'non verificata')))]])}
        <p class="muted small"><strong>${t('Local only.', 'Solo locale.')}</strong> ${deps.preview ? t('This page stays on this computer. The effect preview in the Inbox sends notes to a model, only when you ask.', 'Questa pagina resta su questo computer. L’anteprima dell’effetto nell’Inbox invia le note a un modello, solo quando lo chiedi.') : t('This page and everything it shows stay on this computer. There is no cloud service in Studio.', 'Questa pagina e tutto ciò che mostra restano su questo computer. In Studio non c’è alcun servizio cloud.')}</p></section>
      <section aria-labelledby="col-h"><h2 id="col-h">${t('Collections', 'Collezioni')}</h2>
        ${tableWrap([t('Collection', 'Collezione'), t('Facts', 'Fatti'), t('Waiting', 'In attesa'), t('Cannot apply', 'Non applicabili')], rows)}</section>
      <section class="panel" aria-labelledby="health-h"><div class="panel-head"><h2 id="health-h">${t('Health', 'Salute')}</h2>${link('/health', t('Open Health', 'Apri Salute'))}</div>
        <p>${healthLine}</p>
        ${partialCollections ? `<p class="notice" role="note"><strong>${t('Partial relation analysis.', 'Analisi delle relazioni parziale.')}</strong> ${t(`Duplicate/conflict results are incomplete for ${partialCollections} ${pick(partialCollections, 'collection', 'collections')}; an empty or short list does not prove there are no matches. <a href="/health">Open Health</a> for the reason.`, `I risultati su duplicati/conflitti sono incompleti per ${partialCollections} ${pick(partialCollections, 'collezione', 'collezioni')}; un elenco vuoto o breve non prova che non ci siano corrispondenze. <a href="/health">Apri Salute</a> per il motivo.`)}</p>` : ''}
        <p class="muted small">${t('Lexical hints only. Nothing is changed for you.', 'Solo suggerimenti lessicali. Nulla viene modificato per te.')}</p></section>
      ${goTo}`;
    return deps.render({ title: t('Overview', 'Panoramica'), section: 'overview', index: `(05) ${t('Overview', 'Panoramica')}`, heading: 'Memory Studio',
      description: t('<span class="marker">Assistants propose, you review.</span> Everything here reads your local SQLite file.', '<span class="marker">Gli assistenti propongono, tu controlli.</span> Tutto ciò che vedi qui legge il tuo file SQLite locale.'), body, notice: noticeFrom(url.searchParams, deps.language) });
  });
}
