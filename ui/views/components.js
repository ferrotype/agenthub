/** Small building blocks shared by the views. Every function returns escaped markup. */
import { html, raw, cls, attr, esc } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { md } from '../lib/md.js';
import * as F from '../lib/format.js';
import { st, sessionById, flowById, runById, runTitle, isBusy } from '../lib/store.js';
import { enc } from '../lib/api.js';
import { appOf, lastSeenIn, reachOf } from '../lib/reach.js';
import { lastLine } from '../lib/message.js';

const LONG_CHARS = 1400;
const LONG_LINES = 18;

export const convHref = (id) => `#/conversations/${enc(id)}`;
export const runHref = (id) => `#/runs/${enc(id)}`;
export const flowHref = (id) => `#/flows/${enc(id)}`;

export function agentMark(agent, extra = '') {
  return html`<span class="${cls('amark', `amark-${F.agentKey(agent)}`, extra)}" aria-hidden="true"></span>`;
}

export function agentBadge(agent, { compact = false } = {}) {
  const k = F.agentKey(agent);
  return html`<span class="${cls('agent', `agent-${k}`, compact && 'agent-compact')}" title="${F.agentLabel(agent)}">${agentMark(agent)}${compact ? html`<span class="sr-only">${F.agentLabel(agent)}</span>` : F.agentLabel(agent)}</span>`;
}

export function lamp(key, title = null) {
  return html`<span class="${cls('lamp', `lamp-${key}`)}"${attr('title', title)} aria-hidden="${title ? 'false' : 'true'}"></span>`;
}

export function statusPill(s) {
  const k = F.statusKey(s);
  return html`<span class="${cls('pill', `pill-${k}`)}" title="${stateTitle(s)}">${lamp(k)}<span>${F.STATUS[k].label}</span></span>`;
}

/** The status in words. An ended conversation is still there, so its title says how it comes back. */
export function stateTitle(s) {
  const back = F.statusKey(s) === 'ended' ? reachOf(s).label : '';
  return back ? `Ended. ${back}` : F.statusTitle(s);
}

/** The terminal command the hub gives for a conversation. Where it has seen no app, that holds only if a terminal is where it ran. */
export function resumeCommand(s, command = reachOf(s).command) {
  if (!command) return '';
  return html`<code class="mono path">${command}</code>${appOf(s).kind === 'terminal' ? '' : html` <span class="dim">only if it ran in a terminal</span>`}`;
}

export function timeAgo(ts, { prefix = '' } = {}) {
  const t = F.toMs(ts);
  if (!t) return html`<span class="ago">—</span>`;
  return html`<time class="ago" datetime="${new Date(t).toISOString()}" title="${F.stamp(t)}">${prefix}${F.rel(t)}</time>`;
}

export function chip(text, kind = '', title = null) {
  if (text == null || text === '') return '';
  return html`<span class="${cls('chip', kind && `chip-${kind}`)}"${attr('title', title)}>${text}</span>`;
}

export function transportChip(t, { queued = false, codexQueue = null } = {}) {
  if (queued) return html`<span class="chip chip-queued" title="Waiting in the hub's outbox">${lamp('waiting')}queued</span>`;
  if (codexQueue === 'uncertain') return html`<span class="chip chip-queued" title="The codex queue command did not finish: Codex may hold this message. The hub does not send it again; it counts as delivered once that thread starts a turn with it.">${lamp('waiting')}Codex queue · uncertain</span>`;
  if (codexQueue) return html`<span class="chip chip-queued" title="Submitted to the thread's Codex queue. Not delivered yet: it runs when that thread next starts a turn, and the hub cannot recall it.">${lamp('waiting')}in Codex queue · not started</span>`;
  if (!t) return '';
  if (t === 'superseded') return html`<span class="chip chip-superseded" title="Replaced by a newer message before delivery">superseded</span>`;
  return html`<span class="chip chip-transport" title="How the hub delivered it">via ${F.transportLabel(t)}</span>`;
}

function dataAttrs(data) {
  return raw(Object.entries(data || {}).map(([k, v]) => (v == null || v === false ? '' : ` data-${k}="${esc(v)}"`)).join(''));
}

