/**
 * The review workspace (docs/api.md: Review workspace): the code a review talks about, shown from the snapshot the
 * reviewer was given (the reviewed revision, immutable) or, as an explicit alternative, from the live working tree.
 * A file rail (folder tree or flat list, fuzzy filter, status and line counts, viewed marks) beside a diff pane
 * (unified or side by side, whitespace-only changes foldable, unchanged context expandable in bounded steps, every
 * file's patch loaded by page as it comes into view), with the review's findings anchored to their lines and
 * keyboard navigation over files, hunks and findings. The owner's decisions and viewed marks are kept by the hub
 * (ui/lib/review.js); the workspace's own state (filters, folds, revealed context) lives in the tab.
 */
import { html, raw, cls, attr, esc } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById, runById, flowForRun, toast } from '../lib/store.js';
import { btn, timeAgo } from './components.js';
import { parsePatch, unifiedRows, pairRows, gaps as gapsOf, hunkAt, fileCounts } from '../lib/patch.js';
import { highlightLines, languageOf } from '../lib/highlight.js';
import { prefs, setPref, snapshotFor, patchFor, loadMorePatch, sourceFor, liveDiffFor, liveSourceFor, refreshLive, forgetRead, readToken, toggleViewed, noteDraftEdit, resolveDraftConflict, retryDraft, saveDraft, attachDraft, detachDraft, reviewKeyOf, CONTEXT_STEP, CONTEXT_MAX, PATCH_PAGE } from '../lib/review.js';

const OPEN_ALL_UP_TO = 20; // every file starts expanded when the change has at most this many
const OPEN_FIRST = 10; // beyond that, only the first ones (Expand all opens the rest; their patches load as they scroll into view)
const SCROLL_GIVE_UP_MS = 10000; // a finding's line that never renders: the scroll ends at its file
const STATUS_LETTER = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R', typechange: 'T', unmerged: 'U', untracked: '?', copied: 'C' };
const SHORTCUTS = [['j / k', 'next / previous file'], ['n / p', 'next / previous hunk'], ['] / [', 'next / previous finding'], ['v', 'mark the file viewed'], ['x', 'fold / unfold the file'], ['u', 'unified / side by side'], ['w', 'fold whitespace-only changes'], ['t', 'tree / list'], ['/', 'filter files'], ['?', 'these shortcuts']];
/** A DOM id from parts: letters and digits as they are, anything else as _hex_ (reversible, so a-b.js and a_b.js never share an id). */
const seg = (s) => String(s).replace(/[^A-Za-z0-9]/g, (c) => `_${c.codePointAt(0).toString(16)}_`);
const domId = (...parts) => parts.map(seg).join('-');
const short = (sha) => (sha ? String(sha).slice(0, 8) : '?');
const linesOfItem = (it) => {
  const v = Array.isArray(it?.lines) ? it.lines : String(it?.lines || '').trim() ? String(it.lines).split(/\s*-\s*/).map(Number) : [];
  const a = Number(v[0]); const b = Number(v[1] ?? v[0]);
  return Number.isSafeInteger(a) && a > 0 ? [a, Number.isSafeInteger(b) && b >= a ? b : a] : null;
};

// ------------------------------------------------------------------ where a run's reviewed code is
/** The role whose workspace the review is about: the reviewed step's evidence role (an opened review carries its step), else the implementer. */
function evidenceRole(run, flow, d = null) {
  const stepId = d?.step || run?.gate?.step || run?.step;
  const step = F.arr(flow?.steps).find((s) => s.id === stepId);
  if (step?.evidence?.role) return step.evidence.role;
  const roles = flow?.roles || run?.bindings || {};
  return Object.hasOwn(roles, 'implementer') ? 'implementer' : null;
}
function liveTarget(run, role) {
  const sid = run.bindings?.[role] || null;
  const launch = sid ? Object.values(run.launch || {}).find((l) => l.sessionId === sid) : run.launch?.[role];
  const cwd = launch?.cwd || sessionById(sid)?.cwd || '';
  return { role, sid, cwd };
}

/** Which workspace a draft renders in: the gate's (editable) or the opened finished review's (read-only); the two can share a page. */
export const wsOf = (d) => (d?.readOnly ? 'open' : 'gate');
/** The draft behind a workspace: by its identity when known, else the gate's, else the opened review's. */
export function draftOf(run, ws = null) {
  if (ws === 'open') return st.ui.runs.reviewOpen?.[run.id]?.draft || null;
  if (ws === 'gate') return st.ui.runs.gate?.[run.id] || null;
  return st.ui.runs.gate?.[run.id] || st.ui.runs.reviewOpen?.[run.id]?.draft || null;
}
/** The snapshot a workspace shows: an opened review's own (none when none was captured — never the pause's), the gate's from its evidence. */
const snapshotIdOf = (run, d) => (d?.readOnly ? d.snapshotId || null : run?.gate?.evidence?.snapshotId || null);
const fileId = (run, d, path) => `rvf-${domId(run.id, wsOf(d), path)}`;
const anchorId = (run, d, item) => `rva-${domId(run.id, wsOf(d), item)}`;
/** A finding's card id (the pause's cards are rendered by ui/views/runs.js with this same id). */
export const cardId = (run, d, item) => domId(d?.readOnly ? 'rofinding' : 'finding', run.id, item);
/** Ask the next render to scroll to an element; `fallback` (a file section) is scrolled to meanwhile when the element is not there yet. */
function askScroll(d, id, fallback = null) { d.scrollTo = id; d.scrollFallback = fallback; d.scrollSince = Date.now(); d.scrolledFallback = false; }

/**
 * Open a finished review (or a bare snapshot) in the read-only workspace under the run's artifacts. Items are the
 * review's; viewed marks persist under the review's own key.
 */
export function openReviewDraft(run, { token, artifactId = null, snapshotId = null, step = null, items = [], path = null, label = '' } = {}) {
  const all = st.ui.runs.reviewOpen || (st.ui.runs.reviewOpen = {});
  const cur = all[run.id];
  if (cur && cur.token === token) { if (path) { cur.draft.file = path; cur.draft.pendingPath = path; askScroll(cur.draft, fileId(run, cur.draft, path)); } invalidate(); return cur.draft; }
  if (cur) { if (cur.draft.dirty) saveDraft(run.id, cur.draft).catch(() => {}); detachDraft(run.id, cur.draft); } // its viewed marks go out now; nothing of it fires later
  const d = { selected: null, items: F.arr(items).map((it) => ({ ...it, lines: Array.isArray(it.lines) ? it.lines.join('-') : it.lines || '', dropped: false })), artifactId, snapshotId, step, since: null, summary: '', note: '', editing: {} };
  d.baseIds = d.items.map((it) => it.id);
  attachDraft(run.id, d, { key: reviewKeyOf(artifactId), readOnly: true });
  d.mode = snapshotId ? 'reviewed' : 'live';
  if (path) { d.file = path; d.pendingPath = path; askScroll(d, fileId(run, d, path)); }
  all[run.id] = { token, artifactId, snapshotId, label, draft: d };
  invalidate();
  return d;
}

// ------------------------------------------------------------------ the change set, in either mode
/** Patches of one path merged into one entry (a type change — a file that became a symbolic link, say — is two patches of the same path). */
function mergeFiles(files) {
  const byPath = new Map();
  for (const f of files) {
    const prev = byPath.get(f.path);
    if (!prev) { byPath.set(f.path, f); continue; }
    const offset = prev.hunks.length;
    prev.hunks = prev.hunks.concat(f.hunks.map((h) => ({ ...h, index: offset + h.index })));
    prev.headerLines = [...(prev.headerLines || []), ...(f.headerLines || [])];
    prev.binary = prev.binary || f.binary; prev.lineCount = (prev.lineCount || 0) + (f.lineCount || 0);
    prev.modeNew = f.modeNew ?? prev.modeNew; prev.typechange = true;
    if (prev.status !== f.status) prev.status = 'typechange';
  }
  return [...byPath.values()];
}
const sourceKey = (ctx, path) => `${ctx.mode}:${path}`; // a file's length differs between the snapshot and the live tree

/** What the workspace shows: the entries (one per changed file), where they come from and their state. */
function changeSet(run, d, flow) {
  const role = evidenceRole(run, flow, d);
  const snapshotId = snapshotIdOf(run, d);
  const mode = !snapshotId ? 'live' : d.mode || 'reviewed';
  const base = { run, d, role, snapshotId, mode, entries: [], loading: false, error: null, ident: null };
  if (mode === 'reviewed') {
    const s = snapshotFor(snapshotId);
    if (!s.data) return { ...base, loading: s.loading, error: s.error, status: s.status, retry: s.error ? readToken(s) : null };
    const m = s.data;
    const entries = m.files.map((f) => ({ path: f.path, oldPath: f.oldPath || null, status: f.untracked ? 'untracked' : f.status, binary: !!f.binary, omitted: f.omitted || null, lines: f.lines || null, flags: { committed: f.committed, staged: f.staged, unstaged: f.unstaged, untracked: f.untracked, preexisting: f.preexisting }, before: f.before, after: f.after, patch: f.patch || null }));
    return { ...base, entries, snapshot: m, ident: { kind: 'reviewed', id: snapshotId, path: m.path, base: m.base, head: m.head, state: m.state, incomplete: m.incomplete, totals: m.totals, limits: m.limits, exclusions: m.exclusions, omitted: m.omitted, coverage: m.coverage, capturedAt: m.capturedAt, workspaceKind: m.kind } };
  }
  if (!role) return { ...base, error: 'This run has no role whose workspace a review is about.', code: 'no_role' };
  const t = liveTarget(run, role);
  if (!t.sid && !t.cwd) return { ...base, error: `No workspace is known for the ${role}.`, code: 'no_workspace' };
  const live = liveDiffFor(run, { role, sid: t.sid, cwd: t.cwd });
  if (!live.data) return { ...base, target: t, loading: live.loading, error: live.error, code: live.code, body: live.body, retry: live.error ? readToken(live) : null };
  const data = live.data;
  if (!live.parsed || live.parsedFor !== data.diff) { live.parsed = mergeFiles(parsePatch(data.diff || '').files); live.parsedFor = data.diff; }
  const entries = live.parsed.map((f) => ({ path: f.path, oldPath: f.status === 'renamed' || f.status === 'copied' ? f.oldPath : null, status: f.status, binary: f.binary, omitted: null, lines: f.binary ? null : fileCounts(f), flags: {}, file: f }));
  for (const p of F.arr(data.untracked)) if (!entries.some((e) => e.path === p)) entries.push({ path: p, oldPath: null, status: 'untracked', binary: false, omitted: null, lines: null, flags: { untracked: true }, file: null });
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { ...base, target: t, entries, live: data, ident: { kind: 'live', path: data.cwd, branch: data.branch, repo: data.repo, base: data.base, readAt: live.readAt, truncated: data.truncated, filesTruncated: data.filesTruncated, untrackedTruncated: data.untrackedTruncated } };
}

