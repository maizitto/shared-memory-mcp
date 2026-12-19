import { test } from 'node:test';
import assert from 'node:assert/strict';
import { studio, location } from './studio-testkit.mjs';
import * as start from '../../local/studio/pages/start.mjs';
import * as inbox from '../../local/studio/pages/inbox.mjs';
import * as trust from '../../local/studio/pages/trust.mjs';
import * as inspector from '../../local/studio/pages/inspector.mjs';
import { pages as allPages } from '../../local/studio/pages/index.mjs';
import { StudioError, describeError, messageFor, resultError } from '../../local/studio/errors.mjs';
import { collectionSelect, copyBlock, englishText } from '../../local/studio/components.mjs';
import { noticeFrom } from '../../local/studio/layout.mjs';

const locked = { status: () => ({ status: 'locked', code: 'SESSION_LOCKED' }) };
const withLang = (t, cookie, path = '/start') => t.get(path, { headers: { cookie: `${t.cookie}; ${cookie}` } });
const change = (t, language, return_to = '/start', csrf = t.csrf) => t.post('/language', { language, return_to }, { csrf });
const preformatted = html => [...html.matchAll(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g)].map(match => match[1]);

test('English is the default and language POST requires valid CSRF, same origin and internal destination', async () => {
  const t = await studio({ pages: [start, trust] });
  try {
    const response = await t.get('/start');
    const html = await response.text();
    assert.match(html, /<html lang="en"/);
    assert.match(html, /name="language"/);
    const badCsrf = await change(t, 'it', '/start', 'wrong');
    assert.equal(badCsrf.status, 403);
    const forged = await t.app(new Request('http://127.0.0.1:43210/language', {
      method: 'POST', headers: { cookie: t.cookie, origin: 'http://evil.test', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ csrf: t.csrf, language: 'it', return_to: '/start' })
    }));
    assert.equal(forged.status, 403);
    for (const target of ['//evil.test', 'https://evil.test', '/start?data=secret', '/start/../settings']) {
      assert.equal((await change(t, 'it', target)).status, 400);
    }
    assert.equal((await change(t, 'xx')).status, 400);
    const switched = await change(t, 'it', '/trust');
    const cookie = switched.headers.get('set-cookie').split(';')[0];
    const trustHtml = await (await withLang(t, cookie, '/trust')).text();
    assert.match(trustHtml, /<html lang="it"/);
    assert.match(trustHtml, /<dialog id="shortcut-help" class="help-dialog"/);
    assert.doesNotMatch(trustHtml, /<nav[^>]* lang="/);
    assert.doesNotMatch(trustHtml, /<div lang="it">/);
  } finally { await t.cleanup(); }
});

test('Italian normal Getting started translates prose but preserves command, identifiers, demo text and links; English is reversible', async () => {
  const t = await studio({ pages: [start] });
  try {
    const switched = await change(t, 'it');
    assert.equal(switched.status, 303);
    assert.equal(location(switched).pathname, '/start');
    const languageCookie = switched.headers.get('set-cookie');
    assert.match(languageCookie, /sm_studio_language=it; Path=\/; HttpOnly; SameSite=Strict/);
    const italian = await withLang(t, languageCookie.split(';')[0]);
    const html = await italian.text();
    const english = await (await t.get('/start')).text();
    assert.match(html, /<html lang="it"/);
    assert.match(html, /Per iniziare/);
    assert.match(html, /Guida in sola lettura/);
    assert.match(html, /Collega manualmente un client supportato/);
    assert.match(html, /onboarding\.preference/);
    assert.match(html, /propose_fact/);
    assert.match(html, /href="\/inbox"/);
    assert.match(html, /href="\/inspector"/);
    assert.match(html, /href="\/trust"/);
    assert.match(html, /href="\/settings"/);
    assert.match(html, /node bin\/shared-memory\.mjs ui --demo --no-open/);
    assert.deepEqual(preformatted(html), preformatted(english), 'copyable commands, snippets and example text are unchanged');
    assert.doesNotMatch(html, /<html lang="it"[^>]*>[\s\S]*?Inserisci il comando/i);

    const back = await change(t, 'en');
    const returnedEnglish = await withLang(t, back.headers.get('set-cookie').split(';')[0]);
    const englishHtml = await returnedEnglish.text();
    assert.match(englishHtml, /<html lang="en"/);
    assert.match(englishHtml, /Read-only guide/);
    assert.match(englishHtml, /propose_fact/);
  } finally { await t.cleanup(); }
});

