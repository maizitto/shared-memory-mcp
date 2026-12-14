/** Ephemeral localhost review UI in masitto-style: single-use boot token, HttpOnly cookie, strict CSP, Origin + CSRF. */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { escapeHtml as esc } from '../src/platform/html.mjs';
import { currentRows, isCurrent, factView, MAX_CONTENT } from '../src/memory/ledger.mjs';
import { parseOwnerCollections } from './db.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { listPending, approve, reject, approveShown, reviseAndApprove, sanitize } from './review.mjs';

export const LOCAL_STYLE = `:root{--paper:#fff;--wash:#f6f6f5;--ink:#0a0a0a;--ink-2:#333;--muted:#555;--line:#e4e4e4;--accent:#ff7300;--accent-ink:#b34f00;--accent-soft:#fff1e5;--radius:16px}
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--paper);color:var(--ink);font-family:"Inter Tight",system-ui,-apple-system,sans-serif;font-size:15px;line-height:1.5}
::selection{background:var(--accent);color:var(--ink)}
main{max-width:56rem;margin:0 auto;padding:28px 20px 64px;min-width:0}
.page-heading{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-end;gap:16px;padding-bottom:18px;border-bottom:1px solid var(--ink);margin-bottom:28px}
.eyebrow,.mono{font-family:"IBM Plex Mono",ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;letter-spacing:.03em;color:var(--muted)}
h1{margin:6px 0 8px;font-size:clamp(34px,4.4vw,52px);font-weight:700;letter-spacing:-.05em;line-height:.95}
h1 i{color:var(--accent);font-style:normal}
.page-description{margin:0;font-size:16px;color:var(--muted);max-width:44ch}
.marker{background:var(--accent-soft);color:var(--accent-ink);padding:1px 6px;border-radius:6px}
h2{font-size:20px;font-weight:700;letter-spacing:-.03em;margin:32px 0 12px}
h3{margin:0 0 8px;font-size:16px;font-weight:700;letter-spacing:-.02em;overflow-wrap:anywhere}
.panel{border:1px solid var(--line);border-radius:var(--radius);padding:20px;margin:0 0 16px;background:var(--paper);min-width:0}
.panel-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px}
.status-pill{display:inline-block;font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:11px;padding:3px 9px;border-radius:999px;font-weight:600}
.pill-pending{background:var(--accent);color:var(--ink)}
.pill-current{background:var(--ink);color:var(--paper)}
.pill-blocked{border:1px dashed var(--muted);color:var(--muted)}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px 16px;margin:0 0 14px;padding:10px 12px;background:var(--wash);border-radius:10px}
.meta dt{font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:11px;color:var(--muted);text-transform:uppercase}
.meta dd{margin:2px 0 0;font-size:13px;overflow-wrap:anywhere}
.diff{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px;margin:10px 0}
pre{margin:6px 0 12px;padding:12px;background:var(--wash);border:1px solid var(--line);border-radius:10px;white-space:pre-wrap;overflow-wrap:anywhere;font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:13px}
textarea{width:100%;padding:10px 12px;border:1px solid var(--line);border-radius:10px;font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:13px;line-height:1.45;color:var(--ink);background:var(--paper)}
textarea:focus-visible,button:focus-visible,summary:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:12px}
.actions form{margin:0}
button{font:inherit;cursor:pointer;border-radius:999px;padding:9px 16px;font-weight:600;font-size:14px;border:1px solid transparent}
.button-dark{background:var(--ink);color:var(--paper)}
.button-dark:hover{background:var(--ink-2)}
.button-outline{background:var(--paper);color:var(--ink);border-color:var(--line)}
.button-outline:hover{background:var(--wash)}
.notice{padding:12px 16px;border-radius:12px;background:var(--wash);border-left:4px solid var(--accent);margin-bottom:20px}
details{margin-top:10px}
summary{cursor:pointer;font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:12px;color:var(--accent-ink);display:inline-block;padding:4px 0}`;