/** One entry's patch as a parsed FilePatch, with its loading state (reviewed: by page from the hub; live: from the whole diff). */
function patchOf(ctx, entry, { load = true } = {}) {
  if (ctx.mode === 'live') {
    if (entry.status === 'untracked') return { kind: 'untracked', loading: false, error: null, file: null };
    return { kind: 'patch', loading: false, error: null, file: entry.file, total: null, hasMore: false, loadedLines: null };
  }
  if (entry.binary) return { kind: 'binary', loading: false, error: null, file: null };
  if (entry.omitted) return { kind: 'omitted', loading: false, error: null, file: null };
  if (!entry.patch) return { kind: 'nopatch', loading: false, error: null, file: null };
  if (entry.patch.omitted) return { kind: 'patch-omitted', loading: false, error: null, file: null, bytes: entry.patch.bytes };
  const e = patchFor(ctx.snapshotId, entry.path, { load });
  if (!e) return { kind: 'lazy', loading: false, error: null, file: null };
  if (e.error && !e.lines.length) return { kind: 'patch', loading: e.loading, error: e.error, code: e.code, retry: readToken(e), file: null };
  if (!e.lines.length && e.loading) return { kind: 'patch', loading: true, error: null, file: null };
  if (!e.parsed || e.parsedFor !== e.lines.length) { e.parsed = mergeFiles(parsePatch(e.lines).files)[0] || null; e.parsedFor = e.lines.length; }
  return { kind: 'patch', loading: e.loading, error: null, pageError: e.error, retryAt: e.retryAt, file: e.parsed, total: e.total, hasMore: e.hasMore, loadedLines: e.lines.length, truncatedPatch: e.meta?.truncatedPatch };
}

/** Lines `from`..`to` of a file as reviewed (the snapshot's after side, or the live file), read in 240-line blocks aligned on the file (two reveals of nearby lines share a request). */
function readLines(ctx, path, from, to) {
  let out = []; let loading = false; let error = null; let total = null; let phantom = false; let cut = null;
  const first = Math.floor((from - 1) / CONTEXT_MAX) * CONTEXT_MAX + 1;
  for (let a = first; a <= to; a += CONTEXT_MAX) {
    const b = a + CONTEXT_MAX - 1;
    const e = ctx.mode === 'live' ? liveSourceFor(ctx.run, { role: ctx.role, sid: ctx.target?.sid, cwd: ctx.target?.cwd, path, from: a, to: b, context: 0 }) : sourceFor(ctx.snapshotId, path, { side: 'after', from: a, to: b });
    const lines = ctx.mode === 'live' ? e.data?.lines : e.lines;
    const t = ctx.mode === 'live' ? e.data?.total : e.total;
    // both readers count the empty segment after a final newline as a line (docs/api.md): when a block shows it, the file's last line is the one before
    if (t != null) { total = t; if ((lines || []).some((l) => l.n === t && l.text === '')) phantom = true; }
    if (e.loading && !lines) loading = true;
    else if (e.error) { error = { message: e.error, code: e.code, retry: readToken(e) }; break; }
    else {
      for (const l of lines || []) if (l.n >= from && l.n <= to) out.push(l);
      const last = (lines || []).at(-1)?.n ?? a - 1; const want = Math.min(b, to, t ?? b);
      if (last < want) { cut = { from: Math.max(from, last + 1), to: want }; break; } // the reader's 100,000-character bound cut the block: say so rather than show a hole
    }
  }
  if (phantom) { total -= 1; out = out.filter((l) => l.n <= total); if (cut && cut.to > total) cut.to = total; }
  return { lines: out, loading, error, total, cut: cut && cut.to >= cut.from ? cut : null };
}

// ------------------------------------------------------------------ findings on the code
const findingsOf = (d) => F.arr(d.items);
export function visibleFinding(d, it) {
  if (!it) return false;
  if (d.sev && !d.sev[it.severity]) return false;
  if (d.status === 'kept' && it.dropped) return false;
  if (d.status === 'dropped' && !it.dropped) return false;
  return true;
}
export const visibleFindings = (d) => findingsOf(d).filter((it) => visibleFinding(d, it));
/** Does a finding's file name this entry: its path, or (a rename, not a copy) its old path when no entry has that path as its own. */
function namesEntry(file, entry, ctx) {
  if (file === entry.path) return true;
  if (!entry.oldPath || file !== entry.oldPath || entry.status === 'copied') return false;
  const paths = ctx ? (ctx.pathSet ||= new Set(ctx.entries.map((e) => e.path))) : null;
  return !paths || !paths.has(file);
}
/** itemId -> [from, to] for the findings shown on this file (by the path as reviewed or, for a rename or deletion, the old path). */
function anchorsFor(d, entry, ctx = null) {
  const map = new Map();
  for (const it of findingsOf(d)) {
    if (!it.file || !namesEntry(it.file, entry, ctx) || !visibleFinding(d, it)) continue;
    const r = linesOfItem(it); if (r) map.set(it.id, r);
  }
  return map;
}
const codeReview = (run, d) => d.readOnly || !run.gate?.review?.subject || run.gate.review.subject === 'code';

/** Select a finding: the file it names opens at its lines (revealing unchanged context when the lines are outside the hunks). */
export function selectFinding(run, d, id) {
  const was = d.selected; d.selected = id; d.notice = null; d.pendingAnchor = null;
  if (was !== id && !d.readOnly && d.key) noteDraftEdit(run.id, d); // the selection is part of the stored draft
  const it = findingsOf(d).find((x) => x.id === id);
  if (!it || !codeReview(run, d)) { invalidate(); return; } // a plan or design review has no code to go to
  if (!it.file) { d.notice = { kind: 'info', text: it.step ? `Finding ${it.id} is about plan step ${it.step}: it has no file location.` : `Finding ${it.id} has no file location.` }; invalidate(); return; }
  const ctx = changeSet(run, d, flowForRun(run));
  if (ctx.error) { invalidate(); return; }
  const entry = ctx.entries.find((e) => namesEntry(it.file, e, ctx));
  const r = linesOfItem(it);
  if (!entry) {
    if (ctx.loading) { d.pendingAnchor = { item: id }; invalidate(); return; }
    if (ctx.mode === 'live' && d.extra?.path === it.file) { // the file is open from the live tree already: move its window to the finding
      d.file = it.file; if (r) { d.extra.from = r[0]; d.pendingAnchor = { item: id, path: it.file, line: r[0] }; } else askScroll(d, fileId(run, d, it.file));
      invalidate(); return;
    }
    d.notice = { kind: 'warn', text: `${it.file} is not among the changed files of ${ctx.mode === 'reviewed' ? 'this snapshot (it was not changed in this review)' : 'the live workspace'}.${ctx.mode === 'reviewed' && !d.readOnly ? ' Switch to the live workspace to read it.' : ''}`, file: it.file, line: r?.[0] || 1, item: id };
    invalidate(); return;
  }
  d.file = entry.path; delete d.collapsed[entry.path];
  if ((d.filter || '').trim() && !orderOf(ctx).includes(entry)) d.filter = ''; // the filter hid it
  d.pendingAnchor = r ? { item: id, path: entry.path, line: r[0] } : null;
  if (!r) askScroll(d, fileId(run, d, entry.path));
  invalidate();
}

/** Once the file's patch is known: load the page its line is on, reveal the context around a pending anchor that no hunk shows, and ask for the scroll. */
function settlePendingAnchor(ctx, entry, file, patch) {
  const d = ctx.d; const p = d.pendingAnchor;
  if (!p || p.path !== entry.path || !file) return;
  const deleted = entry.status === 'deleted';
  const at = deleted ? hunkAt(file, { oldNo: p.line }) : hunkAt(file, { newNo: p.line });
  const lineLoaded = at >= 0 && file.hunks[at].lines.some((l) => (deleted ? l.oldNo : l.newNo) === p.line);
  const last = file.hunks[file.hunks.length - 1];
  const loadedTo = last ? (deleted ? last.oldStart + last.oldLines : last.newStart + last.newLines) - 1 : 0;
  if (patch?.hasMore && ((at >= 0 && !lineLoaded) || (at < 0 && p.line > loadedTo))) {
    if (patch.pageError) { // the page it is on could not be read: the file is as far as this goes (Retry is on the section)
      d.pendingAnchor = null; d.notice = { kind: 'warn', text: `Finding ${p.item} names line ${p.line} of ${entry.path}, on a patch page that could not be read (${patch.pageError}).` };
      askScroll(d, fileId(ctx.run, d, entry.path)); return;
    }
    if (ctx.mode === 'reviewed' && !patch.loading) loadMorePatch(ctx.snapshotId, entry.path); // the line is on a later page (a hunk cut by the page end, or one that begins on the next)
    return;
  }
  if (at < 0 && !deleted) {
    const sk = sourceKey(ctx, entry.path); const added = entry.status === 'added' || file.status === 'added';
    const g = added ? null : gapsOf(file, { total: d.totals?.[sk] ?? null }).concat(trailingGap(file, d, sk)).find((x) => p.line >= x.newFrom && p.line <= x.newTo);
    if (g) reveal(d, entry.path, g, Math.max(g.newFrom, p.line - 8), Math.min(g.newTo, p.line + 8));
    else {
      const end = d.totals?.[sk] ?? (added ? loadedTo : d.eof?.[sk] != null ? d.eof[sk] - 1 : null); // the file's length, or what is known of it
      if (end != null && p.line > end) d.notice = { kind: 'warn', text: `Finding ${p.item} names line ${p.line} of ${entry.path}, beyond its ${d.totals?.[sk] ?? (added ? loadedTo : `fewer than ${d.eof[sk]}`)} lines as reviewed.` };
    }
  }
  askScroll(d, anchorId(ctx.run, d, p.item), fileId(ctx.run, d, entry.path));
  d.pendingAnchor = null;
}
/** A file without a hunk table (untracked in the live tree, binary, left out): a pending finding lands on the section itself. */
function settleWithoutTable(ctx, entry, { shownTo = 0, why = null } = {}) {
  const d = ctx.d; const p = d.pendingAnchor; if (!p || p.path !== entry.path) return;
  d.pendingAnchor = null;
  if (shownTo && p.line <= shownTo) { askScroll(d, anchorId(ctx.run, d, p.item), fileId(ctx.run, d, entry.path)); return; }
  if (why) d.notice = { kind: 'info', text: `Finding ${p.item} names line ${p.line} of ${entry.path}: ${why}` };
  askScroll(d, fileId(ctx.run, d, entry.path));
}

