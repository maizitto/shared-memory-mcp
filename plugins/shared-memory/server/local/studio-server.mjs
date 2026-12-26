/**
 * Memory Studio server: an ephemeral loopback web UI for the owner. Local SQLite only; no cloud, no deploy.
 * `createStudioApp` is a pure Request -> Response handler (testable without sockets); `startStudioServer` binds
 * 127.0.0.1 on an ephemeral port with a single-use boot link, an HttpOnly SameSite=Strict session cookie, Host,
 * Origin and CSRF checks, a strict self-only CSP, bounded bodies and an idle timeout.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { discoverCollections, discoverStudioHistoryCollections } from './db.mjs';
import { ownerPrincipal, resolveLocalAttestationMode } from './runtime.mjs';
import { semanticMode, closeSharedProviders } from './embeddings/resolve.mjs';
import { createSessionGuard, hostMatches, readLimitedText, startEphemeralServer, openInBrowser, parseCookies } from './web-security.mjs';
import { StudioError, describeError, resultError } from './studio/errors.mjs';
import { createRouter } from './studio/router.mjs';
import { htmlResponse, assetResponse, checkFormContentType } from './studio/http.mjs';
import { renderPage, bareDocument, NAV, validReturnTo, themeFromValue, THEME_COOKIE, LANGUAGE_COOKIE, languageFromValue } from './studio/layout.mjs';
import { pages as defaultPages } from './studio/pages/index.mjs';
import * as readModel from './studio/read-model.mjs';
import * as actions from './studio/actions.mjs';
import * as layout from './studio/layout.mjs';
import * as http from './studio/http.mjs';
import { createSignerSession, sessionForSigner } from './signer-session.mjs';
import { createPreviewJobs } from './studio/preview-jobs.mjs';

export const COOKIE_NAME = 'sm_studio_session';
export const DEFAULT_IDLE_MS = 15 * 60 * 1000;
export const MAX_FORM_BYTES = 256 * 1024;
export const MAX_IMPORT_BYTES = 1024 * 1024;
const isImportPath = pathname => pathname === '/settings/import' || pathname === '/settings/import/preview';
const noStore = { 'cache-control': 'no-store' };
const READ_ONLY_POST_PATHS = new Set(['/language', '/lock', '/close', '/inspector', '/trust/verify', '/library/purge/preview', '/settings/import/preview', '/settings/ollama/check', '/inbox/preview', '/inbox/preview/run']);
const NON_PAGE_PATHS = new Set(['/language', '/lock', '/close', '/settings/export']);
const PRESENCE_APPROVAL_PATH = '/inbox/approve';
const PRESENCE_OTHER_WRITES = new Set(['/inbox/reject', '/settings/import', '/settings/ollama/reindex', '/settings/embeddings/reindex']);
const sessionNoticeFor = code => `Signing is locked (${code ?? 'SIGNER_FAILED'}): this session can read but not change memory. Restart from a terminal and enter the key passphrase, or approve in the terminal. Nothing is saved unsigned.`;

function renderErrorPage(error, { csrf, section, theme = 'system', nativeWrapper = false, sessionNotice = null, lockable = false, language = 'en', previewEnabled = false } = {}) {
  const it = language === 'it';
  const { status, message } = error instanceof Error ? describeError(error, language) : error;
  if (!csrf) return htmlResponse(bareDocument(status === 403 ? (it ? 'Non consentito' : 'Not allowed') : (it ? 'Errore' : 'Error'), message, language), { status });
  const title = it ? (status === 404 ? 'Non trovato' : status === 405 ? 'Metodo non consentito' : status === 409 ? 'Conflitto' : status === 403 ? 'Non consentito' : 'Qualcosa è andato storto')
    : (status === 404 ? 'Not found' : status === 405 ? 'Method not allowed' : status === 409 ? 'Conflict' : status === 403 ? 'Not allowed' : 'Something went wrong');
  return htmlResponse(renderPage({ title, section, csrf, theme, language, nativeWrapper, sessionNotice, lockable, previewEnabled, index: `(${status})`, heading: title, error: message,
    body: `<p><a class="button button-outline" href="/">${it ? 'Torna alla Panoramica' : 'Back to Overview'}</a></p>` }), { status });
}

/** Theme preference is a non-sensitive UI cookie; the session and boot cookies remain separate. */
const themeFromRequest = request => themeFromValue(parseCookies(request.headers.get('cookie'))[THEME_COOKIE]);
const languageFromRequest = request => languageFromValue(parseCookies(request.headers.get('cookie'))[LANGUAGE_COOKIE]);

