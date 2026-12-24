/**
 * Session comparisons (docs/api.md: Session comparisons): pick 2–6 existing sessions on the Sessions page, confirm
 * each one's start and first handoff, and read their outputs, wall times and direct usage side by side.
 *
 * Read-only toward the sessions: nothing here sends a message, opens a conversation or clears an unread count. The
 * only requests it makes are to /api/session-comparisons. Routes: #/sessions/compare (saved comparisons) and
 * #/sessions/compare/<id> (one report).
 */
import { html, raw, cls } from '../lib/html.js';
import * as F from '../lib/format.js';
import { st, invalidate, toast, sessionById } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { attempt } from '../lib/ops.js';
import { md } from '../lib/md.js';
import { icon } from '../lib/icons.js';
import { agentBadge, agentMark, timeAgo, chip, btn, empty, lamp, convHref } from './components.js';
import { openDialog } from './dialogs.js';

export const MIN_PICK = 2;
export const MAX_PICK = 6;
const REFRESH_MS = 1500;

/** This view's state, kept apart from the shared store's shape. */
export const cmpState = () => (st.sessionCompare ||= { pick: { on: false, ids: [] }, list: null, listLoading: false, listError: null, reports: {}, start: {}, handoff: {}, open: {} });

/** The comparison route under Sessions, or null: { id } (id null for the saved list). */
export function compareRoute(route = st.route) {
  const id = route.view === 'sessions' ? route.id : null;
  if (id !== 'compare' && !id?.startsWith('compare/')) return null;
  return { id: id === 'compare' ? null : id.slice('compare/'.length) || null };
}
const listHref = '#/sessions/compare';
const reportHref = (id) => `#/sessions/compare/${enc(id)}`;

// ------------------------------------------------------------------ loading
async function loadList() {
  const c = cmpState();
  if (c.listLoading) return;
  c.listLoading = true;
  try { c.list = (await api('/api/session-comparisons')).items || []; c.listError = null; } catch (err) { c.listError = err.message; } finally { c.listLoading = false; invalidate(); }
}

/** What the report depends on in the live session list: a change there means new messages or usage to read. */
function liveSig(report) {
  return (report?.members || []).map((m) => { const s = sessionById(m.sessionId); return s ? [s.lastEventAt, s.status, s.name, s.usage?.updatedAt, s.usage?.events].join('|') : 'gone'; }).join('\n');
}

async function loadReport(id) {
  const c = cmpState();
  const cur = c.reports[id] || (c.reports[id] = {});
  if (cur.loading) { cur.again = true; return; }
  cur.loading = true;
  const before = cur.data ? liveSig(cur.data) : null; // a session that moves on while this loads is read again
  try { cur.data = await api(`/api/session-comparisons/${enc(id)}`); cur.error = null; cur.status = 0; cur.sig = before ?? liveSig(cur.data); } catch (err) { cur.error = err.message; cur.status = err.status || 0; } finally {
    cur.loading = false; cur.at = Date.now(); invalidate();
    if (cur.again) { cur.again = false; loadReport(id); }
  }
}

let refreshTimer = null;
/** Idempotent, called while rendering: load what the route shows, and reload a report once its sessions moved on. */
function ensure(route) {
  const c = cmpState();
  if (!route.id) { if (!c.list && !c.listLoading && !c.listError) setTimeout(loadList, 0); return; }
  const r = c.reports[route.id];
  if (!r) { setTimeout(() => loadReport(route.id), 0); return; }
  if (r.loading || !r.data || refreshTimer) return;
  if (liveSig(r.data) === r.sig) return;
  refreshTimer = setTimeout(() => { refreshTimer = null; const now = compareRoute(); if (now?.id === route.id) loadReport(route.id); }, Math.max(0, REFRESH_MS - (Date.now() - (r.at || 0))));
}

// ------------------------------------------------------------------ Sessions page: picking
export const pickOn = () => cmpState().pick.on;
export const picked = (id) => cmpState().pick.ids.includes(id);