// ------------------------------------------------------------------ expandable context (gaps)
const gapKey = (path, g) => `${path}:${g.newFrom}`;
/** The unchanged lines after the last hunk: their count is known once a source read told the file's length; until then they can be revealed step by step. */
function trailingGap(file, d, sk) {
  const last = file.hunks[file.hunks.length - 1];
  if (!last) return [];
  // a hunk side with no lines sits just after its start (ui/lib/patch.js): the next line follows the start itself
  const newFrom = last.newLines ? last.newStart + last.newLines : last.newStart + 1; const oldFrom = last.oldLines ? last.oldStart + last.oldLines : last.oldStart + 1;
  const before = file.hunks.length - 1;
  const total = d.totals?.[sk];
  if (total != null) return newFrom <= total ? [{ before, after: null, newFrom, newTo: total, oldFrom, oldTo: oldFrom + (total - newFrom), lines: total - newFrom + 1 }] : [];
  const eof = d.eof?.[sk]; // a read past the end said the file is shorter than this line
  if (eof != null) return eof - 1 >= newFrom ? [{ before, after: null, newFrom, newTo: eof - 1, oldFrom, oldTo: oldFrom + (eof - 1 - newFrom), lines: eof - newFrom }] : [];
  return [{ before, after: null, newFrom, newTo: Infinity, oldFrom, oldTo: Infinity, lines: null, open: true }];
}
/** Revealed intervals of a gap, merged. */
function revealed(d, path, g) { return (d.gaps[gapKey(path, g)] || []); }
function reveal(d, path, g, a, b) {
  const k = gapKey(path, g); const list = [...(d.gaps[k] || []), [a, b]].sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const r of list) { const prev = out[out.length - 1]; if (prev && r[0] <= prev[1] + 1) prev[1] = Math.max(prev[1], r[1]); else out.push([...r]); }
  d.gaps[k] = out;
}
/** The gap's segments in order: what is revealed and what is still hidden, clipped to the gap (a reveal made while its end was unknown may run past it). */
function segments(d, path, g) {
  const segs = []; let cur = g.newFrom;
  for (const [a0, b0] of revealed(d, path, g)) {
    const a = Math.max(a0, cur); const b = Math.min(b0, g.newTo); if (b < a) continue;
    if (a > cur) segs.push({ kind: 'hidden', from: cur, to: a - 1 });
    segs.push({ kind: 'shown', from: a, to: b }); cur = b + 1;
  }
  if (cur <= g.newTo) segs.push({ kind: 'hidden', from: cur, to: g.newTo });
  return segs;
}

// ------------------------------------------------------------------ rendering: rows
const sign = { add: '+', del: '−', context: ' ' };
function codeCell(hl, text, extra = '') { return html`<td class="${cls('rv-code', extra)}"><code>${raw(hl ?? '')}</code></td>`; }
function anchorPins(ctx, anchors, no, seen) {
  const pins = [];
  for (const [id, [a, b]] of anchors) if (no >= a && no <= b && !seen.has(id)) {
    seen.add(id);
    pins.push(html`<button type="button" class="${cls('rv-pin', ctx.d.selected === id && 'is-on')}" id="${anchorId(ctx.run, ctx.d, id)}" data-act="rv-finding" data-id="${ctx.run.id}" data-item="${id}" title="${`Finding ${id}`}" aria-label="${`Finding ${id}, lines ${a}${b !== a ? `–${b}` : ''}`}" aria-pressed="${ctx.d.selected === id ? 'true' : 'false'}">${id}</button>`);
  }
  return pins;
}
const inAnchor = (anchors, no) => { for (const [, [a, b]] of anchors) if (no >= a && no <= b) return true; return false; };
const lineKey = (l) => `${l.kind}|${l.oldNo ?? ''}|${l.newNo ?? ''}`;
const NO_NEWLINE = html`<tr class="rv-nonl"><td colspan="5"><span class="dim" title="This side of the file ends without a newline">\\ No newline at end of file</span></td></tr>`;
/** A hunk's lines highlighted: the old side (context and removed lines) and the new side (context and added) each as one sequence, so a token that spans lines keeps its state. */
function hunkHighlight(hunk, lang) {
  const oldSeq = hunk.lines.filter((l) => l.kind !== 'add'); const newSeq = hunk.lines.filter((l) => l.kind !== 'del');
  const oldHl = highlightLines(oldSeq.map((l) => l.text), lang); const newHl = highlightLines(newSeq.map((l) => l.text), lang);
  const map = new Map();
  oldSeq.forEach((l, i) => { if (l.kind === 'del') map.set(lineKey(l), oldHl[i]); });
  newSeq.forEach((l, i) => map.set(lineKey(l), newHl[i]));
  return { get: (l) => map.get(lineKey(l)) ?? (l.folded ? map.get(`add||${l.newNo}`) : undefined) ?? esc(l.text) };
}

function hunkRows(ctx, entry, file, hunk, { anchors, seen, lang, split, deleted }) {
  const out = []; const hl = hunkHighlight(hunk, lang);
  out.push(html`<tr class="rv-hunk"><td colspan="5"><span class="mono">${hunk.header.replace(/ @@.*$/, ' @@')}</span>${hunk.context ? html` <span class="rv-hunk-ctx">${hunk.context}</span>` : ''}</td></tr>`);
  const anchorNo = (l) => (deleted ? l.oldNo : l.newNo); // a finding names the file as reviewed: its new side (a deleted file has only an old side)
  if (!split) {
    for (const l of unifiedRows(hunk, { foldWhitespace: prefs.ws })) {
      const no = anchorNo(l); const hit = no != null && inAnchor(anchors, no);
      out.push(html`<tr class="${cls('rv-row', `rv-${l.kind}`, l.wsOnly && 'is-ws', l.folded && 'is-folded', hit && 'is-anchor')}"${attr('data-new', l.newNo)}${attr('data-old', l.oldNo)}><td class="rv-no">${l.oldNo ?? ''}</td><td class="rv-no">${l.newNo ?? ''}</td><td class="rv-sign">${l.folded ? '≈' : sign[l.kind]}</td>${codeCell(hl.get(l), l.text, hit && 'is-anchor')}${hit ? html`<td class="rv-pins">${anchorPins(ctx, anchors, no, seen)}</td>` : html`<td class="rv-pins"></td>`}</tr>`);
      if (l.noNewline) out.push(NO_NEWLINE);
    }
    return out;
  }
  for (const r of pairRows(hunk)) {
    const L = r.left; const Rr = r.right;
    const noL = L?.oldNo ?? null; const noR = Rr?.newNo ?? null;
    const no = deleted ? noL : noR; const hit = no != null && inAnchor(anchors, no);
    const foldedWs = prefs.ws && r.wsOnly;
    out.push(html`<tr class="${cls('rv-row', `rv-${foldedWs ? 'context' : r.kind}`, r.wsOnly && 'is-ws', hit && 'is-anchor')}"${attr('data-new', noR)}${attr('data-old', noL)}><td class="rv-no">${noL ?? ''}</td>${L ? codeCell(hl.get(L), L.text, cls('rv-left', !foldedWs && (r.kind === 'change' || r.kind === 'del') && 'rv-del')) : html`<td class="rv-code rv-left rv-empty"></td>`}<td class="rv-no">${noR ?? ''}</td>${Rr ? codeCell(hl.get(Rr), Rr.text, cls('rv-right', !foldedWs && (r.kind === 'change' || r.kind === 'add') && 'rv-add', hit && 'is-anchor')) : html`<td class="rv-code rv-right rv-empty"></td>`}${hit ? html`<td class="rv-pins">${anchorPins(ctx, anchors, no, seen)}</td>` : html`<td class="rv-pins"></td>`}</tr>`);
    if (L?.noNewline || Rr?.noNewline) out.push(NO_NEWLINE);
  }
  return out;
}

/** A failed read, with the way to try it again. */
const readError = (ctx, err, { colspan = null } = {}) => {
  const body = html`${err.message} ${err.retry ? btn('Retry', { act: 'rv-retry', data: { id: ctx.run.id, k: err.retry }, size: 'sm', variant: 'ghost' }) : ''}`;
  return colspan ? html`<tr class="rv-gap"><td colspan="${colspan}" class="err-text">${body}</td></tr>` : html`<p class="err-text rv-note" role="alert">${body}</p>`;
};

/** Revealed context lines (read from the file as reviewed) and the buttons for what is still hidden. */
function gapRows(ctx, entry, file, g, { anchors, seen, lang, split }) {
  const d = ctx.d; const out = []; const delta = g.oldFrom - g.newFrom; const sk = sourceKey(ctx, entry.path);
  let hidden = 0;
  for (const seg of segments(d, entry.path, g)) {
    if (seg.kind === 'shown') {
      const r = readLines(ctx, entry.path, seg.from, seg.to);
      if (r.loading) ctx.pendingReads = (ctx.pendingReads || 0) + 1; // the table is not cached while a read is in flight
      if (r.total != null && !((d.totals ||= {})[sk] <= r.total)) { d.totals[sk] = r.total; invalidate(); } // the file's length, now known (and only ever corrected down, once a read saw its end): the trailing gap can be sized
      if (r.error) {
        if (r.error.code === 'range_outside_file') { if (!((d.eof ||= {})[sk] <= seg.from)) { d.eof[sk] = seg.from; invalidate(); } continue; } // the lowest line known to be past the end
        ctx.pendingReads = (ctx.pendingReads || 0) + 1; // not cached with an error in it: Retry, or the read's own retry, must show
        out.push(readError(ctx, r.error, { colspan: 5 })); continue;
      }
      if (r.loading && !r.lines.length) { out.push(html`<tr class="rv-gap"><td colspan="5" class="dim">Loading lines ${seg.from}–${seg.to === Infinity ? '…' : seg.to}…</td></tr>`); continue; }
      const hls = highlightLines(r.lines.map((l) => l.text), lang);
      r.lines.forEach((l, i) => {
        const no = l.n; const hit = inAnchor(anchors, no);
        const code = codeCell(hls[i], l.text, hit && 'is-anchor');
        out.push(split
          ? html`<tr class="${cls('rv-row rv-context rv-expanded', hit && 'is-anchor')}" data-new="${no}" data-old="${no + delta}"><td class="rv-no">${no + delta}</td>${code}<td class="rv-no">${no}</td>${codeCell(hls[i], l.text, cls('rv-right', hit && 'is-anchor'))}<td class="rv-pins">${hit ? anchorPins(ctx, anchors, no, seen) : ''}</td></tr>`
          : html`<tr class="${cls('rv-row rv-context rv-expanded', hit && 'is-anchor')}" data-new="${no}" data-old="${no + delta}"><td class="rv-no">${no + delta}</td><td class="rv-no">${no}</td><td class="rv-sign"> </td>${code}<td class="rv-pins">${hit ? anchorPins(ctx, anchors, no, seen) : ''}</td></tr>`);
      });
      if (r.cut) out.push(html`<tr class="rv-gap"><td colspan="5" class="dim rv-cut">Lines ${r.cut.from}–${r.cut.to} are not shown: the hub reads at most 100,000 characters of context a request.</td></tr>`);
      continue;
    }
    const n = seg.to === Infinity ? null : seg.to - seg.from + 1;
    const data = { id: ctx.run.id, path: entry.path, gfrom: g.newFrom, from: seg.from, to: seg.to === Infinity ? '' : seg.to };
    const b = (label, dir, title) => btn(label, { act: 'rv-expand', data: { ...data, dir }, size: 'sm', variant: 'ghost', title });
    out.push(html`<tr class="rv-gap" data-key="${`gap-${g.newFrom}-${hidden++}`}"><td colspan="5"><div class="rv-gapbar">
      ${seg.from > g.newFrom || g.before != null ? b(`↓ ${Math.min(CONTEXT_STEP, n ?? CONTEXT_STEP)}`, 'down', 'Show the next lines below the change above') : ''}
      ${n != null && n <= CONTEXT_MAX ? b(`Expand ${n} unchanged line${n === 1 ? '' : 's'}`, 'all', 'Show every line in between') : html`<span class="dim">${n == null ? 'unchanged lines to the end of the file' : `${n} unchanged lines`}</span>`}
      ${seg.to < g.newTo || g.after != null ? b(`↑ ${Math.min(CONTEXT_STEP, n ?? CONTEXT_STEP)}`, 'up', 'Show the lines just above the change below') : ''}
    </div></td></tr>`);
  }
  return out;
}

