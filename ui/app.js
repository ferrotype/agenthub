/**
 * agenthub web UI entry point: shell (rail + top bar), hash routing, event delegation,
 * keyboard shortcuts, theme, and the render loop (morphing the DOM from state).
 */
import { html, raw, cls } from './lib/html.js';
import { morph, markRendered } from './lib/morph.js';
import { reviewKeydown, reviewAfterRender } from './views/review-workspace.js';
import { noteDraftEditByPath } from './lib/review.js';
import { icon } from './lib/icons.js';
import * as F from './lib/format.js';
import { st, invalidate, setRenderer, setBackgroundTask, setPath, savePref, saveTheme, dismissToast, runById, toast } from './lib/store.js';
import { token } from './lib/api.js';
import { loadState, loadLog, loadLlm, loadSession, loadRun, loadRunArchive, ensureTaskSummary, connectLive, releaseLive, liveVisibilityChanged, clearUnread, isOpenConversation } from './lib/ops.js';
import { visibleViews, parseRoute, navView } from './views/nav.js';
import { lamp } from './views/components.js';
import { renderOverview, overviewActions, attentionItems } from './views/overview.js';
import { renderSessions, sessionsActions, persistSessionFilters } from './views/sessions.js';
import { renderConversations, conversationsActions, transcriptDrawer } from './views/conversations.js';
import { collaborationsActions, collaborationsAfterRender } from './views/collaborations.js';
import { renderFlows, flowsActions } from './views/flows.js';
import { renderRuns, runsActions, filteredRuns, isActiveRun, runTabsKey, runPicked, runsListToggle } from './views/runs.js';
import { toolActions } from './views/tools.js';
import { usageActions } from './views/usage.js';
import { renderRepos, reposActions } from './views/repos.js';
import { renderActivity, activityActions } from './views/activity.js';
import { renderBoard, boardActions, boardRoute } from './views/board.js';
import { renderDialog, dialogActions, confirmHandlers, requestCloseDialog, syncEditorGutter } from './views/dialogs.js';
import { renderPalette, paletteActions, openPalette, closePalette, movePalette, runPaletteItem, setPaletteRunner } from './views/palette.js';

const root = document.getElementById('app');

// ------------------------------------------------------------------ theme
const media = window.matchMedia('(prefers-color-scheme: light)');
const effectiveTheme = () => st.ui.theme || (media.matches ? 'light' : 'dark');
function applyTheme() {
  if (st.ui.theme) document.documentElement.dataset.theme = st.ui.theme;
  else delete document.documentElement.dataset.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', effectiveTheme() === 'light' ? '#eef1f5' : '#11161d');
}
media.addEventListener?.('change', () => { applyTheme(); invalidate(); });

// ------------------------------------------------------------------ actions
const ACTIONS = {
  ...overviewActions,
  ...sessionsActions,
  ...conversationsActions,
  ...collaborationsActions,
  ...flowsActions,
  ...runsActions,
  ...toolActions,
  ...usageActions,
  ...reposActions,
  ...activityActions,
  ...boardActions,
  ...dialogActions,
  ...paletteActions,
  'open-session': (el) => { location.hash = `#/conversations/${encodeURIComponent(el.dataset.id)}`; },
  'toggle-theme': () => {
    st.ui.theme = effectiveTheme() === 'dark' ? 'light' : 'dark';
    saveTheme(st.ui.theme);
    applyTheme();
    invalidate();
  },
  'copy-text': async (el) => {
    try {
      await navigator.clipboard.writeText(el.dataset.text);
      toast(`Copied ${el.dataset.text}`, { kind: 'ok' });
    } catch (err) {
      toast(err.message || String(err), { kind: 'error', title: "Couldn't copy" });
    }
  },
  'toast-close': (el) => dismissToast(Number(el.dataset.id)),
  'rail-toggle': () => toggleRail(),
  'rail-scrim': () => { st.ui.rail.peek = false; invalidate(); },
  retry: () => { loadState(); loadLog(); connectLive(); },
};
Object.assign(confirmHandlers, ACTIONS);
setPaletteRunner((name) => ACTIONS[name]?.(document.body, new Event('click')));

