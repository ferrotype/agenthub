/**
 * Data access: state loading (debounced on SSE), per-session / per-run detail caches,
 * the live event stream with reconnect, and a helper that turns failures into toasts.
 */
import { api, enc, eventsUrl, token } from './api.js';
import { st, invalidate, toast, savePref, sessionById, setBusy } from './store.js';
import { arr, obj, oneLine, sessionTitle, toMs } from './format.js';
import { laterOf, normalizeAssignment } from './collab.js';

const CONVERSATIONAL = new Set(['user', 'assistant', 'partner', 'collab', 'hub']);

// ------------------------------------------------------------------ state
export function normalizeState(raw) {
  const s = obj(raw);
  const hub = obj(s.hub);
  return {
    hub,
    sessions: arr(s.sessions).filter((x) => x && x.id),
    runs: arr(s.runs).filter((x) => x && x.id),
    agents: arr(s.agents).filter((x) => x && x.id),
    flows: arr(s.flows).filter((x) => x && x.id),
    repos: arr(s.repos).filter((x) => x && x.root),
    digest: s.digest && typeof s.digest === 'object' && s.digest.text ? s.digest : null,
    alerts: arr(s.alerts).filter((x) => x && x.id),
    pairs: arr(s.pairs),
    collaborations: arr(s.collaborations).map(normalizeAssignment).filter(Boolean),
  };
}

let stateLoading = null;
let stateAgain = false;

async function doLoadState({ quiet }) {
  try {
    const next = normalizeState(await api('/api/state'));
    next.collaborations = next.collaborations.map((a) => laterOf(a, st.collaborations.find((x) => x.id === a.id)));
    Object.assign(st, next);
    for (const r of st.runs) { reconcileTaskSummary(r.id, r.taskSummary); reconcileRunTitle(r.id, r.title); }
    if (next.hub.llm && typeof next.hub.llm === 'object') st.llm = { ...(st.llm || {}), ...next.hub.llm };
    st.booted = true;
    st.loadError = null;
    st.loadErrorStatus = 0;
    pruneUnread();
  } catch (err) {
    const first = !st.loadError;
    st.loadError = err.message;
    st.loadErrorStatus = err.status || 0;
    if (st.booted && !quiet && first) toast(err.message, { kind: 'error', title: "Couldn't refresh hub state" });
  } finally {
    invalidate();
  }
}

export function loadState({ quiet = false } = {}) {
  if (stateLoading) { stateAgain = true; return stateLoading; }
  stateLoading = doLoadState({ quiet }).finally(() => {
    stateLoading = null;
    if (stateAgain) { stateAgain = false; loadState({ quiet: true }); }
  });
  return stateLoading;
}

let refreshTimer = null;
let refreshFirst = 0;
/** Debounced /api/state refetch: 300 ms after the last call, at most ~1.5 s after the first. */
export function refreshSoon() {
  const now = Date.now();
  if (!refreshTimer) refreshFirst = now;
  clearTimeout(refreshTimer);
  const delay = now - refreshFirst > 1500 ? 0 : 300;
  refreshTimer = setTimeout(() => { refreshTimer = null; loadState({ quiet: true }); }, delay);
}

function pruneUnread() {
  const ids = new Set(st.sessions.map((s) => s.id));
  let changed = false;
  for (const id of Object.keys(st.unread)) if (!ids.has(id)) { delete st.unread[id]; changed = true; }
  if (changed) persistUnreadSoon();
}

let unreadTimer = null;
export function persistUnreadSoon() {
  clearTimeout(unreadTimer);
  unreadTimer = setTimeout(() => savePref('unread', st.unread), 400);
}

export function clearUnread(id) {
  if (st.unread[id]) { delete st.unread[id]; persistUnreadSoon(); invalidate(); }
}

export async function loadLog() {
  try {
    const lines = arr(await api('/api/log'));
    st.log = lines.map((l) => ({ ts: l.ts, text: String(l.text ?? ''), seq: ++st.logSeq }));
    invalidate();
  } catch { /* the state load reports connectivity problems */ }
}

export async function loadLlm() {
  try {
    const l = await api('/api/llm');
    if (l && typeof l === 'object') { st.llm = l; invalidate(); }
  } catch { /* older hubs: fall back to hub.llm from /api/state */ }
}

