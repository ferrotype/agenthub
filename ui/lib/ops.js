/**
 * Data access: state loading (debounced on SSE), per-session / per-run detail caches,
 * the live event stream with reconnect, and a helper that turns failures into toasts.
 */
import { api, enc, eventsUrl } from './api.js';
import { st, invalidate, toast, savePref, sessionById, setBusy } from './store.js';
import { arr, obj, oneLine, sessionTitle, toMs } from './format.js';

const CONVERSATIONAL = new Set(['user', 'assistant', 'partner', 'hub']);

// ------------------------------------------------------------------ state
export function normalizeState(raw) {
  const s = obj(raw);
  const hub = obj(s.hub);
  return {
    hub,
    sessions: arr(s.sessions).filter((x) => x && x.id),
    runs: arr(s.runs).filter((x) => x && x.id),
    flows: arr(s.flows).filter((x) => x && x.id),
    repos: arr(s.repos).filter((x) => x && x.root),
    digest: s.digest && typeof s.digest === 'object' && s.digest.text ? s.digest : null,
    alerts: arr(s.alerts).filter((x) => x && x.id),
    pairs: arr(s.pairs),
  };
}

let stateLoading = null;
let stateAgain = false;

async function doLoadState({ quiet }) {
  try {
    const next = normalizeState(await api('/api/state'));
    Object.assign(st, next);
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
  cur.loading = true;
  invalidate();
  try {
    cur.data = obj(await api(`/api/runs/${enc(id)}`));
    cur.error = null;
  } catch (err) {
    cur.error = err.message;
  } finally {
    cur.loading = false;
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

// ------------------------------------------------------------------ actions helper
/** Run an async action; failures become an error toast titled "<label> failed". */
export async function attempt(label, fn, { ok = null, busy = null } = {}) {
  if (busy) setBusy(busy, true);
  try {
    const value = await fn();
    if (ok) toast(typeof ok === 'function' ? ok(value) : ok, { kind: 'ok' });
    return { ok: true, value };
  } catch (err) {
    if (err?.name !== 'AbortError') toast(err?.message || String(err), { kind: 'error', title: `${label} failed` });
    return { ok: false, error: err };
  } finally {
    if (busy) setBusy(busy, false);
  }
}

// ------------------------------------------------------------------ live events
let es = null;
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

function onMessage(d) {
  const sessionId = d?.sessionId;
  const m = d?.message;
  if (!sessionId || !m) return;
  const det = st.details[sessionId]?.data;
  if (det && !det.messages.some((x) => x.id === m.id)) {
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

function onRun(run) {
  if (!run?.id) return;
  const { flow, ...summary } = run;
  upsert(st.runs, summary);
  const cur = st.runDetails[run.id];
  if (cur?.data) {
    if (Array.isArray(run.history)) cur.data = { ...cur.data, ...run, flow: flow || cur.data.flow };
    else refreshRunSoon(run.id);
  }
  for (const det of Object.values(st.details)) {
    if (det.data?.runFull?.id === run.id) det.data.runFull = { ...det.data.runFull, ...run, flow: flow || det.data.runFull.flow };
  }
  invalidate();
  refreshSoon();
}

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
}

function scheduleReconnect() {
  clearTimeout(retryTimer);
  const delay = Math.min(15000, 1000 * 2 ** retry);
  retry += 1;
  retryTimer = setTimeout(connectLive, delay);
}

export function connectLive() {
  clearTimeout(retryTimer);
  try { es?.close(); } catch { /* already closed */ }
  st.conn = everOpen ? 'connecting' : st.conn;
  invalidate();
  let source;
  try {
    source = new EventSource(eventsUrl());
  } catch {
    st.conn = 'down';
    scheduleReconnect();
    return;
  }
  es = source;
  source.onopen = () => {
    const reopened = everOpen;
    everOpen = true;
    retry = 0;
    st.conn = 'live';
    invalidate();
    if (reopened || !st.booted || st.loadError) resync();
  };
  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED) {
      st.conn = 'down';
      invalidate();
      scheduleReconnect();
    } else {
      st.conn = 'connecting';
      invalidate();
    }
  };
  const on = (type, fn) => source.addEventListener(type, (ev) => {
    let data = null;
    try { data = ev.data ? JSON.parse(ev.data) : null; } catch { return; }
    try { fn(data); } catch (err) { console.error(`event ${type} failed`, err); }
  });
  on('session', onSession);
  on('message', onMessage);
  on('run', onRun);
  on('repo', onRepo);
  on('digest', onDigest);
  on('alert', onAlert);
  on('log', onLog);
  on('state', () => refreshSoon());
  on('pair', () => refreshSoon());
}