/** The whole diff table of one file; cached per workspace on the parsed patch, so a live re-render costs nothing while nothing changed. */
function fileTable(ctx, entry, file, p) {
  const d = ctx.d; const split = prefs.view === 'split'; const lang = languageOf(entry.path); const sk = sourceKey(ctx, entry.path);
  const anchors = anchorsFor(d, entry, ctx); const deleted = entry.status === 'deleted';
  settlePendingAnchor(ctx, entry, file, p);
  const whole = !p.hasMore; // the file's end, and so the trailing gap, is only known once the whole patch is here
  const total = whole ? d.totals?.[sk] ?? null : null;
  const added = entry.status === 'added' || file.status === 'added';
  const gapList = gapsOf(file, { total }).concat(whole && total == null && !added ? trailingGap(file, d, sk) : []);
  const sig = JSON.stringify([p.loadedLines ?? file.hunks.length, split, prefs.ws, lang, [...anchors], d.selected, gapList.map((g) => [gapKey(entry.path, g), revealed(d, entry.path, g)]), total, d.eof?.[sk], p.hasMore, p.loading, p.pageError, p.truncatedPatch]);
  // the parsed patch is shared by every workspace that shows the snapshot; the markup (with that workspace's ids) is each one's own
  const store = p.file === file ? (file._rv ||= new Map()) : null; const ck = `${ctx.run.id}|${wsOf(d)}`;
  const cache = store?.get(ck) || {};
  if (cache.sig === sig && cache.html) return cache.html;
  const pendingBefore = ctx.pendingReads || 0;
  const seen = new Set(); const rows = [];
  const byAfter = new Map(gapList.map((g) => [g.after, g])); const trailing = gapList.find((g) => g.after == null && g.before != null);
  const leading = byAfter.get(0)?.before == null ? byAfter.get(0) : null;
  if (leading && !deleted) rows.push(...gapRows(ctx, entry, file, leading, { anchors, seen, lang, split }));
  file.hunks.forEach((h, i) => {
    rows.push(...hunkRows(ctx, entry, file, h, { anchors, seen, lang, split, deleted }));
    const g = gapList.find((x) => x.before === i && x.after === i + 1);
    if (g && !deleted) rows.push(...gapRows(ctx, entry, file, g, { anchors, seen, lang, split }));
  });
  if (trailing && !deleted && !added) rows.push(...gapRows(ctx, entry, file, trailing, { anchors, seen, lang, split }));
  const out = html`<table class="${cls('rv-diff', split ? 'rv-split' : 'rv-unified')}" role="table" aria-label="${`Changes in ${entry.path}`}"><tbody>${rows}</tbody></table>
    ${p.pageError ? html`<p class="err-text rv-note" role="alert">The next patch page could not be read: ${p.pageError}${p.retryAt ? ' (retrying)' : ''} ${btn('Retry', { act: 'rv-more', data: { id: ctx.run.id, path: entry.path }, size: 'sm', variant: 'ghost' })}</p>` : ''}
    ${p.hasMore && !p.pageError ? html`<div class="rv-more">${btn(`Load the next ${Math.min(PATCH_PAGE, (p.total || 0) - (p.loadedLines || 0)) || 'more'} patch lines`, { act: 'rv-more', data: { id: ctx.run.id, path: entry.path }, size: 'sm', busyKey: `rvmore:${ctx.run.id}:${entry.path}` })}<span class="dim">${p.loadedLines} of ${p.total} patch lines shown</span></div>` : ''}
    ${p.truncatedPatch ? html`<p class="review-warning" role="status">The stored patch of this file was cut at the hub's limit.</p>` : ''}`;
  if ((ctx.pendingReads || 0) === pendingBefore && store) { cache.sig = sig; cache.html = out; store.set(ck, cache); if (store.size > 4) store.delete(store.keys().next().value); } // complete: safe to reuse until something about it changes
  return out;
}

// ------------------------------------------------------------------ rendering: file sections
const statusChip = (entry) => html`<span class="${cls('rv-status', `rv-status-${STATUS_LETTER[entry.status] || 'M'}`)}" role="img" aria-label="${entry.status}" title="${entry.status}">${STATUS_LETTER[entry.status] || '·'}</span>`;
const countsText = (entry) => (entry.lines ? html`<span class="rv-counts"><span class="rv-plus">+${entry.lines.added}</span> <span class="rv-minus">−${entry.lines.removed}</span></span>` : '');
function flagChips(entry) {
  const f = entry.flags || {}; const chips = [];
  if (entry.status === 'renamed' && entry.oldPath) chips.push(html`<span class="chip" title="renamed">from <span class="mono">${entry.oldPath}</span></span>`);
  if (entry.status === 'copied' && entry.oldPath) chips.push(html`<span class="chip" title="copied">copy of <span class="mono">${entry.oldPath}</span></span>`);
  if (f.untracked || entry.status === 'untracked') chips.push(html`<span class="chip">untracked</span>`);
  if (f.staged && !f.committed) chips.push(html`<span class="chip">staged</span>`);
  if (f.unstaged) chips.push(html`<span class="chip">unstaged</span>`);
  if (f.committed) chips.push(html`<span class="chip">committed</span>`);
  if (f.preexisting) chips.push(html`<span class="chip chip-warn" title="This path was already changed when the run first saw the workspace">pre-existing</span>`);
  if (entry.binary) chips.push(html`<span class="chip">binary</span>`);
  if (entry.omitted) chips.push(html`<span class="chip chip-warn" title="${entry.omitted.detail || ''}">not captured: ${entry.omitted.reason}</span>`);
  return chips;
}
function isOpen(ctx, entry, index) {
  const d = ctx.d;
  if (d.collapsed[entry.path] != null) return !d.collapsed[entry.path];
  if (d.allOpen) return true;
  return ctx.entries.length <= OPEN_ALL_UP_TO || index < OPEN_FIRST || d.file === entry.path;
}
/** What a parsed patch says beyond its hunks: a mode change, a type change, a rename or copy without content changes. */
function patchNotes(file) {
  const notes = [];
  if (file.typechange || file.status === 'typechange') notes.push('The file changed type (a regular file became a symbolic link, or the reverse).');
  if (file.modeOld && file.modeNew && file.modeOld !== file.modeNew) notes.push(`Mode changed from ${file.modeOld} to ${file.modeNew}.`);
  if (!file.hunks.length && !file.binary) notes.push(file.status === 'renamed' ? 'Renamed without changes to its content.' : file.status === 'copied' ? 'Copied without changes.' : notes.length ? 'No content changes.' : 'No hunks in this patch.');
  return notes;
}

const eagerFor = (ctx, entry, index) => entry.path === ctx.d.file || index < OPEN_FIRST || ctx.entries.length <= OPEN_ALL_UP_TO;
function fileBody(ctx, entry, index) {
  const p = patchOf(ctx, entry, { load: eagerFor(ctx, entry, index) });
  if (p.kind === 'lazy') return html`<p class="dim rv-note" role="status">The patch loads as this file comes into view…</p>`;
  if (p.kind === 'binary') { settleWithoutTable(ctx, entry, { why: 'a binary file has no lines to show.' }); return html`<p class="dim rv-note">Binary file${entry.after?.bytes != null ? ` (${entry.after.bytes} bytes)` : ''}: no text diff.${entry.before && entry.after && entry.before.hash !== entry.after.hash ? ' Its content changed.' : ''}</p>`; }
  if (p.kind === 'omitted') { settleWithoutTable(ctx, entry, { why: `its content was not captured (${entry.omitted.reason}).` }); return html`<p class="dim rv-note">Not captured in the snapshot: ${entry.omitted.reason}${entry.omitted.detail ? html` <span class="dim">(${entry.omitted.detail})</span>` : ''}.${entry.after?.symlink ? html` Symbolic link to <span class="mono">${entry.after.symlink}</span>.` : ''}</p>`; }
  if (p.kind === 'patch-omitted') { settleWithoutTable(ctx, entry, { why: 'its patch was left out by the snapshot\'s byte budget.' }); return html`<p class="dim rv-note">The patch of this file (${p.bytes} bytes) was left out by the snapshot's byte budget; the file is listed with its status only.</p>`; }
  if (p.kind === 'nopatch') { settleWithoutTable(ctx, entry, { why: 'no patch was recorded for it.' }); return html`<p class="dim rv-note">${entry.status === 'renamed' ? 'Renamed without changes to its content.' : 'No patch was recorded for this file.'}</p>`; }
  if (p.kind === 'untracked') {
    const r = readLines(ctx, entry.path, 1, CONTEXT_MAX);
    if (r.loading && !r.lines.length) { ctx.pendingReads = (ctx.pendingReads || 0) + 1; return html`<p class="dim rv-note">Loading…</p>`; }
    if (r.error) { settleWithoutTable(ctx, entry, { why: 'it could not be read.' }); return readError(ctx, r.error); }
    const shownTo = r.lines.at(-1)?.n || 0; settleWithoutTable(ctx, entry, { shownTo, why: `only its first ${shownTo} lines are shown here.` });
    const anchors = anchorsFor(ctx.d, entry, ctx); const seen = new Set();
    const hls = highlightLines(r.lines.map((l) => l.text), languageOf(entry.path));
    return html`<p class="dim rv-note">Untracked file: every line is new.${r.total > r.lines.length ? ` First ${r.lines.length} of ${r.total} lines.` : ''}</p>
      <table class="rv-diff rv-unified" role="table" aria-label="${`Content of ${entry.path}`}"><tbody>${r.lines.map((l, i) => { const hit = inAnchor(anchors, l.n); return html`<tr class="${cls('rv-row rv-add', hit && 'is-anchor')}" data-new="${l.n}"><td class="rv-no"></td><td class="rv-no">${l.n}</td><td class="rv-sign">+</td>${codeCell(hls[i], l.text, hit && 'is-anchor')}<td class="rv-pins">${hit ? anchorPins(ctx, anchors, l.n, seen) : ''}</td></tr>`; })}</tbody></table>`;
  }
  if (p.error) { settleWithoutTable(ctx, entry, { why: 'its patch could not be read.' }); return readError(ctx, { message: p.error, retry: p.retry }); }
  if (!p.file) return html`<p class="dim rv-note">${p.loading ? 'Loading the patch…' : 'No patch.'}</p>`;
  const notes = patchNotes(p.file);
  if (!p.file.hunks.length && p.file.binary) { settleWithoutTable(ctx, entry, { why: 'a binary file has no lines to show.' }); return html`<p class="dim rv-note">Binary file: no text diff.${notes.length ? ` ${notes.join(' ')}` : ''}</p>`; }
  if (!p.file.hunks.length) { settleWithoutTable(ctx, entry, { why: 'its patch has no lines.' }); return html`<p class="dim rv-note">${notes.join(' ')}</p>`; }
  return html`${notes.length ? html`<p class="dim rv-note">${notes.join(' ')}</p>` : ''}${fileTable(ctx, entry, p.file, p)}`;
}