// Snapshot only the trusted caller's explicit options. Do not select programs or
// arguments from forms, environment variables, or local signer descriptors.
function presenceConfig(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      typeof input.command !== 'string' || !isAbsolute(input.command) ||
      (input.args !== undefined && !Array.isArray(input.args)) ||
      Object.keys(input).some(key => !['command', 'args', 'expectedKey', 'presenceTimeoutMs',
        'signTimeoutMs', 'spawnImpl'].includes(key))) return null;
  const { command, args = [], expectedKey, presenceTimeoutMs, signTimeoutMs, spawnImpl = spawn } = input;
  if (typeof spawnImpl !== 'function') return null;
  return { command, args: [...args], expectedKey: expectedKey && {
    ...expectedKey, public_jwk: expectedKey.public_jwk && { ...expectedKey.public_jwk }
  }, presenceTimeoutMs, signTimeoutMs, spawnImpl };
}

export function createStudioApp(db, {
  dbPath, collections, explicitCollections = null, ollamaModel, ollamaHost, allowRemoteOllama = false,
  origin, maxFormBytes = MAX_FORM_BYTES, maxImportBytes = MAX_IMPORT_BYTES, fetchImpl = fetch, onClose,
  nativeWrapper = false, mountPages = defaultPages, keysDir, modelsDir, signer = null, sessionNotice = null,
  session = null, now, inactivityMs, sessionIdleMs, absoluteMs, presence, attestationMode, demo = false, preview
} = {}) {
  if (!origin) throw new Error('createStudioApp needs the loopback origin');
  if (attestationMode !== undefined && !['off', 'advisory', 'strict'].includes(attestationMode)) throw new Error('INVALID_ATTESTATION_MODE');
  const guard = createSessionGuard({ cookieName: COOKIE_NAME, origin });
  const csrf = guard.csrf;
  const options = { modelsDir, dbPath: dbPath ?? db.path, collections, explicitCollections, ollamaModel, ollamaHost, allowRemoteOllama, origin, keysDir, attestationMode, demo };
  const router = createRouter();
  // What meaning-based search can use right now: an Ollama model, or the built-in one when this database has it on.
  const ollama = () => ({ ollamaModel, ollamaHost, allowRemoteOllama, fetchImpl, modelsDir, builtin: !demo && semanticMode(db, { ollamaModel, modelsDir }) === 'builtin' });
  const principal = async () => ownerPrincipal({ collections: explicitCollections ?? await discoverCollections(db) });
  // Only Overview and Trust use this separate owner-side audit principal.
  const historyPrincipal = async current => {
    if (explicitCollections !== null || demo) return current;
    const historical = await discoverStudioHistoryCollections(db, current.owner_id);
    return { ...current, collections: [...new Set([...current.collections, ...historical])] };
  };
  const requestTheme = new AsyncLocalStorage();
  const requestLanguage = new AsyncLocalStorage();
  const requestInboxCount = new AsyncLocalStorage();
  async function countPendingProposals() {
    try {
      const current = await principal();
      if (!current.collections.length) return 0;
      const row = await db.prepare(
        `SELECT COUNT(*) AS n FROM (SELECT 1 FROM memory_proposals WHERE owner_id=? AND collection_id IN (SELECT value FROM json_each(?)) AND status='pending' AND expires_at_ms>? LIMIT 100)`
      ).bind(current.owner_id, JSON.stringify(current.collections), Date.now()).first();
      return Number.isInteger(row?.n) ? row.n : null;
    } catch { return null; }
  }
  const presenceOnly = presence !== undefined;
  const configuredPresence = presenceOnly && !session && !signer ? presenceConfig(presence) : null;
  let activePresence = null, presenceLocked = false, disposed = false;
  // EXPERIMENTAL, off unless asked for. Not in presence-only mode: that mode keeps a short list of requests that may
  // act without the owner's presence, and a preview would send memory off this computer. Not in strict mode either:
  // the preview reads approved notes without verifying their signatures, which strict reads would withhold.
  const previewUnavailable = !preview ? null : presenceOnly ? 'presence' : attestationMode === 'strict' ? 'strict' : null;
  const previewJobs = preview && !previewUnavailable ? createPreviewJobs(preview) : null;
  // File-backed signers given directly to the web app also get the session lifetime. External/hardware
  // signers have no unlocked session and are never wrapped. A pre-built controller takes precedence.
  let managedSession = session ?? (signer ? sessionForSigner(signer) : null);
  const effectiveSigner = signer;
  if (!managedSession && signer && typeof signer.sign === 'function' && signer.external !== true) {
    managedSession = createSignerSession({ signer, now, inactivityMs: inactivityMs ?? sessionIdleMs, absoluteMs });
  }
  const sessionState = () => managedSession ? managedSession.status() : null;
  const sessionNoticeNow = () => {
    if (presenceOnly && (presenceLocked || disposed)) return 'Presence signing is blocked. Restart Studio to approve again. This session cannot change memory.';
    const state = sessionState();
    if (state) return state.status === 'locked' ? sessionNoticeFor(state.code) : null;
    return typeof sessionNotice === 'function' ? sessionNotice() : sessionNotice;
  };
  const lockableNow = () => presenceOnly ? !presenceLocked && !disposed : sessionState()?.status === 'unlocked';
  const signerOptions = () => ({ ...(keysDir ? { keysDir } : {}), ...(effectiveSigner ? { signer: effectiveSigner } : {}), ...(managedSession ? { session: managedSession } : {}) });
  // A search may bring the derived index up to date, but not while signing is locked or blocked, or Studio is read-only.
  const mayIndex = () => !sessionNoticeNow() && !activePresence && !disposed;
  const modelOptions = () => ({ ...ollama(), mayIndex, ...(!mayIndex() && { refreshVectorsOnQuery: false }) });
  const deps = { db, csrf, options, principal, historyPrincipal, ollama: modelOptions, readModel, actions, layout, http, errors: { StudioError, describeError, resultError }, fetchImpl, keysDir, signerOptions, presenceOnly, attestationMode, preview: previewJobs, previewUnavailable,
    get language() { return requestLanguage.getStore() ?? 'en'; },
    render: (page, { status = 200 } = {}) => {
      const audit = ['library', 'activity', 'health'].includes(page.section)
        && !(page.section === 'library' && resolveLocalAttestationMode(db, attestationMode) === 'off')
        ? (requestLanguage.getStore() === 'it'
          ? '<div class="notice" role="note"><p><strong>Vista del proprietario.</strong> Può mostrare record non firmati o non verificati entro i tuoi permessi, anche quando Studio è in modalità strict.</p><details class="about-view"><summary>Informazioni su questa vista</summary><p>Non è una risposta MCP filtrata in modalità strict. <a href="/trust">Vai al Trust Center</a>.</p></details></div>'
          : '<div class="notice" role="note"><p><strong>Owner view.</strong> May show unsigned or unverified records within your grants, even when Studio is in strict mode.</p><details class="about-view"><summary>About this view</summary><p>This is not a strict-filtered MCP response. <a href="/trust">See Trust Center</a>.</p></details></div>')
        : '';
      return htmlResponse(renderPage({ csrf, theme: requestTheme.getStore()?.theme ?? 'system', language: requestLanguage.getStore() ?? 'en', inboxCount: requestInboxCount.getStore() ?? null, nativeWrapper, lockable: lockableNow(), previewEnabled: previewJobs !== null, ...page,
        body: (demo ? (requestLanguage.getStore() === 'it' ? '<p class="notice notice-warn" role="note"><strong>Demo fittizia isolata.</strong> SQLite e keystore temporanei; fatti non firmati, nessun Ollama e nessuna configurazione personale del client.</p>' : '<p class="notice notice-warn" role="note"><strong>Isolated fictional demo.</strong> Temporary SQLite and keystore; unsigned facts, no Ollama and no personal client setup.</p>') : '') +
          audit + (page.body ?? ''), sessionNotice: sessionNoticeNow() }), { status });
    } };
  for (const page of mountPages) page.mount(router, deps);
  router.post('/language', async ({ form }) => {
    const language = http.one(form, 'language');
    const destination = validReturnTo(http.one(form, 'return_to'));
    if (!['en', 'it'].includes(language) || !destination) throw new StudioError('INVALID_INPUT');
    return http.redirect(destination, { 'set-cookie': `${LANGUAGE_COOKIE}=${language}; Path=/; HttpOnly; SameSite=Strict` });
  });

  router.post('/close', async () => {
    void dispose();
    onClose?.();
    const language = requestLanguage.getStore() ?? 'en';
    const it = language === 'it';
    return htmlResponse(bareDocument(
      it ? 'Studio chiuso' : 'Studio closed',
      it ? 'Il server locale di Studio si sta arrestando. Puoi chiudere questa scheda.' : 'The local Studio server is stopping. You can close this tab.',
      language
    ));
  });
  router.post('/lock', async () => {
    if (presenceOnly) {
      presenceLocked = true;
      activePresence?.controller.abort();
    }
    managedSession?.lock?.('explicit');
    return http.redirect('/');
  });

  const handler = request => requestTheme.run({ theme: themeFromRequest(request) }, () =>
    requestLanguage.run(languageFromRequest(request), () => handle(request)));
  const errorPage = (error, options = {}) => renderErrorPage(error, { language: requestLanguage.getStore() ?? 'en', nativeWrapper, sessionNotice: sessionNoticeNow(), lockable: lockableNow(), previewEnabled: previewJobs !== null, ...options });

  let modelsClosed;
  function dispose() {
    if (!disposed) {
      disposed = true;
      activePresence?.controller.abort();
      managedSession?.dispose?.();
      modelsClosed = closeSharedProviders();
    }
    const presenceDone = activePresence?.done ?? Promise.resolve();
    return Promise.all([presenceDone, previewJobs?.close(), modelsClosed]).then(() => {});
  }

  async function presenceApproval(match, ctx) {
    if (activePresence) throw new StudioError('PRESENCE_BUSY');
    if (!configuredPresence) throw new StudioError('PRESENCE_CONFIGURATION_INVALID');
    if (ctx.request.signal.aborted) throw new StudioError('PRESENCE_SIGNER_CANCELLED');
    // Take the lease synchronously, before principal lookup, proposal hydration
    // or helper setup. Never queue another request or hand it this authorization.
    const controller = new AbortController();
    const { promise: done, resolve: finish } = Promise.withResolvers();
    activePresence = { controller, done };
    const signal = AbortSignal.any([controller.signal, ctx.request.signal]);
    let child;
    try {
      const { spawnImpl, ...helper } = configuredPresence;
      return await match.handler({ ...ctx, approvalOptions: { presence: { ...helper, signal,
        spawnImpl: (...args) => { child = spawnImpl(...args); return child; }
      } } });
    } finally {
      // The bridge awaits bounded child cleanup. If a helper nonetheless
      // survives, do not allow this server to start a second ceremony.
      if (child?.pid != null && child.exitCode == null && child.signalCode == null) {
        presenceLocked = true;
        controller.abort();
      }
      activePresence = null;
      finish();
    }
  }

  async function handle(request) {
    const theme = themeFromRequest(request);
    try {
      const url = new URL(request.url);
      const host = request.headers.get('host');
      if (host !== null && !hostMatches(host, origin)) return errorPage(new StudioError('HOST_DENIED'), { theme });

      const boot = guard.boot(request, url);
      if (boot.state === 'ok') return new Response(null, { status: 303, headers: { ...noStore, location: '/', 'set-cookie': boot.cookie } });
      if (boot.state === 'denied') return errorPage(new StudioError('BOOT_TOKEN_USED'), { theme });
      if (!guard.authenticated(request)) return errorPage(new StudioError('UNAUTHENTICATED'), { theme });

      if (url.pathname.startsWith('/assets/')) {
        if (request.method !== 'GET') return errorPage(new StudioError('METHOD_NOT_ALLOWED'), { csrf, theme });
        return (await assetResponse(url.pathname)) ?? errorPage(new StudioError('NOT_FOUND'), { csrf, theme });
      }

      const section = NAV.find(item => item.href === url.pathname || (item.href !== '/' && url.pathname.startsWith(`${item.href}/`)))?.id;
      const match = router.match(request.method, url.pathname);
      if (!match) return errorPage(new StudioError('NOT_FOUND'), { csrf, section, theme });
      if (match.methodNotAllowed) {
        const response = errorPage(new StudioError('METHOD_NOT_ALLOWED'), { csrf, section, theme });
        response.headers.set('allow', match.methodNotAllowed.join(', '));
        return response;
      }

      let form;
      if (request.method === 'POST') {
        if (!guard.originOk(request)) return errorPage(new StudioError('ORIGIN_DENIED'), { csrf, section, theme });
        checkFormContentType(request);
        const text = await readLimitedText(request, isImportPath(url.pathname) ? maxImportBytes : maxFormBytes);
        if (text === null) return errorPage(new StudioError('PAYLOAD_TOO_LARGE'), { csrf, section, theme });
        form = new URLSearchParams(text);
        if (form.getAll('csrf').length !== 1 || !guard.csrfOk(form)) return errorPage(new StudioError('CSRF_INVALID'), { csrf, section, theme });
        if (managedSession && !READ_ONLY_POST_PATHS.has(url.pathname)) {
          const state = managedSession.status();
          if (state.status === 'locked') throw new StudioError(state.code === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED' : 'SESSION_LOCKED');
        }
        if (presenceOnly) {
          if (url.pathname === '/library/purge/preview') throw new StudioError('PRESENCE_FLOW_UNSUPPORTED');
          if (!READ_ONLY_POST_PATHS.has(url.pathname)) {
            if (presenceLocked || disposed) throw new StudioError('PRESENCE_LOCKED');
            if (url.pathname === PRESENCE_APPROVAL_PATH) return await presenceApproval(match, { request, url, params: match.params, form, section });
            if (!PRESENCE_OTHER_WRITES.has(url.pathname)) throw new StudioError('PRESENCE_FLOW_UNSUPPORTED');
            if (activePresence) throw new StudioError('PRESENCE_BUSY');
          }
        }
      }
      const inboxCount = NON_PAGE_PATHS.has(url.pathname) ? null : await countPendingProposals();
      return await requestInboxCount.run(inboxCount, () => match.handler({ request, url, params: match.params, form, section }));
    } catch (error) {
      const described = describeError(error, requestLanguage.getStore() ?? 'en');
      return errorPage(described, { csrf: guard.authenticated(request) ? csrf : undefined, theme });
    }
  }
  handler.bootToken = guard.bootToken;
  handler.csrf = csrf;
  handler.guard = guard;
  handler.router = router;
  handler.session = managedSession;
  handler.dispose = dispose;
  return handler;
}

/** Start the ephemeral server. Prints the single-use link (never writes it to disk) and optionally opens a browser. */
export async function startStudioServer(db, options = {}) {
  const { openBrowser = true, idleMs = DEFAULT_IDLE_MS, log = console.log, handleSigint = true, ...appOptions } = options;
  let server;
  const disposeApp = () => { try { return server?.app?.dispose(); } catch { /* best effort */ } };
  server = await startEphemeralServer({
    createApp: ({ origin, close }) => createStudioApp(db, { ...appOptions, origin, onClose: close }),
    maxBodyBytes: ({ url }) => isImportPath(String(url).split('?')[0]) ? (appOptions.maxImportBytes ?? MAX_IMPORT_BYTES) : (appOptions.maxFormBytes ?? MAX_FORM_BYTES),
    tooLarge: { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, text: 'The text is too large.' },
    failure: { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, text: 'The operation did not finish.' },
    idleMs, sigint: handleSigint, onClose: disposeApp
  });
  const done = server.done.then(disposeApp);
  const openUrl = `${server.origin}/open/${server.app.bootToken}`;
  log(`Memory Studio listening on ${server.origin}\nOpen once in your browser:\n  ${openUrl}\nPress Ctrl+C or click "Done (close server)" to stop. It also stops after ${Math.round(idleMs / 60000)} minutes without use.`);
  if (openBrowser) openInBrowser(openUrl, { onError: () => log('Open the printed link manually.') });
  return { origin: server.origin, port: server.port, openUrl, close: () => { server.close(); return done; }, done, app: server.app };
}