export const LOCAL_STYLE_HASH = createHash('sha256').update(LOCAL_STYLE).digest('base64');

const CSP = `default-src 'none'; style-src 'sha256-${LOCAL_STYLE_HASH}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
const HEADERS = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff' };
const hidden = values => Object.entries(values).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
const safeEq = (a, b) => {
  const ba = Buffer.from(String(a ?? '')), bb = Buffer.from(String(b ?? ''));
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
};
const parseCookies = header => {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
};

function renderPage({ collections, pending, facts, csrf, message }) {
  const cards = pending.map(p => {
    const c = p.command, put = c.operation === 'put';
    const badge = p.problem ? '<span class="status-pill pill-blocked">cannot apply</span>' : '<span class="status-pill pill-pending">pending</span>';
    const validity = put
      ? `<div><dt>Valid from</dt><dd>${esc(c.valid_from)}</dd></div><div><dt>Valid until</dt><dd>${esc(c.expires_at ?? 'No expiry')}</dd></div>`
      : '';
    const meta = `<dl class="meta"><div><dt>Collection</dt><dd>${esc(p.collection)}</dd></div><div><dt>Proposed by</dt><dd>${esc(sanitize(p.creator))}</dd></div><div><dt>Version</dt><dd>from v${esc(c.expected_version)}</dd></div>${put ? `<div><dt>Source</dt><dd>${esc(sanitize(c.source))}</dd></div>` : ''}${validity}<div><dt>Review by</dt><dd>${new Date(p.expires_at_ms).toISOString()}</dd></div><div><dt>Digest</dt><dd class="mono">${esc(p.digest.slice(0, 12))}</dd></div></dl>`;
    const body = put
      ? (p.current
        ? `<div class="diff"><div><div class="eyebrow">Current (v${esc(c.expected_version)})</div><pre>${esc(sanitize(p.current.content))}</pre></div><div><div class="eyebrow">Proposed</div><pre>${esc(sanitize(c.content))}</pre></div></div>`
        : `<div class="eyebrow">Proposed text</div><pre>${esc(sanitize(c.content))}</pre>`)
      : (p.current ? `<div class="eyebrow">Will mark deleted (v${esc(c.expected_version)})</div><pre>${esc(sanitize(p.current.content))}</pre>` : '');
    const editBox = put && !p.problem ? `<details><summary>Edit text before saving</summary><form method="post" action="/edit">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest })}<textarea name="content" rows="5" maxlength="${MAX_CONTENT}" required>${esc(sanitize(c.content))}</textarea><div class="actions"><button class="button-dark">Save edited fact</button></div></form></details>` : '';
    const controls = p.problem
      ? `<p class="mono">${esc(p.problem)}</p><div class="actions"><form method="post" action="/reject">${hidden({ csrf, collection: p.collection, proposal_id: p.id })}<button class="button-outline">Reject</button></form></div>`
      : `<div class="actions"><form method="post" action="/approve">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest })}<button class="button-dark">Approve and save</button></form><form method="post" action="/reject">${hidden({ csrf, collection: p.collection, proposal_id: p.id })}<button class="button-outline">Reject</button></form></div>${editBox}`;
    return `<article class="panel"><div class="panel-head"><h3>${esc(c.fact_id)}</h3>${badge}</div>${meta}${body}${controls}</article>`;
  }).join('');

  const byCol = Map.groupBy(pending.filter(p => !p.problem), p => p.collection);
  const approveAllForms = [...byCol].filter(([, list]) => list.length > 1).map(([col, list]) => {
    const items = list.slice(0, 60).map(p => `<input type="hidden" name="item" value="${esc(`${p.id}:${p.digest}`)}">`).join('');
    return `<form method="post" action="/approve-all">${hidden({ csrf, collection: col })}${items}<button class="button-outline">Approve all ${esc(Math.min(list.length, 60))} in ${esc(col)}</button></form>`;
  }).join('');

  const stored = facts.map(f => `<article class="panel"><div class="panel-head"><h3>${esc(f.collection)} / ${esc(f.id)}</h3><span class="status-pill pill-current">v${esc(f.version)} · ${esc(sanitize(f.actor))}</span></div><pre>${esc(sanitize(f.content))}</pre><div class="eyebrow">source: ${esc(sanitize(f.source))}</div></article>`).join('');

  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shared Memory — Local Review</title><style>${LOCAL_STYLE}</style>
<main>
  <header class="page-heading">
    <div>
      <div class="eyebrow">(01) Local Review · ${esc(collections.join(', '))}</div>
      <h1>Shared Memory<i>.</i></h1>
      <p class="page-description"><span class="marker">Assistants propose, only you approve.</span> Changes write directly to your local SQLite file.</p>
    </div>
    <form method="post" action="/close">${hidden({ csrf })}<button class="button-outline">Done (close server)</button></form>
  </header>
  ${message ? `<p class="notice">${esc(message)}</p>` : ''}
  <h2>Pending proposals (${pending.length})</h2>
  ${pending.length ? cards : '<p class="muted">No waiting proposals.</p>'}
  ${approveAllForms ? `<div class="actions">${approveAllForms}</div>` : ''}
  <h2>Approved memory (${facts.length})</h2>
  ${facts.length ? stored : '<p class="muted">No approved facts yet.</p>'}
</main></html>`;
}

