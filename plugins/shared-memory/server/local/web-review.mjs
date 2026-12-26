/** Ephemeral localhost review UI in masitto-style: single-use boot token, HttpOnly cookie, strict CSP, Origin + CSRF. */
import { createHash } from 'node:crypto';
import { escapeHtml as esc } from '../src/platform/html.mjs';
import { currentRows, isCurrent, factView, MAX_CONTENT } from '../src/memory/ledger.mjs';
import { projectReadFacts } from '../src/memory/trust.mjs';
import { parseOwnerCollections } from './db.mjs';
import { ownerPrincipal } from './runtime.mjs';
import { listPending, approve, reject, approveShown, reviseAndApprove, sanitize, normalizeLineBreaks } from './review.mjs';
import { priorRejection, MAX_REASON } from './proposal-outcomes.mjs';
import { resolveSigner as resolveLocalSigner } from './keys.mjs';
import { createSignerSession, sessionForSigner } from './signer-session.mjs';
import { createSessionGuard, safeEq, reviewCsp, startEphemeralServer, openInBrowser } from './web-security.mjs';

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
input[type="text"]{width:100%;padding:8px 12px;border:1px solid var(--line);border-radius:10px;font:inherit;color:var(--ink);background:var(--paper)}
textarea:focus-visible,input[type="text"]:focus-visible,button:focus-visible,summary:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.actions{display:flex;flex-wrap:wrap;gap:10px;align-items:center;margin-top:12px}
.actions form{margin:0}
.reject-form{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px}
.reject-form>details{margin-top:0}
.reject-form:has(details[open]),.reject-form>details[open]{flex:1 0 100%}
.reject-form label{display:block;margin:8px 0 4px}
.reject-form .hint{margin:4px 0 0}
button{font:inherit;cursor:pointer;border-radius:999px;padding:9px 16px;font-weight:600;font-size:14px;border:1px solid transparent}
.button-dark{background:var(--ink);color:var(--paper)}
.button-dark:hover{background:var(--ink-2)}
.button-outline{background:var(--paper);color:var(--ink);border-color:var(--line)}
.button-outline:hover{background:var(--wash)}
.notice{padding:12px 16px;border-radius:12px;background:var(--wash);border-left:4px solid var(--accent);margin-bottom:20px}
details{margin-top:10px}
summary{cursor:pointer;font-family:"IBM Plex Mono",ui-monospace,monospace;font-size:12px;color:var(--accent-ink);display:inline-block;padding:4px 0}`;

export const LOCAL_STYLE_HASH = createHash('sha256').update(LOCAL_STYLE).digest('base64');

const CSP = reviewCsp(LOCAL_STYLE_HASH);
const HEADERS = { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': CSP, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'x-content-type-options': 'nosniff' };
const hidden = values => Object.entries(values).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
const evidenceValue = value => esc(typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value) ?? String(value));

function evidenceBlock(command) {
  const parts = [];
  if (Array.isArray(command.links)) {
    const items = command.links.length
      ? command.links.map(link => `<li>${esc(sanitize(String(link?.type ?? '')))} -&gt; ${esc(sanitize(String(link?.target_id ?? '')))}</li>`).join('')
      : '<li>(none)</li>';
    parts.push(`<div class="eyebrow">Links</div><ul class="content-list">${items}</ul>`);
  }
  if (Array.isArray(command.witnesses)) {
    const items = command.witnesses.length
      ? command.witnesses.map(witness => {
        const fields = Object.entries(witness ?? {}).filter(([key]) => key !== 'kind')
          .map(([key, value]) => ` <span class="mono">${esc(sanitize(key))}=${evidenceValue(value)}</span>`).join('');
        return `<li>${esc(sanitize(String(witness?.kind ?? '')))}${fields}</li>`;
      }).join('')
      : '<li>(none)</li>';
    parts.push(`<div class="eyebrow">Witnesses</div><ul class="content-list">${items}</ul>`);
  }
  return parts.length ? `<div class="evidence">${parts.join('')}</div>` : '';
}

function conflictBlock(proposal) {
  const conflicts = Array.isArray(proposal.explicit_conflicts) ? proposal.explicit_conflicts : [];
  if (!conflicts.length) return '';
  const items = conflicts.map(c => `<li>${esc(sanitize(String(c.type)))} ${esc(sanitize(String(c.direction)))} <strong>${esc(sanitize(String(c.target_id)))}</strong> (v${esc(String(c.target_version ?? '?'))})</li>`).join('');
  return `<div class="notice"><strong>Explicit conflict if approved.</strong> The facts stay as they are now until you approve; after approval both will show as contested until resolved. <ul>${items}</ul></div>`;
}

function priorRejectionBlock(pr) {
  if (!pr) return '';
  const raw = String(pr.rejected_at ?? '');
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(raw);
  const when = m ? `<time datetime="${esc(raw)}">${esc(`${m[1]} ${m[2]} UTC`)}</time>` : esc(raw);
  let sentence;
  if (pr.match === 'same_text') sentence = `You rejected this same text on ${when}.`;
  else if (pr.match === 'same_fact_id') sentence = `You rejected another text for this ID on ${when}.`;
  else if (pr.match === 'same_deletion') sentence = `You rejected deleting this fact on ${when}.`;
  else sentence = `You rejected a similar proposal on ${when}.`;
  const reason = pr.reason ? ` Reason: ${esc(sanitize(pr.reason))}` : '';
  return `<div class="notice"><strong>Advice, not a decision.</strong> ${sentence}${reason}</div>`;
}

function renderPage({ collections, pending, facts, csrf, message, sessionNotice = null, lockable = false, priorById = new Map() }) {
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
    const evidence = evidenceBlock(c);
    const reasonId = `p-${esc(p.id)}-reason`;
    const rejectForm = `<form class="reject-form" method="post" action="/reject">${hidden({ csrf, collection: p.collection, proposal_id: p.id })}<button class="button-outline">Reject</button><details><summary>Add a reason</summary><label class="eyebrow" for="${reasonId}">Reason (optional)</label><input type="text" id="${reasonId}" name="reason" maxlength="${MAX_REASON}" aria-describedby="${reasonId}-hint"><p class="eyebrow hint" id="${reasonId}-hint">Optional. Assistants connected to this collection can read it.</p></details></form>`;
    const editBox = put && !p.problem ? `<details><summary>Edit text before saving</summary><form method="post" action="/edit">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest })}<textarea name="content" rows="5" maxlength="${MAX_CONTENT}" required>${esc(sanitize(normalizeLineBreaks(c.content)))}</textarea><div class="actions"><button class="button-dark">Save edited fact</button></div></form></details>` : '';
    const controls = p.problem
      ? `<p class="mono">${esc(p.problem)}</p><div class="actions">${rejectForm}</div>`
      : `<div class="actions"><form method="post" action="/approve">${hidden({ csrf, collection: p.collection, proposal_id: p.id, expected_digest: p.digest })}<button class="button-dark">Approve and save</button></form>${rejectForm}</div>${editBox}`;
    return `<article class="panel"><div class="panel-head"><h3>${esc(c.fact_id)}</h3>${badge}</div>${meta}${conflictBlock(p)}${body}${priorRejectionBlock(priorById.get(p.id))}${evidence}${controls}</article>`;
  }).join('');

  const byCol = Map.groupBy(pending.filter(p => !p.problem), p => p.collection);
  const approveAllForms = [...byCol].filter(([, list]) => list.length > 1).map(([col, list]) => {
    const items = list.slice(0, 60).map(p => `<input type="hidden" name="item" value="${esc(`${p.id}:${p.digest}`)}">`).join('');
    return `<form method="post" action="/approve-all">${hidden({ csrf, collection: col })}${items}<button class="button-outline">Approve all ${esc(Math.min(list.length, 60))} in ${esc(col)}</button></form>`;
  }).join('');

  const stored = facts.map(f => `<article class="panel"><div class="panel-head"><h3>${esc(f.collection)} / ${esc(f.id)}</h3><span class="status-pill ${f.status === 'contested' ? 'pill-pending' : 'pill-current'}">v${esc(f.version)}${f.status === 'contested' ? ' · contested' : ''} · ${esc(sanitize(f.actor))}</span></div><pre>${esc(sanitize(f.content))}</pre><div class="eyebrow">source: ${esc(sanitize(f.source))}</div></article>`).join('');

  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shared Memory — Local Review</title><style>${LOCAL_STYLE}</style>
<main>
  <header class="page-heading">
    <div>
      <div class="eyebrow">(01) Local Review · ${esc(collections.join(', '))}</div>
      <h1>Shared Memory<i>.</i></h1>
      <p class="page-description"><span class="marker">Assistants propose, you review.</span> Changes write directly to your local SQLite file.</p>
    </div>
    <div class="actions">
      ${lockable ? `<form method="post" action="/lock">${hidden({ csrf })}<button class="button-outline">Block signing</button></form>` : ''}
      <form method="post" action="/close">${hidden({ csrf })}<button class="button-outline">Done (close server)</button></form>
    </div>
  </header>
  ${sessionNotice ? `<p class="notice" role="note"><strong>Read-only session.</strong> ${esc(sessionNotice)}</p>` : ''}
  ${message ? `<p class="notice">${esc(message)}</p>` : ''}
  <h2>Pending proposals (${pending.length})</h2>
  ${pending.length ? cards : '<p class="muted">No waiting proposals.</p>'}
  ${approveAllForms ? `<div class="actions">${approveAllForms}</div>` : ''}
  <h2>Approved memory (${facts.length})</h2>
  ${facts.length ? stored : '<p class="muted">No approved facts yet.</p>'}
</main></html>`;
}

