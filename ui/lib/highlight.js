/**
 * Syntax highlighting for source lines in review diffs: a small hand-written scanner per language,
 * run line by line, that carries the state crossing line ends (block comments, multi-line strings,
 * HTML comments and open tags, Markdown fences) from one line to the next. Every piece of text goes
 * through esc(), so the result is safe for innerHTML / raw(), and each line's HTML is self-contained:
 * a token that runs on is closed at the end of its line and reopened on the next. Tokens are
 * <span class="tok-…"> with one of TOKEN_CLASSES: kw (keywords), str (strings), com (comments),
 * num (numbers), fn (a name followed by "("), type (Capitalized names), key (JSON / YAML / TOML / INI
 * keys, CSS properties, Make targets), tag (markup tags, Markdown headings), attr (markup attributes)
 * and pre (preprocessor lines, decorators, attributes, shebangs). Punctuation stays plain text; an
 * unknown language or an over-long line is escaped text with no spans.
 */
import { esc } from './html.js';

export const TOKEN_CLASSES = Object.freeze(['tok-kw', 'tok-str', 'tok-com', 'tok-num', 'tok-fn', 'tok-type', 'tok-key', 'tok-tag', 'tok-attr', 'tok-pre']);

const EXT = new Map(Object.entries({
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', mts: 'ts', cts: 'ts', tsx: 'ts',
  json: 'json', jsonc: 'json', json5: 'json', css: 'css', scss: 'css', less: 'css',
  html: 'html', htm: 'html', vue: 'html', svelte: 'html', xml: 'xml', svg: 'xml', xsl: 'xml', plist: 'xml',
  py: 'py', pyi: 'py', go: 'go', rs: 'rs', sh: 'sh', bash: 'sh', zsh: 'sh', fish: 'sh',
  dockerfile: 'docker', mk: 'make', md: 'md', markdown: 'md', yml: 'yaml', yaml: 'yaml', toml: 'toml', sql: 'sql',
  c: 'c', h: 'c', cpp: 'c', cc: 'c', cxx: 'c', hpp: 'c', hh: 'c', m: 'c', mm: 'c',
  java: 'java', kt: 'java', kts: 'java', scala: 'java', swift: 'java',
  rb: 'rb', rake: 'rb', php: 'php', ini: 'ini', cfg: 'ini', conf: 'ini',
}));

/** Language id for a file path or name (by extension, case-insensitive, and a few basenames), or null. */
export function languageOf(path) {
  const s = String(path ?? '');
  const base = s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1).toLowerCase();
  if (!base) return null;
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'docker';
  if (base === 'makefile' || base === 'gnumakefile') return 'make';
  if (base === 'gemfile' || base === 'rakefile') return 'rb';
  if (base.startsWith('.env')) return 'ini';
  const dot = base.lastIndexOf('.');
  return dot < 0 ? null : EXT.get(base.slice(dot + 1)) ?? null;
}

// ---- character helpers ----

const isWs = (c) => c === 32 || c === 9;
const isDigit = (c) => c >= 48 && c <= 57;
const isAlpha = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isUpper = (c) => c >= 65 && c <= 90;
const skipWs = (line, i) => { while (isWs(line.charCodeAt(i))) i++; return i; };

/** Identifier table: bit 1 = may start an identifier, bit 2 = may continue one. Non-ASCII counts as both. */
function idTable(start = '', part = '') {
  const t = new Uint8Array(128);
  for (let c = 0; c < 128; c++) {
    if (isAlpha(c) || c === 95) t[c] = 3;
    else if (isDigit(c)) t[c] = 2;
  }
  for (const ch of start) t[ch.charCodeAt(0)] = 3;
  for (const ch of part) t[ch.charCodeAt(0)] |= 2;
  return t;
}
const ID = idTable();
const idStart = (t, c) => c >= 128 || (t[c] & 1) === 1;
const idPart = (t, c) => c >= 128 || (t[c] & 2) === 2;

/** Accumulates one line's HTML: plain runs and token spans, both escaped. */
class Out {
  constructor(line) { this.line = line; this.s = ''; this.p = 0; this.carry = null; }
  tok(cls, a, b) {
    if (a > this.p) this.s += esc(this.line.slice(this.p, a));
    if (b > a) this.s += `<span class="${cls}">${esc(this.line.slice(a, b))}</span>`;
    this.p = b;
  }
  done() { return this.p < this.line.length ? this.s + esc(this.line.slice(this.p)) : this.s; }
}