// ------------------------------------------------------------------ session detail
const sessionTimers = {};

export async function loadSession(id) {
  const cur = st.details[id] || (st.details[id] = { data: null, loading: false, error: null });
  cur.loading = true;
  invalidate();
  try {
    const d = obj(await api(`/api/sessions/${enc(id)}`));
    const { messages, outbox, run, runDetail, pair, ...rest } = d;
    const summary = { ...rest, run: run && typeof run === 'object' && !run.bindings ? run : rest.run ?? null };
    const prev = cur.data;
    cur.data = {
      summary,
      messages: arr(messages),
      outbox: arr(outbox),
      runFull: runDetail && typeof runDetail === 'object' && runDetail.bindings ? runDetail : run && typeof run === 'object' && run.bindings ? run : null,
      pair: pair || null,
    };
    if (cur.data.runFull) reconcileRunTitle(cur.data.runFull.id, cur.data.runFull.title);
    if (prev) {
      // keep live-appended messages the response may not have yet
      const known = new Set(cur.data.messages.map((m) => m.id));
      const maxId = cur.data.messages.reduce((m, x) => (typeof x.id === 'number' && x.id > m ? x.id : m), -Infinity);
      for (const m of prev.messages) if (!known.has(m.id) && typeof m.id === 'number' && m.id > maxId) cur.data.messages.push(m);
    }
    cur.error = null;
  } catch (err) {
    cur.error = err.message;
  } finally {
    cur.loading = false;
    invalidate();
  }
}

export function refreshSessionSoon(id, delay = 350) {
  clearTimeout(sessionTimers[id]);
  sessionTimers[id] = setTimeout(() => loadSession(id), delay);
}

// ------------------------------------------------------------------ run detail
const runTimers = {};

export async function loadRun(id) {
  const cur = st.runDetails[id] || (st.runDetails[id] = { data: null, loading: false, error: null });
  // Refreshes overlap (live events, actions): the entry is loading until the last request in flight ends.
  cur.inflight = (cur.inflight || 0) + 1;
  cur.loading = true;
  invalidate();
  try {
    cur.data = obj(await api(`/api/runs/${enc(id)}`));
    reconcileTaskSummary(id, cur.data.taskSummary);
    reconcileRunTitle(id, cur.data.title);
    cur.error = null;
  } catch (err) {
    cur.error = err.message;
  } finally {
    cur.inflight -= 1;
    cur.loading = cur.inflight > 0;
    invalidate();
  }
}

export function refreshRunSoon(id) {
  clearTimeout(runTimers[id]);
  runTimers[id] = setTimeout(() => loadRun(id), 300);
}

// ------------------------------------------------------------------ transcript
export async function loadTranscript(id, limit = 300) {
  const keep = st.transcript?.id === id ? st.transcript.data : null;
  st.transcript = { id, limit, loading: true, data: keep, error: null };
  invalidate();
  try {
    const d = obj(await api(`/api/sessions/${enc(id)}/transcript?limit=${limit}`));
    if (st.transcript?.id !== id) return;
    st.transcript.data = { entries: arr(d.entries), total: d.total ?? arr(d.entries).length, file: d.file || null };
    st.transcript.error = d.error || null;
  } catch (err) {
    if (st.transcript?.id === id) st.transcript.error = err.message;
  } finally {
    if (st.transcript?.id === id) st.transcript.loading = false;
    invalidate();
  }
}

// ------------------------------------------------------------------ archive (full history kept by the hub)
/**
 * Archived messages of a session that the hub's 400-message window does not hold. The window is
 * sparse (tool/event chatter is evicted first, early prompts may stay) and keeps moving, so the
 * archive is paged backwards on its own cursor — from the newest message down — and every fetched
 * message is kept (`older`), whether or not the current window also has it: a later window that
 * no longer holds it still shows it. When the archive has more than what is loaded (new messages
 * were evicted since), paging restarts from the newest message; pages with nothing new are skipped
 * within one click.
 */
export function archiveLeft(cur) {
  const total = Number(cur?.data?.summary?.archive?.total) || 0;
  const ids = new Set([...arr(cur?.older), ...arr(cur?.data?.messages)].map((m) => m.id));
  return total - ids.size;
}

