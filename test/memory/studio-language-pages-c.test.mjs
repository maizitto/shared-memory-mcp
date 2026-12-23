/** Italian localization of Inspector and Trust Center: prose is translated, data/identifiers/commands are not. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { studio, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as inspector from '../../local/studio/pages/inspector.mjs';
import * as trust from '../../local/studio/pages/trust.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
const IT = 'sm_studio_language=it';
const itHeaders = t => ({ cookie: `${t.cookie}; ${IT}` });
const getIt = (t, path) => t.get(path, { headers: itHeaders(t) });
const postIt = (t, path, fields) => t.post(path, fields, { headers: itHeaders(t) });
const preformatted = html => [...html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)].map(match => match[1]);
const monos = html => [...html.matchAll(/<span class="mono[^"]*">([\s\S]*?)<\/span>/g)].map(match => match[1].replace(/^(\d+) (?:key\(s\)|chiave\/i)$/, '$1 keys'));
const factLinks = html => [...html.matchAll(/href="(\/library\/[^"]*)"/g)].map(match => match[1]);

test('Inspector GET is Italian with the cookie, English by default, and routes/fields are unchanged', async () => {
  const t = await studio({ pages: [inspector] });
  try {
    const english = await (await t.get('/inspector')).text();
    const html = await (await getIt(t, '/inspector')).text();
    assert.match(english, /Memory Inspector/);
    assert.match(english, /Nothing inspected yet/);
    assert.match(html, /Memory Inspector/);
    assert.doesNotMatch(html, /Ispettore/);
    assert.match(html, /href="\/inspector" aria-current="page">Inspector<\/a>/);
    assert.match(html, /<dd>Inspector<\/dd>/);
    assert.match(html, /Guarda cosa restituisce davvero il motore/);
    assert.match(html, /<strong>Sola lettura\.<\/strong>/);
    assert.match(html, /Ancora nulla ispezionato/);
    assert.match(html, />Ispeziona<\/button>/);
    assert.match(html, /<label for="inspector-collection">Collezione<\/label>/);
    assert.match(html, /parole o un ID esatto/);
    assert.doesNotMatch(html, /Nothing inspected yet|See what the engine really returns/);
    for (const needle of [/action="\/inspector"/, /name="collection"/, /name="q"/, /name="budget"/, /name="mode"/, /name="csrf"/]) {
      assert.match(html, needle);
      assert.match(english, needle);
    }
  } finally { await t.cleanup(); }
});

test('Inspector POST search is Italian while ids, data, scores and identifiers stay identical to English', async () => {
  const t = await studio({ pages: [inspector] });
  try {
    await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'tea.pref', content: 'Fictional preference: green tea in the morning.', expected_version: 0, source: 'fictional fixture' });
    const fields = { collection: 'shared', q: 'green tea', mode: 'lexical', budget: '2000' };
    const englishRes = await t.post('/inspector', fields);
    const italianRes = await postIt(t, '/inspector', fields);
    assert.equal(englishRes.status, 200);
    assert.equal(italianRes.status, 200);
    const english = await englishRes.text();
    const html = await italianRes.text();
    assert.match(english, /Search result/);
    assert.match(english, /Returned candidates \(1\)/);
    for (const needle of [/Risultato della ricerca/, /Candidati restituiti \(1\)/, /Provenienza/, /Cosa ha restituito il motore/,
      /Testo restituito \(dati non attendibili\)/, /Firma, evidenze e conflitti effettivamente disponibili/, /Output del compilatore di contesto/,
      /Copia testo/, /Stato di fiducia/, /Modalità richiesta/, /La classifica è l'ordine restituito dal motore/, /Token stimati/, /Sola lettura/]) {
      assert.match(html, needle);
    }
    assert.doesNotMatch(html, /Returned candidates|Search result|What the engine returned|Context compiler output/);
    assert.deepEqual(preformatted(html).map(x => x.trim()).filter(Boolean), preformatted(english).map(x => x.trim()).filter(Boolean));
    assert.deepEqual(factLinks(html), factLinks(english));
    assert.ok(factLinks(html).length > 0);
    assert.match(html, /tea\.pref/);
    assert.deepEqual(monos(html), monos(english), 'identifiers, scores, channels and mode values are not translated');
    assert.match(html, /<span class="mono">lexical<\/span>/);
    assert.match(html, /Fictional preference: green tea in the morning\./);
  } finally { await t.cleanup(); }
});

test('Inspector Italian empty state and escaping of hostile query and content', async () => {
  const t = await studio({ pages: [inspector] });
  try {
    const none = await (await postIt(t, '/inspector', { collection: 'shared', q: 'nothing matches this words', mode: 'lexical', budget: '2000' })).text();
    assert.match(none, /Nessun candidato restituito/);
    assert.match(none, /Il motore non ha restituito candidati per questa query/);
    await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'xss.fact', content: `Fictional ${XSS} payload`, expected_version: 0, source: 'fictional fixture' });
    const html = await (await postIt(t, '/inspector', { collection: 'shared', q: `${XSS} payload`, mode: 'lexical', budget: '2000' })).text();
    assert.match(html, /Memory Inspector/);
    assert.doesNotMatch(html, /Ispettore/);
    assertNoRawXss(assert, html);
  } finally { await t.cleanup(); }
});

test('Trust Center GET is Italian, English by default, with commands and identifiers untouched', async () => {
  const t = await studio({ pages: [trust] });
  try {
    await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'trust.fixture', content: 'Fictional fact.', expected_version: 0, source: 'fictional fixture' });
    const english = await (await t.get('/trust')).text();
    const html = await (await getIt(t, '/trust')).text();
    assert.match(english, /Trust posture/);
    assert.match(english, /Run full verification/);
    for (const needle of [/Trust Center/, /Livello di fiducia/, /Esegui la verifica completa/, /Cosa è davvero firmato, verificato e contestato/,
      /Azioni sicure da terminale/, /Modalità di attestazione effettiva/, /Collezioni autorizzate \(ambito della cronologia\)/,
      /Solo riepilogo leggero: firme, ricevute/, /Riepilogo in sola lettura/, /Ancoraggi: non verificati/, /Chiavi pubbliche e revoche/]) {
      assert.match(html, needle);
    }
    assert.doesNotMatch(html, /Centro di fiducia|Ispettore|>Fiducia</);
    assert.match(html, /href="\/trust" aria-current="page">Trust Center<\/a>/);
    assert.match(html, /<dd>Trust Center<\/dd>/);
    assert.doesNotMatch(html, /Trust posture|Run full verification|Safe actions from a terminal/);
    assert.deepEqual(preformatted(html), preformatted(english), 'CLI commands are identical');
    assert.match(html, /shared-memory verify --strict/);
    assert.match(html, /action="\/trust\/verify"/);
    assert.deepEqual(monos(html), monos(english));
    assert.match(html, /not-checked|non verificat/);
  } finally { await t.cleanup(); }
});

test('Trust Center full verification POST is Italian and keeps verification wording no stronger than English', async () => {
  const t = await studio({ pages: [trust] });
  try {
    await saveFactDirect(t.db, owner, { collection: 'shared', fact_id: 'trust.fixture', content: 'Fictional fact.', expected_version: 0, source: 'fictional fixture' });
    const english = await (await t.post('/trust/verify')).text();
    const res = await postIt(t, '/trust/verify', {});
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /completata in questa richiesta \(sola lettura, non salvata\)/);
    assert.match(english, /completed on this request \(read-only, not stored\)/);
    assert.match(html, /Stato della catena/);
    assert.match(html, /Eventi non firmati/);
    assert.match(html, /Non firmati: --unsigned intenzionale/);
    assert.match(html, /Sono aggregati del database/);
    assert.doesNotMatch(html, /Unsigned events|Chain status/);
    assert.deepEqual(monos(html), monos(english));
    assert.deepEqual(factLinks(html), factLinks(english));
    // The chain here is unsigned: Italian must not claim a verified overall posture.
    const posture = /<span id="trust-posture">([\s\S]*?)<\/span><\/div>/;
    const englishPosture = posture.exec(english)[1];
    const italianPosture = posture.exec(html)[1];
    if (/>verified</.test(englishPosture)) assert.match(italianPosture, />verificato</);
    else assert.doesNotMatch(italianPosture, />verificato</);
    assert.equal(/pill-current/.test(italianPosture), /pill-current/.test(englishPosture));
    assertNoRawXss(assert, html);
  } finally { await t.cleanup(); }
});