const span = (cls, text) => (text ? `<span class="${cls}">${esc(text)}</span>` : '');

/** Index just past the closing delimiter (backslash escapes unless raw), or -1 when the line ends first. */
function strEnd(line, i, close, raw) {
  const n = line.length;
  const c0 = close.charCodeAt(0);
  const one = close.length === 1;
  while (i < n) {
    const c = line.charCodeAt(i);
    if (c === 92 && !raw) { i += 2; continue; }
    if (c === c0 && (one || line.startsWith(close, i))) return i + close.length;
    i++;
  }
  return -1;
}

/** A character literal at line[i] === "'" ('a', '\n', '\u{1F600}'), or -1 (a Rust lifetime, a stray quote). */
function charEnd(line, i) {
  if (line.charCodeAt(i + 1) === 92) {
    const lim = Math.min(line.length, i + 12);
    for (let k = i + 3; k < lim; k++) if (line.charCodeAt(k) === 39) return k + 1;
    return -1;
  }
  const a = line.charCodeAt(i + 1);
  if (line.charCodeAt(i + 2) === 39 && a !== 39 && a === a) return i + 3;
  if (a >= 0xd800 && a <= 0xdbff && line.charCodeAt(i + 3) === 39) return i + 4;
  return -1;
}

/** Scans the string whose opening quote is at qi (the token starts at `from`, before any prefix). */
function str(L, o, line, from, qi) {
  for (const q of L.quotes) {
    if (!line.startsWith(q.open, qi)) continue;
    const k = strEnd(line, qi + q.open.length, q.close, q.raw);
    if (k < 0) {
      o.tok('tok-str', from, line.length);
      if (q.multi) o.carry = { kind: 'string', quote: q.close, raw: q.raw };
      return line.length;
    }
    o.tok(L.keyAfter && keyFollows(line, k, L.keyAfter) ? 'tok-key' : 'tok-str', from, k);
    return k;
  }
  return -1;
}

function keyFollows(line, j, ch) {
  const k = skipWs(line, j);
  return line[k] === ch && (ch !== '=' || line[k + 1] !== '=');
}

function lineComment(L, line, i) {
  for (const cm of L.comments) {
    if (!line.startsWith(cm.s, i)) continue;
    const p = i > 0 ? line.charCodeAt(i - 1) : 0;
    if (cm.when === 'ws' ? i === 0 || isWs(p)
      : cm.when === 'word' ? i === 0 || isWs(p) || p === 59 || p === 38 || p === 124 || p === 40
        : cm.when === 'start' ? skipWs(line, 0) === i
          : true) return true;
  }
  return false;
}

function numEnd(L, line, i) {
  const n = line.length;
  let j = i;
  const x = line.charCodeAt(i + 1) | 32;
  if (line.charCodeAt(i) === 48 && (x === 120 || x === 98 || x === 111)) {
    j += 2;
    while (j < n) { const d = line.charCodeAt(j) | 32; if (isDigit(d) || (d >= 97 && d <= 102) || d === 127) j++; else break; }
  } else {
    while (j < n && (isDigit(line.charCodeAt(j)) || line.charCodeAt(j) === 95)) j++;
    if (line.charCodeAt(j) === 46 && isDigit(line.charCodeAt(j + 1))) {
      j++;
      while (j < n && (isDigit(line.charCodeAt(j)) || line.charCodeAt(j) === 95)) j++;
    }
    if ((line.charCodeAt(j) | 32) === 101) {
      let k = j + 1;
      if (line.charCodeAt(k) === 43 || line.charCodeAt(k) === 45) k++;
      if (isDigit(line.charCodeAt(k))) { j = k; while (j < n && (isDigit(line.charCodeAt(j)) || line.charCodeAt(j) === 95)) j++; }
    }
  }
  while (j < n && idPart(L.id, line.charCodeAt(j)) && line.charCodeAt(j) < 128) j++; // suffixes: 10n, 1L, 2u32, 12px
  if (L.css && line.charCodeAt(j) === 37) j++;
  return j;
}

const wordEdge = (c) => c !== c || c === 0 || isWs(c) || c === 59 || c === 38 || c === 124 || c === 40 || c === 41 || c === 96;

/** The word before the whitespace ending at i ('' when line[i - 1] is not whitespace). */
function prevWord(line, i) {
  let k = i - 1;
  while (k >= 0 && isWs(line.charCodeAt(k))) k--;
  if (k === i - 1) return '';
  const e = k + 1;
  while (k >= 0 && idPart(ID, line.charCodeAt(k))) k--;
  return line.slice(k + 1, e);
}
const CTOR = new Set(['new', 'class']);

