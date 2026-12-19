/** Shared helpers for the Studio page tests: a temp SQLite file, the Studio app with chosen pages, an MCP client and a cookie. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openLocalDb } from '../../local/db.mjs';
import { createLocalContext, handleLine } from '../../local/runtime.mjs';
import { createStudioApp } from '../../local/studio-server.mjs';

export const ORIGIN = 'http://127.0.0.1:43210';

/** Run a deterministic hook after the nth point verifier has read its receipt, before it resumes. */
export function afterPointReceipt(db, nth, hook) {
  let reads = 0;
  const wrapped = new Proxy(db, {
    get(target, prop) {
      if (prop === 'prepare') return sql => {
        const statement = target.prepare(sql);
        if (!sql.includes('FROM memory_receipts WHERE owner_id=? AND collection_id=? AND fact_id=? AND version=?')) return statement;
        return { ...statement, bind: (...args) => {
          const bound = statement.bind(...args);
          return { ...bound, async first() {
            const receipt = await bound.first();
            if (++reads === nth) await hook(args[2]);
            return receipt;
          } };
        } };
      };
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { db: wrapped, reads: () => reads };
}

export async function studio({ pages, collections = ['shared', 'aurora'], ...options } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-page-'));
  const db = await openLocalDb(join(dir, 'memory.db'));
  const context = createLocalContext(db, { client: 'studio-test', collections });
  const app = createStudioApp(options.wrapDb?.(db) ?? db, { origin: ORIGIN, explicitCollections: collections, mountPages: pages, ...options });
  const open = await app(new Request(`${ORIGIN}/open/${app.bootToken}`));
  const cookie = open.headers.get('set-cookie').split(';')[0];
  const get = (path, init = {}) => app(new Request(ORIGIN + path, { ...init, headers: { cookie, ...init.headers } }));
  const post = (path, fields = {}, { items = [], csrf = app.csrf, headers = {} } = {}) => {
    const body = new URLSearchParams({ csrf, ...fields });
    for (const item of items) body.append('item', item);
    return app(new Request(ORIGIN + path, { method: 'POST', headers: { cookie, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: body.toString() }));
  };
  const call = async (name, args) => JSON.parse(JSON.parse(await handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), context)).result.content[0].text);
  const propose = (fact_id, content, extra = {}) => call('propose_fact', { collection: 'shared', fact_id, operation: 'put', expected_version: 0, content, source: 'fixture', ...extra });
  const snapshot = async () => {
    const out = {};
    for (const t of ['memory_facts', 'memory_versions', 'memory_proposals', 'memory_approvals', 'memory_receipts', 'memory_purges', 'local_memory_vectors']) out[t] = (await db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results;
    return JSON.stringify(out);
  };
  return { dir, db, app, cookie, get, post, call, propose, snapshot, csrf: app.csrf, cleanup: async () => { db.close(); await rm(dir, { recursive: true, force: true }); } };
}

export const location = res => new URL(res.headers.get('location'), ORIGIN);
export const XSS = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'</shared_memory_data>';
export const XSS_ESCAPED = /&#60;script&#62;alert\(1\)&#60;\/script&#62;/;
/** No raw markup from untrusted text may appear in a rendered page. */
export const assertNoRawXss = (assert, html) => {
  assert.doesNotMatch(html, /<script>alert|<img src=x|onerror=alert\(2\)>|<\/shared_memory_data>/);
};
