/**
 * Collaborations: assignments between two existing conversations, in a compact section of a conversation (its
 * own) and of the Sessions page (all of them). A row says who asked whom for what, how far the last message got
 * and what ends a wait. Opening it shows the exchange, fetched then and again when the hub changes the assignment.
 */
import { html, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById, loadPref, savePref } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { attempt, refreshSoon } from '../lib/ops.js';
import { openHref } from '../lib/reach.js';
import { DELIVERY, kindLabel, deliveryState, trailOf, isLate, normalizeAssignment, assignmentsOf, ordered, partyOf, statusOf, noReplies, tally, factsOf } from '../lib/collab.js';
import { agentMark, btn, chip, convHref, lamp, messageBody, resumeCommand, stateTitle, timeAgo } from './components.js';
import { openDialog } from './dialogs.js';

// shown: place ('session' | 'sessions') -> the section is open (saved; until you choose, open while something is, but
// in a conversation on a small window only its head line, which says what needs you, so the timeline keeps the room);
// released: place -> released ones are listed too; rows: assignment id -> its exchange is open; reveal: the one just opened;
// exchanges: id -> { data, rev, loading, error }; earlier: session id -> { items, total, loading, error }.
const cv = { shown: F.obj(loadPref('collaborationsShown', {})), released: {}, rows: {}, reveal: null, exchanges: {}, earlier: {} };
const mqSmall = window.matchMedia('(max-width: 1180px), (max-height: 800px)'); // the same condition as in collaborations.css
mqSmall.addEventListener?.('change', () => invalidate());

const party = (p) => partyOf(p, sessionById);
const partyById = (a, sid) => party(sid === a.caller.id ? a.caller : a.target);

// ------------------------------------------------------------------ the exchange
async function load(id, rev = null) {
  const e = cv.exchanges[id] = { data: cv.exchanges[id]?.data || null, rev, loading: true, error: null };
  try {
    e.data = normalizeAssignment(await api(`/api/collab/assignments/${enc(id)}`));
    if (!e.data) throw new Error('The hub sent no assignment.');
    e.rev = rev ?? e.data.updatedAt;
  } catch (err) { e.error = err.message; } finally { e.loading = false; invalidate(); }
  return e;
}

/** The exchange of an open row: fetched when missing, and again when the assignment's `updatedAt` moved. */
function exchangeOf(a) {
  const e = cv.exchanges[a.id];
  if (!e || (!e.loading && e.rev !== a.updatedAt)) load(a.id, a.updatedAt);
  return cv.exchanges[a.id];
}

/** One conversation's released assignments, also those `/api/state` dropped after a day. Fetched when shown, and again when its count moved. */
async function loadEarlier(sid, total) {
  const e = cv.earlier[sid] = { items: cv.earlier[sid]?.items || [], total, loading: true, error: null };
  try { e.items = F.arr((await api(`/api/collab/assignments?sessionId=${enc(sid)}&state=released`)).items).map(normalizeAssignment).filter(Boolean); }
  catch (err) { e.error = err.message; } finally { e.loading = false; invalidate(); }
}

function messageItem(d, a) {
  const from = partyById(a, d.from);
  const state = DELIVERY[deliveryState(d)];
  const asked = d.replyTo ? a.deliveries.find((x) => x.id === d.replyTo) : null;
  const late = isLate(d, a);
  const trail = trailOf(d, late);
  return html`<li class="${cls('collab-msg', `ag-${F.agentKey(from.agent)}`)}" data-key="${d.id}">
    <header class="msg-head"><span class="who">${agentMark(from.agent)}<span>${kindLabel(d.kind)}</span></span><span class="who-from"><span class="who-sub">from</span>${from.title}</span>
      ${late ? chip('Sent after the release', 'muted', 'Kept in this history and handed to nobody') : chip(state.label, state.chip, state.title)}
      ${d.replyTo ? html`<span class="who-sub">replies to ${asked ? kindLabel(asked.kind).toLowerCase() : 'message'} <span class="mono">${d.replyTo}</span></span>` : ''}
      <span class="grow"></span><span class="collab-id mono" title="Message id">${d.id}</span></header>
    ${messageBody(d.id, d.text)}
    ${trail.length ? html`<p class="collab-trail">${trail.join(' · ')}</p>` : ''}
  </li>`;
}

