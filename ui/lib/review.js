/**
 * Data behind the review workspace (docs/api.md: Review workspace): the immutable snapshot a review was given (its
 * file list, each file's patch by page, source lines for expanded context), the live workspace as an explicit
 * alternative (the hub's /diff and /code readers, refreshed by hand), and the owner's draft — item decisions and
 * edits, summary, note, viewed files — saved on the hub under the review revision with a revision counter, so a
 * reload or another tab finds it and two tabs never overwrite each other unknowingly (a stale save is shown as a
 * conflict to resolve, not applied). Everything here is cache and transport; the rendering is ui/views/review-workspace.js.
 */
import { st, invalidate, loadPref, savePref } from './store.js';
import { api, enc } from './api.js';

export const PATCH_PAGE = 800; // patch lines per request (the hub allows up to 2000)
export const SNAPSHOT_PAGE = 2000; // files per manifest page
export const CONTEXT_STEP = 20; // lines one "expand" reveals
export const CONTEXT_MAX = 240; // the hub's bound per source request
const SAVE_DELAY_MS = 700;
const READ_RETRIES = 4; // a read that failed for a passing reason is tried again this many times, 2 s, 4 s, 8 s, 16 s apart
const SAVE_RETRIES = 5; // a save likewise, 5 s to 80 s apart
const CACHE_MAX = { snapshots: 12, patches: 1000, sources: 400, live: 400 }; // entries kept per cache; the oldest go first (never a whole-tree diff: it is read again only on Refresh)

/** This tab's name on the drafts it saves (so a conflict can say who saved last). */
export const CLIENT = (() => {
  try {
    let c = sessionStorage.getItem('agenthub.client');
    if (!c) { c = `tab-${Math.random().toString(36).slice(2, 8)}`; sessionStorage.setItem('agenthub.client', c); }
    return c;
  } catch { return `tab-${Math.random().toString(36).slice(2, 8)}`; }
})();

const R = () => st.review || (st.review = { snapshots: {}, patches: {}, sources: {}, live: {} });
const settle = (p) => p.catch(() => {}).finally(() => invalidate());
/** Unreachable hub, a gateway in between, an overloaded hub: worth trying again by itself. A 4xx is an answer and stays until Retry. */
const transient = (status) => !status || status === 429 || status >= 500;
/** Keep a cache from growing without bound: the oldest entries that are not loading go. */
function prune(cache, max) {
  const keys = Object.keys(cache); if (keys.length <= max) return;
  for (const k of keys.slice(0, keys.length - max)) if (!cache[k].loading && cache[k].what !== 'diff') delete cache[k];
}
/** Record a failed read on its entry; a transient failure schedules the entry's own `load` again while it is still the cached one. */
function failed(e, err, cache) {
  e.error = err?.message || String(err); e.status = err?.status ?? 0; e.code = err?.body?.code || null; e.body = err?.body || null;
  e.transient = transient(e.status); e.retryAt = null;
  if (e.transient && e.attempts < READ_RETRIES) {
    const delay = 2000 * 2 ** e.attempts; e.attempts += 1; e.retryAt = Date.now() + delay;
    setTimeout(() => { e.retryAt = null; if (cache[e.key] === e && e.error && !e.loading) e.load(); }, delay);
  }
}
/** A cache entry with its own loader: `kind` and `key` name it for Retry (`forgetRead`). */
function entry(cache, kind, key, fields, run) {
  const e = { kind, key, loading: false, error: null, status: null, code: null, body: null, attempts: 0, retryAt: null, transient: false, ...fields };
  e.load = () => { e.loading = true; e.error = null; settle(run(e).catch((err) => failed(e, err, cache)).finally(() => { e.loading = false; })); };
  cache[key] = e; e.load(); prune(cache, CACHE_MAX[kind === 'snapshot' ? 'snapshots' : kind === 'patch' ? 'patches' : kind === 'source' ? 'sources' : 'live']);
  return e;
}
/** A read's name for a Retry control (its kind and key, attribute-safe: keys hold NUL separators). */
export const readToken = (e) => (e ? `${e.kind}:${encodeURIComponent(e.key)}` : null);
/** Forget a read (a failed one, usually) by its token: the next render asks the hub again. */
export function forgetRead(token) {
  const i = String(token || '').indexOf(':'); if (i < 0) return;
  const cache = { snapshot: R().snapshots, patch: R().patches, source: R().sources, live: R().live }[token.slice(0, i)];
  const key = decodeURIComponent(token.slice(i + 1));
  if (cache && key in cache) delete cache[key];
}