/** The checkbox cell of a session row while picking. */
export function pickCell(s) {
  const on = picked(s.id);
  return html`<td class="col-pick"><input type="checkbox" class="cmp-check" data-act="cmp-pick" data-id="${s.id}" aria-label="${`Compare ${F.sessionTitle(s)}`}"${on ? html` checked` : ''}></td>`;
}

/** The toolbar while picking: what is chosen and the Compare button. */
export function pickBar() {
  const c = cmpState();
  const n = c.pick.ids.length;
  const ok = n >= MIN_PICK && n <= MAX_PICK;
  return html`<div class="cmp-pickbar" role="region" aria-label="Compare sessions">
    <span class="cmp-pickbar-count">${n ? `${F.plural(n, 'session')} selected` : `Select ${MIN_PICK}–${MAX_PICK} sessions`}</span>
    ${c.pick.ids.map((id) => { const s = sessionById(id); return html`<span class="chip cmp-pickchip">${agentMark(s?.agent)}${s ? F.sessionTitle(s) : id}</span>`; })}
    <span class="grow"></span>
    <span class="dim cmp-pickbar-note">Comparing sends nothing to these sessions.</span>
    ${btn('Compare', { act: 'cmp-create', variant: 'primary', size: 'sm', disabled: !ok, busyKey: 'cmp-create', title: ok ? 'Open a read-only comparison of the selected sessions' : `Select ${MIN_PICK}–${MAX_PICK} sessions` })}
    ${btn('Cancel', { act: 'cmp-pick-mode', size: 'sm', variant: 'ghost' })}
  </div>`;
}

/** The two buttons the Sessions toolbar carries. */
export function pickButtons() {
  return html`${pickOn() ? '' : btn('Compare sessions', { act: 'cmp-pick-mode', size: 'sm', variant: 'ghost', title: 'Select 2–6 sessions to compare their outputs, time and usage' })}<a class="linkbtn cmp-saved-link" href="${listHref}">Saved comparisons</a>`;
}

// ------------------------------------------------------------------ rendering
export function renderComparison(route) {
  ensure(route);
  return route.id ? renderReport(route.id) : renderList();
}

const back = (href, label) => html`<a class="linkbtn cmp-back" href="${href}">${icon('chevR', 12, 'cmp-back-ic')}${label}</a>`;

function renderList() {
  const c = cmpState();
  const items = c.list || [];
  return html`<div class="view-pad cmp">
    <div class="cmp-head">${back('#/sessions', 'Sessions')}<h2 class="cmp-title">Session comparisons</h2></div>
    <p class="dim cmp-readonly">Read-only: a comparison reads what the hub recorded and sends nothing to its sessions.</p>
    ${c.listError ? html`<p class="cmp-error" role="alert">${c.listError} ${btn('Retry', { act: 'cmp-list-retry', size: 'sm' })}</p>` : ''}
    ${!c.list ? html`<div class="skel-table">${[0, 1, 2].map(() => html`<span class="skel-line"></span>`)}</div>`
      : !items.length ? empty('No comparisons yet.', 'On the Sessions page choose Compare sessions, select 2–6 sessions and choose Compare.', btn('Go to Sessions', { act: 'cmp-go-sessions' }))
      : html`<div class="table-wrap"><table class="table cmp-list">
        <thead><tr><th scope="col">Comparison</th><th scope="col">Sessions</th><th scope="col">Confirmed</th><th scope="col">Updated</th></tr></thead>
        <tbody>${items.map((x) => html`<tr>
          <td><a href="${reportHref(x.id)}">${x.title}</a></td>
          <td>${x.sessions.map((s) => html`<span class="cmp-listsess">${agentMark(s.agent)}${s.title || s.sessionId}${s.available !== 'live' ? html` <span class="dim">(${s.available})</span>` : ''}</span>`)}</td>
          <td class="dim">${x.starts}/${x.sessions.length} starts · ${x.handoffs}/${x.sessions.length} handoffs</td>
          <td>${timeAgo(x.updatedAt)}</td>
        </tr>`)}</tbody>
      </table></div>`}
  </div>`;
}