export async function loadOlderMessages(id) {
  const cur = st.details[id];
  if (!cur?.data || cur.olderLoading) return;
  if (cur.olderDone) { if (archiveLeft(cur) <= 0) return; cur.olderDone = false; cur.olderBefore = null; } // the window moved on: rescan
  cur.olderLoading = true; invalidate();
  try {
    let added = 0;
    for (let pages = 0; pages < 20 && !added && !cur.olderDone; pages += 1) {
      const shown = new Set([...arr(cur.older), ...arr(cur.data.messages)].map((m) => m.id));
      const have = new Set(arr(cur.older).map((m) => m.id));
      const qs = new URLSearchParams({ limit: '200' });
      if (cur.olderBefore != null) qs.set('before', String(cur.olderBefore));
      const page = obj(await api(`/api/sessions/${enc(id)}/messages?${qs}`));
      const items = arr(page.items);
      added += items.filter((m) => !shown.has(m.id)).length;
      cur.older = [...arr(cur.older), ...items.filter((m) => !have.has(m.id))].sort((a, b) => a.id - b.id);
      if (items.length) cur.olderBefore = items[0].id;
      cur.olderDone = !page.hasMore || !items.length;
    }
    cur.olderError = null;
  } catch (err) { cur.olderError = err.message; }
  finally { cur.olderLoading = false; invalidate(); }
}

/** The full text of one archived message (the conversation window clips long messages). */
export async function loadFullMessage(sessionId, messageId) {
  const cur = st.details[sessionId];
  try {
    const m = obj(await api(`/api/messages/${enc(messageId)}`));
    if (cur?.data) for (const list of [cur.data.messages, arr(cur.older)]) { const x = list.find((y) => y.id === m.id); if (x) { x.text = m.text; delete x.fullChars; } }
  } catch (err) { toast(err.message, { kind: 'error', title: "Couldn't load the full message" }); }
  invalidate();
}

/**
 * One whole archived message (a tool call's full input and result), fetched once and cached in
 * st.full. `kind` 'message' reads /api/messages/:id, 'transcript' a run's cached transcript entry;
 * the two id spaces never mix (the cache key carries the kind).
 */
export function fullKey(kind, id) { return `${kind}:${id}`; }
export async function loadFull(kind, id, runId = null) {
  const k = fullKey(kind, id);
  const cur = st.full[k];
  if (cur?.loading || cur?.data) return cur;
  st.full[k] = { loading: true, data: null, error: null };
  invalidate();
  try {
    const path = kind === 'transcript' ? `/api/runs/${enc(runId)}/transcript/${enc(id)}` : `/api/messages/${enc(id)}`;
    st.full[k] = { loading: false, data: obj(await api(path)), error: null };
  } catch (err) { st.full[k] = { loading: false, data: null, error: err.message }; }
  invalidate();
  return st.full[k];
}

export async function loadModels() {
  try { st.models = obj(await api('/api/launch/models')); }
  catch { st.models = {}; } // older hub: the pickers offer the default and a custom id only
  invalidate();
}

const emptyPage = () => ({ items: [], hasMore: false, loading: false, error: null, total: null, sessions: {}, loaded: false });
export function runArchive(runId) {
  return st.runArchive[runId] || (st.runArchive[runId] = { tab: 'messages', messages: emptyPage(), transcript: emptyPage(), open: {}, summaryCursor: { since: 0, sinceId: 0 } });
}

/** Apply a changed archived message (eval, summary, delivery) to every cache that holds it. */
function patchArchive(id, fields) {
  for (const a of Object.values(st.runArchive)) {
    const it = a.messages.items.find((x) => x.id === id);
    if (it) Object.assign(it, fields);
  }
}

/**
 * Hub summaries that changed since the last catch-up (after a reconnect): forward paging only
 * fetches new ids, so a summary added to an older message would otherwise never arrive.
 */