function fileSection(ctx, entry, index) {
  const d = ctx.d; const open = isOpen(ctx, entry, index); const viewed = !!d.viewed?.[entry.path];
  const findings = [...anchorsFor(d, entry, ctx).keys()];
  const dir = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/') + 1) : '';
  const needsLoad = open && ctx.mode === 'reviewed' && !entry.binary && !entry.omitted && entry.patch && !entry.patch.omitted && !patchFor(ctx.snapshotId, entry.path, { load: eagerFor(ctx, entry, index) });
  const bodyId = `rvb-${domId(ctx.run.id, wsOf(d), entry.path)}`;
  return html`<section class="${cls('rv-file', d.file === entry.path && 'is-current', viewed && 'is-viewed', !open && 'is-folded')}" id="${fileId(ctx.run, d, entry.path)}" data-key="${`f:${entry.path}`}" data-path="${entry.path}" data-run="${ctx.run.id}"${needsLoad ? raw(' data-lazy="1"') : ''}${attr('data-snapshot', ctx.mode === 'reviewed' ? ctx.snapshotId : null)} aria-label="${entry.path}">
    <header class="rv-file-head">
      <button type="button" class="rv-fold" data-act="rv-fold" data-id="${ctx.run.id}" data-path="${entry.path}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${bodyId}" aria-label="${`${open ? 'Fold' : 'Unfold'} ${entry.path}`}" title="${open ? 'Fold this file' : 'Unfold this file'}">${icon(open ? 'x' : 'plus', 12)}</button>
      ${statusChip(entry)}
      <button type="button" class="rv-path" data-act="rv-open" data-id="${ctx.run.id}" data-path="${entry.path}" title="${entry.path}"><span class="rv-dir">${dir}</span><strong>${entry.path.slice(dir.length)}</strong></button>
      ${countsText(entry)}${flagChips(entry)}
      ${findings.length ? html`<span class="chip chip-attn" title="${`Findings: ${findings.join(', ')}`}">${F.plural(findings.length, 'finding')}</span>` : ''}
      <label class="check rv-viewed"><input type="checkbox" data-act="rv-viewed" data-id="${ctx.run.id}" data-path="${entry.path}" aria-label="${`Viewed: ${entry.path}`}"${viewed ? ' checked' : ''}> Viewed</label>
    </header>
    ${open ? html`<div class="rv-file-body" id="${bodyId}">${fileBody(ctx, entry, index)}</div>` : ''}
  </section>`;
}

/** A file outside the change set, read from the live workspace because a finding names it (the reviewed revision holds changed files only). */
function extraSection(ctx) {
  const d = ctx.d; const x = d.extra; if (!x || ctx.mode !== 'live') return '';
  if (ctx.entries.some((e) => e.path === x.path)) { d.extra = null; return ''; } // it joined the change set (a Refresh): its section shows it now
  const from = Math.max(1, (x.from || 1) - 20); const to = from + CONTEXT_MAX - 1;
  const r = readLines(ctx, x.path, from, to);
  if (r.loading) ctx.pendingReads = (ctx.pendingReads || 0) + 1;
  const anchors = anchorsFor(d, { path: x.path, oldPath: null }); const seen = new Set();
  const hls = highlightLines(r.lines.map((l) => l.text), languageOf(x.path));
  if (!r.loading) { const p = d.pendingAnchor; if (p && p.path === x.path) { d.pendingAnchor = null; askScroll(d, anchorId(ctx.run, d, p.item), fileId(ctx.run, d, x.path)); } }
  return html`<section class="rv-file rv-extra" id="${fileId(ctx.run, d, x.path)}" data-key="${`x:${x.path}`}" data-path="${x.path}" aria-label="${x.path}">
    <header class="rv-file-head"><span class="rv-status" role="img" aria-label="not in the change set">·</span><span class="rv-path"><strong>${x.path}</strong></span><span class="chip">not in the change set</span><span class="rv-spacer"></span>${btn('Close', { act: 'rv-extra-close', data: { id: ctx.run.id }, size: 'sm', variant: 'ghost', ic: 'x' })}</header>
    <div class="rv-file-body">${r.error ? readError(ctx, r.error) : r.loading && !r.lines.length ? html`<p class="dim rv-note">Loading…</p>` : html`<p class="dim rv-note">Lines ${from}–${r.lines.at(-1)?.n ?? to} of the live file${r.total != null ? ` (${r.total} lines)` : ''}; it is not part of the change.</p>
      <table class="rv-diff rv-unified" role="table" aria-label="${`Lines of ${x.path}`}"><tbody>${r.lines.map((l, i) => { const hit = inAnchor(anchors, l.n); return html`<tr class="${cls('rv-row rv-context rv-expanded', hit && 'is-anchor')}" data-new="${l.n}"><td class="rv-no"></td><td class="rv-no">${l.n}</td><td class="rv-sign"> </td>${codeCell(hls[i], l.text, hit && 'is-anchor')}<td class="rv-pins">${hit ? anchorPins(ctx, anchors, l.n, seen) : ''}</td></tr>`; })}</tbody></table>`}</div>
  </section>`;
}

// ------------------------------------------------------------------ rendering: the rail
function orderOf(ctx) {
  const d = ctx.d; const q = (d.filter || '').trim();
  if (!q) return ctx.entries;
  return ctx.entries.map((e) => [F.fuzzy(q, e.path) ?? F.fuzzy(q, e.oldPath || ''), e]).filter(([s]) => s != null).sort((a, b) => b[0] - a[0]).map(([, e]) => e);
}
function tree(entries) {
  const root = { name: '', dirs: new Map(), files: [] };
  for (const e of entries) {
    const parts = e.path.split('/'); let node = root;
    for (const part of parts.slice(0, -1)) { if (!node.dirs.has(part)) node.dirs.set(part, { name: part, dirs: new Map(), files: [] }); node = node.dirs.get(part); }
    node.files.push(e);
  }
  // single-child folder chains fold into one label (a/b/c)
  const compact = (node, prefix) => {
    const dirs = [...node.dirs.values()].map((dn) => {
      let label = dn.name; let n = dn;
      while (n.dirs.size === 1 && !n.files.length) { const only = [...n.dirs.values()][0]; label = `${label}/${only.name}`; n = only; }
      const full = `${prefix}${label}`;
      return { label, full, ...compact(n, `${full}/`) };
    }).sort((a, b) => a.label.localeCompare(b.label));
    return { dirs, files: [...node.files].sort((a, b) => a.path.localeCompare(b.path)) };
  };
  return compact(root, '');
}
function railItem(ctx, e) {
  const d = ctx.d; const n = anchorsFor(d, e, ctx).size; const current = d.file === e.path;
  return html`<li class="${cls('rv-item', current && 'is-selected', d.viewed?.[e.path] && 'is-viewed')}" data-key="${`i:${e.path}`}">
    <button type="button" class="rv-item-btn" data-act="rv-open" data-id="${ctx.run.id}" data-path="${e.path}"${current ? raw(' aria-current="true"') : ''} title="${e.path}${e.oldPath ? ` (from ${e.oldPath})` : ''}">${statusChip(e)}<span class="rv-item-name">${prefs.railMode === 'tree' && !(d.filter || '').trim() ? F.basename(e.path) : e.path}</span>${countsText(e)}${n ? html`<span class="rv-item-findings" title="${F.plural(n, 'finding')}" aria-label="${F.plural(n, 'finding')}">${n}</span>` : ''}${d.viewed?.[e.path] ? html`<span class="rv-item-viewed" title="Viewed" aria-label="viewed">${icon('check', 12)}</span>` : ''}</button>
  </li>`;
}
function railTree(ctx, node, depth = 0) {
  const d = ctx.d;
  return html`${node.dirs.map((dn) => { const open = !d.dirs[dn.full]; const gid = `rvg-${domId(ctx.run.id, wsOf(d), dn.full)}`; return html`<li class="rv-dirnode" data-key="${`d:${dn.full}`}">
      <button type="button" class="rv-dir-btn" data-act="rv-dir" data-id="${ctx.run.id}" data-dir="${dn.full}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${gid}" style="${`--depth:${depth}`}">${icon(open ? 'x' : 'plus', 11)}${icon('folder', 13)}<span>${dn.label}</span></button>
      ${open ? html`<ul class="rv-group" id="${gid}" style="${`--depth:${depth + 1}`}">${railTree(ctx, dn, depth + 1)}</ul>` : ''}
    </li>`; })}${node.files.map((e) => railItem(ctx, e))}`;
}
function rail(ctx) {
  const d = ctx.d; const order = orderOf(ctx); const filtered = !!(d.filter || '').trim();
  const bind = d.readOnly ? `ui.runs.reviewOpen.${ctx.run.id}.draft.filter` : `ui.runs.gate.${ctx.run.id}.filter`;
  const added = ctx.entries.reduce((n, e) => n + (e.lines?.added || 0), 0); const removed = ctx.entries.reduce((n, e) => n + (e.lines?.removed || 0), 0);
  return html`<aside class="rv-rail" aria-label="Changed files" data-key="rail">
    <div class="rv-rail-head">
      <input type="search" class="input input-sm rv-filter" placeholder="Filter files" aria-label="Filter files" aria-keyshortcuts="/" data-bind="${bind}" data-rerender data-escape="rv-blur" value="${d.filter || ''}">
      <div class="seg seg-sm" role="group" aria-label="File list layout"><button type="button" class="${cls('seg-btn', prefs.railMode === 'tree' && 'is-on')}" data-act="rv-rail-mode" data-v="tree" aria-pressed="${prefs.railMode === 'tree' ? 'true' : 'false'}" title="Folder tree (t)">Tree</button><button type="button" class="${cls('seg-btn', prefs.railMode === 'list' && 'is-on')}" data-act="rv-rail-mode" data-v="list" aria-pressed="${prefs.railMode === 'list' ? 'true' : 'false'}" title="Flat list (t)">List</button></div>
    </div>
    ${order.length ? html`<ul class="rv-tree" aria-label="Changed files">${prefs.railMode === 'tree' && !filtered ? railTree(ctx, tree(order)) : order.map((e) => railItem(ctx, e))}</ul>` : html`<p class="dim rv-rail-empty">${filtered ? 'No file matches the filter.' : 'No changed files.'}</p>`}
    <p class="dim rv-rail-foot">${F.plural(ctx.entries.length, 'file')}${filtered ? ` · ${order.length} shown` : ''} · <span class="rv-plus">+${added}</span> <span class="rv-minus">−${removed}</span>${ctx.ident?.filesTruncated ? ' · list truncated' : ''}</p>
  </aside>`;
}

