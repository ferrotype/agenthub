/**
 * Unified diffs as Git prints them, prepared for the review view. parsePatch splits a diff (one file or a whole
 * workspace) into files with their paths, status, modes, similarity and binary flag, and hunks of numbered lines;
 * pairRows and unifiedRows turn a hunk into split and unified rows and mark change pairs that differ only in
 * whitespace; gaps, hunkAt and nearestHunk locate the unchanged context between hunks and anchor findings to hunks.
 * Pure functions only: no DOM, so it runs in the browser and under Node tests.
 *
 * Rules in brief. A file starts at a `diff --git ` line; anything before the first one is ignored. Paths come from
 * the `diff --git a/X b/Y` line (equal halves first, else a split at the last ` b/`) and are overridden by
 * `rename`/`copy` lines and then by `---`/`+++` lines when present; C-quoted paths are unquoted (octal escapes are
 * UTF-8 bytes), one `a/` (old side) or `b/` (new side) prefix is stripped, a tab and what follows it is dropped, and
 * /dev/null is null. A hunk header's counts (missing means 1) bound its body: ' ', '+' and '-' lines, an empty raw
 * line as an empty context line, and `\ No newline at end of file`, which marks the Line before it. Any other line
 * ends the file. CRLF reads as LF. A binary payload is consumed (counted in lineCount) but kept out of headerLines.
 * Parsing is linear in the input, with no backtracking-prone regexes.
 */

const DIFF = 'diff --git ';
const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const BINARY_SIZE_RE = /^(?:literal|delta) \d+$/;
const BASE85_RE = /^[A-Za-z][0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]*$/;
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Split diff text (or take an array of lines) into lines without '\r'; a trailing newline does not add a line. */
function toLines(input) {
  if (input == null) return [];
  let lines;
  if (Array.isArray(input)) lines = input.map((l) => String(l ?? ''));
  else {
    const s = String(input);
    if (s === '') return [];
    lines = s.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
  }
  for (let i = 0; i < lines.length; i++) if (lines[i].endsWith('\r')) lines[i] = lines[i].slice(0, -1);
  return lines;
}

function pushUtf8(bytes, cp) {
  if (cp < 0x80) bytes.push(cp);
  else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
  else if (cp < 0x10000) bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
  else bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
}

/** A C-quoted string starting at s[pos] === '"': { value, end } with end just past the closing quote, or null. */
function readQuoted(s, pos) {
  const bytes = [];
  let j = pos + 1;
  while (j < s.length) {
    const c = s[j];
    if (c === '"') return { value: new TextDecoder().decode(Uint8Array.from(bytes)), end: j + 1 };
    if (c === '\\' && j + 1 < s.length) {
      const e = s[j + 1];
      if (e >= '0' && e <= '7') {
        let k = j + 1, v = 0;
        while (k < s.length && k < j + 4 && s[k] >= '0' && s[k] <= '7') v = v * 8 + (s.charCodeAt(k++) - 48);
        bytes.push(v & 0xff);
        j = k;
      } else if (Object.hasOwn(ESCAPES, e)) {
        bytes.push(ESCAPES[e]);
        j += 2;
      } else {
        const cp = s.codePointAt(j + 1);
        pushUtf8(bytes, cp);
        j += cp > 0xffff ? 3 : 2;
      }
      continue;
    }
    const cp = s.codePointAt(j);
    pushUtf8(bytes, cp);
    j += cp > 0xffff ? 2 : 1;
  }
  return null;
}

/** A whole token that is either C-quoted (and nothing after the quote) or plain; null when the quoting is broken. */
function token(s) {
  if (!s.startsWith('"')) return s;
  const q = readQuoted(s, 0);
  return q && q.end === s.length ? q.value : null;
}

const strip = (p, prefix) => (p != null && p.startsWith(prefix) ? p.slice(prefix.length) : p);

