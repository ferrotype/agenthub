/** Overview: digest, what needs you, running flows, live session board. */
import { html, raw, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { md } from '../lib/md.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById, flowForRun, runTitle, savePref, toast } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { attempt, refreshSoon } from '../lib/ops.js';
import { btn, secHead, empty, sessionCard, timeAgo, lamp, runHref, convHref, agentMark } from './components.js';
import { pipelineStrip } from './diagram.js';

function llmOff() {
  const l = st.llm || st.hub?.llm;
  return l && l.enabled === false ? l : null;
}

function digestPanel() {
  const d = st.digest;
  const off = llmOff();
  const meta = d ? html`updated ${timeAgo(d.ts)}${d.model ? html` with <span class="mono">${F.modelShort(d.model)}</span>` : ''}` : null;
  let body;
  if (d?.text) body = html`<div class="md digest-body">${raw(md(d.text))}</div>`;
  else if (off) body = empty('No digest: the hub’s LLM is off.', off.reason ? `Reason: ${off.reason}` : 'Configure a model for the hub to get a cross-session digest.');
  else body = empty('No digest yet.', 'The hub writes one from every live session’s summary. Refresh to ask for it now.');
  return html`<section class="panel digest" aria-labelledby="digest-h">
    ${secHead('Digest', { id: 'digest-h', meta, actions: btn('Refresh', { act: 'digest-refresh', ic: 'refresh', variant: 'ghost', size: 'sm', busyKey: 'digest', disabled: !!off }) })}
    ${body}
  </section>`;
}

/** Unacked, unresolved alerts plus sessions that need a human but have no alert yet. */
export function attentionItems() {
  const items = [];
  const alertSessions = new Set();
  for (const a of st.alerts) {
    if (a.acked || a.resolved) continue; // resolved: what it reported is over (e.g. the failed check passed or was waived)
    items.push({ ...a, synthetic: false });
    if (a.sessionId) alertSessions.add(a.sessionId);
  }
  for (const s of st.sessions) {
    if (!s.attention || s.status === 'ended' || alertSessions.has(s.id)) continue;
    items.push({ id: `attn:${s.id}`, synthetic: true, level: 'warn', ts: s.attention.ts || s.statusAt || s.lastEventAt, sessionId: s.id, runId: null, title: `${F.sessionTitle(s)} needs you`, detail: s.attention.message || F.humanize(s.attention.type || '') });
  }
  return items.sort((a, b) => (a.level === 'warn' ? 0 : 1) - (b.level === 'warn' ? 0 : 1) || (F.toMs(b.ts) || 0) - (F.toMs(a.ts) || 0));
}

function resolvedText(r) {
  if (r.by === 'codex-queue-started') return 'Codex started the queued turn';
  if (r.by === 'message-delivered') return 'The session received the message';
  if (r.by === 'verified') return 'The role verified its MCP connection';
  if (r.by === 'turn-recovered') return 'The session replied on a later turn';
  if (r.by === 'session-registered') return 'Resolved: the desktop session registered';
  if (r.by === 'startup-finished') return 'Resolved: this startup attempt has ended';
  const attention = { 'helper-hidden': 'Internal app helper; no user action needed', 'session-ended': 'The session ended', 'summary-cleared': 'A newer summary no longer asks for human input', 'attention-superseded': 'Replaced by a newer notice for this session', 'review-finished': 'This review pause has ended', 'run-progressed': 'The run moved on', 'session-progressed': 'The session recorded new activity', 'permission-cleared': 'The session is no longer waiting for that permission' };
  if (attention[r.by]) return `Resolved: ${attention[r.by]}`;
  if (r.by === 'pass') return `Resolved: the check passed again on ${r.step || 'a later step'}${r.retry ? ' (retry)' : ''}`;
  if (r.by === 'accepted') return `Resolved: the next answer on ${r.step || 'a later step'} was plain text, which this optional format check accepts`;
  if (r.by === 'waiver') return `Resolved: waived — ${r.reason || ''}`;
  if (r.by === 'superseded') return 'Resolved: superseded by a newer failure of the same check';
  if (['continued', 'advanced', 'stopped'].includes(r.by)) return `Resolved: the run was ${r.by}`;
  return 'Resolved';
}

function alertItem(a) {
  const s = a.sessionId ? sessionById(a.sessionId) : null;
  return html`<li class="${cls('attn-item', `lvl-${a.level || 'info'}`, (a.acked || a.resolved) && 'is-acked')}" data-key="${a.id}">
    <span class="attn-icon">${icon(a.level === 'warn' ? 'alert' : 'info', 16)}</span>
    <div class="attn-body">
      <p class="attn-title">${a.title || 'Alert'}</p>
      ${a.detail ? html`<p class="attn-detail">${a.detail}</p>` : ''}
      ${a.resolved ? html`<p class="attn-resolved">${icon('check', 13)} ${resolvedText(a.resolved)}${a.resolved.at ? html` <span class="dim">${timeAgo(a.resolved.at)}</span>` : ''}</p>` : ''}
      <p class="attn-meta">${timeAgo(a.ts)}${s ? html`<a href="${convHref(s.id)}">${agentMark(s.agent)}${F.sessionTitle(s)}</a>` : ''}${a.runId ? html`<a href="${runHref(a.runId)}">run ${a.runId}</a>` : ''}</p>
    </div>
    <div class="attn-actions">${a.synthetic
      ? html`<a class="btn btn-sm btn-primary" href="${convHref(a.sessionId)}">Open session</a>`
      : a.acked ? html`<span class="dim">acknowledged</span>` : a.resolved ? html`<span class="dim">resolved</span>`
      // What to do about it comes first: go to the run or the session. Acknowledging only hides the notice.
      : html`${a.runId ? html`<a class="btn btn-sm btn-primary" href="${runHref(a.runId)}">Open run</a>` : s ? html`<a class="btn btn-sm btn-primary" href="${convHref(s.id)}">Open session</a>` : ''}${btn('Ack', { act: 'ack-alert', data: { id: a.id }, size: 'sm', variant: 'ghost', title: 'Acknowledge: hide it from this list', busyKey: `ack:${a.id}` })}`}</div>
  </li>`;
}

const ALERTS_SHOWN = 4;

/** The digest is the model's prose; when it names something that needs you and this list is empty, say how the two differ. */
const digestSaysNeedsYou = () => /(^|\n)[\s>*_-]*needs you\b/i.test(st.digest?.text || '');

function attentionPanel() {
  const items = attentionItems();
  const acked = st.alerts.filter((a) => a.acked || a.resolved);
  const showAcked = st.ui.overview.showAcked;
  const canNotify = typeof Notification === 'function';
  const actions = html`${canNotify ? html`<button type="button" class="linkbtn" data-act="toggle-notify" aria-pressed="${st.ui.notify ? 'true' : 'false'}" title="${st.ui.notify ? 'Stop the desktop notifications' : 'Show a desktop notification when something needs you while this tab is in the background'}">${st.ui.notify ? 'Notifications on' : 'Notify me'}</button>` : ''}${acked.length ? html`<button type="button" class="linkbtn" data-act="toggle-acked">${showAcked ? 'Hide' : 'Show'} acknowledged and resolved (${acked.length})</button>` : ''}`;
  return html`<section class="panel attn" aria-labelledby="attn-h">
    ${secHead('Needs you', { id: 'attn-h', count: items.length, hot: true, actions: canNotify || acked.length ? actions : null })}
    ${items.length ? html`<ul class="attn-list">${(st.ui.overview.allAlerts ? items : items.slice(0, ALERTS_SHOWN)).map(alertItem)}</ul>` : html`<div class="attn-calm">${icon('check', 18)}<p>Nothing needs you right now.</p></div>${digestSaysNeedsYou() ? html`<p class="attn-note">The digest’s “Needs you” line is the model’s reading of the session summaries. It is not a notice, and it can name things you have acknowledged here.</p>` : ''}`}
    ${items.length > ALERTS_SHOWN ? html`<button type="button" class="linkbtn attn-more" data-act="toggle-all-alerts">${st.ui.overview.allAlerts ? 'Show fewer' : `Show ${items.length - ALERTS_SHOWN} more`}</button>` : ''}
    ${showAcked && acked.length ? html`<ul class="attn-list attn-acked">${acked.map(alertItem)}</ul>` : ''}
  </section>`;
}

export function runStripRow(run) {
  const flow = flowForRun(run);
  const exp = run.expecting?.sessionId ? sessionById(run.expecting.sessionId) : null;
  const step = F.arr(flow?.steps).find((s) => s.id === run.step);
  return html`<a class="runstrip" href="${runHref(run.id)}" data-key="${run.id}">
    <div class="runstrip-head">
      <span class="runstrip-name" title="${runTitle(run)}">${runTitle(run)}</span>
      <span class="runstrip-flow dim" title="Flow">${flow?.name || run.flowId || 'Flow'}</span>
      <span class="mono dim">${run.id}</span>
      <span class="runstrip-cast">${Object.entries(F.obj(run.bindings)).map(([role, sid]) => {
        const s = sessionById(sid);
        return html`<span class="cast" title="${`${F.humanize(role)}: ${s ? F.sessionTitle(s) : sid}`}">${agentMark(s?.agent)}<span class="cast-role">${F.humanize(role)}</span><span class="cast-name">${s ? F.sessionTitle(s) : String(sid).slice(0, 12)}</span></span>`;
      })}</span>
      <span class="grow"></span>
      <span class="runstrip-now">${exp ? html`${lamp(F.statusKey(exp))}<span>${step?.label || run.step}: waiting on ${F.sessionTitle(exp)}</span>` : html`<span>${step?.label || run.step || ''}</span>`}</span>
      <span class="dim">${timeAgo(run.createdAt, { prefix: 'started ' })}</span>
    </div>
    ${flow ? pipelineStrip(flow, run) : html`<p class="dim">Flow definition “${run.flowId}” is not loaded.</p>`}
  </a>`;
}

function runningFlows() {
  const running = st.runs.filter((r) => r.status === 'running');
  const canStart = st.flows.length > 0;
  return html`<section class="ov-flows" aria-labelledby="flows-h">
    ${secHead('Running flows', { id: 'flows-h', count: running.length, actions: canStart ? btn('Start a run', { act: 'open-start-run', ic: 'play', variant: 'ghost', size: 'sm' }) : null })}
    ${running.length
      ? html`<div class="runstrips">${running.map(runStripRow)}</div>`
      : html`<p class="inline-empty">${canStart ? 'No flow is running. Start a run to connect two sessions, for example an implementer and a reviewer.' : 'No flows are running, and this hub does not offer flow definitions yet.'}</p>`}
  </section>`;
}

const BOARD_FILTERS = [
  ['all', 'All'],
  ['attention', 'Needs you'],
  ['working', 'Working'],
  ['waiting', 'Waiting'],
  ['idle', 'Idle'],
];

function board() {
  const live = F.sortSessions(st.sessions.filter(F.isLive));
  const counts = F.countBy(live, F.statusKey);
  const f = st.ui.board.filter;
  const shown = f === 'all' ? live : live.filter((s) => F.statusKey(s) === f);
  const filters = html`<div class="lampbar" role="group" aria-label="Filter sessions by status">${BOARD_FILTERS.map(([k, label]) => {
    const n = k === 'all' ? live.length : counts[k] || 0;
    if (k !== 'all' && k !== f && !n) return '';
    return html`<button type="button" class="${cls('lampbtn', f === k && 'is-on')}" data-act="board-filter" data-k="${k}" aria-pressed="${f === k ? 'true' : 'false'}">${k !== 'all' ? lamp(k) : ''}<span>${label}</span><span class="n">${n}</span></button>`;
  })}</div>`;
  let body;
  if (!st.booted) body = html`<div class="grid-cards">${[0, 1, 2].map(() => html`<div class="scard scard-skel"><span class="skel-line" style="width:40%"></span><span class="skel-line" style="width:75%"></span><span class="skel-line" style="width:60%"></span></div>`)}</div>`;
  else if (!live.length) body = empty('No live sessions.', 'Start Claude Code or Codex with the hub’s hooks installed and the session shows up here, or spawn one now.', btn('Spawn an agent', { act: 'open-spawn', ic: 'terminal', variant: 'primary' }));
  else if (!shown.length) body = html`<p class="inline-empty">No live session is ${BOARD_FILTERS.find(([k]) => k === f)?.[1].toLowerCase()}.</p>`;
  else body = html`<div class="grid-cards">${shown.map(sessionCard)}</div>`;
  return html`<section class="ov-board" aria-labelledby="board-h">
    ${secHead('Live sessions', { id: 'board-h', actions: filters })}
    ${body}
  </section>`;
}

export function renderOverview() {
  return html`<div class="view-pad ov">
    <div class="ov-top">${digestPanel()}${attentionPanel()}</div>
    ${runningFlows()}
    ${board()}
  </div>`;
}

export const overviewActions = {
  'digest-refresh': async () => {
    const r = await attempt('Refresh digest', () => api('/api/digest/refresh', { method: 'POST' }), { busy: 'digest', ok: (v) => (v?.text ? 'Digest refreshed' : 'The hub had nothing new to write') });
    if (r.ok && r.value?.text) { st.digest = r.value; invalidate(); }
  },
  'ack-alert': async (el) => {
    const id = el.dataset.id;
    const r = await attempt('Acknowledge alert', () => api(`/api/alerts/${enc(id)}/ack`, { method: 'POST' }), { busy: `ack:${id}`, ok: 'Acknowledged. It stays under “Show acknowledged and resolved”.' });
    if (r.ok) {
      const a = st.alerts.find((x) => x.id === id);
      if (a) a.acked = true;
      invalidate();
      refreshSoon();
    }
  },
  'toggle-acked': () => { st.ui.overview.showAcked = !st.ui.overview.showAcked; invalidate(); },
  'toggle-notify': async () => {
    if (st.ui.notify) { st.ui.notify = false; savePref('notify', false); invalidate(); return; }
    if (typeof Notification !== 'function') return;
    let permission = Notification.permission;
    if (permission === 'default') { try { permission = await Notification.requestPermission(); } catch { permission = 'denied'; } }
    if (permission !== 'granted') { toast('The browser blocks notifications for this page. Allow them in its site settings, then try again.', { kind: 'attn', title: 'Notifications' }); return; }
    st.ui.notify = true;
    savePref('notify', true);
    toast('You get a desktop notification when something needs you and this tab is in the background.', { kind: 'ok', title: 'Notifications on' });
    invalidate();
  },
  'toggle-all-alerts': () => { st.ui.overview.allAlerts = !st.ui.overview.allAlerts; invalidate(); },
  'board-filter': (el) => { st.ui.board.filter = el.dataset.k || 'all'; invalidate(); },
};