/** A property name follows: optional spaces, an optional "?", then ":" (not "::"). */
function propFollows(line, j) {
  let k = skipWs(line, j);
  if (line.charCodeAt(k) === 63) k++;
  return line.charCodeAt(k) === 58 && line.charCodeAt(k + 1) !== 58;
}

/** CSS property: at the start of a declaration, followed by ":" and not part of a selector such as a:hover {. */
function cssProperty(line, i, j) {
  let k = i - 1;
  while (k >= 0 && isWs(line.charCodeAt(k))) k--;
  if (k >= 0 && line.charCodeAt(k) !== 123 && line.charCodeAt(k) !== 59) return false;
  k = skipWs(line, j);
  if (line.charCodeAt(k) !== 58 || line.charCodeAt(k + 1) === 58) return false;
  const brace = line.indexOf('{', k);
  const semi = line.indexOf(';', k);
  if (brace >= 0 && (semi < 0 || brace < semi)) return false;
  return k + 1 >= line.length || isWs(line.charCodeAt(k + 1)) || semi >= 0 || line.indexOf('}', k) >= 0;
}

function classify(L, line, i, j, next) {
  const word = line.slice(i, j);
  const key = L.ci ? word.toLowerCase() : word;
  const prev = i > 0 ? line.charCodeAt(i - 1) : 0;
  if (L.kw.has(key)) {
    const member = prev === 46 && line.charCodeAt(i - 2) !== 46;
    const soft = L.soft?.has(key) && (next === 40 || propFollows(line, j));
    if (!(member && !L.memberKw?.has(key)) && !soft && (!L.wordKw || (wordEdge(prev) && wordEdge(next)))) return 'tok-kw';
  }
  if (L.keyAfter && keyFollows(line, j, L.keyAfter)) return 'tok-key';
  if (L.css && cssProperty(line, i, j)) return 'tok-key';
  const c = line.charCodeAt(i);
  if (L.types && isUpper(c) && next === 40 && CTOR.has(prevWord(line, i))) return 'tok-type';
  if (L.fn && next === 40) return 'tok-fn';
  if (L.macro && next === 33 && line.charCodeAt(j + 1) !== 61) return 'tok-fn';
  if (L.types && isUpper(c)) return 'tok-type';
  return null;
}

/** The generic scanner: comments, strings, numbers and identifiers, in that order at each position. */
function scanCode(L, line, state, idx) {
  const n = line.length;
  const t = L.id;
  const o = new Out(line);
  let i = 0;
  if (state) {
    const k = state.kind === 'block-comment' ? line.indexOf(L.block[1]) : strEnd(line, 0, state.quote, state.raw);
    const cls = state.kind === 'block-comment' ? 'tok-com' : 'tok-str';
    if (k < 0) { o.tok(cls, 0, n); return [o.done(), state]; }
    i = state.kind === 'block-comment' ? k + L.block[1].length : k;
    o.tok(cls, 0, i);
  } else if (L.shebang && idx === 0 && line.startsWith('#!')) {
    return [span('tok-pre', line), null];
  } else if (L.head) {
    i = L.head(o, line);
  }
  while (i < n) {
    const c = line.charCodeAt(i);
    if (isWs(c)) { i++; continue; }
    if (L.hook) { const j = L.hook(o, line, i, c); if (j > i) { i = j; continue; } }
    if (c === L.blockC && line.startsWith(L.block[0], i)) {
      const k = line.indexOf(L.block[1], i + L.block[0].length);
      if (k < 0) { o.tok('tok-com', i, n); o.carry = { kind: 'block-comment' }; break; }
      o.tok('tok-com', i, k + L.block[1].length);
      i = k + L.block[1].length;
      continue;
    }
    if (c < 128 && L.cc[c] && lineComment(L, line, i)) { o.tok('tok-com', i, n); break; }
    if (c < 128 && L.qc[c]) {
      if (c === 39 && L.charLit) {
        const k = charEnd(line, i);
        if (k > 0) { o.tok('tok-str', i, k); i = k; } else i++;
        continue;
      }
      if (!L.quoteGuard || !(i > 0 && idPart(t, line.charCodeAt(i - 1)))) {
        const k = str(L, o, line, i, i);
        if (k > i) { i = k; if (o.carry) break; continue; }
      }
    }
    if (isDigit(c) || (c === 46 && isDigit(line.charCodeAt(i + 1)) && !(i > 0 && idPart(t, line.charCodeAt(i - 1))))) {
      const j = numEnd(L, line, i);
      o.tok('tok-num', i, j);
      i = j;
      continue;
    }
    if (c === 64 && L.at) {
      let j = i + 1;
      if (idStart(t, line.charCodeAt(j))) {
        j++;
        while (j < n && (idPart(t, line.charCodeAt(j)) || (L.at === 'tok-pre' && line.charCodeAt(j) === 46 && idStart(t, line.charCodeAt(j + 1))))) j++;
        o.tok(L.at, i, j);
        i = j;
        continue;
      }
    }
    if (idStart(t, c) || (c === 45 && L.css && (line.charCodeAt(i + 1) === 45 || idStart(t, line.charCodeAt(i + 1))))) {
      let j = i + 1;
      while (j < n && idPart(t, line.charCodeAt(j))) j++;
      const next = line.charCodeAt(j);
      if (L.prefix && j - i <= 2 && (next === 34 || next === 39 || next === 35)) {
        const k = L.prefix(L, o, line, i, j, line.slice(i, j));
        if (k > i) { i = k; if (o.carry) break; continue; }
      }
      const cls = classify(L, line, i, j, next);
      if (cls) o.tok(cls, i, j);
      i = j;
      continue;
    }
    i++;
  }
  return [o.done(), o.carry];
}