// ------------------------------------------------------------------ preferences (per browser)
export const prefs = {
  view: loadPref('reviewView', 'unified') === 'split' ? 'split' : 'unified',
  ws: loadPref('reviewWs', false) === true,
  railWidth: Math.min(520, Math.max(160, Number(loadPref('reviewRailW', 250)) || 250)),
  railOpen: loadPref('reviewRailOpen', true) !== false,
  railMode: loadPref('reviewRailMode', 'tree') === 'list' ? 'list' : 'tree',
};
export function setPref(k, v) {
  prefs[k] = v;
  savePref({ view: 'reviewView', ws: 'reviewWs', railWidth: 'reviewRailW', railOpen: 'reviewRailOpen', railMode: 'reviewRailMode' }[k], v);
}

// ------------------------------------------------------------------ snapshots
/** The snapshot's manifest with every file (pages followed until the end); loads once. */
export function snapshotFor(id) {
  if (!id) return null;
  const S = R().snapshots;
  return S[id] || entry(S, 'snapshot', id, { id, data: null }, async (e) => {
    let after = null; let files = []; let meta = null;
    for (let i = 0; i < 50; i += 1) {
      const page = await api(`/api/snapshots/${enc(id)}?limit=${SNAPSHOT_PAGE}${after ? `&after=${enc(after)}` : ''}`);
      const { files: f, hasMore, next, ...rest } = page;
      meta = rest; files = files.concat(f || []);
      if (!hasMore) break;
      after = next;
    }
    e.data = { ...meta, files };
  });
}

export const patchKey = (snapshotId, path) => `${snapshotId}\u0000${path}`;
/** One file's stored patch, by page: { lines, total, hasMore, meta, loading, error }. Loads the first page on first use. */
export function patchFor(snapshotId, path, { load = true } = {}) {
  const P = R().patches; const k = patchKey(snapshotId, path);
  if (P[k] || !load) return P[k] || null;
  return entry(P, 'patch', k, { lines: [], total: null, hasMore: false, meta: null, parsed: null, parsedFor: null }, (e) => loadPatchPage(e, snapshotId, path, e.lines.length + 1)); // the next page it lacks: page 1 at first, and a failed later page is tried again as that page
}
/** The next page of a file's patch (or the page that failed, again). */
export function loadMorePatch(snapshotId, path) {
  const e = patchFor(snapshotId, path);
  if (!e || e.loading || (!e.hasMore && !e.error)) return;
  e.load();
}
async function loadPatchPage(e, snapshotId, path, from) {
  const r = await api(`/api/snapshots/${enc(snapshotId)}/diff?path=${enc(path)}&from=${from}&limit=${PATCH_PAGE}`);
  const text = (r.lines || []).map((l) => l.text);
  e.lines = from === 1 ? text : e.lines.concat(text);
  e.total = r.total ?? e.lines.length; e.hasMore = !!r.hasMore;
  e.meta = { status: r.status, oldPath: r.oldPath, counts: r.counts || null, truncatedPatch: !!r.truncatedPatch, note: r.note || null };
  e.error = null; e.code = null; e.attempts = 0;
}

/** Lines `from`..`to` of a file at the snapshot (`side` after | before), bounded by the hub (240 lines a request). */
export function sourceFor(snapshotId, path, { side = 'after', from, to }) {
  const k = `${snapshotId}\u0000${path}\u0000${side}\u0000${from}-${to}`;
  const S = R().sources;
  return S[k] || entry(S, 'source', k, { lines: null, total: null }, async (e) => {
    const r = await api(`/api/snapshots/${enc(snapshotId)}/source?path=${enc(path)}&side=${side}&from=${from}&to=${to}&context=0`);
    e.lines = r.lines || []; e.total = r.total ?? null;
  });
}