export async function catchUpSummaries(runId) {
  const a = st.runArchive[runId];
  if (!a?.messages.loaded || a.catchingUp) return;
  a.catchingUp = true;
  try {
    // Page on the hub's cursor (write time, then id) until it says there is no more.
    for (let i = 0; i < 50; i += 1) {
      const c = a.summaryCursor || { since: 0, sinceId: 0 };
      const d = obj(await api(`/api/runs/${enc(runId)}/summaries?since=${enc(c.since)}&sinceId=${enc(c.sinceId)}&limit=500`));
      for (const x of arr(d.items)) applySummary({ id: x.id, runId, sessionId: x.sessionId, summary: x.summary });
      if (d.next) a.summaryCursor = { since: Number(d.next.since) || 0, sinceId: Number(d.next.sinceId) || 0 };
      if (!d.hasMore) break;
    }
    invalidate();
  } catch { /* older hub: no catch-up */ } finally { a.catchingUp = false; }
}

export async function requestSummary(id) {
  const r = await attempt('Summarize', () => api(`/api/messages/${enc(id)}/summary`, { method: 'POST' }));
  // The hub says what happened: pending, or deferred when its queue is full.
  if (r.ok && r.value?.summary) { patchArchive(id, { summary: r.value.summary }); invalidate(); }
}

/**
 * A run's task-summary state can arrive by /api/state, GET /api/runs/:id, an SSE run event or a
 * POST reply, in any order. Each state carries the hub's `epoch` (process start) and a `rev` that
 * only grows within it; every cache that shows the run gets the newest state seen so far, so a
 * slow reply never brings back an older one, while a restarted hub's states replace the old process's.
 */
const newerSum = (a, b) => !b || (Number(a?.epoch) || 0) > (Number(b?.epoch) || 0) || ((Number(a?.epoch) || 0) === (Number(b?.epoch) || 0) && (Number(a?.rev) || 0) >= (Number(b?.rev) || 0));
export function reconcileTaskSummary(runId, incoming) {
  const known = st.taskSums[runId];
  const best = incoming && newerSum(incoming, known) ? incoming : known || incoming || null;
  if (best) st.taskSums[runId] = best;
  for (const r of [st.runs.find((x) => x.id === runId), st.runDetails[runId]?.data]) if (r && best) r.taskSummary = best;
}

/**
 * A run's title can arrive by /api/state, GET /api/runs/:id, a session's runFull, an SSE run event or
 * a save reply, in any order. Its `rev` is persisted and only grows, so every cache that shows the run
 * keeps the highest revision seen (the later arrival on a tie): a slow reply never brings an older
 * title back, and an older save answer never replaces a newer rename.
 */
export function reconcileRunTitle(runId, incoming) {
  const valid = incoming && typeof incoming === 'object' && typeof incoming.text === 'string' && incoming.text ? incoming : null;
  const known = st.titles[runId];
  const best = valid && (!known || (Number(valid.rev) || 0) >= (Number(known.rev) || 0)) ? valid : known || null;
  if (!best) return;
  st.titles[runId] = best;
  const listed = st.runs.find((x) => x.id === runId); if (listed) listed.title = best;
  const det = st.runDetails[runId]?.data; if (det) det.title = best;
  for (const d of Object.values(st.details)) if (d.data?.runFull?.id === runId) d.data.runFull.title = best;
}

/** Ask the hub for a run's task summary (`retry` asks again after an error or for a new one). */
export async function requestTaskSummary(runId, { retry = false, quiet = false, epoch = 0 } = {}) {
  st.ui.runs.taskAsked[runId] = { at: Date.now(), epoch };
  const call = () => api(`/api/runs/${enc(runId)}/task-summary`, { method: 'POST', body: { retry } });
  const r = quiet ? await call().then((value) => ({ ok: true, value }), () => ({ ok: false })) : await attempt('Summarize the task', call, { busy: `tasksum:${runId}` });
  if (r.ok && r.value?.summary) { reconcileTaskSummary(runId, r.value.summary); invalidate(); }
}

/**
 * An opened run whose task has no summary yet asks for one, once per page (again after 30 s if the
 * hub still says "not summarized", e.g. it restarted while the job waited). Nothing is asked for
 * runs nobody opens, so archives are never summarized in bulk.
 */
export function ensureTaskSummary(run) {
  const ts = run?.taskSummary;
  if (ts?.status !== 'none') return;
  const asked = st.ui.runs.taskAsked[run.id];
  if (asked && asked.epoch === (ts.epoch || 0) && Date.now() - asked.at < 30_000) return; // a restarted hub (new epoch) is asked at once
  requestTaskSummary(run.id, { quiet: true, epoch: ts.epoch || 0 });
}