// ------------------------------------------------------------------ rendering: toolbar and identity
function identity(ctx) {
  const id = ctx.ident; if (!id) return '';
  if (id.kind === 'reviewed') {
    const base = id.base?.kind === 'commit' ? html`base <span class="mono" title="${id.base.commit || ''}">${short(id.base.commit)}</span> <span class="dim">(${id.base.source})</span>` : id.base?.kind === 'empty-tree' ? 'base: the empty tree' : id.base?.kind === 'file-manifest' ? 'base: the folder as it was when the run started' : html`<span class="review-warning">base unknown</span>`;
    const head = id.head?.commit ? html` → head <span class="mono" title="${id.head.commit}">${short(id.head.commit)}</span>${id.head.branch ? html` <span class="mono">${id.head.branch}</span>` : ''}` : '';
    return html`<details class="rv-ident" data-key="ident"><summary><span class="rv-ident-line"><strong>Reviewed revision</strong> · snapshot <span class="mono">${id.id}</span> · ${base}${head} · ${F.plural(ctx.entries.length, 'file')} · ${id.state === 'complete' ? html`<span class="rv-ok">complete</span>` : html`<span class="review-warning">${id.state}${id.incomplete ? `: ${id.incomplete.reason}` : ''}</span>`}</span></summary>
      <dl>
        <dt>Workspace</dt><dd class="mono">${id.path}</dd>
        <dt>Captured</dt><dd>${id.capturedAt ? new Date(id.capturedAt).toLocaleString() : '?'}${id.workspaceKind === 'files' ? ' (not a Git repository: no committed-changes view, no base content)' : ''}</dd>
        ${id.incomplete ? html`<dt>Incomplete</dt><dd class="review-warning">${id.incomplete.reason}: ${id.incomplete.detail}</dd>` : ''}
        ${id.coverage ? html`<dt>Coverage</dt><dd>${id.coverage.unhashed} file(s) over the hashing limits are compared by size and time only${F.arr(id.coverage.paths).length ? html`: <span class="mono">${id.coverage.paths.join(', ')}</span>` : ''}</dd>` : ''}
        <dt>Limits</dt><dd>${id.limits ? `${id.limits.fileBytes} bytes per file, ${id.limits.totalBytes} bytes in all, ${id.limits.maxFiles} files; patches are read ${PATCH_PAGE} lines a page and context ${CONTEXT_MAX} lines a request` : '?'}</dd>
        ${F.arr(id.omitted).length ? html`<dt>Left out</dt><dd><ul class="rv-omitted">${id.omitted.map((o) => html`<li><span class="mono">${o.path}</span> <span class="dim">${o.reason}${o.detail ? `: ${o.detail}` : ''}</span></li>`)}</ul></dd>` : ''}
        ${F.arr(id.exclusions).length ? html`<dt>Exclusions</dt><dd class="dim">${id.exclusions.map((x) => `${x.pattern} (${x.reason})`).join(', ')}</dd>` : ''}
        ${id.totals ? html`<dt>Totals</dt><dd>${id.totals.captured} of ${id.totals.files} files captured, ${id.totals.bytes} bytes, <span class="rv-plus">+${id.totals.added}</span> <span class="rv-minus">−${id.totals.removed}</span></dd>` : ''}
      </dl></details>`;
  }
  const folder = id.path ? F.basename(id.path) : (ctx.target?.cwd ? F.basename(ctx.target.cwd) : 'workspace');
  return html`<details class="rv-ident rv-ident-live" data-key="ident"><summary><span class="rv-ident-line"><strong>Live workspace</strong> · <span class="mono">${folder}</span>${id.branch ? html` · <span class="mono">${id.branch}</span>` : id.repo === false ? ' · not a Git repository' : ''} · read ${id.readAt ? timeAgo(id.readAt) : 'now'} · <span class="review-warning">not the reviewed code: it changes as the role works</span></span></summary>
    <dl><dt>Workspace</dt><dd class="mono">${id.path || ctx.target?.cwd || 'Not known'}</dd><dt>Session</dt><dd class="mono">${ctx.target?.sid || 'Not bound'}</dd><dt>Covers</dt><dd>${ctx.live?.coverage || 'staged + unstaged changes; untracked files listed'}${id.truncated ? html` · <span class="review-warning">diff truncated at 200,000 bytes</span>` : ''}</dd></dl></details>`;
}

export function draftStatus(run, d) {
  if (!d || d.readOnly || !d.key) return '';
  if (d.conflict) {
    const t = d.conflict.theirs;
    return html`<div class="rv-conflict" role="alert" data-key="conflict"><strong>This review was edited elsewhere</strong> <span class="dim">(${t.client ? `by ${t.client}` : 'another tab'}${t.updatedAt ? html`, ${timeAgo(t.updatedAt)}` : ''}; revision ${t.rev}).</span> Your copy here was not saved over it, and nothing is passed on until you choose.
      ${btn('Use theirs', { act: 'rv-conflict', data: { id: run.id, choice: 'theirs' }, size: 'sm', variant: 'primary', title: 'Replace what is here with the other copy' })}${btn('Keep mine', { act: 'rv-conflict', data: { id: run.id, choice: 'mine' }, size: 'sm', title: 'Save this copy over the other one' })}</div>`;
  }
  const retry = btn('Retry', { act: 'rv-draft-retry', data: { id: run.id }, size: 'sm', variant: 'ghost', busyKey: `rvdraft:${run.id}` });
  const text = d.loadError ? html`The saved draft could not be loaded: ${d.loadError}${d.retryAt ? ' (retrying)' : ''} ${retry}`
    : d.saveError ? html`Not saved: ${d.saveError}${d.retryAt ? ' (retrying)' : ''} ${retry}`
    : !d.loaded ? 'Loading the saved draft…' : d.saving ? 'Saving…' : d.dirty ? 'Unsaved changes' : d.savedAt ? html`Draft saved ${timeAgo(d.savedAt)}` : d.rev ? 'Draft loaded' : 'Nothing changed yet';
  return html`<span class="${cls('rv-draft', (d.loadError || d.saveError) && 'is-err')}" role="status" data-key="draft" tabindex="-1">${text}</span>`;
}

function toolbar(ctx) {
  const d = ctx.d; const hasSnapshot = !!ctx.snapshotId; const viewedN = ctx.entries.filter((e) => d.viewed?.[e.path]).length;
  const helpKey = `rv-keys-${ctx.run.id}-${wsOf(d)}`;
  const keys = html`<span id="${`help-${helpKey}`}" class="help-text rv-keys"${st.ui.help[helpKey] ? '' : raw(' hidden')}>${SHORTCUTS.map(([k, what]) => html`<span><kbd>${k}</kbd> ${what}</span>`)}</span>`;
  return html`<div class="rv-bar" data-key="bar">
    <div class="seg seg-sm" role="group" aria-label="Code source">
      <button type="button" class="${cls('seg-btn', ctx.mode === 'reviewed' && 'is-on', !hasSnapshot && 'is-disabled')}" data-act="rv-mode" data-id="${ctx.run.id}" data-v="reviewed" aria-pressed="${ctx.mode === 'reviewed' ? 'true' : 'false'}"${attr('disabled', !hasSnapshot)} title="${hasSnapshot ? 'The snapshot the reviewer was given' : 'No snapshot was captured for this review'}">Reviewed revision</button>
      <button type="button" class="${cls('seg-btn', ctx.mode === 'live' && 'is-on')}" data-act="rv-mode" data-id="${ctx.run.id}" data-v="live" aria-pressed="${ctx.mode === 'live' ? 'true' : 'false'}" title="The working tree as it is now">Live workspace</button>
    </div>
    ${ctx.mode === 'live' ? btn('Refresh', { act: 'rv-refresh', data: { id: ctx.run.id }, ic: 'refresh', size: 'sm', title: 'Read the working tree again' }) : ''}
    <div class="seg seg-sm" role="group" aria-label="Diff layout">
      <button type="button" class="${cls('seg-btn', prefs.view === 'unified' && 'is-on')}" data-act="rv-view" data-v="unified" aria-pressed="${prefs.view === 'unified' ? 'true' : 'false'}" title="Unified (u)">Unified</button>
      <button type="button" class="${cls('seg-btn', prefs.view === 'split' && 'is-on')}" data-act="rv-view" data-v="split" aria-pressed="${prefs.view === 'split' ? 'true' : 'false'}" title="Side by side (u)">Split</button>
    </div>
    <label class="check" title="Show whitespace-only changes as unchanged lines (w)"><input type="checkbox" data-act="rv-ws"${prefs.ws ? ' checked' : ''}> Fold whitespace</label>
    ${btn('Expand all', { act: 'rv-fold-all', data: { id: ctx.run.id, v: 'open' }, size: 'sm', variant: 'ghost' })}${btn('Collapse all', { act: 'rv-fold-all', data: { id: ctx.run.id, v: 'close' }, size: 'sm', variant: 'ghost' })}
    ${btn(prefs.railOpen ? 'Hide files' : 'Show files', { act: 'rv-rail', ic: 'sidebar', size: 'sm', variant: 'ghost', title: 'Show or hide the file list' })}
    <span class="rv-viewed-count" role="status">${viewedN} of ${ctx.entries.length} viewed</span>
    <span class="rv-spacer"></span>
    ${draftStatus(ctx.run, d)}
    <button type="button" class="help-btn" data-act="help-toggle" data-k="${helpKey}" aria-expanded="${st.ui.help[helpKey] ? 'true' : 'false'}" aria-controls="${`help-${helpKey}`}" aria-label="Keyboard shortcuts (?)" title="Keyboard shortcuts (?)">${icon('keyboard', 14)}</button>
  </div>${keys}`;
}

// ------------------------------------------------------------------ the workspace
export function reviewWorkspace(run, d, { readOnly = false } = {}) {
  const flow = flowForRun(run); const ws = wsOf(d);
  const none = (text) => html`<aside class="rv rv-none" id="${`rv-${run.id}-${ws}`}" data-run="${run.id}" data-ws="${ws}" aria-label="Review workspace" tabindex="-1"><div class="rv-bar">${draftStatus(run, d)}</div><p role="status">${text}</p></aside>`;
  if (!codeReview(run, d)) return none(`This is a ${run.gate.review.subject} review, not a code review: there is no changed code to show.`);
  const ctx = changeSet(run, d, flow);
  if (ctx.code === 'no_role') return none('This run has no implementer role. Source excerpts and diffs are unavailable.');
  const noSnapshot = !ctx.snapshotId;
  const order = orderOf(ctx);
  if (d.pendingPath && !ctx.loading && !ctx.error) { // opened at a path: say so when the snapshot does not hold it (a failed read is not an answer)
    if (!ctx.entries.some((e) => e.path === d.pendingPath)) { d.notice = { kind: 'warn', text: `${d.pendingPath} is not among the changed files of ${ctx.mode === 'reviewed' ? 'this snapshot' : 'the live workspace'}.` }; d.file = null; d.scrollTo = null; }
    d.pendingPath = null;
  }
  if (d.file && !ctx.entries.some((e) => e.path === d.file) && d.extra?.path !== d.file && !ctx.loading && !ctx.error) d.file = null;
  const body = ctx.error
    ? html`<p class="err-text rv-note" role="alert">${ctx.error}${ctx.code === 'workspace_mismatch' ? ' Correct the desktop folder before reviewing its files.' : ''} ${ctx.retry ? btn('Retry', { act: 'rv-retry', data: { id: run.id, k: ctx.retry }, size: 'sm', variant: 'ghost' }) : ''}</p>`
    : ctx.loading && !ctx.entries.length ? html`<p class="dim rv-note" role="status">Loading ${ctx.mode === 'reviewed' ? 'the snapshot' : 'the working tree'}…</p>`
    : !ctx.entries.length && !d.extra ? html`<p class="dim rv-note" role="status">${ctx.mode === 'reviewed' ? 'The snapshot holds no changed files.' : 'No tracked changes and no untracked files in this workspace.'}</p>`
    : html`<div class="rv-files" tabindex="0" aria-label="Changed files and their diffs" data-key="files">${extraSection(ctx)}${order.map((e) => fileSection(ctx, e, ctx.entries.indexOf(e)))}</div>`;
  const pendingMissing = d.pendingAnchor && !d.pendingAnchor.path && !ctx.loading;
  if (pendingMissing) { d.pendingAnchor = null; selectFinding(run, d, d.selected); }
  const notice = d.notice ? html`<p class="${cls('rv-notice', d.notice.kind === 'warn' ? 'review-warning' : 'dim')}" role="status">${d.notice.text}${d.notice.file && ctx.mode === 'live' && !ctx.error ? html` ${btn('Read the file from the live workspace', { act: 'rv-read-file', data: { id: run.id, path: d.notice.file, from: String(d.notice.line || 1), item: d.notice.item || '' }, size: 'sm', variant: 'ghost', ic: 'code' })}` : ''}</p>` : '';
  return html`<section class="${cls('rv', !prefs.railOpen && 'is-rail-closed', readOnly && 'is-readonly')}" id="${`rv-${run.id}-${ws}`}" data-run="${run.id}" data-ws="${ws}" aria-label="${readOnly ? 'Review workspace of the opened review' : 'Review workspace'}" tabindex="-1" style="${`--rv-rail:${prefs.railWidth}px`}">
    ${toolbar(ctx)}
    ${noSnapshot ? html`<p class="rv-nosnap review-warning" role="status">${readOnly ? 'Historical source unavailable: no snapshot was captured for this review, so the code as reviewed cannot be shown. The live workspace is what the folder holds now.' : 'No snapshot was captured for this review (the step declares no evidence, or the capture failed): the live workspace is shown, and it changes as the role works.'}</p>` : ''}
    ${identity(ctx)}
    ${notice}
    <div class="rv-body">
      ${prefs.railOpen ? html`${rail(ctx)}<div class="rv-grip" role="separator" aria-orientation="vertical" aria-label="Resize the file list (arrow keys)" aria-valuenow="${prefs.railWidth}" aria-valuemin="160" aria-valuemax="520" tabindex="0" data-key="grip"></div>` : ''}
      <div class="rv-pane" data-key="pane">${body}</div>
    </div>
  </section>`;
}