// ------------------------------------------------------------------ the live workspace (an explicit alternative, never the evidence)
const liveKey = (run, role, sid, cwd, path) => `${run.id}\u0000${role}\u0000${sid || ''}\u0000${cwd || ''}\u0000${path || ''}`;
/** The role's working tree as the hub reads it now (/diff); refreshed only by `refreshLive`. */
export function liveDiffFor(run, { role = 'implementer', sid = null, cwd = null, path = null } = {}) {
  const L = R().live; const k = liveKey(run, role, sid, cwd, path);
  if (L[k]) return L[k];
  const q = new URLSearchParams({ role }); if (sid) q.set('sessionId', sid); if (cwd) q.set('cwd', cwd); if (path) q.set('path', path);
  return entry(L, 'live', k, { what: 'diff', data: null, readAt: null, parsed: null, parsedFor: null }, async (e) => { e.data = await api(`/api/runs/${enc(run.id)}/diff?${q}`); e.readAt = Date.now(); });
}
/** Lines of a file in the live workspace (/code), bounded like the snapshot reader. */
export function liveSourceFor(run, { role = 'implementer', sid = null, cwd = null, path, from = 1, to = null, context = 0 }) {
  const L = R().live; const k = `${liveKey(run, role, sid, cwd, path)}\u0000code\u0000${from}-${to ?? ''}-${context}`;
  if (L[k]) return L[k];
  const q = new URLSearchParams({ role, path, from: String(from), to: String(to ?? from), context: String(context) }); if (sid) q.set('sessionId', sid); if (cwd) q.set('cwd', cwd);
  return entry(L, 'live', k, { what: 'code', data: null, readAt: null }, async (e) => { e.data = await api(`/api/runs/${enc(run.id)}/code?${q}`); e.readAt = Date.now(); });
}
/** Forget what was read of this run's live workspace: the next render reads it again. */
export function refreshLive(run) {
  const L = R().live;
  for (const k of Object.keys(L)) if (k.startsWith(`${run.id}\u0000`)) delete L[k];
}

// ------------------------------------------------------------------ the owner's draft
const timers = new Map(); // `${runId}:${key}` -> save timer
const PERSISTED_ITEM = ['id', 'dropped', 'severity', 'kind', 'file', 'lines', 'step', 'title', 'detail', 'suggestion'];
const persistedPath = (bind) => /^ui\.runs\.gate\.[^.]+\.(summary|note|items)(\.|$)/.test(bind);

/** The key the hub keeps a pause's draft under; a finished review's viewed state has its own. */
export const draftKeyOf = (run) => (run?.gate?.since ? `gate:${run.gate.since}` : null);
export const reviewKeyOf = (artifactId) => (artifactId ? `review:${artifactId}` : null);

/**
 * Give a fresh local draft its persistence: the key, the tab-local workspace state, and the hub's stored copy (loaded
 * now; it replaces the local copy when nothing was typed yet, and is offered as a conflict otherwise).
 */
export function attachDraft(runId, d, { key, readOnly = false } = {}) {
  Object.assign(d, {
    key, readOnly, rev: null, loaded: !key, loadError: null, dirty: false, editSeq: 0, savedSeq: 0, saving: false, saveError: null, savedAt: null, conflict: null, retryAt: null, saveAttempts: 0, detached: false,
    viewed: d.viewed || {}, mode: d.mode || null, file: d.file || null, scrollTo: null, notice: null, collapsed: {}, gaps: {}, filter: '', sev: null, status: 'all', dirs: {},
  });
  if (key) { d.loadPromise = loadDraft(runId, d); settle(d.loadPromise); }
  return d;
}
/** The draft leaves the page (the opened review is closed, a new pause replaces it): no save or retry fires for it any more. */
export function detachDraft(runId, d) {
  if (!d?.key) return;
  d.detached = true;
  const k = `${runId}:${d.key}`;
  if (timers.has(k)) { clearTimeout(timers.get(k)); timers.delete(k); }
}
/**
 * The draft leaves the page with edits still to save (a finished review closed right after a viewed mark): the save in
 * flight is awaited, what was marked meanwhile is saved after it, then the draft is detached. Bounded: a save that fails
 * is not retried for a draft nobody can see any more.
 */
