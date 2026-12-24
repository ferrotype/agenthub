/**
 * Global state, render scheduling, preferences and toasts.
 * Views read `st`; anything that changes it calls invalidate() to schedule one re-render.
 */
import { selectTask, fallbackTitle } from './task.js';

const PREFIX = 'agenthub.';

export function loadPref(key, fallback) {
  try {
    const v = localStorage.getItem(PREFIX + key);
    return v == null ? fallback : JSON.parse(v);
  } catch { return fallback; }
}

export function savePref(key, value) {
  try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

function loadTheme() {
  try {
    const t = localStorage.getItem(`${PREFIX}theme`);
    return t === 'light' || t === 'dark' ? t : null;
  } catch { return null; }
}

export function saveTheme(t) {
  try { if (t) localStorage.setItem(`${PREFIX}theme`, t); else localStorage.removeItem(`${PREFIX}theme`); } catch { /* storage unavailable */ }
}

const savedSessions = loadPref('sessionsFilter', {});
export const GROUP_KEYS = ['project', 'repo', 'folder', 'topic', 'run', 'agent', 'model', 'status'];
const groupPref = (v) => (GROUP_KEYS.includes(v) ? v : '');

export const st = {
  booted: false,
  loadError: null,
  conn: 'connecting', // live | connecting | down | paused (own stream released while hidden or unloading)
  route: { view: 'overview', id: null },
  hub: {},
  sessions: [],
  runs: [],
  agents: [],
  flows: [],
  repos: [],
  digest: null,
  alerts: [],
  pairs: [],
  collaborations: [], // assignments between two sessions: open ones, and those released in the last day (lib/collab.js)
  llm: null,
  log: [],
  logSeq: 0,
  details: {}, // sessionId -> { data, loading, error }
  runDetails: {}, // runId -> { data, loading, error }
  transcript: null, // { id, limit, loading, data, error }
  providers: null, // launch providers from /api/launch/providers (null until loaded)
  models: null, // launch model choices from /api/launch/models (null until loaded)
  full: {}, // messageId -> { loading, data, error }: whole archived messages (tool input/result) fetched on demand
  taskSums: {}, // runId -> newest task-summary state seen from any source (ops.reconcileTaskSummary)
  titles: {}, // runId -> the highest title revision seen from any source (ops.reconcileRunTitle)
  runArchive: {}, // runId -> { tab, messages: Page, transcript: Page, open: {} }; Page = { items, hasMore, loading, error, total, sessions }
  unread: loadPref('unread', {}),
  review: { git: {}, patches: {}, sources: {}, live: {} }, // the review workspace's caches (ui/lib/review.js): Git change lists, patches by page, source excerpts, live reads
  ui: {
    theme: loadTheme(),
    board: { filter: 'all' },
    overview: { showAcked: false },
    notify: loadPref('notify', false) === true, // desktop notifications when something needs you and the tab is in the background
    sessions: {
      agent: savedSessions.agent || 'all',
      status: savedSessions.status || 'all',
      project: savedSessions.project || 'all',
      showEnded: !!savedSessions.showEnded,
      sort: savedSessions.sort === 'asc' ? 'asc' : 'desc',
      // Ordered grouping: group, then by, then by (each '' = none), and which groups are collapsed.
      group: [groupPref(savedSessions.group?.[0]), groupPref(savedSessions.group?.[1]), groupPref(savedSessions.group?.[2])],
      collapsed: loadPref('sessionsCollapsed', {}),
      q: '',
    },
    rail: { collapsed: loadPref('railCollapsed', null) }, // null: follow the window width
    // Tool calls and events: one setting for the conversation timeline and the run archive.
    usageOpen: Object.fromEntries(['session', 'run', 'hub'].map((k) => [k, loadPref('usageDetails', {})?.[k] === true])), // usage panels with Details open, per kind (views/usage.js)
    conv: { q: '', sumOpen: loadPref('summaryOpen', true) !== false, showTools: !!loadPref('showTools', false), showEvents: !!loadPref('showEvents', false), drafts: {}, expanded: {}, groups: {}, tools: {}, lastSend: {}, freshAfter: {}, last: loadPref('lastConversation', null) },
    flows: { q: '', allPrompts: false }, // the list filter, and every step's prompt shown at once
    // compose: runId -> { role, text } so a draft never follows you to another run.
    // listHidden: the runs list collapsed by hand on a wide window (saved; separate from the sidebar).
    // narrowOpen: on a narrow window the list starts collapsed and opens only when asked (not saved).
    // expanded: runId -> its agents shown under it in the list (saved). roleOpen: `${runId}:${role}` -> launch details open.
    // taskPlain: runId -> the original task shown as plain text instead of rendered markdown.
    runs: { filter: 'all', q: '', tab: loadPref('runTab', 'messages'), compose: {}, advanceTo: '', swapA: '', swapB: '', open: {}, listHidden: loadPref('runsListHidden', false) === true, narrowOpen: false, expanded: loadPref('runsExpanded', {}), roleOpen: {}, taskPlain: {}, taskAsked: {}, waive: {}, titleDraft: {}, titleEdit: {}, showUnvisited: false, reviewOpen: {}, reviewList: {} }, // reviewOpen: runId -> a finished review  opened in the read-only review workspace; reviewList: runId -> the runs list asked back while that run shows a review // titleDraft / titleEdit: runId -> the title being typed, and { rev, error } while the header editor is open
    help: {}, // help text toggled open by its "?" button (keyboard and touch; the title is only a hover extra)
    log: { q: '', errorsOnly: false, follow: true },
    ask: { q: '', pending: false, history: [] },
    dialog: null,
    palette: null,
    toasts: [],
    busy: {},
    focus: null,
  },
};

// ------------------------------------------------------------------ render scheduling
let renderer = null;
let scheduled = false;
let lastRender = 0;

export function setRenderer(fn) { renderer = fn; }

// A hidden tab draws no frames, so its render waits until the tab is shown again. What still has to
// happen there (the tab's title, a notification) is this task, run shortly after the state changes.
let background = null;
let backgroundTimer = null;
export function setBackgroundTask(fn) { background = fn; }

export function invalidate() {
  if (background && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    clearTimeout(backgroundTimer);
    backgroundTimer = setTimeout(() => { try { background(); } catch (err) { console.error('background task failed', err); } }, 250);
  }
  if (scheduled) return;
  scheduled = true;
  const wait = Math.max(0, 50 - (performance.now() - lastRender));
  setTimeout(() => {
    requestAnimationFrame(() => {
      scheduled = false;
      lastRender = performance.now();
      try { renderer?.(); } catch (err) { console.error('render failed', err); }
    });
  }, wait);
}

// ------------------------------------------------------------------ path binding (data-bind)
export function setPath(target, path, value, key) {
  const parts = path.split('.');
  let o = target;
  for (let i = 0; i < parts.length - 1; i++) {
    if (o[parts[i]] == null || typeof o[parts[i]] !== 'object') o[parts[i]] = {};
    o = o[parts[i]];
  }
  const last = parts[parts.length - 1];
  if (key != null) {
    if (o[last] == null || typeof o[last] !== 'object') o[last] = {};
    o[last][key] = value;
  } else {
    o[last] = value;
  }
}

// ------------------------------------------------------------------ toasts
let toastSeq = 0;

export function dismissToast(id) {
  const before = st.ui.toasts.length;
  st.ui.toasts = st.ui.toasts.filter((t) => t.id !== id);
  if (st.ui.toasts.length !== before) invalidate();
}

/** kind: info | ok | error | attn. `href` adds an "Open" link. */
export function toast(text, { kind = 'info', title = null, href = null, ttl } = {}) {
  const id = ++toastSeq;
  st.ui.toasts.push({ id, text: String(text ?? ''), kind, title, href });
  while (st.ui.toasts.length > 4) st.ui.toasts.shift();
  setTimeout(() => dismissToast(id), ttl ?? (kind === 'error' ? 9000 : kind === 'attn' ? 8000 : 4500));
  invalidate();
  return id;
}

// ------------------------------------------------------------------ selectors
export const sessionById = (id) => st.sessions.find((s) => s.id === id) || null;
export const flowById = (id) => st.flows.find((f) => f.id === id) || null;
export const runById = (id) => st.runDetails[id]?.data || st.runs.find((r) => r.id === id) || null;

/** Flow definition for a run: its own snapshot, then the cached detail's snapshot, then the current definition. */
export function flowForRun(run) {
  if (!run) return null;
  return run.flow || st.runDetails[run.id]?.data?.flow || flowById(run.flowId);
}

/** A run's title: the hub's (generated, named by hand, or its fallback); the same fallback computed here when a hub sends none. */
export function runTitle(run) {
  const text = run?.title?.text;
  if (typeof text === 'string' && text) return text;
  const t = selectTask(run?.params);
  return fallbackTitle({ task: t && !t.empty ? t.text : '', flowName: flowForRun(run)?.name || run?.flowId, id: run?.id });
}

export function setBusy(key, on) {
  if (on) st.ui.busy[key] = true;
  else delete st.ui.busy[key];
  invalidate();
}

export const isBusy = (key) => !!st.ui.busy[key];