/** Pure Request -> Response handler for local web review (testable without opening sockets). */
export function createLocalReviewApp(db, { origin, collections, onClose } = {}) {
  const cols = parseOwnerCollections(collections);
  const principal = ownerPrincipal({ collections: cols });
  const bootToken = randomBytes(24).toString('base64url');
  const sessionToken = randomBytes(24).toString('base64url');
  const csrf = randomBytes(24).toString('base64url');
  let bootUsed = false;

  const handler = async (request) => {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === `/open/${bootToken}`) {
      if (bootUsed) return new Response('Boot link already used.', { status: 403, headers: { 'cache-control': 'no-store' } });
      bootUsed = true;
      return new Response(null, {
        status: 303,
        headers: { location: '/', 'set-cookie': `sm_local_review=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`, 'cache-control': 'no-store' }
      });
    }

    const cookies = parseCookies(request.headers.get('cookie'));
    if (!safeEq(cookies.sm_local_review, sessionToken)) {
      return new Response('Forbidden: open the one-time link printed in your terminal.', { status: 403, headers: { 'cache-control': 'no-store' } });
    }

    if (request.method === 'GET' && url.pathname === '/') {
      const pending = await listPending(db, principal);
      const facts = [];
      for (const col of cols) facts.push(...(await currentRows(db, principal.owner_id, col)).filter(r => isCurrent(r)).map(factView));
      const msg = url.searchParams.get('msg');
      return new Response(renderPage({ collections: cols, pending, facts, csrf, message: msg }), { status: 200, headers: HEADERS });
    }

    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    const reqOrigin = request.headers.get('origin');
    if (reqOrigin !== origin) return new Response('Origin denied.', { status: 403, headers: { 'cache-control': 'no-store' } });

    const body = new URLSearchParams(await request.text());
    if (!safeEq(body.get('csrf'), csrf)) return new Response('Invalid CSRF token.', { status: 403, headers: { 'cache-control': 'no-store' } });

    const redirectMsg = msg => new Response(null, { status: 303, headers: { location: `/?msg=${encodeURIComponent(msg)}`, 'cache-control': 'no-store' } });
    const pending = await listPending(db, principal);

    if (url.pathname === '/approve') {
      const p = pending.find(x => x.id === body.get('proposal_id') && x.collection === body.get('collection'));
      if (!p || p.problem || !safeEq(p.digest, body.get('expected_digest'))) return redirectMsg('Proposal no longer available or digest changed.');
      return redirectMsg(await approve(db, p, principal));
    }
    if (url.pathname === '/edit') {
      const p = pending.find(x => x.id === body.get('proposal_id') && x.collection === body.get('collection'));
      if (!p || p.problem || p.command.operation !== 'put' || !safeEq(p.digest, body.get('expected_digest'))) {
        return redirectMsg('Proposal no longer available or digest changed.');
      }
      const content = (body.get('content') ?? '').replace(/\r\n?/g, '\n').trim();
      if (!content || content.includes('\0') || content.length > MAX_CONTENT) {
        return redirectMsg('Enter 1 to ' + MAX_CONTENT + ' characters without null bytes. The proposal is unchanged.');
      }
      return redirectMsg(await reviseAndApprove(db, p, content, principal));
    }
    if (url.pathname === '/reject') {
      const p = pending.find(x => x.id === body.get('proposal_id') && x.collection === body.get('collection'));
      if (!p) return redirectMsg('Proposal already handled.');
      return redirectMsg(await reject(db, p, principal));
    }
    if (url.pathname === '/approve-all') {
      const col = body.get('collection');
      const items = new Set(body.getAll('item'));
      const matched = pending.filter(p => p.collection === col && !p.problem && items.has(`${p.id}:${p.digest}`));
      const out = await approveShown(db, matched, principal);
      const skipped = items.size - matched.length + out.skipped.length;
      return redirectMsg(`Saved ${out.written.length}, approved but not written ${out.approved_not_written.length}, skipped ${skipped}.`);
    }
    if (url.pathname === '/close') {
      onClose?.();
      return new Response('<!doctype html><meta charset="utf-8"><p>Local review server closed. You can close this tab.</p>', { status: 200, headers: HEADERS });
    }
    return new Response('Not Found', { status: 404 });
  };

  handler.bootToken = bootToken;
  return handler;
}