// ---- per-language line starts and hooks ----

function cHead(o, line) {
  const i = skipWs(line, 0);
  if (line.charCodeAt(i) !== 35) return i;
  const s = skipWs(line, i + 1);
  let j = s;
  while (j < line.length && isAlpha(line.charCodeAt(j))) j++;
  if (j === s) return i;
  o.tok('tok-pre', i, j);
  const word = line.slice(s, j);
  if (word === 'include' || word === 'import') {
    const k = skipWs(line, j);
    const e = line.charCodeAt(k) === 60 ? line.indexOf('>', k) : -1;
    if (e > 0) { o.tok('tok-str', k, e + 1); return e + 1; }
  }
  return j;
}

function yamlHead(o, line) {
  const n = line.length;
  let i = skipWs(line, 0);
  while (line.charCodeAt(i) === 45 && (i + 1 === n || isWs(line.charCodeAt(i + 1)))) i = skipWs(line, i + 1);
  if (i >= n) return i;
  const c = line.charCodeAt(i);
  let e = -1;
  if (c === 34 || c === 39) {
    const k = strEnd(line, i + 1, line[i], c === 39);
    const m = k < 0 ? -1 : skipWs(line, k);
    if (m >= 0 && line.charCodeAt(m) === 58 && (m + 1 === n || isWs(line.charCodeAt(m + 1)))) e = k;
  } else if (!'[{>|*&!%@`#,?'.includes(line[i])) {
    for (let k = i; k < n; k++) {
      const d = line.charCodeAt(k);
      if (d === 58 && (k + 1 === n || isWs(line.charCodeAt(k + 1)))) { e = k; break; }
      if (d === 35 && isWs(line.charCodeAt(k - 1))) break;
    }
    while (e > i && isWs(line.charCodeAt(e - 1))) e--;
  }
  if (e <= i) return i;
  o.tok('tok-key', i, e);
  return e;
}

function yamlNull(o, line, i, c) {
  if (c !== 126) return -1;
  const p = line.charCodeAt(i - 1);
  const d = line.charCodeAt(i + 1);
  if ((i === 0 || isWs(p) || p === 91 || p === 44) && (d !== d || isWs(d) || d === 44 || d === 93 || d === 125)) { o.tok('tok-kw', i, i + 1); return i + 1; }
  return -1;
}

function tomlHead(o, line) {
  const n = line.length;
  const i = skipWs(line, 0);
  if (line.charCodeAt(i) !== 91) return i;
  const double = line.charCodeAt(i + 1) === 91;
  let j = double ? i + 2 : i + 1;
  for (; j < n && line.charCodeAt(j) !== 93; j++) {
    const d = line.charCodeAt(j);
    if (!(idPart(ID, d) || d === 45 || d === 46 || d === 34 || d === 39 || isWs(d))) return i;
  }
  if (j >= n) return i;
  j += double && line.charCodeAt(j + 1) === 93 ? 2 : 1;
  const r = skipWs(line, j);
  if (r < n && line.charCodeAt(r) !== 35) return i;
  o.tok('tok-kw', i, j);
  return j;
}

