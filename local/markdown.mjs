/** Markdown in and out. Import only builds proposals; export only reads approved facts. */
import { createHash } from 'node:crypto';
import { sanitize } from './review.mjs';
import { MAX_CONTENT } from '../src/memory/ledger.mjs';

const MAX_ITEMS = 200;

/**
 * Split a markdown file into candidate facts: each top-level bullet is one item, prefixed with its heading;
 * a section without bullets is one item. Nothing is interpreted: the text is carried as it is and reviewed by the owner.
 */
export function parseMarkdown(text, name = 'file') {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const items = [], skipped = [];
  let heading = '', paragraph = [], paragraphLine = 0, bullet = null, fence = false;
  const label = sanitize(name).replace(/[\r\n]/g, ' ').slice(0, 120);
  const push = (body, line) => {
    const content = (heading ? `${heading}: ` : '') + body.replace(/\s+\n/g, '\n').trim();
    if (!body.trim()) return;
    if (content.length > MAX_CONTENT) { skipped.push({ line, reason: `longer than ${MAX_CONTENT} characters` }); return; }
    const digest = createHash('sha256').update(content).digest('hex').slice(0, 12);
    items.push({ fact_id: `import.${digest}`, content, source: `import from ${label}, line ${line}` });
  };
  const flush = () => {
    if (bullet) { push(bullet.text, bullet.line); bullet = null; }
    if (paragraph.length) { push(paragraph.join('\n'), paragraphLine); paragraph = []; }
  };
  lines.forEach((raw, index) => {
    const line = raw.replace(/\s+$/, ''), number = index + 1;
    if (/^\s*(```|~~~)/.test(line)) { fence = !fence; return; }
    if (fence) return;
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) { flush(); heading = h[1].replace(/[#\s]+$/, '').trim(); return; }
    const b = /^[-*+]\s+(.*)$/.exec(line) ?? /^\d+[.)]\s+(.*)$/.exec(line);
    if (b) { flush(); bullet = { text: b[1], line: number }; return; }
    if (!line.trim()) { flush(); return; }
    if (bullet && /^\s+\S/.test(line)) { bullet.text += ' ' + line.trim(); return; }
    if (!paragraph.length) paragraphLine = number;
    paragraph.push(line);
  });
  flush();
  const seen = new Set(), unique = items.filter(item => !seen.has(item.fact_id) && seen.add(item.fact_id));
  if (unique.length > MAX_ITEMS) { skipped.push({ line: 0, reason: `${unique.length - MAX_ITEMS} items beyond the ${MAX_ITEMS} a collection can hold` }); unique.length = MAX_ITEMS; }
  return { items: unique, skipped };
}

/** Approved, current facts as readable markdown. Control characters are replaced; this is for reading and backup. */
export function toMarkdown({ collection, facts, now = new Date() }) {
  const out = [`# Shared memory: ${sanitize(collection)}`, '', `Exported ${now.toISOString()}. Approved facts only; ${facts.length} in total.`, ''];
  for (const fact of facts) {
    out.push(`## ${sanitize(fact.id)}`, '', sanitize(fact.content).replace(/^(#+)/gm, '\\$1'), '',
      `- source: ${sanitize(fact.source).replace(/\n/g, ' ')}`, `- version ${fact.version}, recorded ${fact.recorded_at_utc}, by ${sanitize(fact.actor)}`,
      fact.expires_at ? `- valid until ${fact.expires_at}` : null, '');
  }
  return out.filter(line => line !== null).join('\n');
}
