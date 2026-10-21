/**
 * Tiny markdown renderer for model output. Escapes first, then adds a small set of constructs:
 * headings, paragraphs (single newlines kept as <br>), bold / italic / strike, inline code,
 * fenced code, block quotes, ordered / unordered (nested) lists, pipe tables, rules, links
 * (http/https/mailto only) and bare URLs. Raw HTML in the source is shown as text.
 */
import { esc } from './html.js';

const SAFE_URL = /^(https?:\/\/|mailto:)/i;
const LIST_RE = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
const FENCE_RE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const QUOTE_RE = /^\s{0,3}>/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

const cache = new Map();
const CACHE_MAX = 3000;

/** Rendered HTML string. Results are memoised by source, so re-rendering a long timeline is cheap. */
export function md(src, { inlineOnly = false } = {}) {
  const key = `${inlineOnly ? 'i' : 'b'}${src ?? ''}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const text = String(src ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
  const out = inlineOnly ? inline(text) : blocks(text.split('\n'));
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, out);
  return out;
}

function isTableStart(lines, i) {
  return lines[i].includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]) && lines[i + 1].includes('-');
}

function isBlockStart(lines, i) {
  const l = lines[i];
  return FENCE_RE.test(l) || HEADING_RE.test(l) || HR_RE.test(l) || QUOTE_RE.test(l) || LIST_RE.test(l) || isTableStart(lines, i);
}

function blocks(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (!line.trim()) { i++; continue; }
    if ((m = line.match(FENCE_RE))) {
      const fence = m[1];
      const lang = m[2];
      const buf = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) { buf.push(lines[i]); i++; }
      i++;
      out.push(`<pre class="md-pre"${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(buf.join('\n'))}</code></pre>`);
      continue;
    }
    if ((m = line.match(HEADING_RE))) {
      const level = Math.min(6, m[1].length + 2);
      out.push(`<h${level} class="md-h">${inline(m[2])}</h${level}>`);
      i++;
      continue;
    }
    if (HR_RE.test(line)) { out.push('<hr>'); i++; continue; }
    if (QUOTE_RE.test(line)) {
      const buf = [];
      while (i < lines.length && QUOTE_RE.test(lines[i])) { buf.push(lines[i].replace(/^\s{0,3}>\s?/, '')); i++; }
      out.push(`<blockquote>${blocks(buf)}</blockquote>`);
      continue;
    }
    if (isTableStart(lines, i)) {
      const [h, next] = table(lines, i);
      out.push(h);
      i = next;
      continue;
    }
    if (LIST_RE.test(line)) {
      const [h, next] = list(lines, i);
      out.push(h);
      i = next;
      continue;
    }
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) { buf.push(lines[i]); i++; }
    out.push(`<p>${buf.map((l) => inline(l.trim())).join('<br>')}</p>`);
  }
  return out.join('');
}

function splitRow(row) {
  const t = row.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let cur = '';
  for (let k = 0; k < t.length; k++) {
    if (t[k] === '\\' && t[k + 1] === '|') { cur += '|'; k++; continue; }
    if (t[k] === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += t[k];
  }
  cells.push(cur.trim());
  return cells;
}

function table(lines, start) {
  const head = splitRow(lines[start]);
  const aligns = splitRow(lines[start + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : null));
  const al = (k) => (aligns[k] ? ` style="text-align:${aligns[k]}"` : '');
  let i = start + 2;
  const rows = [];
  while (i < lines.length && lines[i].trim() && lines[i].includes('|')) { rows.push(splitRow(lines[i])); i++; }
  const th = head.map((c, k) => `<th${al(k)}>${inline(c)}</th>`).join('');
  const body = rows.map((r) => `<tr>${head.map((_, k) => `<td${al(k)}>${inline(r[k] ?? '')}</td>`).join('')}</tr>`).join('');
  return [`<div class="md-table"><table><thead><tr>${th}</tr></thead><tbody>${body}</tbody></table></div>`, i];
}

function list(lines, start) {
  const items = [];
  let i = start;
  while (i < lines.length) {
    const l = lines[i];
    const m = l.match(LIST_RE);
    if (m) {
      items.push({ indent: m[1].replace(/\t/g, '    ').length, ordered: /\d/.test(m[2]), start: parseInt(m[2], 10), text: m[3] });
      i++;
      continue;
    }
    if (l.trim() && /^\s{2,}\S/.test(l) && items.length) { items[items.length - 1].text += `\n${l.trim()}`; i++; continue; }
    if (!l.trim() && i + 1 < lines.length && LIST_RE.test(lines[i + 1])) { i++; continue; }
    break;
  }
  let h = '';
  const stack = [];
  for (const it of items) {
    while (stack.length && it.indent < stack[stack.length - 1].indent) h += `</li></${stack.pop().tag}>`;
    const want = it.ordered ? 'ol' : 'ul';
    if (stack.length && it.indent === stack[stack.length - 1].indent && stack[stack.length - 1].tag !== want) h += `</li></${stack.pop().tag}>`;
    const top = stack[stack.length - 1];
    if (!top || it.indent > top.indent) {
      h += `<${want}${it.ordered && it.start > 1 ? ` start="${it.start}"` : ''}>`;
      stack.push({ indent: it.indent, tag: want });
    } else {
      h += '</li>';
    }
    h += `<li>${it.text.split('\n').map(inline).join('<br>')}`;
  }
  while (stack.length) h += `</li></${stack.pop().tag}>`;
  return [h, i];
}

function inline(s) {
  let out = '';
  let last = 0;
  const re = /(`+)([\s\S]*?[^`])\1(?!`)/g;
  let m;
  while ((m = re.exec(s))) {
    out += spans(s.slice(last, m.index));
    out += `<code>${esc(m[2].replace(/^ ([\s\S]*) $/, '$1'))}</code>`;
    last = m.index + m[0].length;
  }
  return out + spans(s.slice(last));
}

const link = (href, label) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;

function spans(t) {
  if (!t) return '';
  const held = [];
  const hold = (h) => `\u0000${held.push(h) - 1}\u0000`;
  t = t.replace(/\[([^\]\n]+)\]\(\s*<?([^\s)>]+)>?(?:\s+"[^"\n]*")?\s*\)/g, (all, label, url) => (SAFE_URL.test(url) ? hold(link(url, emphasis(esc(label)))) : all));
  t = t.replace(/\bhttps?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]]/g, (url) => hold(link(url, esc(url))));
  t = emphasis(esc(t));
  return t.replace(/\u0000(\d+)\u0000/g, (_, n) => held[Number(n)]);
}

function emphasis(t) {
  return t
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w)/g, '$1<strong>$2</strong>')
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, '$1<em>$2</em>')
    .replace(/(^|[^_\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![_\w])/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
}