/**
 * A run's archive tab. First load: the newest page. `older`: the page before the oldest loaded item.
 * Refresh: every item after the newest loaded one, page by page on the `after` cursor, so a burst
 * of arrivals (or a reconnect) never leaves a gap; after too many pages it starts over from the
 * newest page (contiguous, with "Load older" working backwards from there).
 */
export async function loadRunArchive(runId, tab, { older = false } = {}) {
  const a = runArchive(runId);
  const page = a[tab];
  if (page.loading) { if (!older) page.again = true; return; } // a refresh asked mid-load runs after it (it may want newer items)
  page.loading = true; page.again = false; invalidate();
  const get = async (q) => obj(await api(`/api/runs/${enc(runId)}/${tab}?${new URLSearchParams({ limit: '200', ...q })}`));
  const take = (d) => { page.total = d.total ?? page.total; page.sessions = { ...page.sessions, ...obj(d.sessions) }; };
  try {
    if (older && page.items.length) {
      const d = await get({ before: String(page.items[0].id) });
      const known = new Set(page.items.map((x) => x.id));
      page.items = [...arr(d.items).filter((x) => !known.has(x.id)), ...page.items];
      page.hasMore = !!d.hasMore; take(d);
    } else if (!page.loaded || !page.items.length) {
      const d = await get({});
      page.items = arr(d.items); page.hasMore = !!d.hasMore; take(d);
    } else {
      let items = page.items; let restart = true;
      for (let i = 0; i < 25; i += 1) {
        const d = await get({ after: String(items[items.length - 1].id) });
        const known = new Set(items.map((x) => x.id));
        const gone = new Set(arr(d.hidden)); // Stop copies that a newer transcript entry now stands in for
        items = [...items.filter((x) => !gone.has(x.id)), ...arr(d.items).filter((x) => !known.has(x.id))];
        take(d);
        if (!d.hasMore || !arr(d.items).length) { restart = false; break; }
      }
      if (restart) { const d = await get({}); items = arr(d.items); page.hasMore = !!d.hasMore; take(d); }
      page.items = items;
    }
    page.loaded = true;
    page.error = null;
  } catch (err) { page.error = err.message; }
  finally {
    page.loading = false; invalidate();
    if (page.again) { page.again = false; loadRunArchive(runId, tab); }
  }
}

const archiveTimers = {};
function refreshArchiveSoon(runId) {
  const a = st.runArchive[runId];
  if (!a) return;
  clearTimeout(archiveTimers[runId]);
  archiveTimers[runId] = setTimeout(() => { if (a[a.tab].loaded) loadRunArchive(runId, a.tab); }, 600);
}

export async function loadProviders() {
  try { st.providers = arr(await api('/api/launch/providers')); }
  catch { st.providers = []; } // older hub: the wizard falls back to existing sessions only
  invalidate();
}

// ------------------------------------------------------------------ actions helper
/** Run an async action; failures become an error toast titled "<label> failed". */
export async function attempt(label, fn, { ok = null, busy = null } = {}) {
  if (busy) setBusy(busy, true);
  try {
    const value = await fn();
    const said = typeof ok === 'function' ? ok(value) : ok; // a function may have nothing to say
    if (said) toast(said, { kind: 'ok' });
    return { ok: true, value };
  } catch (err) {
    if (err?.name !== 'AbortError') toast(err?.message || String(err), { kind: 'error', title: `${label} failed` });
    return { ok: false, error: err };
  } finally {
    if (busy) setBusy(busy, false);
  }
}

// ------------------------------------------------------------------ live events
let es = null; // this tab's own EventSource (fallback mode only)
let retry = 0;
let retryTimer = null;
let everOpen = false;
const toastedAbout = new Map(); // sessionId -> ts of the last attention toast

export function isOpenConversation(id) {
  return st.route.view === 'conversations' && st.route.id === id && document.visibilityState === 'visible';
}

function upsert(list, item, key = 'id') {
  const i = list.findIndex((x) => x[key] === item[key]);
  if (i >= 0) list[i] = { ...list[i], ...item };
  else list.unshift(item);
}