test('demo Start is Italian without translating the one-shot command and keeps the help dialog localized', async () => {
  const t = await studio({ pages: [start], demo: true });
  try {
    const english = await (await t.get('/start')).text();
    const switched = await change(t, 'it');
    const cookie = switched.headers.get('set-cookie').split(';')[0];
    const html = await (await withLang(t, cookie)).text();
    assert.match(html, /<html lang="it"/);
    assert.match(html, /Invia una proposta fittizia/);
    assert.match(html, /Apri Inbox/);
    assert.match(html, /Apri Inspector/);
    assert.match(html, /onboarding\.preference/);
    assert.match(html, /propose_fact/);
    assert.match(html, /shared-memory/);
    assert.deepEqual(preformatted(html), preformatted(english), 'demo commands are identical between languages');
    assert.match(html, /Scorciatoie da tastiera/);
    assert.match(html, /<dialog id="shortcut-help" class="help-dialog"/);
    assert.match(html, /<dt><kbd>g<\/kbd> <kbd>g<\/kbd><\/dt><dd>Inizia<\/dd>/);
    assert.match(html, /Vai alla ricerca/);
    assert.match(html, /Apri questo aiuto/);
  } finally { await t.cleanup(); }
});

test('language switch remains usable in a locked signer session but does not permit writes', async () => {
  const t = await studio({ pages: [start, inbox], session: locked });
  try {
    const switched = await change(t, 'it');
    assert.equal(switched.status, 303);
    assert.match((await withLang(t, switched.headers.get('set-cookie').split(';')[0]).then(r => r.text())), /<html lang="it"/);
    assert.equal((await t.post('/inbox/reject', {})).status, 409);
  } finally { await t.cleanup(); }
});

const IT_COOKIE = 'sm_studio_language=it';
const itGet = (t, path) => t.get(path, { headers: { cookie: `${t.cookie}; ${IT_COOKIE}` } });

test('every page sets <html lang> to the selected language and no element carries a redundant lang="it"', async () => {
  const t = await studio({ pages: allPages });
  try {
    for (const path of ['/start', '/', '/library', '/inbox', '/health', '/activity', '/context', '/inspector', '/trust', '/settings', '/settings/import']) {
      const english = await (await t.get(path)).text();
      assert.match(english, /<html lang="en"/, path);
      assert.doesNotMatch(english, /lang="it"/, path);
      const html = await (await itGet(t, path)).text();
      assert.match(html, /<html lang="it"/, path);
      assert.doesNotMatch(html, /<(?!html)[a-z0-9]+[^>]*\slang="it"/, path);
      assert.match(html, /aria-label="Principale"/, path);
      assert.match(html, /Vai al contenuto/, path);
      assert.match(html, /Solo locale/, path);
      assert.match(html, /<option value="light">Chiaro<\/option>/, path);
      assert.match(english, /aria-label="Main"/, path);
      assert.match(english, />Skip to content</, path);
    }
    // runtime/read-model text stays English and is marked as such inside an Italian page
    const health = await (await itGet(t, '/health')).text();
    assert.match(health, /<span lang="en">/);
    assert.doesNotMatch(await (await t.get('/health')).text(), /<span lang="en">/);
  } finally { await t.cleanup(); }
});

test('shared chrome, notices and error pages are Italian on request and English by default', async () => {
  const t = await studio({ pages: allPages });
  try {
    const library = await (await itGet(t, '/library?notice=saved')).text();
    assert.match(library, /Fatto salvato\./);
    assert.match(library, /Tutte le collezioni/);
    const englishLibrary = await (await t.get('/library?notice=saved')).text();
    assert.match(englishLibrary, /Fact saved\./);
    assert.match(englishLibrary, /All collections/);
    assert.match(await (await itGet(t, '/health?notice=bulk&written=2&skipped=1')).text(), /Salvate 2, approvate ma non scritte 0, saltate 1\./);
    const missing = await itGet(t, '/nowhere');
    assert.equal(missing.status, 404);
    const missingHtml = await missing.text();
    assert.match(missingHtml, /<html lang="it"/);
    assert.match(missingHtml, /Non trovato\./);
    assert.match(missingHtml, /Torna alla Panoramica/);
    const englishMissing = await (await t.get('/nowhere')).text();
    assert.match(englishMissing, /<html lang="en"/);
    assert.match(englishMissing, /Back to Overview/);
    const settings = await (await itGet(t, '/settings')).text();
    assert.match(settings, /aria-label="Copia [^"]+ negli appunti"[^>]*>Copia<\/button>/);
    assert.match(await (await t.get('/settings')).text(), /aria-label="Copy [^"]+ to the clipboard"[^>]*>Copy<\/button>/);
  } finally { await t.cleanup(); }
});