function renderReport(id) {
  const c = cmpState();
  const r = c.reports[id];
  if (!r?.data) {
    if (r?.error) return html`<div class="view-pad cmp">${back(listHref, 'Saved comparisons')}${empty(r.status === 404 ? 'This comparison no longer exists.' : 'Could not load this comparison.', r.error, btn('Saved comparisons', { act: 'cmp-go-list' }))}</div>`;
    return html`<div class="view-pad cmp">${back(listHref, 'Saved comparisons')}<div class="skel-table">${[0, 1, 2].map(() => html`<span class="skel-line"></span>`)}</div></div>`;
  }
  const d = r.data;
  const suggested = d.members.filter((m) => m.start?.state === 'suggested');
  return html`<div class="view-pad cmp" data-cmp="${d.id}">
    <div class="cmp-head">
      ${back(listHref, 'Saved comparisons')}
      <h2 class="cmp-title">${d.title}</h2>
      <span class="dim cmp-rev" title="Each change makes a new revision">rev ${d.rev}</span>
      <span class="grow"></span>
      ${btn('', { act: 'cmp-refresh', ic: 'refresh', size: 'sm', variant: 'ghost', title: 'Read the recorded sessions again', data: { id: d.id } })}
      ${btn('Rename', { act: 'cmp-rename', size: 'sm', variant: 'ghost', ic: 'edit', data: { id: d.id } })}
      ${btn('Delete', { act: 'cmp-delete', size: 'sm', variant: 'ghost', ic: 'trash', data: { id: d.id } })}
    </div>
    <p class="dim cmp-readonly">${d.readOnly}</p>
    ${d.flags.length ? html`<ul class="cmp-flags" aria-label="Before comparing">${d.flags.map((f) => html`<li class="${cls('cmp-flag', `cmp-flag-${f.kind}`)}">${icon('alert', 13)}<span>${f.text}</span></li>`)}</ul>` : ''}
    ${d.commonPrompt ? html`<div class="cmp-common"><span class="cmp-label">Common prompt</span><span class="cmp-common-text">“${d.commonPrompt.text}”</span><span class="dim">in ${d.commonPrompt.sessions} of ${d.members.length} sessions</span>${suggested.length ? btn(`Confirm ${suggested.length === 1 ? 'the suggested start' : `${suggested.length} suggested starts`}`, { act: 'cmp-confirm-suggested', size: 'sm', data: { id: d.id }, busyKey: `cmp-${d.id}` }) : ''}</div>` : html`<p class="dim cmp-common">No prompt is shared by two of these sessions: choose each start below.</p>`}
    <div class="cmp-grid" style="${`--cmp-cols:${d.members.length}`}">${d.members.map((m) => column(d, m))}</div>
  </div>`;
}

const STATE = { confirmed: ['Confirmed', 'done'], suggested: ['Suggested', 'warn'], none: ['Not chosen', 'muted'] };
const stateChip = (state) => { const [t, k] = STATE[state] || STATE.none; return chip(t, k); };
const COVERAGE = { complete: ['Complete', 'done', 'Every recorded request in the window is counted'], partial: ['Partial', 'warn', 'Some requests may be missing; see the notes'], unavailable: ['Unavailable', 'muted', 'No usage could be measured'], 'in-progress': ['In progress', 'live', 'The window is still open'] };