/** Pure Request -> Response handler for local web review (testable without opening sockets). */
export function createLocalReviewApp(db, { origin, collections, onClose, signer: givenSigner, keysDir, sessionNotice = null,
  session = null, now, inactivityMs, sessionIdleMs, absoluteMs } = {}) {
  const cols = parseOwnerCollections(collections);
  const principal = ownerPrincipal({ collections: cols });
  const guard = createSessionGuard({ cookieName: 'sm_local_review', origin });
  const { bootToken, csrf } = guard;
  // File-backed signers given directly to review --web also get the session lifetime. External/hardware
  // signers have no unlocked session and are never wrapped. A pre-built controller takes precedence.
  let managedSession = session ?? (givenSigner ? sessionForSigner(givenSigner) : null);
  if (!managedSession && givenSigner && typeof givenSigner.sign === 'function' && givenSigner.external !== true) {
    managedSession = createSignerSession({ signer: givenSigner, now, inactivityMs: inactivityMs ?? sessionIdleMs, absoluteMs });
  }
  const sessionState = () => managedSession ? managedSession.status() : null;
  const sessionNoticeNow = () => {
    const state = sessionState();
    if (state) return state.status === 'locked' ? `Signing is locked (${state.code ?? 'SIGNER_FAILED'}): this session can read but not change memory. Restart from a terminal and enter the key passphrase, or approve in the terminal. Nothing is saved unsigned.` : null;
    return typeof sessionNotice === 'function' ? sessionNotice() : sessionNotice;
  };
  const lockableNow = () => sessionState()?.status === 'unlocked';

  // D5(a)/D9: when a local key is configured, approval signing is mandatory (no silent unsigned fallback).
  // There is no unsigned option for the web UI, even from tests: only terminal review/set/purge can use --unsigned.
  const approvalOptions = async () => {
    const signer = await resolveLocalSigner(db, { keysDir, owner: principal.owner_id, signer: givenSigner, ...(managedSession ? { session: managedSession } : {}) });
    return { signer, ...(managedSession ? { session: managedSession } : {}) };
  };
  const lockedCodes = new Set(['PASSPHRASE_REQUIRED', 'INVALID_PASSPHRASE', 'SIGNER_UNAVAILABLE', 'SIGNER_FAILED', 'EXTERNAL_SIGNER_FAILED', 'SESSION_LOCKED', 'SESSION_EXPIRED']);
  const failureMessage = error => {
    if (error?.saved || error?.saved_written) {
      return 'The change was saved, but its receipt could not be signed; the record is unsigned and is not a pending proposal. No automatic retry was performed.';
    }
    if (lockedCodes.has(error?.code)) {
      return `Signing is locked or unavailable for this session (${error.code}); the change was not saved and nothing was changed. Restart review --web from a terminal and enter the key passphrase, or approve in the terminal.`;
    }
    if (error?.code === 'KEY_REVOKED') {
      return 'The local signing key was revoked; the change was not saved and nothing was changed. Restart with another key or create a new one.';
    }
    return `Not saved${error?.code ? ` (${error.code})` : ''}. Nothing was changed.`;
  };

  const handler = async (request) => {
    const url = new URL(request.url);
    const boot = guard.boot(request, url);
    if (boot.state === 'ok') {
      return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': boot.cookie, 'cache-control': 'no-store' } });
    }
    if (boot.state === 'denied' && url.pathname === `/open/${bootToken}`) {
      return new Response('Boot link already used.', { status: 403, headers: { 'cache-control': 'no-store' } });
    }

    if (!guard.authenticated(request)) {
      return new Response('Forbidden: open the one-time link printed in your terminal.', { status: 403, headers: { 'cache-control': 'no-store' } });
    }

    if (request.method === 'GET' && url.pathname === '/') {
      const pending = await listPending(db, principal);
      const priorById = new Map();
      for (const p of pending) {
        try {
          const pr = await priorRejection(db, principal.owner_id, p.collection, p.command);
          if (pr) priorById.set(p.id, pr);
        } catch { /* advisory lookup only */ }
      }
      const facts = [];
      for (const col of cols) {
        const rows = (await currentRows(db, principal.owner_id, col)).filter(r => isCurrent(r));
        facts.push(...await projectReadFacts(db, principal.owner_id, col, rows.map(factView), { rows }));
      }
      const msg = url.searchParams.get('msg');
      return new Response(renderPage({ collections: cols, pending, facts, csrf, message: msg, sessionNotice: sessionNoticeNow(), lockable: lockableNow(), priorById }), { status: 200, headers: HEADERS });
    }

    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
    if (!guard.originOk(request)) return new Response('Origin denied.', { status: 403, headers: { 'cache-control': 'no-store' } });

    const body = new URLSearchParams(await request.text());
    if (!guard.csrfOk(body)) return new Response('Invalid CSRF token.', { status: 403, headers: { 'cache-control': 'no-store' } });

    const redirectMsg = msg => new Response(null, { status: 303, headers: { location: `/?msg=${encodeURIComponent(msg)}`, 'cache-control': 'no-store' } });
    if (url.pathname === '/lock') {
      managedSession?.lock?.('explicit');
      return redirectMsg('Signing locked for this session. Restart review --web from a terminal to unlock.');
    }
    if (url.pathname !== '/close' && managedSession) {
      const state = managedSession.status();
      if (state.status === 'locked') return redirectMsg(failureMessage({ code: state.code === 'SESSION_EXPIRED' ? 'SESSION_EXPIRED' : 'SESSION_LOCKED' }));
    }
    const pending = await listPending(db, principal);

    if (url.pathname === '/approve') {
      const p = pending.find(x => x.id === body.get('proposal_id') && x.collection === body.get('collection'));
      if (!p || p.problem || !safeEq(p.digest, body.get('expected_digest'))) return redirectMsg('Proposal no longer available or digest changed.');
      try { return redirectMsg(await approve(db, p, principal, await approvalOptions())); }
      catch (error) { return redirectMsg(failureMessage(error)); }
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
      try { return redirectMsg(await reviseAndApprove(db, p, content, principal, await approvalOptions())); }
      catch (error) { return redirectMsg(failureMessage(error)); }
    }
    if (url.pathname === '/reject') {
      const p = pending.find(x => x.id === body.get('proposal_id') && x.collection === body.get('collection'));
      if (!p) return redirectMsg('Proposal already handled.');
      const reason = body.has('reason') ? body.get('reason') : undefined;
      try { return redirectMsg(await reject(db, p, principal, reason === undefined ? undefined : { reason })); }
      catch (error) {
        if (error?.code === 'INVALID_REASON') {
          return redirectMsg(`Reason must be ${MAX_REASON} characters or fewer. The proposal is unchanged and still waiting.`);
        }
        return redirectMsg(failureMessage(error));
      }
    }
    if (url.pathname === '/approve-all') {
      const col = body.get('collection');
      const items = new Set(body.getAll('item'));
      const matched = pending.filter(p => p.collection === col && !p.problem && items.has(`${p.id}:${p.digest}`));
      try {
        const out = await approveShown(db, matched, principal, await approvalOptions());
        const skipped = items.size - matched.length + out.skipped.length;
        return redirectMsg(`Saved ${out.written.length}, approved but not written ${out.approved_not_written.length}, skipped ${skipped}.`);
      } catch (error) { return redirectMsg(failureMessage(error)); }
    }
    if (url.pathname === '/close') {
      onClose?.();
      return new Response('<!doctype html><meta charset="utf-8"><p>Local review server closed. You can close this tab.</p>', { status: 200, headers: HEADERS });
    }
    return new Response('Not Found', { status: 404 });
  };

  handler.bootToken = bootToken;
  handler.session = managedSession;
  return handler;
}

