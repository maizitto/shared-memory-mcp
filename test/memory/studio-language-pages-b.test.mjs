/** Italian localization of Library, Inbox, Settings and Import/Export: prose is translated, data/identifiers/form semantics are not. */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { studio, assertNoRawXss, XSS } from './studio-testkit.mjs';
import * as library from '../../local/studio/pages/library.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';
import * as settings from '../../local/studio/pages/settings.mjs';
import * as transfer from '../../local/studio/pages/transfer.mjs';
import { saveFactDirect } from '../../local/studio/actions.mjs';
import { ownerPrincipal } from '../../local/runtime.mjs';

let t;
afterEach(async () => { await t?.cleanup(); t = null; });
const owner = ownerPrincipal({ collections: ['shared', 'aurora'] });
const IT = 'sm_studio_language=it';
const getIt = path => t.get(path, { headers: { cookie: `${t.cookie}; ${IT}` } });
const postIt = (path, fields) => t.post(path, fields, { headers: { cookie: `${t.cookie}; ${IT}` } });
const names = html => [...new Set([...html.matchAll(/\bname="([^"]*)"/g)].map(m => m[1]))].sort();
const hrefs = html => [...html.matchAll(/\b(?:href|action)="([^"]*)"/g)].map(m => m[1]);
const hiddenValues = html => [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(m => `${m[1]}=${m[2]}`).filter(v => !v.startsWith('csrf='));
const seed = (id, content) => saveFactDirect(t.db, owner, { collection: 'shared', fact_id: id, expected_version: '0', content, source: 'fixture' }, {});

test('Library list: Italian prose, English default intact, identifiers and form names unchanged, XSS escaped', async () => {
  t = await studio({ pages: [library] });
  await seed('garden.tomatoes', `Tomatoes in May ${XSS}`);
  const en = await (await t.get('/library')).text();
  const it = await (await getIt('/library')).text();
  assert.match(en, /Read, correct and trace/);
  assert.match(en, /Add a fact/);
  assert.doesNotMatch(en, /Libreria|Aggiungi un fatto/);
  for (const s of ['Leggi, correggi e traccia', 'Aggiungi un fatto', 'Nuovo fatto', 'Cerca', 'parole o un ID esatto', 'ID del fatto', 'Salva nuovo fatto', 'Validità \\(facoltativa\\)', 'Valido fino al', 'vuoto = nessuna scadenza', 'Link \\(JSON, facoltativo\\)']) assert.match(it, new RegExp(s), s);
  assert.deepEqual(names(it), names(en));
  assert.deepEqual(hrefs(it), hrefs(en));
  assert.deepEqual(hiddenValues(it), hiddenValues(en));
  assert.match(it, /garden\.tomatoes/);
  assertNoRawXss(assert, it);
  assert.match(it, /&#60;script&#62;/);
  const empty = await (await getIt('/library?q=zzzzqq')).text();
  assert.match(empty, /Nessun fatto corrispondente/);
});

test('Library detail, purge preview, failure and tombstone in Italian keep forms and CSRF semantics', async () => {
  t = await studio({ pages: [library] });
  await seed('plant.a', 'Alpha');
  const en = await (await t.get('/library/fact/shared/plant.a')).text();
  const it = await (await getIt('/library/fact/shared/plant.a')).text();
  for (const s of ['Testo corrente', 'Modifica', 'Elimina o cancella', 'Elimina questo fatto', 'Segna come eliminato', 'Cancella definitivamente', 'Cronologia', 'Viaggio nel tempo', 'Valido dal', 'Nessuna scadenza', 'Salva nuova versione', 'Versione 1 di 1']) assert.match(it, new RegExp(s), s);
  assert.deepEqual(names(it), names(en));
  assert.deepEqual(hrefs(it), hrefs(en));
  assert.deepEqual(hiddenValues(it), hiddenValues(en));
  assert.match(it, /name="csrf"/);
  assert.match(it, /name="confirm" value="delete"/);

  const preview = await postIt('/library/purge/preview', { collection: 'shared', fact_id: 'plant.a', expected_version: '1' });
  const pv = await preview.text();
  assert.match(pv, /Cancellare definitivamente\?/);
  assert.match(pv, /Conferma la cancellazione/);
  assert.match(pv, /name="confirm" value="permanent"/);
  assert.match(pv, /action="\/library\/purge\/confirm"/);

  const bad = await postIt('/library/save', { collection: 'shared', fact_id: 'plant.a', expected_version: '0', content: 'Beta' });
  assert.equal(bad.status, 409);
  const badHtml = await bad.text();
  assert.match(badHtml, /Non salvato/);
  assert.match(badHtml, /Il tuo testo è conservato qui sotto/);

  const failed = await postIt('/library/purge/confirm', { collection: 'shared', fact_id: 'plant.a', expected_version: '1', confirm: 'nope' });
  assert.match(await failed.text(), /Non eseguito/);

  await t.post('/library/delete', { collection: 'shared', fact_id: 'plant.a', expected_version: '1', confirm: 'delete' });
  const tomb = await (await getIt('/library/fact/shared/plant.a')).text();
  assert.match(tomb, /Eliminato\./);
  assert.match(tomb, /Lapide/);
  assert.match(tomb, /Cancella la cronologia definitivamente/);
});

test('Inbox in Italian: cards, buttons and empty state translated; digest, forms and identifiers unchanged', async () => {
  t = await studio({ pages: [inbox] });
  const emptyEn = await (await t.get('/inbox')).text();
  const emptyIt = await (await getIt('/inbox')).text();
  assert.match(emptyEn, /Nothing is waiting/);
  assert.match(emptyIt, /Nulla in attesa/);
  assert.match(emptyIt, /<h2>In attesa \(0\)<\/h2>/);
  assert.match(emptyIt, /Nulla diventa memoria finché non lo approvi/);

  const p = await t.propose('inbox.a', `Alpha ${XSS}`, { source: 'chat' });
  await t.propose('inbox.b', 'Bravo');
  const en = await (await t.get('/inbox')).text();
  const it = await (await getIt('/inbox')).text();
  for (const s of ['Approva e salva', 'Rifiuta', 'Modifica il testo prima di salvare', 'Salva il fatto modificato', 'Proposto da', 'Valido dal', 'Da rivedere entro', 'Testo proposto', 'Approva tutto ciò che è mostrato', 'Approva le 2 mostrate in shared', 'in attesa']) assert.match(it, new RegExp(s), s);
  assert.match(en, /Approve and save/);
  assert.doesNotMatch(en, /Approva e salva/);
  assert.deepEqual(names(it), names(en));
  assert.deepEqual(hrefs(it), hrefs(en));
  assert.deepEqual(hiddenValues(it), hiddenValues(en));
  assert.match(it, new RegExp(`name="expected_digest" value="${p.digest}"`));
  assertNoRawXss(assert, it);

  const fail = await postIt('/inbox/approve', { collection: 'shared', proposal_id: p.proposal_id, expected_digest: 'f'.repeat(64) });
  assert.equal(fail.status, 409);
  assert.match(await fail.text(), /Non eseguito[\s\S]*Torna all’Inbox/);
});

test('Settings in Italian: sections, tables and notes translated; commands, snippets and field names unchanged', async () => {
  t = await studio({ pages: [settings], ollamaModel: 'embed-test', ollamaHost: 'http://127.0.0.1:11434' });
  const en = await (await t.get('/settings')).text();
  const it = await (await getIt('/settings')).text();
  assert.match(en, /Your local setup/);
  assert.doesNotMatch(en, /La tua configurazione locale/);
  for (const s of ['La tua configurazione locale', 'Configurazione', 'Chiavi di firma', 'Nessuna chiave di firma per ora', 'Collega un assistente', 'Istruzioni per gli assistenti', 'Importa ed esporta', 'Ollama \\(facoltativo\\)', 'Verifica connessione', 'Ricostruisci gli embedding', 'File locale su questo computer', 'Sola lettura']) assert.match(it, new RegExp(s), s);
  assert.deepEqual(names(it), names(en));
  assert.deepEqual(hrefs(it), hrefs(en));
  const pre = html => [...html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)].map(m => m[1]);
  assert.deepEqual(pre(it), pre(en));
  assert.match(it, /shared-memory keys init/);
  assert.match(it, /shared-memory capacity --set N/);
  assert.match(it, /--collection name/);
});

test('Import and export in Italian: preview, confirm form and export links keep semantics', async () => {
  t = await studio({ pages: [transfer] });
  const en = await (await t.get('/settings/import')).text();
  const it = await (await getIt('/settings/import')).text();
  for (const s of ['Importa ed esporta', 'Importa Markdown', 'Nome file', 'Scegli un file \\(facoltativo\\)', 'Anteprima', 'Esporta', 'Download JSON', 'Download Markdown', 'Un’esportazione può contenere testo personale', 'Studio non offre il ripristino']) assert.match(it, new RegExp(s), s);
  assert.deepEqual(names(it), names(en));
  assert.deepEqual(hrefs(it), hrefs(en));
  assert.match(it, /placeholder="notes\.md"/);
  assert.match(it, /data-fill-textarea="imp-text"/);

  const md = `# Garden\n- Tomatoes in May\n\n${XSS}\n`;
  const before = await t.snapshot();
  const pv = await postIt('/settings/import/preview', { collection: 'shared', name: 'garden.md', text: md });
  assert.equal(pv.status, 200);
  const html = await pv.text();
  assert.match(html, /Anteprima: \d+ propost[ae]/);
  assert.match(html, /Non è stato salvato ancora nulla/);
  assert.match(html, /name="confirm" value="propose"/);
  assert.match(html, /action="\/settings\/import"/);
  assert.match(html, /Crea \d+ propost[ae]/);
  assertNoRawXss(assert, html);
  assert.equal(await t.snapshot(), before);

  const none = await postIt('/settings/import/preview', { collection: 'shared', name: 'x.md', text: '# Only a heading' });
  assert.match(await none.text(), /Niente da importare/);
});