/** Button. variant: '' | primary | ghost | danger | quiet, plus size 'sm'. */
export function btn(label, { act = null, data = null, ic = null, variant = '', size = '', title = null, disabled = false, type = 'button', busyKey = null, extra = '' } = {}) {
  const busy = busyKey && isBusy(busyKey);
  const iconOnly = !label;
  return html`<button type="${type}" class="${cls('btn', variant && variant.split(' ').map((v) => `btn-${v}`), size && `btn-${size}`, iconOnly && 'btn-icon', busy && 'is-busy', extra)}"${attr('data-act', act)}${dataAttrs(data)}${attr('title', title)}${attr('aria-label', iconOnly ? title : null)}${attr('disabled', disabled || busy)}>${ic ? icon(busy ? 'refresh' : ic, 16, busy ? 'spin' : '') : ''}${label ? html`<span>${label}</span>` : ''}</button>`;
}

export function secHead(title, { count = null, meta = null, actions = null, id = null, level = 2, hot = false } = {}) {
  const h = level === 3 ? raw('h3') : raw('h2');
  return html`<div class="sec-head"><${h} class="sec-title"${attr('id', id)}>${title}${count != null ? html`<span class="${cls('count', hot && count > 0 && 'count-hot')}">${count}</span>` : ''}</${h}>${meta ? html`<span class="sec-meta">${meta}</span>` : ''}${actions ? html`<div class="sec-actions">${actions}</div>` : ''}</div>`;
}

export function empty(title, body = null, action = null, { tone = '' } = {}) {
  return html`<div class="${cls('empty', tone && `empty-${tone}`)}"><p class="empty-title">${title}</p>${body ? html`<p class="empty-body">${body}</p>` : ''}${action ? html`<div class="empty-actions">${action}</div>` : ''}</div>`;
}

/** A message's markdown, clamped when long, with the control that opens it. `id` keeps it open across renders. */
export function messageBody(id, text) {
  const t = String(text ?? '');
  const lines = t.split('\n').length;
  const long = t.length > LONG_CHARS || lines > LONG_LINES;
  const open = !!st.ui.conv.expanded[id];
  return html`<div class="${cls('msg-body', 'md', long && !open && 'is-clamped')}">${raw(md(t))}</div>
    ${long ? html`<button type="button" class="msg-more" data-act="toggle-msg" data-id="${id}" aria-expanded="${open ? 'true' : 'false'}">${icon(open ? 'chevU' : 'chevD', 14)}<span>${open ? 'Show less' : 'Show the whole message'}</span><span class="dim">${lines > LONG_LINES ? F.plural(lines, 'line') : `${F.compact(t.length)} characters`}</span></button>` : ''}`;
}

export function skeleton(lines = 3) {
  return html`<div class="skel" aria-busy="true" aria-label="Loading">${Array.from({ length: lines }, (_, i) => html`<span class="skel-line" style="width:${[92, 76, 84, 60, 70][i % 5]}%"></span>`)}</div>`;
}

/** The desktop app or editor a conversation belongs to, else what Codex says it runs in. A Claude terminal session has no tag. */
function appTag(s) {
  const app = appOf(s);
  const label = ['desktop', 'ide'].includes(app.kind) ? app.label : s.originator ? F.originLabel(s.originator) : '';
  if (!label) return '';
  return html`<span class="tag" title="${app.lastSeen ? `Belongs to ${app.label}; ${lastSeenIn(app)}` : `Runs in: ${s.originator || app.label}`}">${label}</span>`;
}

export function whereLine(s, { showCwd = false } = {}) {
  const wt = F.isWorktree(s);
  return html`<span class="where">
    <span class="where-project">${s.project || F.basename(s.cwd) || 'no folder'}</span>
    ${s.branch ? html`<span class="where-branch" title="Branch">${icon('branch', 13)}<span class="mono">${s.branch}</span></span>` : ''}
    ${wt ? html`<span class="tag tag-wt" title="${`Git worktree: ${s.worktree.path}`}">${icon('worktree', 13)}worktree</span>` : ''}
    ${appTag(s)}
    ${s.discovered && !s.hookSeen ? html`<span class="tag" title="Found in ~/.codex; no hook event from it yet, so its state is inferred from file activity">discovered</span>` : ''}
    ${showCwd && s.cwd ? html`<span class="where-cwd mono" title="${s.cwd}">${F.shortPath(s.cwd)}</span>` : ''}
  </span>`;
}