/** Filters and previous / next over the findings (the gate column's header). */
export function findingsToolbar(run, d) {
  const all = findingsOf(d); const vis = visibleFindings(d); const i = vis.findIndex((it) => it.id === d.selected);
  const sevOn = (s) => !d.sev || !!d.sev[s];
  return html`<div class="rv-findings-bar" data-key="fbar" data-ws="${wsOf(d)}">
    ${btn('', { act: 'rv-finding-step', data: { id: run.id, dir: '-1' }, ic: 'skip', size: 'sm', variant: 'ghost', title: 'Previous finding ([)', disabled: vis.length < 2, extra: 'rv-prev' })}
    ${btn('', { act: 'rv-finding-step', data: { id: run.id, dir: '1' }, ic: 'play', size: 'sm', variant: 'ghost', title: 'Next finding (])', disabled: vis.length < 2 })}
    <span class="dim rv-findings-pos" role="status">${i >= 0 ? `${i + 1} of ${vis.length}` : vis.length === all.length ? F.plural(all.length, 'finding') : `${vis.length} of ${all.length}`}</span>
    <span class="rv-sev-filter" role="group" aria-label="Severity filter">${['blocker', 'major', 'minor', 'nit'].map((s) => html`<button type="button" class="${cls('chip', `chip-sev-${s}`, !sevOn(s) && 'is-off')}" data-act="rv-sev" data-id="${run.id}" data-v="${s}" aria-pressed="${sevOn(s) ? 'true' : 'false'}" title="${`${sevOn(s) ? 'Hide' : 'Show'} ${s} findings`}">${s}</button>`)}</span>
    ${d.readOnly ? '' : html`<select class="input input-sm" aria-label="Status filter" data-bind="${`ui.runs.gate.${run.id}.status`}" data-rerender>${[['all', 'Kept and dropped'], ['kept', 'Kept only'], ['dropped', 'Dropped only']].map(([v, l]) => html`<option value="${v}"${d.status === v ? ' selected' : ''}>${l}</option>`)}</select>`}
  </div>`;
}

/** A finished review (or a bare snapshot) opened read-only below the run's artifacts. */
export function reviewOpenSection(run) {
  const o = st.ui.runs.reviewOpen?.[run.id]; if (!o) return '';
  const d = o.draft;
  const sevChip = (s) => html`<span class="${cls('chip', `chip-sev-${s || 'nit'}`)}">${s || '?'}</span>`;
  const vis = visibleFindings(d);
  return html`<section class="rv-open" aria-labelledby="${`rvo-h-${run.id}`}" data-key="rv-open" data-ws="open">
    <div class="sec-head"><h3 class="sec-title" id="${`rvo-h-${run.id}`}">${o.label || 'Review'}</h3><span class="sec-meta">${o.snapshotId ? html`reviewed revision <span class="mono">${o.snapshotId}</span>` : 'historical source unavailable'}</span><div class="sec-actions">${btn('Close', { act: 'rv-close', data: { id: run.id }, ic: 'x', size: 'sm', variant: 'ghost' })}</div></div>
    <div class="review-workspace rv-ro">
      ${d.items.length ? html`<div class="review-findings">${findingsToolbar(run, d)}<ol class="gate-items">${d.items.map((it) => (visibleFinding(d, it) ? html`<li class="${cls('gate-item', d.selected === it.id && 'is-selected')}" data-key="${it.id}" id="${cardId(run, d, it.id)}" tabindex="-1">
        <div class="gate-item-head">${sevChip(it.severity)}<span class="dim">${it.kind}</span><span class="mono dim">${it.id}</span></div>
        <h4>${it.title || 'Untitled finding'}</h4>
        ${it.file ? html`<p class="mono gate-where">${it.file}${it.lines ? `:${it.lines}` : ''}</p>` : it.step ? html`<p class="dim">Step ${it.step}</p>` : html`<p class="dim">No file location</p>`}
        ${it.detail ? html`<p class="art-detail">${it.detail}</p>` : ''}${it.suggestion ? html`<p class="art-sugg"><span class="dim">Suggestion:</span> ${it.suggestion}</p>` : ''}
        <div class="gate-item-actions"><button type="button" class="${cls('btn btn-sm', d.selected === it.id ? 'btn-primary' : 'btn-ghost')}" data-act="rv-finding" data-id="${run.id}" data-item="${it.id}" aria-pressed="${d.selected === it.id ? 'true' : 'false'}">Inspect</button></div>
      </li>` : ''))}</ol>${vis.length ? '' : html`<p class="dim">No finding matches the filters.</p>`}</div>` : ''}
      ${reviewWorkspace(run, d, { readOnly: true })}
    </div>
  </section>`;
}

// ------------------------------------------------------------------ actions
/** The run and draft a control acts on: the workspace (or findings column) that contains it says which; the gate's by default. */
const draftFor = (el) => { const run = runById(el.dataset.id); const ws = el.closest?.('[data-ws]')?.dataset.ws || null; const d = run ? draftOf(run, ws) : null; return { run, d }; };
function goToFile(run, d, path, { focus = true } = {}) { d.file = path; delete d.collapsed[path]; askScroll(d, fileId(run, d, path)); if (focus) d.focusFile = path; invalidate(); }
function fileStep(run, d, dir) {
  const ctx = changeSet(run, d, flowForRun(run)); const order = orderOf(ctx); if (!order.length) return;
  const i = order.findIndex((e) => e.path === d.file); const next = order[Math.min(order.length - 1, Math.max(0, (i < 0 ? (dir > 0 ? -1 : order.length) : i) + dir))];
  if (next) goToFile(run, d, next.path);
}
function findingStep(run, d, dir) {
  const vis = visibleFindings(d); if (!vis.length) return;
  const i = vis.findIndex((it) => it.id === d.selected); const next = vis[(i < 0 ? (dir > 0 ? -1 : vis.length) : i) + dir]; // nothing selected: the first, or the last
  if (!next) { toast(dir > 0 ? 'This is the last finding.' : 'This is the first finding.', { kind: 'info' }); return; }
  selectFinding(run, d, next.id);
  st.ui.focus = `#${cardId(run, d, next.id)}`;
}
function hunkStep(run, d, dir) {
  const root = document.getElementById(`rv-${run.id}-${wsOf(d)}`); const files = root?.querySelector('.rv-files'); if (!files) return;
  const heads = [...files.querySelectorAll('.rv-hunk')]; if (!heads.length) return;
  // the pane scrolls on wide screens, the page on narrow ones: measure against whichever it is, below the sticky file header
  const scroller = files.scrollHeight > files.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(files).overflowY) ? files : null;
  const top = (scroller ? scroller.getBoundingClientRect().top : 0) + (files.querySelector('.rv-file-head')?.getBoundingClientRect().height || 0);
  const pos = heads.map((h) => h.getBoundingClientRect().top - top);
  const target = dir > 0 ? heads.find((_, i) => pos[i] > 4) : [...heads].reverse().find((_, i) => pos[heads.length - 1 - i] < -4);
  const el = target || heads[dir > 0 ? heads.length - 1 : 0];
  el.scrollIntoView({ block: 'start' });
  const path = el.closest('.rv-file')?.dataset.path; if (path && d.file !== path) { d.file = path; invalidate(); }
}