/** Start an ephemeral 127.0.0.1 HTTP server for interactive browser review; closes on Done or 15 min idle. */
export async function startLocalWebReview(db, { collections, openBrowser = true } = {}) {
  let app, server, timer, doneResolve;
  const done = new Promise(resolve => { doneResolve = resolve; });
  const shutdown = () => {
    clearTimeout(timer);
    if (server) server.close(() => doneResolve());
    else doneResolve();
  };
  const resetIdle = () => { clearTimeout(timer); timer = setTimeout(shutdown, 15 * 60 * 1000); };

  async function respond(req, res) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      // Allow for URL encoding of the full text plus form metadata.
      size += chunk.length;
      if (size > 96 * 1024) {
        res.writeHead(413, HEADERS);
        res.end('Form too large.');
        return;
      }
      chunks.push(chunk);
    }
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
    const request = new Request(`${app.origin}${req.url}`, { method: req.method, headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
    const response = await app(request);
    if (response.ok || response.status === 303) resetIdle();
    const bytes = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    res.end(bytes);
  }

  server = createServer((req, res) => {
    respond(req, res).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) res.writeHead(500, HEADERS);
      res.end('Review could not finish. Refresh to check the current status before retrying.');
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  app = createLocalReviewApp(db, { origin, collections, onClose: () => setTimeout(shutdown, 50) });
  app.origin = origin;
  resetIdle();

  const openUrl = `${origin}/open/${app.bootToken}`;
  console.log(`Local web review listening on ${origin}\nOpen once in your browser:\n  ${openUrl}\nPress Ctrl+C or click "Done (close server)" to stop.`);
  if (openBrowser) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', openUrl] : [openUrl];
    const browser = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    browser.once('error', () => console.error('Open the printed link manually.'));
    browser.unref();
  }
  const onSig = () => shutdown();
  process.once('SIGINT', onSig);
  await done;
  process.removeListener('SIGINT', onSig);
}