function details(a) {
  const e = exchangeOf(a);
  const full = e.data;
  const target = party(a.target);
  const answered = [a.last, ...F.arr(full?.deliveries)].some((d) => d?.from === a.target.id);
  const rows = [
    ['Assignment', html`<span class="mono">${a.id}</span>`],
    ...factsOf(a, target.session).map(([k, v]) => [k, html`<span class="mono path">${v}</span>`]),
    a.state === 'open' && a.replyChannel?.state === 'unverified' && !answered ? ['Replies', a.replyChannel.note || 'Not confirmed yet.'] : null,
    a.state === 'released' ? ['Released', html`${timeAgo(a.releasedAt)} by ${a.releasedBy ? partyById(a, a.releasedBy).title : 'you'}${a.releaseReason ? `: ${a.releaseReason}` : ''}`] : null,
  ].filter(Boolean);
  let log;
  if (!full && e.error) log = html`<p class="collab-status err-text" role="alert">Could not load the exchange: ${e.error} <button type="button" class="linkbtn" data-act="collab-retry" data-id="${a.id}">Try again</button></p>`;
  else if (!full) log = html`<p class="collab-status dim">${icon('refresh', 14, 'spin')} Loading the exchange…</p>`;
  else log = html`${e.error ? html`<p class="collab-status err-text">Refresh failed: ${e.error}</p>` : ''}<ol class="collab-log">${full.deliveries.map((d) => messageItem(d, full))}</ol>`;
  return html`<div class="collab-body" id="${`collab-body-${a.id}`}">${log}<dl class="kv collab-facts">${rows.map(([k, v]) => html`<div class="kv-row"><dt>${k}</dt><dd>${v}</dd></div>`)}</dl></div>`;
}

// ------------------------------------------------------------------ one row
/** `asked`: the word that ties this side to the other one. It stays on the name's line. */
function partyLink(p, asked = '') {
  const name = html`${agentMark(p.agent)}<span class="collab-name">${p.title}</span>`;
  return html`<span class="collab-party"><span class="collab-lead">${asked ? html`<span class="who-sub">${asked}</span>` : ''}${p.session
    ? html`<a class="collab-link" href="${convHref(p.id)}" title="${p.title}">${name}</a>${lamp(F.statusKey(p.session), stateTitle(p.session))}`
    : html`<span class="collab-link" title="${`${p.title}: the hub no longer lists this conversation`}">${name}</span>`}</span><span class="collab-sub">${p.app ? `${p.app} · ` : ''}<span class="mono">${p.short}</span></span></span>`;
}

/** What has to happen before the exchange goes on, in the hub's words, with the one action that does it when there is one. */
function nextSteps(a, wait, mine) {
  const lines = [];
  if (noReplies(a)) lines.push(html`No replies can come from <strong>${party(a.target).title}</strong>. ${a.replyChannel.note || ''}`);
  if (wait) {
    const side = wait.on === a.caller.id ? a.caller : a.target;
    const who = wait.on === mine ? 'this conversation' : party(side).title;
    const { reach } = wait;
    const href = openHref(reach);
    const what = wait.count > 1 ? `${wait.count} messages wait, the oldest for ` : `${kindLabel(wait.kind)} waits for `;
    lines.push(html`${what}<strong>${who}</strong>. ${wait.uncertain ? 'The hub cannot tell whether it arrived and does not send it again. Look for it in that conversation.' : reach.next} ${reach.key === 'reopen' ? resumeCommand(sessionById(wait.on) || side, reach.command) : ''}${href ? html` <a class="linkbtn" href="${href}">Open it</a>` : ''}`);
  }
  return lines.map((line) => html`<p class="collab-next">${icon('clock', 14)}<span>${line}</span></p>`);
}