export async function flushAndDetach(runId, d) {
  if (!d?.key) return;
  const k = `${runId}:${d.key}`;
  if (timers.has(k)) { clearTimeout(timers.get(k)); timers.delete(k); }
  for (let i = 0; i < 3; i += 1) {
    if (d.savePromise) await d.savePromise.catch(() => {});
    if (!d.dirty || d.conflict || d.detached) break;
    await saveDraft(runId, d, { retry: false }).catch(() => {});
    if (timers.has(k)) { clearTimeout(timers.get(k)); timers.delete(k); } // the save's own reschedule: this loop does it
    if (d.saveError) break;
  }
  detachDraft(runId, d);
}

async function loadDraft(runId, d) {
  try {
    const r = await api(`/api/runs/${enc(runId)}/review-draft?key=${enc(d.key)}`);
    if (d.rev != null && r.rev < d.rev) { d.loadError = null; d.loadAttempts = 0; return; } // a stale answer: a save of this tab landed meanwhile
    d.rev = r.rev;
    if (r.data) {
      if (!d.dirty) applyDraftData(d, r.data);
      else if (d.readOnly) d.viewed = { ...viewedOf(r.data), ...d.viewed }; // marks made before the stored ones arrived: both kept
      else d.conflict = { theirs: r, reason: 'loaded' }; // typed before the stored copy arrived: let the owner choose
    }
    d.loadError = null; d.loadAttempts = 0;
  } catch (err) {
    d.loadError = err.message; d.rev = d.rev ?? 0;
    if (transient(err.status) && (d.loadAttempts || 0) < READ_RETRIES && !d.detached) { // the hub unreachable for a moment: the stored copy is fetched again by itself
      const delay = 2000 * 2 ** (d.loadAttempts || 0); d.loadAttempts = (d.loadAttempts || 0) + 1; d.retryAt = Date.now() + delay;
      setTimeout(() => { d.retryAt = null; if (d.loadError && !d.detached) { d.loadPromise = loadDraft(runId, d); settle(d.loadPromise); } }, delay);
    }
  } finally { d.loaded = true; if (d.dirty && !d.conflict && !d.loadError) scheduleSave(runId, d, 0); } // typed before the stored copy arrived: saved now
}

const viewedOf = (data) => (data?.viewed && typeof data.viewed === 'object' && !Array.isArray(data.viewed) ? data.viewed : {});
/**
 * What the hub stores: the persisted fields only (the workspace's own state — filters, folds, scroll — stays in the tab); a
 * finished review keeps its viewed marks alone. No timestamp: the same content saved again is byte-identical, which is how
 * the hub recognises a retried save whose answer was lost (docs/api.md: `repeated`); it records `updatedAt` itself.
 */
export function draftPayload(d, run = null) {
  if (d.readOnly) return { v: 1, artifactId: d.artifactId || null, viewed: d.viewed || {}, file: d.file || null };
  const items = Array.isArray(d.items) ? d.items.map((it) => Object.fromEntries(PERSISTED_ITEM.filter((k) => it[k] !== undefined).map((k) => [k, it[k]]))) : undefined;
  return { v: 1, artifactId: run?.gate?.artifactId || d.artifactId || null, summary: d.summary, note: d.note, items, viewed: d.viewed || {}, selected: d.selected || null, file: d.file || null };
}

/**
 * Bring a stored draft into the local one: the stored item set replaces the local one (matching items take the stored
 * fields and keep their editor state; owner-added items the stored copy does not have are gone; the reviewer's own
 * items — `d.baseIds` — stay even when an older draft predates them), then the summary, note, viewed marks and selection.
 */
