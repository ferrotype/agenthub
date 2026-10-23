/** Runs: the list (search, active / finished) and one run (messages first; history and the flow behind tabs). */
import { html, raw, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { md } from '../lib/md.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById, runById, flowForRun, toast, isBusy, savePref } from '../lib/store.js';
import { api, enc, token as apiToken } from '../lib/api.js';
import { attempt, loadRun, refreshSoon, runArchive, loadRunArchive, requestSummary } from '../lib/ops.js';
import { agentMark, btn, chip, empty, secHead, sessionChip, skeleton, timeAgo, lamp, transportChip, runHref, kv, modelInfo } from './components.js';
import { flowDiagram, pipelineStrip, routesText, roleLabel } from './diagram.js';
import { openDialog, openStartRun } from './dialogs.js';
import { foldTools, toolFromMessage, itemsFromTranscript, toolSwitches } from './tools.js';

const RUN_LAMP = { starting: 'waiting', running: 'working', done: 'done', failed: 'attention', stopped: 'ended' };
const LAUNCH_CHIP = { pending: ['queued', 'muted'], launching: ['launching', 'live'], 'awaiting-user': ['waiting for you', 'attn'], registered: ['registered', 'done'], failed: ['failed', 'attn'], cancelled: ['cancelled', 'muted'] };
const APP_NAME = { 'codex-app': 'ChatGPT / Codex app', 'claude-desktop': 'Claude desktop' };
const ACTIVE = new Set(['starting', 'running']);
const FINISHED = new Set(['done', 'failed', 'stopped']);
export const isActiveRun = (r) => ACTIVE.has(r?.status);

// ------------------------------------------------------------------ list
/** What a run is about: its task-like parameter, else its first text parameter. */
export function runTask(r) {
  const p = F.obj(r?.params);
  const key = ['task', 'goal', 'topic', 'feature', 'description', 'prompt', 'spec'].find((k) => typeof p[k] === 'string' && p[k].trim()) || Object.keys(p).find((k) => typeof p[k] === 'string' && p[k].trim().length > 8);
  return key ? F.oneLine(p[key]) : '';
}

/** Where a run works: its own worktree repo, else the bound sessions' projects. */
export function runRepo(r) {
  if (r?.workspace?.repoName) return { name: r.workspace.repoName, path: r.workspace.root };
  const ss = Object.values(F.obj(r?.bindings)).map((sid) => sessionById(sid)).filter(Boolean);
  const s = ss.find((x) => x.repoKey || x.cwd);
  if (s) return { name: s.project || F.basename(s.repoKey || s.cwd), path: s.repoKey || s.cwd };
  const L = Object.values(F.obj(r?.launch)).find((x) => x?.cwd);
  return L ? { name: F.basename(L.cwd), path: L.cwd } : null;
}

function statusChip(r) {
  if (r.status === 'starting') return chip('starting', 'live');
  if (r.status === 'running') return chip('running', 'live');
  if (r.status === 'done') return chip(r.outcome || 'done', 'done');
  if (r.status === 'failed') return chip(r.outcome || 'failed', 'attn');
  return chip(r.outcome || r.status || 'stopped', 'muted');
}

export function runItem(r, selected) {
  const flow = flowForRun(r);
  const step = F.arr(flow?.steps).find((s) => s.id === r.step);
  const task = runTask(r);
  const repo = runRepo(r);
  return html`<li data-key="${r.id}"><a class="${cls('ritem', selected && 'is-active', `rs-${r.status}`)}" href="${runHref(r.id)}"${selected ? raw(' aria-current="page"') : ''}>
    <span class="ritem-top">${lamp(RUN_LAMP[r.status] || 'idle')}<span class="ritem-name">${flow?.name || r.flowId}</span><span class="mono dim">${r.id}</span><span class="grow"></span>${statusChip(r)}</span>
    ${task ? html`<span class="ritem-task" title="${task}">${F.clip(task, 110)}</span>` : ''}
    <span class="ritem-sub">${repo ? html`<span class="ritem-repo" title="${repo.path || ''}">${icon('repos', 12)}${repo.name}</span>` : ''}<span>${r.status === 'starting' ? 'launching sessions' : r.status === 'running' ? `at ${step?.label || r.step || '?'}` : r.step ? `ended at ${step?.label || r.step}` : 'ended before its first step'}</span><span class="ritem-cast">${Object.values(F.obj(r.bindings)).map((sid) => agentMark(sessionById(sid)?.agent))}</span><span class="grow"></span><time title="${F.stamp(r.createdAt)}">${F.clock(r.createdAt)} · ${F.rel(r.createdAt)}</time></span>
  </a></li>`;
}

export function filteredRuns() {
  const { filter, q } = st.ui.runs;
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return st.runs.filter((r) => {
    if (filter === 'active' && !ACTIVE.has(r.status)) return false;
    if (filter === 'finished' && !FINISHED.has(r.status)) return false;
    if (!words.length) return true;
    const flow = flowForRun(r);
    const hay = [r.id, r.flowId, flow?.name, r.status, r.outcome, runTask(r), runRepo(r)?.name, runRepo(r)?.path, ...Object.values(F.obj(r.bindings)).map((sid) => { const s = sessionById(sid); return s ? `${F.sessionTitle(s)} ${s.topic?.label || ''}` : sid; })].filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

// ------------------------------------------------------------------ detail parts
function latestChecksByStep(run) {
  const by = new Map();
  for (const h of F.arr(run.history)) if (h?.event === 'checks' && Array.isArray(h.checks)) by.set(h.step, { ts: h.ts, checks: h.checks });
  return by;
}

function checkResult(c, key) {
  const state = c.skipped ? 'skipped' : c.pass ? 'pass' : 'fail';
  const glyph = state === 'pass' ? icon('check', 14) : state === 'fail' ? icon('x', 14) : raw('<span class="skip-dash" aria-hidden="true">–</span>');
  const open = !!st.ui.runs.open[key];
  return html`<li class="${cls('cres', `cres-${state}`)}">
    <button type="button" class="cres-btn" data-act="toggle-check" data-k="${key}" aria-expanded="${open ? 'true' : 'false'}"${c.detail ? '' : raw(' disabled')}>
      <span class="cres-glyph">${glyph}</span><span class="cres-label">${c.label || c.id}</span><span class="cres-state">${state === 'pass' ? 'passed' : state === 'fail' ? 'failed' : 'skipped'}</span>${c.ms ? html`<span class="dim">${F.duration(c.ms)}</span>` : ''}${c.detail ? icon(open ? 'chevD' : 'chevR', 14) : ''}
    </button>
    ${open && c.detail ? html`<pre class="cres-detail">${c.detail}</pre>` : ''}
  </li>`;
}

function checksSection(run, flow) {
  const by = latestChecksByStep(run);
  const steps = F.arr(flow?.steps).filter((s) => F.arr(s.checks).length || by.has(s.id));
  if (!steps.length) return '';
  const cur = F.arr(flow?.steps).find((s) => s.id === run.step);
  return html`<section class="run-checks">
    ${secHead('Checks', { level: 3, actions: run.status === 'running' && F.arr(cur?.checks).length ? btn('Retry checks', { act: 'run-retry', data: { id: run.id }, ic: 'retry', size: 'sm', variant: 'ghost', busyKey: `retry:${run.id}`, title: `Re-run the checks of ${cur.label || cur.id}` }) : null })}
    <div class="checkgrid">${steps.map((s) => {
      const got = by.get(s.id);
      return html`<div class="${cls('checkstep', run.step === s.id && 'is-cur')}"><p class="checkstep-head"><span class="strong">${s.label || s.id}</span>${got ? html`<span class="dim">${timeAgo(got.ts)}</span>` : html`<span class="dim">not run yet</span>`}</p>
        ${got ? html`<ul class="cres-list">${got.checks.map((c, i) => checkResult(c, `${run.id}:${s.id}:${i}`))}</ul>` : html`<p class="dim">${F.arr(s.checks).join(', ')}</p>`}</div>`;
    })}</div>
  </section>`;
}

function histItem(h, run, flow, i, isLast) {
  const step = F.arr(flow?.steps).find((s) => s.id === h.step);
  const stepName = step?.label || h.step || '';
  const s = h.sessionId ? sessionById(h.sessionId) : null;
  const who = h.sessionId ? sessionChip(h.sessionId, { showStatus: false }) : '';
  const key = `${run.id}:h${i}`;
  const open = !!st.ui.runs.open[key];
  const msg = (text, clampAt = 600) => {
    if (!text) return '';
    const long = String(text).length > clampAt;
    return html`<div class="${cls('hist-msg', 'md', long && !open && 'is-clamped')}">${raw(md(text))}</div>${long ? html`<button type="button" class="linkbtn" data-act="toggle-check" data-k="${key}" aria-expanded="${open ? 'true' : 'false'}">${open ? 'Show less' : 'Show the whole message'}</button>` : ''}`;
  };
  let title;
  let body = '';
  switch (h.event) {
    case 'started': title = html`Run started at <strong>${stepName}</strong>`; break;
    case 'delivered':
      title = html`<strong>${stepName}</strong> prompt delivered to ${who || 'a session'}${h.transport ? html` ${transportChip(h.transport, { queued: F.isQueuedTransport(h.transport) })}` : ''}`;
      body = h.message ? html`<details class="hist-prompt"><summary>Prompt</summary>${msg(h.message, 100000)}</details>` : '';
      break;
    case 'message':
      title = html`${who || (s ? F.sessionTitle(s) : 'The session')} answered on <strong>${stepName}</strong>`;
      body = msg(h.message);
      break;
    case 'checks': {
      const list = F.arr(h.checks);
      const failed = list.filter((c) => !c.pass && !c.skipped).length;
      title = html`Checks on <strong>${stepName}</strong>: ${failed ? html`<span class="err-text">${failed} failed</span>` : `${list.filter((c) => c.pass).length} passed`}${list.some((c) => c.skipped) ? `, ${list.filter((c) => c.skipped).length} skipped` : ''}`;
      body = html`<ul class="cres-list">${list.map((c, k) => checkResult(c, `${key}:${k}`))}</ul>`;
      break;
    }
    case 'routed': {
      const to = F.arr(flow?.steps).find((x) => x.id === h.route?.to);
      title = html`<strong>${stepName}</strong> ${icon('chevR', 14)} <strong>${to?.label || h.route?.to || '?'}</strong> <span class="chip chip-by">by ${h.route?.by || 'hub'}</span>`;
      body = h.route?.reason ? html`<p class="hist-reason">${h.route.reason}</p>` : '';
      break;
    }
    default: {
      title = html`<span class="strong">${F.humanize(h.event || 'event')}</span>${h.role ? html` · ${roleLabel(flow, h.role)}` : ''}${stepName ? html` on <strong>${stepName}</strong>` : ''}${who ? html` ${who}` : ''}`;
      const note = h.message || h.note;
      body = note ? (String(note).includes('\n') ? html`<pre class="launch-error">${note}</pre>` : html`<p class="hist-reason">${note}</p>`) : '';
    }
  }
  return html`<li class="${cls('hist', `hist-${h.event || 'other'}`, isLast && 'is-last')}" data-key="${key}">
    <span class="hist-dot" aria-hidden="true"></span>
    <div class="hist-main"><p class="hist-title">${title}</p>${body}</div>
    <time class="hist-time" title="${F.stamp(h.ts)}">${F.clock(h.ts)}</time>
  </li>`;
}

function launchInfo(L) {
  if (!L) return '';
  const [label, kind] = LAUNCH_CHIP[L.state] || [L.state || '?', 'muted'];
  const resume = L.sessionId ? (L.agent === 'claude' ? `claude --resume ${L.sessionId.replace(/^claude:/, '')}` : `codex resume ${L.sessionId.replace(/^codex:/, '')}`) : null;
  return html`<div class="launch-info">
    <p class="launch-line">${chip(`fresh ${L.provider || L.agent}`, 'muted')}${chip(label, kind)}${L.pid ? html`<span class="mono dim">pid ${L.pid}</span>` : ''}${L.sandbox ? html`<span class="dim">sandbox <span class="mono">${L.sandbox}</span></span>` : ''}${L.permissionMode ? html`<span class="dim">mode <span class="mono">${L.permissionMode}</span></span>` : ''}${L.exit ? html`<span class="dim">exited ${L.exit.code ?? L.exit.signal ?? ''}${L.killed ? ` (${L.killed.why})` : ''}</span>` : ''}</p>
    <p class="dim mono launch-cwd" title="${L.cwd}">${F.shortPath(L.cwd)}</p>
    ${L.assisted && /^(codex:\/\/threads\/new|claude:\/\/code\/new)\?/.test(String(L.url || '')) && L.state === 'awaiting-user' ? html`<p class="launch-line"><a class="btn btn-primary btn-sm" href="${L.url}">Open in ${APP_NAME[L.provider] || 'the app'}</a><span class="dim">Opens a new task with the folder and a startup prompt filled in. ${L.provider === 'claude-desktop' ? 'Confirm the folder, then press Send.' : 'Press Send.'} The role joins once that prompt reaches the hub.</span></p>` : ''}
    ${L.error ? html`<pre class="launch-error">${L.error}</pre>` : ''}
    ${L.logFile ? html`<p class="dim">log <span class="mono">${F.shortPath(L.logFile)}</span></p>` : ''}
    ${resume && L.state === 'registered' && !L.assisted ? html`<p class="dim">resume <span class="mono">${resume}</span></p>` : ''}
  </div>`;
}

/** Which roles are held between steps: a fresh CLI role by its own launch setting, a desktop role never, a bound session by the run's hold. */
export function roleHeld(run, role) {
  const L = run.launch?.[role];
  if (L) return !L.assisted && L.hold !== false;
  return !!run.hold;
}
function holdSummary(run, flow) {
  const roles = Object.keys(F.obj(flow?.roles)).length ? Object.keys(F.obj(flow.roles)) : Object.keys(F.obj(run.bindings));
  const held = roles.filter((r) => roleHeld(run, r));
  const text = !held.length ? 'off' : held.length === roles.length ? 'on for every role' : `on for ${held.map((r) => roleLabel(flow, r).toLowerCase()).join(', ')}; off for ${roles.filter((r) => !held.includes(r)).map((r) => roleLabel(flow, r).toLowerCase()).join(', ')}`;
  return html`<p class="dim">Held between steps: <strong>${text}</strong></p>`;
}

function castList(run, flow) {
  const roles = Object.keys(F.obj(flow?.roles)).length ? Object.keys(F.obj(flow.roles)) : Object.keys(F.obj(run.bindings));
  return html`<ul class="cast-list">${roles.map((role) => {
    const sid = run.bindings?.[role];
    const L = run.launch?.[role];
    const s = sid ? sessionById(sid) : null;
    const expecting = run.expecting?.sessionId && run.expecting.sessionId === sid;
    return html`<li class="${cls('cast-row', expecting && 'is-expecting')}"><span class="cast-role-l">${roleLabel(flow, role)}</span>${sid ? sessionChip(sid) : html`<span class="dim">${L ? 'not registered yet' : 'unbound'}</span>`}${expecting ? html`<span class="chip chip-live">${lamp('working')}its turn</span>` : ''}${roleHeld(run, role) ? chip('held between steps', 'muted') : ''}
      ${L?.assisted ? html`${s?.model ? modelInfo(s, { requested: null }) : ''}<span class="dim" title="The hub cannot set a desktop app's model">${s?.model ? '(chosen in the app)' : 'model chosen in the app'}</span>` : modelInfo(s, { requested: L ? L.model || null : undefined })}
      ${launchInfo(L)}</li>`;
  })}</ul>`;
}

function workspaceSection(run) {
  const W = run.workspace;
  if (!W) return '';
  const STATE = { created: ['created', 'done'], planned: ['not created yet', 'muted'], failed: ['failed', 'attn'], 'not-created': ['not created', 'muted'] };
  const residue = (r) => (r && (r.branch || r.path || r.registered) ? `left behind: ${[r.registered ? 'a registered worktree' : r.path ? 'the folder' : null, r.branch ? 'the branch' : null].filter(Boolean).join(' and ')}` : r ? 'nothing left behind' : '');
  return html`<section class="run-workspace">
    ${secHead('Workspace', { level: 3, meta: W.mode === 'shared-worktree' ? 'one new worktree shared by the fresh roles' : 'a new worktree per fresh role' })}
    <p class="dim">Repository <span class="mono" title="${W.root}">${F.shortPath(W.root)}</span> · from <span class="mono">${W.base}</span>${W.baseCommit ? html` <span class="mono dim">(${String(W.baseCommit).slice(0, 8)})</span>` : ''}</p>
    <ul class="ws-trees">${F.arr(W.trees).map((t) => { const [label, kind] = STATE[t.state] || [t.state, 'muted']; return html`<li><span class="strong">${F.arr(t.roles).map((r) => roleLabel(flowForRun(run), r)).join(' + ')}</span>${icon('branch', 13)}<span class="mono">${t.branch}</span>${chip(label, kind)}<span class="mono dim ws-path" title="${t.path}">${F.shortPath(t.path)}</span>${t.error ? html`<span class="err-text">${t.error}</span>` : ''}${t.residue ? html`<span class="dim">${residue(t.residue)}</span>` : ''}</li>`; })}</ul>
    <p class="field-hint">Worktrees and branches stay after the run ends; the hub never removes or merges them. Merge the branches yourself, or remove the trees from Repos.</p>
  </section>`;
}

// ------------------------------------------------------------------ messages (hook archive + transcript cache)
const PREVIEW_LINES = 3;

function summaryBlock(it) {
  const s = it.summary;
  if (!s) return '';
  if (s.status === 'done') return html`<div class="hubsum"><p class="hubsum-head">${icon('sum', 14)}<span class="strong">Hub summary</span><span class="chip chip-ai" title="${`Written by the hub's LLM${s.model ? ` (${s.model})` : ''}, not by the agent`}">AI${s.model ? html` · ${F.modelShort(s.model)}` : ''}</span></p><p class="hubsum-text">${s.text}</p></div>`;
  if (s.status === 'pending') return html`<p class="hubsum hubsum-state dim">${icon('refresh', 14, 'spin')} Hub summary pending…</p>`;
  if (s.status === 'deferred') return html`<p class="hubsum hubsum-state dim">${icon('clock', 14)} Hub summary waits: the hub has many queued. It is asked for again when this page reloads.</p>`;
  if (s.status === 'error') return html`<p class="hubsum hubsum-state"><span class="err-text">${icon('alert', 14)} Hub summary failed${s.error ? `: ${s.error}` : ''}.</span> <button type="button" class="linkbtn" data-act="summary-retry" data-id="${it.id}">Retry</button></p>`;
  if (s.status === 'unavailable') return html`<p class="hubsum hubsum-state dim" title="${s.error || ''}">${icon('info', 14)} No hub summary: the hub's LLM is off.</p>`;
  return '';
}

function archiveItem(it, page, tab, a, runId) {
  const sess = page.sessions?.[it.sessionId] || {};
  const agent = it.agent || sess.agent || String(it.sessionId || '').split(':')[0];
  const key = `${tab}:${it.id}`;
  const open = !!a.open[key];
  const conversational = tab === 'messages' ? ['user', 'assistant', 'partner', 'hub'].includes(it.kind) : it.kind === 'text';
  const SHOW = 50_000; // display limit only: the archive keeps the full text (link below)
  const fullText = String(it.text || '');
  const text = fullText.length > SHOW ? fullText.slice(0, SHOW) : fullText;
  const lines = text.split('\n').length;
  const hasSummary = it.summary?.status === 'done';
  // With a hub summary on top, the original shows as a short preview; without one, long texts still fold.
  const long = hasSummary ? text.length > 320 || lines > PREVIEW_LINES : text.length > 1200 || lines > 16;
  const who = html`${agentMark(agent)}<span class="strong">${it.role ? roleLabel(null, it.role) : F.agentLabel(agent)}</span>${sess.forgotten ? chip('forgotten session', 'muted') : sess.name ? html`<span class="dim">${F.clip(sess.name, 40)}</span>` : ''}`;
  const tag = tab === 'messages'
    ? html`${chip(F.KIND_LABEL[it.kind] || it.kind, 'muted')}${it.transport ? transportChip(it.transport, { queued: F.isQueuedTransport(it.transport) }) : ''}${it.meta?.launchReady ? chip('startup turn, not routed', 'muted') : ''}${it.meta?.from && it.kind === 'partner' ? chip('relayed turn', 'muted', 'This step prompt carries another role’s message; its hub summary is on the original') : ''}`
    : html`${chip(`${it.entryRole || ''} ${it.kind || ''}`.trim(), 'muted')}${it.source === 'stop-hook' ? chip('from Stop hook', 'state', 'The transcript file did not (yet) contain this final message; the hub kept the Stop hook text') : ''}${it.isError ? chip('error', 'attn') : ''}`;
  // A plain link sends no Authorization header: carry the page's token (the hub also accepts ?token=).
  const href = `${tab === 'messages' ? `/api/messages/${it.id}` : `/api/runs/${encodeURIComponent(runId)}/transcript/${it.id}`}${apiToken ? `?token=${encodeURIComponent(apiToken)}` : ''}`;
  const truncated = fullText.length > text.length ? html`<p class="dim">Showing ${F.num(text.length)} of ${F.num(fullText.length)} characters. <a href="${href}" target="_blank" rel="noopener">Open the full entry</a></p>` : '';
  const body = conversational
    ? html`<div class="${cls('hist-msg', 'md', long && !open && (hasSummary ? 'is-preview' : 'is-clamped'))}"${hasSummary ? raw(' aria-label="Original message"') : ''}>${raw(md(text))}</div>`
    : html`<pre class="${cls('arch-pre', long && !open && 'is-clamped')}">${text}</pre>`;
  const label = hasSummary ? (open ? 'Collapse original' : 'Expand original') : (open ? 'Show less' : 'Show everything');
  return html`<li class="${cls('arch-item', `arch-${it.kind}`)}" data-key="${key}">
    <p class="arch-head">${who}${tag}<span class="grow"></span><time title="${F.stamp(it.ts)}">${F.clock(it.ts)}</time></p>
    ${summaryBlock(it)}
    ${hasSummary ? html`<p class="arch-orig-label dim">Original</p>` : ''}
    ${body}${truncated}
    ${long ? html`<button type="button" class="linkbtn" data-act="arch-toggle" data-run="${runId}" data-k="${key}" aria-expanded="${open ? 'true' : 'false'}">${label}</button>` : ''}
  </li>`;
}

function archiveList(run, a, tab, page) {
  const isOpen = (k) => !!st.ui.conv.groups[k];
  const toolOpen = (k) => !!st.ui.conv.tools[k];
  const flow = flowForRun(run);
  // Whose calls: the role (or the agent, outside a role) with its agent mark, on every group and row.
  const attribution = (w) => html`<span class="tool-who" title="${w.sessionId || ''}">${agentMark(w.agent)}<span>${w.role ? roleLabel(flow, w.role) : F.agentLabel(w.agent)}</span></span>`;
  if (tab === 'messages') {
    const items = page.items.map((it) => (it.kind === 'tool' ? { type: 'tool', tool: toolFromMessage(it, { prefix: 'a', runId: run.id }) } : it.kind === 'event' ? { type: 'event', key: `a${it.id}`, ts: it.ts, text: it.text, who: { sessionId: it.sessionId, role: it.role, agent: String(it.sessionId || '').split(':')[0] } } : { type: 'msg', it }));
    return foldTools(items, { render: (x) => archiveItem(x.it, page, tab, a, run.id), groupKey: (x) => `a${x.tool?.key || x.key}`, isOpen, toolOpen, listItems: true, attribution });
  }
  return foldTools(itemsFromTranscript(page.items, { prefix: 't', runId: run.id }), { render: (x) => archiveItem(x.entry, page, tab, a, run.id), groupKey: (x) => `t${x.tool?.key || x.key}`, isOpen, toolOpen, listItems: true, attribution });
}

function archiveSection(run) {
  const a = st.runArchive[run.id];
  const tab = a?.tab || 'messages';
  const page = a?.[tab];
  const tabBtn = (v, label) => html`<button type="button" class="${cls('seg-btn', tab === v && 'is-on')}" data-act="arch-tab" data-run="${run.id}" data-v="${v}" aria-pressed="${tab === v ? 'true' : 'false'}">${label}</button>`;
  let body;
  if (!page || (!page.loaded && !page.error)) body = skeleton(3);
  else if (page.error && !page.items.length) body = empty("Couldn't load the run archive.", page.error, btn('Try again', { act: 'arch-reload', data: { run: run.id } }));
  else if (!page.items.length) body = html`<p class="dim">${tab === 'messages' ? 'No messages recorded for this run yet.' : 'No transcript entries cached yet. They are copied from each bound session’s transcript after its turns end.'}</p>`;
  else {
    const tools = page.items.filter((it) => (tab === 'messages' ? it.kind === 'tool' : it.kind === 'tool_use')).length;
    // "Load older" sits outside the list: folding or hiding tool calls can never hide it.
    body = html`<div class="arch-pager">${page.hasMore ? btn(page.loading ? 'Loading…' : 'Load older', { act: 'arch-older', data: { run: run.id }, size: 'sm', variant: 'ghost', disabled: page.loading }) : html`<span class="dim">Beginning of the run.</span>`}<span class="dim">${F.num(page.items.length)} loaded${page.total != null ? ` of ${F.num(page.total)}` : ''}${tools ? ` · ${F.plural(tools, 'tool call')}` : ''}</span></div>
    <ol class="archlist">${archiveList(run, a, tab, page)}</ol>`;
  }
  return html`<section class="run-archive">
    <div class="arch-bar"><div class="seg seg-sm" role="group" aria-label="Archive">${tabBtn('messages', 'Hook messages')}${tabBtn('transcript', 'Transcript')}</div>${toolSwitches()}<span class="grow"></span>${page?.loading ? html`<span class="dim">${icon('refresh', 14, 'spin')} loading</span>` : ''}</div>
    <p class="field-hint">${tab === 'messages' ? 'Every prompt, reply, tool call and hub delivery of the bound sessions, in full, from the hub’s own archive. Long messages carry a hub summary written by the hub’s LLM; the original is always kept.' : 'Text and tool entries copied from the bound sessions’ transcripts while they were in this run. Final messages the transcript had not flushed yet are kept from the Stop hook.'}</p>
    ${body}
  </section>`;
}

// ------------------------------------------------------------------ actions bar + composer
function runActions(run, flow) {
  if (run.status === 'starting') return html`<div class="run-actions">${btn('Stop run', { act: 'run-stop', data: { id: run.id }, ic: 'stop', size: 'sm', variant: 'danger', busyKey: `stop:${run.id}`, title: 'Stops the run and the sessions it launched' })}</div>`;
  if (run.status !== 'running') return '';
  const roles = Object.keys(F.obj(run.bindings));
  const steps = F.arr(flow?.steps);
  const u = st.ui.runs;
  const advanceTo = steps.some((s) => s.id === u.advanceTo) ? u.advanceTo : '';
  return html`<div class="run-actions">
    ${btn('Stop run', { act: 'run-stop', data: { id: run.id }, ic: 'stop', size: 'sm', variant: 'danger', busyKey: `stop:${run.id}` })}
    ${roles.length === 2 ? btn('Swap roles', { act: 'run-swap', data: { id: run.id, a: roles[0], b: roles[1] }, ic: 'swap', size: 'sm', title: `${roleLabel(flow, roles[0])} ↔ ${roleLabel(flow, roles[1])}`, busyKey: `swap:${run.id}` }) : roles.length > 2 ? html`<span class="inline-form">
      <select class="input input-sm" aria-label="First role" data-bind="ui.runs.swapA">${roles.map((r) => html`<option value="${r}"${u.swapA === r ? raw(' selected') : ''}>${roleLabel(flow, r)}</option>`)}</select>
      <span class="dim">↔</span>
      <select class="input input-sm" aria-label="Second role" data-bind="ui.runs.swapB">${roles.map((r) => html`<option value="${r}"${(u.swapB || roles[1]) === r ? raw(' selected') : ''}>${roleLabel(flow, r)}</option>`)}</select>
      ${btn('Swap', { act: 'run-swap', data: { id: run.id }, ic: 'swap', size: 'sm' })}</span>` : ''}
    <span class="inline-form">
      <select class="input input-sm" aria-label="Step to advance to" data-bind="ui.runs.advanceTo" data-rerender>
        <option value=""${!advanceTo ? raw(' selected') : ''}>Advance to step…</option>
        ${steps.filter((s) => s.id !== run.step).map((s) => html`<option value="${s.id}"${advanceTo === s.id ? raw(' selected') : ''}>${s.label || s.id}${s.terminal ? ' (ends the run)' : ''}</option>`)}
      </select>
      ${btn('Advance', { act: 'run-advance', data: { id: run.id }, ic: 'skip', size: 'sm', disabled: !advanceTo, busyKey: `advance:${run.id}` })}
    </span>
  </div>`;
}

/** The composer's draft and target role belong to one run: switching runs never carries them over. */
export function runCompose(runId) { return st.ui.runs.compose[runId] || (st.ui.runs.compose[runId] = { role: '', text: '' }); }

function messageRole(run, flow) {
  const roles = Object.keys(F.obj(run.bindings));
  if (!roles.length) return '';
  const c = runCompose(run.id);
  const role = roles.includes(c.role) ? c.role : roles[0];
  const busy = isBusy(`runmsg:${run.id}`);
  return html`<form class="composer composer-run" data-submit="run-message" data-id="${run.id}" data-key="${`compose-${run.id}`}">
    <div class="composer-row">
      <label class="inline-field"><span>Message the</span><select class="input input-sm" data-bind="${`ui.runs.compose.${run.id}.role`}" data-rerender>${roles.map((r) => html`<option value="${r}"${r === role ? raw(' selected') : ''}>${roleLabel(flow, r)}</option>`)}</select></label>
      ${sessionChip(run.bindings[role])}<span class="dim">in run <span class="mono">${run.id}</span></span>
    </div>
    <textarea class="input composer-text" rows="2" data-bind="${`ui.runs.compose.${run.id}.text`}" data-rerender data-enter-submit placeholder="${`An ad-hoc instruction for the ${roleLabel(flow, role).toLowerCase()}, sent inside this run`}" aria-label="Message">${c.text}</textarea>
    <div class="composer-foot"><span class="composer-note">Delivered like a hub message; the run's routing is not changed.</span><span class="grow"></span><button type="submit" class="btn btn-primary btn-sm"${busy || !c.text.trim() ? raw(' disabled') : ''}>${icon('send')}<span>${busy ? 'Sending…' : 'Send'}</span></button></div>
  </form>`;
}

// ------------------------------------------------------------------ detail
function runDetail(run) {
  const flow = flowForRun(run);
  const entry = st.runDetails[run.id];
  const hasHistory = Array.isArray(run.history);
  const history = F.arr(run.history);
  const step = F.arr(flow?.steps).find((s) => s.id === run.step);
  const params = Object.entries(F.obj(run.params));
  const ended = F.toMs(run.endedAt);
  const task = runTask(run);
  const tab = ['messages', 'history', 'flow'].includes(st.ui.runs.tab) ? st.ui.runs.tab : 'messages';
  const tabBtn = (v, label, count = null) => html`<button type="button" role="tab" id="${`runtab-${v}`}" class="${cls('tab', tab === v && 'is-on')}" data-act="run-tab" data-v="${v}" aria-selected="${tab === v ? 'true' : 'false'}" aria-controls="run-tabpanel">${label}${count != null ? html` <span class="count">${count}</span>` : ''}</button>`;
  let panel;
  if (tab === 'history') panel = html`<section class="run-history">${entry?.loading ? html`<p class="dim">${icon('refresh', 14, 'spin')} updating</p>` : ''}${hasHistory ? (history.length ? html`<ol class="histlist">${history.map((h, i) => histItem(h, run, flow, i, i === history.length - 1))}</ol>` : html`<p class="dim">Nothing has happened yet.</p>`) : entry?.error ? empty("Couldn't load the run history.", entry.error, btn('Try again', { act: 'run-reload', data: { id: run.id } })) : skeleton(4)}</section>`;
  else if (tab === 'flow') panel = html`<div class="panel panel-flush">${flow ? flowDiagram(flow, { run, key: `run-${run.id}` }) : empty(`Flow “${run.flowId}” is not available.`, 'The run continues; only the picture is missing.')}</div>
      ${flow ? html`<details class="disclosure"><summary>Steps and routes as text</summary>${routesText(flow)}</details>` : ''}
      <section>${secHead('Parameters', { level: 3 })}${params.length ? kv(params.map(([k, v]) => [flow?.params?.[k]?.label || F.humanize(k), typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v ?? ''), typeof v !== 'string' || String(v).length < 60])) : html`<p class="dim">No parameters.</p>`}</section>`;
  else panel = html`${archiveSection(run)}${run.status === 'running' ? messageRole(run, flow) : ''}`;
  return html`<section class="run-detail" aria-labelledby="run-title">
    <header class="detail-head">
      <div class="detail-id"><h2 id="run-title" class="detail-title">${flow?.name || run.flowId}</h2><span class="mono dim">${run.id}</span>${statusChip(run)}</div>
      ${runActions(run, flow)}
    </header>
    ${task ? html`<p class="run-task" title="${task}">${F.clip(task, 400)}</p>` : ''}
    ${run.status === 'failed' && history.some((h) => h.event === 'launch-failed') ? html`<div class="banner banner-attn" role="alert">${icon('alert')}<div><strong>The run could not start</strong><pre class="launch-error">${history.find((h) => h.event === 'launch-failed')?.note || ''}</pre><p>Every process it launched was stopped; no session was left running unbound.</p></div></div>` : ''}
    <p class="detail-desc">${run.status === 'starting'
      ? html`Launching ${F.plural(Object.keys(F.obj(run.launch)).length, 'fresh session')}: ${Object.values(F.obj(run.launch)).filter((L) => L.state === 'registered').length} registered so far. The first step starts once every role has registered.`
      : run.status === 'running'
      ? html`At <strong>${step?.label || run.step || '?'}</strong>${run.expecting?.sessionId ? html`, waiting on ${sessionChip(run.expecting.sessionId, { showStatus: false })}` : ''}. Started ${timeAgo(run.createdAt)}${Date.now() - (F.toMs(run.createdAt) || Date.now()) > 60e3 ? `, running for ${F.since(run.createdAt)}` : ''}.`
      : html`Ended at <strong>${step?.label || run.step || '?'}</strong>${run.outcome ? html` with outcome <strong>${run.outcome}</strong>` : ''}${ended ? html` ${timeAgo(ended)} after ${F.duration(ended - (F.toMs(run.createdAt) || ended))}` : ''}.`}</p>
    ${flow ? html`<div class="run-strip">${pipelineStrip(flow, run)}</div>` : ''}
    <div class="detail-grid">
      <section>${secHead('Roles', { level: 3 })}${castList(run, flow)}${holdSummary(run, flow)}</section>
      ${workspaceSection(run) || html`<section>${checksSection(run, flow) || html`${secHead('Checks', { level: 3 })}<p class="dim">This flow has no checks.</p>`}</section>`}
    </div>
    ${run.workspace ? checksSection(run, flow) : ''}
    <div class="tabs run-tabs" role="tablist" aria-label="Run">${tabBtn('messages', 'Messages', st.runArchive[run.id]?.messages?.total ?? null)}${tabBtn('history', 'History', hasHistory ? history.length : null)}${tabBtn('flow', 'Flow & parameters')}</div>
    <div id="run-tabpanel" role="tabpanel" aria-labelledby="${`runtab-${tab}`}">${panel}</div>
  </section>`;
}

export function renderRuns() {
  const u = st.ui.runs;
  const filter = ['all', 'active', 'finished'].includes(u.filter) ? u.filter : 'all';
  const all = st.runs;
  const list = filteredRuns();
  const sel = st.route.id ? runById(st.route.id) : list[0] || null;
  const active = all.filter((r) => ACTIVE.has(r.status)).length;
  const seg = (v, label, n = null) => html`<button type="button" class="${cls('seg-btn', filter === v && 'is-on')}" data-act="runs-filter" data-v="${v}" aria-pressed="${filter === v ? 'true' : 'false'}">${label}${n ? html` <span class="count">${n}</span>` : ''}</button>`;
  const head = html`<div class="view-head"><p class="dim">${F.plural(all.length, 'run')}${active ? html` · ${lamp('working')} ${active} active` : ''}</p><span class="grow"></span>${btn('Flow definitions', { act: 'go-flows', ic: 'flows', variant: 'ghost', size: 'sm' })}${st.flows.length ? btn('Start a run', { act: 'open-start-run', ic: 'play', variant: 'primary', size: 'sm' }) : ''}</div>`;
  if (!all.length) {
    return html`<div class="view-pad">${head}${st.booted ? empty('No runs yet.', st.flows.length ? 'A run binds each role of a flow to a session and drives the steps between them.' : 'This hub does not offer flows yet.', st.flows.length ? btn('Start a run', { act: 'open-start-run', ic: 'play', variant: 'primary' }) : null) : skeleton(4)}</div>`;
  }
  return html`<div class="view-pad flows-view">${head}
    <div class="split">
      <aside class="split-list" aria-label="Runs">
        <div class="runs-tools">
          <div class="seg seg-sm" role="group" aria-label="Show">${seg('all', 'All')}${seg('active', 'Active', active)}${seg('finished', 'Finished')}</div>
          <label class="search-field">${icon('search', 14)}<input class="input input-sm" type="search" placeholder="Task, repo, flow, id" aria-label="Search runs" data-bind="ui.runs.q" data-rerender data-search value="${u.q}"></label>
        </div>
        <ul class="runlist">${list.length ? list.map((r) => runItem(r, sel && r.id === sel.id)) : html`<li class="picker-empty">${u.q.trim() ? 'No run matches.' : filter === 'active' ? 'No active runs.' : 'No finished runs.'}</li>`}</ul>
      </aside>
      ${sel ? runDetail(sel) : st.route.id
        ? html`<section class="run-detail">${empty(`No run called “${st.route.id}”.`, null, html`<a class="btn" href="#/runs">Show all runs</a>`)}</section>`
        : html`<section class="run-detail">${empty(u.q.trim() ? `No run matches “${u.q.trim()}”.` : filter === 'active' ? 'No active runs.' : 'No finished runs.', u.q.trim() || filter !== 'all' ? 'Clear the search or show all runs.' : null, btn('Show all runs', { act: 'runs-show-all' }))}</section>`}
    </div>
  </div>`;
}

// ------------------------------------------------------------------ actions
async function runPost(id, action, body, label, busyKey, ok) {
  const r = await attempt(label, () => api(`/api/runs/${enc(id)}/${action}`, { method: 'POST', body: body || {} }), { busy: busyKey, ok });
  if (r.ok) {
    if (r.value && typeof r.value === 'object' && r.value.id === id) {
      const cur = st.runDetails[id] || (st.runDetails[id] = { data: null, loading: false, error: null });
      cur.data = { ...(cur.data || {}), ...r.value };
    } else {
      loadRun(id);
    }
    refreshSoon();
    invalidate();
  }
  return r;
}

/** What stopping a run does to each role: launched CLI processes end, every other session stays. */
function stopBody(run) {
  const flow = flowForRun(run);
  const roles = Object.keys(F.obj(flow?.roles)).length ? Object.keys(F.obj(flow.roles)) : Object.keys(F.obj(run?.bindings));
  const name = (role) => { const sid = run.bindings?.[role]; const s = sid ? sessionById(sid) : null; return html`<strong>${roleLabel(flow, role)}</strong>${s ? html` (${F.sessionTitle(s)})` : ''}`; };
  const ended = (L) => !L || L.exit || L.killed || L.state === 'failed' || L.state === 'cancelled';
  const launched = roles.filter((r) => run.launch?.[r] && !run.launch[r].assisted && !ended(run.launch[r]));
  const stay = roles.filter((r) => !launched.includes(r) && run.bindings?.[r]);
  const starting = run.status === 'starting';
  return html`<p>The hub stops routing and releases held Stop hooks.</p>
    ${launched.length ? html`<p class="dlg-k">${starting ? 'Stopped now' : 'End'} (started by this run):</p><ul class="dlg-list">${launched.map((r) => html`<li>${name(r)} — ${starting ? 'its CLI process is terminated.' : `its ${run.launch[r].agent === 'claude' ? 'claude -p' : 'codex exec'} process finishes its turn and exits; resume it later with ${run.launch[r].agent === 'claude' ? 'claude --resume' : 'codex resume'}.`}</li>`)}</ul>` : ''}
    ${stay.length ? html`<p class="dlg-k">Stay available (not started by this run):</p><ul class="dlg-list">${stay.map((r) => html`<li>${name(r)} — ${run.launch?.[r]?.assisted ? 'the desktop app keeps its thread open.' : 'the session keeps running and keeps its work; it just gets no more steps.'}</li>`)}</ul>` : ''}
    ${run.workspace ? html`<p class="dim">The run's worktrees and their changes are kept.</p>` : ''}`;
}

export const runsActions = {
  'runs-filter': (el) => { st.ui.runs.filter = el.dataset.v; invalidate(); },
  'runs-show-all': () => { st.ui.runs.filter = 'all'; st.ui.runs.q = ''; invalidate(); },
  'run-tab': (el) => { st.ui.runs.tab = el.dataset.v; savePref('runTab', el.dataset.v); invalidate(); },
  'go-flows': () => { location.hash = '#/flows'; },
  'arch-tab': (el) => { const a = runArchive(el.dataset.run); a.tab = el.dataset.v; if (!a[a.tab].loaded) loadRunArchive(el.dataset.run, a.tab); invalidate(); },
  'arch-older': (el) => { const a = runArchive(el.dataset.run); loadRunArchive(el.dataset.run, a.tab, { older: true }); },
  'arch-reload': (el) => { const a = runArchive(el.dataset.run); loadRunArchive(el.dataset.run, a.tab); },
  'arch-toggle': (el) => { const a = runArchive(el.dataset.run); a.open[el.dataset.k] = !a.open[el.dataset.k]; invalidate(); },
  'summary-retry': (el) => requestSummary(Number(el.dataset.id)),
  'toggle-check': (el) => { const k = el.dataset.k; st.ui.runs.open[k] = !st.ui.runs.open[k]; invalidate(); },
  'run-reload': (el) => loadRun(el.dataset.id),
  'run-stop': (el) => {
    const run = runById(el.dataset.id);
    openDialog({ type: 'confirm', title: `Stop run ${el.dataset.id}?`, body: run ? stopBody(run) : 'The hub stops routing and releases any held Stop hooks.', confirm: 'Stop run', danger: true, onConfirm: 'run-stop-confirm', data: { id: el.dataset.id } });
  },
  'run-stop-confirm': async (dlg) => (await runPost(dlg.data.id, 'stop', {}, 'Stop run', `stop:${dlg.data.id}`, `Run ${dlg.data.id} stopped`)).ok,
  'run-swap': async (el) => {
    const id = el.dataset.id;
    const run = runById(id);
    const roles = Object.keys(F.obj(run?.bindings));
    const a = el.dataset.a || st.ui.runs.swapA || roles[0];
    const b = el.dataset.b || st.ui.runs.swapB || roles[1];
    if (!a || !b || a === b) { toast('Pick two different roles to swap.', { kind: 'error' }); return; }
    const flow = flowForRun(run);
    await runPost(id, 'swap', { a, b }, 'Swap roles', `swap:${id}`, `Swapped ${roleLabel(flow, a)} and ${roleLabel(flow, b)}`);
  },
  'run-advance': (el) => {
    const id = el.dataset.id;
    const run = runById(id);
    const flow = flowForRun(run);
    const stepId = st.ui.runs.advanceTo;
    const step = F.arr(flow?.steps).find((s) => s.id === stepId);
    if (!step) return;
    const sid = run?.bindings?.[step.role];
    openDialog({ type: 'confirm', title: `Advance to ${step.label || step.id}?`, body: step.terminal ? 'This ends the run now.' : `The hub routes the run to ${step.label || step.id} immediately and delivers its prompt to ${sid ? F.sessionTitle(sessionById(sid) || { id: sid }) : 'the bound session'}.`, confirm: 'Advance now', onConfirm: 'run-advance-confirm', data: { id, stepId } });
  },
  'run-advance-confirm': async (dlg) => {
    const r = await runPost(dlg.data.id, 'advance', { stepId: dlg.data.stepId }, 'Advance', `advance:${dlg.data.id}`, 'Run advanced');
    if (r.ok) st.ui.runs.advanceTo = '';
    return r.ok;
  },
  'run-retry': async (el) => { await runPost(el.dataset.id, 'retry-checks', {}, 'Retry checks', `retry:${el.dataset.id}`, 'Checks re-run'); },
  'run-message': async (form) => {
    const id = form.dataset.id;
    const run = runById(id);
    const roles = Object.keys(F.obj(run?.bindings));
    const c = runCompose(id);
    const role = roles.includes(c.role) ? c.role : roles[0];
    const text = c.text.trim();
    if (!role || !text) return;
    const r = await attempt('Send to role', () => api(`/api/runs/${enc(id)}/message`, { method: 'POST', body: { role, text } }), { busy: `runmsg:${id}` });
    if (r.ok) {
      c.text = '';
      toast(`Sent to the ${roleLabel(flowForRun(run), role).toLowerCase()}: ${F.deliveryPhrase(r.value?.transport)}.`, { kind: 'ok', title: 'Message sent' });
      loadRun(id);
      invalidate();
    }
  },
  'open-start-run': (el) => openStartRun(el?.dataset?.flow || (st.route.view === 'flows' ? st.route.id : null)),
};