function attentionToast(sessionId, text, title) {
  const last = toastedAbout.get(sessionId) || 0;
  if (sessionId && Date.now() - last < 15000) return;
  if (sessionId) toastedAbout.set(sessionId, Date.now());
  toast(text, { kind: 'attn', title, href: sessionId ? `#/conversations/${enc(sessionId)}` : null });
}

function onAgent(agent) {
  if (!agent?.id) return;
  upsert(st.agents, agent);
  invalidate();
}

function onSession(s) {
  if (!s?.id) return;
  const prev = sessionById(s.id);
  const before = prev ? { pendingCount: prev.pendingCount, held: prev.held, status: prev.status } : null;
  upsert(st.sessions, s);
  if (st.details[s.id]?.data && before && (before.pendingCount !== s.pendingCount || before.held !== s.held || before.status !== s.status)) refreshSessionSoon(s.id);
  if (s.attention && prev && !prev.attention) attentionToast(s.id, s.attention.message || 'This session is waiting on you.', `${sessionTitle(s)} needs you`);
  invalidate();
  refreshSoon();
}

const seenIds = new Map(); // sessionId -> highest message id this page has seen live (ids are global and increasing)

/**
 * A message event is either a new message or an update of one already recorded (the hub
 * re-sends a message when its turn evaluation, delivery or summary lands). Updates are merged
 * into every cache that holds the message; only new messages count and mark a session unread.
 */
function onMessage(d) {
  const sessionId = d?.sessionId;
  const m = d?.message;
  if (!sessionId || !m) return;
  const entry = st.details[sessionId];
  const det = entry?.data;
  const lists = det ? [det.messages, arr(entry.older)] : [];
  const known = lists.map((l) => l.find((x) => x.id === m.id)).find(Boolean);
  const update = !!(d.update || known || (typeof m.id === 'number' && m.id <= (seenIds.get(sessionId) || 0)));
  if (typeof m.id === 'number' && m.id > (seenIds.get(sessionId) || 0)) seenIds.set(sessionId, m.id);
  if (update) {
    for (const l of lists) { const x = l.find((y) => y.id === m.id); if (x) Object.assign(x, m); }
    const fields = {};
    for (const k of ['eval', 'transport', 'deliveredAt', 'queueState', 'submittedAt', 'queueId']) if (m[k] !== undefined) fields[k] = m[k];
    if (Object.keys(fields).length) patchArchive(m.id, fields);
    invalidate();
    return;
  }
  if (m.meta?.runId) refreshArchiveSoon(m.meta.runId);
  else { const sum = sessionById(sessionId); if (sum?.run?.id) refreshArchiveSoon(sum.run.id); }
  if (det) {
    det.messages.push(m);
    if (det.messages.length > 3000) det.messages.splice(0, det.messages.length - 3000);
  }
  const s = sessionById(sessionId);
  if (s) {
    s.lastMessage = { kind: m.kind, ts: m.ts, preview: oneLine(m.text).slice(0, 140) };
    s.lastEventAt = Math.max(toMs(s.lastEventAt) || 0, toMs(m.ts) || Date.now());
    s.messageCount = (s.messageCount || 0) + 1;
  }
  if (CONVERSATIONAL.has(m.kind) && !isOpenConversation(sessionId)) {
    st.unread[sessionId] = (st.unread[sessionId] || 0) + 1;
    persistUnreadSoon();
  }
  invalidate();
}

/** A hub summary of an archived message changed (pending → done | error): never a new message. */
function applySummary(d) {
  if (!d?.id || !d.summary) return;
  patchArchive(d.id, { summary: d.summary });
  const entry = d.sessionId ? st.details[d.sessionId] : null;
  if (entry?.data) for (const l of [entry.data.messages, arr(entry.older)]) { const x = l.find((y) => y.id === d.id); if (x) x.summary = d.summary; }
}
function onSummary(d) { applySummary(d); invalidate(); }

