#!/usr/bin/env node
/**
 * Builds README.html from README.md: a single page with a contents rail and both colour themes.
 *
 *   node docs/tools/build-readme-html.mjs            # write README.html
 *   node docs/tools/build-readme-html.mjs --check    # exit 1 when README.html is out of date
 *
 * The converter handles the Markdown that README.md uses: headings, paragraphs, tables, fenced code,
 * lists, block quotes, images, links, bold, italics and inline code. Anything else in README.md should
 * be added here first.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export const slug = (s) => s.toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\w\s-]/g, '').trim().replace(/\s/g, '-');

/** Inline Markdown. Code spans are set aside first so nothing inside them is interpreted. */
function inline(text) {
  const spans = [];
  let s = text.replace(/`([^`]+)`/g, (_, code) => { spans.push(`<code>${esc(code)}</code>`); return `\u0000${spans.length - 1}\u0000`; });
  s = esc(s);
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, src) => `<img src="${src}" alt="${alt}">`);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => `<a href="${href}">${label}</a>`);
  s = s.replace(/&lt;(https?:\/\/[^&\s]+)&gt;/g, (_, url) => `<a href="${url}">${url}</a>`);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => spans[Number(i)]).replace(/\\\|/g, '|');
}

const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
const isTableAt = (lines, i) => lines[i].startsWith('|') && /^\|[\s:|-]+\|$/.test(lines[i + 1] || '');
const startsBlock = (l) => /^(#{1,6} |```|> |[-*] |\d+\. |!\[|\|)/.test(l);

