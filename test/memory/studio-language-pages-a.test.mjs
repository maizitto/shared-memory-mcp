/** Italian localization of Overview, Health, Activity and Context: translated prose, untouched data, escaped injection. */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as overview from '../../local/studio/pages/overview.mjs';
import * as health from '../../local/studio/pages/health.mjs';
import * as activity from '../../local/studio/pages/activity.mjs';
import * as context from '../../local/studio/pages/context.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
beforeEach(async () => { t = await studio({ pages: [overview, health, activity, context] }); });
afterEach(async () => { await t.cleanup(); });
const save = (id, content, extra = {}, collection = 'shared') => saveFactDirect(t.db, owner, { collection, fact_id: id, content, expected_version: 0, ...extra });
const it = path => t.get(path, { headers: { cookie: `${t.cookie}; sm_studio_language=it` } }).then(r => r.text());
const en = path => t.get(path).then(r => r.text());
const main = html => /<main[\s\S]*<\/main>/.exec(html)?.[0] ?? html;

test('Overview: empty state, stats and sections are Italian; English is unchanged', async () => {
  const html = main(await it('/'));
  for (const s of [/Panoramica/, /Gli assistenti propongono, tu controlli/, /Ancora niente qui/, /Richiede attenzione/, /Proposte in attesa/, /Non applicabili/,
    /Integrità del registro/, /Fatti correnti recenti/, /Segnali di fiducia/, /File di memoria locale/, /Vai a/, /Solo locale/, /Apri Health|Apri Salute/]) assert.match(html, s);
  assert.doesNotMatch(html, /Needs attention|Nothing here yet|Waiting proposals|Ledger integrity|Go to</);
  const english = await en('/');
  assert.match(english, /Needs attention/);
  assert.match(english, /Assistants propose, you review\./);
  assert.match(english, /Ledger integrity/);
  assert.doesNotMatch(main(english), /Richiede attenzione|Panoramica/);
  for (const href of ['/start', '/library', '/inbox', '/health', '/trust', '/settings']) assert.match(html, new RegExp(`href="${href}"`));
  const goSection = /<section aria-labelledby="go-h">[\s\S]*?<\/section>/.exec(html)?.[0] ?? '';
  assert.deepEqual([...goSection.matchAll(/<a href="([^"]+)"/g)].map(m => m[1]), ['/start', '/inbox', '/library']);
});

test('Overview: facts, collection names and ids are identical in both languages and injection stays escaped', async () => {
  await save('plan.one', `Fictional note ${XSS}`);
  const itHtml = await it('/'), enHtml = await en('/');
  assert.match(itHtml, /plan\.one/);
  assert.match(itHtml, /Fatti correnti recenti/);
  assert.match(itHtml, /<h2 id="col-h">Collezioni<\/h2>/);
  assert.match(itHtml, /<th scope="col">Fatto<\/th><th scope="col">Contenuto \(estratto\)<\/th><th scope="col">Collezione<\/th><th scope="col">Versione<\/th><th scope="col">Registrato<\/th>/);
  assert.match(itHtml, /<td class="cell-text">Fictional note /);
  assert.match(itHtml, /<th scope="row"><a href="\/library\?collection=shared">shared<\/a><\/th>/);
  assert.match(enHtml, /<th scope="row"><a href="\/library\?collection=shared">shared<\/a><\/th>/);
  assert.match(itHtml, /1 di \d+/);
  assert.doesNotMatch(itHtml, /aria-labelledby="go-h"/, 'Go to grid is hidden on non-empty Italian Overview');
  assert.match(itHtml, /<p class="small"><a href="\/start">Per iniziare<\/a><\/p>/);
  assert.match(itHtml, /<details class="about-view"><summary>Informazioni sull’integrità del registro<\/summary>/);
  assertNoRawXss(assert, itHtml);
});

test('Health: Italian form, empty state and findings; identifiers unchanged', async () => {
  let html = main(await it('/health'));
  for (const s of [/Suggerimenti, non verdetti/, /Sola lettura/, /Obsoleto dopo \(giorni\)/, /In scadenza entro \(giorni\)/, /Controlla/, /Nessuna segnalazione/, /Impostazioni di Salute/]) assert.match(html, s);
  assert.doesNotMatch(html, /Hints, not verdicts|Stale after/);
  assert.match(html, /<details class="report-section"><summary>Controlli senza segnalazioni \(6\)<\/summary><dl class="meta">/);
  assert.match(html, /<details class="about-view"><summary>Informazioni su questi controlli<\/summary>/);
  await save('dup.a', 'The fictional garden gate is painted green every spring season.');
  await save('dup.b', 'The fictional garden gate is painted green every spring season.');
  await save('exp.old', 'Short lived fictional note.', { expires_at: '2020-01-01T00:00:00Z' }).catch(() => {});
  html = main(await it('/health?collection=shared'));
  assert.match(html, /Duplicati \(1\)/);
  assert.match(html, /identico/);
  assert.match(html, /fatti controllati/);
  assert.match(html, /dup\.a/);
  assert.match(html, /<h3 id="zero-shared">Controllati, nessuna segnalazione<\/h3><dl class="meta">/);
  assert.doesNotMatch(html, /Nessuno\./);
  assert.ok(html.indexOf('Verifica delle attestazioni') > html.indexOf('aria-labelledby="h-shared"'));
  const english = main(await en('/health?collection=shared'));
  assert.match(english, /Duplicates \(1\)/);
  assert.match(english, /facts checked/);
  assert.match(english, /dup\.b/);
  assert.doesNotMatch(english, /Duplicati|identico/);
});

test('Health: invalid input keeps the (shared) error and the Italian chrome', async () => {
  const response = await t.get('/health?stale_days=abc', { headers: { cookie: `${t.cookie}; sm_studio_language=it` } });
  const html = await response.text();
  assert.equal(response.status, 400);
  assert.match(html, /Obsoleto dopo/);
});

test('Activity: banner, form, baseline and entries are Italian; ids, cursors and content are not', async () => {
  let html = main(await it('/activity'));
  for (const s of [/Attività è un registro delle modifiche, non un audit\./, /Punto di partenza/, /Mostra le modifiche da questo punto/, /Mostra gli ultimi 7 giorni/,
    /<label for="since">Da<\/label>/, /Voci per pagina/, /Scegli cosa mostrare/, /cursore successivo/, />Mostra</]) assert.match(html, s);
  const cursor = /cursore successivo: ([A-Za-z0-9_-]+)</.exec(html)[1];
  assert.equal(cursor, /next cursor: ([A-Za-z0-9_-]+)</.exec(await en('/activity'))[1]);
  await save('feed.one', `line one\nline ${XSS}`);
  html = await it(`/activity?collection=shared&cursor=${cursor}`);
  assert.match(html, /Modifiche dal cursore/);
  assert.match(html, /feed\.one/);
  assert.match(html, /Origine/);
  assert.match(html, /Valido fino al/);
  assert.match(html, /Nessuna scadenza/);
  assert.match(html, /Sei aggiornato\./);
  assert.match(html, /creato/);
  assertNoRawXss(assert, html);
  const english = await en(`/activity?collection=shared&cursor=${cursor}`);
  assert.match(english, /Changes since the cursor/);
  assert.match(english, /You are caught up\./);
  assert.doesNotMatch(main(english), /Modifiche dal cursore|Sei aggiornato/);
});

test('Activity: invalid cursor shows Italian restart link', async () => {
  const html = await it('/activity?collection=shared&cursor=bogus');
  assert.match(html, /Crea un nuovo punto di partenza/);
});

test('Context: form, empty prompt, result and stats are Italian; text block unchanged', async () => {
  let html = main(await it('/context'));
  for (const s of [/Anteprima del compilatore non verificata/, /Argomento \(facoltativo\)/, /Budget \(token stimati\)/, />Compila</, /Scegli una collezione, un argomento facoltativo/, /Impostazioni del contesto/]) assert.match(html, s);
  await save('ctx.one', 'Fictional gardening note for the context preview.');
  const path = '/context?collection=shared&topic=&budget=2000';
  html = await it(path);
  for (const s of [/Risultato/, /Token stimati/, /Inclusi/, /Esclusi per budget/, /Ripetuti, rimossi/, /entro il budget/, /Copia testo/, /Il conteggio dei token è una stima/]) assert.match(html, s);
  const pre = h => /<pre id="context-text"[^>]*>([\s\S]*?)<\/pre>/.exec(h)[1];
  const english = await en(path);
  assert.equal(pre(html), pre(english));
  assert.match(pre(html), /ctx\.one/);
  assert.match(english, /Estimated tokens/);
  assert.doesNotMatch(main(english), /Risultato|Compila/);
  const legacy = await it('/context?collection=shared&topic=&budget=');
  assert.match(legacy, /Nessun budget: questo è il testo legacy/);
});

test('Context: strict mode notice is Italian', async () => {
  await t.cleanup();
  t = await studio({ pages: [context], attestationMode: 'strict' });
  const html = await it('/context');
  assert.match(html, /L’anteprima autonoma del Contesto non è disponibile in modalità strict\./);
  assert.match(html, /href="\/inspector"/);
});