function onRun(run) {
  if (!run?.id) return;
  const { flow, ...summary } = run;
  upsert(st.runs, summary);
  const cur = st.runDetails[run.id];
  if (cur?.data) {
    if (Array.isArray(run.history)) cur.data = { ...cur.data, ...run, flow: flow || cur.data.flow };
    else refreshRunSoon(run.id);
  }
  reconcileTaskSummary(run.id, run.taskSummary);
  for (const det of Object.values(st.details)) {
    if (det.data?.runFull?.id === run.id) det.data.runFull = { ...det.data.runFull, ...run, flow: flow || det.data.runFull.flow };
  }
  reconcileRunTitle(run.id, run.title); // last: every cache has taken the event, so an older event cannot put a stale title back
  refreshArchiveSoon(run.id);
  invalidate();
  refreshSoon();
}

/** An assignment between two sessions changed. The event carries no message text: an open exchange fetches its own. */
function onCollab(d) {
  const a = normalizeAssignment(d?.assignment);
  if (!a) return;
  const i = st.collaborations.findIndex((x) => x.id === a.id);
  if (i < 0) st.collaborations.push(a);
  else st.collaborations[i] = laterOf(a, st.collaborations[i]);
  invalidate();
  refreshSoon();
}

function onArchive(d) { if (d?.runId) refreshArchiveSoon(d.runId); }

function onRepo(repo) {
  if (!repo?.root) return;
  upsert(st.repos, repo, 'root');
  invalidate();
  refreshSoon();
}

function onDigest(d) {
  if (d && typeof d === 'object' && d.text) { st.digest = d; invalidate(); }
}

function onAlert(a) {
  if (!a?.id) return;
  const known = st.alerts.some((x) => x.id === a.id);
  upsert(st.alerts, a);
  if (!known && !a.acked && a.level === 'warn') attentionToast(a.sessionId || null, a.detail || a.title, a.title || 'New alert');
  invalidate();
}

function onLog(entry) {
  if (!entry) return;
  st.log.push({ ts: entry.ts ?? Date.now(), text: String(entry.text ?? ''), seq: ++st.logSeq });
  if (st.log.length > 1000) st.log.splice(0, st.log.length - 1000);
  if (st.route.view === 'activity') invalidate();
}

function resync() {
  loadState({ quiet: true });
  loadLog();
  const r = st.route;
  if (r.view === 'conversations' && r.id) loadSession(r.id);
  if (r.view === 'runs' && r.id) loadRun(r.id);
  // Events missed while disconnected: archive pages refresh forward from their newest item (older pages
  // stay loaded), summaries of older messages catch up, and an open transcript reloads at its size.
  for (const [id, a] of Object.entries(st.runArchive)) {
    for (const tab of ['messages', 'transcript']) if (a[tab].loaded) loadRunArchive(id, tab);
    catchUpSummaries(id);
  }
  if (st.transcript?.id) loadTranscript(st.transcript.id, st.transcript.limit || 300);
}

// One hub stream per browser and token: tabs share it through a SharedWorker (live-worker.js), so a
// handful of open tabs no longer use up the browser's ~6 HTTP/1.1 connections per host. Without
// SharedWorker (or crypto.subtle to name a token's group, or EventSource inside workers) a tab opens
// its own EventSource and releases it while hidden, resyncing when shown again.
const LIVE_EVENTS = {
  agent: onAgent, session: onSession, message: onMessage, run: onRun, archive: onArchive, summary: onSummary, repo: onRepo,
  digest: onDigest, alert: onAlert, log: onLog, collab: onCollab, state: () => refreshSoon(), pair: () => refreshSoon(),
};
const WORKER_URL = new URL('./live-worker.js?v=1', import.meta.url); // bump v when the port protocol changes
let mode = typeof SharedWorker === 'function' ? 'shared' : 'direct';
let shared = null; // { port } while attached to the shared worker
let sharedEpoch = 0; // the worker's stream epoch this tab last saw live
let attachSeq = 0;
let groupName = null;

function dispatch(type, raw) {
  const fn = LIVE_EVENTS[type];
  if (!fn) return;
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch { return; }
  try { fn(data); } catch (err) { console.error(`event ${type} failed`, err); }
}

/** Apply one hub event as the live stream would (the path both stream modes share). Tests deliver events out of order with it. */
export function applyLiveEvent(type, data) { dispatch(type, JSON.stringify(data)); }

/**
 * A stream opened (first time or again): refetch, since nothing that happened before this moment
 * (including between the boot load and the stream opening) arrives as an event.
 */
function streamOpened() {
  everOpen = true;
  retry = 0;
  st.conn = 'live';
  invalidate();
  resync();
}