// ------------------------------------------------------------------ shell
const TITLES = { overview: 'Overview', sessions: 'Sessions', conversations: 'Conversations', flows: 'Flows', runs: 'Runs', repos: 'Repos', activity: 'Activity', board: 'Boards' };

// ------------------------------------------------------------------ rail (sidebar)
// Collapsed = icons only. Your choice is saved; until you make one it follows the window width.
// On a narrow window the expanded rail opens over the page and closes again when you navigate.
const mqMedium = window.matchMedia('(max-width: 1180px)');
const mqNarrow = window.matchMedia('(max-width: 700px)');
const mqOneColumn = window.matchMedia('(max-width: 960px)'); // the Flows page shows its list or one flow, not both
for (const mq of [mqMedium, mqNarrow, mqOneColumn]) mq.addEventListener?.('change', () => { st.ui.rail.peek = false; invalidate(); });
function railMini() {
  if (mqNarrow.matches) return !st.ui.rail.peek;
  return st.ui.rail.collapsed ?? mqMedium.matches;
}
function toggleRail() {
  if (mqNarrow.matches) st.ui.rail.peek = !st.ui.rail.peek;
  else { st.ui.rail.collapsed = !railMini(); savePref('railCollapsed', st.ui.rail.collapsed); }
  invalidate();
}

function brandMark() {
  return raw('<svg class="brand-mark" width="26" height="26" viewBox="0 0 26 26" aria-hidden="true"><path class="bm-line" d="M5 18.5C5 9 21 9 21 18.5"/><path class="bm-line" d="M3 18.5h20"/><circle class="bm-claude" cx="5" cy="18.5" r="3"/><rect class="bm-codex" x="18.6" y="16.1" width="4.8" height="4.8" rx=".8" transform="rotate(45 21 18.5)"/><circle class="bm-hub" cx="13" cy="18.5" r="3.4"/></svg>');
}

function navBadge(id) {
  if (id === 'overview') { const n = attentionItems().length; return n ? html`<span class="nav-badge nav-badge-hot" title="${F.plural(n, 'item')} need you">${n}</span>` : ''; }
  if (id === 'sessions') { const n = st.sessions.filter(F.isLive).length; return n ? html`<span class="nav-badge">${n}</span>` : ''; }
  if (id === 'conversations') { const n = Object.values(st.unread).reduce((a, b) => a + b, 0); return n ? html`<span class="nav-badge nav-badge-unread" title="${F.plural(n, 'unread message')}">${n > 99 ? '99+' : n}</span>` : ''; }
  if (id === 'runs') { const n = st.runs.filter(isActiveRun).length; return n ? html`<span class="nav-badge nav-badge-live" title="${F.plural(n, 'active run')}">${n}</span>` : ''; }
  if (id === 'repos') { const n = st.repos.length; return n ? html`<span class="nav-badge">${n}</span>` : ''; }
  return '';
}