export function applyDraftData(d, data) {
  if (!data || typeof data !== 'object') return;
  if (!d.readOnly) {
    if (typeof data.summary === 'string') d.summary = data.summary;
    if (typeof data.note === 'string') d.note = data.note;
    if (Array.isArray(data.items) && Array.isArray(d.items)) {
      const next = [];
      for (const s of data.items) {
        if (!s || typeof s !== 'object' || typeof s.id !== 'string' || next.some((it) => it.id === s.id)) continue;
        const local = d.items.find((it) => it.id === s.id);
        const fields = Object.fromEntries(PERSISTED_ITEM.filter((k) => k !== 'id' && s[k] !== undefined).map((k) => [k, s[k]]));
        if (local) { Object.assign(local, fields); next.push(local); }
        else next.push({ severity: 'minor', kind: 'other', file: '', lines: '', step: null, title: '', detail: '', suggestion: '', dropped: false, ...fields, id: s.id });
      }
      const base = new Set(Array.isArray(d.baseIds) ? d.baseIds : d.items.map((it) => it.id));
      for (const it of d.items) if (!next.includes(it) && base.has(it.id)) next.push(it);
      d.items.splice(0, d.items.length, ...next);
      if (d.selected && !d.items.some((it) => it.id === d.selected)) d.selected = d.items[0]?.id || null;
      for (const k of Object.keys(d.editing || {})) if (!d.items.some((it) => it.id === k)) delete d.editing[k];
    }
    if (typeof data.selected === 'string' && d.items?.some((it) => it.id === data.selected)) d.selected = data.selected;
  }
  if (data.viewed && typeof data.viewed === 'object' && !Array.isArray(data.viewed)) d.viewed = { ...viewedOf(data) };
  if (typeof data.file === 'string' && data.file) d.file = data.file;
}

/** An edit that should reach the hub: schedule a save (debounced). `bind` is the data-bind path when the edit came from an input. */
export function noteDraftEdit(runId, d, { bind = null } = {}) {
  if (!d?.key || d.detached) return;
  if (bind && !persistedPath(bind)) return; // a tab-local control (the file filter) is not a draft edit
  const was = d.dirty;
  d.dirty = true; d.editSeq += 1;
  scheduleSave(runId, d);
  if (!was) invalidate(); // the status reads "Unsaved changes" until the save lands
}
export function noteDraftEditByPath(bind) {
  const m = bind.match(/^ui\.runs\.gate\.([^.]+)\./);
  if (!m) return;
  const d = st.ui.runs.gate?.[m[1]];
  if (d) noteDraftEdit(m[1], d, { bind });
}
function scheduleSave(runId, d, delay = SAVE_DELAY_MS) {
  if (d.detached) return;
  const k = `${runId}:${d.key}`;
  clearTimeout(timers.get(k));
  timers.set(k, setTimeout(() => { timers.delete(k); d.retryAt = null; saveDraft(runId, d).catch(() => {}); }, delay));
}
export function saveDraft(runId, d, { retry = true } = {}) {
  if (!d?.key || !d.loaded || d.conflict || !d.dirty || d.detached) return d?.savePromise || Promise.resolve();
  if (d.saving) return d.savePromise; // the save in flight; its end reschedules when more was typed meanwhile
  const seq = d.editSeq; d.saving = true; invalidate();
  d.savePromise = (async () => {
    try {
      const r = await api(`/api/runs/${enc(runId)}/review-draft`, { method: 'PUT', body: { key: d.key, rev: d.rev || 0, data: draftPayload(d, runOf(runId)), client: CLIENT } });
      d.rev = r.rev; d.savedSeq = seq; d.savedAt = r.updatedAt; d.saveError = null; d.saveAttempts = 0; d.retryAt = null; d.loadError = null; // a save that landed proves the hub reachable, and a copy it did not refuse (409) is the one on record
      if (d.editSeq !== seq) scheduleSave(runId, d); else d.dirty = false;
    } catch (err) {
      if (err?.status === 409 && err.body?.current) {
        const theirs = err.body.current;
        if (d.readOnly) { // a finished review keeps viewed marks only: both tabs' marks are kept, the newer revision taken
          d.viewed = { ...viewedOf(theirs.data), ...d.viewed }; d.rev = theirs.rev;
          if (d.saveAttempts < SAVE_RETRIES) { d.saveAttempts += 1; scheduleSave(runId, d, 0); } else d.saveError = 'another tab keeps saving this review\'s viewed marks';
        } else d.conflict = { theirs, reason: 'saved' };
      } else {
        d.saveError = err?.message || String(err);
        if (retry && transient(err?.status) && d.saveAttempts < SAVE_RETRIES) { const delay = 5000 * 2 ** d.saveAttempts; d.saveAttempts += 1; d.retryAt = Date.now() + delay; scheduleSave(runId, d, delay); } // a passing failure: tried again; a refusal (too large, say) waits for Retry
      }
    } finally { d.saving = false; d.savePromise = null; invalidate(); }
  })();
  return d.savePromise;
}
const runOf = (id) => st.runDetails[id]?.data || st.runs.find((r) => r.id === id) || null;
/** The owner asks again: load the stored copy when that failed, else save what is unsaved now. */
export function retryDraft(runId, d) {
  if (!d?.key) return;
  d.retryAt = null;
  if (d.loadError) { d.loadError = null; d.loadAttempts = 0; d.loadPromise = loadDraft(runId, d); settle(d.loadPromise); invalidate(); return; }
  if (d.saveError) { d.saveError = null; d.saveAttempts = 0; d.dirty = true; scheduleSave(runId, d, 0); invalidate(); }
}

