/** Memory Studio static assets: exact design tokens, self-hosted OFL fonts, safe vanilla JS, shortcut rules. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { shouldHandleShortcut, copyText, NAV_KEYS, THEMES, normalizeTheme, applyTheme, THEME_COOKIE } from '../../local/studio/assets/studio.js';
import { timestamp } from '../../local/studio/components.mjs';

const root = new URL('../../', import.meta.url);
const asset = name => fileURLToPath(new URL(`local/studio/assets/${name}`, root));
const css = await readFile(asset('studio.css'), 'utf8');
const js = await readFile(asset('studio.js'), 'utf8');

const tokenBlock = block => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
const rootBlock = /:root\s*\{([^}]*)\}/.exec(css)[1];
const tokens = tokenBlock(rootBlock);
const explicitDarkBlock = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(css)[1];
const systemDarkBlock = /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^}]*)\}\s*\}/.exec(css)[1];
const darkTokens = tokenBlock(explicitDarkBlock);
const mediaDarkTokens = tokenBlock(systemDarkBlock);

const rgb = hex => {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map(c => c + c).join('') : value;
  return [0, 2, 4].map(i => parseInt(full.slice(i, i + 2), 16) / 255);
};
const luminance = hex => {
  const [r, g, b] = rgb(hex).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test('CSS defines the exact masitto tokens and uses colors only through them', () => {
  assert.deepEqual({ paper: tokens.paper, wash: tokens.wash, ink: tokens.ink, 'ink-2': tokens['ink-2'], muted: tokens.muted, line: tokens.line, accent: tokens.accent,
    'accent-ink': tokens['accent-ink'], 'accent-soft': tokens['accent-soft'], danger: tokens.danger, radius: tokens.radius, 'radius-sm': tokens['radius-sm'] },
  { paper: '#ffffff', wash: '#f6f6f5', ink: '#0a0a0a', 'ink-2': '#333333', muted: '#555555', line: '#e4e4e4', accent: '#ff7300', 'accent-ink': '#b34f00',
    'accent-soft': '#fff1e5', danger: '#a61b1b', radius: '16px', 'radius-sm': '10px' });
  assert.equal(tokens['on-accent'], '#0a0a0a');
  assert.equal(tokens.scrim, '#0a0a0a');
  assert.match(css, /:root \{[^}]*color-scheme: light;/);
  assert.deepEqual(darkTokens, mediaDarkTokens, 'explicit dark and system dark share the same token values');
  assert.deepEqual({ paper: darkTokens.paper, wash: darkTokens.wash, ink: darkTokens.ink, 'ink-2': darkTokens['ink-2'], muted: darkTokens.muted, line: darkTokens.line,
    accent: darkTokens.accent, 'accent-ink': darkTokens['accent-ink'], 'accent-soft': darkTokens['accent-soft'], danger: darkTokens.danger },
  { paper: '#121212', wash: '#1c1c1b', ink: '#f4f4f1', 'ink-2': '#d6d6d1', muted: '#b3b3ae', line: '#343432', accent: '#ff7300', 'accent-ink': '#ff9a52',
    'accent-soft': '#3a2415', danger: '#ff8a80' });
  assert.equal(darkTokens.accent, tokens.accent, 'one orange accent in both themes');
  assert.equal(tokens['on-accent'], '#0a0a0a', 'black text on orange');
  assert.match(css, /:root\[data-theme="dark"\][^}]*color-scheme: dark;/s);
  assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  const outside = css
    .replace(/:root\s*\{[^}]*\}/, '')
    .replace(/:root\[data-theme="dark"\]\s*\{[^}]*\}/, '')
    .replace(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{[^}]*\}\s*\}/, '');
  assert.doesNotMatch(outside, /#[0-9a-fA-F]{3,8}\b/, 'no hardcoded colors outside token blocks');
  assert.doesNotMatch(outside, /rgba?\(|hsla?\(|box-shadow|gradient/i);
});

test('light and dark tokens pass WCAG contrast for text, buttons, pills and danger states', () => {
  for (const [name, palette] of [['light', tokens], ['dark', { ...tokens, ...darkTokens }]]) {
    const pairs = [
      ['ink/paper', palette.ink, palette.paper, 4.5],
      ['paper/ink', palette.paper, palette.ink, 4.5],
      ['ink-2/paper', palette['ink-2'], palette.paper, 4.5],
      ['muted/paper', palette.muted, palette.paper, 4.5],
      ['accent-ink/paper', palette['accent-ink'], palette.paper, 4.5],
      ['accent-ink/accent-soft', palette['accent-ink'], palette['accent-soft'], 4.5],
      ['danger/paper', palette.danger, palette.paper, 4.5],
      ['paper/danger', palette.paper, palette.danger, 4.5],
      ['on-accent/accent', palette['on-accent'], palette.accent, 4.5],
      ['ink/wash', palette.ink, palette.wash, 4.5]
    ];
    for (const [label, fg, bg, minimum] of pairs) {
      assert.ok(contrast(fg, bg) >= minimum, `${name} ${label}: ${contrast(fg, bg).toFixed(2)} < ${minimum}`);
    }
  }
});

test('theme selector CSS is compact, fixed-width and header controls do not select text', () => {
  assert.match(css, /\.theme-picker, \.language-picker \.select-wrap \{[^}]*width: 112px;/);
  assert.match(css, /\.theme-picker select, \.language-picker select \{[^}]*min-height: 44px;/);
  assert.match(css, /\.site-actions \.button, \.site-actions button \{[^}]*white-space: nowrap;[^}]*overflow-wrap: normal;/);
  assert.match(css, /\.site-actions \{[^}]*flex-wrap: wrap;/);
  assert.match(css, /\.site-header \{[^}]*display: grid;[^}]*grid-template-areas: "brand actions" "nav nav";/);
  assert.match(css, /@media \(max-width: 960px\) \{\s*\.site-header \{[^}]*grid-template-areas: "brand" "actions" "nav";/);
  assert.match(css, /\.site-nav a, \.site-actions[^{]*\{[^}]*-webkit-user-select: none;[^}]*user-select: none;/);
  assert.match(css, /\.pill-pending \{[^}]*background: var\(--accent\);[^}]*color: var\(--on-accent\);/);
});

test('CSS and JS reach no remote origin and use only local font files', async () => {
  for (const text of [css, js]) assert.doesNotMatch(text, /https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}|@import|googleapis|cdn/i);
  const urls = [...css.matchAll(/url\(["']?([^)"']+)["']?\)/g)].map(m => m[1]);
  assert.ok(urls.length >= 3);
  const present = new Set(await readdir(asset('fonts')));
  for (const url of urls) { assert.match(url, /^fonts\/[A-Za-z0-9-]+\.woff2$/); assert.ok(present.has(url.slice(6)), url); }
  assert.equal([...css.matchAll(/@font-face/g)].length, 3);
  assert.equal([...css.matchAll(/font-display:\s*swap/g)].length, 3);
});

test('font files are real WOFF2 and licenses are SIL OFL 1.1', async () => {
  for (const name of await readdir(asset('fonts'))) {
    const bytes = await readFile(asset(`fonts/${name}`));
    assert.equal(bytes.subarray(0, 4).toString('latin1'), 'wOF2', name);
    assert.ok(bytes.length > 4000, name);
  }
  for (const name of ['InterTight-OFL.txt', 'IBMPlexMono-OFL.txt']) {
    const text = await readFile(fileURLToPath(new URL(`licenses/${name}`, root)), 'utf8');
    assert.match(text, /SIL Open Font License, Version 1\.1/);
    assert.match(text, /SIL OPEN FONT LICENSE Version 1\.1 - 26 February 2007/);
  }
});

test('JS is vanilla and avoids dynamic code, HTML injection and network calls', () => {
  assert.doesNotMatch(js, /\beval\s*\(|new Function|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|importScripts|\bimport\s*\(/);
  assert.doesNotMatch(js, /\bimport\s+[^;]*from/);
});

test('CSS carries focus, 375px layout, reduced motion and the components the pages use', () => {
  assert.match(css, /:focus-visible\s*\{[^}]*outline:\s*3px solid var\(--focus\);[^}]*outline-offset:\s*3px/);
  assert.match(css, /@media \(max-width: 720px\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /min-height: 44px/);
  assert.match(css, /overflow-wrap: anywhere/);
  for (const selector of ['.skip-link', '.site-nav', '.panel', '.status-pill', '.notice-error', '.empty', '.table-wrap', 'table.data', '.diff-lines', '.history', '.field', '.filters',
    '.button-dark', '.button-outline', '.button-danger', '.stats', '.stat', '.meta', '.help-dialog', '.visually-hidden', '.fact-card', 'pre']) {
    assert.ok(css.includes(selector), selector);
  }
});

test('CSS keeps table rows aligned, styles selects and lists, and does not reset navigation lists', () => {
  assert.match(css, /table\.data td \{[^}]*padding: 10px 12px;/);
  assert.match(css, /table\.data tbody th \{[^}]*padding: 10px 12px;[^}]*vertical-align: top;/);
  assert.doesNotMatch(css, /table\.data tbody th \{[^}]*padding: 0 12px/);
  assert.doesNotMatch(css, /table\.data a,[^{]*\{[^}]*min-height: 44px/);
  assert.match(css, /table\.data a \{[^}]*padding-block: [^;]+;[^}]*margin-block: [^;]+;/);

  assert.match(css, /\.select-wrap \{[^}]*position: relative;/);
  assert.match(css, /\.select-wrap select \{[^}]*appearance: none;[^}]*-webkit-appearance: none;[^}]*padding-right: 40px;/);
  assert.match(css, /\.select-wrap \.select-chevron \{[^}]*position: absolute;/);
  assert.match(css, /input\[type="file"\]::file-selector-button/);

  assert.match(css, /\.content-list \{[^}]*padding-left:/);
  assert.match(css, /\.content-list > li::marker \{[^}]*color: var\(--accent\);/);
  assert.match(css, /\.preview-list \{/);
  assert.match(css, /main ul:not\(\[class\]\), main ol:not\(\[class\]\)/);
  assert.match(css, /\.notice \.content-list \{/);
  // Navigation and page-specific lists must keep their own layout.
  assert.match(css, /\.site-nav ul \{[^}]*list-style: none;/);
  assert.match(css, /\.quick-links \{[^}]*list-style: none;/);
  assert.match(css, /\.fact-list \{[^}]*list-style: none;/);
  assert.match(css, /\.history \{[^}]*list-style: none;/);
  assert.match(css, /\.report-section \{/);

  const mobile = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(mobile, /\.filters \.field \{[^}]*flex-basis: 100%;/);
  assert.match(mobile, /\.filters > \.button, \.filters > button \{[^}]*width: 100%;/);
});

const key = (k, extra = {}) => ({ key: k, target: { tagName: 'BODY' }, ...extra });

test('shortcuts: navigation, search and help only', () => {
  assert.deepEqual(shouldHandleShortcut(key('?', { shiftKey: true })), { action: 'help' });
  assert.deepEqual(shouldHandleShortcut(key('g')), { action: 'chord' });
  for (const [k, path] of Object.entries(NAV_KEYS)) assert.deepEqual(shouldHandleShortcut(key(k), { chord: true }), { action: 'navigate', path });
  assert.equal(shouldHandleShortcut(key('z'), { chord: true }), null);
  assert.equal(shouldHandleShortcut(key('i')), null, 'a letter without the g chord does nothing');
  assert.deepEqual(shouldHandleShortcut(key('/'), { hasSearch: true }), { action: 'search' });
  assert.equal(shouldHandleShortcut(key('/')), null);
});

test('shortcuts are ignored in fields, with modifiers, repeats and composition', () => {
  for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A', 'SUMMARY']) assert.equal(shouldHandleShortcut({ key: 'g', target: { tagName } }), null, tagName);
  assert.equal(shouldHandleShortcut({ key: 'g', target: { tagName: 'DIV', isContentEditable: true } }), null);
  for (const mod of ['ctrlKey', 'metaKey', 'altKey', 'repeat', 'isComposing', 'defaultPrevented']) assert.equal(shouldHandleShortcut(key('g', { [mod]: true })), null, mod);
  assert.equal(shouldHandleShortcut(key('G', { shiftKey: true })), null);
});

test('no key can trigger approve, reject, edit, delete or purge', () => {
  const actions = new Set();
  for (const k of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789?/!@#$%^&*()-_=+[]{};:,.<>~`|\\ \n'.split('').concat(['Enter', 'Delete', 'Backspace', 'Escape', 'Tab'])) {
    for (const state of [{}, { chord: true }, { hasSearch: true }, { chord: true, hasSearch: true }]) {
      const hit = shouldHandleShortcut(key(k, { shiftKey: k === '?' }), state);
      if (hit) actions.add(hit.action);
      if (hit?.path) assert.ok(Object.values(NAV_KEYS).includes(hit.path));
    }
  }
  assert.deepEqual([...actions].sort(), ['chord', 'help', 'navigate', 'search']);
  assert.ok(Object.values(NAV_KEYS).every(path => !/approve|reject|edit|delete|purge|close/.test(path)));
  assert.doesNotMatch(js, /\.submit\(|requestSubmit|\.click\(\)|data-shortcut/);
});

test('repeated header Help and Done activations are guarded without blocking a single submit', () => {
  assert.match(js, /if \(dialog && !dialog\.open\) dialog\.showModal\?\.\(\);/);
  assert.match(js, /form\[action="\/close"\][\s\S]*?let closing = false;[\s\S]*?if \(closing\) \{ event\.preventDefault\(\); return; \}/);
});


test('theme preference normalizes and writes the allowlisted session cookie and data-theme', () => {
  assert.deepEqual([...THEMES], ['system', 'light', 'dark']);
  assert.equal(normalizeTheme('dark'), 'dark');
  assert.equal(normalizeTheme('evil'), 'system');
  const attributes = new Map();
  const doc = {
    cookie: '',
    documentElement: {
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: name => attributes.delete(name)
    }
  };
  assert.equal(applyTheme(doc, 'light'), 'light');
  assert.equal(attributes.get('data-theme'), 'light');
  assert.equal(doc.cookie, `${THEME_COOKIE}=light; Path=/; SameSite=Strict; Max-Age=31536000`);
  assert.equal(applyTheme(doc, 'dark'), 'dark');
  assert.equal(attributes.get('data-theme'), 'dark');
  assert.equal(applyTheme(doc, 'system'), 'system');
  assert.equal(attributes.has('data-theme'), false);
  assert.equal(doc.cookie, `${THEME_COOKIE}=system; Path=/; SameSite=Strict; Max-Age=31536000`);
  assert.equal(applyTheme(doc, 'not-a-theme'), 'system');
});

test('copy uses the clipboard, falls back, and reports failure', async () => {
  let copied;
  assert.equal(await copyText('hello', { clipboard: { writeText: async text => { copied = text; } } }), true);
  assert.equal(copied, 'hello');
  assert.equal(await copyText('x', { clipboard: { writeText: async () => { throw new Error('denied'); } }, fallback: () => true }), true);
  assert.equal(await copyText('x', {}), false);
  assert.equal(await copyText('x', { fallback: () => { throw new Error('no'); } }), false);
});

test('timestamp exact option preserves non-zero seconds and milliseconds and shortens midnight/zero times', () => {
  assert.equal(timestamp('2026-12-23T00:00:00Z'), '<time datetime="2026-12-23T00:00:00Z">2026-12-23 00:00 UTC</time>');
  assert.equal(timestamp('2026-12-23T00:00:00Z', { exact: true }), '<time datetime="2026-12-23T00:00:00Z">2026-12-23 00:00 UTC</time>');
  assert.equal(timestamp('2026-12-23T00:00:00.000Z', { exact: true }), '<time datetime="2026-12-23T00:00:00.000Z">2026-12-23 00:00 UTC</time>');
  assert.equal(timestamp('2026-12-23T00:00:05Z'), '<time datetime="2026-12-23T00:00:05Z">2026-12-23 00:00 UTC</time>');
  assert.equal(timestamp('2026-12-23T00:00:05Z', { exact: true }), '<time datetime="2026-12-23T00:00:05Z">2026-12-23T00:00:05Z</time>');
  assert.equal(timestamp('2026-12-23T00:00:00.123Z', { exact: true }), '<time datetime="2026-12-23T00:00:00.123Z">2026-12-23T00:00:00.123Z</time>');
  assert.equal(timestamp('2026-12-01', { exact: true }), '2026-12-01');
  assert.equal(timestamp('<b>bad</b>', { exact: true }), '&#60;b&#62;bad&#60;/b&#62;');
  assert.equal(timestamp(null, { exact: true }), '');
});

test('CSS includes review fixes for diff alignment, control contrast, filters, quick links, pressed states and mobile cells', () => {
  assert.match(css, /\.diff pre \{[^}]*font-size: 15px;[^}]*line-height: 1\.55;[^}]*padding: 12px 14px;/);
  assert.match(css, /input\[type="text"\][^}]*border: 1px solid var\(--muted\);/);
  assert.match(css, /\.theme-picker select, \.language-picker select \{[^}]*border-color: var\(--muted\);/);
  assert.match(css, /\.site-actions \.button, \.site-actions button \{[^}]*border: 1px solid var\(--muted\);/);
  assert.match(css, /\.panel > p \+ p \{ margin-top: 8px; \}/);
  assert.match(css, /\.filters \{[^}]*align-items: flex-start;/);
  assert.match(css, /\.filters > \.button, \.filters > button \{[^}]*margin-top: 24px;/);
  assert.match(css, /\.quick-links \{[^}]*minmax\(min\(100%, 280px\), 1fr\)/);
  assert.match(css, /\.panel-head > a \{ margin-block: -8px; \}/);
  assert.match(css, /\.button:active, button:active \{[^}]*\}/);
  const mobile = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(mobile, /\.filters > \.button, \.filters > button \{[^}]*margin-top: 0;/);
  assert.match(mobile, /table\.data td\.cell-text \{ min-width: 240px; \}/);
});

test('CSS includes word diff, 240px form-row minimum, nav-count and quiet about-view disclosure', () => {
  assert.match(css, /\.form-row \{[^}]*minmax\(min\(100%, 240px\), 1fr\)/);
  assert.match(css, /del, ins \{[^}]*background: var\(--accent-soft\);[^}]*color: var\(--accent-ink\);/);
  assert.match(css, /del \{[^}]*text-decoration: line-through;/);
  assert.match(css, /ins \{[^}]*text-decoration: underline;/);
  assert.match(css, /\.nav-count \{[^}]*display: inline;[^}]*font-family: var\(--mono\);[^}]*font-size: 12px;[^}]*color: inherit;[^}]*margin-left: 6px;[^}]*background: transparent;/);
  assert.match(css, /details\.about-view \{[^}]*margin: 0 0 16px;[^}]*border: 0;/);
  assert.match(css, /details\.about-view > summary \{[^}]*color: var\(--muted\);[^}]*font-size: 13px;[^}]*min-height: 44px;/);
  assert.match(css, /details\.about-view > :not\(summary\) \{[^}]*max-width: 65ch;/);
});

test('CSS keeps consecutive muted report paragraphs spaced and adds quiet inbox jump links', () => {
  assert.match(css, /\.report-section > p\.muted \{ margin: 0; \}/);
  assert.match(css, /\.report-section > p \+ p\.muted \{ margin-top: 8px; \}/);
  assert.ok(css.indexOf('.report-section > p.muted { margin: 0; }') < css.indexOf('.report-section > p + p.muted { margin-top: 8px; }'));
  assert.match(css, /main \.inbox-jump ul \{[^}]*display: flex;[^}]*flex-wrap: wrap;/);
  assert.match(css, /\.inbox-jump a \{[^}]*min-height: 44px;[^}]*border: 1px solid var\(--line\);[^}]*background: var\(--wash\);/);
});