function iniHead(o, line) {
  const n = line.length;
  let i = skipWs(line, 0);
  const c = line.charCodeAt(i);
  if (c === 59 || c === 35) return i;
  if (c === 91) {
    const e = line.indexOf(']', i);
    const r = e < 0 ? -1 : skipWs(line, e + 1);
    if (r >= 0 && (r === n || line[r] === ';' || line[r] === '#')) { o.tok('tok-kw', i, e + 1); return e + 1; }
    return i;
  }
  if (line.startsWith('export', i) && isWs(line.charCodeAt(i + 6))) { o.tok('tok-kw', i, i + 6); i = skipWs(line, i + 6); }
  const eq = line.indexOf('=', i);
  if (eq <= i) return i;
  let e = eq;
  while (e > i && isWs(line.charCodeAt(e - 1))) e--;
  for (let k = i; k < e; k++) { const d = line.charCodeAt(k); if (d === 34 || d === 39 || d === 59 || d === 35) return i; }
  o.tok('tok-key', i, e);
  return e;
}

const DOCKER = new Set('FROM RUN CMD COPY ADD ENV ARG WORKDIR EXPOSE ENTRYPOINT LABEL USER VOLUME HEALTHCHECK SHELL STOPSIGNAL ONBUILD MAINTAINER'.split(' '));

function dockerHead(o, line) {
  let i = skipWs(line, 0);
  for (let pass = 0; pass < 2; pass++) {
    let j = i;
    while (j < line.length && isAlpha(line.charCodeAt(j))) j++;
    if (j === i || !(j === line.length || isWs(line.charCodeAt(j)))) return i;
    const w = line.slice(i, j).toUpperCase();
    if (!DOCKER.has(w)) return i;
    o.tok('tok-kw', i, j);
    if (w !== 'ONBUILD') return j;
    i = skipWs(line, j);
  }
  return i;
}

const MAKE_DIR = new Set('include -include sinclude ifeq ifneq ifdef ifndef else endif define endef export unexport override undefine vpath'.split(' '));

function makeHead(o, line) {
  if (line.charCodeAt(0) === 9) return 0; // a recipe line
  const n = line.length;
  const i = skipWs(line, 0);
  let j = i;
  while (j < n && (isAlpha(line.charCodeAt(j)) || line.charCodeAt(j) === 45)) j++;
  const d = line.charCodeAt(j);
  if (j > i && MAKE_DIR.has(line.slice(i, j)) && (j === n || isWs(d) || d === 40)) { o.tok('tok-kw', i, j); return j; }
  for (let k = i; k < n; k++) {
    const c = line.charCodeAt(k);
    if (c === 61 || c === 35) return i;
    if (c !== 58) continue;
    const c1 = line.charCodeAt(k + 1);
    if (c1 === 61 || (c1 === 58 && line.charCodeAt(k + 2) === 61)) return i; // := and ::= are assignments
    let e = k;
    while (e > i && isWs(line.charCodeAt(e - 1))) e--;
    if (e > i) o.tok('tok-key', i, e);
    return e > i ? e : i;
  }
  return i;
}

function pyPrefix(L, o, line, i, j, word) {
  return /^(?:[rbuf]|rb|br|rf|fr)$/i.test(word) && line.charCodeAt(j) !== 35 ? str(L, o, line, i, j) : -1;
}

function cPrefix(L, o, line, i, j, word) {
  if (word !== 'L' && word !== 'u' && word !== 'U' && word !== 'u8') return -1;
  if (line.charCodeAt(j) === 34) return str(L, o, line, i, j);
  const k = line.charCodeAt(j) === 39 ? charEnd(line, j) : -1;
  if (k > 0) o.tok('tok-str', i, k);
  return k;
}

function rsPrefix(L, o, line, i, j, word) {
  if (word === 'r' || word === 'br' || word === 'cr') {
    let k = j;
    while (line.charCodeAt(k) === 35) k++;
    if (line.charCodeAt(k) === 34) {
      const close = '"' + '#'.repeat(k - j);
      const e = strEnd(line, k + 1, close, true);
      if (e < 0) { o.tok('tok-str', i, line.length); o.carry = { kind: 'string', quote: close, raw: true }; return line.length; }
      o.tok('tok-str', i, e);
      return e;
    }
    return -1;
  }
  if ((word === 'b' || word === 'c') && line.charCodeAt(j) === 34) return str(L, o, line, i, j);
  const k = word === 'b' && line.charCodeAt(j) === 39 ? charEnd(line, j) : -1;
  if (k > 0) o.tok('tok-str', i, k);
  return k;
}