function row(a, mine) {
  const caller = party(a.caller), target = party(a.target);
  const status = statusOf(a, sessionById);
  const open = !!cv.rows[a.id];
  const other = mine === a.caller.id ? target : caller;
  return html`<li class="${cls('collab', `is-${a.state}`)}" id="${`collab-${a.id}`}" data-key="${a.id}">
    <div class="collab-row">
      <button type="button" class="collab-toggle" data-act="toggle-collab" data-id="${a.id}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${`collab-body-${a.id}`}" aria-label="${`${open ? 'Hide' : 'Show'} the exchange with ${mine ? other.title : target.title}`}">${icon(open ? 'chevD' : 'chevR', 14)}</button>
      <span class="collab-who">${mine ? partyLink(other, mine === a.caller.id ? 'asked' : 'asked by') : html`${partyLink(caller)}${partyLink(target, 'asked')}`}</span>
      <span class="collab-side">${noReplies(a) ? chip('Reply channel unavailable', 'attn', a.replyChannel.note || null) : ''}${chip(status.label, status.tone, status.title)}${timeAgo(a.updatedAt || a.createdAt)}${a.state === 'open' ? btn('Release', { act: 'collab-release', data: { id: a.id }, size: 'sm', variant: 'ghost', title: `Release the assignment to ${target.title}. Both conversations stay as they are.` }) : ''}</span>
    </div>
    <p class="collab-task">${a.role ? html`<span class="collab-role">${a.role}</span>` : ''}${F.clip(F.plain(a.task), 240)}</p>
    ${nextSteps(a, status.wait, mine)}
    ${open ? details(a) : ''}
  </li>`;
}

// ------------------------------------------------------------------ the section
/** `total`: every assignment of conversation `mine` the hub knows of, the ones it does not list any more included. */
function section(list, place, { mine = null, total = 0 } = {}) {
  const t = tally(list, sessionById);
  t.released = Math.max(t.released, total - t.open);
  if (!t.open && !t.released) return '';
  // What someone is reading stays on screen, also when it is released meanwhile.
  const reading = list.some((a) => cv.rows[a.id]);
  const shown = cv.shown[place] ?? ((t.open > 0 && !(mine && mqSmall.matches)) || reading);
  const released = cv.released[place] || !t.open;
  const rows = shown ? ordered(list).filter((a) => a.state === 'open' || released || cv.rows[a.id]) : [];
  let earlier = null;
  if (shown && released && total > list.length) {
    if (!cv.earlier[mine] || (!cv.earlier[mine].loading && cv.earlier[mine].total !== total)) loadEarlier(mine, total);
    earlier = cv.earlier[mine];
  }
  return html`<section class="${cls('collabs', shown && 'is-open', shown && reading && 'is-reading')}" data-key="collabs" aria-label="Collaborations">
    <div class="collabs-head"><button type="button" class="collabs-toggle" data-act="toggle-collabs" data-place="${place}" data-shown="${shown ? '1' : '0'}" aria-expanded="${shown ? 'true' : 'false'}" aria-controls="collabs-list">${icon(shown ? 'chevD' : 'chevR', 14)}<span>Collaborations</span></button>
      <span class="dim">${[t.open && `${t.open} open`, t.released && `${t.released} released`].filter(Boolean).join(' · ')}</span>${t.yours ? chip(`${t.yours} ${t.yours === 1 ? 'needs' : 'need'} you`, 'attn', 'Waits until you do what its line says') : ''}<span class="grow"></span>
      ${shown && t.open && t.released ? html`<button type="button" class="linkbtn" data-act="collabs-released" data-place="${place}">${released ? 'Hide released' : `Show ${t.released} released`}</button>` : ''}</div>
    ${shown ? html`<ul class="collabs-list" id="collabs-list">${rows.map((a) => row(a, mine))}
      ${earlier?.loading ? html`<li class="collab-status dim">${icon('refresh', 14, 'spin')} Loading earlier ones…</li>` : ''}
      ${earlier?.error ? html`<li class="collab-status err-text" role="alert">Could not load earlier ones: ${earlier.error} <button type="button" class="linkbtn" data-act="collabs-earlier" data-id="${mine}">Try again</button></li>` : ''}</ul>` : ''}
  </section>`;
}

/** Every listed assignment, for the Sessions page. */
export const allCollaborations = () => section(st.collaborations, 'sessions');

/** The assignments of one conversation: the listed ones, the earlier ones once asked for, and any opened from its timeline. */
export function sessionCollaborations(s) {
  const byId = new Map();
  for (const a of [...st.collaborations, ...F.arr(cv.earlier[s.id]?.items), ...Object.values(cv.exchanges).map((e) => e.data)]) {
    if (a && !byId.has(a.id)) byId.set(a.id, a);
  }
  return section(assignmentsOf([...byId.values()], s.id), 'session', { mine: s.id, total: Number(s.collab?.total) || 0 });
}