/** Old and new paths from what follows `diff --git `, or null when they cannot be told apart. */
function gitPaths(rest) {
  let a = null, b = null;
  if (rest.startsWith('"')) {
    const q = readQuoted(rest, 0);
    if (!q || rest[q.end] !== ' ') return null;
    a = q.value;
    b = token(rest.slice(q.end + 1));
  } else if (rest.endsWith('"')) {
    const k = rest.lastIndexOf(' "');
    if (k < 0) return null;
    a = rest.slice(0, k);
    b = token(rest.slice(k + 1));
  } else {
    // "a/X b/X": the halves are equal, so spaces (and even " b/") inside X are not ambiguous.
    const len = (rest.length - 5) / 2;
    if (Number.isInteger(len) && len > 0 && rest.startsWith('a/') && rest.startsWith(' b/', 2 + len)
      && rest.slice(2, 2 + len) === rest.slice(5 + len)) {
      const x = rest.slice(2, 2 + len);
      return { old: x, new: x };
    }
    const k = rest.lastIndexOf(' b/');
    if (k < 0) return null;
    a = rest.slice(0, k);
    b = rest.slice(k + 1);
  }
  if (a == null || b == null) return null;
  return { old: strip(a, 'a/'), new: strip(b, 'b/') };
}

/** The path on a `--- ` / `+++ ` line: quoted or up to a tab (timestamps, Git's tab after names with spaces). */
function markerPath(rest, prefix) {
  let p;
  if (rest.startsWith('"')) {
    const q = readQuoted(rest, 0);
    p = q ? q.value : rest;
  } else {
    const tab = rest.indexOf('\t');
    p = tab < 0 ? rest : rest.slice(0, tab);
  }
  return p === '/dev/null' ? null : strip(p, prefix);
}

/** Lines Git may print between `diff --git` and the first hunk; a blank or body-like line is not one of them. */
function isHeaderLine(l) {
  if (l === '') return false;
  const c = l[0];
  if (c === ' ' || c === '\\') return false;
  if (c === '-') return l.startsWith('--- ');
  if (c === '+') return l.startsWith('+++ ');
  return true;
}

const isBinaryPayload = (l) => l === '' || BINARY_SIZE_RE.test(l) || BASE85_RE.test(l);

function parseHunkHeader(line, index) {
  const m = HUNK_RE.exec(line);
  if (!m) return null;
  let context = line.slice(m[0].length);
  if (context.startsWith(' ')) context = context.slice(1);
  return {
    index,
    header: line,
    oldStart: Number(m[1]),
    oldLines: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newLines: m[4] === undefined ? 1 : Number(m[4]),
    context,
    lines: [],
  };
}

/** Fill hunk.lines from lines[i…]; returns the index of the first line that is not part of the hunk. */
function readHunkBody(lines, i, hunk) {
  let remOld = hunk.oldLines, remNew = hunk.newLines;
  let oldNo = hunk.oldStart, newNo = hunk.newStart;
  let last = null;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const c = l.charCodeAt(0);
    if (c === 92) { // '\' — "\ No newline at end of file" belongs to the line before it
      if (last) last.noNewline = true;
      continue;
    }
    if (remOld <= 0 && remNew <= 0) break;
    let line;
    if (c === 32 || (l === '' && remOld > 0 && remNew > 0)) {
      line = { kind: 'context', text: l.slice(1), oldNo: oldNo++, newNo: newNo++, noNewline: false };
      remOld--; remNew--;
    } else if (c === 45) {
      line = { kind: 'del', text: l.slice(1), oldNo: oldNo++, newNo: null, noNewline: false };
      remOld--;
    } else if (c === 43) {
      line = { kind: 'add', text: l.slice(1), oldNo: null, newNo: newNo++, noNewline: false };
      remNew--;
    } else break;
    hunk.lines.push(line);
    last = line;
  }
  return i;
}