function column(d, m) {
  const s = m.session;
  const draftStart = cmpState().start[d.id]?.[m.sessionId];
  const draftHandoff = cmpState().handoff[d.id]?.[m.sessionId];
  const startVal = draftStart ?? (m.start ? String(m.start.messageId) : '');
  const handoffVal = draftHandoff ?? (m.handoff ? String(m.handoff.messageId) : '');
  const startConfirmed = m.start?.state === 'confirmed';
  const canConfirmStart = startVal && !(startConfirmed && String(m.start.messageId) === startVal);
  const canConfirmHandoff = startConfirmed && handoffVal && !(m.handoff?.state === 'confirmed' && String(m.handoff.messageId) === handoffVal);
  const busy = `cmp-${d.id}`;
  const data = { id: d.id, sid: m.sessionId };
  return html`<section class="${cls('cmp-col', `cmp-col-${F.agentKey(m.agent)}`)}" aria-label="${s.title || m.sessionId}" data-sid="${m.sessionId}">
    <header class="cmp-sec cmp-ident">
      <div class="cmp-ident-top">${agentBadge(m.agent)}<span class="grow"></span>${s.status ? html`<span class="cmp-status">${lamp(s.status === 'ended' ? 'ended' : s.status === 'working' ? 'working' : 'idle')}${F.humanize(s.status)}</span>` : ''}</div>
      <h3 class="cmp-name" title="${m.sessionId}">${s.title || m.sessionId}</h3>
      ${s.renamed ? html`<div class="dim cmp-small">Selected as “${s.selectedTitle}”</div>` : ''}
      <div class="cmp-small"><span class="mono">${m.shortId}</span>${s.project ? html` · ${s.project}` : ''}${s.branch ? html` · ${icon('branch', 12)} ${s.branch}` : ''}</div>
      <div class="cmp-small dim">${s.model || 'model not reported'} · last activity ${timeAgo(s.lastEventAt)}</div>
      <div class="cmp-chips">${s.available !== 'live' ? chip(s.available === 'missing' ? 'Not in the hub' : s.available === 'forgotten' ? 'Forgotten · archive read' : 'Stored', 'warn') : ''}${s.run ? chip(`In run ${s.run.id}`, 'run', 'Observed only: comparing changes nothing in the run') : ''}</div>
    </header>

    <div class="cmp-sec">
      <div class="cmp-sec-head"><span class="cmp-label">Start</span>${stateChip(m.start?.state)}</div>
      ${m.prompts.length ? html`<select class="input input-sm cmp-select" aria-label="${`Start of ${s.title || m.sessionId}`}" data-bind="${`sessionCompare.start.${d.id}`}" data-bind-key="${m.sessionId}" data-rerender>
        <option value=""${!startVal ? html` selected` : ''}>Choose the prompt that started the task</option>
        ${m.prompts.map((p) => html`<option value="${p.id}"${String(p.id) === startVal ? html` selected` : ''}>${F.stamp(p.ts)} · ${p.flow ? 'Flow · ' : ''}${F.clip(p.preview, 90)}</option>`)}
      </select>${m.promptsTotal > m.prompts.length ? html`<div class="dim cmp-small">Showing the latest ${m.prompts.length} of ${m.promptsTotal} prompts</div>` : ''}`
        : html`<p class="dim cmp-small">No prompts recorded for this session.</p>`}
      <div class="cmp-actions">${btn(startConfirmed && !canConfirmStart ? 'Start confirmed' : 'Confirm start', { act: 'cmp-confirm-start', size: 'sm', data, disabled: !canConfirmStart, busyKey: busy })}${m.start?.state === 'confirmed' ? btn('Clear', { act: 'cmp-clear-start', size: 'sm', variant: 'ghost', data, busyKey: busy }) : ''}</div>
    </div>

    <div class="cmp-sec">
      <div class="cmp-sec-head"><span class="cmp-label">First handoff</span>${startConfirmed ? stateChip(m.handoff?.state) : ''}</div>
      ${!startConfirmed ? html`<p class="dim cmp-small">Confirm the start first.</p>`
        : !m.replies.length ? html`<p class="dim cmp-small">${m.window.endedWithoutHandoff ? 'The session ended without a reply after the start.' : 'No reply after the start yet: work in progress.'}</p>`
        : html`<select class="input input-sm cmp-select" aria-label="${`First handoff of ${s.title || m.sessionId}`}" data-bind="${`sessionCompare.handoff.${d.id}`}" data-bind-key="${m.sessionId}" data-rerender>
          ${m.replies.map((p) => html`<option value="${p.id}"${String(p.id) === handoffVal ? html` selected` : ''}>${F.duration(p.ts - m.start.ts)} after start · ${F.clip(p.preview, 80)}</option>`)}
        </select>
        <div class="cmp-actions">${btn(m.handoff?.state === 'confirmed' && !canConfirmHandoff ? 'Handoff confirmed' : 'Confirm handoff', { act: 'cmp-confirm-handoff', size: 'sm', data, disabled: !canConfirmHandoff, busyKey: busy })}${m.handoff?.state === 'confirmed' ? btn('Clear', { act: 'cmp-clear-handoff', size: 'sm', variant: 'ghost', data, busyKey: busy }) : ''}</div>`}
    </div>

    <div class="cmp-sec">
      <div class="cmp-sec-head"><span class="cmp-label">Wall time</span>${m.window.open && m.start ? chip(m.window.endedWithoutHandoff ? 'to session end' : 'so far', 'live') : ''}</div>
      ${m.start ? html`<div class="cmp-figure">${F.duration(m.window.wallMs) || '0 ms'}</div>
        <div class="dim cmp-small">${F.stamp(m.window.start)}${m.window.end ? html` → ${F.stamp(m.window.end)}` : ''}${m.window.startState === 'suggested' ? ' · start not confirmed' : ''}</div>`
        : html`<p class="dim cmp-small">Unknown until a start is chosen.</p>`}
    </div>

    <div class="cmp-sec">${usageBlock(m)}</div>

    ${m.activity ? html`<div class="cmp-sec cmp-small">
      <span class="cmp-label">Activity in the window</span>
      <div>${F.plural(m.activity.prompts, 'prompt')} · ${F.plural(m.activity.toolCalls, 'tool call')} · ${F.plural(m.activity.replies, 'reply', 'replies')}</div>
      ${m.activity.laterPrompts ? html`<div class="dim">${F.plural(m.activity.laterPrompts, 'later prompt')} after the handoff, not counted</div>` : ''}
    </div>` : ''}

    <div class="cmp-sec">
      <div class="cmp-sec-head"><span class="cmp-label">Handoff output</span>${m.handoff ? stateChip(m.handoff.state) : ''}</div>
      ${outputBlock(d, m)}
    </div>
    <footer class="cmp-sec cmp-foot"><a class="linkbtn" href="${convHref(m.sessionId)}" title="Opens the conversation, which marks its messages read">Open conversation</a></footer>
  </section>`;
}