function rail() {
  const cur = navView(st.route);
  const mini = railMini();
  return html`<nav class="rail" aria-label="Main" id="rail">
    <div class="rail-top">
      <a class="brand" href="#/overview" aria-label="agent hub overview" title="agent hub">${brandMark()}<span class="brand-name">agent hub</span></a>
      <button type="button" class="btn btn-ghost btn-icon btn-sm rail-toggle" data-act="rail-toggle" aria-expanded="${mini ? 'false' : 'true'}" aria-controls="rail-nav" aria-label="${mini ? 'Expand sidebar' : 'Collapse sidebar'}" title="${`${mini ? 'Expand' : 'Collapse'} sidebar ([)`}">${icon('sidebar', 16)}</button>
    </div>
    <ul class="nav" id="rail-nav">${visibleViews(st.hub.features).map((v, i) => html`<li><a class="${cls('nav-item', cur === v.id && 'is-on')}" href="${v.href}"${cur === v.id ? raw(' aria-current="page"') : ''} title="${`${v.label} (${i + 1})`}" aria-label="${v.label}" aria-keyshortcuts="${String(i + 1)}">${icon(v.icon, 18)}<span class="nav-label">${v.label}</span>${navBadge(v.id)}<kbd class="nav-kbd">${i + 1}</kbd></a></li>`)}</ul>
    <div class="rail-foot">
      <button type="button" class="btn btn-primary rail-spawn" data-act="open-spawn" title="Spawn an agent" aria-label="Spawn agent">${icon('terminal')}<span>Spawn agent</span></button>
      <p class="rail-meta mono" title="${st.hub.home || ''}">${st.hub.version ? `hub ${st.hub.version}` : 'hub'}</p>
    </div>
  </nav>`;
}

function connBadge() {
  const c = st.conn;
  const label = c === 'live' ? 'Live' : c === 'down' ? 'Offline' : c === 'paused' ? 'Paused' : 'Reconnecting';
  const title = c === 'live' ? 'Receiving live events from the hub' : c === 'down' ? 'The live event stream is down; retrying with backoff' : c === 'paused' ? 'Live updates pause while this tab is hidden and resync when it is shown' : 'Connecting to the live event stream…';
  return html`<span class="${cls('conn', `conn-${c}`)}" title="${title}" role="status">${lamp(c === 'live' ? 'working' : c === 'down' ? 'attention' : 'waiting')}<span>${label}</span></span>`;
}

function topbar() {
  const live = st.sessions.filter(F.isLive).length;
  const running = st.runs.filter(isActiveRun).length;
  const attn = attentionItems().length;
  const dark = effectiveTheme() === 'dark';
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  // On the Flows page the run action starts the flow on screen, and says so. (A narrow window at #/flows shows only the list.)
  const selectedFlow = st.route.view === 'flows' ? st.flows.find((f) => f.id === st.route.id) || (!st.route.id && !mqOneColumn.matches ? F.sortFlows(st.flows)[0] : null) : null;
  const startLabel = selectedFlow ? 'Start this flow' : 'Start a run';
  return html`<header class="topbar">
    ${st.route.view === 'runs' ? runsListToggle() : ''}
    <h1 class="topbar-title">${TITLES[st.route.view] || 'agent hub'}</h1>
    <div class="topbar-stats">
      ${connBadge()}
      <a class="stat" href="#/sessions" title="Live sessions"><strong>${live}</strong> live</a>
      <a class="stat" href="#/runs" title="Runs starting or running"><strong>${running}</strong> active ${running === 1 ? 'run' : 'runs'}</a>
      <a class="${cls('stat', attn > 0 && 'stat-hot')}" href="#/overview" title="Unacknowledged alerts and sessions that need you"><strong>${attn}</strong> ${attn === 1 ? 'needs' : 'need'} you</a>
    </div>
    <div class="topbar-actions">
      ${st.route.view === 'flows' ? html`<button type="button" class="btn btn-sm btn-ghost" data-key="topbar-flow-new" data-act="flow-new" aria-label="New flow" title="New flow">${icon('plus')}<span class="hide-narrow">New flow</span></button>` : ''}
      ${st.flows.length ? html`<button type="button" class="btn btn-sm btn-primary" data-key="topbar-open-start-run" data-act="open-start-run" data-flow="${selectedFlow?.id || ''}" aria-label="${startLabel}" title="${selectedFlow ? `Start a run of ${selectedFlow.name || selectedFlow.id}` : 'Start a run'}">${icon('play')}<span class="hide-narrow">${startLabel}</span></button>` : ''}
      <button type="button" class="btn btn-sm" data-key="topbar-open-send-to" data-act="open-send-to" aria-label="Send to…" title="Send a message to any live session">${icon('send')}<span class="hide-narrow">Send to…</span></button>
      <button type="button" class="btn btn-sm search-btn" data-key="topbar-open-palette" data-act="open-palette" aria-label="Jump to…" title="Jump to…" aria-keyshortcuts="${mac ? 'Meta+K' : 'Control+K'}">${icon('search')}<span class="hide-narrow">Jump to…</span><kbd>${mac ? '⌘K' : 'Ctrl K'}</kbd></button>
      <button type="button" class="btn btn-ghost btn-icon btn-sm" data-key="topbar-toggle-theme" data-act="toggle-theme" aria-label="${dark ? 'Switch to light theme' : 'Switch to dark theme'}" title="${dark ? 'Light theme' : 'Dark theme'}">${icon(dark ? 'sun' : 'moon')}</button>
    </div>
  </header>`;
}

function unreachable() {
  const auth = st.loadErrorStatus === 401;
  return html`<div class="view-pad"><div class="fatal">
    <p class="fatal-title">${auth ? (token ? 'The hub rejected this token.' : 'This hub needs a token.') : `Can't reach the hub at ${location.host}.`}</p>
    <p class="fatal-body">${auth ? html`The hub was started with <code class="mono">AGENT_HUB_TOKEN</code>. Open this page as <code class="mono">${location.origin}/?token=…</code> with that value.` : st.loadError}</p>
    ${auth ? '' : html`<p class="fatal-body">Start it with <code class="mono">node server/core/hub.mjs</code>. This page keeps retrying on its own.</p>`}
    <button type="button" class="btn btn-primary" data-act="retry">${icon('refresh')}<span>Try again</span></button>
  </div></div>`;
}

function viewContent() {
  if (!st.booted && st.loadError) return unreachable();
  switch (st.route.view) {
    case 'sessions': return renderSessions();
    case 'conversations': return renderConversations();
    case 'flows': return renderFlows();
    case 'runs': return renderRuns();
    case 'repos': return renderRepos();
    case 'activity': return renderActivity();
    case 'board': return renderBoard();
    default: return renderOverview();
  }
}

function toasts() {
  const ic = { ok: 'check', error: 'alert', attn: 'alert', info: 'info' };
  return html`<div class="toasts" aria-live="polite">${st.ui.toasts.map((t) => html`<div class="${cls('toast', `toast-${t.kind}`)}" data-key="${`t${t.id}`}" role="${t.kind === 'error' ? 'alert' : 'status'}">
    <span class="toast-ic">${icon(ic[t.kind] || 'info', 16)}</span>
    <div class="toast-body">${t.title ? html`<p class="toast-title">${t.title}</p>` : ''}<p class="toast-text">${t.text}</p></div>
    ${t.href ? html`<a class="toast-link" href="${t.href}">Open</a>` : ''}
    <button type="button" class="btn btn-ghost btn-icon btn-sm" data-act="toast-close" data-id="${t.id}" aria-label="Dismiss">${icon('x', 14)}</button>
  </div>`)}</div>`;
}

function shell() {
  const v = navView(st.route);
  const mini = railMini();
  const overlay = mqNarrow.matches && !mini;
  return html`<div class="${cls('app', mini && 'rail-mini', overlay && 'rail-overlay')}">
    ${rail()}
    ${overlay ? html`<div class="rail-scrim" data-act="rail-scrim" aria-hidden="true"></div>` : ''}
    <div class="main">
      ${topbar()}
      ${st.booted && st.loadError ? html`<div class="banner banner-error" role="alert">${icon('alert', 16)}<span>Lost contact with the hub: ${st.loadError}</span><span class="grow"></span><button type="button" class="btn btn-sm" data-act="retry">Retry now</button></div>` : ''}
      <main class="${cls('view', `view-${v}`)}" id="view">${viewContent()}</main>
    </div>
  </div>
  ${st.route.view === 'conversations' ? transcriptDrawer() : ''}
  ${renderDialog()}
  ${renderPalette()}
  ${toasts()}`;
}

// ------------------------------------------------------------------ render
const scroll = { timeline: { sid: null, stick: true }, log: true };

function render() {
  morph(root, shell());
  afterRender();
  signalAttention();
}

// ------------------------------------------------------------------ what the tab says when you are not looking at it
const seenAttention = new Set();
let attentionPrimed = false;

/**
 * The tab's title starts with how many things need you. A hidden tab that was asked to (Overview,
 * "Notify me") also shows a desktop notification for what is new since the page loaded.
 */
function signalAttention() {
  const items = attentionItems();
  const title = `${items.length ? `(${items.length}) ` : ''}${TITLES[st.route.view] || 'agent hub'} · agent hub`;
  if (document.title !== title) document.title = title;
  if (!st.booted) return;
  const fresh = attentionPrimed ? items.filter((a) => !seenAttention.has(a.id)) : []; // what already waited when the page loaded is not news
  attentionPrimed = true;
  for (const a of items) seenAttention.add(a.id);
  if (!fresh.length || document.visibilityState !== 'hidden' || !st.ui.notify) return;
  if (typeof Notification !== 'function' || Notification.permission !== 'granted') return;
  const one = fresh.length === 1 ? fresh[0] : null;
  try {
    const n = new Notification(one ? one.title || 'Something needs you' : `${fresh.length} things need you`, { body: one ? F.clip(F.oneLine(one.detail || ''), 180) : fresh.map((a) => a.title).filter(Boolean).slice(0, 4).join('\n'), tag: one ? `agenthub:${one.id}` : 'agenthub:many' });
    n.onclick = () => {
      window.focus();
      location.hash = !one ? '#/overview' : one.runId ? `#/runs/${encodeURIComponent(one.runId)}` : one.sessionId ? `#/conversations/${encodeURIComponent(one.sessionId)}` : '#/overview';
      n.close();
    };
  } catch { /* the browser refused; the title still says it */ }
}