/** "reviewer in Implement → review loop" badge for a session in a run (v2), or the v1 pair role. */
export function runBadge(s, { link = true } = {}) {
  const r = s?.run;
  if (r && r.id) {
    const flow = flowById(r.flowId);
    const live = runById(r.id);
    const name = live ? runTitle(live) : flow?.name || r.flowId || r.id;
    const inner = html`${icon('flows', 14)}<span class="runbadge-role">${F.humanize(r.role || 'role')}</span><span class="runbadge-flow">in ${name}</span>`;
    return link ? html`<a class="runbadge" href="${runHref(r.id)}" title="${`Run ${r.id} (${flow?.name || r.flowId}), step ${r.step || '?'}`}">${inner}</a>` : html`<span class="runbadge">${inner}</span>`;
  }
  if (s?.role) return html`<span class="runbadge">${icon('flows', 14)}<span class="runbadge-role">${F.humanize(s.role)}</span></span>`;
  return '';
}

/** The id the tool itself resumes by (`claude --resume`, `codex resume`): the session id without its agent prefix. */
const toolId = (id) => String(id || '').replace(/^\w+:/, '');

export function copyBtn(id) {
  const full = toolId(id);
  return html`<button type="button" class="copy-btn" data-act="copy-text" data-text="${full}" title="${`Copy ${full}`}" aria-label="Copy the session id">${icon('copy', 13)}</button>`;
}

/** Short session id with a button that copies it in full. */
export function copyId(id) {
  const full = toolId(id);
  return html`<span class="copy-id"><span class="mono" title="${full}">${F.shortId({ id })}</span>${copyBtn(id)}</span>`;
}

export function sessionChip(id, { showStatus = true } = {}) {
  const s = sessionById(id);
  if (!s) return html`<span class="schip schip-unknown mono" title="${id}">${String(id).slice(0, 14)}…</span>`;
  return html`<a class="${cls('schip', `schip-${F.statusKey(s)}`)}" href="${convHref(s.id)}" title="${`${F.agentLabel(s.agent)} · ${F.STATUS[F.statusKey(s)].label}`}">${agentMark(s.agent)}<span class="schip-name">${F.sessionTitle(s)}</span>${showStatus ? lamp(F.statusKey(s)) : ''}</a>`;
}

export function unreadBadge(id) {
  const n = st.unread[id] || 0;
  return n ? html`<span class="unread" title="${F.plural(n, 'new message')}">${n > 99 ? '99+' : n}</span>` : '';
}