/** One file starting at lines[start] (a `diff --git` line); returns { file, end }. */
function readFile(lines, start) {
  const file = {
    oldPath: null, newPath: null, path: '', status: 'modified', binary: false, similarity: null,
    modeOld: null, modeNew: null, headerLines: [lines[start]], hunks: [], lineCount: 0,
  };
  const git = gitPaths(lines[start].slice(DIFF.length));
  let minus, plus, from, to; // undefined: absent; null: /dev/null
  let added = false, deleted = false, renamed = false, copied = false, payload = false, sawPlus = false;
  let i = start + 1;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith(DIFF)) break;
    if (payload) {
      if (isBinaryPayload(l)) continue;
      break;
    }
    if (l.startsWith('@@') || sawPlus || !isHeaderLine(l)) break;
    file.headerLines.push(l);
    if (l.startsWith('--- ')) {
      minus = markerPath(l.slice(4), 'a/');
      if (minus === null) added = true;
    } else if (l.startsWith('+++ ')) {
      plus = markerPath(l.slice(4), 'b/');
      if (plus === null) deleted = true;
      sawPlus = true;
    } else if (l.startsWith('new file mode ')) { file.modeNew = l.slice(14).trim(); added = true; }
    else if (l.startsWith('deleted file mode ')) { file.modeOld = l.slice(18).trim(); deleted = true; }
    else if (l.startsWith('old mode ')) file.modeOld = l.slice(9).trim();
    else if (l.startsWith('new mode ')) file.modeNew = l.slice(9).trim();
    else if (l.startsWith('similarity index ')) {
      const v = parseInt(l.slice(17), 10);
      file.similarity = Number.isFinite(v) ? v : null;
    } else if (l.startsWith('rename from ')) { from = token(l.slice(12)); renamed = true; }
    else if (l.startsWith('rename to ')) { to = token(l.slice(10)); renamed = true; }
    else if (l.startsWith('rename old ')) { from = token(l.slice(11)); renamed = true; }
    else if (l.startsWith('rename new ')) { to = token(l.slice(11)); renamed = true; }
    else if (l.startsWith('copy from ')) { from = token(l.slice(10)); copied = true; }
    else if (l.startsWith('copy to ')) { to = token(l.slice(8)); copied = true; }
    else if (l.startsWith('Binary files ') && l.endsWith(' differ')) file.binary = true;
    else if (l === 'GIT binary patch') { file.binary = true; payload = true; }
  }
  if (!file.binary) {
    while (i < lines.length && lines[i].startsWith('@@')) {
      const hunk = parseHunkHeader(lines[i], file.hunks.length);
      if (!hunk) break;
      i = readHunkBody(lines, i + 1, hunk);
      file.hunks.push(hunk);
    }
  }
  file.oldPath = minus !== undefined ? minus : (from ?? git?.old ?? null);
  file.newPath = plus !== undefined ? plus : (to ?? git?.new ?? null);
  if (added) file.oldPath = null;
  if (deleted) file.newPath = null;
  file.path = file.newPath ?? file.oldPath ?? '';
  file.status = added ? 'added' : deleted ? 'deleted' : renamed ? 'renamed' : copied ? 'copied' : 'modified';
  file.lineCount = i - start;
  return { file, end: i };
}

/** { files } from diff text or an array of its lines. */
export function parsePatch(input) {
  const lines = toLines(input);
  const files = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].startsWith(DIFF)) { i++; continue; }
    const { file, end } = readFile(lines, i);
    files.push(file);
    i = end;
  }
  return { files };
}

/** True when a and b are equal once every whitespace character is removed. */
export function whitespaceOnly(a, b) {
  return String(a ?? '').replace(/\s+/g, '') === String(b ?? '').replace(/\s+/g, '');
}

/** The change block at ls[i]: its run of dels, the run of adds that follows, and the index after it. */
function block(ls, i) {
  const dels = [], adds = [];
  while (i < ls.length && ls[i].kind === 'del') dels.push(ls[i++]);
  while (i < ls.length && ls[i].kind === 'add') adds.push(ls[i++]);
  return { dels, adds, end: i };
}

/** Split-view rows: context on both sides, each del run paired position by position with the add run after it. */
export function pairRows(hunk) {
  const ls = hunk?.lines ?? [];
  const rows = [];
  let i = 0;
  while (i < ls.length) {
    const l = ls[i];
    if (l.kind === 'context') {
      rows.push({ kind: 'context', left: l, right: l, wsOnly: false });
      i++;
      continue;
    }
    const { dels, adds, end } = block(ls, i);
    for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
      const d = dels[k], a = adds[k];
      if (d && a) rows.push({ kind: 'change', left: d, right: a, wsOnly: whitespaceOnly(d.text, a.text) });
      else if (d) rows.push({ kind: 'del', left: d, right: null, wsOnly: false });
      else rows.push({ kind: 'add', left: null, right: a, wsOnly: false });
    }
    i = end;
  }
  return rows;
}

const folded = (d, a) => ({
  kind: 'context', text: a.text, oldNo: d.oldNo, newNo: a.newNo, wsOnly: true, folded: true, noNewline: a.noNewline,
});

/**
 * Unified-view rows in hunk order, with wsOnly on paired del/add lines that differ only in whitespace. With
 * foldWhitespace each such pair becomes one context row; a fold splits its change block (dels then adds before it,
 * dels then adds after it) so the numbers on both sides stay in order.
 */