function afterRender() {
  // focus requests (dialogs, palette, drawer)
  if (st.ui.focus) {
    const el = document.querySelector(st.ui.focus);
    st.ui.focus = null;
    if (el) {
      try {
        el.focus({ preventScroll: false });
        if (el.select && el.matches('input[type="text"], input:not([type])')) el.select();
        if (el.matches('[role="tab"]')) el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); // a tab scrolled out of a narrow tab bar
      } catch { /* not focusable */ }
    }
  }
  // conversation timeline sticks to the bottom unless the reader scrolled up
  const tl = document.getElementById('timeline');
  if (tl) {
    const sid = tl.dataset.session;
    if (scroll.timeline.sid !== sid) { scroll.timeline = { sid, stick: true }; }
    if (scroll.timeline.stick) tl.scrollTop = tl.scrollHeight;
  }
  const log = document.getElementById('hub-log');
  if (log && st.ui.log.follow) log.scrollTop = log.scrollHeight;
  const on = document.querySelector('.pal-item.is-on');
  if (on) on.scrollIntoView({ block: 'nearest' });
  syncEditorGutter(); // the flow editor's line numbers follow its text
  collaborationsAfterRender(); // an exchange just opened: its messages come into view
  reviewAfterRender(); // the review workspace: scroll to a finding, load patches that came into view, the rail's grip
  ensureRouteData();
}