/** Rust attributes #[…] and #![…]. */
function rsAttr(o, line, i, c) {
  if (c !== 35) return -1;
  let k = line.charCodeAt(i + 1) === 33 ? i + 2 : i + 1;
  if (line.charCodeAt(k) !== 91) return -1;
  let depth = 0;
  for (; k < line.length; k++) {
    const d = line.charCodeAt(k);
    if (d === 91) depth++;
    else if (d === 93 && --depth === 0) { k++; break; }
  }
  o.tok('tok-pre', i, k);
  return k;
}

// ---- markup and Markdown ----

const TAG_STATE = Object.freeze({ kind: 'tag' });
const tagPart = (c) => isAlpha(c) || isDigit(c) || c === 45 || c === 95 || c === 58 || c === 46;
const attrStop = (c) => isWs(c) || c === 34 || c === 39 || c === 60 || c === 62 || c === 61 || c === 47;

function scanMarkup(line, state) {
  const n = line.length;
  const o = new Out(line);
  let i = 0;
  let inTag = false;
  if (state?.kind === 'block-comment') {
    const k = line.indexOf('-->');
    if (k < 0) return [span('tok-com', line), state];
    i = k + 3;
    o.tok('tok-com', 0, i);
  } else if (state?.kind === 'tag') {
    inTag = true;
    if (state.quote) {
      const k = line.indexOf(state.quote);
      if (k < 0) return [span('tok-str', line), state];
      i = k + 1;
      o.tok('tok-str', 0, i);
    }
  }
  let value = false;
  while (i < n) {
    const c = line.charCodeAt(i);
    if (inTag) {
      if (isWs(c)) { i++; continue; }
      if (c === 62 || (c === 47 && line.charCodeAt(i + 1) === 62)) { inTag = value = false; i += c === 62 ? 1 : 2; continue; }
      if (c === 34 || c === 39) {
        const k = line.indexOf(line[i], i + 1);
        if (k < 0) { o.tok('tok-str', i, n); return [o.done(), { kind: 'tag', quote: line[i] }]; }
        o.tok('tok-str', i, k + 1);
        i = k + 1;
        value = false;
        continue;
      }
      if (c === 61) { value = true; i++; continue; }
      let j = i;
      if (value) while (j < n && !isWs(line.charCodeAt(j)) && line.charCodeAt(j) !== 62) j++;
      else while (j < n && !attrStop(line.charCodeAt(j))) j++;
      if (j === i) { i++; continue; }
      o.tok(value ? 'tok-str' : 'tok-attr', i, j);
      value = false;
      i = j;
      continue;
    }
    if (c === 60) {
      if (line.startsWith('<!--', i)) {
        const k = line.indexOf('-->', i + 4);
        if (k < 0) { o.tok('tok-com', i, n); return [o.done(), { kind: 'block-comment' }]; }
        o.tok('tok-com', i, k + 3);
        i = k + 3;
        continue;
      }
      const d = line.charCodeAt(i + 1);
      if (d === 63) {
        const k = line.indexOf('?>', i + 2);
        const e = k < 0 ? n : k + 2;
        o.tok('tok-pre', i, e);
        i = e;
        continue;
      }
      const s = d === 47 || d === 33 ? i + 2 : i + 1;
      if (isAlpha(line.charCodeAt(s))) {
        let j = s + 1;
        while (j < n && tagPart(line.charCodeAt(j))) j++;
        o.tok('tok-tag', s, j);
        i = j;
        inTag = true;
        continue;
      }
    }
    i++;
  }
  return [o.done(), inTag ? TAG_STATE : null];
}

function fenceRun(line) {
  const i = skipWs(line, 0);
  const c = line.charCodeAt(i);
  if (c !== 96 && c !== 126) return null;
  let j = i;
  while (line.charCodeAt(j) === c) j++;
  return j - i >= 3 ? { c, len: j - i, end: j } : null;
}

function isHeading(line) {
  let i = 0;
  while (i < 3 && line.charCodeAt(i) === 32) i++;
  let j = i;
  while (line.charCodeAt(j) === 35) j++;
  return j > i && j - i <= 6 && (j === line.length || isWs(line.charCodeAt(j)));
}