function usageBlock(m) {
  const u = m.usage;
  const [label, kind, tip] = u.workersExcluded && u.coverage === 'complete'
    ? ['Direct only', 'warn', 'Worker usage is excluded from this comparison']
    : COVERAGE[u.coverage] || COVERAGE.unavailable;
  const cost = u.estimatedCost != null ? F.money(u.estimatedCost) : u.pricedCost > 0 ? `${F.money(u.pricedCost)}+` : '—';
  const has = u.events > 0;
  return html`<div class="cmp-sec-head"><span class="cmp-label" title="${u.scopeLabel}">Direct usage</span>${chip(label, kind, tip)}</div>
    ${u.coverage === 'unavailable' && !has ? '' : html`<div class="cmp-figure" title="${u.costLabel || 'Estimated API cost'}">${cost}<span class="cmp-figure-sub">${F.compact(u.total || 0)} tokens</span></div>
    <div class="dim cmp-small">${has ? html`in ${F.compact(u.input)} · cache write ${F.compact(u.cacheWrite)} · cache read ${F.compact(u.cacheRead)} · out ${F.compact(u.output)}` : 'No requests in the window'}</div>
    <div class="dim cmp-small">${u.scopeLabel}; estimated API cost, not your subscription bill</div>`}
    ${(u.notes || []).length ? html`<ul class="cmp-notes">${u.notes.map((n) => html`<li>${n}</li>`)}</ul>` : ''}
    ${m.setup ? html`<div class="dim cmp-small">Before the start (setup, not counted): ${m.setup.estimatedCost != null ? F.money(m.setup.estimatedCost) : '—'} · ${F.compact(m.setup.total)} tokens</div>` : ''}`;
}