/** Blocks of README.md as HTML, and the headings for the contents rail. */
export function convert(md) {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out = []; const toc = [];
  let title = ''; let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }
    let m;
    if ((m = line.match(/^(#{1,6}) (.+)$/))) {
      const level = m[1].length; const plain = m[2].replace(/[`*]/g, ''); const id = slug(plain);
      if (level === 1) title = plain;
      if (level === 2) toc.push({ id, text: plain });
      out.push(level === 1 ? `<h1>${inline(m[2])}</h1>` : `<h${level} id="${id}">${inline(m[2])}</h${level}>`);
      i += 1;
    } else if (line.startsWith('```')) {
      const lang = line.slice(3).trim(); const body = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith('```')) { body.push(lines[i]); i += 1; }
      i += 1;
      out.push(`<pre${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(body.join('\n'))}</code></pre>`);
    } else if (isTableAt(lines, i)) {
      const head = cells(line); const rows = [];
      i += 2;
      while (i < lines.length && lines[i].startsWith('|')) { rows.push(cells(lines[i])); i += 1; }
      out.push(`<div class="table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
    } else if (line.startsWith('> ')) {
      const body = [];
      while (i < lines.length && lines[i].startsWith('> ')) { body.push(lines[i].slice(2)); i += 1; }
      out.push(`<blockquote>${inline(body.join(' '))}</blockquote>`);
    } else if ((m = line.match(/^([-*]|\d+\.) /))) {
      const ordered = /\d/.test(m[1][0]); const items = [];
      while (i < lines.length && /^([-*]|\d+\.) /.test(lines[i])) { items.push(lines[i].replace(/^([-*]|\d+\.) /, '')); i += 1; }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.map((it) => `<li>${inline(it)}</li>`).join('')}</${tag}>`);
    } else if (line.startsWith('![')) {
      out.push(`<figure>${inline(line)}</figure>`);
      i += 1;
    } else {
      const body = [];
      while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) { body.push(lines[i]); i += 1; }
      if (!body.length) throw new Error(`build-readme-html: cannot convert line ${i + 1}: ${line}`);
      out.push(/ · \[/.test(body[0]) ? `<nav class="jump">${inline(body.join(' '))}</nav>` : `<p>${inline(body.join(' '))}</p>`);
    }
  }
  return { title, toc, body: out.join('\n') };
}

const CSS = `
:root { color-scheme: light dark;
  --bg:#fff; --surface:#f6f8fa; --line:#d0d7de; --text:#1f2328; --muted:#59636e; --link:#0969da; --code:#eff2f5; --accent:#0969da; --quote:#ddf4ff; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) {
  --bg:#0d1117; --surface:#161b22; --line:#3d444d; --text:#e6edf3; --muted:#9198a1; --link:#58a6ff; --code:#1f252d; --accent:#58a6ff; --quote:#121d2f; } }
:root[data-theme="light"] { color-scheme: light; }
:root[data-theme="dark"] { color-scheme: dark;
  --bg:#0d1117; --surface:#161b22; --line:#3d444d; --text:#e6edf3; --muted:#9198a1; --link:#58a6ff; --code:#1f252d; --accent:#58a6ff; --quote:#121d2f; }
* { box-sizing: border-box; }
html { scroll-behavior: smooth; scroll-padding-top: 16px; -webkit-text-size-adjust: 100%; }
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif; }
a { color: var(--link); text-decoration: none; } a:hover { text-decoration: underline; }
.page { display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 48px; max-width: 1160px; margin: 0 auto; padding: 0 32px; }
.rail { position: sticky; top: 0; align-self: start; max-height: 100vh; overflow: auto; padding: 32px 0; font-size: 14px; }
.rail strong { display: block; margin-bottom: 12px; font-size: 16px; }
.rail ul { list-style: none; margin: 0; padding: 0; }
.rail li a { display: block; padding: 5px 10px; margin-left: -10px; border-radius: 6px; color: var(--muted); }
.rail li a:hover { background: var(--surface); color: var(--text); text-decoration: none; }
.rail li a.on { background: var(--surface); color: var(--text); font-weight: 600; }
.theme { margin-top: 16px; width: 100%; padding: 6px 10px; border: 1px solid var(--line); border-radius: 6px; background: var(--surface); color: var(--text); font: inherit; cursor: pointer; }
main { padding: 32px 0 80px; min-width: 0; }
h1 { margin: 0 0 8px; font-size: 40px; line-height: 1.15; letter-spacing: -.02em; }
h2 { margin: 48px 0 14px; padding-bottom: 8px; border-bottom: 1px solid var(--line); font-size: 26px; line-height: 1.25; }
h3 { margin: 28px 0 10px; font-size: 18px; }
p { margin: 12px 0; } ul, ol { margin: 12px 0; padding-left: 24px; } li { margin: 4px 0; }
main > p:first-of-type { font-size: 18px; color: var(--muted); }
figure { margin: 18px 0; } img { display: block; max-width: 100%; height: auto; }
code { padding: .15em .35em; border-radius: 5px; background: var(--code); font: .88em ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; overflow-wrap: anywhere; }
pre { position: relative; margin: 14px 0; padding: 14px 16px; overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; background: var(--surface); line-height: 1.45; }
pre code { padding: 0; background: none; font-size: 14px; overflow-wrap: normal; }
blockquote { margin: 14px 0; padding: 12px 16px; border-left: 4px solid var(--accent); border-radius: 0 8px 8px 0; background: var(--quote); }
.table { margin: 14px 0; overflow-x: auto; border: 1px solid var(--line); border-radius: 10px; }
table { width: 100%; border-collapse: collapse; font-size: 15px; }
th, td { padding: 9px 14px; text-align: left; vertical-align: top; border-top: 1px solid var(--line); }
thead th { border-top: 0; background: var(--surface); font-size: 13px; font-weight: 600; color: var(--muted); white-space: nowrap; }
td code { overflow-wrap: break-word; }
td:first-child code { white-space: nowrap; }
.jump { display: none; }
@media (max-width: 860px) {
  .page { display: block; padding: 0 16px; }
  .rail { display: none; }
  .jump { display: block; margin: 16px 0; font-size: 14px; color: var(--muted); }
  main { padding-top: 24px; } h1 { font-size: 32px; }
  td:first-child code { white-space: normal; }
  th, td { padding: 8px 10px; }
}
`;

const JS = `
(function () {
  var root = document.documentElement, btn = document.getElementById('theme');
  var read = function () { try { return localStorage.getItem('agenthub.docs.theme'); } catch (e) { return null; } };
  var dark = function () { var t = root.dataset.theme; return t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches; };
  var paint = function () { btn.textContent = dark() ? 'Light theme' : 'Dark theme'; };
  var saved = read(); if (saved === 'light' || saved === 'dark') root.dataset.theme = saved;
  paint();
  btn.addEventListener('click', function () {
    var next = dark() ? 'light' : 'dark'; root.dataset.theme = next;
    try { localStorage.setItem('agenthub.docs.theme', next); } catch (e) { /* storage unavailable */ }
    paint();
  });
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', paint);
  var links = [].slice.call(document.querySelectorAll('.rail li a'));
  var mark = function (id) { links.forEach(function (a) { a.classList.toggle('on', a.getAttribute('href') === '#' + id); }); };
  if ('IntersectionObserver' in window) {
    var io = new IntersectionObserver(function (es) { es.forEach(function (e) { if (e.isIntersecting) mark(e.target.id); }); }, { rootMargin: '0px 0px -80% 0px' });
    document.querySelectorAll('main h2[id]').forEach(function (h) { io.observe(h); });
  }
})();
`;

export function page(md) {
  const { title, toc, body } = convert(md);
  return `<!doctype html>
<!-- Generated from README.md by docs/tools/build-readme-html.mjs. Edit README.md, then run that script. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)}</title>
<style>${CSS}</style>
</head>
<body>
<div class="page">
<aside class="rail">
<strong>${esc(title)}</strong>
<ul>
${toc.map((t) => `<li><a href="#${t.id}">${esc(t.text)}</a></li>`).join('\n')}
</ul>
<button class="theme" id="theme" type="button">Theme</button>
</aside>
<main>
${body}
</main>
</div>
<script>${JS}</script>
</body>
</html>
`;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const html = page(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'));
  const target = path.join(ROOT, 'README.html');
  if (process.argv.includes('--check')) {
    const same = fs.existsSync(target) && fs.readFileSync(target, 'utf8') === html;
    if (!same) { process.stderr.write('README.html is out of date: run node docs/tools/build-readme-html.mjs\n'); process.exit(1); }
  } else {
    fs.writeFileSync(target, html);
    process.stdout.write(`wrote ${path.relative(process.cwd(), target)}\n`);
  }
}