function scanMd(line, state) {
  const f = fenceRun(line);
  if (state?.kind === 'fence') {
    const closes = f && f.c === state.c && f.len >= state.len && skipWs(line, f.end) === line.length;
    return closes ? [span('tok-str', line), null] : [esc(line), state];
  }
  if (f && !(f.c === 96 && line.includes('`', f.end))) return [span('tok-str', line), { kind: 'fence', c: f.c, len: f.len }];
  if (isHeading(line)) return [span('tok-tag', line), null];
  const n = line.length;
  const o = new Out(line);
  let i = line.indexOf('`');
  while (i >= 0 && i < n) {
    let j = i;
    while (line.charCodeAt(j) === 96) j++;
    let close = -1;
    for (let k = line.indexOf('`', j); k >= 0; k = line.indexOf('`', k)) {
      let m = k;
      while (line.charCodeAt(m) === 96) m++;
      if (m - k === j - i) { close = m; break; }
      k = m;
    }
    if (close > 0) { o.tok('tok-str', i, close); j = close; }
    i = line.indexOf('`', j);
  }
  return [o.done(), null];
}

// ---- language table ----

const words = (s) => new Set(s.split(/\s+/).filter(Boolean));
const q = (open, { close = open, raw = false, multi = false } = {}) => ({ open, close, raw, multi });
const DQ = q('"');
const SQ = q("'");
const BLOCK = ['/*', '*/'];
const SLASH = [{ s: '//' }];
const HASH = [{ s: '#' }];

const JS_KW = 'const let var function return if else for while do switch case break continue new delete typeof instanceof in of class extends super this import export from default async await yield try catch finally throw void null undefined true false static get set';
const JS_SOFT = 'of from get set static async';
const TS_KW = `${JS_KW} interface type enum implements declare readonly namespace keyof infer as satisfies abstract private protected public override`;
const TS_SOFT = `${JS_SOFT} type declare readonly namespace keyof infer as satisfies`;
const C_KW = 'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false NULL nullptr class namespace template typename public private protected virtual override final new delete this operator using try catch throw noexcept constexpr decltype explicit friend mutable static_cast dynamic_cast reinterpret_cast const_cast';
const JAVA_KW = 'abstract assert boolean break byte case catch char class continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public return short static super switch synchronized this throw throws transient try void volatile while true false null var record sealed permits yield fun val when is in companion override internal lateinit typealias suspend as def trait match implicit lazy func let guard struct protocol extension self Self nil inout where repeat defer weak mutating fileprivate associatedtype async await';

const LANGS = new Map();

function define(ids, spec) {
  const L = { id: ID, kw: new Set(), comments: [], quotes: [], fn: true, types: false, ...spec };
  L.cc = new Uint8Array(128);
  for (const cm of L.comments) L.cc[cm.s.charCodeAt(0)] = 1;
  L.qc = new Uint8Array(128);
  for (const x of L.quotes) L.qc[x.open.charCodeAt(0)] = 1;
  if (L.charLit) L.qc[39] = 1;
  L.blockC = L.block ? L.block[0].charCodeAt(0) : -1;
  for (const id of ids.split(' ')) LANGS.set(id, L);
}