function outputBlock(d, m) {
  const h = m.handoff;
  if (!h) return html`<p class="dim cmp-small">${m.start?.state === 'confirmed' ? 'No handoff yet.' : 'Shown once the start is confirmed.'}</p>`;
  if (!h.text && !h.recorded) return html`<p class="dim cmp-small">The recorded reply is no longer available.</p>`;
  const key = `${d.id}:${m.sessionId}`;
  const long = (h.text || '').length > 900 || (h.text || '').split('\n').length > 14; // about what the clamp shows
  const open = !!cmpState().open[key];
  return html`${h.state === 'suggested' ? html`<p class="dim cmp-small">The first reply after the start, ${F.duration(h.wallMs)} in. Confirm it to close the window.</p>` : ''}
    <div class="${cls('msg-body', 'md', 'cmp-output', long && !open && 'is-clamped')}">${h.text ? raw(md(h.text)) : html`<span class="dim">(empty reply)</span>`}</div>
    ${h.clipped ? html`<div class="dim cmp-small">Showing the first ${F.num(h.text.length)} of ${F.num(h.chars)} characters</div>` : ''}
    ${long ? html`<button type="button" class="linkbtn" data-act="cmp-output-toggle" data-key="${key}">${open ? 'Show less' : 'Show all'}</button>` : ''}`;
}

// ------------------------------------------------------------------ actions
async function save(id, body, label) {
  const c = cmpState();
  const rep = c.reports[id]?.data;
  if (!rep) return false;
  const r = await attempt(label, () => api(`/api/session-comparisons/${enc(id)}`, { method: 'PUT', body: { rev: rep.rev, ...body } }), { busy: `cmp-${id}` });
  if (r.ok) { c.reports[id] = { ...c.reports[id], data: r.value, error: null, at: Date.now(), sig: liveSig(r.value) }; c.list = null; invalidate(); return true; }
  if (r.error?.status === 409) { toast('Another tab changed this comparison first. It has been reloaded: check it and try again.', { kind: 'info', title: 'Comparison reloaded' }); loadReport(id); }
  return false;
}
const memberOf = (id, sid) => cmpState().reports[id]?.data?.members.find((m) => m.sessionId === sid);
const forget = (bucket, id, sid) => { const b = cmpState()[bucket][id]; if (b) delete b[sid]; };

