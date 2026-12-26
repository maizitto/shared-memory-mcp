/** Studio HTTP helpers: security headers, form parsing with explicit limits, redirects, static assets. */
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { escapeHtml } from '../../src/platform/html.mjs';
import { HARDENING_HEADERS, studioCsp } from '../web-security.mjs';
import { StudioError } from './errors.mjs';

export const esc = escapeHtml;
const ASSET_DIR = fileURLToPath(new URL('./assets/', import.meta.url));

export const securityHeaders = (extra = {}) => ({ ...HARDENING_HEADERS, 'content-security-policy': studioCsp(), ...extra });
export const htmlResponse = (body, { status = 200, headers = {} } = {}) => new Response(body, { status, headers: securityHeaders({ 'content-type': 'text/html; charset=utf-8', ...headers }) });
export const textResponse = (body, status = 200, headers = {}) => new Response(body, { status, headers: securityHeaders({ 'content-type': 'text/plain; charset=utf-8', ...headers }) });
/** Redirects only to fixed server-built paths, never to a value taken from the request. */
export const redirect = (location, headers = {}) => new Response(null, { status: 303, headers: securityHeaders({ location, ...headers }) });

export const hidden = values => Object.entries(values).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');

/** Exactly one value for a field; a repeated field is rejected rather than silently picking one. */
export function one(form, name, { required = false } = {}) {
  const all = form.getAll(name);
  if (all.length > 1) throw new StudioError('INVALID_INPUT', { field: name });
  if (!all.length) { if (required) throw new StudioError('INVALID_INPUT', { field: name }); return undefined; }
  return all[0];
}
export function many(form, name, max) {
  const all = form.getAll(name);
  if (all.length > max) throw new StudioError('INVALID_INPUT', { field: name });
  return all;
}

/** Query parameters: same rule as form fields (no repeats). */
export const queryOne = (url, name) => one(url.searchParams, name);

export function checkFormContentType(request) {
  const type = String(request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') throw new StudioError('UNSUPPORTED_MEDIA_TYPE');
}

const ASSET_TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2' };
const FONT_NAME = /^[A-Za-z0-9-]+\.woff2$/;
let manifest;
async function assetManifest() {
  if (manifest) return manifest;
  const fonts = (await readdir(`${ASSET_DIR}fonts`).catch(() => [])).filter(name => FONT_NAME.test(name));
  manifest = new Map([['/assets/studio.css', 'studio.css'], ['/assets/studio.js', 'studio.js'], ...fonts.map(name => [`/assets/fonts/${name}`, `fonts/${name}`])]);
  return manifest;
}
/** Whitelisted files only; anything else (traversal, source maps, unknown names) is 404. */
export async function assetResponse(pathname) {
  const file = (await assetManifest()).get(pathname);
  if (!file) return null;
  let bytes;
  try { bytes = await readFile(`${ASSET_DIR}${file}`); } catch { return null; }
  const type = ASSET_TYPES[file.slice(file.lastIndexOf('.'))];
  // Static self-hosted assets: let the browser and non-persistent WKWebView keep them for the session
  // so navigation does not re-download fonts and re-flow the header. HTML stays no-store.
  return new Response(bytes, { status: 200, headers: securityHeaders({ 'content-type': type, 'cache-control': 'private, max-age=3600' }) });
}