function setConnecting() {
  if (everOpen || st.conn === 'paused') st.conn = 'connecting';
  invalidate();
}

/** The worker name: tabs share a worker only when their tokens match; the token itself never goes in the name. */
async function workerName() {
  if (groupName) return groupName;
  if (!token) return (groupName = 'agenthub-live');
  if (!globalThis.crypto?.subtle) return null; // not a secure context: no way to name the group without the token
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return (groupName = `agenthub-live:${[...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
}

function fallBack(reason) {
  if (mode === 'direct') return;
  console.warn(`agenthub: shared live stream unavailable (${reason}); this tab uses its own connection`);
  mode = 'direct';
  detachShared();
  connectDirect();
}

async function attachShared() {
  const seq = ++attachSeq;
  setConnecting();
  let name;
  try { name = await workerName(); } catch { name = null; }
  if (seq !== attachSeq || mode !== 'shared') return;
  if (!name) { fallBack('no crypto.subtle'); return; }
  let worker;
  try { worker = new SharedWorker(WORKER_URL, { name }); } catch (err) { fallBack(err?.message || 'SharedWorker failed'); return; }
  const port = worker.port;
  shared = { port };
  sharedEpoch = 0;
  worker.onerror = () => { if (shared?.port === port) fallBack('worker error'); };
  port.onmessage = (ev) => {
    if (shared?.port !== port) return;
    const m = ev.data || {};
    if (m.type === 'event') dispatch(m.event, m.data);
    else if (m.type === 'refused') fallBack(m.reason || 'refused');
    else if (m.type === 'status') {
      if (m.conn === 'live') {
        if (m.epoch !== sharedEpoch) { sharedEpoch = m.epoch; streamOpened(); }
      } else if (m.conn === 'down') { st.conn = 'down'; invalidate(); }
      else setConnecting();
    }
  };
  port.start();
  port.postMessage({ type: 'hello', token, events: Object.keys(LIVE_EVENTS) });
}

function detachShared() {
  attachSeq += 1;
  if (!shared) return;
  try { shared.port.postMessage({ type: 'bye' }); shared.port.close(); } catch { /* gone */ }
  shared = null;
}

function scheduleReconnect() {
  clearTimeout(retryTimer);
  const delay = Math.min(15000, 1000 * 2 ** retry);
  retry += 1;
  retryTimer = setTimeout(connectDirect, delay);
}

function closeDirect() {
  clearTimeout(retryTimer);
  try { es?.close(); } catch { /* already closed */ }
  es = null;
}

function connectDirect() {
  closeDirect();
  if (document.visibilityState === 'hidden') { st.conn = 'paused'; invalidate(); return; } // reconnects when shown
  setConnecting();
  let source;
  try {
    source = new EventSource(eventsUrl());
  } catch {
    st.conn = 'down';
    scheduleReconnect();
    return;
  }
  es = source;
  source.onopen = () => { if (es === source) streamOpened(); };
  source.onerror = () => {
    if (es !== source) return;
    if (source.readyState === EventSource.CLOSED) {
      st.conn = 'down';
      invalidate();
      scheduleReconnect();
    } else {
      setConnecting();
    }
  };
  for (const type of Object.keys(LIVE_EVENTS)) source.addEventListener(type, (ev) => { if (es === source) dispatch(type, ev.data); });
}

/** Start (or nudge) the live stream: attach to the shared worker, or open this tab's own EventSource. */
export function connectLive() {
  if (mode === 'direct') { connectDirect(); return; }
  if (shared) { shared.port.postMessage({ type: 'reconnect' }); return; }
  attachShared();
}

/** The page is going away (unload or the back/forward cache): give its connection back. */
export function releaseLive() {
  detachShared();
  closeDirect();
  st.conn = 'paused';
}

/** Hidden tabs keep a shared stream (it costs no extra connection) but drop their own EventSource. */
export function liveVisibilityChanged() {
  if (mode !== 'direct') { if (document.visibilityState === 'visible' && st.conn === 'down') connectLive(); return; }
  if (document.visibilityState === 'hidden') { closeDirect(); st.conn = 'paused'; invalidate(); }
  else if (!es || st.conn === 'down') connectDirect();
}