export function sessionCard(s) {
  const k = F.statusKey(s);
  const title = F.sessionTitle(s);
  const sum = s.summary && typeof s.summary === 'object' ? s.summary : null;
  const lm = s.lastMessage;
  return html`<article class="${cls('scard', `st-${k}`)}" data-key="${s.id}" data-act="open-session" data-id="${s.id}" tabindex="0" role="link" aria-label="${`${title}, ${F.agentLabel(s.agent)}, ${F.STATUS[k].label}`}">
    <header class="scard-top">${agentBadge(s.agent)}${unreadBadge(s.id)}<span class="grow"></span>${statusPill(s)}</header>
    <h3 class="scard-title">${title}</h3>
    <div class="scard-where">${whereLine(s)}${modelInfo(s, { compact: true })}</div>
    ${s.attention ? html`<p class="scard-attn">${icon('alert', 14)}<span>${s.attention.message || F.humanize(s.attention.type)}</span></p>` : ''}
    ${sum?.headline ? html`<div class="scard-sum"><p class="scard-headline">${sum.headline}</p>${sum.state ? chip(sum.state, sum.needsHuman ? 'attn' : 'state', sum.needsHuman ? 'The summary says a human is needed' : 'State from the LLM summary') : ''}</div>` : ''}
    ${lm?.preview ? html`<p class="scard-last"><span class="scard-kind">${F.KIND_LABEL[lm.kind] || lm.kind}</span>${lastLine(lm)}</p>` : html`<p class="scard-last scard-last-none">No messages yet</p>`}
    <footer class="scard-foot">${runBadge(s, { link: false })}<span class="grow"></span>${s.muted ? html`<span class="tag tag-muted" title="Muted: its turns are not relayed and deliveries wait">${icon('pause', 12)}muted</span>` : ''}${s.held ? html`<span class="tag" title="Stop hook held by the hub">${icon('pause', 12)}held</span>` : ''}${s.pendingCount ? html`<span class="tag tag-queued" title="${s.codexQueuedCount ? `${s.codexQueuedCount} in its Codex queue (not started); the rest in the hub's outbox` : "Waiting in the hub's outbox"}">${s.pendingCount} queued</span>` : ''}<span class="scard-ago">${timeAgo(s.lastEventAt)}</span></footer>
  </article>`;
}

export function kv(rows) {
  return html`<dl class="kv">${rows.filter(Boolean).map(([k, v, mono]) => html`<div class="kv-row"><dt>${k}</dt><dd class="${mono ? 'mono' : ''}">${v == null || v === '' ? '—' : v}</dd></div>`)}</dl>`;
}

/** Field wrapper with label + optional hint/error. */
export function field(label, control, { hint = null, error = null, id = null, required = false, wide = false } = {}) {
  return html`<div class="${cls('field', wide && 'field-wide', error && 'has-error')}"><label class="field-label"${attr('for', id)}>${label}${required ? html`<span class="req" aria-hidden="true">*</span>` : ''}</label>${control}${error ? html`<p class="field-error" role="alert">${error}</p>` : hint ? html`<p class="field-hint">${hint}</p>` : ''}</div>`;
}

export function sessionOptions(list, selected, { placeholder = 'Choose a session' } = {}) {
  return html`<option value=""${attr('selected', !selected)}>${placeholder}</option>${list.map((s) => html`<option value="${s.id}"${attr('selected', s.id === selected)}>${F.agentLabel(s.agent)} · ${F.sessionTitle(s)} (${F.STATUS[F.statusKey(s)].label.toLowerCase()}) · ${modelText(s)}</option>`)}`;
}

/**
 * The model a session runs, as the session reports it (hook or transcript); else what it was
 * started with ("requested"); else "model not reported yet". Never the hub's own summarizer model.
 */
export function modelState(s, requested) {
  const observed = s?.model || null;
  const req = requested === undefined ? s?.requestedModel || null : requested;
  return { observed, requested: req, source: s?.modelSource || null };
}
export function modelText(s, requested) {
  const m = modelState(s, requested);
  return m.observed ? m.observed : m.requested ? `${m.requested} (requested)` : 'model not reported yet';
}
export function modelInfo(s, { requested, compact = false } = {}) {
  const m = modelState(s, requested);
  const src = m.source === 'transcript' ? 'from its transcript' : m.source === 'hook' ? 'reported by its hooks' : 'reported by the session';
  if (m.observed) {
    const differs = m.requested && m.requested !== m.observed;
    return html`<span class="model" title="${`Model ${src}${m.requested ? `; requested at start: ${m.requested}` : ''}`}">${icon('model', 13)}<span class="mono">${m.observed}</span>${differs && !compact ? html`<span class="dim">requested ${m.requested}</span>` : ''}</span>`;
  }
  if (m.requested) return html`<span class="model model-req" title="Requested when the hub started it; the session has not reported its model yet">${icon('model', 13)}<span class="mono">${m.requested}</span><span class="dim">requested</span></span>`;
  return html`<span class="model model-unknown dim" title="The session has not reported its model yet (it appears after its first turn)">${icon('model', 13)}${compact ? 'unknown' : 'model not reported yet'}</span>`;
}

/**
 * A "?" button that shows help text inline. It works by keyboard and touch (a real toggle with
 * aria-expanded); the title only adds a hover preview. Returns { button, text } so the caller places
 * both; `id` must be unique on the page.
 */
export function helpTip(id, text, { label = 'this', key = null } = {}) {
  if (!text && !key) return { button: '', text: '' };
  const open = !!st.ui.help[id];
  const hid = `help-${String(id).replace(/[^\w-]/g, '_')}`;
  return {
    button: html`<button type="button" class="help-btn" data-act="help-toggle" data-k="${id}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${hid}" aria-label="${`About ${label}`}" title="${text || key}">${icon('question', 13)}</button>`,
    text: html`<span id="${hid}" class="help-text"${open ? '' : raw(' hidden')}>${text}${key ? html`<span class="help-key">key <code>${key}</code></span>` : ''}</span>`,
  };
}