/** The owner chose: `theirs` replaces the local copy; `mine` saves over the stored one (now that both were seen). */
export function resolveDraftConflict(runId, d, choice) {
  const t = d.conflict?.theirs; d.conflict = null; d.saveError = null; d.saveAttempts = 0;
  if (!t) return;
  d.rev = t.rev;
  if (choice === 'theirs') { if (t.data) applyDraftData(d, t.data); d.dirty = false; }
  else { d.dirty = true; d.editSeq += 1; scheduleSave(runId, d, 0); }
  invalidate();
}
/**
 * Flush the draft before a decision is sent: wait for the stored copy (loading it again when that failed — the
 * decision must carry what the owner saved before, from this tab or another), wait for the save in flight, save
 * what is still unsaved (no retry), then check that the hub's revision is this one's. A load failure or a conflict
 * (including a later save by another tab that this one never heard of) blocks the decision: another copy is the one
 * on record. A failed save is a warning, not a block: the decision carries the draft's content itself.
 */
export async function dropDraft(runId, d) {
  if (!d?.key) return { ok: true };
  const k = `${runId}:${d.key}`;
  if (timers.has(k)) { clearTimeout(timers.get(k)); timers.delete(k); }
  if (!d.loaded && d.loadPromise) await d.loadPromise.catch(() => {});
  if (d.loadError) { d.loadPromise = loadDraft(runId, d); await d.loadPromise.catch(() => {}); if (d.loadError) return { ok: false, reason: 'load', error: d.loadError }; }
  if (d.savePromise) await d.savePromise.catch(() => {});
  if (d.conflict) return { ok: false, reason: 'conflict' };
  if (d.dirty) await saveDraft(runId, d, { retry: false }).catch(() => {});
  if (d.conflict) return { ok: false, reason: 'conflict' };
  const warning = d.saveError ? `The draft could not be saved (${d.saveError}); the decision carries it anyway.` : null;
  // the copy on record must be this one: a tab left idle learns here of what another tab saved since
  let cur;
  try { cur = await api(`/api/runs/${enc(runId)}/review-draft?key=${enc(d.key)}`); } catch (err) { return { ok: false, reason: 'load', error: err.message }; }
  if (cur.rev > (d.rev || 0)) { d.conflict = { theirs: cur, reason: 'loaded' }; invalidate(); return { ok: false, reason: 'conflict' }; }
  return { ok: true, warning };
}

// ------------------------------------------------------------------ the viewed state and the file order
export function toggleViewed(runId, d, path, on = null) {
  const v = d.viewed || (d.viewed = {});
  const next = on == null ? !v[path] : !!on;
  if (next) v[path] = Date.now(); else delete v[path];
  noteDraftEdit(runId, d);
  invalidate();
}