/** Idempotent: make sure the data the current route shows is loading or loaded. */
function ensureRouteData() {
  const r = st.route;
  if (r.view === 'conversations' && r.id && !st.details[r.id]) loadSession(r.id).then(() => setFreshBaseline(r.id));
  if (r.view === 'runs') {
    const id = r.id || filteredRuns()[0]?.id;
    if (id && !st.runDetails[id]) loadRun(id);
    if (id && !st.runArchive[id]) loadRunArchive(id, 'messages');
    if (id) ensureTaskSummary(runById(id)); // an opened run asks for its task summary once; nothing else does
  }
}

function setFreshBaseline(id) {
  if (st.ui.conv.freshAfter[id] !== undefined) return;
  const msgs = st.details[id]?.data?.messages || [];
  st.ui.conv.freshAfter[id] = msgs.reduce((m, x) => (typeof x.id === 'number' && x.id > m ? x.id : m), 0);
}

document.addEventListener('scroll', (e) => {
  const t = e.target;
  if (t && t.id === 'timeline') scroll.timeline.stick = t.scrollHeight - t.scrollTop - t.clientHeight < 48;
  if (t && t.id === 'flow-json') syncEditorGutter();
}, true);

// ------------------------------------------------------------------ routing
function onRoute() {
  const prev = st.route;
  const r = parseRoute(location.hash);
  st.route = r;
  st.ui.rail.peek = false; // a narrow window's open rail closes once you pick a view
  if (r.view === 'conversations') {
    if (!r.id) {
      const last = st.ui.conv.last && st.sessions.some((s) => s.id === st.ui.conv.last) ? st.ui.conv.last : null;
      const pick = last || F.sortSessions(st.sessions.filter(F.isLive))[0]?.id || null;
      if (pick) { location.replace(`#/conversations/${encodeURIComponent(pick)}`); return; }
    } else {
      st.ui.conv.last = r.id;
      savePref('lastConversation', r.id);
      clearUnread(r.id);
      if (prev.view !== 'conversations' || prev.id !== r.id) {
        delete st.ui.conv.freshAfter[r.id];
        loadSession(r.id).then(() => setFreshBaseline(r.id));
        if (st.transcript && st.transcript.id !== r.id) st.transcript = null;
      }
    }
  } else if (st.transcript) {
    st.transcript = null;
  }
  if (r.view === 'runs' && r.id && (prev.view !== 'runs' || prev.id !== r.id)) { loadRun(r.id); runPicked(); }
  if (r.view === 'activity' && prev.view !== 'activity') loadLlm();
  if (r.view === 'board') boardRoute({ entered: prev.view !== 'board' });
  if (navView(prev) !== navView(r) || prev.id !== r.id) document.querySelector(r.view === 'conversations' ? '.conv-main' : '#view')?.scrollTo?.(0, 0); // on a small window a conversation scrolls in its column
  invalidate();
}