const JS = { id: idTable('$'), block: BLOCK, comments: SLASH, quotes: [DQ, SQ, q('`', { multi: true })], types: true, at: 'tok-pre', shebang: true };
define('js', { ...JS, kw: words(JS_KW), soft: words(JS_SOFT) });
define('ts', { ...JS, kw: words(TS_KW), soft: words(TS_SOFT) });
define('json', { kw: words('true false null'), fn: false, block: BLOCK, comments: SLASH, quotes: [DQ, SQ], keyAfter: ':' });
define('css', { id: idTable('$', '-'), block: BLOCK, comments: [{ s: '//', when: 'ws' }], quotes: [DQ, SQ], at: 'tok-kw', css: true });
define('py', {
  kw: words('def class return if elif else for while in not and or is None True False import from as with try except finally raise lambda yield pass break continue global nonlocal async await del assert'),
  comments: HASH, quotes: [q('"""', { multi: true }), q("'''", { multi: true }), DQ, SQ], types: true, at: 'tok-pre', prefix: pyPrefix, shebang: true,
});
define('go', {
  kw: words('func package import return if else for range switch case default break continue fallthrough goto type struct interface map chan go defer select var const nil true false'),
  block: BLOCK, comments: SLASH, quotes: [q('`', { raw: true, multi: true }), DQ], charLit: true, types: true,
});
define('rs', {
  kw: words('fn let mut pub use mod struct enum impl trait for in while loop if else match return self Self crate super as where const static ref move async await dyn type unsafe extern break continue true false'),
  memberKw: words('await'), block: BLOCK, comments: SLASH, quotes: [q('"', { multi: true })], charLit: true, types: true, macro: true, prefix: rsPrefix, hook: rsAttr,
});
define('sh', {
  id: idTable('', '-'), kw: words('if then else elif fi for while until do done case esac in function return local export'), wordKw: true,
  comments: [{ s: '#', when: 'word' }], quotes: [DQ, q("'", { raw: true }), q('`')], shebang: true,
});
define('sql', {
  kw: words('select from where insert into values update set delete create table index drop alter join left right inner outer full cross on group by order having limit offset as and or not null is in exists union all distinct primary key references foreign unique constraint default case when then else end like between asc desc with returning view true false'),
  ci: true, block: BLOCK, comments: [{ s: '--' }], quotes: [q("'", { raw: true }), q('"', { raw: true }), q('`', { raw: true })],
});
define('c', { kw: words(C_KW), block: BLOCK, comments: SLASH, quotes: [DQ], charLit: true, types: true, prefix: cPrefix, head: cHead });
define('java', {
  id: idTable('$'), kw: words(JAVA_KW), memberKw: words('class this super new'), block: BLOCK, comments: SLASH,
  quotes: [q('"""', { multi: true }), DQ], charLit: true, types: true, at: 'tok-pre',
});
define('rb', {
  kw: words('def end if elsif else unless while until for in do return class module self nil true false and or not then yield begin rescue ensure raise case when break next redo retry super lambda proc require require_relative include extend alias undef'),
  comments: HASH, quotes: [DQ, SQ, q('`')], types: true, shebang: true,
});
define('php', {
  id: idTable('$'), kw: words('function fn return if else elseif for foreach while do switch case default break continue new class extends implements interface trait abstract final public private protected static const use namespace echo print null true false array as try catch finally throw instanceof global require include require_once include_once match yield'),
  block: BLOCK, comments: [{ s: '//' }, { s: '#' }], quotes: [DQ, SQ], types: true, shebang: true,
});
define('yaml', {
  id: idTable('', '-.'), kw: words('true false null True False TRUE FALSE Null NULL'), fn: false,
  comments: [{ s: '#', when: 'ws' }], quotes: [DQ, q("'", { raw: true })], quoteGuard: true, head: yamlHead, hook: yamlNull,
});
define('toml', {
  id: idTable('', '-.'), kw: words('true false inf nan'), fn: false, comments: HASH,
  quotes: [q('"""', { multi: true }), q("'''", { raw: true, multi: true }), DQ, q("'", { raw: true })], keyAfter: '=', head: tomlHead,
});
define('ini', { fn: false, comments: [{ s: ';', when: 'ws' }, { s: '#', when: 'ws' }], quotes: [DQ, SQ], head: iniHead });
define('docker', { fn: false, comments: [{ s: '#', when: 'start' }], quotes: [DQ, SQ], head: dockerHead });
define('make', { fn: false, comments: HASH, quotes: [DQ, SQ], head: makeHead });
LANGS.set('html', { scan: scanMarkup });
LANGS.set('xml', { scan: scanMarkup });
LANGS.set('md', { scan: scanMd });

/**
 * One HTML string per input line. State that spans lines is carried forward; a line longer than
 * maxLineChars is escaped without spans and leaves that state as it was.
 */
export function highlightLines(lines, lang, { maxLineChars = 2000 } = {}) {
  const list = Array.isArray(lines) ? lines : typeof lines === 'string' ? lines.split(/\r?\n/) : Array.from(lines ?? []);
  const L = (typeof lang === 'string' && LANGS.get(lang)) || null;
  const out = new Array(list.length);
  let state = null;
  for (let i = 0; i < list.length; i++) {
    const line = String(list[i] ?? '');
    if (!L || line.length > maxLineChars) { out[i] = esc(line); continue; }
    if (!line) { out[i] = ''; continue; }
    const [h, next] = L.scan ? L.scan(line, state) : scanCode(L, line, state, i);
    out[i] = h;
    state = next;
  }
  return out;
}

/** Highlights a whole text: split on line breaks, highlightLines, joined with '\n'. */
export function highlight(text, lang, opts) {
  return highlightLines(String(text ?? '').split(/\r?\n/), lang, opts).join('\n');
}
