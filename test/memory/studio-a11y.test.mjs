/** Static accessibility checks for the rendered Studio pages (EN and IT) and the contrast of the studio.css tokens.
 *  This is a lint over server-rendered HTML and CSS. It is not a WCAG conformance claim: no screen reader, no axe, no layout. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { studio } from './studio-testkit.mjs';
import { pages } from '../../local/studio/pages/index.mjs';

const VOID = new Set(['meta', 'link', 'input', 'br', 'hr', 'img', 'path', 'col']);
const strip = html => html.replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '');

/** Tiny tokenizer: elements with attributes, parent links and text. Enough for server-rendered Studio HTML. */
function parse(html) {
  const root = { tag: '#root', attrs: {}, children: [], text: '', parent: null };
  let node = root;
  const re = /<(\/)?([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^\s=>\/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/)?>|([^<]+)/g;
  const all = [];
  for (const m of strip(html).matchAll(re)) {
    if (m[5] !== undefined) { for (let n = node; n; n = n.parent) n.text += m[5]; continue; }
    const tag = m[2].toLowerCase();
    if (m[1]) { let n = node; while (n && n.tag !== tag) n = n.parent; if (n?.parent) node = n.parent; continue; }
    const attrs = {};
    for (const a of m[3].matchAll(/([^\s=>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
    const el = { tag, attrs, children: [], text: '', parent: node };
    node.children.push(el); all.push(el);
    if (!VOID.has(tag) && !m[4]) node = el;
  }
  return { root, all };
}
const decode = s => s.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(n)).replace(/&amp;/g, '&');
const within = (el, tag) => { for (let n = el.parent; n; n = n.parent) if (n.tag === tag) return n; return null; };
const hiddenEl = el => { for (let n = el; n; n = n.parent) if ('hidden' in n.attrs || n.attrs['aria-hidden'] === 'true') return true; return false; };
const nameOf = (el, byId) => {
  const a = el.attrs;
  if (a['aria-label']?.trim()) return a['aria-label'];
  if (a['aria-labelledby']) return a['aria-labelledby'].split(/\s+/).map(id => byId.get(id)?.text ?? '').join(' ').trim();
  const imgName = (function walk(e) { for (const c of e.children) { if (c.tag === 'img' && c.attrs.alt?.trim()) return c.attrs.alt; if (c.tag === 'svg' && c.attrs['aria-label']) return c.attrs['aria-label']; const r = walk(c); if (r) return r; } return ''; })(el);
  return (el.text.trim() || imgName).trim();
};

/** Returns a list of problems for one rendered page. */
export function audit(html, { language }) {
  const { all } = parse(html);
  const problems = [];
  const byId = new Map(); const dupes = [];
  for (const el of all) if (el.attrs.id !== undefined) { if (byId.has(el.attrs.id)) dupes.push(el.attrs.id); byId.set(el.attrs.id, el); }
  if (dupes.length) problems.push(`duplicate ids: ${dupes.join(', ')}`);
  const html0 = all.find(e => e.tag === 'html');
  if (html0?.attrs.lang !== language) problems.push(`html lang is ${html0?.attrs.lang}, expected ${language}`);
  for (const el of all.filter(e => 'lang' in e.attrs)) if (el.tag !== 'html' && !/^[a-z]{2}$/.test(el.attrs.lang)) problems.push(`bad lang value ${el.attrs.lang}`);
  if (!all.some(e => e.tag === 'title' && e.text.trim())) problems.push('no title');
  // headings
  const headings = all.filter(e => /^h[1-6]$/.test(e.tag) && !hiddenEl(e));
  if (headings.filter(h => h.tag === 'h1').length !== 1) problems.push(`h1 count ${headings.filter(h => h.tag === 'h1').length}`);
  let prev = 0;
  for (const h of headings) { const level = Number(h.tag[1]); if (prev && level > prev + 1) problems.push(`heading jump h${prev} -> h${level} ("${h.text.trim().slice(0, 40)}")`); if (!h.text.trim()) problems.push(`empty ${h.tag}`); prev = level; }
  // landmarks
  const banners = all.filter(e => e.tag === 'header' && e.parent?.tag === 'body');
  if (banners.length !== 1) problems.push(`banner count ${banners.length}`);
  const mains = all.filter(e => e.tag === 'main');
  if (mains.length !== 1) problems.push(`main count ${mains.length}`);
  if (all.filter(e => e.tag === 'footer' && e.parent?.tag === 'body').length !== 1) problems.push('footer count != 1');
  const navs = all.filter(e => e.tag === 'nav');
  if (!navs.length) problems.push('no nav');
  for (const n of navs) if (!n.attrs['aria-label'] && !n.attrs['aria-labelledby']) problems.push('nav without a name');
  const current = all.filter(e => e.tag === 'a' && e.attrs['aria-current'] === 'page' && within(e, 'nav'));
  if (current.length > 1) problems.push(`aria-current count ${current.length}`);
  // skip link
  const skip = all.find(e => e.tag === 'a' && /skip-link/.test(e.attrs.class ?? ''));
  if (!skip) problems.push('no skip link');
  else if (!byId.has(skip.attrs.href?.replace(/^#/, ''))) problems.push(`skip link target ${skip.attrs.href} missing`);
  else if (byId.get(skip.attrs.href.slice(1)).tag !== 'main') problems.push('skip link does not target main');
  // references
  for (const el of all) for (const attr of ['aria-labelledby', 'aria-describedby', 'aria-controls']) for (const id of (el.attrs[attr] ?? '').split(/\s+/).filter(Boolean)) if (!byId.has(id)) problems.push(`${el.tag} ${attr} -> missing #${id}`);
  // form controls
  const labelFor = new Set(all.filter(e => e.tag === 'label' && e.attrs.for).map(e => e.attrs.for));
  for (const el of all.filter(e => ['input', 'select', 'textarea'].includes(e.tag))) {
    const type = (el.attrs.type ?? 'text').toLowerCase();
    if (el.tag === 'input' && ['hidden', 'submit', 'button', 'reset', 'image'].includes(type)) { if (type !== 'hidden' && !(el.attrs.value || el.attrs['aria-label'])) problems.push(`${type} input without a name`); continue; }
    const id = el.attrs.id;
    const named = (id && labelFor.has(id) && byId.get(id) === el && all.find(l => l.tag === 'label' && l.attrs.for === id)?.text.trim()) || within(el, 'label') || el.attrs['aria-label']?.trim() || el.attrs['aria-labelledby'];
    if (!named) problems.push(`${el.tag}[name=${el.attrs.name}] has no label`);
    if (el.attrs.placeholder && !named) problems.push(`${el.tag} relies on placeholder`);
  }
  // names
  for (const el of all.filter(e => e.tag === 'button' || (e.tag === 'a' && 'href' in e.attrs) || e.attrs.role === 'button')) {
    if (hiddenEl(el)) continue;
    if (!nameOf(el, byId)) problems.push(`${el.tag} without an accessible name (${el.attrs.href ?? el.attrs.class ?? ''})`);
  }
  for (const el of all.filter(e => e.tag === 'summary')) if (!el.text.trim()) problems.push('summary without text');
  // media
  for (const el of all.filter(e => e.tag === 'img')) if (el.attrs.alt === undefined) problems.push('img without alt');
  for (const el of all.filter(e => e.tag === 'svg')) if (el.attrs['aria-hidden'] !== 'true' && !el.attrs['aria-label'] && el.attrs.role !== 'img' && !el.children.some(c => c.tag === 'title')) problems.push('svg neither hidden nor named');
  // tables
  for (const table of all.filter(e => e.tag === 'table')) {
    const ths = all.filter(e => e.tag === 'th' && within(e, 'table') === table);
    if (!ths.length) problems.push('table without th');
    for (const th of ths) if (!th.attrs.scope && !th.attrs.id) problems.push(`th "${th.text.trim().slice(0, 30)}" without scope`);
    if (ths.some(th => !th.text.trim() && !th.attrs['aria-label'])) problems.push('empty th without a name');
  }
  // tabindex, dialogs, live regions
  for (const el of all) if (el.attrs.tabindex !== undefined && Number(el.attrs.tabindex) > 0) problems.push(`positive tabindex on ${el.tag}`);
  for (const el of all.filter(e => e.tag === 'dialog')) if (!el.attrs['aria-labelledby'] && !el.attrs['aria-label']) problems.push('dialog without a name');
  for (const el of all.filter(e => e.tag === 'details')) if (!el.children.some(c => c.tag === 'summary')) problems.push('details without summary');
  for (const el of all.filter(e => e.attrs.tabindex === '0' && !['a', 'button', 'input', 'select', 'textarea', 'summary'].includes(e.tag))) if (!nameOf(el, byId) && !el.text.trim()) problems.push(`focusable ${el.tag} without name`);
  for (const el of all.filter(e => e.tag === 'pre' && e.attrs.tabindex === '0')) if (!el.attrs['aria-label'] && !el.attrs['aria-labelledby']) problems.push('focusable pre without a name');
  if (!all.some(e => e.attrs['aria-live'] || e.attrs.role === 'status' || e.attrs.role === 'alert')) problems.push('no live region');
  const forms = all.filter(e => e.tag === 'form' && e.attrs.method === 'post' && !e.attrs.action);
  if (forms.length) problems.push('post form without action');
  return problems;
}

// -- contrast ---------------------------------------------------------------------------
const hexToRgb = hex => { const h = hex.replace('#', ''); return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255); };
const lin = c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const lum = hex => { const [r, g, b] = hexToRgb(hex).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const tokensOf = block => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map(m => [m[1], m[2]]));
export async function themes() {
  const css = await readFile(new URL('../../local/studio/assets/studio.css', import.meta.url), 'utf8');
  const light = tokensOf(css.match(/:root\s*\{[\s\S]*?\n\}/)[0]);
  const dark = { ...light, ...tokensOf(css.match(/:root\[data-theme="dark"\]\s*\{[\s\S]*?\n\}/)[0]) };
  const sys = { ...light, ...tokensOf(css.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{[\s\S]*?\n  \}/)[0]) };
  return { css, light, dark, sys };
}

const TEXT_PAIRS = [['ink', 'paper'], ['ink', 'wash'], ['ink-2', 'paper'], ['ink-2', 'wash'], ['muted', 'paper'], ['muted', 'wash'], ['accent-ink', 'paper'], ['accent-ink', 'wash'], ['accent-ink', 'accent-soft'], ['ink', 'accent-soft'], ['danger', 'paper'], ['danger', 'wash'], ['on-accent', 'accent']];

test('text tokens in studio.css meet 4.5:1 in light, dark and system-dark themes', async () => {
  const { light, dark, sys } = await themes();
  assert.deepEqual(sys, dark, 'the system-dark block mirrors the explicit dark theme');
  for (const [name, tokens] of Object.entries({ light, dark })) {
    for (const [fg, bg] of TEXT_PAIRS) assert.ok(tokens[fg] && tokens[bg], `${fg}/${bg} defined`), assert.ok(ratio(tokens[fg], tokens[bg]) >= 4.5, `${name}: ${fg} on ${bg} is ${ratio(tokens[fg], tokens[bg]).toFixed(2)}`);
  }
});

test('focus ring meets 3:1 against the page backgrounds', async () => {
  const { light, dark, css } = await themes();
  assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\)/);
  for (const [name, tokens] of Object.entries({ light, dark })) {
    for (const bg of ['paper', 'wash', 'accent-soft']) assert.ok(ratio(tokens.focus, tokens[bg]) >= 3, `${name}: focus ring on ${bg} is ${ratio(tokens.focus, tokens[bg]).toFixed(2)}`);
  }
});

test('stylesheet keeps visible focus, no outline removal and a reduced-motion rule', async () => {
  const { css } = await themes();
  assert.doesNotMatch(css.replace(/\.page:focus\s*\{[^}]*\}/, ''), /outline:\s*(none|0)\b/);
  assert.match(css, /prefers-reduced-motion/);
});

// -- rendered pages ---------------------------------------------------------------------
const PATHS = { start: '/start', overview: '/', library: '/library', 'library detail': '/library/fact/shared/garden.peppers', inbox: '/inbox', health: '/health', activity: '/activity', context: '/context', inspector: '/inspector', trust: '/trust', settings: '/settings' };

test('every Studio page passes the static accessibility lint in English and Italian', async () => {
  const t = await studio({ pages });
  try {
    await t.propose('garden.tomatoes', 'Tomatoes are planted in May.');
    await t.post('/library/save', { collection: 'shared', fact_id: 'garden.peppers', expected_version: '0', content: 'Peppers need warmth.', source: 'owner note' });
    await t.post('/library/save', { collection: 'shared', fact_id: 'garden.peppers', expected_version: '1', content: 'Peppers need more warmth.', source: 'owner note' });
    const failures = [];
    for (const language of ['en', 'it']) {
      const headers = language === 'it' ? { cookie: `${t.cookie}; sm_studio_language=it` } : {};
      const rendered = Object.entries(PATHS).map(async ([name, path]) => [name, await (await t.get(path, { headers })).text()]);
      rendered.push((async () => ['inspector POST search', await (await t.post('/inspector', { q: 'tomatoes' }, { headers })).text()])());
      rendered.push((async () => ['trust verify', await (await t.post('/trust/verify', {}, { headers })).text()])());
      rendered.push((async () => ['not found', await (await t.get('/nowhere', { headers })).text()])());
      for (const [name, html] of await Promise.all(rendered)) {
        for (const problem of audit(html, { language })) failures.push(`${language} ${name}: ${problem}`);
        const { all } = parse(html);
        assert.equal(all.filter(e => e.tag === 'a' && e.attrs['aria-current'] === 'page' && within(e, 'nav')).length, name === 'not found' || /POST|verify/.test(name) ? all.filter(e => e.tag === 'a' && e.attrs['aria-current'] === 'page' && within(e, 'nav')).length : 1, `${language} ${name}: exactly one aria-current in the main navigation`);
      }
    }
    assert.deepEqual(failures, []);
  } finally { await t.cleanup(); }
});

test('the audit itself catches the defects it claims to', () => {
  const bad = '<!doctype html><html lang="en"><head><title>x</title></head><body><header></header><main><h1>a</h1><h3>b</h3><input id="q"><a href="/x"></a><table><tr><th>n</th></tr></table><div tabindex="3"></div><svg></svg></main></body></html>';
  const found = audit(bad, { language: 'en' }).join('\n');
  for (const expected of [/heading jump/, /no label/, /without an accessible name/, /without scope/, /positive tabindex/, /svg neither/, /no skip link/, /no nav/, /footer count/, /no live region/]) assert.match(found, expected);
});

test('navigation shows five primary sections and keeps the rest under an Advanced disclosure', async () => {
  const t = await studio({ pages });
  try {
    const primary = ['/start', '/inbox', '/library', '/health', '/settings'];
    const advanced = ['/', '/activity', '/context', '/inspector', '/trust'];
    const labels = { en: [['Start', 'Inbox', 'Library', 'Health', 'Settings'], ['Overview', 'Activity', 'Context', 'Inspector', 'Trust Center'], 'Advanced'],
      it: [['Inizia', 'Inbox', 'Libreria', 'Salute', 'Impostazioni'], ['Panoramica', 'Attività', 'Contesto', 'Inspector', 'Trust Center'], 'Avanzate'] };
    for (const [language, [first, rest, summary]] of Object.entries(labels)) {
      const headers = language === 'it' ? { cookie: `${t.cookie}; sm_studio_language=it` } : {};
      for (const path of [...primary, ...advanced]) {
        const html = await (await t.get(path, { headers })).text();
        const nav = /<nav class="site-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)[1];
        const [shown, more] = nav.split('<details');
        const links = part => [...part.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(m => [m[1], decode(m[2])]);
        assert.deepEqual(links(shown), primary.map((href, i) => [href, first[i]]), `${language} ${path}`);
        assert.deepEqual(links(more), advanced.map((href, i) => [href, rest[i]]), `${language} ${path}`);
        assert.ok(more.includes(`<summary>${summary}</summary>`));
        assert.equal(/^[^>]*\sopen>/.test(more), advanced.includes(path), `${language} ${path}: open only on an advanced page`);
        assert.ok(nav.includes(`<a href="${path}" aria-current="page">`), `${language} ${path}: current link`);
      }
    }
  } finally { await t.cleanup(); }
});