// ------------------------------------------------------------------ events
function runAction(name, el, ev) {
  const fn = ACTIONS[name];
  if (!fn) return;
  try {
    const out = fn(el, ev);
    if (out && typeof out.catch === 'function') out.catch((err) => console.error(`action ${name} failed`, err));
  } catch (err) {
    console.error(`action ${name} failed`, err);
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest?.('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (act === 'open-session') {
    const inner = e.target.closest('a, button, input, select, textarea, label, summary');
    if (inner && inner !== el && el.contains(inner)) return;
  }
  if (el.tagName === 'A' || el.tagName === 'SUMMARY') e.preventDefault();
  runAction(act, el, e);
});

document.addEventListener('submit', (e) => {
  const form = e.target.closest?.('form[data-submit]');
  if (!form) return;
  e.preventDefault();
  runAction(form.dataset.submit, form, e);
});

function onBind(e) {
  const el = e.target;
  if (!el?.matches?.('[data-bind]')) return;
  const textual = el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['checkbox', 'radio'].includes(el.type));
  if (e.type === 'change' && textual && el.type !== 'number') return;
  let v;
  if (el.type === 'checkbox') v = el.checked;
  else if (el.type === 'radio') { if (!el.checked) return; v = el.value; }
  else if (el.type === 'number') v = el.value === '' ? '' : Number(el.value);
  else v = el.value;
  setPath(st, el.dataset.bind, v, el.dataset.bindKey ?? null);
  markRendered(el);
  if (el.dataset.bind.startsWith('ui.runs.gate.')) noteDraftEditByPath(el.dataset.bind); // an owner's review edit is saved on the hub
  if (el.dataset.persist === 'sessions') persistSessionFilters();
  if (el.dataset.persist === 'showTools') savePref('showTools', !!st.ui.conv.showTools);
  if (el.dataset.persist === 'showEvents') savePref('showEvents', !!st.ui.conv.showEvents);
  if (el.hasAttribute('data-palette-input') && st.ui.palette) st.ui.palette.idx = 0;
  if (el.hasAttribute('data-rerender')) invalidate();
}
document.addEventListener('input', onBind);
document.addEventListener('change', onBind);

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