/** Start an ephemeral 127.0.0.1 HTTP server for interactive browser review; closes on Done or 15 min idle. */
export async function startLocalWebReview(db, { collections, openBrowser = true, idleMs, signer, keysDir, sessionNotice = null, ...sessionOptions } = {}) {
  let server;
  const disposeSession = () => { try { server?.app?.session?.dispose?.(); } catch { /* best effort */ } };
  server = await startEphemeralServer({
    createApp: ({ origin, close }) => createLocalReviewApp(db, { origin, collections, onClose: close, signer, keysDir, sessionNotice, ...sessionOptions }),
    maxBodyBytes: 96 * 1024, // allows for URL encoding of the full text plus form metadata
    tooLarge: { headers: HEADERS, text: 'Form too large.' },
    failure: { headers: HEADERS, text: 'Review could not finish. Refresh to check the current status before retrying.' },
    ...(idleMs && { idleMs }),
    onClose: disposeSession
  });
  server.done.then(() => server?.app?.session?.dispose?.());
  const openUrl = `${server.origin}/open/${server.app.bootToken}`;
  console.log(`Local web review listening on ${server.origin}\nOpen once in your browser:\n  ${openUrl}\nPress Ctrl+C or click "Done (close server)" to stop.`);
  if (openBrowser) openInBrowser(openUrl, { onError: () => console.error('Open the printed link manually.') });
  await server.done;
}