test('components and errors have Italian strings with an unchanged English default', () => {
  assert.match(collectionSelect({ collections: ['a'], all: true }), />All collections</);
  assert.match(collectionSelect({ collections: ['a'], all: true, language: 'it' }), />Tutte le collezioni</);
  assert.match(collectionSelect({ collections: ['a'], language: 'it' }), /<label for="collection">Collezione<\/label>/);
  assert.match(copyBlock('x', 'cfg', 'v'), /aria-label="Copy cfg to the clipboard" hidden>Copy<\/button>/);
  assert.match(copyBlock('x', 'cfg', 'v', 'it'), /aria-label="Copia cfg negli appunti" hidden>Copia<\/button>/);
  assert.equal(englishText('<b>', 'en'), '&#60;b&#62;');
  assert.equal(englishText('<b>', 'it'), '<span lang="en">&#60;b&#62;</span>');
  assert.equal(englishText('x', (en, it) => it), '<span lang="en">x</span>');
  assert.equal(describeError(new StudioError('NOT_FOUND')).message, 'Not found.');
  assert.equal(describeError(new StudioError('NOT_FOUND'), 'it').message, 'Non trovato.');
  assert.equal(describeError(new StudioError('INVALID_BUDGET'), 'it').message, 'Il budget è un numero intero da 200 a 32000 (token stimati).');
  assert.equal(describeError(new Error('secret <path>'), 'it').message, 'L\'operazione non è terminata. Qui non viene mostrato altro.');
  assert.equal(describeError(new Error('secret')).message, 'The operation did not finish. Nothing more is shown here.');
  const custom = new StudioError('SIGNING_FAILED_AFTER_COMMIT', { message: 'Saved f (v1), but signing failed (X).' });
  assert.equal(describeError(custom, 'it').message, 'Saved f (v1), but signing failed (X).');
  assert.deepEqual(resultError({ code: 'NOT_FOUND', message: 'Not found.' }, 'it'), 'Non trovato.');
  assert.equal(resultError({ code: 'NOT_FOUND', message: 'Not found.' }, 'en'), 'Not found.');
  assert.deepEqual(resultError({ code: 'SIGNING_FAILED_AFTER_COMMIT', message: 'custom' }, 'it'), { text: 'custom', lang: 'en' });
  assert.equal(messageFor('FORBIDDEN', 'it'), 'Questa operazione non è consentita.');
  assert.equal(messageFor('NO_SUCH_CODE'), 'The operation did not finish. Nothing more is shown here.');
  assert.equal(noticeFrom(new URLSearchParams('notice=rejected'), 'it'), 'Proposta rifiutata.');
  assert.equal(noticeFrom(new URLSearchParams('notice=rejected')), 'Proposal rejected.');
});

test('Inspector POST and Trust render the right language for concurrent interleaved requests', async () => {
  const t = await studio({ pages: [inspector, trust] });
  try {
    const itHeaders = { cookie: `${t.cookie}; ${IT_COOKIE}` };
    const fields = { collection: 'shared', q: 'green tea', mode: 'lexical', budget: '2000' };
    const jobs = [];
    for (let i = 0; i < 12; i += 1) {
      const italian = i % 2 === 1;
      const headers = italian ? { headers: itHeaders } : {};
      jobs.push(t.post('/inspector', fields, headers).then(r => r.text()).then(html => ({ italian, path: '/inspector', html })));
      jobs.push((italian ? itGet(t, '/trust') : t.get('/trust')).then(r => r.text()).then(html => ({ italian, path: '/trust', html })));
      jobs.push(t.post('/trust/verify', {}, headers).then(r => r.text()).then(html => ({ italian, path: '/trust/verify', html })));
    }
    for (const { italian, path, html } of await Promise.all(jobs)) {
      assert.match(html, italian ? /<html lang="it"/ : /<html lang="en"/, path);
      if (path === '/inspector') {
        assert.match(html, italian ? /Sola lettura/ : /Read-only/, path);
        assert.doesNotMatch(html, italian ? /Read-only\./ : /Sola lettura/, path);
      } else {
        assert.match(html, italian ? /Livello di fiducia/ : /Trust posture/, path);
        assert.doesNotMatch(html, italian ? /Trust posture/ : /Livello di fiducia/, path);
      }
    }
  } finally { await t.cleanup(); }
});