document.addEventListener('keydown', (e) => {
  const k = e.key;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && (k === 'k' || k === 'K')) {
    e.preventDefault();
    if (st.ui.palette) closePalette(); else if (!st.ui.dialog) openPalette();
    return;
  }
  if (k === 'Escape') {
    if (st.ui.palette) { e.preventDefault(); closePalette(); return; }
    if (st.ui.dialog) { e.preventDefault(); requestCloseDialog('escape'); return; }
    const esc = e.target.closest?.('[data-escape]'); // an inline editor: Escape runs its cancel action
    if (esc) { e.preventDefault(); runAction(esc.dataset.escape, esc, e); return; }
    if (st.transcript && st.route.view === 'conversations') { e.preventDefault(); st.transcript = null; invalidate(); return; }
    return;
  }
  if (st.ui.palette) {
    if (k === 'ArrowDown' || (k === 'Tab' && !e.shiftKey)) { e.preventDefault(); movePalette(1); }
    else if (k === 'ArrowUp' || (k === 'Tab' && e.shiftKey)) { e.preventDefault(); movePalette(-1); }
    else if (k === 'Enter') { e.preventDefault(); runPaletteItem(st.ui.palette.idx); }
    return;
  }
  // Cmd/Ctrl+Enter submits the form around a textarea marked data-enter-submit
  if (k === 'Enter' && mod && e.target.matches?.('[data-enter-submit]')) {
    e.preventDefault();
    e.target.form?.requestSubmit();
    return;
  }
  if (k === 'Tab') {
    const box = st.ui.dialog ? document.querySelector('.dlg') : st.transcript && st.route.view === 'conversations' ? document.querySelector('.drawer') : null;
    if (!box) return;
    const list = [...box.querySelectorAll(FOCUSABLE)].filter((x) => x.offsetParent !== null || x.getClientRects().length);
    if (!list.length) return;
    const first = list[0];
    const last = list[list.length - 1];
    if (!box.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    return;
  }
  if (st.ui.dialog) return;
  if (reviewKeydown(e)) return;
  if (runTabsKey(e)) return;
  // Enter / Space on focusable rows and cards that act like links
  if ((k === 'Enter' || k === ' ') && e.target.matches?.('[data-act][tabindex]') && !/^(A|BUTTON|INPUT|TEXTAREA|SELECT|SUMMARY)$/.test(e.target.tagName)) {
    e.preventDefault();
    runAction(e.target.dataset.act, e.target, e);
    return;
  }
  const typing = e.target.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
  if (typing || mod || e.altKey) return;
  const view = /^[1-9]$/.test(k) ? visibleViews(st.hub.features)[Number(k) - 1] : null;
  if (view) {
    e.preventDefault();
    location.hash = view.href;
    return;
  }
  if (k === '[') { e.preventDefault(); toggleRail(); return; }
  if (k === '/') {
    const s = document.querySelector('#view [data-search]');
    if (s) { e.preventDefault(); s.focus(); s.select?.(); }
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (st.route.view === 'conversations' && st.route.id && isOpenConversation(st.route.id)) clearUnread(st.route.id);
  invalidate();
});
document.addEventListener('visibilitychange', liveVisibilityChanged);
// Give the live connection back when the page goes away (unload or bfcache); a restored page reconnects and resyncs.
window.addEventListener('pagehide', releaseLive);
window.addEventListener('pageshow', (e) => { if (e.persisted) connectLive(); });

window.addEventListener('hashchange', onRoute);

// relative times ("12s ago") stay fresh
setInterval(() => { if (document.visibilityState === 'visible') invalidate(); }, 5000);

// ------------------------------------------------------------------ boot
applyTheme();
setRenderer(render);
setBackgroundTask(signalAttention);
st.route = parseRoute(location.hash);
if (!location.hash) history.replaceState(null, '', `${location.pathname}${location.search}#/overview`);
render();
onRoute();
loadState().then(() => {
  if ((st.route.view === 'conversations' && !st.route.id) || st.route.view === 'board') onRoute();
  invalidate();
});
loadLog();
connectLive();

// Update elapsed check time locally between SSE events, without rebuilding the page.
setInterval(() => {
  if (document.visibilityState !== 'visible') return;
  for (const el of document.querySelectorAll('[data-check-start]')) {
    const seconds = Math.max(0, Math.floor((Date.now() - Number(el.dataset.checkStart)) / 1000));
    el.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  }
}, 1000);
