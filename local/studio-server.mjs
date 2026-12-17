/**
 * Memory Studio server: an ephemeral loopback web UI for the owner. Local SQLite only; no cloud, no deploy.
 * `createStudioApp` is a pure Request -> Response handler (testable without sockets); `startStudioServer` binds
 * 127.0.0.1 on an ephemeral port with a single-use boot link, an HttpOnly SameSite=Strict session cookie, Host,
 * Origin and CSRF checks, a strict self-only CSP, bounded bodies and an idle timeout.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { discoverCollections } from './db.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { createSessionGuard, hostMatches, readLimitedText, startEphemeralServer, openInBrowser, parseCookies } from './web-security.mjs';
import { StudioError, describeError } from './studio/errors.mjs';
import { createRouter } from './studio/router.mjs';
import { htmlResponse, assetResponse, checkFormContentType } from './studio/http.mjs';
import { renderPage, bareDocument, NAV, themeFromValue, THEME_COOKIE } from './studio/layout.mjs';
import { pages as defaultPages } from './studio/pages/index.mjs';
import * as readModel from './studio/read-model.mjs';
import * as actions from './studio/actions.mjs';
import * as layout from './studio/layout.mjs';
import * as http from './studio/http.mjs';

export const COOKIE_NAME = 'sm_studio_session';
export const DEFAULT_IDLE_MS = 15 * 60 * 1000;
export const MAX_FORM_BYTES = 256 * 1024;
export const MAX_IMPORT_BYTES = 1024 * 1024;
const isImportPath = pathname => pathname === '/settings/import' || pathname === '/settings/import/preview';
const noStore = { 'cache-control': 'no-store' };

function renderErrorPage(error, { csrf, section, theme = 'system', nativeWrapper = false } = {}) {
  const { status, message } = error instanceof Error ? describeError(error) : error;
  if (!csrf) return htmlResponse(bareDocument(status === 403 ? 'Not allowed' : 'Error', message), { status });
  const title = status === 404 ? 'Not found' : status === 405 ? 'Method not allowed' : status === 409 ? 'Conflict' : status === 403 ? 'Not allowed' : 'Something went wrong';
  return htmlResponse(renderPage({ title, section, csrf, theme, nativeWrapper, index: `(${status})`, heading: title, error: message,
    body: '<p><a class="button button-outline" href="/">Back to Overview</a></p>' }), { status });
}

/** Theme preference is a non-sensitive UI cookie; the session and boot cookies remain separate. */
const themeFromRequest = request => themeFromValue(parseCookies(request.headers.get('cookie'))[THEME_COOKIE]);

export function createStudioApp(db, {
  dbPath, collections, explicitCollections = null, ollamaModel, ollamaHost, allowRemoteOllama = false,
  origin, maxFormBytes = MAX_FORM_BYTES, maxImportBytes = MAX_IMPORT_BYTES, fetchImpl = fetch, onClose,
  nativeWrapper = false, mountPages = defaultPages, keysDir
} = {}) {
  if (!origin) throw new Error('createStudioApp needs the loopback origin');
  const guard = createSessionGuard({ cookieName: COOKIE_NAME, origin });
  const csrf = guard.csrf;
  const options = { dbPath: dbPath ?? db.path, collections, explicitCollections, ollamaModel, ollamaHost, allowRemoteOllama, origin, keysDir };
  const router = createRouter();
  const ollama = () => ({ ollamaModel, ollamaHost, allowRemoteOllama, fetchImpl });
  const principal = async () => ownerPrincipal({ collections: explicitCollections ?? await discoverCollections(db) });
  const requestTheme = new AsyncLocalStorage();
  const signerOptions = () => (keysDir ? { keysDir } : {});
  const deps = { db, csrf, options, principal, ollama, readModel, actions, layout, http, errors: { StudioError, describeError }, fetchImpl, keysDir, signerOptions,
    render: (page, { status = 200 } = {}) => htmlResponse(renderPage({ csrf, theme: requestTheme.getStore() ?? 'system', nativeWrapper, ...page }), { status }) };
  for (const page of mountPages) page.mount(router, deps);

  router.post('/close', async () => {
    onClose?.();
    return htmlResponse(bareDocument('Studio closed', 'The local Studio server is stopping. You can close this tab.'));
  });

  const handler = request => requestTheme.run(themeFromRequest(request), () => handle(request));
  const errorPage = (error, options = {}) => renderErrorPage(error, { nativeWrapper, ...options });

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
        if (!guard.csrfOk(form)) return errorPage(new StudioError('CSRF_INVALID'), { csrf, section, theme });
      }
      return await match.handler({ request, url, params: match.params, form, section });
    } catch (error) {
      const described = describeError(error);
      return errorPage(described, { csrf: guard.authenticated(request) ? csrf : undefined, theme });
    }
  }
  handler.bootToken = guard.bootToken;
  handler.csrf = csrf;
  handler.guard = guard;
  handler.router = router;
  return handler;
}

/** Start the ephemeral server. Prints the single-use link (never writes it to disk) and optionally opens a browser. */
export async function startStudioServer(db, options = {}) {
  const { openBrowser = true, idleMs = DEFAULT_IDLE_MS, log = console.log, handleSigint = true, ...appOptions } = options;
  const server = await startEphemeralServer({
    createApp: ({ origin, close }) => createStudioApp(db, { ...appOptions, origin, onClose: close }),
    maxBodyBytes: ({ url }) => isImportPath(String(url).split('?')[0]) ? (appOptions.maxImportBytes ?? MAX_IMPORT_BYTES) : (appOptions.maxFormBytes ?? MAX_FORM_BYTES),
    tooLarge: { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, text: 'The text is too large.' },
    failure: { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, text: 'The operation did not finish.' },
    idleMs, sigint: handleSigint
  });
  const openUrl = `${server.origin}/open/${server.app.bootToken}`;
  log(`Memory Studio listening on ${server.origin}\nOpen once in your browser:\n  ${openUrl}\nPress Ctrl+C or click "Done (close server)" to stop. It also stops after ${Math.round(idleMs / 60000)} minutes without use.`);
  if (openBrowser) openInBrowser(openUrl, { onError: () => log('Open the printed link manually.') });
  return { origin: server.origin, port: server.port, openUrl, close: server.close, done: server.done, app: server.app };
}