export function unifiedRows(hunk, { foldWhitespace = false } = {}) {
  const ls = hunk?.lines ?? [];
  const out = [];
  let i = 0;
  while (i < ls.length) {
    const l = ls[i];
    if (l.kind === 'context') {
      out.push({ ...l, wsOnly: false });
      i++;
      continue;
    }
    const { dels, adds, end } = block(ls, i);
    const pairs = Math.min(dels.length, adds.length);
    const ws = [];
    for (let k = 0; k < pairs; k++) ws.push(whitespaceOnly(dels[k].text, adds[k].text));
    if (!foldWhitespace || !ws.includes(true)) {
      dels.forEach((d, k) => out.push({ ...d, wsOnly: k < pairs && ws[k] }));
      adds.forEach((a, k) => out.push({ ...a, wsOnly: k < pairs && ws[k] }));
    } else {
      let s = 0;
      for (let k = 0; k <= pairs; k++) {
        if (k < pairs && !ws[k]) continue;
        const dEnd = k === pairs ? dels.length : k, aEnd = k === pairs ? adds.length : k;
        for (let j = s; j < dEnd; j++) out.push({ ...dels[j], wsOnly: false });
        for (let j = s; j < aEnd; j++) out.push({ ...adds[j], wsOnly: false });
        if (k < pairs) { out.push(folded(dels[k], adds[k])); s = k + 1; }
      }
    }
    i = end;
  }
  return out;
}

/** The lines a hunk covers on each side; a side with 0 lines covers nothing just after its start line. */
function span(h) {
  const ob = h.oldLines === 0 ? h.oldStart + 1 : h.oldStart;
  const nb = h.newLines === 0 ? h.newStart + 1 : h.newStart;
  return { ob, oe: ob + h.oldLines - 1, nb, ne: nb + h.newLines - 1 };
}

/**
 * Unchanged ranges no hunk shows, numbered on the new side with the old side mapped: before the first hunk,
 * between hunks, and after the last when the new file's total line count is known. Empty ranges are left out.
 */
export function gaps(file, { total = null } = {}) {
  const hs = file?.hunks ?? [];
  if (!hs.length) return [];
  const out = [];
  const gap = (before, after, oldFrom, newFrom, newTo) => {
    const lines = newTo - newFrom + 1;
    if (lines > 0) out.push({ before, after, oldFrom, oldTo: oldFrom + lines - 1, newFrom, newTo, lines });
  };
  let prev = span(hs[0]);
  gap(null, 0, 1, 1, prev.nb - 1);
  for (let i = 1; i < hs.length; i++) {
    const cur = span(hs[i]);
    gap(i - 1, i, prev.oe + 1, prev.ne + 1, cur.nb - 1);
    prev = cur;
  }
  if (Number.isFinite(total)) gap(hs.length - 1, null, prev.oe + 1, prev.ne + 1, total);
  return out;
}

/** Index of the hunk whose range holds newNo (or, without newNo, oldNo), or -1. */
export function hunkAt(file, { newNo = null, oldNo = null } = {}) {
  const hs = file?.hunks ?? [];
  const useNew = Number.isFinite(newNo);
  if (!useNew && !Number.isFinite(oldNo)) return -1;
  for (let i = 0; i < hs.length; i++) {
    const s = span(hs[i]);
    if (useNew ? newNo >= s.nb && newNo <= s.ne : oldNo >= s.ob && oldNo <= s.oe) return i;
  }
  return -1;
}

/** Index of the hunk whose new-side range is nearest to newNo (the earlier one on a tie); -1 without hunks. */
export function nearestHunk(file, { newNo = null } = {}) {
  const hs = file?.hunks ?? [];
  if (!hs.length || !Number.isFinite(newNo)) return -1;
  let best = -1, bestDist = Infinity;
  for (let i = 0; i < hs.length; i++) {
    const s = span(hs[i]);
    const dist = newNo < s.nb ? s.nb - newNo : newNo > s.ne ? newNo - s.ne : 0;
    if (dist < bestDist) { best = i; bestDist = dist; }
  }
  return best;
}

/** Added and removed line counts over the file's hunks. */
export function fileCounts(file) {
  let added = 0, removed = 0;
  for (const h of file?.hunks ?? []) {
    for (const l of h.lines) {
      if (l.kind === 'add') added++;
      else if (l.kind === 'del') removed++;
    }
  }
  return { added, removed };
}
