import { usageDetail } from './usage.js';
/** Conversations: session picker, message timeline, composer, full transcript drawer. */
import { html, raw, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { md } from '../lib/md.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById, flowForRun, runTitle, toast, isBusy, savePref } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { attempt, loadTranscript, loadSession, refreshSessionSoon, refreshSoon, persistUnreadSoon, loadOlderMessages, loadFullMessage, archiveLeft } from '../lib/ops.js';
import { agentBadge, agentMark, statusPill, whereLine, runBadge, timeAgo, chip, transportChip, btn, empty, skeleton, lamp, convHref, runHref, unreadBadge, modelInfo } from './components.js';
import { foldTools, toolFromMessage, itemsFromTranscript, toolSwitches } from './tools.js';
import { pipelineStrip } from './diagram.js';
import { messagePresentation, agentNotification, summaryIsStale } from '../lib/message.js';
import { openDialog } from './dialogs.js';

const LONG_CHARS = 1400;
const LONG_LINES = 18;

export function currentSession() {
  const id = st.route.id;
  if (!id) return null;
  return sessionById(id) || st.details[id]?.data?.summary || null;
}

// ------------------------------------------------------------------ picker
function pickerRow(s) {
  const active = st.route.id === s.id;
  const k = F.statusKey(s);
  return html`<li data-key="${s.id}"><a class="${cls('pick', active && 'is-active', `st-${k}`)}" href="${convHref(s.id)}"${active ? raw(' aria-current="page"') : ''}>
    ${agentMark(s.agent, 'pick-mark')}
    <span class="pick-body"><span class="pick-title">${F.sessionTitle(s)}</span><span class="pick-sub">${F.plain(s.lastMessage?.preview) || s.summary?.headline || F.basename(s.cwd)}</span></span>
    <span class="pick-side">${unreadBadge(s.id) || lamp(k, F.STATUS[k].label)}<span class="pick-ago">${F.rel(s.lastEventAt)}</span></span>
  </a></li>`;
}

function picker() {
  const q = st.ui.conv.q.trim().toLowerCase();
  const match = (s) => !q || [s.name, s.project, s.branch, s.id, s.summary?.headline].filter(Boolean).join(' ').toLowerCase().includes(q);
  const live = F.sortSessions(st.sessions.filter((s) => F.isLive(s) && match(s)));
  const ended = st.sessions.filter((s) => !F.isLive(s) && match(s)).sort((a, b) => (F.toMs(b.lastEventAt) || 0) - (F.toMs(a.lastEventAt) || 0));
  const unreadTotal = Object.values(st.unread).reduce((a, b) => a + b, 0);
  return html`<aside class="conv-picker" aria-label="Sessions">
    <div class="picker-head">
      <label class="search-field">${icon('search', 14)}<input class="input input-sm" type="search" placeholder="Find a session" aria-label="Find a session" data-bind="ui.conv.q" data-rerender data-search value="${st.ui.conv.q}"></label>
      ${btn('Send to…', { act: 'open-send-to', ic: 'send', size: 'sm', variant: 'ghost', title: 'Send a message to any live session', extra: 'picker-send' })}
    </div>
    ${unreadTotal ? html`<div class="picker-note"><span>${F.plural(unreadTotal, 'unread message')}</span><button type="button" class="linkbtn" data-act="mark-all-read">Mark all read</button></div>` : ''}
    <ul class="picker-list">${live.length ? live.map(pickerRow) : html`<li class="picker-empty">${q ? 'No live session matches.' : 'No live sessions.'}</li>`}</ul>
    ${ended.length ? html`<details class="picker-ended"${st.route.id && ended.some((s) => s.id === st.route.id) ? raw(' open') : ''}><summary>Ended <span class="count">${ended.length}</span></summary><ul class="picker-list">${ended.map(pickerRow)}</ul></details>` : ''}
  </aside>`;
}

// ------------------------------------------------------------------ timeline
function partnerOf(m) {
  const from = m.meta?.from;
  if (!from || from === 'hub' || from === 'ui') return null;
  return sessionById(from) || { id: from, agent: String(from).split(':')[0], name: null, sessionId: String(from).split(':')[1] };
}

function whoLine(m, s) {
  const notification = agentNotification(m, s.agent);
  if (notification) return html`<span class="who who-hub">${icon('hub', 14)}<span>${notification.label}</span></span>`;
  const presentation = messagePresentation({ ...m, source: m.source || (m.direction === 'in' ? 'hub' : 'hook') });
  if (presentation.automatic || presentation.manual || m.meta?.launchPrompt) return html`<span class="who who-hub">${icon(presentation.icon, 14)}<span>${presentation.label}</span></span>`;
  switch (m.kind) {
    case 'user':
      return html`<span class="who who-user">${icon('user', 14)}<span>Prompt</span></span>`;
    case 'assistant':
    case 'progress':
      return html`<span class="who">${agentBadge(s.agent)}<span class="who-sub">${m.kind === 'progress' ? 'Progress' : 'turn reply'}</span></span>`;
    case 'partner': {
      const p = partnerOf(m);
      return html`<span class="who who-partner"><span class="who-sub">from</span>${p ? html`${agentBadge(p.agent)}<a class="who-link" href="${convHref(p.id)}">${F.sessionTitle(p)}</a>` : html`<span>another session</span>`}</span>`;
    }
    case 'hub':
      return m.meta?.from === 'ui'
        ? html`<span class="who who-hub">${icon('user', 14)}<span>You, via the hub</span></span>`
        : html`<span class="who who-hub">${icon('hub', 14)}<span>Hub</span></span>`;
    default:
      return html`<span class="who">${F.KIND_LABEL[m.kind] || m.kind}</span>`;
  }
}

function msgChips(m) {
  const out = [];
  const ev = m.eval && typeof m.eval === 'object' ? m.eval : null;
  if (m.kind === 'assistant' && ev) {
    if (ev.state) out.push(chip(ev.state, 'state', 'State from the LLM evaluation'));
    if (ev.gist) out.push(chip(ev.gist, 'gist', 'Gist from the LLM evaluation'));
    if (ev.needsHuman) out.push(chip('needs you', 'attn'));
    if (ev.concern) out.push(chip(`concern: ${ev.concern}`, 'warn'));
  }
  if (m.kind === 'partner' || m.kind === 'hub' || m.direction === 'in') {
    const queued = m.direction === 'in' && !m.deliveredAt && m.transport !== 'superseded';
    out.push(transportChip(m.transport, { queued }));
  }
  if (m.meta?.type) out.push(chip(F.humanize(m.meta.type).toLowerCase(), 'meta'));
  if (m.meta?.runId) out.push(html`<a class="chip chip-run" href="${runHref(m.meta.runId)}">run ${m.meta.runId}</a>`);
  return out;
}

function isLong(text) {
  const t = String(text || '');
  return t.length > LONG_CHARS || t.split('\n').length > LONG_LINES;
}

function msgItem(m, s, freshAfter) {
  const key = `m${m.id}`;
  const fresh = typeof m.id === 'number' && typeof freshAfter === 'number' && m.id > freshAfter;
  const long = isLong(m.text);
  const open = !!st.ui.conv.expanded[m.id];
  const queued = m.direction === 'in' && !m.deliveredAt && m.transport !== 'superseded';
  const notification = agentNotification(m, s.agent);
  return html`<article class="${cls('msg', `msg-${m.kind}`, `ag-${F.agentKey(['assistant', 'progress'].includes(m.kind) ? s.agent : partnerOf(m)?.agent)}`, fresh && 'is-fresh', queued && 'is-queued', m.transport === 'superseded' && 'is-superseded')}" data-key="${key}">
    <header class="msg-head">${whoLine(m, s)}<span class="msg-chips">${msgChips(m)}</span><span class="grow"></span><time title="${F.stamp(m.ts)}">${F.clock(m.ts)}</time></header>
    ${notification ? html`<p class="msg-body">${notification.preview}</p><details class="msg-notification" data-key="${key}-notification"><summary>Show notification details</summary><div class="msg-body md">${raw(md(m.text))}</div></details>` : html`<div class="${cls('msg-body', 'md', long && !open && 'is-clamped')}">${raw(md(m.text))}</div>
    ${long ? html`<button type="button" class="linkbtn msg-more" data-act="toggle-msg" data-id="${m.id}" aria-expanded="${open ? 'true' : 'false'}">${open ? 'Show less' : 'Show the whole message'}</button>` : ''}`}
    ${m.fullChars ? html`<button type="button" class="linkbtn msg-more" data-act="load-full-msg" data-session="${s.id}" data-id="${m.id}">Clipped here; load all ${F.num(m.fullChars)} characters from the archive</button>` : ''}
  </article>`;
}

function timeline(s, messages) {
  const freshAfter = st.ui.conv.freshAfter[s.id];
  // Tool calls and events fold into groups like everywhere else (views/tools.js); keys stay m<id>.
  const items = messages.map((m) => (m.kind === 'tool' ? { type: 'tool', tool: toolFromMessage(m, { prefix: 'm' }) } : m.kind === 'event' ? { type: 'event', key: `m${m.id}`, ts: m.ts, text: m.text } : { type: 'msg', m }));
  return foldTools(items, { render: (x) => msgItem(x.m, s, freshAfter), groupKey: (x) => `c${x.tool?.key || x.key}`, isOpen: (k) => !!st.ui.conv.groups[k], toolOpen: (k) => !!st.ui.conv.tools[k] });
}

// ------------------------------------------------------------------ pane
export function topicLabel(s) {
  const t = s.topic;
  const state = s.topicState?.status;
  if (state === 'pending') return html`<span class="dim">${icon('refresh', 12, 'spin')} generating…</span>`;
  if (t?.label) return html`<span class="topic" title="${t.source === 'user' ? 'Set by you' : `Generated by the hub's LLM${t.model ? ` (${t.model})` : ''} from the first prompts`}">${t.label}</span>`;
  if (state === 'error') return html`<span class="err-text" title="${s.topicState.error || ''}">generation failed</span>`;
  return html`<span class="dim">Uncategorized</span>`;
}


function summaryBox(session) {
  const sum = session.summary;
  if (!sum || typeof sum !== 'object' || (!sum.headline && !sum.summary)) return '';
  const stale = summaryIsStale(session);
  const open = st.ui.conv.sumOpen !== false;
  return html`<details class="${cls('sumbox', !stale && sum.needsHuman && 'is-attn')}" aria-label="LLM summary"${open ? raw(' open') : ''}>
    <summary class="sumbox-head" data-act="toggle-summary">${icon(open ? 'chevD' : 'chevR', 14, 'sumbox-chev')}<span class="sumbox-headline">${stale ? 'Earlier summary' : sum.headline || 'Summary'}</span>${statusPill(session)}${stale ? chip('out of date', 'warn', 'New activity has arrived since this summary. Active sessions refresh automatically.') : ''}<span class="grow"></span><span class="dim">${sum.ts ? html`summarized ${timeAgo(sum.ts)}` : ''}</span></summary>
    ${stale ? html`<p class="sumbox-text dim">${sum.headline}</p>` : ''}
    ${sum.summary ? html`<p class="sumbox-text">${sum.summary}</p>` : ''}
    ${F.arr(sum.openQuestions).length ? html`<ul class="sumbox-q">${F.arr(sum.openQuestions).map((q) => html`<li>${icon('question', 14)}<span class="md-inline">${raw(md(q, { inlineOnly: true }))}</span></li>`)}</ul>` : ''}
  </details>`;
}

function runContext(s, det) {
  const ref = s.run;
  const run = det?.runFull || (ref?.id ? st.runs.find((r) => r.id === ref.id) : null);
  if (!ref?.id && !run) return '';
  const id = ref?.id || run.id;
  const flow = run ? flowForRun(run) : null;
  const role = ref?.role || Object.entries(F.obj(run?.bindings)).find(([, sid]) => sid === s.id)?.[0];
  return html`<a class="runctx" href="${runHref(id)}">
    <span class="runctx-text">${icon('flows', 14)}<span><strong>${F.humanize(role || 'role')}</strong> in ${run ? runTitle(run) : flow?.name || ref?.flowId || 'a run'} <span class="mono dim">${id}</span></span></span>
    ${flow && run ? pipelineStrip(flow, run) : ''}
  </a>`;
}

function outboxBar(det) {
  const out = F.arr(det?.outbox);
  if (!out.length) return '';
  return html`<details class="outbox"><summary>${lamp('waiting')}<span>${F.plural(out.length, 'message')} waiting in the hub's outbox</span></summary>
    <ul>${out.map((o) => html`<li><span class="chip chip-transport">${F.transportLabel(o.transport)}</span><span class="outbox-text">${F.clip(F.oneLine(o.text), 220)}</span></li>`)}</ul>
  </details>`;
}

function composer(s) {
  const draft = st.ui.conv.drafts[s.id] || '';
  const last = st.ui.conv.lastSend[s.id];
  const busy = isBusy(`send:${s.id}`);
  const ended = s.status === 'ended';
  return html`<form class="composer" data-submit="send-session" data-id="${s.id}">
    <label class="sr-only" for="composer-text">Message to ${F.sessionTitle(s)}</label>
    <textarea id="composer-text" class="input composer-text" rows="2" data-bind="ui.conv.drafts" data-bind-key="${s.id}" data-rerender data-enter-submit placeholder="${ended ? 'This session has ended; it only gets messages if it is resumed.' : `Tell ${F.sessionTitle(s)} what to do next…`}">${draft}</textarea>
    <div class="composer-foot">
      <span class="composer-note">${last ? html`${icon('check', 14)}<span>Last message <strong>${F.deliveryPhrase(last.transport)}</strong> ${timeAgo(last.ts)}</span>` : html`The hub picks the path: held Stop hook, mailbox, Codex queue, or next prompt.`}</span>
      <span class="grow"></span>
      <span class="kbd-hint"><kbd>${navigator.platform?.includes('Mac') ? '⌘' : 'Ctrl'}</kbd><kbd>↵</kbd></span>
      <button type="submit" class="btn btn-primary"${busy || !draft.trim() ? raw(' disabled') : ''}>${icon('send')}<span>${busy ? 'Sending…' : 'Send'}</span></button>
    </div>
  </form>`;
}

function pane(s) {
  const entry = st.details[s.id];
  const det = entry?.data || null;
  const messages = F.arr(det?.messages);
  const k = F.statusKey(s);
  const currentIds = new Set(messages.map((m) => m.id));
  const shown = [...messages, ...F.arr(entry?.older).filter((m) => !currentIds.has(m.id))];
  const counts = F.countBy(shown, (m) => m.kind);
  const hidden = (counts.tool || 0) + (counts.event || 0);
  let body;
  if (!det && entry?.error) body = empty("Couldn't load this conversation.", entry.error, btn('Try again', { act: 'reload-session', data: { id: s.id } }));
  else if (!det) body = skeleton(5);
  else if (!messages.length) body = empty('No messages recorded yet.', 'Prompts, replies and tool calls appear here as the session works.');
  else {
    // The hub keeps a sparse 400-entry window, preserving conversation and recent activity.
    const inWindow = new Set(messages.map((m) => m.id));
    const older = F.arr(entry.older).filter((m) => !inWindow.has(m.id));
    const left = archiveLeft(entry);
    const bar = left > 0
      ? html`<div class="tl-older">${btn(entry.olderLoading ? 'Loading…' : `Load older messages (${F.num(left)} more in the archive)`, { act: 'load-older', data: { id: s.id }, size: 'sm', variant: 'ghost', disabled: !!entry.olderLoading })}${entry.olderError ? html`<span class="err-text">${entry.olderError}</span>` : ''}</div>`
      : older.length ? html`<div class="tl-older dim">Beginning of the archive.</div>` : '';
    body = html`${bar}${timeline(s, older.length ? [...older, ...messages].sort((a, b) => a.id - b.id) : messages)}`;
  }
  return html`<section class="conv-main" aria-labelledby="conv-title">
    <header class="conv-head">
      <div class="conv-id">${agentBadge(s.agent)}<h2 id="conv-title" class="conv-title" title="${F.sessionTitle(s)}">${F.sessionTitle(s)}</h2>${statusPill(s)}${s.run?.id || det?.runFull ? '' : runBadge(s)}</div>
      <div class="conv-actions">
        ${s.held ? btn('Release hold', { act: 'release', data: { id: s.id }, ic: 'unlock', size: 'sm', title: 'Answer the held Stop hook so the session goes idle', busyKey: `release:${s.id}` }) : ''}
        ${btn(s.muted ? 'Unmute' : 'Mute', { act: 'mute', data: { id: s.id, muted: s.muted ? '0' : '1' }, ic: s.muted ? 'play' : 'pause', size: 'sm', variant: s.muted ? '' : 'ghost', title: s.muted ? 'Relay its turns again and deliver what was queued' : 'Stop relaying its turns into flows; hub deliveries wait until unmuted', busyKey: `mute:${s.id}` })}
        ${btn('Summarize now', { act: 'summarize', data: { id: s.id }, ic: 'sum', size: 'sm', variant: 'ghost', busyKey: `summarize:${s.id}` })}
        ${btn('Rename', { act: 'rename', data: { id: s.id }, ic: 'edit', size: 'sm', variant: 'ghost' })}
        ${btn('Transcript', { act: 'open-transcript', data: { id: s.id }, ic: 'file', size: 'sm', variant: 'ghost', title: 'Read the full on-disk transcript' })}
        ${btn('Forget', { act: 'forget', data: { id: s.id }, ic: 'trash', size: 'sm', variant: 'ghost danger', title: 'Remove this session from the hub' })}
      </div>
      <div class="conv-meta">
        ${whereLine(s, { showCwd: true })}
        <span class="meta-item"><span class="meta-k">model</span>${modelInfo(s)}</span>
        <span class="meta-item"><span class="meta-k">topic</span>${topicLabel(s)}<button type="button" class="linkbtn" data-act="topic-edit" data-id="${s.id}">${s.topic?.label ? 'Rename' : 'Set'}</button>${st.llm?.enabled || st.hub.llm?.enabled ? html`<button type="button" class="linkbtn" data-act="topic-refresh" data-id="${s.id}" title="Ask the hub's LLM for a new topic from this session's first prompts">${s.topic?.label ? 'Regenerate' : 'Generate'}</button>` : ''}</span>
        ${s.permissionMode ? html`<span class="meta-item"><span class="meta-k">mode</span><span class="mono">${s.permissionMode}</span></span>` : ''}
        ${s.entrypoint ? html`<span class="meta-item"><span class="meta-k">via</span><span class="mono">${s.entrypoint}</span></span>` : ''}
        <span class="meta-item"><span class="meta-k">turns</span>${F.num(s.turns ?? 0)}</span>
        <span class="meta-item"><span class="meta-k">tools</span>${F.num(s.toolCalls ?? 0)}</span>
        ${s.pid ? html`<span class="meta-item"><span class="meta-k">pid</span><span class="mono">${s.pid}</span></span>` : ''}
        <span class="meta-item"><span class="meta-k">last event</span>${s.lastEvent ? html`<span class="mono">${s.lastEvent}</span>` : ''} ${timeAgo(s.lastEventAt)}</span>
        <span class="meta-item"><span class="meta-k">id</span><span class="mono" title="${s.id}">${F.shortId(s)}</span></span>
      </div>
    </header>
    ${s.attention ? html`<div class="banner banner-attn" role="status">${icon('alert')}<div><strong>${F.humanize(s.attention.type || 'needs you')}</strong><p>${s.attention.message || ''}</p></div><span class="grow"></span><span class="dim">${timeAgo(s.attention.ts)}</span></div>` : ''}
    ${s.muted ? html`<div class="banner banner-muted" role="status">${icon('pause')}<div><strong>Muted</strong><p>Its turn-final messages are not relayed into flows and hub deliveries wait in its outbox${s.pendingCount ? ` (${F.plural(s.pendingCount, 'message')} waiting)` : ''} until you unmute.</p></div></div>` : ''}
    ${usageDetail(s.usage)}
    ${summaryBox(s)}
    ${runContext(s, det)}
    <div class="tl-bar">
      ${toolSwitches()}
      <span class="dim">${F.plural(shown.length - hidden, 'message')}${hidden ? `, ${counts.tool || 0} tool calls, ${counts.event || 0} events` : ''}</span>
      <span class="grow"></span>
      ${entry?.loading && det ? html`<span class="dim">${icon('refresh', 14, 'spin')} updating</span>` : ''}
    </div>
    ${outboxBar(det)}
    <div class="${cls('tl', `ag-${F.agentKey(s.agent)}`, `st-${k}`)}" id="timeline" data-session="${s.id}" tabindex="0" aria-label="Timeline">${body}</div>
    ${composer(s)}
  </section>`;
}

// ------------------------------------------------------------------ transcript drawer
function turnsOf(entries) {
  const turns = [];
  let cur = null;
  for (const e of entries) {
    if (e.role === 'user' && (e.kind === 'text' || !e.kind)) {
      cur = { prompt: e, items: [], start: e.ts };
      turns.push(cur);
      continue;
    }
    if (!cur) { cur = { prompt: null, items: [], start: e.ts }; turns.push(cur); }
    cur.items.push(e);
  }
  return turns;
}

function entryItem(e) {
  if (e.kind === 'thinking') return html`<div class="te te-think"><details><summary>Thinking</summary><p>${e.text}</p></details></div>`;
  if (e.role === 'user') return html`<div class="te te-user md">${raw(md(F.clip(e.text, 3000)))}</div>`;
  return html`<div class="te te-text md">${raw(md(e.text))}</div>`;
}

export function transcriptDrawer() {
  const t = st.transcript;
  if (!t) return '';
  const s = sessionById(t.id) || st.details[t.id]?.data?.summary;
  const entries = F.arr(t.data?.entries);
  const total = t.data?.total ?? entries.length;
  const turns = turnsOf(entries);
  let body;
  if (t.error && !entries.length) body = empty('No transcript to show.', t.error);
  else if (t.loading && !entries.length) body = skeleton(6);
  else if (!entries.length) body = empty('The transcript is empty.');
  else body = html`${total > entries.length ? html`<p class="drawer-note">Showing the last ${F.num(entries.length)} of ${F.num(total)} entries. ${t.limit < 5000 ? btn('Load older', { act: 'transcript-more', size: 'sm', variant: 'ghost' }) : ''}</p>` : ''}
    ${turns.map((turn, i) => {
      const n = turns.slice(0, i + 1).filter((x) => x.prompt).length;
      const tools = turn.items.filter((e) => e.kind === 'tool_use').length;
      const errors = turn.items.filter((e) => e.isError).length;
      return html`<section class="turn" data-key="${`t${i}-${turn.start || ''}`}">
        <header class="turn-head"><span class="turn-n">${turn.prompt ? `Turn ${n}` : 'Before the first prompt'}</span>${turn.start ? html`<time title="${F.stamp(turn.start)}">${F.clock(turn.start)}</time>` : ''}<span class="dim">${F.plural(tools, 'tool call')}${errors ? html`, <span class="err-text">${F.plural(errors, 'error')}</span>` : ''}</span></header>
        ${turn.prompt ? html`<div class="turn-prompt md">${raw(md(F.clip(turn.prompt.text, 2400)))}</div>` : ''}
        <ol class="turn-steps">${foldTools(itemsFromTranscript(turn.items, { prefix: `d${i}-` }), { render: (x) => html`<li class="te-fold">${entryItem(x.entry)}</li>`, groupKey: (x) => `d${x.tool?.key || x.key}`, isOpen: (k) => !!st.ui.conv.groups[k], toolOpen: (k) => !!st.ui.conv.tools[k], listItems: true })}</ol>
      </section>`;
    })}`;
  return html`<div class="drawer-scrim" data-act="close-transcript-scrim"></div>
  <aside class="drawer" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
    <header class="drawer-head">
      <div class="drawer-title-wrap"><h2 id="drawer-title">Transcript</h2><span class="dim">${s ? F.sessionTitle(s) : t.id}</span></div>
      <span class="grow"></span>
      ${toolSwitches()}
      ${t.loading && entries.length ? html`<span class="dim">${icon('refresh', 14, 'spin')}</span>` : ''}
      ${btn('', { act: 'transcript-reload', ic: 'refresh', variant: 'ghost', size: 'sm', title: 'Reload transcript' })}
      ${btn('', { act: 'close-transcript', ic: 'x', variant: 'ghost', size: 'sm', title: 'Close transcript' })}
    </header>
    ${t.data?.file ? html`<p class="drawer-file mono" title="${t.data.file}">${F.shortPath(t.data.file)}</p>` : ''}
    <div class="drawer-body" id="drawer-body">${body}</div>
  </aside>`;
}

// ------------------------------------------------------------------ view
export function renderConversations() {
  const id = st.route.id;
  const s = currentSession();
  let main;
  if (!st.booted && !s) main = html`<section class="conv-main">${skeleton(6)}</section>`;
  else if (id && !s) main = html`<section class="conv-main">${empty('This session is no longer known to the hub.', 'It may have been forgotten. Pick another session on the left.')}</section>`;
  else if (!s) main = html`<section class="conv-main">${st.sessions.length ? empty('Pick a session to read its conversation.', 'Prompts, replies, partner messages and hub deliveries appear in one timeline.') : empty('No sessions yet.', 'Start Claude Code or Codex with the hooks installed, or spawn an agent.', btn('Spawn an agent', { act: 'open-spawn', ic: 'terminal', variant: 'primary' }))}</section>`;
  else main = pane(s);
  return html`<div class="conv">${picker()}${main}</div>`;
}

export const conversationsActions = {
  'toggle-summary': () => { st.ui.conv.sumOpen = st.ui.conv.sumOpen === false; savePref('summaryOpen', st.ui.conv.sumOpen); invalidate(); },
  'toggle-msg': (el) => { const id = el.dataset.id; st.ui.conv.expanded[id] = !st.ui.conv.expanded[id]; invalidate(); },
  'mark-all-read': () => { st.unread = {}; persistUnreadSoon(); invalidate(); },
  'reload-session': (el) => { loadSession(el.dataset.id); },
  'load-older': (el) => { loadOlderMessages(el.dataset.id); },
  'load-full-msg': (el) => { loadFullMessage(el.dataset.session, Number(el.dataset.id)); },
  'send-session': async (form) => {
    const id = form.dataset.id;
    const text = (st.ui.conv.drafts[id] || '').trim();
    if (!text) return;
    const r = await attempt('Send', () => api(`/api/sessions/${enc(id)}/send`, { method: 'POST', body: { text } }), { busy: `send:${id}` });
    if (!r.ok) return;
    const transport = r.value?.transport || null;
    st.ui.conv.drafts[id] = '';
    st.ui.conv.lastSend[id] = { transport, ts: Date.now() };
    toast(`${F.deliveryPhrase(transport).replace(/^./, (c) => c.toUpperCase())}.`, { kind: 'ok', title: 'Message sent' });
    refreshSessionSoon(id, 250);
    invalidate();
  },
  release: async (el) => {
    const id = el.dataset.id;
    const r = await attempt('Release hold', () => api(`/api/sessions/${enc(id)}/release`, { method: 'POST' }), { busy: `release:${id}`, ok: 'Hold released; the session can go idle' });
    if (r.ok) { const s = sessionById(id); if (s) s.held = false; refreshSoon(); invalidate(); }
  },
  mute: async (el) => {
    const id = el.dataset.id;
    const muted = el.dataset.muted === '1';
    const r = await attempt(muted ? 'Mute' : 'Unmute', () => api(`/api/sessions/${enc(id)}/mute`, { method: 'POST', body: { muted } }), { busy: `mute:${id}`, ok: muted ? 'Muted: turns are not relayed and deliveries wait' : (undefined) });
    if (r.ok) {
      const s = sessionById(id); if (s) s.muted = muted;
      if (!muted) toast(r.value?.flushed ? `Unmuted; queued messages delivered via ${F.transportLabel(r.value.flushed)}` : 'Unmuted', { kind: 'ok' });
      refreshSoon(); refreshSessionSoon(id, 250); invalidate();
    }
  },
  summarize: async (el) => {
    const id = el.dataset.id;
    const r = await attempt('Summarize', () => api(`/api/sessions/${enc(id)}/summarize`, { method: 'POST' }), { busy: `summarize:${id}`, ok: 'Summary refreshed' });
    if (r.ok && r.value?.summary) { const s = sessionById(id); if (s) s.summary = r.value.summary; invalidate(); }
  },
  rename: (el) => {
    const s = sessionById(el.dataset.id);
    openDialog({ type: 'prompt', title: 'Rename session', label: 'Name in the hub', value: s?.name || '', placeholder: s ? F.sessionTitle(s) : '', hint: 'Leave empty to go back to the name the tool reports.', confirm: 'Save name', onConfirm: 'rename-confirm', data: { id: el.dataset.id } });
  },
  'rename-confirm': async (dlg) => {
    const id = dlg.data.id;
    const name = String(dlg.form.value || '').trim();
    const r = await attempt('Rename', () => api(`/api/sessions/${enc(id)}/name`, { method: 'POST', body: { name } }), { ok: name ? `Renamed to “${name}”` : 'Name cleared' });
    if (r.ok) { const s = sessionById(id); if (s) s.name = name || null; refreshSoon(); return true; }
    return false;
  },
  forget: (el) => {
    const s = sessionById(el.dataset.id);
    openDialog({ type: 'confirm', title: `Forget ${s ? F.sessionTitle(s) : 'this session'}?`, body: 'The hub hides it from its lists, releases any hold and stops its run. Its archived messages and cached transcript stay in the hub database (run history keeps them). The agent itself keeps running; if it fires a hook again it reappears.', confirm: 'Forget session', danger: true, onConfirm: 'forget-confirm', data: { id: el.dataset.id } });
  },
  'forget-confirm': async (dlg) => {
    const id = dlg.data.id;
    const s = sessionById(id);
    const r = await attempt('Forget', () => api(`/api/sessions/${enc(id)}`, { method: 'DELETE' }), { ok: `Forgot ${s ? F.sessionTitle(s) : 'the session'}` });
    if (r.ok) {
      st.sessions = st.sessions.filter((x) => x.id !== id);
      delete st.details[id];
      if (st.route.id === id) location.hash = '#/conversations';
      refreshSoon();
      return true;
    }
    return false;
  },
  'topic-edit': (el) => {
    const s = sessionById(el.dataset.id);
    openDialog({ type: 'prompt', title: 'Session topic', label: 'Topic', value: s?.topic?.label || '', placeholder: 'e.g. Rate limiter middleware', hint: 'Groups sessions on the Sessions page. Leave empty for Uncategorized.', confirm: 'Save topic', onConfirm: 'topic-confirm', data: { id: el.dataset.id } });
  },
  'topic-confirm': async (dlg) => {
    const id = dlg.data.id;
    const label = String(dlg.form.value || '').trim();
    const r = await attempt('Topic', () => api(`/api/sessions/${enc(id)}/topic`, { method: 'POST', body: { label } }), { ok: label ? `Topic set to “${label}”` : 'Topic cleared' });
    if (r.ok) { const s = sessionById(id); if (s) s.topic = r.value?.topic || null; invalidate(); return true; }
    return false;
  },
  'topic-refresh': async (el) => {
    const id = el.dataset.id;
    const r = await attempt('Generate topic', () => api(`/api/sessions/${enc(id)}/topic`, { method: 'POST', body: { refresh: true } }));
    if (r.ok) { const s = sessionById(id); if (s && r.value?.queued) s.topicState = { status: 'pending' }; invalidate(); }
  },
  'open-transcript': (el) => { loadTranscript(el.dataset.id, 300); st.ui.focus = '.drawer-head button:last-of-type'; },
  'transcript-more': () => { const t = st.transcript; if (t) loadTranscript(t.id, Math.min(5000, (t.limit || 300) * 3)); },
  'transcript-reload': () => { const t = st.transcript; if (t) loadTranscript(t.id, t.limit || 300); },
  'close-transcript': () => { st.transcript = null; invalidate(); },
  'close-transcript-scrim': () => { st.transcript = null; invalidate(); },
};
