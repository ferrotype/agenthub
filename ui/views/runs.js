import { runUsage, usageFigures } from './usage.js';
/**
 * Runs: the list (search, active / finished, each run's agents beneath it) and one run: a compact
 * header (status, step, actions, one line per role with its model and state, and only actionable
 * alerts), then tabs: Flow, Messages, Task, Checks, History, Usage, Parameters, Roles.
 */
import { html, raw, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { md } from '../lib/md.js';
import * as F from '../lib/format.js';
import { selectTask, paramLabel, normalizeTitle } from '../lib/task.js';
import { retrySummary } from '../lib/retry.js';
import { messagePresentation, senderRole, agentNotification } from '../lib/message.js';
import { appOf, reachOf, openHref } from '../lib/reach.js';
import { st, invalidate, sessionById, runById, flowForRun, runTitle, toast, isBusy, setBusy, savePref } from '../lib/store.js';
import { api, enc, token as apiToken } from '../lib/api.js';
import { attempt, loadRun, refreshSoon, runArchive, loadRunArchive, requestSummary, requestTaskSummary, reconcileRunTitle } from '../lib/ops.js';
import { agentMark, btn, chip, copyBtn, empty, secHead, sessionChip, skeleton, timeAgo, lamp, transportChip, runHref, convHref, modelInfo, helpTip, stateTitle, resumeCommand } from './components.js';
import { flowDiagram, routesText, roleLabel } from './diagram.js';
import { openDialog, openStartRun } from './dialogs.js';
import { reviewWorkspace, findingsToolbar, reviewOpenSection, reviewActions, visibleFinding, cardId } from './review-workspace.js';
import { attachDraft, detachDraft, draftKeyOf, dropDraft, noteDraftEdit, reviewTarget } from '../lib/review.js';
import { foldTools, toolFromMessage, itemsFromTranscript, toolSwitches } from './tools.js';
import { isSpecialistGate, specialistStatus, specialistReviewers, specialistPanel, specialistGroupHead, specialistSource, specialistActions, specialistActionHandlers, specialistSubmit } from './specialist-review.js';

const RUN_LAMP = { starting: 'waiting', running: 'working', done: 'done', failed: 'attention', stopped: 'ended' };
const LAUNCH_CHIP = { pending: ['queued', 'muted'], launching: ['launching', 'live'], 'awaiting-user': ['waiting for you', 'attn'], registered: ['registered', 'done'], failed: ['failed', 'attn'], cancelled: ['cancelled', 'muted'] };
const APP_NAME = { 'codex-app': 'ChatGPT / Codex app', 'claude-desktop': 'Claude desktop' };
const PROVIDER = { 'claude-cli': 'Claude CLI', 'codex-cli': 'Codex CLI', 'codex-app': 'Codex app', 'claude-desktop': 'Claude desktop' };
const ACTIVE = new Set(['starting', 'running', 'paused']);
const FINISHED = new Set(['done', 'failed', 'stopped']);
export const isActiveRun = (r) => ACTIVE.has(r?.status);
const TABS = [['flow', 'Flow', 'flows'], ['messages', 'Messages', 'conversations'], ['task', 'Task', 'file'], ['checks', 'Checks', 'check'], ['history', 'History', 'clock'], ['usage', 'Usage', 'activity'], ['params', 'Parameters', 'code'], ['roles', 'Roles', 'user']];
const TAB_IDS = TABS.map(([v]) => v);
const domId = (...parts) => parts.join('-').replace(/[^\w-]/g, '_');

// A narrow window shows one column: the run, with the list collapsed until asked for.
const mqRunsNarrow = window.matchMedia('(max-width: 760px)');
mqRunsNarrow.addEventListener?.('change', () => {
  // Narrowing the window folds the list away: focus inside it goes to the toggle, not to the page.
  if (runsListHidden() && document.getElementById('runs-list')?.contains(document.activeElement)) st.ui.focus = '#runs-list-toggle';
  invalidate();
});
/** A review is on screen for this run: a pause that waits for yours, or a finished review opened to read. */
const reviewOnScreen = (run) => !!run && ((run.status === 'paused' && !!run.gate?.review) || !!st.ui.runs.reviewOpen?.[run.id]);
const shownRun = () => (st.route.view !== 'runs' ? null : st.route.id ? runById(st.route.id) : filteredRuns()[0] || null);
/** A review needs the width for its diff: while the run on screen shows one, the list steps aside until asked back. */
function reviewFocus() { const run = shownRun(); return reviewOnScreen(run) && !st.ui.runs.reviewList[run.id]; }
export function runsListHidden() { return mqRunsNarrow.matches ? !st.ui.runs.narrowOpen : !!st.ui.runs.listHidden || reviewFocus(); }

/** Hiding the list while focus is inside it gives focus back to its toggle. */
function hideRunsList() {
  if (document.getElementById('runs-list')?.contains(document.activeElement)) st.ui.focus = '#runs-list-toggle';
  if (mqRunsNarrow.matches) st.ui.runs.narrowOpen = false;
  else { st.ui.runs.listHidden = true; savePref('runsListHidden', true); }
}
/** A run was picked on a narrow window: show it (the list folds away again). */
export function runPicked() { if (mqRunsNarrow.matches && st.ui.runs.narrowOpen) hideRunsList(); }

// ------------------------------------------------------------------ list
/** What a run is about, on one line: its task parameter (selectTask), never another long parameter. */
export function runTask(r) {
  const t = selectTask(r?.params);
  return t && !t.empty ? F.oneLine(t.text) : '';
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
  if (r.status === 'paused') return chip('needs you', 'attn', 'Paused at a review: amend, drop or add items, then pass them on');
  if (r.status === 'done') return chip(r.outcome || 'done', 'done');
  if (r.status === 'failed') return chip(r.outcome || 'failed', 'attn');
  return chip(r.outcome || r.status || 'stopped', 'muted');
}

/** Every role of a run: the flow's, then any bound or launched role the flow does not list. */
function runRoles(run, flow) {
  const out = Object.keys(F.obj(flow?.roles));
  for (const r of [...Object.keys(F.obj(run?.bindings)), ...Object.keys(F.obj(run?.launch))]) if (!out.includes(r)) out.push(r);
  return out;
}

/**
 * The launch behind a role's current session. A registered launch belongs to its session, not to the
 * role slot it started in: after a swap the role shows the launch of the session now bound to it
 * (as the hub's launchOf does), and a bound session the run did not launch has none. A role still
 * starting (nothing registered) keeps its own launch.
 */
export function launchFor(run, role) {
  const own = run?.launch?.[role] || null;
  const sid = run?.bindings?.[role];
  if (!sid) return own;
  const bySession = Object.values(F.obj(run.launch)).find((L) => L?.sessionId === sid && L.state === 'registered');
  if (bySession) return bySession;
  return own && !(own.state === 'registered' && own.sessionId && own.sessionId !== sid) ? own : null;
}

/**
 * One role as the run sees it: its session (if the hub still knows it), its launch, provider and an
 * honest state: launch states first (queued, waiting for you, failed …), then the session's status,
 * "session missing" when the bound session is gone, "unbound" when nothing was ever bound.
 */
function roleView(run, role) {
  const sid = run.bindings?.[role] || null;
  const L = launchFor(run, role);
  const s = sid ? sessionById(sid) : null;
  const expecting = !!(sid && !run.checkActivity && run.expecting?.sessionId === sid && run.execution?.state !== 'completed');
  let state;
  if (L && L.state !== 'registered') { const [label, kind] = LAUNCH_CHIP[L.state] || [L.state || 'unknown', 'muted']; state = { label, kind, title: L.state === 'awaiting-user' ? 'Open the link and press Send; the role joins once its startup prompt reaches the hub' : null }; }
  else if (sid && !s) state = { label: 'session missing', kind: 'attn', title: `The hub no longer lists session ${sid} (forgotten or removed)` };
  else if (s) { const k = F.statusKey(s); state = { label: F.STATUS[k].label.toLowerCase(), kind: k === 'attention' ? 'attn' : k === 'working' ? 'live' : 'muted', title: L && !L.assisted ? F.statusTitle(s) : stateTitle(s) }; } // the hub resumes the CLIs it launched itself
  else state = { label: L ? 'not registered yet' : 'unbound', kind: 'muted', title: L ? null : 'No session is bound to this role' };
  const agent = s?.agent || L?.agent || (String(L?.provider || '').startsWith('claude') ? 'claude' : String(L?.provider || '').startsWith('codex') ? 'codex' : null);
  const provider = L ? PROVIDER[L.provider] || F.humanize(L.provider || L.agent || '') : s ? F.agentLabel(s.agent) : '';
  return { role, sid, L, s, expecting, state, agent, provider, runId: run.id };
}

// Desktop apps can select a different project even when their link requested a folder.
// Hooks also report shell directory changes: descendants are still inside the requested folder.
// Paths may be aliases, so do not claim the agent edited the wrong tree.
function folderDiffers(v) {
  if (v.s?.launchWorkspace?.runId === v.runId) return v.s.launchWorkspace.matches === false;
  const normalize = (p) => String(p || '').replace(/\/+$/, '');
  if (!(v.L?.assisted && v.L.state === 'registered' && v.s?.cwd && v.L.cwd)) return false;
  const actual = normalize(v.s.cwd), requested = normalize(v.L.cwd);
  return actual !== requested && !actual.startsWith(`${requested}/`);
}
function folderWarning(v) {
  return folderDiffers(v) ? chip('Folder differs', 'attn', `Requested: ${v.L.cwd}. App reports: ${v.s.cwd}. Check the working directory before editing; see Launch details.`) : '';
}

/** The model a role runs: observed, else requested at launch, else honestly unknown (a desktop app picks its own). */
function roleModel(v, { compact = false } = {}) {
  if (v.L?.assisted) {
    return v.s?.model
      ? html`${modelInfo(v.s, { requested: null, compact })}<span class="dim model-note" title="The hub cannot set a desktop app's model">(chosen in the app)</span>`
      : html`<span class="model model-unknown dim" title="The hub cannot set a desktop app's model; it shows once the session reports it">${icon('model', 13)}model chosen in the app</span>`;
  }
  return modelInfo(v.s, { requested: v.L ? v.L.model || null : undefined, compact });
}

function runKid(run, flow, role) {
  const v = roleView(run, role);
  const label = roleLabel(flow, role);
  const who = v.s
    ? html`<a class="rkid-name" href="${convHref(v.s.id)}" title="${`${F.sessionTitle(v.s)} (${v.provider}) · ${v.s.id}`}">${agentMark(v.agent)}<span class="rkid-prov">${v.provider}</span><span class="rkid-sess">${F.sessionTitle(v.s)}</span></a>`
    : html`<span class="rkid-name rkid-none" title="${v.sid ? `Bound to ${v.sid}, which the hub no longer lists` : v.L ? 'No session has registered for this role yet' : 'No session is bound to this role'}">${agentMark(v.agent)}<span class="rkid-prov">${v.provider || 'no session'}</span>${v.sid ? html`<span class="rkid-sess mono">${F.shortId({ id: v.sid })}</span>` : ''}</span>`;
  return html`<li class="rkid" data-key="${role}"><span class="rkid-top"><span class="rkid-role">${label}</span>${chip(v.state.label, v.state.kind, v.state.title)}${folderWarning(v)}${v.expecting ? chip('its turn', 'live') : ''}</span><span class="rkid-sub">${who}${roleModel(v, { compact: true })}</span></li>`;
}

/** A run in a list: a disclosure for its agents beside (never inside) the link to the run. `ctx` keeps ids unique per list. */
export function runItem(r, selected, { ctx = 'rl' } = {}) {
  const flow = flowForRun(r);
  const step = F.arr(flow?.steps).find((s) => s.id === r.step);
  const task = runTask(r);
  const repo = runRepo(r);
  const open = !!st.ui.runs.expanded[r.id];
  const kidsId = domId(ctx, 'agents', r.id);
  const roles = runRoles(r, flow);
  const title = runTitle(r);
  return html`<li data-key="${r.id}" class="ritem-li">
    <div class="ritem-row">
      <button type="button" class="ritem-disc" data-act="run-expand" data-id="${r.id}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${kidsId}" aria-label="${`${open ? 'Hide' : 'Show'} the agents of run ${r.id}`}" title="${`${open ? 'Hide' : 'Show'} its ${F.plural(roles.length, 'agent')}`}">${icon(open ? 'chevD' : 'chevR', 14)}</button>
      <a class="${cls('ritem', selected && 'is-active', `rs-${r.status}`)}" href="${runHref(r.id)}"${selected ? raw(' aria-current="page"') : ''}>
        <span class="ritem-top">${lamp(RUN_LAMP[r.status] || 'idle')}<span class="ritem-name" title="${title}">${title}</span><span class="grow"></span>${statusChip(r)}</span>
        ${task ? html`<span class="ritem-task" title="${F.clip(task, 600)}">${F.clip(task, 110)}</span>` : ''}
        <span class="ritem-sub"><span class="mono ritem-id">${r.id}</span><span class="ritem-flow" title="Flow">${flow?.name || r.flowId}</span>${repo ? html`<span class="ritem-repo" title="${repo.path || ''}">${icon('repos', 12)}${repo.name}</span>` : ''}<span>${r.checkActivity ? checkActivityLine(r) : r.status === 'starting' ? 'launching sessions' : r.status === 'paused' ? `paused at ${step?.label || r.step || '?'}` : r.status === 'running' ? `at ${step?.label || r.step || '?'}` : r.step ? `ended at ${step?.label || r.step}` : 'ended before its first step'}</span><span class="ritem-cast">${Object.values(F.obj(r.bindings)).map((sid) => agentMark(sessionById(sid)?.agent))}</span><span class="grow"></span><time title="${F.stamp(r.createdAt)}">${F.clock(r.createdAt)} · ${F.rel(r.createdAt)}</time></span>
      </a>
    </div>
    <ul class="ritem-kids" id="${kidsId}" aria-label="${`Agents of run ${r.id}`}"${open ? '' : raw(' hidden')}>${open ? (roles.length ? roles.map((role) => runKid(r, flow, role)) : html`<li class="rkid dim">No roles.</li>`) : ''}</ul>
  </li>`;
}

export function filteredRuns() {
  const { filter, q } = st.ui.runs;
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  return st.runs.filter((r) => {
    if (r.parentRunId && st.route.id !== r.id) return false;
    if (filter === 'active' && !ACTIVE.has(r.status)) return false;
    if (filter === 'finished' && !FINISHED.has(r.status)) return false;
    if (!words.length) return true;
    const flow = flowForRun(r);
    const hay = [r.id, r.flowId, flow?.name, runTitle(r), r.status, r.outcome, runTask(r), runRepo(r)?.name, runRepo(r)?.path, ...Object.values(F.obj(r.bindings)).map((sid) => { const s = sessionById(sid); return s ? `${F.sessionTitle(s)} ${s.topic?.label || ''}` : sid; })].filter(Boolean).join(' ').toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

const elapsedCheck = startedAt => {
  const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
};
function checkActivityLine(run) {
  const a = run.checkActivity;
  return a ? html`<span class="run-testing">${icon('refresh', 14, 'spin')} <strong>Running tests</strong> · <span class="mono" title="${a.command}">${F.clip(a.command, 90)}</span> · <time data-check-start="${a.startedAt}" aria-hidden="true">${elapsedCheck(a.startedAt)}</time></span>` : '';
}
function checkActivityDetails(run) {
  const a = run.checkActivity;
  return a ? html`<details class="chk-active"><summary>${checkActivityLine(run)}</summary><dl><dt>Command</dt><dd class="mono">${a.command}</dd><dt>Folder</dt><dd class="mono">${a.cwd}</dd>${a.commit ? html`<dt>Commit</dt><dd class="mono">${a.commit}</dd>` : ''}</dl></details>` : '';
}
function gitHandoffLine(run) {
  const g = run.git || run.gitPlan;
  if (!g) return '';
  return html`<details class="run-git"><summary>${icon('repos', 14)} <span class="mono">${g.branch}</span> → <span class="mono">${g.base}</span>${g.commit ? html` · <span class="mono">${g.commit.slice(0, 8)}</span>` : ''}</summary><dl><dt>Checkout</dt><dd class="mono">${g.cwd}</dd>${g.commit ? html`<dt>Commit</dt><dd class="mono">${g.commit}</dd>` : ''}</dl></details>`;
}

// ------------------------------------------------------------------ detail parts
// The hub's current check state (run.checkState; server/flows/checks.mjs): history keeps every attempt, this says which failures are still open.
const checkItems = (run) => Object.values(F.obj(run?.checkState?.items)).filter((it) => it && typeof it === 'object');
/** Unresolved failed checks, oldest first. */
export function openChecks(run) {
  return checkItems(run).filter((it) => it.open).map((it) => ({ key: it.key, id: it.id, label: it.label, type: it.type, context: F.obj(it.context), ...it.open })).sort((a, b) => (F.toMs(a.ts) || 0) - (F.toMs(b.ts) || 0));
}
const unresolvedNoun = (open) => open.some((c) => c.interrupted) ? 'unresolved check' : 'unresolved failure';
const blockedNoun = (open) => open.some((c) => c.interrupted) ? 'check' : 'failed check';
const attemptOf = (h, c, i) => c?.attempt || `L${h?.ts}.${i}`;
/** What became of one recorded attempt: open, resolved (with how), or null when the hub has no record of it. */
function attemptFate(run, attempt) {
  for (const it of checkItems(run)) {
    if (it.open?.attempt === attempt) return { state: 'open' };
    const f = F.arr(it.closed).find((x) => x.attempt === attempt);
    if (f) return { state: 'resolved', resolution: f.resolution };
  }
  return null;
}
const stepName = (flow, id) => (id == null ? 'the end of the run' : F.arr(flow?.steps).find((s) => s.id === id)?.label || id);
/** Waiver drafts belong to one run's attempt (attempt ids repeat across runs). */
const waiveKey = (runId, attempt) => `${runId}:${attempt}`;
function resolutionText(r, flow) {
  if (!r) return 'resolved';
  if (r.by === 'pass') return `resolved: passed again on ${stepName(flow, r.step)}${r.retry ? ' (retry)' : ''}`;
  if (r.by === 'accepted') return `resolved: the next answer on ${stepName(flow, r.step)} was plain text, which this optional format check accepts`;
  if (r.by === 'waiver') return `waived: ${r.reason || ''}`;
  if (r.by === 'superseded') return `superseded by a newer failure on ${stepName(flow, r.step)}`;
  return `resolved (${r.by || '?'})`;
}

/** A command check ran in a working tree as it was at that moment; a message check judged the recorded turn. */
const verifiesWorkspace = (c) => c?.verifies === 'workspace' || (!c?.verifies && (c?.type === 'shell' || c?.type === 'git-clean'));
/** What a recorded result verified, where it ran and how long it took. */
function contextLine(c) {
  const ws = verifiesWorkspace(c);
  if (!ws && !c.verifies) return '';
  return html`<p class="cres-ctx dim">${ws ? 'Ran in the working tree' : 'Judged the recorded turn'}${c.context?.cwd ? html` in <span class="mono" title="${c.context.cwd}">${F.basename(c.context.cwd)}</span>` : ''}${c.ms ? ` · ${F.duration(c.ms)}` : ''}</p>`;
}

/**
 * One recorded check result. In the history (`history`), an expanded result also shows what it verified
 * and, for a command check, the advanced action: run it again on the current code as a new attempt.
 */
function checkResult(c, key, { fate = null, flow = null, run = null, step = null, finished = false, history = false } = {}) {
  const verdict = c.interrupted ? 'unknown' : c.skipped ? 'skipped' : c.pass ? 'pass' : 'fail';
  const resolved = ['fail', 'unknown'].includes(verdict) && fate?.state === 'resolved';
  const state = resolved ? 'resolved' : verdict;
  const glyph = verdict === 'pass' ? icon('check', 14) : verdict === 'fail' ? icon('x', 14) : raw('<span class="skip-dash" aria-hidden="true">–</span>');
  const open = !!st.ui.runs.open[key];
  const did = domId('chk', key);
  const label = verdict === 'unknown' ? `interrupted · result unknown${resolved ? ' · resolved' : fate?.state === 'open' ? ' · unresolved' : ''}` : verdict === 'pass' ? 'passed' : verdict === 'skipped' ? c.cancelled ? 'cancelled' : 'skipped' : resolved ? 'failed earlier' : fate?.state === 'open' ? 'failed · unresolved' : 'failed';
  return html`<li class="${cls('cres', `cres-${state}`)}" id="${did}">
    <button type="button" class="cres-btn" data-act="toggle-check" data-k="${key}" aria-expanded="${open ? 'true' : 'false'}"${c.detail ? raw(` aria-controls="${did}-detail"`) : raw(' disabled')}>
      <span class="cres-glyph">${glyph}</span><span class="cres-label">${c.label || c.id}</span><span class="cres-state">${label}</span>${c.ms ? html`<span class="dim">${F.duration(c.ms)}</span>` : ''}${c.detail ? icon(open ? 'chevD' : 'chevR', 14) : ''}
    </button>
    ${resolved ? html`<p class="cres-fate">${fate.resolution?.by === 'waiver' ? html`<strong>Waived</strong>: ${fate.resolution.reason || ''}` : resolutionText(fate.resolution, flow)}${fate.resolution?.ts ? html` <span class="dim">${timeAgo(fate.resolution.ts)}</span>` : ''}</p>` : ''}
    ${open && c.detail ? html`<pre class="cres-detail" id="${`${did}-detail`}">${c.detail}</pre>` : ''}
    ${open && history ? contextLine(c) : ''}
    ${open && history && run && verifiesWorkspace(c) && fate?.state !== 'open' ? html`<p class="cres-adv"><span class="dim">Advanced:</span> ${btn('Run again on current code', { act: 'run-retry', data: { id: run.id, step, check: c.id }, ic: 'retry', size: 'sm', variant: 'ghost', busyKey: `retry:${run.id}`, title: `Runs ${c.label || c.id} again now, in the working tree as it is today, and records a new attempt. This result stays as it is${finished ? ", and so does the run's outcome" : ''}; nothing is sent to any session.` })}</p>` : ''}
  </li>`;
}

/** Unresolved failures with what can be done about each: retry the step's check, or waive this exact attempt with a reason. */
function openChecksList(run, flow, open) {
  return html`<ul class="cres-list chkopen-list">${open.map((f) => {
    const wk = waiveKey(run.id, f.attempt);
    const reason = String(st.ui.runs.waive[wk] ?? '');
    const rid = domId('waive', run.id, f.attempt);
    return html`<li class="chkopen" data-key="${f.attempt}">
      <ul class="cres-list">${checkResult({ label: f.label, id: f.id, pass: false, interrupted: f.interrupted, detail: f.detail }, `${run.id}:open:${f.attempt}`, { fate: { state: 'open' }, flow })}</ul>
      ${f.context.unverified ? html`<p class="chkopen-meta err-text">Recorded before the hub kept where checks ran: ${f.type === 'shell' || f.type === 'git-clean' ? 'its folder or command' : 'the role it judged'} could not be recovered, so no later result (a retry included) can resolve it. Waive it with a reason once you have checked it yourself.</p>` : ''}
      <p class="chkopen-meta">on <strong>${stepName(flow, f.step)}</strong> ${timeAgo(f.ts)}${f.retry ? ' (retry)' : ''} · attempt <span class="mono">${f.attempt}</span>${f.context.cwd ? html` · <span class="mono" title="${f.context.cwd}">${F.basename(f.context.cwd)}</span>` : ''}${f.context.command ? html` · <code>${F.clip(f.context.command, 80)}</code>` : ''}${f.context.role ? html` · ${roleLabel(flow, f.context.role)}` : ''}</p>
      ${f.type === 'schema' ? html`<p class="chkopen-meta chkopen-note">${icon('info', 13)} A format failure is resolved by a corrected block from the ${f.context.role ? roleLabel(flow, f.context.role).toLowerCase() : 'role'}: the validation errors are in the detail above, and validating the same message again cannot change them.</p>` : ''}
      <div class="chkopen-actions">
        ${f.type === 'schema' ? '' : btn('Retry', { act: 'run-retry', data: { id: run.id, step: f.step, check: f.id }, ic: 'retry', size: 'sm', busyKey: `retry:${run.id}`, title: f.type === 'shell' || f.type === 'git-clean' ? `Runs ${f.label} again now in ${f.context.cwd ? F.basename(f.context.cwd) : 'its folder'}, on the code as it is today; a new attempt is recorded and nothing is sent to any session` : `Judges the recorded turn of ${stepName(flow, f.step)} again; nothing is sent to any session` })}
        <label class="chkopen-reason" for="${rid}"><span class="field-label">Reason to waive this ${f.interrupted ? 'unknown result' : 'failure'}</span>
          <input id="${rid}" class="input input-sm" data-bind="ui.runs.waive" data-bind-key="${wk}" data-rerender value="${reason}" placeholder="Why this attempt is accepted (recorded in the run)"></label>
        ${btn('Waive', { act: 'run-waive', data: { id: run.id, attempt: f.attempt }, size: 'sm', disabled: !reason.trim(), busyKey: `waive:${run.id}:${f.attempt}`, title: 'Accept this attempt only; a later unresolved result blocks again' })}
      </div>
    </li>`;
  })}</ul>`;
}

/** Paused before a successful end: the failures that hold it, and the way on. */
function checkGateSection(run, flow) {
  const g = run.gate; const open = openChecks(run);
  return html`<section class="gate gate-checks" aria-labelledby="cgate-h">
    ${secHead(open.some((c) => c.interrupted) ? 'Unresolved checks hold the run' : 'Failed checks hold the run', { id: 'cgate-h', level: 3, meta: html`before <strong>${stepName(flow, g.to)}</strong> · ${timeAgo(g.since)}` })}
    <p class="gate-lead">${open.length ? html`The run would end at <strong>${stepName(flow, g.to)}</strong>, but ${F.plural(open.length, blockedNoun(open))} ${open.length === 1 ? 'is' : 'are'} unresolved. Retry a check once it is fixed, or waive an attempt with a reason; the waiver covers that attempt only. Nothing is sent to any session until you continue.` : html`Every failed check is resolved. Continue to <strong>${stepName(flow, g.to)}</strong>.`}</p>
    ${open.length ? openChecksList(run, flow, open) : ''}
    <div class="run-actions gate-actions">${btn(`Continue → ${stepName(flow, g.to)}`, { act: 'gate-continue', data: { id: run.id }, variant: 'primary', size: 'sm', disabled: open.length > 0, busyKey: `gate:${run.id}`, title: open.length ? 'Resolve or waive every unresolved check first' : null })}</div>
  </section>`;
}


const sevChip = (s) => html`<span class="${cls('chip', `chip-sev-${s || 'nit'}`)}">${s || '?'}</span>`;
const whereOf = (it) => (it.file ? `${it.file}${Array.isArray(it.lines) && it.lines.length ? `:${it.lines.join('-')}` : ''}` : it.step ? `step ${it.step}` : '');
function reviewItems(items) {
  const list = F.arr(items);
  if (!list.length) return html`<p class="dim">No items.</p>`;
  return html`<ol class="art-items">${list.map((it) => html`<li class="art-item"><div class="art-head">${sevChip(it.severity)}<span class="chip">${it.kind || 'other'}</span>${whereOf(it) ? html`<span class="mono art-where">${whereOf(it)}</span>` : ''}<strong>${it.title || it.id}</strong><span class="dim mono">${it.id}</span></div>${it.detail ? html`<div class="md art-detail">${raw(md(String(it.detail)))}</div>` : ''}${it.suggestion ? html`<p class="art-sugg"><span class="dim">Suggestion:</span> ${it.suggestion}</p>` : ''}</li>`)}</ol>`;
}
function planView(p) {
  return html`<p class="art-goal">${p.goal || ''}</p>
    <ol class="art-steps">${F.arr(p.steps).map((s) => html`<li class="art-step"><div class="art-head"><strong>${s.title || s.id}</strong><span class="dim mono">${s.id}</span>${F.arr(s.dependsOn).length ? html`<span class="chip" title="Depends on">after ${s.dependsOn.join(', ')}</span>` : ''}</div>${F.arr(s.files).length ? html`<ul class="art-files">${s.files.map((f) => html`<li><span class="mono">${f.path}</span> — ${f.change}</li>`)}</ul>` : ''}${s.details ? html`<p>${s.details}</p>` : ''}<p class="dim">Verify: <span class="mono">${s.verify || '—'}</span></p></li>`)}</ol>
    ${F.arr(p.verification).length ? html`<p><span class="dim">Verification:</span> ${p.verification.join(' · ')}</p>` : ''}
    ${F.arr(p.risks).length ? html`<ul class="art-risks">${p.risks.map((r) => html`<li>${r.risk}${r.mitigation ? html` <span class="dim">— ${r.mitigation}</span>` : ''}</li>`)}</ul>` : ''}
    ${F.arr(p.openQuestions).length ? html`<p><span class="dim">Open questions:</span> ${p.openQuestions.join(' · ')}</p>` : ''}`;
}
function designView(d) {
  return html`<p class="art-goal">${d.problem || ''}</p>
    ${F.arr(d.options).length ? html`<p class="dim">Options considered</p><ul>${d.options.map((o) => html`<li><strong>${o.name}</strong>: ${o.summary}</li>`)}</ul>` : ''}
    <p><span class="dim">Decision:</span> <strong>${d.decision?.option || ''}</strong> — ${d.decision?.rationale || ''}</p>
    ${F.arr(d.components).length ? html`<ul class="art-files">${d.components.map((c) => html`<li><strong>${c.name}</strong>: ${c.responsibility}${F.arr(c.files).length ? html` <span class="mono dim">${c.files.join(', ')}</span>` : ''}</li>`)}</ul>` : ''}
    ${F.arr(d.acceptance).length ? html`<p><span class="dim">Acceptance:</span> ${d.acceptance.join(' · ')}</p>` : ''}
    ${F.arr(d.openQuestions).length ? html`<p><span class="dim">Open questions:</span> ${d.openQuestions.join(' · ')}</p>` : ''}`;
}
const SEVERITIES = ['blocker', 'major', 'minor', 'nit'];
const KINDS = ['bug', 'missing-test', 'design', 'security', 'performance', 'correctness', 'clarity', 'scope', 'question', 'other'];
/** The owner's editable copy of a paused review; reset whenever a new pause starts. */
export function gateDraft(run) {
  if (!run?.gate?.review) return null;
  const all = st.ui.runs.gate || (st.ui.runs.gate = {});
  const g = run.gate;
  let d = all[run.id];
  if (!d || d.since !== g.since) {
    d?.context?.controller?.abort();
    if (d) detachDraft(run.id, d); // the earlier pause's draft: none of its saves or retries fire any more
    d = all[run.id] = { selected: g.review.items?.[0]?.id || null, editing: {}, since: g.since, note: '', summary: g.review.summary || '', items: F.arr(g.review.items).map((it) => ({ ...it, lines: Array.isArray(it.lines) ? it.lines.join('-') : '', dropped: false })) };
    d.baseIds = d.items.map((it) => it.id); // the reviewer's own items: a stored draft can drop owner-added ones, never these
    attachDraft(run.id, d, { key: draftKeyOf(run) }); // the hub's stored copy (another tab, an earlier visit) replaces this fresh one when it arrives
  }
  return d;
}
const linesOf = (s) => {
  if (!String(s || '').trim()) return null;
  if (!/^\d+(?:\s*-\s*\d+)?$/.test(String(s).trim())) throw new Error('Lines must be a positive line number or start-end range.');
  const n = String(s).trim().split(/\s*-\s*/).map(Number);
  if (n.some((v) => !Number.isSafeInteger(v) || v < 1) || n.length === 2 && n[1] < n[0]) throw new Error('Lines must be positive and the end must follow the start.');
  return n;
};
function gateSection(run, flow) {
  if (run.status !== 'paused' || !run.gate) return '';
  if (run.gate.kind === 'workspace') return html`<section class="gate">
    ${secHead('Check desktop folders', { level: 3 })}
    <p>Open the requested folder in each affected app, then retry. The run resumes once the reported folders match.</p>
    <ul>${run.gate.mismatches.map((m) => html`<li><strong>${roleLabel(flow, m.role)}</strong><dl><dt>Requested</dt><dd class="mono path">${m.requested}</dd><dt>App reports</dt><dd class="mono path">${m.reported}</dd></dl></li>`)}</ul>
    ${btn('Retry workspace check', { act: 'gate-continue', data: { id: run.id }, variant: 'primary', busyKey: `gate:${run.id}` })}
  </section>`;
  if (run.gate.kind === 'check-interrupted') {
    const pending = !!run.checkActivity || openChecks(run).some((c) => c.interrupted);
    return html`<section class="gate"><h3>Check interrupted</h3><p>The hub restarted during a check; its outcome is unknown. Retry it or waive the unknown result with a reason in Checks, then continue. A failed retry returns to the implementer.</p>${btn('Continue after retry or waiver', { act: 'gate-continue', data: { id: run.id }, disabled: pending, busyKey: `gate:${run.id}`, title: pending ? 'Retry or waive every interrupted check first' : null })}</section>`;
  }
  if (run.gate.kind === 'checks') return checkGateSection(run, flow);
  const g = run.gate; const d = gateDraft(run); if (!d) return;
  const step = F.arr(flow?.steps).find((s) => s.id === g.step);
  const map = step?.route?.field?.map || {};
  const stepName = (id) => F.arr(flow?.steps).find((s) => s.id === id)?.label || id || '?';
  const kept = d.items.filter((it) => !it.dropped).length;
  const b = `ui.runs.gate.${run.id}`;
  const tip = helpTip(`review-${run.id}`, "Amend or drop findings, add your own, then pass them on. The next role sees the kept findings; the original review and owner edits stay in the run.", { label: 'review actions' });
  const verdict = String(g.review.verdict || '').replace('_', ' ');
  const blocked = d.conflict ? 'Resolve the draft conflict (Use theirs / Keep mine) first' : d.loadError ? `The saved draft could not be loaded (${d.loadError}); retry before deciding` : !d.loaded ? 'Loading the saved draft…' : null;
  const sr = isSpecialistGate(run); // several reviewers on one commit (ui/views/specialist-review.js)
  return html`<section class="${cls('gate', sr && 'sr-gate')}" data-ws="gate">
    ${sr ? secHead('Your review of the specialist findings', { level: 3, meta: html`${F.plural(F.arr(g.reviewers).length, 'reviewer')} · ${timeAgo(g.since)}` }) : secHead('Your review', { level: 3, meta: html`${sessionChip(g.sessionId)} said <strong>${verdict}</strong> on <strong>${step?.label || g.step}</strong> · ${timeAgo(g.since)} ${tip.button}${tip.text}` })}
    ${sr ? specialistReviewers(run) : reviewedCommitLine(g.review, g.git)}
    <label class="field"><span class="field-label">Summary</span><textarea class="input" rows="2" aria-label="Summary" data-bind="${`${b}.summary`}">${d.summary}</textarea></label>
    <div class="review-workspace"><div class="review-findings">
    ${findingsToolbar(run, d)}
    <ol class="gate-items">${d.items.map((it, i) => {
      if (!visibleFinding(d, it)) return '';
      const head = sr ? specialistGroupHead(run, d, i, (x) => visibleFinding(d, x)) : '';
      const fields = `${b}.items.${i}`, editing = d.editing[it.id];
      const action = (act, label) => html`<button type="button" class="btn btn-sm ${act === 'rv-finding' && d.selected === it.id ? 'btn-primary' : 'btn-ghost'}" data-act="${act}" data-id="${run.id}" data-item="${it.id}"${act === 'rv-finding' ? raw(` aria-pressed="${d.selected === it.id}"`) : ''}${act === 'gate-edit' ? raw(` aria-expanded="${!!editing}"`) : ''}>${label}</button>`;
      return html`${head}<li class="${cls('gate-item', it.dropped && 'is-dropped', d.selected === it.id && 'is-selected')}" data-key="${it.id}" id="${cardId(run, d, it.id)}" tabindex="-1">
        <div class="gate-item-head">${sevChip(it.severity)}<span class="dim">${it.kind}</span><span class="mono dim">${it.id}</span><span class="gate-keep-state">${it.dropped ? 'Dropped' : 'Kept'}</span></div>
        <h4>${it.title || 'Untitled finding'}</h4>
        ${sr ? specialistSource(run, it) : ''}
        ${it.file ? html`<p class="mono gate-where">${it.file}${it.lines ? `:${it.lines}` : ''}</p>` : it.step ? html`<p class="dim">Step ${it.step}</p>` : html`<p class="dim gate-where">No file location</p>`}
        ${!editing ? html`${it.detail ? html`<div class="md art-detail">${raw(md(String(it.detail)))}</div>` : ''}${it.suggestion ? html`<p class="art-sugg"><span class="dim">Suggestion:</span> ${it.suggestion}</p>` : ''}` : html`
          <div class="gate-item-head">
            <label class="field"><span class="field-label">Severity</span><select class="input input-sm" data-bind="${fields}.severity">${SEVERITIES.map((v) => html`<option value="${v}"${v === it.severity ? ' selected' : ''}>${v}</option>`)}</select></label>
            <label class="field"><span class="field-label">Kind</span><select class="input input-sm" data-bind="${fields}.kind">${KINDS.map((v) => html`<option value="${v}"${v === it.kind ? ' selected' : ''}>${v}</option>`)}</select></label>
          </div>
          <label class="field"><span class="field-label">Title</span><input class="input" data-bind="${fields}.title" value="${it.title || ''}"></label>
          <label class="field"><span class="field-label">File</span><input class="input" data-bind="${fields}.file" value="${it.file || ''}"></label>
          <label class="field"><span class="field-label">Lines</span><input class="input" data-bind="${fields}.lines" value="${it.lines || ''}" placeholder="12 or 12-18"></label>
          <label class="field"><span class="field-label">Detail</span><textarea class="input" rows="3" aria-label="Detail" data-bind="${fields}.detail">${it.detail || ''}</textarea></label>
          <label class="field"><span class="field-label">Suggestion</span><textarea class="input" rows="2" aria-label="Suggestion" data-bind="${fields}.suggestion">${it.suggestion || ''}</textarea></label>`}
        <div class="gate-item-actions">${action('rv-finding', 'Inspect')}${action('gate-toggle-item', it.dropped ? 'Keep' : 'Drop')}${action('gate-edit', editing ? 'Done editing' : 'Edit')}</div>
      </li>`;
    })}</ol>
    ${d.items.length ? '' : html`<p class="dim">No findings in this review.</p>`}
    <div class="gate-tools">${btn('Add an item', { act: 'gate-add-item', data: { id: run.id }, ic: 'plus', size: 'sm' })}<span class="dim">${kept} kept · ${d.items.length - kept} dropped</span></div>
    </div>${reviewWorkspace(run, d)}</div>
    <label class="field"><span class="field-label">${sr ? 'Note to the implementer (required to return)' : 'Note to the next role (optional)'}</span><textarea class="input" rows="2" aria-label="${sr ? 'Note to the implementer' : 'Note to the next role (optional)'}" data-bind="${`${b}.note`}" data-rerender placeholder="Context, priorities, what to skip…">${d.note}</textarea></label>
    ${sr ? specialistActions(run, d, blocked) : html`<div class="run-actions gate-actions">
      ${btn(`Pass on → ${stepName(map[g.review.verdict])}`, { act: 'gate-pass', data: { id: run.id }, variant: 'primary', size: 'sm', busyKey: `gate:${run.id}`, disabled: !!blocked, title: blocked })}
      ${map.approve ? btn(`Approve → ${stepName(map.approve)}`, { act: 'gate-approve', data: { id: run.id }, size: 'sm', busyKey: `gate:${run.id}`, disabled: !!blocked, title: blocked }) : ''}
      ${btn('Return to reviewer', { act: 'gate-return', data: { id: run.id }, size: 'sm', busyKey: `gate:${run.id}`, disabled: !!blocked, title: blocked })}
    </div>`}
  </section>`;
}

/** The stored revision behind an artifact entry: its id, schema, hash and a download of the exact JSON (nothing when the entry predates revisions). */
/** Open a recorded review in the read-only workspace: on its recorded Git commit; missing source is reported explicitly. */
function openReviewButton(run, e) {
  if (!e || e.kind !== 'review') return '';
  const source = reviewTarget(run.id, e);
  const git = e.git || e.legacyGit;
  return btn(source ? e.git ? 'Open review' : 'Open review (legacy commit context)' : 'Open review (historical source unavailable)', { act: 'rv-open-review', data: { id: run.id, rev: String(e.revisionId || e.ts) }, ic: 'code', size: 'sm', variant: 'ghost', title: source ? e.git ? `Git branch ${git.branch} at ${git.commit}` : 'Recorded commit context only; the original reviewed workspace may have included uncommitted changes' : 'The Git handoff or its owning execution was not recorded for this review' });
}
function reviewedCommitLine(value, git) {
  return html`${git?.commit ? html`<p class="dim">Commit handed to reviewer <span class="mono" title="${git.commit}">${String(git.commit).slice(0, 12)}</span></p>` : ''}${value?.reviewedCommit ? html`<p class="dim">Reviewer reported commit <span class="mono" title="${value.reviewedCommit}">${String(value.reviewedCommit).slice(0, 12)}</span></p>` : ''}`;
}
function revisionLine(e) {
  if (!e?.revisionId) return html`<p class="art-rev dim">Recorded before artifact revisions existed: no stored revision.</p>${reviewedCommitLine(e?.value, e?.git)}`;
  const href = `/api/artifacts/${enc(e.revisionId)}?download=1${apiToken ? `&token=${enc(apiToken)}` : ''}`;
  const size = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
  return html`<p class="art-rev dim"><span class="mono" title="artifact revision id">${e.revisionId}</span> · <span class="mono">${e.value?.schema || e.kind}</span>${e.hash ? html` · <span class="mono" title="SHA-256 of the canonical JSON">${String(e.hash).slice(0, 12)}</span>` : ''}${e.bytes ? html` · ${size(e.bytes)}` : ''}${e.executionId ? html` · <span class="mono" title="step execution">${e.executionId}</span>` : ''}${e.editedBy ? html` · ${chip(`edited by ${e.editedBy}`, 'muted')}` : ''} · <a href="${href}" download>JSON</a></p>${reviewedCommitLine(e.value, e.git)}`;
}

/** Structured artifacts (plan, design, latest review) when the flow uses schema checks: each card shows its stored revision. */
function artifactsSection(run) {
  const a = run.artifacts;
  const reviews = F.arr(a?.reviews);
  if (!a || (!a.plan && !a.design && !reviews.length)) return '';
  const last = reviews.at(-1);
  return html`<section class="run-artifacts">
    ${secHead('Artifacts', { level: 3, meta: reviews.length ? F.plural(reviews.length, 'review') : null })}
    ${a.design?.value ? html`<details class="art" open><summary>Design: ${a.design.value.title || ''}</summary>${revisionLine(a.design)}${designView(a.design.value)}</details>` : ''}
    ${a.plan?.value ? html`<details class="art" open><summary>Plan: ${a.plan.value.title || ''} <span class="dim">(${F.plural(F.arr(a.plan.value.steps).length, 'step')})</span></summary>${revisionLine(a.plan)}${planView(a.plan.value)}</details>` : ''}
    ${last?.value ? html`<details class="art" open><summary>Review${last.subject ? ` of the ${last.subject}` : ''} round ${last.round}: <strong>${String(last.verdict || '').replace('_', ' ')}</strong> <span class="dim">(${F.plural(F.arr(last.value.items).length, 'item')})</span></summary>${revisionLine(last)}${last.subject === 'code' || last.git || last.legacyGit ? html`<p class="art-open">${openReviewButton(run, last)}${reviews.length > 1 ? html` <span class="dim">Earlier rounds: ${reviews.slice(0, -1).map((r) => html`${openReviewButton(run, r) ? html`<button type="button" class="linkbtn" data-act="rv-open-review" data-id="${run.id}" data-rev="${String(r.revisionId || r.ts)}">${r.subject && r.subject !== 'code' ? `${r.subject} ` : ''}round ${r.round}${reviewTarget(run.id, r) ? r.git ? '' : ' (legacy commit context)' : ' (source unavailable)'}</button> ` : ''}`)}</span>` : ''}</p>` : ''}<p>${last.value.summary || ''}</p>${reviewItems(last.value.items)}</details>` : ''}
  </section>${reviewOpenSection(run)}`;
}

/** One recorded check round (a turn's checks, or a retry) as a collapsed line with its counts; expanded, every result with its fate. */
function checkRound(run, flow, h, i, { finished }) {
  const key = `${run.id}:round:${i}`;
  const open = !!st.ui.runs.open[key];
  const list = F.arr(h.checks);
  const fates = list.map((c, k) => attemptFate(run, attemptOf(h, c, k)));
  const n = (pred) => list.filter((c, k) => pred(c, fates[k])).length;
  const failedOpen = n((c, f) => !c.interrupted && !c.skipped && c.pass === false && f?.state === 'open');
  const failedResolved = n((c, f) => !c.interrupted && !c.skipped && c.pass === false && f?.state !== 'open');
  const passed = n((c) => !c.skipped && c.pass === true);
  const skipped = n((c) => c.skipped && !c.interrupted);
  const unknownOpen = n((c, f) => c.interrupted && f?.state === 'open');
  const unknownResolved = n((c, f) => c.interrupted && f?.state !== 'open');
  const summary = [unknownOpen && `${unknownOpen} interrupted, outcome unknown, unresolved`, unknownResolved && `${unknownResolved} interrupted, outcome unknown, resolved`, passed && `${passed} passed`, failedOpen && `${failedOpen} failed, unresolved`, failedResolved && `${failedResolved} failed earlier, resolved`, skipped && `${skipped} skipped`].filter(Boolean).join(' · ');
  const kind = failedOpen || unknownOpen ? 'open' : failedResolved ? 'resolved' : passed ? 'pass' : 'skipped';
  const how = h.retry ? (list.every(verifiesWorkspace) ? 'ran again on current code' : list.every((c) => c.verifies === 'message') ? 're-validated the recorded turn' : 'retry') : '';
  const did = domId('round', key);
  return html`<li class="${cls('checkround', `checkround-${kind}`)}" data-key="${key}">
    <button type="button" class="checkround-btn" data-act="toggle-check" data-k="${key}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${did}">
      ${icon(open ? 'chevD' : 'chevR', 14)}<span class="strong">${stepName(flow, h.step)}</span>${h.round != null || list[0]?.round != null ? html`<span class="dim">round ${h.round ?? list[0].round}</span>` : ''}${how ? chip(how, 'muted') : ''}<span class="checkround-sum">${summary}</span><span class="grow"></span><time class="dim" title="${F.stamp(h.ts)}">${timeAgo(h.ts)}</time>
    </button>
    ${open ? html`<div id="${did}" class="checkround-body"><ul class="cres-list">${list.map((c, k) => checkResult(c, `${key}:${k}`, { fate: fates[k], flow, run, step: h.step, finished, history: true }))}</ul></div>` : ''}
  </li>`;
}

/**
 * The Checks tab: what needs you now (unresolved failures, a retry in progress), then the compact
 * history of every recorded round, and the steps with checks that were never visited, hidden until asked.
 */
function checksPanel(run, flow) {
  const defs = F.obj(flow?.checks);
  const withChecks = F.arr(flow?.steps).filter((s) => F.arr(s.checks).length);
  const rounds = F.arr(run.history).map((h, i) => ({ h, i })).filter(({ h }) => h?.event === 'checks' && Array.isArray(h.checks)).reverse();
  if (!withChecks.length && !rounds.length) return empty('This flow has no checks.', 'Its steps route on their messages alone; see the Flow tab.');
  const open = openChecks(run);
  const gated = run.status === 'paused' && run.gate?.kind === 'checks';
  const finished = FINISHED.has(run.status);
  const attempts = rounds.reduce((n, { h }) => n + h.checks.length, 0);
  const visited = new Set(rounds.map(({ h }) => h.step));
  const unvisited = withChecks.filter((s) => !visited.has(s.id) && !F.obj(run.visits)[s.id] && run.step !== s.id);
  const showUnvisited = !!st.ui.runs.showUnvisited;
  return html`<section class="run-checks">
    <section class="chk-now" aria-labelledby="chk-now-h">
      ${secHead('Now', { id: 'chk-now-h', level: 3, meta: open.length ? html`<span class="err-text">${F.plural(open.length, unresolvedNoun(open))}</span>` : 'nothing unresolved' })}
      ${run.checkActivity ? checkActivityDetails(run) : isBusy(`retry:${run.id}`) ? html`<p class="hubsum hubsum-state dim" role="status">${icon('refresh', 14, 'spin')} Running checks again…</p>` : ''}
      ${open.length ? (gated ? html`<p class="chkopen-title">${icon('alert', 14)} These unresolved checks hold the run: retry or waive them above.</p><ul class="dlg-list">${open.map((f) => html`<li><strong>${f.label}</strong> on ${stepName(flow, f.step)} ${timeAgo(f.ts)}</li>`)}</ul>` : openChecksList(run, flow, open)) : html`<p class="dim">No failed check is unresolved${run.step && !finished ? html`; the run is at <strong>${stepName(flow, run.step)}</strong>` : ''}.</p>`}
    </section>
    <section class="chk-history" aria-labelledby="chk-hist-h">
      ${secHead('History', { id: 'chk-hist-h', level: 3, meta: rounds.length ? `${F.plural(rounds.length, 'round')} · ${F.plural(attempts, 'attempt')}` : null })}
      ${finished ? html`<p class="dim chk-note">This run has ended, so its history is read-only: running a check again records a new attempt and never changes the run's outcome.</p>` : ''}
      ${rounds.length ? html`<ol class="chkrounds">${rounds.map(({ h, i }) => checkRound(run, flow, h, i, { finished }))}</ol>` : html`<p class="dim">No check has run yet.</p>`}
      ${unvisited.length ? html`<div class="chk-unvisited"><label class="inline-field"><input type="checkbox" data-bind="ui.runs.showUnvisited" data-rerender${showUnvisited ? raw(' checked') : ''}> Show ${F.plural(unvisited.length, 'unvisited step')} with checks</label>
        ${showUnvisited ? html`<ul class="chk-unvisited-list">${unvisited.map((s) => html`<li data-key="${s.id}"><strong>${s.label || s.id}</strong> <span class="dim">not visited · ${F.arr(s.checks).map((c) => defs[c]?.label || c).join(', ')}</span></li>`)}</ul>` : ''}</div>` : ''}
    </section>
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
      title = h.transport === 'codex-queue'
        ? html`<strong>${stepName}</strong> prompt submitted to the Codex queue of ${who || 'a session'} (delivered when that thread starts a turn with it)`
        : html`<strong>${stepName}</strong> prompt delivered to ${who || 'a session'}${h.transport ? html` ${transportChip(h.transport, { queued: F.isQueuedTransport(h.transport) })}` : ''}`;
      body = h.message ? html`<details class="hist-prompt"><summary>Prompt</summary>${msg(h.message, 100000)}</details>` : '';
      break;
    case 'message':
      title = html`${who || (s ? F.sessionTitle(s) : 'The session')} ${h.via === 'api' ? html`completed <strong>${stepName}</strong> through the API${h.artifact ? html` with artifact <span class="mono">${h.artifact}</span>` : ''}` : html`answered on <strong>${stepName}</strong>`}`;
      body = msg(h.message);
      break;
    case 'checks': {
      const list = F.arr(h.checks);
      const failed = list.filter((c) => !c.interrupted && !c.pass && !c.skipped).length;
      const unknown = list.filter((c) => c.interrupted).length;
      title = html`Checks on <strong>${stepName}</strong>${h.retry ? ' (retry)' : ''}: ${failed ? html`<span class="err-text">${failed} failed</span>` : `${list.filter((c) => c.pass).length} passed`}${unknown ? `, ${unknown} interrupted · result unknown` : ''}${list.some((c) => c.skipped && !c.interrupted) ? `, ${list.filter((c) => c.skipped && !c.interrupted).length} skipped` : ''}`;
      body = html`<ul class="cres-list">${list.map((c, k) => checkResult(c, `${key}:${k}`, { fate: attemptFate(run, attemptOf(h, c, k)), flow }))}</ul>`;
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

/**
 * How a role's own conversation is continued, as the hub says it (reach.js); nothing before the role has one.
 * Of a session the hub has forgotten only the launch record is left: a CLI launch still names its command.
 */
function resumeRows(v) {
  if (!v.sid || (v.L && v.L.state !== 'registered')) return [];
  if (!v.s) {
    const cli = { 'claude-cli': 'claude --resume', 'codex-cli': 'codex resume' }[v.L?.provider];
    return cli ? [['Resume', html`<code class="mono path">${cli} ${v.sid.replace(/^\w+:/, '')}</code>`]] : [];
  }
  const { key, next, command } = reachOf(v.s);
  return [key === 'reopen' && appOf(v.s).kind !== 'terminal' && ['Reopen', next], command && ['Resume', resumeCommand(v.s)]].filter(Boolean);
}

/** Desktop app deep link while it waits for you to press Send. */
function assistedOpen(L, { short = false } = {}) {
  if (!(L?.assisted && /^(codex:\/\/threads\/new|claude:\/\/code\/new)\?/.test(String(L.url || '')) && L.state === 'awaiting-user')) return '';
  return html`<a class="btn btn-primary btn-sm" href="${L.url}">Open in ${APP_NAME[L.provider] || 'the app'}</a><span class="dim">${short ? (L.provider === 'claude-desktop' ? 'Confirm the folder, then press Send.' : 'Then press Send.') : html`Opens a new task with the folder and a startup prompt filled in. ${L.provider === 'claude-desktop' ? 'Confirm the folder, then press Send.' : 'Press Send.'} The role joins once that prompt reaches the hub.`}</span>`;
}

/** Diagnostics behind a role's "Launch details": process, permissions, paths, ids, resume command. */
function launchDetails(v) {
  const { L, s, sid } = v;
  const rows = [];
  if (L) {
    const [label, kind] = LAUNCH_CHIP[L.state] || [L.state || '?', 'muted'];
    rows.push(['Launch', html`${chip(`fresh ${PROVIDER[L.provider] || L.provider || L.agent}`, 'muted')}${chip(label, kind)}${L.assisted ? chip('assisted: you press Send', 'muted') : ''}`]);
    if (L.pid) rows.push(['Process', html`<span class="mono">pid ${L.pid}</span>${L.exit ? html` <span class="dim">exited ${L.exit.code ?? L.exit.signal ?? ''}${L.killed ? ` (${L.killed.why})` : ''}</span>` : ''}`]);
    if (L.sandbox || L.permissionMode) rows.push(['Permissions', html`${L.sandbox ? html`sandbox <span class="mono">${L.sandbox}</span> ` : ''}${L.permissionMode ? html`mode <span class="mono">${L.permissionMode}</span>` : ''}`]);
    if (L.model) rows.push(['Requested model', html`<span class="mono">${L.model}</span>`]);
    if (L.effort) rows.push(['Requested reasoning effort', html`<span class="mono">${L.effort}</span>`]);
    if (L.cwd) rows.push([folderDiffers(v) ? 'Requested folder' : 'Folder', html`<span class="mono path">${L.cwd}</span>`]);
    if (folderDiffers(v)) rows.push(['App reports', html`<span class="mono path">${s.cwd}</span>`]);
    if (L.logFile) rows.push(['Log', html`<span class="mono path">${L.logFile}</span>`]);
    if (L.startedAt) rows.push(['Started', timeAgo(L.startedAt)]);
    if (L.registeredAt) rows.push(['Registered', timeAgo(L.registeredAt)]);
  } else if (s?.cwd) rows.push(['Folder', html`<span class="mono path">${s.cwd}</span>`]);
  if (sid) rows.push(['Session id', html`<span class="mono path">${sid}</span>`]);
  rows.push(...resumeRows(v));
  return rows.length ? html`<dl class="kv launch-kv">${rows.map(([k, val]) => html`<div class="kv-row"><dt>${k}</dt><dd>${val}</dd></div>`)}</dl>` : html`<p class="dim">Nothing launched or bound yet.</p>`;
}

/**
 * Is a role held between steps? The hub's policy (FlowEngine.holdsFor): the run's hold, or the own
 * hold of the launch behind the role's current session. A launch's `hold: false` does not override
 * the run's hold, and a desktop role is held like any other when the run holds.
 */
export function roleHeld(run, role) {
  return !!(run?.hold || launchFor(run, role)?.hold);
}
function holdSummary(run, flow) {
  const roles = runRoles(run, flow);
  const held = roles.filter((r) => roleHeld(run, r));
  const text = !held.length ? 'off' : held.length === roles.length ? 'on for every role' : `on for ${held.map((r) => roleLabel(flow, r).toLowerCase()).join(', ')}; off for ${roles.filter((r) => !held.includes(r)).map((r) => roleLabel(flow, r).toLowerCase()).join(', ')}`;
  return html`<p class="dim">Held between steps: <strong>${text}</strong></p>`;
}

/** A role's full card (Roles tab): identity, model and state always visible; diagnostics behind Launch details. */
function roleCard(run, flow, role) {
  const v = roleView(run, role);
  const key = `${run.id}:${role}`;
  const open = !!st.ui.runs.roleOpen[key];
  const did = domId('launch', run.id, role);
  const L = v.L;
  return html`<li class="${cls('cast-row', v.expecting && 'is-expecting')}" data-key="${`role-${role}`}">
    <div class="cast-head"><span class="cast-role-l">${roleLabel(flow, role)}</span>${agentMark(v.agent)}<span class="cast-prov">${v.provider || 'no session'}</span>${v.sid && v.s ? sessionChip(v.sid) : v.sid ? html`<span class="schip schip-unknown mono" title="${v.sid}">${F.shortId({ id: v.sid })}</span>` : ''}${v.sid ? copyBtn(v.sid) : ''}${chip(v.state.label, v.state.kind, v.state.title)}${folderWarning(v)}${v.expecting ? html`<span class="chip chip-live">${lamp('working')}its turn</span>` : ''}${roleHeld(run, role) ? chip('held between steps', 'muted') : ''}</div>
    <div class="cast-model">${roleModel(v)}</div>
    ${mcpLine(run, flow, role)}
    ${assistedOpen(L) ? html`<p class="launch-line">${assistedOpen(L)}</p>` : ''}
    ${L?.error ? html`<pre class="launch-error">${L.error}</pre>` : ''}
    ${L || v.sid ? html`<button type="button" class="disc-btn" id="${`${did}-btn`}" data-act="role-details" data-k="${key}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${did}">${icon(open ? 'chevD' : 'chevR', 14)}<span>Launch details</span></button>
    <div class="launch-info" id="${did}"${open ? '' : raw(' hidden')}>${open ? launchDetails(v) : ''}</div>` : ''}
  </li>`;
}

/** An MCP run: where the role's connection stands (enrollment sent, connected, verified, revoked) and the way to send it a new token. */
function mcpLine(run, flow, role) {
  if (run.transport !== 'mcp') return '';
  if (run.comparison && role !== 'coordinator' || run.collaboration && role.startsWith('worker')) {
    const worker = (run.comparison || run.collaboration).workers.find(w => w.role === role);
    return html`<p class="cast-mcp dim">${worker?.runId ? html`MCP connection belongs to <a href="${`#/runs/${worker.runId}`}">this worker's run</a>.` : 'MCP enrollment is sent when this worker starts.'}</p>`;
  }
  const en = F.obj(run.enrollment)[role]; const cap = F.obj(run.capabilities)[role];
  const active = ['starting', 'running', 'paused'].includes(run.status);
  let label; let kind; let note;
  if (cap?.verifiedAt && !cap.revokedAt) { label = 'MCP verified'; kind = 'done'; note = html`probe ${timeAgo(cap.verifiedAt)}`; }
  else if (en?.state === 'connected') { label = 'MCP connected'; kind = 'live'; note = 'waiting for its probe'; }
  else if (en?.state === 'issued') { label = 'MCP enrollment sent'; kind = 'muted'; note = html`not connected yet · token valid until ${F.clock(en.expiresAt)}`; }
  else if (en?.state === 'revoked') { label = 'MCP enrollment revoked'; kind = 'attn'; note = en.reason || ''; }
  else { label = 'MCP not enrolled'; kind = 'attn'; note = 'no enrollment token for this role'; }
  const waiting = run.awaiting?.role === role ? html` · <span class="strong">${stepName(flow, run.awaiting.stepId)}</span> waits for it` : '';
  return html`<p class="cast-mcp">${chip(label, kind)}<span class="dim">${note}${waiting}</span>${active ? btn('Reissue enrollment', { act: 'run-enroll', data: { id: run.id, role }, size: 'sm', variant: 'ghost', busyKey: `enroll:${run.id}`, title: 'Revokes this role\'s token and handle and sends a new token to its session' }) : ''}</p>`;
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

function summaryBlock(it) {
  const s = it.summary;
  if (!s) return '';
  if (s.status === 'done') {
    const tip = helpTip(`summary-${it.id}`, `Summary by the hub's model${s.model ? ` (${s.model})` : ''}; the original message is kept below.`, { label: 'message summary provenance' });
    return html`<div class="hubsum"><p class="hubsum-text">${s.text} ${tip.button}</p>${tip.text}</div>`;
  }
  const states = { pending: ['refresh', 'Summarizing', 'The hub is summarizing this message.'], deferred: ['clock', 'Summary deferred', 'The summary queue is full. Ask again to retry.'], error: ['alert', 'Summary failed', s.error || 'The summary request failed.'], unavailable: ['info', 'Summary off', s.error || "The hub's summary model is off."] };
  const state = states[s.status];
  if (!state) return '';
  const tip = helpTip(`summary-${it.id}`, state[2], { label: 'summary status' });
  return html`<div class="hubsum hubsum-state dim">${icon(state[0], 14, s.status === 'pending' ? 'spin' : '')}<span>${state[1]}</span>${tip.button}${tip.text}${['error', 'deferred'].includes(s.status) ? html`<button type="button" class="linkbtn" data-act="summary-retry" data-id="${it.id}">${s.status === 'error' ? 'Retry' : 'Ask again'}</button>` : ''}</div>`;
}

function messageHeading(it, run, who, notification) {
  const p = messagePresentation(it);
  const flow = flowForRun(run);
  const from = senderRole(it, run);
  const recipient = it.role ? roleLabel(flow, it.role) : F.agentLabel(String(it.sessionId || '').split(':')[0]);
  const detail = [notification ? 'Claude-format notification wrapper; the label describes its presentation, not verified message provenance.' : p.automatic ? 'Automatic flow instruction.' : p.manual ? 'Manually sent by a coordinator; not an automatic flow step.' : it.meta?.launchPrompt ? 'Launcher startup instruction; awaiting the READY reply.' : it.kind === 'user' ? 'Submitted prompt; the hook does not identify its author.' : null,
    `Source: ${it.source || 'unknown'}.`, it.meta?.runId ? `Run: ${it.meta.runId}.` : null,
    it.meta?.type ? `Type: ${it.meta.type}.` : null, it.meta?.step ? `Step: ${it.meta.step}.` : null,
    it.meta?.from ? `From: ${it.meta.from}.` : null, `Session: ${it.sessionId}.`,
    it.transport ? `Transport: ${it.transport}.` : null,
    it.submittedAt ? `Submitted to the Codex queue ${F.stamp(it.submittedAt)}${it.queueId ? ` (queue entry ${it.queueId})` : ''}.` : null,
    p.delivery === 'delivered' ? `Delivered ${F.stamp(it.deliveredAt)}.` : p.delivery === 'queued' ? 'Waiting for delivery; not injected yet.'
      : p.delivery === 'submitted' ? 'Not delivered yet: it runs when that thread next starts a turn; the hub cannot recall it.'
        : p.delivery === 'uncertain' ? 'Uncertain: the codex queue command did not finish, so Codex may hold it. It is not sent again.' : p.delivery ? 'Not delivered.' : null,
    it.meta?.completionPromptId ? `Reply to completion prompt ${it.meta.completionPromptId}.` : null,
    it.kind === 'assistant' && !it.text?.trim() ? 'The Stop hook supplied no final text. Check Transcript; no intermediate text is substituted.' : null,
  ].filter(Boolean).join(' ');
  const tip = helpTip(`message-${it.id}`, detail, { label: 'message provenance' });
  const step = flow?.steps?.find((s) => s.id === it.meta?.step);
  return html`${p.hub || it.kind === 'user' ? '' : who}<span class="arch-kind">${icon(notification ? 'hub' : p.icon, 14)}${notification?.label || p.label}</span>${p.automatic && it.meta?.step ? chip(step?.label || it.meta.step, 'muted') : ''}${p.hub || it.kind === 'user' ? html`<span class="arch-route">${from ? `${roleLabel(flow, from)} → ` : '→ '}${recipient}</span>` : ''}${p.delivery ? chip(p.delivery === 'submitted' ? 'in Codex queue' : F.humanize(p.delivery), ['queued', 'submitted', 'uncertain'].includes(p.delivery) ? 'queued' : 'muted') : ''}${tip.button}${tip.text}`;
}

function transcriptLabel(it) {
  if (it.label) return it.label;
  if (it.entryRole === 'assistant' && it.kind === 'text') {
    if (it.phase === 'commentary') return 'Progress';
    if (it.phase === 'final_answer' || it.source === 'stop-hook') return 'Final reply';
  }
  return `${it.entryRole || ''} ${it.kind || ''}`.trim();
}

function archiveItem(it, page, tab, a, runId) {
  const sess = page.sessions?.[it.sessionId] || {};
  const agent = it.agent || sess.agent || String(it.sessionId || '').split(':')[0];
  const notification = tab === 'messages' ? agentNotification(it, agent) : null;
  const key = `${tab}:${it.id}`;
  const open = !!a.open[key];
  const conversational = tab === 'messages' ? ['user', 'assistant', 'progress', 'partner', 'hub'].includes(it.kind) : it.kind === 'text';
  const SHOW = 50_000; // display limit only: the archive keeps the full text (link below)
  const fullText = String(it.text || '');
  const text = fullText.length > SHOW ? fullText.slice(0, SHOW) : fullText;
  const lines = text.split('\n').length;
  const hasSummary = it.summary?.status === 'done';
  const automatic = tab === 'messages' && messagePresentation(it).automatic;
  const preview = hasSummary || automatic;
  // Summarized messages and automatic flow originals always start as two-line previews.
  // Even a short original can wrap past two lines in a narrow card; always let a summarized
  // message expand instead of guessing whether the CSS preview clipped it from character count.
  const folded = tab === 'transcript' && (it.kind === 'context' || it.kind === 'thinking');
  const long = !folded && (preview || text.length > 1200 || lines > 16);
  const who = html`${agentMark(agent)}<span class="strong">${it.role ? roleLabel(null, it.role) : F.agentLabel(agent)}</span>${sess.forgotten ? chip('forgotten session', 'muted') : sess.name ? html`<span class="dim">${F.clip(sess.name, 40)}</span>` : ''}`;
  const tag = tab === 'messages'
    ? messageHeading(it, runById(runId), who, notification)
    : html`${chip(transcriptLabel(it), it.from === 'hub' ? 'state' : 'muted')}${it.source === 'stop-hook' ? chip('from Stop hook', 'state', 'The transcript file did not (yet) contain this final message; the hub kept the Stop hook text') : ''}${it.isError ? chip('error', 'attn') : ''}`;
  // A plain link sends no Authorization header: carry the page's token (the hub also accepts ?token=).
  const href = `${tab === 'messages' ? `/api/messages/${it.id}` : `/api/runs/${encodeURIComponent(runId)}/transcript/${it.id}`}${apiToken ? `?token=${encodeURIComponent(apiToken)}` : ''}`;
  const truncated = fullText.length > text.length ? html`<p class="dim">Showing ${F.num(text.length)} of ${F.num(fullText.length)} characters. <a href="${href}" target="_blank" rel="noopener">Open the full entry</a></p>` : '';
  const body = folded
    ? html`<details class="msg-notification" data-key="${key}-context"><summary>${it.kind === 'context' ? 'Show context' : 'Show details'}</summary><pre class="arch-pre">${text}</pre></details>`
    : notification
    ? html`${hasSummary ? '' : html`<p class="msg-body">${notification.preview}</p>`}<details class="msg-notification" data-key="${key}-notification"><summary>Show notification details</summary><div class="hist-msg md">${raw(md(text))}</div></details>`
    : conversational
    ? html`<div class="${cls('hist-msg', 'md', long && !open && (preview ? 'is-preview' : 'is-clamped'))}"${preview ? raw(' aria-label="Original message"') : ''}>${raw(md(text))}</div>`
    : html`<pre class="${cls('arch-pre', long && !open && 'is-clamped')}">${text}</pre>`;
  const label = preview ? (open ? 'Hide original' : 'Show original') : (open ? 'Show less' : 'Show everything');
  // A reply is a card with its agent's edge, progress is quiet, and what was sent to a role (a flow
  // instruction, a hub or partner message, a submitted prompt) has a header band saying what and to whom.
  const shape = tab !== 'messages' ? '' : it.kind === 'assistant' ? 'arch-reply' : it.kind === 'progress' ? 'arch-quiet' : ['hub', 'partner', 'user'].includes(it.kind) ? 'arch-in' : '';
  return html`<li class="${cls('arch-item', `arch-${it.kind}`, `arch-agent-${F.agentKey(agent)}`, `ag-${F.agentKey(agent)}`, shape, automatic && 'arch-flow')}" data-key="${key}" id="${`archive-${tab}-${it.id}`}" tabindex="-1">
    <div class="arch-head">${tab === 'messages' ? '' : who}${tag}<span class="grow"></span><time title="${F.stamp(it.ts)}">${F.clock(it.ts)}</time></div>
    <div class="arch-main">${summaryBlock(it)}
    ${body}${truncated}
    ${long && !notification ? html`<button type="button" class="linkbtn arch-more" data-act="arch-toggle" data-run="${runId}" data-k="${key}" aria-expanded="${open ? 'true' : 'false'}">${label}</button>` : ''}</div>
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
  const latest = tab === 'messages' ? page?.items.findLast((it) => it.kind === 'assistant' && it.text?.trim() && !it.meta?.launchReady) : null;
  const tabBtn = (v, label, ic) => html`<button type="button" class="${cls('seg-btn', tab === v && 'is-on')}" data-act="arch-tab" data-run="${run.id}" data-v="${v}" aria-pressed="${tab === v ? 'true' : 'false'}">${icon(ic, 15)}${label}</button>`;
  const hint = tab === 'messages'
    ? "Claude and Codex progress updates, final assistant replies, submitted prompts and flow instructions from the hub's archive. Progress is ordinary assistant commentary during work; thinking stays in Transcript. Tools fold by default. Summarized messages and flow instructions show a two-line original preview; expand to read the full original. Delivery state distinguishes queued instructions from delivered ones."
    : "Text and tool entries copied from the sessions' transcripts while they were in this run; a final message the transcript had not written yet comes from the Stop hook.";
  let body;
  if (!page || (!page.loaded && !page.error)) body = skeleton(3);
  else if (page.error && !page.items.length) body = empty("Couldn't load the run archive.", page.error, btn('Try again', { act: 'arch-reload', data: { run: run.id } }));
  else if (!page.items.length) body = html`<p class="dim">${tab === 'messages' ? 'No messages recorded for this run yet.' : 'No transcript entries cached yet. Transcripts are copied while sessions are working and after turns end.'}</p>`;
  else {
    const tools = page.items.filter((it) => (tab === 'messages' ? it.kind === 'tool' : it.kind === 'tool_use')).length;
    // "Load older" sits outside the list: folding or hiding tool calls can never hide it.
    body = html`<div class="arch-pager">${page.hasMore ? btn(page.loading ? 'Loading…' : 'Load older', { act: 'arch-older', data: { run: run.id }, size: 'sm', variant: 'ghost', disabled: page.loading }) : html`<span class="dim">Beginning of the run.</span>`}<span class="dim">${F.num(page.items.length)} loaded${page.total != null ? ` of ${F.num(page.total)}` : ''}${tools ? ` · ${F.plural(tools, 'tool call')}` : ''}</span></div>
    <ol class="archlist">${archiveList(run, a, tab, page)}</ol>`;
  }
  return html`<section class="run-archive">
    <div class="arch-bar"><div class="seg arch-seg" role="group" aria-label="Archive view">${tabBtn('messages', 'Messages', 'conversations')}${tabBtn('transcript', 'Transcript', 'file')}</div>${helpTip(`archive-${run.id}`, hint, { label: 'archive views' }).button}${helpTip(`archive-${run.id}`, hint, { label: 'archive views' }).text}${latest ? btn('Latest reply', { act: 'arch-latest', data: { id: latest.id }, ic: 'chevD', size: 'sm', variant: 'ghost' }) : ''}${toolSwitches()}<span class="grow"></span>${page?.loading ? html`<span class="dim">${icon('refresh', 14, 'spin')} loading</span>` : ''}</div>
    ${body}
  </section>`;
}

// ------------------------------------------------------------------ actions bar + composer
/**
 * The run's title in the header, with the flow name and the run id beside it as metadata: the hub's
 * title (generated, named by hand, or its fallback) and an Edit action, or the inline editor —
 * Enter saves, Escape cancels, a refused save keeps the draft and says why.
 */
function titleBlock(run, flow) {
  const title = runTitle(run);
  const edit = st.ui.runs.titleEdit[run.id];
  const gen = run.title?.generation;
  const meta = html`<span class="detail-flow" title="Flow">${flow?.name || run.flowId}</span><span class="mono dim">${run.id}</span>${statusChip(run)}`;
  if (!edit) {
    return html`<h2 id="run-title" class="detail-title" title="${title}">${title}</h2>${btn('', { act: 'run-title-edit', data: { id: run.id }, ic: 'edit', size: 'sm', variant: 'ghost', title: 'Edit title', extra: 'title-edit-btn' })}${gen?.status === 'pending' ? html`<span class="title-naming dim" role="status" title="The hub's LLM is naming this run">${icon('refresh', 13, 'spin')}<span class="sr-only">Naming this run…</span></span>` : ''}${meta}`;
  }
  const draft = st.ui.runs.titleDraft[run.id] ?? title;
  const src = run.title?.source;
  const hint = src === 'manual' ? 'Named by hand.' : src === 'generated' ? "Named by the hub's LLM; a title you type replaces it for good." : 'From the task; a title you type is kept for good.';
  return html`<h2 id="run-title" class="sr-only">${title}</h2>
    <form class="title-edit" data-submit="run-title-save" data-escape="run-title-cancel" data-id="${run.id}" novalidate>
      <label class="sr-only" for="run-title-input">Run title</label>
      <input id="run-title-input" class="input title-input" type="text" data-bind="ui.runs.titleDraft" data-bind-key="${run.id}" value="${draft}" autocomplete="off" spellcheck="false" aria-invalid="${edit.error ? 'true' : 'false'}" aria-describedby="run-title-help">
      ${btn('Save', { type: 'submit', size: 'sm', variant: 'primary', busyKey: `title:${run.id}` })}
      ${btn('Cancel', { act: 'run-title-cancel', data: { id: run.id }, size: 'sm' })}
      <p id="run-title-help" class="${cls('title-help', edit.error && 'err-text')}" role="${edit.error ? 'alert' : 'note'}">${edit.error || `${hint} Enter saves, Escape cancels.`}</p>
    </form>${meta}`;
}

function runActions(run, flow) {
  if ((run.comparison || run.collaboration || run.flow?.specialists) && ACTIVE.has(run.status)) return html`<div class="run-actions">${btn('Stop run', { act: 'run-stop', data: { id: run.id }, ic: 'stop', size: 'sm', variant: 'danger' })}</div>`;
  if (run.status === 'starting') return html`<div class="run-actions">${btn('Stop run', { act: 'run-stop', data: { id: run.id }, ic: 'stop', size: 'sm', variant: 'danger', busyKey: `stop:${run.id}`, title: 'Stops the run and the sessions it launched' })}</div>`;
  // An ended run can be started again: the run form opens with this run's parameters and role settings. (Not a worker's child run.)
  if (run.status !== 'running' && run.status !== 'paused') return FINISHED.has(run.status) && !run.parentRunId && st.flows.length ? html`<div class="run-actions">${btn('Run again', { act: 'run-again', data: { id: run.id }, ic: 'retry', size: 'sm', title: 'Start a new run with the same flow, parameters and role settings' })}</div>` : '';
  const roles = Object.keys(F.obj(run.bindings));
  const steps = F.arr(flow?.steps).filter(s => !s.human);
  const u = st.ui.runs;
  const advanceTo = steps.some((s) => s.id === u.advanceTo) ? u.advanceTo : '';
  return html`<div class="run-actions">
    ${btn('Stop run', { act: 'run-stop', data: { id: run.id }, ic: 'stop', size: 'sm', variant: 'danger', busyKey: `stop:${run.id}` })}
    ${roles.length === 2 && run.status === 'running' ? btn('Swap roles', { act: 'run-swap', data: { id: run.id, a: roles[0], b: roles[1] }, ic: 'swap', size: 'sm', title: `${roleLabel(flow, roles[0])} ↔ ${roleLabel(flow, roles[1])}`, busyKey: `swap:${run.id}` }) : roles.length > 2 ? html`<span class="inline-form">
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
  const tip = helpTip(`composer-${run.id}`, "Delivered like a hub message; the run's routing is not changed.", { label: 'run messages' });
  return html`<form class="composer composer-run" data-submit="run-message" data-id="${run.id}" data-key="${`compose-${run.id}`}">
    <div class="composer-row">
      <label class="inline-field"><span>Message the</span><select class="input input-sm" data-bind="${`ui.runs.compose.${run.id}.role`}" data-rerender>${roles.map((r) => html`<option value="${r}"${r === role ? raw(' selected') : ''}>${roleLabel(flow, r)}</option>`)}</select></label>
      ${sessionChip(run.bindings[role])}<span class="dim">in run <span class="mono">${run.id}</span></span>
    </div>
    <textarea class="input composer-text" rows="2" data-bind="${`ui.runs.compose.${run.id}.text`}" data-rerender data-enter-submit placeholder="${`An ad-hoc instruction for the ${roleLabel(flow, role).toLowerCase()}, sent inside this run`}" aria-label="Message">${c.text}</textarea>
    <div class="composer-foot">${tip.button}${tip.text}<span class="grow"></span><button type="submit" class="btn btn-primary btn-sm"${busy || !c.text.trim() ? raw(' disabled') : ''}>${icon('send')}<span>${busy ? 'Sending…' : 'Send'}</span></button></div>
  </form>`;
}

// ------------------------------------------------------------------ detail: header
/** Only what needs you: a failed start, a role that could not start, a desktop app waiting for Send, failed checks. */
function runAlerts(run, flow, { startFailed = false } = {}) {
  const items = [];
  if (run.awaiting && ['starting', 'running'].includes(run.status)) items.push(html`<li class="ralert ralert-act" data-key="mcp-awaiting">${icon('clock', 14)}<span><strong>${roleLabel(flow, run.awaiting.role)}</strong> has not connected through MCP yet: the instruction of <strong>${stepName(flow, run.awaiting.stepId)}</strong> waits for its probe (its token went with its first prompt).</span>${btn('Reissue enrollment', { act: 'run-enroll', data: { id: run.id, role: run.awaiting.role }, size: 'sm', variant: 'ghost', busyKey: `enroll:${run.id}` })}</li>`);
  for (const role of runRoles(run, flow)) {
    const L = launchFor(run, role);
    // A role whose turn it is, in a conversation nothing runs: only you can reopen it (the hub resumes the CLIs it launched itself).
    const v = roleView(run, role);
    if (v.expecting && v.s?.status === 'ended' && run.status === 'running' && (!L || L.assisted)) {
      const reach = reachOf(v.s);
      const href = openHref(reach);
      items.push(html`<li class="ralert ralert-act" data-key="${`reopen-${role}`}">${icon('clock', 14)}<span>The run waits for <strong>${roleLabel(flow, role)}</strong>, whose conversation is closed. ${reach.next || ''}</span>${href ? html`<a class="linkbtn" href="${href}">Open it</a>` : reach.command ? html`<button type="button" class="linkbtn" data-act="run-role-details" data-run="${run.id}" data-role="${role}">How to resume</button>` : ''}</li>`);
    }
    if (!L) continue;
    if (assistedOpen(L)) items.push(html`<li class="ralert ralert-act" data-key="${`open-${role}`}">${icon('external', 14)}<span><strong>${roleLabel(flow, role)}</strong> waits for you in ${APP_NAME[L.provider] || 'the app'}.</span>${assistedOpen(L, { short: true })}</li>`);
    if (!startFailed && roleFailed(L)) items.push(html`<li class="ralert ralert-attn" data-key="${`fail-${role}`}">${icon('alert', 14)}<span><strong>${roleLabel(flow, role)}</strong> could not start${L.error ? html`: <span class="ralert-msg">${F.clip(F.oneLine(L.error), 160)}</span>` : ''}</span><button type="button" class="linkbtn" data-act="run-role-details" data-run="${run.id}" data-role="${role}">Launch details</button></li>`);
  }
  const gated = run.status === 'paused' && run.gate?.kind === 'checks';
  for (const f of openChecks(run)) {
    items.push(html`<li class="ralert ralert-attn" data-key="${`chk-${f.attempt}`}">${icon('x', 14)}<span>Check <strong>${f.label || f.id}</strong> ${f.interrupted ? 'was interrupted; outcome unknown on' : 'failed on'} ${stepName(flow, f.step)} ${timeAgo(f.ts)}, unresolved</span>${f.type === 'schema' ? '' : btn('Retry', { act: 'run-retry', data: { id: run.id, step: f.step, check: f.id }, ic: 'retry', size: 'sm', variant: 'ghost', busyKey: `retry:${run.id}`, title: `Run ${f.label} of ${stepName(flow, f.step)} again now; nothing is sent to any session` })}${gated ? '' : html`<button type="button" class="linkbtn" data-act="run-check-details" data-run="${run.id}" data-k="${`${run.id}:open:${f.attempt}`}">Check details</button>`}</li>`);
  }
  return items.length ? html`<ul class="run-alerts" aria-label="Needs attention">${items}</ul>` : '';
}

const roleFailed = (L) => !!L && (L.state === 'failed' || (!!L.error && L.state !== 'registered'));

/** The run could not start: what failed, and a way to each failed role's launch details. */
function startFailedBanner(run, flow) {
  const note = F.arr(run.history).find((h) => h.event === 'launch-failed')?.note || '';
  const failed = runRoles(run, flow).filter((role) => roleFailed(launchFor(run, role)));
  const desktop = Object.values(F.obj(run.launch)).some((L) => L?.assisted);
  const cleanup = desktop ? 'The hub stopped any CLI processes it launched. Desktop sessions remain open in their apps; close unwanted sessions there.' : 'Every process it launched was stopped; no session was left running unbound.';
  return html`<div class="banner banner-attn" role="alert">${icon('alert')}<div><strong>The run could not start</strong><pre class="launch-error">${note}</pre><p>${cleanup}${failed.map((role) => html` <button type="button" class="linkbtn" data-act="run-role-details" data-run="${run.id}" data-role="${role}">${roleLabel(flow, role)} launch details</button>`)}</p></div></div>`;
}

/** One line per role: role, provider, session (truncated, full name in its title), model and state. */
function roleStrip(run, flow) {
  const roles = runRoles(run, flow);
  if (!roles.length) return '';
  return html`<ul class="rstrip" aria-label="Roles">${roles.map((role) => {
    const v = roleView(run, role);
    return html`<li class="${cls('rstrip-item', v.expecting && 'is-turn')}" data-key="${role}">
      <span class="rstrip-role">${roleLabel(flow, role)}</span>
      <span class="rstrip-who">${agentMark(v.agent)}<span class="rstrip-prov">${v.provider || 'no session'}</span>${v.s ? html`<a class="rstrip-name" href="${convHref(v.s.id)}" title="${`${F.sessionTitle(v.s)} · ${v.s.id}`}">${F.sessionTitle(v.s)}</a>` : ''}</span>
      <span class="rstrip-model">${roleModel(v, { compact: true })}</span>
      <span class="rstrip-state">${chip(v.state.label, v.state.kind, v.state.title)}${folderWarning(v)}${v.expecting ? html`<span class="chip chip-live">${lamp('working')}its turn</span>` : ''}</span>
    </li>`;
  })}</ul>`;
}

/** The task in one or two lines: the AI summary when there is one, else a labelled preview, and a link to the Task tab. */
function taskLine(run) {
  const t = selectTask(run.params);
  if (!t || t.empty) return '';
  const ts = run.taskSummary;
  const ai = ts?.status === 'done' && ts.text;
  const short = ts?.status === 'short';
  return html`<p class="run-task">${ai ? html`<span class="chip chip-ai" title="${`Task summary written by the hub's LLM${ts.model ? ` (${ts.model})` : ''}, not by a person or an agent`}">AI summary</span>` : html`<span class="chip chip-muted" title="${short ? 'The whole task' : 'The start of the task, clipped; not a summary'}">${short ? 'Task' : 'Preview'}</span>`}<span class="run-task-text">${ai ? ts.text : short ? F.oneLine(t.text) : F.clip(F.oneLine(t.text), 220)}</span><button type="button" class="linkbtn" data-act="run-tab" data-v="task">Read the task</button></p>`;
}

function statusLine(run, flow) {
  if (run.checkActivity) return checkActivityLine(run);
  if (run.gate?.kind === 'check-interrupted') return html`Check interrupted · outcome unknown · retry or waive in Checks`;
  if (run.collaboration && run.status === 'running' && ['workers','verify'].includes(run.step)) return html`${run.collaboration.tasks.filter(t => t.state === 'done').length} of ${run.collaboration.tasks.length} tasks done · ${run.step === 'verify' ? 'final integration and verification' : `worker round ${run.collaboration.round || 1}`}.`;
  if (run.comparison && run.status === 'paused' && run.step === 'choice') return html`Compare the results below and choose an alternative.`;
  if (specialistStatus(run)) return specialistStatus(run);
  if (isSpecialistGate(run)) return html`Paused for your decision on review round ${run.gate.round} ${timeAgo(run.gate.since)}${run.gate.complete ? '' : html`: <strong>approval is blocked</strong> until every reviewer has a valid review`}.`;
  if (run.comparison && run.status === 'running' && run.step === 'workers') {
    const workers = F.arr(run.comparison.workers); const settled = workers.filter(w => ['done','failed','stopped'].includes(w.status)).length;
    if (run.comparison.mode === 'discussion') return html`Round ${run.comparison.round || 1}: ${settled} of ${workers.length} contributions in. The coordinator synthesizes the round when every participant has answered or stopped.`;
    return html`${settled} of ${workers.length} alternatives finished. The coordinator compares them when every worker has finished or stopped.`;
  }

  const step = F.arr(flow?.steps).find((s) => s.id === run.step);
  const ended = F.toMs(run.endedAt);
  if (run.status === 'starting') return html`Launching ${F.plural(Object.keys(F.obj(run.launch)).length, 'fresh session')}: ${Object.values(F.obj(run.launch)).filter((L) => L.state === 'registered').length} registered so far. The first step starts once every role has registered.`;
  if (run.status === 'paused' && run.gate?.kind === 'workspace') return html`Paused at <strong>${step?.label || run.step}</strong>: desktop folder mismatch`;
  if (run.status === 'paused' && run.gate?.kind === 'checks') return html`Paused before <strong>${stepName(flow, run.gate.to)}</strong> ${timeAgo(run.gate.since)}: ${F.plural(openChecks(run).length, blockedNoun(openChecks(run)))} to retry or waive first`;
  if (run.status === 'paused') return html`Paused at <strong>${step?.label || run.step || '?'}</strong>, waiting for your review ${timeAgo(run.gate?.since)}`;
  if (run.status === 'running') return html`At <strong>${step?.label || run.step || '?'}</strong>${run.expecting?.sessionId ? html`, waiting on ${sessionChip(run.expecting.sessionId, { showStatus: false })}` : ''}. Started ${timeAgo(run.createdAt)}${Date.now() - (F.toMs(run.createdAt) || Date.now()) > 60e3 ? `, running for ${F.since(run.createdAt)}` : ''}.`;
  return html`${run.step ? html`Ended at <strong>${step?.label || run.step}</strong>` : 'Ended before its first step'}${run.outcome ? html` with outcome <strong>${run.outcome}</strong>` : ''}${ended ? html` ${timeAgo(ended)} after ${F.duration(ended - (F.toMs(run.createdAt) || ended))}` : ''}.`;
}

// ------------------------------------------------------------------ detail: tab panels
function collaborationPanel(run) {
  const c = run.collaboration;
  if (!c) return '';
  return html`<section class="comparison-panel"><h3>${c.mode === 'coordinator' ? 'Coordinated workers' : 'Board-led workers'} · experimental</h3>
    <p class="dim">One shared checkout. Task and file claims coordinate edits; final verification follows all worker rounds.</p>
    ${c.error ? html`<p class="err-text">${c.error}</p>` : ''}
    <div class="comparison-options">${c.workers.map(w => html`<article class="comparison-option"><header><strong>${w.label}</strong><span class="chip">${w.status}</span></header>
      ${w.runId ? html`<a href="${`#/runs/${w.runId}`}">Open worker run</a>` : ''}
      ${w.result ? html`<details><summary>Worker result</summary><div class="md">${raw(md(w.result))}</div></details>` : ''}</article>`)}</div>
    ${c.tasks.length ? html`<div class="usage-scroll cooperative-tasks"><table class="usage-table"><thead><tr><th>Task</th><th>State</th><th>Owner / assignment</th><th>Paths</th><th>Dependencies</th></tr></thead><tbody>${c.tasks.map(t => html`<tr><td>${t.id}: ${t.title}</td><td>${t.state}</td><td>${t.claimOwner?.sessionId || t.assignee || 'Any worker'}</td><td>${t.paths.join(', ')}</td><td>${t.dependsOn.join(', ') || 'None'}</td></tr>`)}</tbody></table></div>` : html`<p class="dim">Waiting for the task plan.</p>`}
    ${c.verifierRunId ? html`<p><a href="${`#/runs/${c.verifierRunId}`}">Final integration and verification</a></p>` : ''}
  </section>`;
}

function comparisonPanel(run) {
  const c = run.comparison;
  if (!c?.workers) return run.parentRunId ? html`<p><a href="${`#/runs/${run.parentRunId}`}">← Parent run</a></p>` : '';
  const discussion = c.mode === 'discussion';
  return html`<section class="comparison-panel"><h3>${discussion ? `Brainstorm · round ${c.round || 1}` : 'Independent alternatives'}</h3>${c.error ? html`<p class="err-text">${c.error}</p>` : ''}
    <div class="comparison-options">${c.workers.map(w => html`<article class="comparison-option"><header><strong>${w.label}</strong><span class="chip">${w.status}</span>${c.selected === w.role ? html`<span class="chip">Selected</span>` : ''}</header>
      <p class="comparison-usage">${usageFigures(run.usage?.sessions?.find(s => s.role === w.role)?.usage, { partial: false })}</p>
      ${w.runId ? html`<a class="linkbtn" href="${`#/runs/${w.runId}`}">Open worker run</a>` : ''}
      ${w.result ? html`<details><summary>${F.clip(w.result.split('\n').find(l => l.trim()) || 'Result', 180)}</summary><div class="md">${raw(md(w.result))}</div></details>` : html`<p class="dim">${discussion ? 'Awaiting contribution' : 'Awaiting result'}</p>`}
      ${w.error ? html`<p class="err-text">${w.error}</p>` : ''}
      ${run.status === 'paused' && run.step === 'choice' && w.status === 'done' && w.outcome !== 'failed' ? html`<button class="btn btn-primary btn-sm" data-act="comparison-choose" data-id="${run.id}" data-role="${w.role}">Choose ${w.label}</button>` : ''}
      ${['running','paused'].includes(run.status) && ['workers','choice'].includes(run.step) && (['failed', 'stopped'].includes(w.status) || w.outcome === 'failed') ? html`<button class="btn btn-sm" data-act="comparison-retry" data-id="${run.id}" data-role="${w.role}">${discussion ? 'Ask this participant again' : 'Retry this alternative'}</button>` : ''}</article>`)}</div>
    ${F.arr(c.rounds).length ? html`<details><summary>Earlier rounds</summary><ul class="comparison-rounds">${c.rounds.map(r => html`<li>Round ${r.round}: ${r.workers.map((w, i) => html`${i ? ', ' : ''}${w.runId ? html`<a href="${`#/runs/${w.runId}`}">${w.label}</a>` : w.label} (${w.status})`)}</li>`)}</ul></details>` : ''}
    ${c.report ? html`<details open><summary>Coordinator comparison</summary><div class="md">${raw(md(c.report))}</div></details>` : ''}
    ${c.selected ? html`<p class="dim">Your choice is recorded. Its changes remain in its workspace; nothing was merged.</p>` : ''}
  </section>`;
}

function rolesPanel(run, flow) {
  const roles = runRoles(run, flow);
  return html`<section class="run-roles" aria-label="Roles">
    ${roles.length ? html`<ul class="cast-list">${roles.map((role) => roleCard(run, flow, role))}</ul>` : html`<p class="dim">This run has no roles.</p>`}
    ${holdSummary(run, flow)}
    ${workspaceSection(run)}
  </section>`;
}

function taskSummaryCard(run, ts) {
  const busy = isBusy(`tasksum:${run.id}`);
  const again = (label, retry) => html`<button type="button" class="linkbtn" data-act="${retry ? 'task-sum-retry' : 'task-sum-request'}" data-id="${run.id}"${busy ? raw(' disabled') : ''}>${label}</button>`;
  switch (ts?.status) {
    case 'short': return '';
    case 'done': return html`<div class="hubsum task-sum">
      <p class="hubsum-head">${icon('sum', 14)}<span class="strong">Task summary</span><span class="chip chip-ai" title="${`Written by the hub's LLM${ts.model ? ` (${ts.model})` : ''}, not by a person or an agent`}">AI${ts.model ? html` · ${F.modelShort(ts.model)}` : ''}</span></p>
      <p class="hubsum-text">${ts.text}</p>
      ${ts.regenError ? html`<p class="task-prov err-text" role="status">${icon('alert', 13)} Regenerating failed${ts.regenAt ? html` ${timeAgo(ts.regenAt)}` : ''}: ${ts.regenError}. This summary is the previous one.</p>` : ''}
      <p class="task-prov dim">Written by the hub's LLM${ts.model ? html` (<span class="mono">${ts.model}</span>)` : ''} from the <code>${ts.field}</code> parameter (${F.num(ts.sourceChars || 0)} characters)${ts.ts ? html`, ${timeAgo(ts.ts)}` : ''}. The original is below, unchanged. ${again('Regenerate', true)}</p>
    </div>`;
    case 'pending': return html`<p class="hubsum hubsum-state dim" role="status">${icon('refresh', 14, 'spin')} Summarizing the task with the hub's LLM…</p>`;
    case 'error': return html`<p class="hubsum hubsum-state" role="status"><span class="err-text">${icon('alert', 14)} The task summary failed${ts.error ? `: ${ts.error}` : ''}.</span> ${again('Retry', true)}</p>`;
    case 'deferred': return html`<p class="hubsum hubsum-state dim" role="status">${icon('clock', 14)} The hub has too many summaries queued. ${again('Ask again', false)}</p>`;
    case 'unavailable': return html`<p class="hubsum hubsum-state dim" title="${ts.error || ''}">${icon('info', 14)} No AI summary: the hub's LLM is off. The full task is below.</p>`;
    case 'none': return html`<p class="hubsum hubsum-state dim">${icon('sum', 14)} Not summarized yet. ${again('Summarize now', false)}</p>`;
    default: return '';
  }
}

function taskPanel(run) {
  const t = selectTask(run.params);
  if (!t) return empty('This run has no task.', 'Its flow takes no task parameter (task, goal, topic, feature, description, prompt or spec). Its settings are under Parameters.');
  if (t.empty) return empty('The task was left empty.', `The run started without a ${t.key}: the session was told what to do some other way (it may already have been working).`);
  const plain = !!st.ui.runs.taskPlain[run.id];
  const seg = (v, label) => html`<button type="button" class="${cls('seg-btn', plain === v && 'is-on')}" data-act="task-view" data-id="${run.id}" data-v="${v ? 'plain' : 'md'}" aria-pressed="${plain === v ? 'true' : 'false'}">${label}</button>`;
  return html`<section class="task-view">
    ${taskSummaryCard(run, run.taskSummary)}
    <section class="task-orig" aria-labelledby="task-orig-h">
      <div class="sec-head"><h3 class="sec-title" id="task-orig-h">Original task</h3><span class="sec-meta">the <code>${t.key}</code> parameter · ${F.num(t.text.length)} characters</span><div class="sec-actions"><div class="seg seg-sm" role="group" aria-label="Show the task as">${seg(false, 'Formatted')}${seg(true, 'Plain text')}</div></div></div>
      ${plain ? html`<pre class="task-plain">${t.text}</pre>` : html`<div class="task-md md">${raw(md(t.text))}</div>`}
    </section>
  </section>`;
}

function paramValue(v) {
  if (typeof v === 'boolean') return html`<span>${v ? 'yes' : 'no'}</span>`;
  if (typeof v === 'number') return html`<span class="mono">${String(v)}</span>`;
  if (v === null || v === undefined) return html`<span class="dim">not set</span>`;
  if (typeof v === 'string') {
    if (v === '') return html`<span class="dim">empty</span>`;
    return v.includes('\n') || v.length > 120 ? html`<pre class="param-pre">${v}</pre>` : html`<span class="mono param-v">${v}</span>`;
  }
  return html`<pre class="param-pre">${JSON.stringify(v, null, 2)}</pre>`;
}

function paramsPanel(run, flow) {
  const t = selectTask(run.params);
  const rows = Object.entries(F.obj(run.params)).filter(([k]) => k !== t?.key);
  return html`<section class="run-params" aria-label="Parameters">
    ${rows.length ? html`<dl class="kv params-kv">${rows.map(([k, v]) => {
      const pl = paramLabel(k, flow?.params?.[k]);
      const h = helpTip(`param:${run.id}:${k}`, pl.help, { label: pl.short, key: k });
      return html`<div class="kv-row" data-key="${`p-${k}`}"><dt><span class="param-l">${pl.short}</span>${h.button}</dt><dd>${paramValue(v)}${h.text}</dd></div>`;
    })}</dl>` : html`<p class="dim">${t ? 'No parameters besides the task.' : 'No parameters.'}</p>`}
    ${t ? html`<p class="field-hint">The task (<code>${t.key}</code>)${t.empty ? ' was left empty; see' : ' is on'} the <button type="button" class="linkbtn" data-act="run-tab" data-v="task">Task</button> tab.</p>` : ''}
  </section>`;
}

function flowPanel(run, flow) {
  return html`${flow ? html`<div class="panel panel-flush">${flowDiagram(flow, { run, key: `run-${run.id}` })}</div>
      <details class="disclosure"><summary>Steps and routes as text</summary>${routesText(flow)}</details>` : empty(`Flow “${run.flowId}” is not available.`, 'The run continues; only the picture is missing.')}
    ${artifactsSection(run)}
    ${F.arr(flow?.steps).some((s) => F.arr(s.checks).length) ? html`<p class="dim">The checks of each step, their results and history are on the <button type="button" class="linkbtn" data-act="run-tab" data-v="checks">Checks tab</button>.</p>` : ''}`;
}

function historyPanel(run, flow, entry) {
  const hasHistory = Array.isArray(run.history);
  const history = F.arr(run.history);
  return html`<section class="run-history">${entry?.loading ? html`<p class="dim">${icon('refresh', 14, 'spin')} updating</p>` : ''}${hasHistory ? (history.length ? html`<ol class="histlist">${history.map((h, i) => histItem(h, run, flow, i, i === history.length - 1))}</ol>` : html`<p class="dim">Nothing has happened yet.</p>`) : entry?.error ? empty("Couldn't load the run history.", entry.error, btn('Try again', { act: 'run-reload', data: { id: run.id } })) : skeleton(4)}</section>`;
}

// ------------------------------------------------------------------ detail
function failedChecks(run) { return openChecks(run).length; }

function runDetail(run) {
  const flow = flowForRun(run);
  const entry = st.runDetails[run.id];
  const history = F.arr(run.history);
  const tab = TAB_IDS.includes(st.ui.runs.tab) ? st.ui.runs.tab : 'messages';
  const t = selectTask(run.params);
  const failed = failedChecks(run);
  const startFailed = run.status === 'failed' && history.some((h) => h.event === 'launch-failed');
  const counts = {
    messages: st.runArchive[run.id]?.messages?.total ?? null,
    roles: runRoles(run, flow).length || null,
    params: Object.keys(F.obj(run.params)).filter((k) => k !== t?.key).length,
    history: Array.isArray(run.history) ? history.length : null,
  };
  const tabBtn = ([v, label, ic]) => html`<button type="button" role="tab" id="${`runtab-${v}`}" class="${cls('tab', tab === v && 'is-on')}" data-act="run-tab" data-v="${v}" aria-selected="${tab === v ? 'true' : 'false'}" aria-controls="run-tabpanel" tabindex="${tab === v ? '0' : '-1'}">${icon(ic, 15)}${label}${counts[v] != null ? html` <span class="count">${counts[v]}</span>` : ''}${v === 'checks' && failed ? html` <span class="count count-hot" title="${F.plural(failed, blockedNoun(openChecks(run)))}"><span aria-hidden="true">${failed}</span><span class="sr-only">${F.plural(failed, blockedNoun(openChecks(run)))}</span></span>` : ''}</button>`;
  let panel;
  if (tab === 'roles') panel = rolesPanel(run, flow);
  else if (tab === 'task') panel = taskPanel(run);
  else if (tab === 'params') panel = paramsPanel(run, flow);
  else if (tab === 'history') panel = historyPanel(run, flow, entry);
  else if (tab === 'usage') panel = runUsage(run);
  else if (tab === 'checks') panel = checksPanel(run, flow);
  else if (tab === 'flow') panel = flowPanel(run, flow);
  else panel = html`${archiveSection(run)}${run.status === 'running' || run.status === 'paused' ? messageRole(run, flow) : ''}`;
  return html`<section class="run-detail" aria-labelledby="run-title">
    <header class="detail-head">
      <div class="detail-id">${titleBlock(run, flow)}</div>
      ${runActions(run, flow)}
    </header>
    <p class="detail-desc" role="status" aria-live="polite" aria-atomic="true">${statusLine(run, flow)}</p>
    ${gitHandoffLine(run)}
    ${startFailed ? startFailedBanner(run, flow) : ''}
    ${runAlerts(run, flow, { startFailed })}
    ${gateSection(run, flow)}
    ${roleStrip(run, flow)}
    ${collaborationPanel(run)}
    ${comparisonPanel(run)}
    ${specialistPanel(run)}
    ${taskLine(run)}
    <div class="tabs run-tabs" role="tablist" aria-label="Run">${TABS.map(tabBtn)}</div>
    <div id="run-tabpanel" class="run-tabpanel" role="tabpanel" aria-labelledby="${`runtab-${tab}`}">${panel}</div>
  </section>`;
}

/** Left / Right / Home / End move between the run tabs (roving tabindex; the focused tab is shown). */
export function runTabsKey(e) {
  const tabEl = e.target.closest?.('.run-tabs [role=tab]');
  if (!tabEl || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return false;
  // Selection changes synchronously; DOM focus can still be awaiting a render.
  const i = TAB_IDS.indexOf(TAB_IDS.includes(st.ui.runs.tab) ? st.ui.runs.tab : tabEl.dataset.v);
  const next = e.key === 'Home' ? 0 : e.key === 'End' ? TAB_IDS.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + TAB_IDS.length) % TAB_IDS.length;
  e.preventDefault();
  selectRunTab(TAB_IDS[next], { focus: true });
  return true;
}

function selectRunTab(v, { focus = false } = {}) {
  if (!TAB_IDS.includes(v)) return;
  st.ui.runs.tab = v;
  savePref('runTab', v);
  if (focus) st.ui.focus = `#runtab-${v}`;
  invalidate();
}

export function runsListToggle() {
  const hidden = runsListHidden();
  return st.runs.length ? html`<button type="button" class="btn btn-sm btn-ghost runs-toggle" id="runs-list-toggle" data-act="runs-list-toggle" aria-label="${hidden ? 'Show runs' : 'Hide runs'}" aria-expanded="${hidden ? 'false' : 'true'}" aria-controls="runs-list" title="${hidden ? (reviewFocus() ? 'Show the list of runs (it steps aside while a review is open, so the diff has the width)' : 'Show the list of runs') : 'Hide the list of runs; the run takes the width'}">${icon('sidebar', 16)}<span class="hide-narrow">${hidden ? 'Show runs' : 'Hide runs'}</span></button>` : '';
}

export function renderRuns() {
  const u = st.ui.runs;
  const filter = ['all', 'active', 'finished'].includes(u.filter) ? u.filter : 'all';
  const all = st.runs;
  const list = filteredRuns();
  const sel = st.route.id ? runById(st.route.id) : list[0] || null;
  const active = all.filter((r) => ACTIVE.has(r.status)).length;
  const hidden = runsListHidden();
  const narrow = mqRunsNarrow.matches;
  const seg = (v, label, n = null) => html`<button type="button" class="${cls('seg-btn', filter === v && 'is-on')}" data-act="runs-filter" data-v="${v}" aria-pressed="${filter === v ? 'true' : 'false'}">${label}${n ? html` <span class="count">${n}</span>` : ''}</button>`;
  if (!all.length) {
    return html`<div class="view-pad">${st.booted ? empty('No runs yet.', st.flows.length ? 'A run binds each role of a flow to a session and drives the steps between them.' : 'This hub does not offer flows yet.', null) : skeleton(4)}</div>`;
  }
  return html`<div class="view-pad flows-view">
    <div class="${cls('split', 'runs-split', hidden && 'list-hidden', narrow && 'is-narrow')}">
      <aside class="split-list" id="runs-list" aria-label="Runs"${hidden ? raw(' hidden') : ''}>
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
/** Send the owner's decision on a paused review; the edited items replace the reviewer's for the next role. */
async function gateSubmit(id, action) {
  const run = runById(id); if (!run?.gate) return;
  const d = gateDraft(run); if (!d) return;
  const sr = specialistSubmit(run);
  const labels = sr?.labels || { pass: 'Pass on', approve: 'Approve', return: 'Return to reviewer' };
  const busyKey = `gate:${id}`;
  if (isBusy(busyKey)) return;
  // The stored draft comes first: what the owner saved before (here or in another tab) is what the decision carries, so
  // the review is serialized only once the stored copy is loaded and the pending save has landed. A conflict, or a copy
  // that could not be loaded, stops the decision here; a failed save is said, and the decision carries the draft itself.
  setBusy(busyKey, true); invalidate();
  let flushed;
  try { flushed = await dropDraft(id, d); } finally { setBusy(busyKey, false); }
  if (!flushed.ok) {
    toast(flushed.reason === 'conflict' ? 'This review was edited elsewhere. Choose Use theirs or Keep mine before deciding.' : `The saved draft could not be loaded (${flushed.error}). Retry, then decide.`, { kind: 'error', title: labels[action] });
    invalidate(); return;
  }
  if (flushed.warning) toast(flushed.warning, { kind: 'attn', title: labels[action] });
  if (st.ui.runs.gate[id] !== d || d.conflict) { invalidate(); return; } // the pause moved on, or a conflict arrived, while the draft was flushed
  let items;
  try { items = d.items.map(({ dropped, lines, ...it }) => {
    const original = run.gate.review.items.find((o) => o.id === it.id);
    const out = { ...it, file: it.file || null, lines: dropped || action === 'return' ? null : linesOf(lines), suggestion: it.suggestion || null, dropped: !!dropped };
    // An untouched optional field stays absent/null/empty exactly as the reviewer sent it.
    for (const field of ['file', 'lines', 'suggestion']) {
      const before = field === 'lines' ? (original?.lines?.join('-') || '') : (original?.[field] || '');
      const after = field === 'lines' ? lines : (it[field] || '');
      if (original && before === after) { if (Object.hasOwn(original, field)) out[field] = original[field]; else delete out[field]; }
    }
    return out;
  }); }
  catch (err) { toast(err.message, { kind: 'error', title: 'Review location' }); return; }
  const review = { ...run.gate.review, summary: d.summary, items };
  const r = await attempt(labels[action], () => api(`/api/runs/${enc(id)}/gate`, { method: 'POST', body: { action, review, note: d.note, since: d.since, ...(sr ? { ...sr.body, draftRev: d.rev || 0 } : {}) } }), { busy: busyKey, ok: sr?.ok[action] || (action === 'return' ? 'Returned to the reviewer' : 'Passed on') });
  if (r.ok) {
    detachDraft(id, d); // decided: the stored draft is history now, and nothing typed meanwhile is saved over it
    // A fast reply may already have opened a new pause while this request was in flight.
    if (st.ui.runs.gate[id] === d) delete st.ui.runs.gate[id];
    if (r.value?.id === id) {
      const cur = st.runDetails[id] || (st.runDetails[id] = { data: null, loading: false, error: null });
      if (!cur.data?.gate || cur.data.gate.since === d.since) cur.data = { ...(cur.data || {}), ...r.value };
    }
    loadRun(id); refreshSoon(); invalidate();
  }
}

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
  const L = (r) => launchFor(run, r);
  const launched = roles.filter((r) => L(r) && !L(r).assisted && !ended(L(r)));
  const stay = roles.filter((r) => !launched.includes(r) && run.bindings?.[r]);
  const starting = run.status === 'starting';
  return html`<p>The hub stops routing and releases held Stop hooks.</p>
    ${launched.length ? html`<p class="dlg-k">${starting ? 'Stopped now' : 'End'} (started by this run):</p><ul class="dlg-list">${launched.map((r) => html`<li>${name(r)} — ${starting ? 'its CLI process is terminated.' : `its ${L(r).agent === 'claude' ? 'claude -p' : 'codex exec'} process finishes its turn and exits; resume it later with ${L(r).agent === 'claude' ? 'claude --resume' : 'codex resume'}.`}</li>`)}</ul>` : ''}
    ${stay.length ? html`<p class="dlg-k">Stay available (not started by this run):</p><ul class="dlg-list">${stay.map((r) => html`<li>${name(r)} — ${L(r)?.assisted ? 'the desktop app keeps its thread open.' : 'the session keeps running and keeps its work; it just gets no more steps.'}</li>`)}</ul>` : ''}
    ${run.workspace ? html`<p class="dim">The run's worktrees and their changes are kept.</p>` : ''}`;
}

export const runsActions = {
  'comparison-choose': el => runPost(el.dataset.id, 'comparison/choose', { role: el.dataset.role }, 'Choose alternative', `choose:${el.dataset.id}`, 'Choice recorded'),
  'comparison-retry': el => runPost(el.dataset.id, 'comparison/retry', { role: el.dataset.role }, 'Retry alternative', `retry:${el.dataset.id}`, 'Retry started'),
  'runs-filter': (el) => { st.ui.runs.filter = el.dataset.v; invalidate(); },
  'runs-show-all': () => { st.ui.runs.filter = 'all'; st.ui.runs.q = ''; invalidate(); },
  // From outside the tab list (e.g. "Read the task") focus moves to the tab it opened.
  'run-tab': (el) => selectRunTab(el.dataset.v, { focus: !el.closest('.run-tabs') }),
  'runs-list-toggle': () => {
    const run = shownRun();
    const review = !mqRunsNarrow.matches && reviewOnScreen(run);
    if (runsListHidden()) {
      if (mqRunsNarrow.matches) st.ui.runs.narrowOpen = true;
      else { st.ui.runs.listHidden = false; savePref('runsListHidden', false); if (review) st.ui.runs.reviewList[run.id] = true; }
    } else if (review && st.ui.runs.reviewList[run.id]) {
      // asked back during a review: hiding it again is for this review only, not the saved choice
      if (document.getElementById('runs-list')?.contains(document.activeElement)) st.ui.focus = '#runs-list-toggle';
      delete st.ui.runs.reviewList[run.id];
    } else hideRunsList();
    invalidate();
  },
  'run-expand': (el) => {
    const x = st.ui.runs.expanded;
    if (x[el.dataset.id]) delete x[el.dataset.id]; else x[el.dataset.id] = true;
    const known = new Set(st.runs.map((r) => r.id));
    for (const id of Object.keys(x)) if (!known.has(id)) delete x[id]; // deleted runs drop out of the saved set
    savePref('runsExpanded', x);
    invalidate();
  },
  'role-details': (el) => { const o = st.ui.runs.roleOpen; o[el.dataset.k] = !o[el.dataset.k]; invalidate(); },
  'run-role-details': (el) => {
    const key = `${el.dataset.run}:${el.dataset.role}`;
    st.ui.runs.roleOpen[key] = true;
    selectRunTab('roles');
    st.ui.focus = `#${domId('launch', el.dataset.run, el.dataset.role)}-btn`;
  },
  'run-check-details': (el) => {
    st.ui.runs.open[el.dataset.k] = true;
    selectRunTab('checks');
    st.ui.focus = `#${domId('chk', el.dataset.k)} .cres-btn`;
  },
  'task-sum-request': (el) => requestTaskSummary(el.dataset.id),
  'task-sum-retry': (el) => requestTaskSummary(el.dataset.id, { retry: true }),
  'task-view': (el) => { st.ui.runs.taskPlain[el.dataset.id] = el.dataset.v === 'plain'; invalidate(); },
  'run-title-edit': (el) => {
    const run = runById(el.dataset.id); if (!run) return;
    st.ui.runs.titleDraft[run.id] = runTitle(run);
    st.ui.runs.titleEdit[run.id] = { rev: Number(run.title?.rev) || 0, error: null };
    st.ui.focus = '#run-title-input';
    invalidate();
  },
  'run-title-cancel': (el) => {
    const id = el.dataset.id || el.closest?.('form')?.dataset.id; if (!id) return;
    delete st.ui.runs.titleEdit[id]; delete st.ui.runs.titleDraft[id];
    st.ui.focus = '.run-detail .title-edit-btn';
    invalidate();
  },
  'run-title-save': async (form) => {
    const id = form.dataset.id; const e = st.ui.runs.titleEdit[id];
    if (!e || isBusy(`title:${id}`)) return;
    const { text, error } = normalizeTitle(st.ui.runs.titleDraft[id]);
    if (error) { e.error = error; st.ui.focus = '#run-title-input'; invalidate(); return; }
    setBusy(`title:${id}`, true);
    // The editor this save came from may be cancelled and reopened before the answer arrives: only that
    // editor is closed or told about an error. A newer one keeps its draft; after a successful save it
    // edits the revision just written, after a failed one it keeps its own revision, so a conflict another
    // owner caused still reaches the user when that editor saves.
    const open = () => st.ui.runs.titleEdit[id];
    const bump = (rev) => { const o = open(); if (o && o !== e) o.rev = Math.max(Number(o.rev) || 0, Number(rev) || 0); };
    try {
      const r = await api(`/api/runs/${enc(id)}/title`, { method: 'POST', body: { title: text, rev: e.rev } });
      reconcileRunTitle(id, r?.title);
      if (open() === e) { delete st.ui.runs.titleEdit[id]; delete st.ui.runs.titleDraft[id]; st.ui.focus = '.run-detail .title-edit-btn'; }
      else bump(r?.title?.rev);
      toast(`Run titled “${r?.title?.text || text}”`, { kind: 'ok' });
      refreshSoon();
    } catch (err) {
      // A stale revision (409) comes back with the current title: it is shown, the draft stays, and the next Save replaces it.
      const cur = err?.body?.title;
      if (cur && typeof cur === 'object') { reconcileRunTitle(id, cur); e.rev = Number(cur.rev) || 0; }
      if (open() === e) { e.error = err?.message || String(err); st.ui.focus = '#run-title-input'; }
    } finally { setBusy(`title:${id}`, false); invalidate(); }
  },
  'help-toggle': (el) => { const h = st.ui.help; h[el.dataset.k] = !h[el.dataset.k]; invalidate(); },
  'arch-tab': (el) => { const a = runArchive(el.dataset.run); a.tab = el.dataset.v; if (!a[a.tab].loaded) loadRunArchive(el.dataset.run, a.tab); invalidate(); },
  'arch-older': (el) => { const a = runArchive(el.dataset.run); loadRunArchive(el.dataset.run, a.tab, { older: true }); },
  'arch-reload': (el) => { const a = runArchive(el.dataset.run); loadRunArchive(el.dataset.run, a.tab); },
  'arch-toggle': (el) => { const a = runArchive(el.dataset.run); a.open[el.dataset.k] = !a.open[el.dataset.k]; invalidate(); },
  'summary-retry': (el) => requestSummary(Number(el.dataset.id)),
  'arch-latest': (el) => { const item = document.getElementById(`archive-messages-${el.dataset.id}`); item?.focus({ preventScroll: true }); item?.scrollIntoView({ block: 'center', behavior: 'instant' }); },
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
    openDialog({ type: 'confirm', title: `Advance to ${step.label || step.id}?`, body: step.terminal ? (step.outcome === 'failed' || step.outcome === 'changes-requested' ? 'This ends the run now.' : 'This ends the run now, unless a failed check is unresolved: then the run waits for you to retry or waive it.') : `The hub routes the run to ${step.label || step.id} immediately and delivers its prompt to ${sid ? F.sessionTitle(sessionById(sid) || { id: sid }) : 'the bound session'}.`, confirm: 'Advance now', onConfirm: 'run-advance-confirm', data: { id, stepId } });
  },
  'run-advance-confirm': async (dlg) => {
    const r = await runPost(dlg.data.id, 'advance', { stepId: dlg.data.stepId }, 'Advance', `advance:${dlg.data.id}`, 'Run advanced');
    if (r.ok) st.ui.runs.advanceTo = '';
    return r.ok;
  },
  'gate-add-item': (el) => {
    const run = runById(el.dataset.id); if (!run?.gate) return;
    const d = gateDraft(run); if (!d) return;
    let n = d.items.length + 1; while (d.items.some((it) => it.id === `o${n}`)) n++;
    const id = `o${n}`; d.selected = id; d.editing[id] = true;
    d.items.push({ id, severity: 'minor', kind: 'other', file: '', lines: '', step: null, title: '', detail: '', suggestion: '', dropped: false });
    noteDraftEdit(el.dataset.id, d);
    invalidate();
  },
  'gate-toggle-item': (el) => {
    const d = gateDraft(runById(el.dataset.id)); if (!d) return; const it = d.items.find((it) => it.id === el.dataset.item); if (!it) return; it.dropped = !it.dropped; noteDraftEdit(el.dataset.id, d); invalidate();
  },
  'gate-edit': (el) => {
    const d = gateDraft(runById(el.dataset.id)); if (!d) return; d.editing[el.dataset.item] = !d.editing[el.dataset.item]; if (!d.editing[el.dataset.item]) noteDraftEdit(el.dataset.id, d); invalidate();
  },
  ...reviewActions,
  'gate-pass': (el) => gateSubmit(el.dataset.id, 'pass'),
  'gate-approve': (el) => gateSubmit(el.dataset.id, 'approve'),
  'gate-return': (el) => gateSubmit(el.dataset.id, 'return'),
  ...specialistActionHandlers({ submit: gateSubmit, draftOf: gateDraft }),
  'run-enroll': async (el) => {
    const { id, role } = el.dataset;
    const r = await attempt('Reissue enrollment', () => api(`/api/runs/${enc(id)}/enroll`, { method: 'POST', body: { role } }), { busy: `enroll:${id}` });
    if (r.ok) { toast(`A new enrollment token went to the ${role}; its earlier token and handle are revoked.`, { kind: 'ok', title: 'Enrollment reissued' }); loadRun(id); refreshSoon(); invalidate(); }
  },
  'run-retry': async (el) => {
    const { id, step, check } = el.dataset;
    const r = await attempt('Retry checks', () => api(`/api/runs/${enc(id)}/retry-checks`, { method: 'POST', body: { step: step || null, checkId: check || null } }), { busy: `retry:${id}` });
    if (r.ok) {
      const sum = retrySummary(r.value); // what the hub applied (resolved, accepted, stale, unmatched…), not the raw verdicts
      toast(sum.text, { kind: sum.kind, title: 'Checks re-run' });
      loadRun(id); refreshSoon(); invalidate();
    }
  },
  'run-waive': async (el) => {
    const { id, attempt: a } = el.dataset;
    const reason = String(st.ui.runs.waive[waiveKey(id, a)] ?? '').trim();
    if (!reason) return;
    const r = await attempt('Waive check', () => api(`/api/runs/${enc(id)}/waive-check`, { method: 'POST', body: { attempt: a, reason } }), { busy: `waive:${id}:${a}`, ok: 'Failure waived; the reason is recorded in the run' });
    if (r.ok) { delete st.ui.runs.waive[waiveKey(id, a)]; loadRun(id); refreshSoon(); invalidate(); }
  },
  'gate-continue': async (el) => {
    const id = el.dataset.id;
    const r = await attempt('Continue', () => api(`/api/runs/${enc(id)}/gate`, { method: 'POST', body: { action: 'continue' } }), { busy: `gate:${id}`, ok: 'Continued' });
    if (r.ok) { if (r.value?.id === id) { const cur = st.runDetails[id] || (st.runDetails[id] = { data: null, loading: false, error: null }); cur.data = { ...(cur.data || {}), ...r.value }; } loadRun(id); refreshSoon(); invalidate(); }
  },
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
  'run-again': (el) => {
    const run = runById(el.dataset.id);
    if (!run) return;
    if (!st.flows.some((f) => f.id === run.flowId)) toast(`The flow of this run (${run.flowId}) is not on this hub any more. Pick another flow.`, { kind: 'attn', title: 'Run again' });
    openStartRun(run.flowId, { from: run });
  },
};
