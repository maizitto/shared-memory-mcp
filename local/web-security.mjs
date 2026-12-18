/**
 * Shared building blocks for the ephemeral localhost UIs (`review --web` and Memory Studio):
 * random tokens, timing-safe comparison, cookies, single-use boot link, Origin/CSRF/Host checks,
 * bounded body reads, CSP builders and a loopback-only server with idle timer and clean shutdown.
 * Node built-ins only. Never imported by the Worker.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';

export const randomToken = (bytes = 24) => randomBytes(bytes).toString('base64url');

export const safeEq = (a, b) => {
  const ba = Buffer.from(String(a ?? '')), bb = Buffer.from(String(b ?? ''));
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
};

/** Cookie header -> object. Malformed pairs are ignored; a duplicate name keeps its first value. */
export const parseCookies = header => {
  const out = Object.create(null);
  for (const part of String(header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name && !Object.hasOwn(out, name)) out[name] = part.slice(eq + 1).trim();
  }
  return out;
};

/** `Host` must be exactly the generated loopback origin's host (mitigates DNS rebinding). */
export const hostMatches = (hostHeader, origin) => typeof hostHeader === 'string' && hostHeader === new URL(origin).host;

export const originMatches = (request, origin) => request.headers.get('origin') === origin;

/** Content-Security-Policy of the review page: one inline stylesheet, pinned by hash. */
export const reviewCsp = styleHash => `default-src 'none'; style-src 'sha256-${styleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;

/** Content-Security-Policy of Memory Studio: self-hosted files only, no inline style or script. */
export const studioCsp = () => "default-src 'none'; style-src 'self'; font-src 'self'; script-src 'self'; img-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'";

export const HARDENING_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  // Not `no-referrer`: browsers serialize the Origin header as `null` on same-origin form POSTs under
  // `no-referrer`, which would break the Origin + CSRF checks in real browsers. `same-origin` never sends a
  // referrer to another origin and keeps the Origin header correct for our own forms.
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cache-control': 'no-store'
};

/**
 * Per-instance secrets and the checks that every request goes through.
 * `boot(url, method)` consumes the single-use link; `authenticated(request)` checks the session cookie;
 * `mutationAllowed(request, body)` checks Origin and the CSRF field.
 */
export function createSessionGuard({ cookieName, origin }) {
  const bootToken = randomToken(), sessionToken = randomToken(), csrf = randomToken();
  let bootUsed = false;
  return {
    bootToken, csrf, cookieName,
    openPath: `/open/${bootToken}`,
    /** 'none' when the request is not a boot attempt, 'ok' on first valid use, 'denied' otherwise. */
    boot(request, url) {
      const isBootPath = url.pathname.startsWith('/open/');
      if (request.method !== 'GET' || !isBootPath) return { state: 'none' };
      if (bootUsed || !safeEq(url.pathname.slice('/open/'.length), bootToken)) return { state: 'denied' };
      bootUsed = true;
      return { state: 'ok', cookie: `${cookieName}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/` };
    },
    authenticated: request => safeEq(parseCookies(request.headers.get('cookie'))[cookieName], sessionToken),
    originOk: request => originMatches(request, origin),
    csrfOk: body => safeEq(body.get('csrf'), csrf)
  };
}

/** Read a Request body as text, stopping as soon as it exceeds `maxBytes` (returns null then). */
export async function readLimitedText(request, maxBytes) {
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return '';
  const reader = request.body.getReader(), chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) { await reader.cancel().catch(() => {}); return null; }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// B3: the browser launch receives a minimal, compatible environment and never secrets (passphrase, sync token).
const BROWSER_ENV_ALLOW = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION', 'SystemRoot', 'ComSpec', 'PATHEXT', 'APPDATA', 'LOCALAPPDATA'];

export function minimalBrowserEnvironment(source = process.env) {
  const env = {};
  for (const key of BROWSER_ENV_ALLOW) if (typeof source?.[key] === 'string') env[key] = source[key];
  return env;
}

export function openInBrowser(url, { onError, env = minimalBrowserEnvironment() } = {}) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  const browser = spawn(cmd, args, { detached: true, stdio: 'ignore', env });
  browser.once('error', () => onError?.());
  browser.unref();
}

/**
 * Loopback-only server on an ephemeral port. `createApp({ origin, close })` returns an async (Request) => Response.
 * Requests whose Host is not the generated origin are refused before reaching the app (403). The body is bounded by
 * `maxBodyBytes` (a number or `(request-like {method, url}) => number`); the idle timer restarts after each
 * successful request. `close()` is idempotent and resolves `done`.
 */
export async function startEphemeralServer({ createApp, maxBodyBytes = 256 * 1024, tooLarge = { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, text: 'Request too large.' },
  failure = { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, text: 'Operation could not finish. Reload to check the current state.' },
  denied = { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }, text: 'Request not allowed.' },
  idleMs = 15 * 60 * 1000, sigint = true, onClose = null } = {}) {
  let app, server, timer, closing = false, doneResolve, forceTimer;
  const done = new Promise(resolve => { doneResolve = resolve; });
  /**
   * Graceful shutdown: stop accepting new connections and close idle keep-alive sockets right away, but let an
   * in-flight response finish writing (it gets `Connection: close`) before its socket closes and `done` resolves.
   */
  const close = () => {
    if (closing) return done;
    closing = true;
    clearTimeout(timer);
    process.removeListener('SIGINT', close);
    try { onClose?.(); } catch { /* cleanup must not block shutdown */ }
    server.close(() => { if (forceTimer) clearTimeout(forceTimer); doneResolve(); });
    server.closeIdleConnections?.();
    // Safety net only: a client that keeps a connection open must not leave the process waiting forever.
    forceTimer = setTimeout(() => server.closeAllConnections?.(), 2000);
    forceTimer.unref?.();
    return done;
  };
  const resetIdle = () => { clearTimeout(timer); timer = setTimeout(close, idleMs); timer.unref?.(); };
  const limitFor = req => typeof maxBodyBytes === 'function' ? maxBodyBytes({ method: req.method, url: req.url }) : maxBodyBytes;

  async function respond(req, res, origin) {
    // If shutdown starts while this response is already on the wire, end the socket only after the response is flushed.
    res.once('finish', () => { if (closing) res.socket?.end?.(); });
    const send = ({ headers, text }, status, drop = false) => {
      const closeConnection = drop || closing;
      res.writeHead(status, { ...headers, ...(closeConnection && { connection: 'close' }) });
      res.end(text, () => { if (drop) req.destroy(); });
    };
    if (!hostMatches(req.headers.host, origin)) { send(denied, 403); return; }
    const limit = limitFor(req);
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > limit) { send(tooLarge, 413, true); return; }
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) { send(tooLarge, 413, true); return; }
      chunks.push(chunk);
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    let request;
    try {
      request = new Request(`${origin}${req.url}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) });
    } catch { send(denied, 400); return; }
    const response = await app(request);
    if (!closing && (response.ok || response.status === 303)) resetIdle();
    const bytes = Buffer.from(await response.arrayBuffer());
    const out = {};
    for (const [k, v] of response.headers.entries()) if (k !== 'set-cookie') out[k] = v;
    const cookies = response.headers.getSetCookie?.() ?? [];
    if (cookies.length) out['set-cookie'] = cookies;
    if (closing) out.connection = 'close';
    res.writeHead(response.status, out);
    res.end(req.method === 'HEAD' ? undefined : bytes);
  }

  let origin;
  server = createServer((req, res) => {
    respond(req, res, origin).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) res.writeHead(500, failure.headers);
      res.end(failure.text);
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  origin = `http://127.0.0.1:${port}`;
  app = createApp({ origin, close });
  resetIdle();
  if (sigint) process.once('SIGINT', close);
  return { origin, port, address: server.address().address, app, close, done };
}