/** The chip on a timeline message that opens the assignment it belongs to, above the timeline. */
export function assignmentChip(id) {
  if (!id) return '';
  return html`<button type="button" class="chip chip-run collab-chip" data-act="collab-show" data-id="${id}" title="Show the assignment this message belongs to">assignment ${id}</button>`;
}

/** What a release did with the messages that had not arrived. */
function releasedText(r) {
  const queued = Number(r?.inCodexQueue) || 0;
  return ['Released.', r?.withdrawn ? `${F.plural(r.withdrawn, 'message')} withdrawn before delivery.` : queued ? '' : 'Nothing was waiting to be delivered.',
    queued ? `${F.plural(queued, 'message')} already given to Codex cannot be taken back.` : ''].filter(Boolean).join(' ');
}
const requestId = () => globalThis.crypto?.randomUUID?.() || `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
const focusRow = (id) => { st.ui.focus = `#collab-${id} .collab-toggle`; };

/** After a render: an exchange just opened starts at the top of the list it is in, once its messages are there. */
export function collaborationsAfterRender() {
  const id = cv.reveal;
  if (!id || cv.exchanges[id]?.loading) return;
  cv.reveal = null;
  const at = document.getElementById(`collab-${id}`);
  if (!at) return;
  const list = at.parentElement, box = list.getBoundingClientRect(), own = at.getBoundingClientRect();
  if (own.top < box.top || own.bottom > box.bottom) list.scrollTop += own.top - box.top;
}

export const collaborationsActions = {
  'toggle-collabs': (el) => { const { place, shown } = el.dataset; cv.shown[place] = shown !== '1'; savePref('collaborationsShown', cv.shown); invalidate(); },
  'collabs-released': (el) => { const { place } = el.dataset; cv.released[place] = !cv.released[place]; invalidate(); },
  'collabs-earlier': (el) => { const { id } = el.dataset; loadEarlier(id, cv.earlier[id]?.total ?? 0); invalidate(); },
  'toggle-collab': (el) => { const { id } = el.dataset; cv.rows[id] = !cv.rows[id]; cv.reveal = cv.rows[id] ? id : null; invalidate(); },
  'collab-retry': (el) => { const { id } = el.dataset; load(id, st.collaborations.find((a) => a.id === id)?.updatedAt); invalidate(); },
  'collab-show': async (el) => {
    const { id } = el.dataset;
    const known = st.collaborations.find((a) => a.id === id) || cv.exchanges[id]?.data;
    if (!known) { // released more than a day ago: /api/state no longer lists it
      const r = await attempt('Show the assignment', async () => { const e = await load(id); if (e.error) throw new Error(e.error); return e.data; }, { busy: `collab:${id}` });
      if (!r.ok) return;
    }
    cv.rows[id] = true;
    cv.reveal = id;
    cv.shown.session = true;
    if ((known || cv.exchanges[id].data).state === 'released') cv.released.session = true;
    focusRow(id);
    invalidate();
  },
  'collab-release': (el) => {
    const a = st.collaborations.find((x) => x.id === el.dataset.id);
    if (!a) return;
    openDialog({
      type: 'confirm', title: `Release the assignment to ${party(a.target).title}?`, confirm: 'Release', onConfirm: 'collab-release-confirm',
      body: html`<p>${party(a.caller).title} and ${party(a.target).title} stay as they are, with their history, permissions and own teams. They can no longer message each other under this assignment.</p>
        <p>What the hub has not handed over yet is withdrawn. A message already handed over, or in the Codex queue, cannot be recalled. A late reply is kept in the history of this assignment and handed to nobody.</p>`,
      data: { id: a.id, requestId: requestId() }, // made once: confirming again after a lost answer is the same request
    });
  },
  'collab-release-confirm': async (dlg) => {
    const { id, requestId: rid } = dlg.data;
    const r = await attempt('Release', () => api(`/api/collab/assignments/${enc(id)}/release`, { method: 'POST', body: { requestId: rid } }), { ok: releasedText });
    if (r.ok) refreshSoon();
    return r.ok;
  },
};