export const reviewActions = {
  'rv-open': (el) => { const { run, d } = draftFor(el); if (!d) return; goToFile(run, d, el.dataset.path, { focus: !el.closest('.rv-rail') }); }, // a rail click keeps its focus in the rail
  'rv-fold': (el) => { const { run, d } = draftFor(el); if (!d) return; const p = el.dataset.path; const ctx = changeSet(run, d, flowForRun(run)); const e = ctx.entries.find((x) => x.path === p); const open = e ? isOpen(ctx, e, ctx.entries.indexOf(e)) : true; d.collapsed[p] = open; invalidate(); },
  'rv-fold-all': (el) => { const { run, d } = draftFor(el); if (!d) return; d.collapsed = {}; d.allOpen = el.dataset.v === 'open'; if (!d.allOpen) { const ctx = changeSet(run, d, flowForRun(run)); for (const e of ctx.entries) d.collapsed[e.path] = true; } invalidate(); },
  'rv-viewed': (el) => { const { d } = draftFor(el); if (!d) return; toggleViewed(el.dataset.id, d, el.dataset.path, el.checked); },
  'rv-dir': (el) => { const { d } = draftFor(el); if (!d) return; d.dirs[el.dataset.dir] = !d.dirs[el.dataset.dir]; invalidate(); },
  'rv-rail-mode': (el) => { setPref('railMode', el.dataset.v === 'list' ? 'list' : 'tree'); invalidate(); },
  'rv-rail': () => { setPref('railOpen', !prefs.railOpen); invalidate(); },
  'rv-view': (el) => { setPref('view', el.dataset.v === 'split' ? 'split' : 'unified'); invalidate(); },
  'rv-ws': (el) => { setPref('ws', !!el.checked); invalidate(); },
  'rv-mode': (el) => { const { d } = draftFor(el); if (!d) return; d.mode = el.dataset.v === 'live' ? 'live' : 'reviewed'; d.notice = null; d.gaps = {}; d.pendingAnchor = null; d.scrollTo = null; d.extra = null; invalidate(); },
  'rv-refresh': (el) => { // the live reads are shared by both workspaces of the run: what each learned of the live files (their lengths, revealed lines) is stale with them
    const { run } = draftFor(el); if (!run) return; refreshLive(run);
    for (const d of [draftOf(run, 'gate'), draftOf(run, 'open')]) { if (!d) continue; d.gaps = {}; d.extra = null; for (const k of ['totals', 'eof']) for (const key of Object.keys(d[k] || {})) if (key.startsWith('live:')) delete d[k][key]; }
    invalidate();
  },
  'rv-more': (el) => { const { run, d } = draftFor(el); if (!d) return; const sid = snapshotIdOf(run, d); if (sid) loadMorePatch(sid, el.dataset.path); invalidate(); },
  'rv-retry': (el) => { forgetRead(el.dataset.k); invalidate(); },
  'rv-expand': (el) => {
    const { d } = draftFor(el); if (!d) return;
    const { path, dir } = el.dataset; const from = Number(el.dataset.from); const to = el.dataset.to === '' ? Infinity : Number(el.dataset.to);
    const g = { newFrom: Number(el.dataset.gfrom) };
    if (dir === 'all') reveal(d, path, g, from, to);
    else if (dir === 'down') reveal(d, path, g, from, Math.min(to, from + CONTEXT_STEP - 1)); // the lines right after the change above
    else reveal(d, path, g, Math.max(from, (to === Infinity ? from + CONTEXT_STEP : to) - CONTEXT_STEP + 1), to === Infinity ? from + CONTEXT_STEP - 1 : to); // the lines just before the change below
    invalidate();
  },
  'rv-finding': (el) => { const { run, d } = draftFor(el); if (!d) return; selectFinding(run, d, el.dataset.item); if (window.matchMedia('(max-width: 1100px)').matches && el.closest('.gate-item')) st.ui.focus = `#rv-${run.id}-${wsOf(d)} .rv-files`; },
  'rv-finding-step': (el) => { const { run, d } = draftFor(el); if (!d) return; findingStep(run, d, Number(el.dataset.dir) || 1); },
  'rv-sev': (el) => { const { d } = draftFor(el); if (!d) return; const s = el.dataset.v; d.sev = d.sev || { blocker: true, major: true, minor: true, nit: true }; d.sev[s] = !d.sev[s]; if (Object.values(d.sev).every(Boolean)) d.sev = null; invalidate(); },
  'rv-conflict': (el) => { const { run, d } = draftFor(el); if (!d) return; resolveDraftConflict(el.dataset.id, d, el.dataset.choice === 'theirs' ? 'theirs' : 'mine'); st.ui.focus = `#rv-${run.id}-${wsOf(d)} .rv-draft`; },
  'rv-draft-retry': (el) => { const { d } = draftFor(el); if (d) retryDraft(el.dataset.id, d); },
  'rv-read-file': (el) => { const { run, d } = draftFor(el); if (!d) return; d.extra = { path: el.dataset.path, from: Number(el.dataset.from) || 1 }; d.notice = null; d.file = el.dataset.path; if (el.dataset.item) d.pendingAnchor = { item: el.dataset.item, path: el.dataset.path, line: Number(el.dataset.from) || 1 }; else askScroll(d, fileId(run, d, el.dataset.path)); invalidate(); },
  'rv-extra-close': (el) => { const { d } = draftFor(el); if (!d) return; if (d.file === d.extra?.path) d.file = null; d.extra = null; invalidate(); },
  'rv-blur': (el) => { el.blur(); }, // Escape in the filter (the shell runs data-escape actions)
  'rv-close': (el) => { const o = st.ui.runs.reviewOpen?.[el.dataset.id]; if (o) { if (o.draft.dirty) saveDraft(el.dataset.id, o.draft).catch(() => {}); detachDraft(el.dataset.id, o.draft); delete st.ui.runs.reviewOpen[el.dataset.id]; invalidate(); } },
  'rv-open-review': (el) => {
    const run = runById(el.dataset.id); if (!run) return;
    const rev = F.arr(run.artifacts?.reviews).find((r) => String(r.revisionId || r.ts) === el.dataset.rev);
    if (!rev) return;
    openReviewDraft(run, { token: `review:${el.dataset.rev}`, artifactId: rev.revisionId || null, snapshotId: rev.snapshotId || null, step: rev.step || null, items: rev.value?.items || [], label: `Review round ${rev.round}: ${String(rev.verdict || '').replace('_', ' ')}` });
    st.ui.focus = `#rv-${run.id}-open`;
  },
  'rv-open-snapshot': (el) => {
    const run = runById(el.dataset.id); if (!run) return;
    openReviewDraft(run, { token: `snapshot:${el.dataset.snapshot}`, artifactId: null, snapshotId: el.dataset.snapshot, step: run.gate?.step || null, items: F.arr(run.gate?.artifact?.value?.items), path: el.dataset.path || null, label: `Snapshot ${el.dataset.snapshot}` });
    st.ui.focus = `#rv-${run.id}-open`;
  },
};

// ------------------------------------------------------------------ keyboard
/** Typing somewhere the letters belong to: text inputs and editors, not checkboxes or buttons. */
const typing = (t) => !!t?.closest?.('textarea, select, [contenteditable=""], [contenteditable="true"], input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit])');
/** Shortcuts while a code review workspace is on the page (not while typing). Returns true when the key was taken. */
export function reviewKeydown(e) {
  const roots = [...document.querySelectorAll('.rv[data-run]:not(.rv-none)')]; if (!roots.length || e.metaKey || e.ctrlKey || e.altKey) return false;
  // the workspace, or the findings column, that has the focus: its keys act there; from elsewhere on the page only the navigation and layout keys act, on the pause's workspace
  const within = document.activeElement?.closest?.('.rv[data-ws], .review-findings, .rv-findings-bar');
  const ws = within?.closest('[data-ws]')?.dataset.ws || null;
  const root = within ? roots.find((r) => r.dataset.ws === ws && (within.dataset.run == null || r.dataset.run === within.dataset.run)) : roots.find((r) => r.dataset.ws === 'gate') || roots[0];
  if (!root) return false; // the focus is in a review without a code workspace (a plan review's findings, say): nothing to act on
  const run = runById(root.dataset.run); const d = run ? draftOf(run, root.dataset.ws) : null; if (!d) return false;
  if (e.target?.classList?.contains('rv-grip') && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) { e.preventDefault(); setPref('railWidth', Math.min(520, Math.max(160, prefs.railWidth + (e.key === 'ArrowRight' ? 16 : -16)))); invalidate(); return true; }
  if (typing(e.target)) return false; // Escape in the filter is the shell's data-escape action (rv-blur)
  const k = e.key;
  const handled = () => { e.preventDefault(); return true; };
  if (k === 'j') { fileStep(run, d, 1); return handled(); }
  if (k === 'k') { fileStep(run, d, -1); return handled(); }
  if (k === 'n') { hunkStep(run, d, 1); return handled(); }
  if (k === 'p') { hunkStep(run, d, -1); return handled(); }
  if (k === 'u') { setPref('view', prefs.view === 'split' ? 'unified' : 'split'); invalidate(); return handled(); }
  if (k === 'w') { setPref('ws', !prefs.ws); invalidate(); return handled(); }
  if (k === 't') { setPref('railMode', prefs.railMode === 'tree' ? 'list' : 'tree'); invalidate(); return handled(); }
  if (k === '?') { const key = `rv-keys-${run.id}-${wsOf(d)}`; st.ui.help[key] = !st.ui.help[key]; invalidate(); return handled(); }
  if (!within) return false; // what follows selects, edits or takes a key the shell also uses (`[` toggles its rail, `/` its search)
  if (k === ']' || k === '[') { findingStep(run, d, k === ']' ? 1 : -1); return handled(); }
  if (k === 'v' && d.file) { toggleViewed(run.id, d, d.file); return handled(); }
  if (k === 'x' && d.file) { const ctx = changeSet(run, d, flowForRun(run)); const en = ctx.entries.find((x) => x.path === d.file); d.collapsed[d.file] = en ? isOpen(ctx, en, ctx.entries.indexOf(en)) : false; invalidate(); return handled(); }
  if (k === '/') { const f = root.querySelector('.rv-filter'); if (!prefs.railOpen) { setPref('railOpen', true); st.ui.focus = `#${root.id} .rv-filter`; invalidate(); } else f?.focus(); return handled(); }
  return false;
}

// ------------------------------------------------------------------ after a render: scroll, lazy loading, the rail grip
const GRIP = Symbol('grip'); const OBSERVER = Symbol('observer');
const scrollInto = (el) => { const row = el.closest('tr'); (row || el).scrollIntoView({ block: row ? 'center' : 'start', behavior: 'auto' }); };
export function reviewAfterRender() {
  for (const root of document.querySelectorAll('.rv[data-run]')) {
    const run = runById(root.dataset.run); const d = run ? draftOf(run, root.dataset.ws) : null; if (!d) continue;
    const files = root.querySelector('.rv-files');
    if (d.scrollTo) {
      const el = document.getElementById(d.scrollTo);
      if (el) { d.scrollTo = null; d.scrollFallback = null; scrollInto(el); }
      else {
        const fb = d.scrollFallback && document.getElementById(d.scrollFallback);
        if (fb && !d.scrolledFallback) { d.scrolledFallback = true; scrollInto(fb); } // the file now; its line once the rows exist
        if (Date.now() - (d.scrollSince || 0) > SCROLL_GIVE_UP_MS) { d.scrollTo = null; d.scrollFallback = null; }
      }
    }
    if (d.focusFile) { const b = root.querySelector(`.rv-file[data-path="${CSS.escape(d.focusFile)}"] .rv-fold`); d.focusFile = null; if (b && !typing(document.activeElement)) b.focus({ preventScroll: true }); }
    // patches load as their sections come into view: of the pane when it is the scroller (wide screens), of the page when it is (narrow ones)
    if (files) {
      const scroller = files.scrollHeight > files.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(files).overflowY) ? files : null;
      let observer = files[OBSERVER];
      if (observer && observer.root !== scroller) { observer.disconnect(); observer = files[OBSERVER] = null; } // the layout changed under it
      if (!observer && 'IntersectionObserver' in window) observer = files[OBSERVER] = new IntersectionObserver((entries, obs) => {
        let any = false;
        for (const x of entries) if (x.isIntersecting) { const el = x.target; obs.unobserve(el); if (el.dataset.snapshot && el.dataset.path) { patchFor(el.dataset.snapshot, el.dataset.path); any = true; } }
        if (any) invalidate();
      }, { root: scroller, rootMargin: '200px 0px' });
      for (const el of root.querySelectorAll('.rv-file[data-lazy="1"]')) { if (observer) observer.observe(el); else patchFor(el.dataset.snapshot, el.dataset.path); }
    }
    const grip = root.querySelector('.rv-grip');
    if (grip && !grip[GRIP]) {
      grip[GRIP] = true;
      grip.addEventListener('pointerdown', (ev) => {
        ev.preventDefault(); const x0 = ev.clientX; const w0 = prefs.railWidth; const body = root.querySelector('.rv-body'); let w = w0;
        const move = (m) => { w = Math.min(520, Math.max(160, w0 + (m.clientX - x0))); body.style.setProperty('--rv-rail', `${w}px`); grip.setAttribute('aria-valuenow', String(w)); };
        const up = () => { document.removeEventListener('pointermove', move); document.removeEventListener('pointerup', up); body.style.removeProperty('--rv-rail'); if (w !== w0) setPref('railWidth', w); invalidate(); };
        document.addEventListener('pointermove', move); document.addEventListener('pointerup', up);
      });
    }
  }
}