export const comparisonActions = {
  'cmp-pick-mode': () => { const p = cmpState().pick; p.on = !p.on; p.ids = []; invalidate(); },
  'cmp-pick': (el) => {
    const p = cmpState().pick; const id = el.dataset.id;
    if (el.checked && !p.ids.includes(id)) {
      if (p.ids.length >= MAX_PICK) { el.checked = false; toast(`A comparison holds at most ${MAX_PICK} sessions.`, { kind: 'info' }); return; }
      p.ids.push(id);
    } else if (!el.checked) p.ids = p.ids.filter((x) => x !== id);
    invalidate();
  },
  'cmp-pick-row': (el) => {
    const p = cmpState().pick; const id = el.dataset.id;
    if (p.ids.includes(id)) p.ids = p.ids.filter((x) => x !== id);
    else if (p.ids.length >= MAX_PICK) { toast(`A comparison holds at most ${MAX_PICK} sessions.`, { kind: 'info' }); return; }
    else p.ids.push(id);
    invalidate();
  },
  'cmp-create': async () => {
    const c = cmpState();
    const ids = [...c.pick.ids];
    const r = await attempt('Compare', () => api('/api/session-comparisons', { method: 'POST', body: { sessionIds: ids } }), { busy: 'cmp-create' });
    if (!r.ok) return;
    c.pick = { on: false, ids: [] }; c.list = null;
    c.reports[r.value.id] = { data: r.value, at: Date.now(), sig: liveSig(r.value) };
    location.hash = reportHref(r.value.id);
  },
  'cmp-go-sessions': () => { location.hash = '#/sessions'; },
  'cmp-list-retry': () => { cmpState().listError = null; loadList(); },
  'cmp-go-list': () => { location.hash = listHref; },
  'cmp-refresh': (el) => loadReport(el.dataset.id),
  'cmp-output-toggle': (el) => { const o = cmpState().open; o[el.dataset.key] = !o[el.dataset.key]; invalidate(); },
  'cmp-confirm-start': async (el) => {
    const { id, sid } = el.dataset; const m = memberOf(id, sid);
    const v = Number(cmpState().start[id]?.[sid] ?? m?.start?.messageId);
    if (!v) return;
    if (await save(id, { members: [{ sessionId: sid, startMessageId: v }] }, 'Confirm start')) { forget('start', id, sid); forget('handoff', id, sid); }
  },
  'cmp-clear-start': async (el) => { const { id, sid } = el.dataset; if (await save(id, { members: [{ sessionId: sid, startMessageId: null }] }, 'Clear start')) { forget('start', id, sid); forget('handoff', id, sid); } },
  'cmp-confirm-handoff': async (el) => {
    const { id, sid } = el.dataset; const m = memberOf(id, sid);
    const v = Number(cmpState().handoff[id]?.[sid] ?? m?.handoff?.messageId);
    if (!v) return;
    if (await save(id, { members: [{ sessionId: sid, handoffMessageId: v }] }, 'Confirm handoff')) forget('handoff', id, sid);
  },
  'cmp-clear-handoff': async (el) => { const { id, sid } = el.dataset; if (await save(id, { members: [{ sessionId: sid, handoffMessageId: null }] }, 'Clear handoff')) forget('handoff', id, sid); },
  'cmp-confirm-suggested': async (el) => {
    const id = el.dataset.id; const rep = cmpState().reports[id]?.data;
    const members = (rep?.members || []).filter((m) => m.start?.state === 'suggested').map((m) => ({ sessionId: m.sessionId, startMessageId: m.start.messageId }));
    if (members.length) await save(id, { members }, 'Confirm starts');
  },
  'cmp-rename': (el) => {
    const rep = cmpState().reports[el.dataset.id]?.data;
    openDialog({ type: 'prompt', title: 'Rename comparison', label: 'Title', value: rep?.title || '', confirm: 'Save title', onConfirm: 'cmp-rename-confirm', data: { id: el.dataset.id } });
  },
  'cmp-rename-confirm': async (dlg) => {
    const title = String(dlg.form.value || '').trim();
    if (!title) { toast('A comparison needs a title.', { kind: 'error' }); return false; }
    return save(dlg.data.id, { title }, 'Rename');
  },
  'cmp-delete': (el) => {
    const rep = cmpState().reports[el.dataset.id]?.data;
    openDialog({ type: 'confirm', title: 'Delete this comparison?', danger: true, confirm: 'Delete comparison', onConfirm: 'cmp-delete-confirm', data: { id: el.dataset.id },
      body: html`<p><strong>${rep?.title || 'This comparison'}</strong></p><p>This removes the comparison and its confirmed starts and handoffs. The sessions, their messages and usage, and any runs stay as they are.</p>` });
  },
  'cmp-delete-confirm': async (dlg) => {
    const id = dlg.data.id;
    const r = await attempt('Delete', () => api(`/api/session-comparisons/${enc(id)}`, { method: 'DELETE' }), { ok: 'Comparison deleted' });
    if (!r.ok) return false;
    const c = cmpState(); delete c.reports[id]; c.list = null;
    location.hash = listHref;
    return true;
  },
};
