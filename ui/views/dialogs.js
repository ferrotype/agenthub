/**
 * Modal dialogs. State lives in st.ui.dialog = { type, seq, title, form, busy, error, ... };
 * inputs bind into st.ui.dialog.form. Confirm / prompt dialogs call a named action
 * (onConfirm) from the app's action registry with the dialog state; it returns true to close.
 */
import { html, raw, cls, attr, esc } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById, flowById, toast } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { refreshSoon, refreshSessionSoon, loadProviders, loadModels } from '../lib/ops.js';
import { checkFlowText, jsonSpans, problemPath, spanOf, NEW_FLOW_TEMPLATE } from '../lib/flowcheck.js';
import { paramLabel, TASK_KEYS } from '../lib/task.js';
import { appOf, reachOf, reopenPhrase } from '../lib/reach.js';
import { agentBadge, agentMark, statusPill, whereLine, field, btn, modelInfo, modelText, resumeCommand } from './components.js';
import { flowEdges, pipelineStrip, roleLabel, stepRoutes } from './diagram.js';

let seq = 0;
export const confirmHandlers = {};

export function openDialog(d) {
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  st.ui.palette = null;
  st.ui.dialog = { form: {}, busy: false, error: null, ...d, seq: ++seq, prevFocus };
  if (d.type === 'prompt') st.ui.dialog.form.value = d.value ?? '';
  if (d.type === 'confirm' && d.check) st.ui.dialog.form.check = !!d.check.value;
  st.ui.focus = '[data-dialog-focus]';
  invalidate();
}

export function closeDialog() {
  const prev = st.ui.dialog?.prevFocus;
  st.ui.dialog = null;
  invalidate();
  if (prev && document.contains(prev)) setTimeout(() => { try { prev.focus({ preventScroll: true }); } catch { /* gone */ } }, 80);
}

// ------------------------------------------------------------------ closing a dialog that holds typed work
/** True once a dialog holds something a stray click or Escape should not throw away. */
const DIRTY = {
  'flow-editor': (d) => d.form.text !== d.pristine || (!!d.promptEdit && d.promptEdit.text !== d.promptEdit.original),
  'start-run': (d) => (d.again ? JSON.stringify(d.form) !== d.pristine : runFormTouched(d.form)), // a form filled from an earlier run: only what you changed since
  spawn: (d) => !!String(d.form.prompt || '').trim(),
  'send-to': (d) => !!String(d.form.text || '').trim(),
};

/**
 * Close the dialog, unless that would lose typed work: then a click outside it does nothing, and
 * Escape, Cancel and the close button ask first (in the dialog's footer; Escape again keeps editing).
 */
export function requestCloseDialog(how = 'button') {
  const d = st.ui.dialog;
  if (!d || d.busy) return;
  if (d.confirmClose) { if (how === 'escape') keepEditing(); return; }
  if (!DIRTY[d.type]?.(d)) { closeDialog(); return; }
  if (how === 'backdrop') return;
  d.confirmClose = true;
  d.confirmFrom = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  st.ui.focus = '[data-discard-focus]';
  invalidate();
}

function keepEditing() {
  const d = st.ui.dialog;
  if (!d) return;
  const back = d.confirmFrom;
  d.confirmClose = false;
  d.confirmFrom = null;
  invalidate();
  setTimeout(() => { try { if (back && document.contains(back) && !back.closest('[data-discard-focus]')) back.focus({ preventScroll: true }); else document.querySelector('.dlg [data-dialog-focus]')?.focus(); } catch { /* gone */ } }, 80);
}

// ------------------------------------------------------------------ openers
export function openSpawn({ cwd = '', root = '' } = {}) {
  const repo = st.repos.find((r) => r.root === root) || st.repos[0] || null;
  if (st.models === null) loadModels();
  if (st.providers === null) loadProviders(); // the effort levels each CLI takes
  openDialog({
    type: 'spawn',
    title: 'Spawn an agent',
    // models, efforts: the choice per agent, so switching Claude ↔ Codex keeps what you picked for each
    form: { agent: 'claude', where: 'folder', cwd: cwd || '', models: {}, efforts: {}, prompt: '', root: repo?.root || '', branch: '', base: repo?.defaultBranch || 'main' },
  });
}

// ------------------------------------------------------------------ model picker (spawn + fresh flow roles)
const CUSTOM = '__custom__';
const MODEL_RE = /^[\w.:/@[\]-]{1,120}$/;
const SOURCE_GROUP = { alias: 'Claude Code aliases (resolved by the CLI)', 'cli-help': 'Aliases from the CLI', 'local-cache': 'Codex local model list', config: 'Your configured default', seen: 'Seen in earlier sessions here (historical)' };

/** The model a picker state stands for: '' = the CLI's default (no flag passed). */
export function pickedModel(m) { return m?.choice === CUSTOM ? String(m.custom || '').trim() : String(m?.choice || ''); }
export function modelError(m) { const v = pickedModel(m); if (m?.choice === CUSTOM && !v) return 'Enter a model ID or pick one from the list.'; return v && !MODEL_RE.test(v) ? 'Model IDs use letters, digits and . : / @ [ ] - only.' : null; }

/**
 * Provider-specific model choice: the configured default, models known on this machine (with
 * where each comes from) and a custom ID. `bind` is the data-bind path of { choice, custom }.
 */
function modelPicker({ id, agent, bind, state, label = 'Model' }) {
  const cat = st.models?.[agent];
  const conf = cat?.configured;
  const choices = F.arr(cat?.choices);
  const choice = state?.choice ?? '';
  const known = choice === '' || choice === CUSTOM || choices.some((c) => c.id === choice);
  const groups = Object.entries(F.countBy(choices, (c) => c.source)).map(([src]) => src);
  const defLabel = conf ? `Default — ${conf.model} (from ${conf.source})` : `Default — the ${agent === 'codex' ? 'Codex' : 'Claude'} CLI's own`;
  const err = modelError(state);
  const control = html`<div class="model-pick">
    <select id="${id}" class="input" data-bind="${`${bind}.choice`}" data-rerender aria-describedby="${`${id}-hint`}">
      <option value=""${choice === '' ? raw(' selected') : ''}>${defLabel}</option>
      ${groups.map((src) => html`<optgroup label="${SOURCE_GROUP[src] || src}">${choices.filter((c) => c.source === src).map((c) => html`<option value="${c.id}"${choice === c.id ? raw(' selected') : ''}>${c.label && c.label !== c.id ? `${c.label} (${c.id})` : c.id}${c.source === 'seen' ? (c.lastSeen ? ` — last seen ${F.rel(c.lastSeen)}` : '') : c.description ? ` — ${F.clip(c.description, 60)}` : ''}</option>`)}</optgroup>`)}
      ${!known ? html`<option value="${choice}" selected>${choice}</option>` : ''}
      <option value="${CUSTOM}"${choice === CUSTOM ? raw(' selected') : ''}>Custom model ID…</option>
    </select>
    ${choice === CUSTOM ? html`<input id="${`${id}-custom`}" class="input mono" type="text" data-bind="${`${bind}.custom`}" data-rerender value="${state?.custom || ''}" placeholder="${agent === 'codex' ? 'e.g. gpt-…' : 'e.g. sonnet or a full model name'}" aria-label="Custom model ID" autocomplete="off" spellcheck="false">` : ''}
  </div>`;
  const hint = st.models === null ? 'Loading the models known on this machine…' : cat?.note || 'No local model list from this hub; the default or a custom ID still work.';
  return html`<div class="${cls('field', err && 'has-error')}"><label class="field-label" for="${id}">${label}</label>${control}${err ? html`<p class="field-error" role="alert" id="${`${id}-hint`}">${err}</p>` : html`<p class="field-hint" id="${`${id}-hint`}">${hint}</p>`}</div>`;
}

const EFFORT_LABEL = { xhigh: 'Extra high' };
/**
 * The fixed reasoning efforts a CLI launch can request: for Codex the levels its model cache lists for the chosen model
 * (or the configured default model), else the provider's common levels. Values a model lists that are no effort
 * (ultra, persistent: Codex modes) are only named in the hint.
 */
export function effortOptions(agent, model, provider) {
  const cat = st.models?.[agent];
  const id = model || cat?.configured?.model || '';
  const c = F.arr(cat?.choices).find((x) => x.id === id);
  if (agent === 'codex' && Array.isArray(c?.efforts)) return { levels: c.efforts, modes: F.arr(c.modes), model: id, listed: true, modelDefault: c.defaultEffort || null };
  return { levels: F.arr(provider?.effortLevels), modes: [], model: id, listed: false, modelDefault: null };
}
export function effortError(agent, model, provider, value) {
  const e = effortOptions(agent, model, provider);
  return value && (e.levels.length || e.listed) && !e.levels.includes(value) ? `${e.model || 'This model'} does not list ${value}. Choose ${e.levels.length ? 'another level or ' : ''}the default.` : null;
}
function effortField({ id, agent, model, provider, bind, value }) {
  const e = effortOptions(agent, model, provider);
  // After a model switch an old effort can be invalid. Keep the picker until the user can clear it.
  if (!e.levels.length && !value) {
    return e.listed ? html`<div class="field"><span class="field-label">Reasoning effort</span><p class="field-hint">Codex lists no fixed effort level for ${e.model}${e.modes.length ? ` (only ${e.modes.join(', ')}: Codex modes; choose them in Codex)` : ''}. The CLI setting applies.</p></div>` : '';
  }
  const conf = agent === 'codex' ? st.models?.codex?.configuredEffort : null;
  const def = conf ? `Default — ${conf.effort} (from ${conf.source})` : e.modelDefault ? `Default — the CLI setting (the model’s own: ${e.modelDefault})` : 'Default — CLI setting';
  const err = effortError(agent, model, provider, value);
  const hint = [
    e.listed ? `Levels Codex lists for ${e.model}.` : agent === 'codex' ? 'Codex’s model list does not describe this model; the common levels are offered.' : 'Default leaves the CLI setting unchanged.',
    e.modes.length ? `${e.modes.join(', ')}: Codex modes that change how the work is scheduled, not effort levels; choose them in Codex.` : '',
  ].filter(Boolean).join(' ');
  return field('Reasoning effort', html`<select id="${id}" class="input" data-bind="${bind}" data-rerender><option value=""${!value ? raw(' selected') : ''}>${def}</option>${e.levels.map((v) => html`<option value="${v}"${value === v ? raw(' selected') : ''}>${EFFORT_LABEL[v] || F.humanize(v)}</option>`)}${err ? html`<option value="${value}" disabled selected>${value} (not listed)</option>` : ''}</select>`, { id, hint, error: err });
}

export function openSendTo(targetId = null) {
  const live = st.sessions.filter(F.isLive);
  const target = targetId && live.some((s) => s.id === targetId) ? targetId : (st.route.view === 'conversations' && live.some((s) => s.id === st.route.id) ? st.route.id : '');
  openDialog({ type: 'send-to', title: 'Send to a session', form: { target, text: '', q: '' } });
}

function comparisonWorkers(f, flow) {
  const n = Math.max(2, Math.min(12, Math.floor(Number(f.workerCount) || 2)));
  return Array.from({ length: n }, (_, i) => ({ label: `${flow?.collaboration ? 'Worker' : flow?.comparison?.mode === 'discussion' ? 'Participant' : 'Option'} ${i + 1}`, instructions: f.workerNotes?.[`worker${i + 1}`] || '' }));
}
function setupFlow(flow, f) {
  if (!flow?.comparison && !flow?.collaboration) return flow;
  const roles = { ...flow.roles };
  comparisonWorkers(f, flow).forEach((w, i) => { roles[`worker${i + 1}`] = { label: w.label, hint: flow.collaboration ? 'Shared checkout; claimed task and file ownership' : flow.comparison?.mode === 'discussion' ? 'Brainstorm participant' : 'Independent alternative' }; });
  return { ...flow, roles };
}
/** Roles that only read: planners, coordinators, and the workers of a research or discussion. */
function readOnlyRole(flow, r) {
  return flow.specialists?.reviewers.some(reviewer => reviewer.role === r)
    || flow.collaboration && r === 'planner'
    || flow.comparison && (r === 'coordinator' || ['research', 'discussion'].includes(flow.comparison.mode));
}
function defaultParams(flow) {
  const out = {};
  for (const [k, p] of Object.entries(F.obj(flow?.params))) {
    if (p?.default !== undefined) out[k] = p.default;
    else if (p?.type === 'select') { const first = Array.isArray(p.options) ? p.options[0] : null; out[k] = p.default ?? (typeof first === 'string' ? first : first?.value) ?? ''; }
    else out[k] = p?.type === 'boolean' ? false : '';
  }
  return out;
}

/** True once the run form holds something worth keeping: a typed parameter, a chosen session, launch settings or worker notes. */
function runFormTouched(f) {
  const defaults = defaultParams(flowById(f.flowId));
  return Object.entries(F.obj(f.params)).some(([k, v]) => String(v ?? '') !== String(defaults[k] ?? ''))
    || Object.values(F.obj(f.bindings)).some(Boolean)
    || Object.values(F.obj(f.launch)).some((L) => Object.keys(F.obj(L)).length > 0)
    || Object.values(F.obj(f.workerNotes)).some((v) => String(v || '').trim())
    || !!f.ws?.branch?.trim() || !!f.ws?.base?.trim();
}

function defaultCwd() {
  const live = F.sortSessions(st.sessions.filter(F.isLive));
  return st.repos[0]?.root || live.find((s) => s.cwd)?.cwd || '';
}

function repoOf(p) {
  if (!p) return null;
  return st.repos.find((r) => p === r.root || p.startsWith(`${r.root}/`) || F.arr(r.worktrees).some((w) => w.path && (p === w.path || p.startsWith(`${w.path}/`)))) || null;
}

/** The parameter a run is about (its task, topic, feature …): the run form asks for it right after the flow. */
const taskParam = (flow) => TASK_KEYS.find((k) => { const p = F.obj(flow?.params)[k]; return !!p && (p.type || 'text') === 'text' && !Array.isArray(p.options); }) || null;

/** The run form filled in from an earlier run: its parameters, its workspace and how each role was filled. */
function formFromRun(run, flow, form) {
  const out = structuredClone(form);
  for (const [k, p] of Object.entries(F.obj(flow.params))) {
    if (!(k in F.obj(run.params))) continue;
    const v = run.params[k];
    // A default that names the run ("docs/plans/{{run.id}}.md") was resolved for that run; the new run gets its own.
    const resolved = typeof p?.default === 'string' && p.default.includes('{{run.id}}') && v === p.default.replaceAll('{{run.id}}', run.id);
    out.params[k] = resolved ? p.default : v;
  }
  out.hold = !!run.hold;
  if (run.transport === 'mcp' && st.hub?.mcp?.configured) out.artifacts = 'mcp';
  const W = run.workspace;
  if (W?.mode && W.mode !== 'folder') out.ws = { ...out.ws, mode: W.mode, root: W.root || out.ws.root, base: W.base || '' }; // the branch is new every time
  const workers = F.arr(run.comparison?.workers).length || F.arr(run.collaboration?.workers).length;
  if (workers) out.workerCount = workers;
  const launched = [];
  for (const r of Object.keys(F.obj(setupFlow(flow, out).roles))) {
    const L = run.launch?.[r];
    if (L) {
      out.mode[r] = 'fresh';
      out.launch[r] = {
        provider: L.provider,
        ...(L.model ? { models: { [L.provider]: { choice: L.model } } } : {}),
        ...(L.effort ? { efforts: { [L.provider]: L.effort } } : {}),
        ...(['workspace-write', 'read-only'].includes(L.sandbox) ? { sandbox: L.sandbox } : {}),
        ...(['acceptEdits', 'plan', 'dontAsk', 'manual'].includes(L.permissionMode) ? { permissionMode: L.permissionMode } : {}),
      };
      if (L.cwd) launched.push([r, L.cwd]);
    } else if (run.bindings?.[r] && st.sessions.some((s) => s.id === run.bindings[r] && !s.helper)) {
      out.mode[r] = 'existing';
      out.bindings[r] = run.bindings[r];
    }
  }
  if (out.ws.mode === 'folder' && launched.length) {
    out.cwd = launched[0][1];
    for (const [r, cwd] of launched) if (cwd !== out.cwd) out.launch[r].cwd = cwd;
  }
  return out;
}

/** `from`: an earlier run to start again; the form opens with that run's parameters and role settings. */
export function openStartRun(flowId = null, { from = null } = {}) {
  const flow = flowById(flowId) || null;
  if (st.providers === null) loadProviders();
  if (st.models === null) loadModels();
  const cwd = defaultCwd();
  const suffix = Math.random().toString(16).slice(2, 6); // keeps the previewed branch names stable while the dialog is open
  // Every role defaults to a fresh session the hub launches; "existing" binds a live or inactive session instead.
  // ws: where the fresh roles work — the folder below (default), one new shared worktree, or one per role.
  const blank = { flowId: flow?.id || '', artifacts: flow?.collaboration ? 'mcp' : 'message', workerCount: 2, workerNotes: {}, bindings: {}, mode: {}, launch: {}, cwd, params: defaultParams(flow), hold: flow ? flow.hold === true : false, pickedFlow: !!flow, ws: { mode: flow?.comparison?.mode === 'implementation' ? 'role-worktrees' : flow?.collaboration ? 'shared-worktree' : 'folder', root: repoOf(cwd)?.root || st.repos[0]?.root || '', base: '', branch: '', suffix } };
  const again = from && flow ? from.id : null;
  const form = again ? formFromRun(from, flow, blank) : blank;
  openDialog({ type: 'start-run', title: again ? 'Run again' : 'Start a run', again, pristine: JSON.stringify(form), form });
}

export function openFlowEditor(flow, mode = 'edit') {
  let obj;
  if (mode === 'new' || !flow) obj = structuredClone(NEW_FLOW_TEMPLATE);
  else {
    const { builtin, ...rest } = structuredClone(flow);
    obj = rest;
    if (mode === 'duplicate') {
      let id = `${flow.id}-copy`;
      let n = 2;
      while (flowById(id)) id = `${flow.id}-copy-${n++}`;
      obj = { ...obj, id, name: `${flow.name || flow.id} (copy)` };
    }
  }
  const text = JSON.stringify(obj, null, 2);
  openDialog({
    type: 'flow-editor',
    title: mode === 'edit' ? `Edit ${flow?.name || flow?.id}` : mode === 'duplicate' ? `Duplicate ${flow?.name || flow?.id}` : 'New flow',
    mode,
    originalId: mode === 'edit' ? flow?.id : null,
    pristine: text, // what closing without saving would not lose
    promptEdit: null, // { path, label, text, original }: one prompt of the flow, being edited as plain text
    form: { text },
  });
}

// ------------------------------------------------------------------ frame
function frame(d, body, foot, { wide = false, extra = '' } = {}) {
  return html`<div class="overlay" data-act="dialog-backdrop">
    <form class="${cls('dlg', wide && 'dlg-wide', extra)}" role="dialog" aria-modal="true" aria-labelledby="dlg-title" data-submit="dialog-submit" novalidate data-key="${`dlg-${d.seq}`}">
      <header class="dlg-head"><h2 id="dlg-title" class="dlg-title">${d.title}</h2><button type="button" class="btn btn-ghost btn-icon btn-sm" data-act="dialog-close" aria-label="Close dialog">${icon('x')}</button></header>
      <div class="dlg-body">${body}${d.error ? html`<p class="dlg-error" role="alert">${icon('alert', 14)}<span>${d.error}</span></p>` : ''}</div>
      <footer class="dlg-foot">${d.confirmClose ? html`<span class="dlg-foot-note dlg-discard" role="alert">${icon('alert', 14)}<span>${DISCARD[d.type] || 'Discard what you entered?'}</span></span><span class="grow"></span><button type="button" class="btn" data-act="dialog-keep" data-discard-focus>Keep editing</button><button type="button" class="btn btn-danger" data-act="dialog-discard">Discard</button>` : foot}</footer>
    </form>
  </div>`;
}

const DISCARD = { 'flow-editor': 'Discard your changes to this flow?', 'start-run': 'Discard this run setup?', spawn: 'Discard this prompt?', 'send-to': 'Discard this message?' };
const cancelBtn = () => html`<button type="button" class="btn" data-act="dialog-close">Cancel</button>`;
const submitBtn = (label, { disabled = false, danger = false, busy = false } = {}) => html`<button type="submit" class="${cls('btn', danger ? 'btn-danger' : 'btn-primary')}"${disabled || busy ? raw(' disabled') : ''}>${busy ? html`${icon('refresh', 16, 'spin')}<span>Working…</span>` : html`<span>${label}</span>`}</button>`;

// ------------------------------------------------------------------ confirm / prompt
function confirmDialog(d) {
  const body = html`<div class="dlg-text">${typeof d.body === 'string' ? html`<p>${d.body}</p>` : d.body || ''}</div>
    ${d.check ? html`<label class="check"><input type="checkbox" data-bind="ui.dialog.form.check" data-rerender${d.form.check ? raw(' checked') : ''}><span>${d.check.label}</span></label>` : ''}`;
  return frame(d, body, html`${cancelBtn()}<button type="submit" class="${cls('btn', d.danger ? 'btn-danger' : 'btn-primary')}" data-dialog-focus${d.busy ? raw(' disabled') : ''}>${d.busy ? 'Working…' : d.confirm || 'Confirm'}</button>`);
}

function promptDialog(d) {
  const body = field(d.label || 'Value', html`<input id="dlg-value" class="input" type="text" data-bind="ui.dialog.form.value" data-dialog-focus value="${d.form.value ?? ''}" placeholder="${d.placeholder || ''}" autocomplete="off">`, { id: 'dlg-value', hint: d.hint });
  return frame(d, body, html`${cancelBtn()}${submitBtn(d.confirm || 'Save', { busy: d.busy })}`);
}

// ------------------------------------------------------------------ spawn
function pathSuggestions() {
  const set = new Set();
  for (const r of st.repos) { set.add(r.root); for (const w of F.arr(r.worktrees)) if (w.path) set.add(w.path); }
  for (const s of st.sessions) if (s.cwd) set.add(s.cwd);
  return [...set].sort();
}

function spawnDialog(d) {
  const f = d.form;
  const agents = [
    ['claude', 'Claude', 'claude -p, headless'],
    ['claude-bg', 'Claude, background', 'claude --bg, attach later'],
    ['codex', 'Codex', 'codex exec --json'],
  ];
  const agentKey = f.agent === 'codex' ? 'codex' : 'claude';
  const repo = st.repos.find((r) => r.root === f.root);
  const canWorktree = st.repos.length > 0;
  const body = html`
    <fieldset class="field field-wide"><legend class="field-label">Agent</legend>
      <div class="choice-row">${agents.map(([v, label, sub], i) => html`<label class="${cls('choice', f.agent === v && 'is-on', `choice-${v.startsWith('codex') ? 'codex' : 'claude'}`)}"><input type="radio" name="sp-agent" value="${v}" data-bind="ui.dialog.form.agent" data-rerender${f.agent === v ? raw(' checked') : ''}${i === 0 ? raw(' data-dialog-focus') : ''}><span class="choice-title">${agentMark(v.startsWith('codex') ? 'codex' : 'claude')}${label}</span><span class="choice-sub mono">${sub}</span></label>`)}</div>
    </fieldset>
    <fieldset class="field field-wide"><legend class="field-label">Where</legend>
      <div class="seg seg-sm">
        <label class="${cls('seg-btn', f.where === 'folder' && 'is-on')}"><input class="sr-only" type="radio" name="sp-where" value="folder" data-bind="ui.dialog.form.where" data-rerender${f.where === 'folder' ? raw(' checked') : ''}>Existing folder</label>
        <label class="${cls('seg-btn', f.where === 'worktree' && 'is-on', !canWorktree && 'is-disabled')}"><input class="sr-only" type="radio" name="sp-where" value="worktree" data-bind="ui.dialog.form.where" data-rerender${f.where === 'worktree' ? raw(' checked') : ''}${!canWorktree ? raw(' disabled') : ''}>New worktree</label>
      </div>
    </fieldset>
    ${f.where === 'worktree' && canWorktree ? html`
      ${field('Repo', html`<select id="sp-root" class="input" data-bind="ui.dialog.form.root" data-rerender>${st.repos.map((r) => html`<option value="${r.root}"${f.root === r.root ? raw(' selected') : ''}>${r.name}</option>`)}</select>`, { id: 'sp-root', hint: repo ? F.shortPath(repo.root) : null })}
      ${field('New branch', html`<input id="sp-branch" class="input mono" type="text" data-bind="ui.dialog.form.branch" data-rerender value="${f.branch}" placeholder="feat/my-change" autocomplete="off" spellcheck="false">`, { id: 'sp-branch', required: true, hint: 'Created with git worktree add.' })}
      ${field('Base', html`<input id="sp-base" class="input mono" type="text" data-bind="ui.dialog.form.base" value="${f.base}" placeholder="${repo?.defaultBranch || 'main'}" autocomplete="off" spellcheck="false">`, { id: 'sp-base' })}` : field('Working directory', html`<input id="sp-cwd" class="input mono" type="text" list="sp-cwd-list" data-bind="ui.dialog.form.cwd" data-rerender value="${f.cwd}" placeholder="/Users/you/git/project" autocomplete="off" spellcheck="false"><datalist id="sp-cwd-list">${pathSuggestions().map((p) => html`<option value="${p}"></option>`)}</datalist>`, { id: 'sp-cwd', required: true, hint: 'Known repo and worktree folders are suggested as you type.', wide: true })}
    ${modelPicker({ id: 'sp-model', agent: agentKey, bind: `ui.dialog.form.models.${agentKey}`, state: f.models?.[agentKey] })}
    ${effortField({ id: 'sp-effort', agent: agentKey, model: pickedModel(f.models?.[agentKey]), provider: providerById(`${agentKey}-cli`), bind: `ui.dialog.form.efforts.${agentKey}`, value: F.obj(f.efforts)[agentKey] || '' })}
    ${field('Prompt', html`<textarea id="sp-prompt" class="input" rows="5" data-bind="ui.dialog.form.prompt" data-rerender placeholder="What should the new session do?">${f.prompt}</textarea>`, { id: 'sp-prompt', required: true, wide: true })}`;
  const ready = f.prompt.trim() && !modelError(f.models?.[agentKey]) && !effortError(agentKey, pickedModel(f.models?.[agentKey]), providerById(`${agentKey}-cli`), F.obj(f.efforts)[agentKey]) && (f.where === 'worktree' ? f.root && /^[\w./-]+$/.test(f.branch.trim()) : f.cwd.trim());
  return frame(d, html`<div class="field-grid">${body}</div>`, html`<span class="dlg-foot-note">Spawned sessions report through the same hooks and appear in a few seconds.</span><span class="grow"></span>${cancelBtn()}${submitBtn('Spawn agent', { disabled: !ready, busy: d.busy })}`, { wide: true });
}

async function submitSpawn(d) {
  const f = d.form;
  const agent = f.agent === 'codex' ? 'codex' : 'claude';
  const body = { agent, prompt: f.prompt.trim() };
  if (agent === 'claude') body.background = f.agent === 'claude-bg'; // omitting it defaults to --bg
  const model = pickedModel(f.models?.[agent]);
  if (modelError(f.models?.[agent])) throw new Error(modelError(f.models?.[agent]));
  if (model) body.model = model;
  const effort = F.obj(f.efforts)[agent] || '';
  const effortBad = effortError(agent, model, providerById(`${agent}-cli`), effort);
  if (effortBad) throw new Error(effortBad);
  if (effort) body.effort = effort;
  if (f.where === 'worktree') {
    if (!/^[\w./-]+$/.test(f.branch.trim())) throw new Error('Branch name: letters, digits and / . _ - only.');
    body.worktree = { root: f.root, branch: f.branch.trim(), base: f.base.trim() || undefined };
    body.cwd = f.root;
  } else {
    if (!f.cwd.trim().startsWith('/') && !f.cwd.trim().startsWith('~')) throw new Error('Working directory must be an absolute path.');
    body.cwd = f.cwd.trim();
  }
  const r = await api('/api/spawn', { method: 'POST', body });
  toast(`${F.agentLabel(agent)} started${r?.pid ? ` (pid ${r.pid})` : ''} in ${F.shortPath(r?.cwd || body.cwd)}${model ? ` with ${model}` : ''}${r?.effort ? ` (${r.effort} effort)` : ''}. It appears once its first hook fires.`, { kind: 'ok', title: 'Agent spawned' });
  refreshSoon();
  return true;
}

// ------------------------------------------------------------------ send to
function sendToDialog(d) {
  const f = d.form;
  const q = f.q.trim().toLowerCase();
  const live = F.sortSessions(st.sessions.filter(F.isLive)).filter((s) => !q || [s.name, s.project, s.branch, s.id].filter(Boolean).join(' ').toLowerCase().includes(q));
  const target = sessionById(f.target);
  const waits = ['turn', 'muted'].includes(reachOf(target).key) || target?.attention ? reachOf(target) : null;
  const body = html`
    <label class="search-field search-field-wide">${icon('search', 14)}<input class="input input-sm" type="search" placeholder="Filter sessions" aria-label="Filter sessions" data-bind="ui.dialog.form.q" data-rerender value="${f.q}"${f.target ? '' : raw(' data-dialog-focus')}></label>
    <div class="target-list" role="radiogroup" aria-label="Target session">${live.length ? live.map((s) => html`<label class="${cls('target', f.target === s.id && 'is-on')}" data-key="${s.id}">
        <input type="radio" name="send-target" value="${s.id}" data-bind="ui.dialog.form.target" data-rerender${f.target === s.id ? raw(' checked') : ''}>
        ${agentBadge(s.agent, { compact: true })}<span class="target-name">${F.sessionTitle(s)}</span><span class="target-where">${whereLine(s)}</span><span class="grow"></span>${statusPill(s)}
      </label>`) : html`<p class="dim">${q ? 'No live session matches.' : 'No live sessions.'}</p>`}</div>
    ${field('Message', html`<textarea id="send-text" class="input" rows="4" data-bind="ui.dialog.form.text" data-rerender data-enter-submit placeholder="${target ? `Instruction for ${F.sessionTitle(target)}` : 'Pick a session above, then write the instruction'}"${f.target ? raw(' data-dialog-focus') : ''}>${f.text}</textarea>`, { id: 'send-text', hint: waits?.next ? html`<strong>${waits.label}</strong>: ${waits.next}` : 'The hub delivers through the best path: held Stop hook, mailbox, Codex queue, or the next prompt.', wide: true })}`;
  return frame(d, body, html`${cancelBtn()}${submitBtn(target ? `Send to ${F.clip(F.sessionTitle(target), 28)}` : 'Send', { disabled: !f.target || !f.text.trim(), busy: d.busy })}`, { wide: true });
}

async function submitSendTo(d) {
  const { target, text } = d.form;
  if (!target || !text.trim()) return false;
  const r = await api(`/api/sessions/${enc(target)}/send`, { method: 'POST', body: { text: text.trim() } });
  const s = sessionById(target);
  st.ui.conv.lastSend[target] = { transport: r?.transport || null, ts: Date.now() };
  toast(`${s ? F.sessionTitle(s) : 'Session'}: ${F.deliveryPhrase(r?.transport)}.`, { kind: 'ok', title: 'Message sent', href: `#/conversations/${enc(target)}` });
  if (st.details[target]) refreshSessionSoon(target, 250);
  return true;
}

// ------------------------------------------------------------------ start run
function paramField(key, spec, value) {
  const id = `rp-${String(key).replace(/[^\w-]/g, '_')}`;
  // A short label; the flow's full wording stays visible as the field's hint (readable by keyboard and touch).
  const pl = paramLabel(key, spec);
  const label = pl.short;
  if (pl.help && !spec?.hint) spec = { ...spec, hint: pl.help };
  const type = spec?.type || 'text';
  const bind = raw(`data-bind="ui.dialog.form.params" data-bind-key="${esc(key)}"`);
  const options = Array.isArray(spec?.options) ? spec.options : Array.isArray(spec?.enum) ? spec.enum : null;
  if (type === 'boolean') {
    return html`<div class="field field-wide"><label class="check"><input id="${id}" type="checkbox" ${bind} data-rerender${value ? raw(' checked') : ''}><span>${label}</span></label>${spec?.hint ? html`<p class="field-hint">${spec.hint}</p>` : ''}</div>`;
  }
  if (options) {
    const opt = (o) => (typeof o === 'string' ? { value: o, label: o } : { value: String(o?.value ?? ''), label: o?.label || String(o?.value ?? '') });
    return field(label, html`<select id="${id}" class="input" ${bind}>${options.map(opt).map((o) => html`<option value="${o.value}"${String(value) === o.value ? raw(' selected') : ''}>${o.label}</option>`)}</select>`, { id, required: !!spec?.required, hint: spec?.hint });
  }
  if (type === 'number') {
    return field(label, html`<input id="${id}" class="input" type="number" ${bind} data-rerender value="${value ?? ''}"${attr('min', spec?.min)}${attr('max', spec?.max)} inputmode="numeric">`, { id, required: !!spec?.required, hint: spec?.hint });
  }
  const long = spec?.multiline || /task|prompt|instruction|description|message|topic|feature/i.test(key);
  const placeholder = spec?.placeholder || (spec?.default ? `default: ${spec.default}` : '');
  return long
    ? field(label, html`<textarea id="${id}" class="input" rows="3" ${bind} data-rerender placeholder="${placeholder}">${value ?? ''}</textarea>`, { id, required: !!spec?.required, hint: spec?.hint, wide: true })
    : field(label, html`<input id="${id}" class="input" type="text" ${bind} data-rerender value="${value ?? ''}" placeholder="${placeholder}" autocomplete="off">`, { id, required: !!spec?.required, hint: spec?.hint, wide: /command|path/i.test(key) });
}

// ---- role setup: fresh launch (default) or an existing session
const FALLBACK_PROVIDERS = [
  { id: 'claude-cli', agent: 'claude', kind: 'cli', label: 'Claude Code CLI', available: true, detail: '' },
  { id: 'codex-cli', agent: 'codex', kind: 'cli', label: 'Codex CLI', available: true, detail: '' },
];
const providerList = () => (Array.isArray(st.providers) && st.providers.length ? st.providers : st.providers === null ? FALLBACK_PROVIDERS : []);
const providerById = (id) => providerList().find((p) => p.id === id) || null;
const launchable = (p) => !!(p && p.kind === 'cli' && p.available && !p.manual);

function roleMode(f, role) {
  if (f.mode[role]) return f.mode[role];
  return providerList().some(launchable) ? 'fresh' : 'existing';
}

/** The launch settings of a fresh role with defaults filled in: alternate Claude / Codex across roles. */
function roleLaunch(f, flow, role) {
  const i = Object.keys(F.obj(flow.roles)).indexOf(role);
  const want = i % 2 === 0 ? 'claude-cli' : 'codex-cli';
  const cli = providerList().filter(launchable);
  const L = F.obj(f.launch[role]);
  const provider = L.provider || (cli.some((p) => p.id === want) ? want : cli[0]?.id || want);
  const models = F.obj(L.models)[provider] || null;
  return { provider, cwd: (L.cwd || '').trim() || (f.cwd || '').trim(), cwdOverride: L.cwd || '', models, model: pickedModel(models), effort: F.obj(L.efforts)[provider] || '', sandbox: L.sandbox || '', permissionMode: L.permissionMode || '' };
}

// ---- workspace: where the fresh roles work
const WS_MODES = [
  ['folder', 'Existing folder', 'Fresh roles start in the folder below (each can override it). Roles in one folder see each other’s uncommitted changes.'],
  ['shared-worktree', 'New shared worktree', 'One new branch and folder for every fresh role. They see each other’s changes as they make them. Recommended for implement/review.'],
  ['role-worktrees', 'Worktree per role', 'Each fresh role gets its own branch and folder. Nothing syncs between them: another role sees a change only once it is committed and merged or cherry-picked into its branch, or handed over as a patch.'],
];

/** Ask the hub for the exact trees it would create (debounced; the hub checks it again on start). */
function ensurePlan(d, flow) {
  const f = d.form;
  if (!flow || f.ws.mode === 'folder') return;
  const roles = Object.keys(F.obj(flow.roles)).filter((r) => roleMode(f, r) === 'fresh');
  const key = JSON.stringify([flow.id, f.ws.mode, f.ws.root.trim(), f.ws.base.trim(), f.ws.branch.trim(), f.ws.suffix, roles]);
  if (d.planKey === key) return;
  d.planKey = key; d.planLoading = true;
  clearTimeout(d.planTimer);
  d.planTimer = setTimeout(async () => {
    try {
      const plan = await api('/api/runs/plan-workspace', { method: 'POST', body: { flowId: flow.id, roles, ...((flow.comparison || flow.collaboration) ? { workers: comparisonWorkers(f, flow) } : {}), workspace: { mode: f.ws.mode, root: f.ws.root.trim(), base: f.ws.base.trim(), branch: f.ws.branch.trim(), suffix: f.ws.suffix } } });
      if (d.planKey === key) { d.plan = plan; d.planError = null; }
    } catch (err) { if (d.planKey === key) { d.plan = null; d.planError = err.message; } }
    if (d.planKey === key) d.planLoading = false;
    invalidate();
  }, 300);
}

function workspaceStep(d, flow, anyFresh, head) {
  const f = d.form;
  const W = f.ws;
  const radio = ([v, label, sub]) => html`<label class="${cls('ws-mode', W.mode === v && 'is-on')}"><input type="radio" name="ws-mode" id="${`ws-${v}`}" value="${v}" data-bind="ui.dialog.form.ws.mode" data-rerender${W.mode === v ? raw(' checked') : ''}${!anyFresh && v !== 'folder' ? raw(' disabled') : ''}><span class="ws-mode-title">${label}</span><span class="ws-mode-sub">${sub}</span></label>`;
  const plan = W.mode !== 'folder' ? d.plan : null;
  const repo = st.repos.find((r) => r.root === W.root.trim());
  return html`<section class="wiz-step">${head}
    <div class="ws-modes" role="radiogroup" aria-label="Where the fresh sessions work">${WS_MODES.filter(([v]) => !flow.collaboration || v !== 'role-worktrees').map(radio)}</div>
    ${!anyFresh ? html`<p class="field-hint">Every role is an existing session, which keeps its own folder.</p>` : W.mode === 'folder'
      ? field('Folder for fresh sessions', html`<input id="rw-cwd" class="input mono" type="text" list="rw-cwd-list" data-bind="ui.dialog.form.cwd" data-rerender value="${f.cwd}" placeholder="/Users/you/git/project" autocomplete="off" spellcheck="false"><datalist id="rw-cwd-list">${pathSuggestions().map((p) => html`<option value="${p}"></option>`)}</datalist>`, { id: 'rw-cwd', required: true, wide: true, hint: 'Each fresh role starts here unless you override it in its card.' })
      : html`<div class="field-grid">
        ${field('Repository', html`<input id="ws-root" class="input mono" type="text" list="ws-root-list" data-bind="ui.dialog.form.ws.root" data-rerender value="${W.root}" placeholder="/Users/you/git/project" autocomplete="off" spellcheck="false"><datalist id="ws-root-list">${st.repos.map((r) => html`<option value="${r.root}">${r.name}</option>`)}</datalist>`, { id: 'ws-root', required: true, wide: true, hint: 'Any folder inside the repository; the worktrees go under its main checkout’s .worktrees/.' })}
        ${field('Base', html`<input id="ws-base" class="input mono" type="text" data-bind="ui.dialog.form.ws.base" data-rerender value="${W.base}" placeholder="${plan?.base || repo?.defaultBranch || 'main'}" autocomplete="off" spellcheck="false">`, { id: 'ws-base', hint: 'Branch, tag or commit. The new trees start from what is committed there; uncommitted changes in your checkout are not included.' })}
        ${field('Branch', html`<input id="ws-branch" class="input mono" type="text" data-bind="ui.dialog.form.ws.branch" data-rerender value="${W.branch}" placeholder="${`codex/${flow.id}-${W.suffix}`}" autocomplete="off" spellcheck="false">`, { id: 'ws-branch', hint: W.mode === 'role-worktrees' ? 'Each role’s branch adds -<role>. New branches only.' : 'A new branch; an existing one is refused.' })}
      </div>
      <div class="ws-preview" aria-live="polite">
        <p class="ws-preview-head">${icon('worktree', 14)}<span class="strong">Will create</span>${d.planLoading ? html`<span class="dim">${icon('refresh', 12, 'spin')} checking…</span>` : ''}</p>
        ${d.planError ? html`<p class="err-text">${d.planError}</p>` : !plan ? html`<p class="dim">Checking the repository…</p>` : html`
          ${plan.root ? html`<p class="dim">In <span class="mono" title="${plan.root}">${F.shortPath(plan.root)}</span> from <span class="mono">${plan.base}</span>${plan.baseCommit ? html` <span class="mono">(${plan.baseCommit.slice(0, 8)})</span>` : ''}</p>` : ''}
          <ul class="ws-trees">${F.arr(plan.trees).map((t) => html`<li><span class="strong">${F.arr(t.roles).map((r) => roleLabel(flow, r)).join(' + ')}</span>${icon('branch', 13)}<span class="mono">${t.branch}</span><span class="mono dim ws-path" title="${t.path}">${F.shortPath(t.path)}</span></li>`)}</ul>
          ${F.arr(plan.errors).length ? html`<ul class="ws-errors">${plan.errors.map((e) => html`<li class="err-text">${e}</li>`)}</ul>` : html`<p class="field-hint">${W.mode === 'shared-worktree' ? 'All roles edit one checkout and see each other’s uncommitted work.' : 'The trees do not synchronize. A commit stays on its own branch: to give another role that work, merge or cherry-pick it into that role’s branch, or hand it over as a patch.'} After the run the trees and branches stay; nothing is merged or removed for you. Existing sessions keep their own folders.</p>`}`}
      </div>`}
  </section>`;
}

function runCheck(flow, f) {
  const errors = [];
  const notes = [];
  if (!flow) return { errors: ['Choose a flow.'], notes };
  const roles = Object.keys(F.obj(flow.roles));
  const existing = roles.filter((r) => roleMode(f, r) === 'existing');
  const fresh = roles.filter((r) => roleMode(f, r) === 'fresh');
  const bound = existing.map((r) => f.bindings[r]).filter(Boolean);
  for (const r of existing) if (!f.bindings[r]) errors.push(`Bind the ${roleLabel(flow, r).toLowerCase()} role to an existing session, or switch it to a fresh session.`);
  for (const r of fresh) {
    const L = roleLaunch(f, flow, r);
    const p = providerById(L.provider);
    if (!p) errors.push(`Pick how to start the ${roleLabel(flow, r).toLowerCase()}.`);
    else if (p.assisted) notes.push(`${roleLabel(flow, r)}: after starting, open the link on the run page and press Send in ${p.agent === 'claude' ? 'Claude desktop (confirm the folder first)' : 'the app'}.${p.available ? '' : ' The hub did not find the app in /Applications.'}`);
    else if (!p.available) errors.push(`${p.label} was not found on the hub's PATH.`);
    if (f.ws?.mode === 'folder' || !f.ws) {
      if (!L.cwd) errors.push(`Set a working directory for the ${roleLabel(flow, r).toLowerCase()}.`);
      else if (!L.cwd.startsWith('/') && !L.cwd.startsWith('~')) errors.push(`The ${roleLabel(flow, r).toLowerCase()}'s working directory must be an absolute path.`);
    }
    if (!p?.assisted && modelError(L.models)) errors.push(`${roleLabel(flow, r)} model: ${modelError(L.models)}`);
    if (!p?.assisted && effortError(p?.agent, L.model, p, L.effort)) errors.push(`${roleLabel(flow, r)} reasoning effort: ${effortError(p?.agent, L.model, p, L.effort)}`);
  }
  if (f.ws && f.ws.mode !== 'folder' && fresh.length) {
    const root = f.ws.root.trim();
    if (!root) errors.push('Pick the repository for the new worktrees.');
    else if (!root.startsWith('/') && !root.startsWith('~')) errors.push('The repository must be an absolute path.');
    else if (st.ui.dialog?.planError) errors.push(`Workspace: ${st.ui.dialog.planError}`);
    else if (st.ui.dialog?.plan && !st.ui.dialog.planLoading) for (const e of F.arr(st.ui.dialog.plan.errors)) errors.push(`Workspace: ${e}`);
    else errors.push('Checking the workspace…');
  }
  if (fresh.length) notes.push(`The first step starts once ${fresh.length === 1 ? 'the fresh session is' : 'every fresh session is'} up. If one fails to start, the run stops and closes the sessions it launched.`);
  const dupes = [...new Set(bound.filter((id, i) => bound.indexOf(id) !== i))];
  for (const id of dupes) {
    const held = roles.filter((r) => f.bindings[r] === id).map((r) => roleLabel(flow, r).toLowerCase());
    notes.push(`${F.sessionTitle(sessionById(id) || { id })} holds ${held.length} roles (${held.join(' and ')}).`);
  }
  const firstRole = F.arr(flow.steps)[0]?.role;
  const taskKey = taskParam(flow);
  for (const [k, p] of Object.entries(F.obj(flow.params))) {
    const v = f.params[k];
    const blank = v === undefined || v === null || String(v).trim() === '';
    if (p?.required && blank) errors.push(`Fill in “${paramLabel(k, p).short}”.`);
    // A flow may leave its task optional for a session that is already at work. A fresh one has nothing else to go on.
    else if (k === taskKey && blank && firstRole && roleMode(f, firstRole) === 'fresh') errors.push(`Write the ${paramLabel(k, p).short.toLowerCase()}: the ${roleLabel(flow, firstRole).toLowerCase()} starts as a fresh session with nothing else to go on.`);
    if (p?.type === 'number' && v !== '' && v != null) {
      // An empty field takes the default, which the flow's own validation keeps inside the bounds.
      const n = Number(v), label = paramLabel(k, p).short;
      if (!Number.isFinite(n)) errors.push(`“${label}” must be a number.`);
      else if (p.min !== undefined && n < p.min) errors.push(`“${label}” must be at least ${p.min}.`);
      else if (p.max !== undefined && n > p.max) errors.push(`“${label}” must be at most ${p.max}.`);
      else if (p.max === undefined && n >= Math.max(50, 10 * (Number(p.default) || 0))) notes.push(`“${label}” is ${F.num(n)}. This flow sets no upper limit for it, so the run can go on that long.`);
    }
  }
  if (flow.collaboration) {
    if (st.hub?.features?.boards === false) errors.push('Enable boards to use cooperative flows.');
    if (!st.hub?.mcp?.configured) errors.push('Install the MCP bridge to use cooperative flows.');
    if (dupes.length) errors.push('Choose a different session for every cooperative role.');
    if (f.ws?.mode === 'role-worktrees') errors.push('Cooperative workers need one shared worktree.');
    if (f.ws?.mode === 'shared-worktree' && existing.length) errors.push('A new shared worktree needs fresh sessions for every role. Use Existing folder for bound sessions.');
    const n = Number(f.params.maxWorkerRounds);
    if (!Number.isInteger(n) || n < 1 || n > 32) errors.push('Worker rounds must be an integer from 1 to 32.');
    notes.push('Claimed file ownership coordinates the workers; it does not restrict filesystem writes. Final verification runs after the entire worker pool stops.');
  }
  for (const id of new Set(bound)) {
    const s = sessionById(id);
    if (!s) continue;
    if (s.run?.id) notes.push(`${F.sessionTitle(s)} is already in run ${s.run.id}.`);
    if (!F.isLive(s)) continue; // its role card says how it gets its instructions
    if (s.attention) notes.push(`${F.sessionTitle(s)} is waiting on a ${F.humanize(s.attention.type || 'prompt').toLowerCase()}; it won't act on its step until you answer it.`);
    else if (s.status === 'working' && f.bindings[firstRole] === id) notes.push(`${F.sessionTitle(s)} is working right now, so the first prompt is queued until its turn ends.`);
  }
  return { errors, notes };
}

function startRunDialog(d) {
  const f = d.form;
  const flow = setupFlow(flowById(f.flowId), f);
  const candidates = bindCandidates();
  const { errors, notes } = runCheck(flow, f);
  const flows = F.sortFlows(st.flows);
  let n = 0;
  const head = (text, { required = false } = {}) => html`<h3 class="wiz-title"><span class="wiz-n">${++n}</span>${text}${required ? html`<span class="req" title="required">*</span>` : ''}</h3>`;
  // Every flow as a card until one is picked; then only that one, so what the run needs comes next.
  const step1 = html`<section class="wiz-step">${head('Flow')}
    ${f.pickedFlow && flow ? html`<div class="flowpick is-on is-solo"><span class="flowpick-name">${flow.name || flow.id}</span><span class="flowpick-desc">${flow.description || ''}</span>${pipelineStrip(flow)}<button type="button" class="linkbtn" data-act="wizard-change-flow">Choose another flow</button></div>`
      : flows.length ? html`<div class="flowpicks" role="group" aria-label="Flow">${flows.map((fl, i) => html`<button type="button" class="${cls('flowpick', f.flowId === fl.id && 'is-on')}" data-act="wizard-flow" data-id="${fl.id}" aria-pressed="${f.flowId === fl.id ? 'true' : 'false'}"${(f.flowId ? f.flowId === fl.id : i === 0) ? raw(' data-dialog-focus') : ''}><span class="flowpick-name">${fl.name || fl.id}${fl.builtin ? '' : html` <span class="chip chip-user">yours</span>`}</span><span class="flowpick-desc">${fl.description || ''}</span>${pipelineStrip(fl)}</button>`)}</div>`
      : html`<p class="dim">This hub has no flows.</p>`}
  </section>`;
  if (!flow || !f.pickedFlow) return frame(d, step1, html`<span class="dlg-foot-note">${flows.length ? 'Pick a flow to go on.' : ''}</span><span class="grow"></span>${cancelBtn()}${submitBtn('Start run', { disabled: true })}`, { wide: true, extra: 'dlg-wizard' });
  const roles = Object.entries(F.obj(flow.roles));
  const taskKey = taskParam(flow);
  const taskSpec = taskKey ? flow.params[taskKey] : null;
  const taskLabel = taskKey ? paramLabel(taskKey, taskSpec) : null;
  const params = Object.entries(F.obj(flow.params)).filter(([k]) => k !== taskKey);
  const anyFresh = roles.some(([r]) => roleMode(f, r) === 'fresh');
  ensurePlan(d, flow);
  const taskId = `rp-${String(taskKey).replace(/[^\w-]/g, '_')}`;
  const taskHint = taskKey ? taskSpec.hint || taskLabel.help : '';
  const body = html`${d.again ? html`<p class="wiz-again">${icon('retry', 14)}<span>Filled in from run <span class="mono">${d.again}</span>: its parameters and how each role was started. Change what you need; nothing of that run is touched.</span></p>` : ''}
    ${step1}
    ${taskKey ? html`<section class="wiz-step">${head(taskLabel.short, { required: !!taskSpec.required })}
      <label class="sr-only" for="${taskId}">${taskLabel.short}</label>
      <textarea id="${taskId}" class="input wiz-task" rows="5" data-bind="ui.dialog.form.params" data-bind-key="${taskKey}" data-rerender data-dialog-focus placeholder="${taskSpec.placeholder || 'What should this run do?'}"${taskHint ? raw(` aria-describedby="${taskId}-hint"`) : ''}>${f.params[taskKey] ?? ''}</textarea>
      ${taskHint ? html`<p class="field-hint" id="${`${taskId}-hint`}">${taskHint}</p>` : ''}
    </section>` : ''}
    ${workspaceStep(d, flow, anyFresh, head('Workspace'))}
    <section class="wiz-step">${head('Roles')}
      ${flow.comparison || flow.collaboration ? field(flow.collaboration ? 'Cooperative workers' : flow.comparison.mode === 'discussion' ? 'Participants' : 'Independent workers', html`<input class="input" id="worker-count" type="number" min="2" max="12" data-bind="ui.dialog.form.workerCount" data-rerender value="${f.workerCount || 2}">`, { id: 'worker-count', hint: flow.collaboration ? 'Workers divide the plan using task and file claims in one worktree.' : 'Each receives the shared brief plus its own instructions.' }) : ''}
      <div class="role-setups">${roles.map(([r, def], i) => roleSetup(flow, f, r, def, candidates, i === 0 && !taskKey, d))}</div>
      ${st.providers !== null && !providerList().some(launchable) ? html`<p class="dim">This hub cannot launch sessions (no claude or codex CLI on its PATH, or an older hub). Bind existing sessions instead.</p>` : ''}
    </section>
    <section class="wiz-step">${head('Options')}
      ${params.length ? html`<div class="field-grid">${params.map(([k, p]) => paramField(k, p, f.params[k]))}</div>` : ''}
      <div class="wiz-opt">
        <label class="switch"><input type="checkbox" role="switch" data-bind="ui.dialog.form.hold" data-rerender${f.hold ? raw(' checked') : ''}><span class="switch-track" aria-hidden="true"></span><span>Hold each existing session's turn open while its partner works</span></label>
        <p class="field-hint">A held session waits for its partner and gets the next step instantly; otherwise steps arrive by mailbox, Codex queue or its next prompt.${anyFresh ? ' Fresh CLI sessions are always held (they would exit between steps otherwise).' : ''}</p>
      </div>
      ${flow.specialists ? html`<p class="field-hint">Specialists return reviews in messages. Fresh CLI reviewers use read-only settings. Desktop and existing sessions keep their own permissions.</p>`
        : flow.collaboration ? html`<p class="field-hint">MCP required: the planner publishes the task plan; workers claim tasks on the private run board.</p>` : field('How roles hand plans, reviews and designs over', html`<select id="run-artifacts" class="input" data-bind="ui.dialog.form.artifacts" data-rerender>
        <option value="message"${f.artifacts !== 'mcp' ? raw(' selected') : ''}>In the message: a fenced JSON block (default)</option>
        <option value="mcp"${f.artifacts === 'mcp' ? raw(' selected') : ''}${st.hub?.mcp?.configured ? '' : raw(' disabled')}>Through the AgentHub MCP server: published by id, read with the tools</option>
      </select>`, { id: 'run-artifacts', hint: st.hub?.mcp?.configured ? 'With the MCP server each role gets an enrollment token in its first prompt; its first instruction is released once it has connected and its probe succeeded. Plans and reviews travel as ids, not as text pasted into every handoff.' : 'The MCP server is not installed on this hub (agenthub mcp install --client codex | claude-code | claude-desktop), so runs hand artifacts over in messages.' })}
    </section>
    ${notes.length ? html`<ul class="wiz-notes">${notes.map((note) => html`<li>${icon('info', 14)}<span>${note}</span></li>`)}</ul>` : ''}`;
  const first = F.arr(flow.steps)[0];
  const firstBound = roleMode(f, first?.role) === 'existing' && f.bindings[first?.role] ? sessionById(f.bindings[first.role]) : null;
  const foot = errors.length ? errors[0] : anyFresh ? `Launches the fresh sessions, then starts at ${first?.label || 'the first step'}.`
    : firstBound && !F.isLive(firstBound) ? `Starts at ${first?.label || 'the first step'}: its prompt is queued for the ${roleLabel(flow, first?.role).toLowerCase()} until you ${reopenPhrase(firstBound)}.`
    : `Starts at ${first?.label || 'the first step'}: its prompt goes to the ${roleLabel(flow, first?.role).toLowerCase()} right away.`;
  return frame(d, body, html`<span class="dlg-foot-note">${foot}</span><span class="grow"></span>${cancelBtn()}${submitBtn('Start run', { disabled: errors.length > 0, busy: d.busy })}`, { wide: true, extra: 'dlg-wizard' });
}

/**
 * Sessions a role can be bound to: live ones first, then inactive (ended) ones. An inactive session is
 * a saved conversation that can be resumed with the same ID; the hub queues its instructions until it
 * resumes and never resumes or forks it itself. Helper threads and forgotten sessions never reach st.sessions.
 */
function bindCandidates() {
  const all = st.sessions.filter((s) => !s.helper);
  return {
    live: F.sortSessions(all.filter(F.isLive)),
    inactive: all.filter((s) => !F.isLive(s)).sort((a, b) => (F.toMs(b.lastEventAt) || 0) - (F.toMs(a.lastEventAt) || 0)),
  };
}

function bindOptions({ live, inactive }, selected) {
  const opt = (s, state) => html`<option value="${s.id}"${attr('selected', s.id === selected)}>${F.agentLabel(s.agent)} · ${F.sessionTitle(s)} (${state})${s.run?.id ? ` · in run ${s.run.id}` : ''} · ${modelText(s)}</option>`;
  return html`<option value=""${attr('selected', !selected)}>Choose a session</option>
    ${live.length ? html`<optgroup label="Live">${live.map((s) => opt(s, F.STATUS[F.statusKey(s)].label.toLowerCase()))}</optgroup>` : ''}
    ${inactive.length ? html`<optgroup label="Inactive: needs resume">${inactive.map((s) => opt(s, `inactive, ${appOf(s).kind === 'terminal' ? 'needs resume' : reopenPhrase(s, 'it')} · last active ${F.rel(s.lastEventAt)}`))}</optgroup>` : ''}`;
}

/** Compact: a one-line status; how to bring this exact chat back, its folder and end reason stay collapsed. */
function inactiveGuidance(s) {
  const { command, next } = reachOf(s);
  const rows = [
    appOf(s).kind !== 'terminal' && next && ['Reopen', next],
    command && ['Resume with', resumeCommand(s)],
    s.cwd && ['In folder', html`<span class="mono" title="${s.cwd}">${F.shortPath(s.cwd)}</span>`],
    ['Ended', `${F.rel(s.endedAt || s.lastEventAt)}${s.endReason ? ` (${s.endReason})` : ''}`],
    ['Delivery', 'Instructions are queued and delivered only when this same session resumes (or reopen the thread in its app). The hub never resumes or forks it; the run waits.'],
  ].filter(Boolean);
  return html`<div class="role-inactive">
    <p class="role-inactive-status">${icon('alert', 14)}<span><span class="strong">Inactive</span> — ${reopenPhrase(s, 'this chat')} to receive flow instructions.</span></p>
    <details class="disclosure role-inactive-details"><summary>Resume details</summary><dl class="kv launch-kv">${rows.map(([k, v]) => html`<div class="kv-row"><dt>${k}</dt><dd>${v}</dd></div>`)}</dl></details>
  </div>`;
}

function roleSetup(flow, f, r, def, candidates, focus, d) {
  const mode = roleMode(f, r);
  const label = def?.label || F.humanize(r);
  const bindL = (key) => raw(`data-bind="ui.dialog.form.launch.${esc(r)}" data-bind-key="${key}"`);
  const seg = (value, text) => html`<label class="${cls('seg-btn', mode === value && 'is-on')}"><input class="sr-only" type="radio" id="${`rm-${r}-${value}`}" name="${`rm-${r}`}" value="${value}" data-bind="ui.dialog.form.mode" data-bind-key="${r}" data-rerender${mode === value ? raw(' checked') : ''}>${text}</label>`;
  let body;
  if (mode === 'existing') {
    const bound = f.bindings[r] ? sessionById(f.bindings[r]) : null;
    body = html`${field('Session', html`<select id="${`rb-${r}`}" class="input" data-bind="ui.dialog.form.bindings" data-bind-key="${r}" data-rerender${focus ? raw(' data-dialog-focus') : ''}>${bindOptions(candidates, f.bindings[r])}</select>`, { id: `rb-${r}`, required: true, wide: true })}
      ${bound ? html`<p class="role-bound dim">${modelInfo(bound)}<span class="mono" title="${bound.cwd || ''}">${F.shortPath(bound.cwd || '')}</span><span>keeps its own folder${f.ws?.mode !== 'folder' ? ' (not moved to a worktree)' : ''}</span></p>` : ''}
      ${bound && !F.isLive(bound) ? inactiveGuidance(bound) : ''}
      ${!candidates.live.length && !candidates.inactive.length ? html`<p class="dim">No sessions to bind. Use a fresh session, or start one first.</p>` : ''}`;
  } else {
    const L = roleLaunch(f, flow, r);
    const p = providerById(L.provider);
    const comparisonReadOnly = readOnlyRole(flow, r);
    const cli = providerList().filter((x) => x.kind === 'cli');
    const desk = providerList().filter((x) => x.kind !== 'cli');
    const opt = (x) => html`<option value="${x.id}"${x.id === L.provider ? raw(' selected') : ''}>${x.label}${x.assisted ? ' — you press Send' : !x.available ? ' — not found' : ''}</option>`;
    const fallback = p?.assisted ? providerList().find((x) => launchable(x) && x.agent === p.agent) : null;
    body = html`<div class="field-grid">
        ${field('Start with', html`<select id="${`rl-${r}-provider`}" class="input" ${bindL('provider')} data-rerender${focus ? raw(' data-dialog-focus') : ''}><optgroup label="Launched by the hub (automatic)">${cli.map(opt)}</optgroup>${desk.length ? html`<optgroup label="Desktop apps (assisted)">${desk.map(opt)}</optgroup>` : ''}</select>`, { id: `rl-${r}-provider` })}
        ${p?.assisted ? html`<div class="field"><span class="field-label">Model and reasoning effort</span><p class="field-hint">Chosen in the app: desktop sessions keep their own model and reasoning effort settings.</p></div>` : modelPicker({ id: `rl-${r}-model`, agent: p?.agent || 'claude', bind: `ui.dialog.form.launch.${r}.models.${L.provider}`, state: L.models })}
        ${!p?.assisted ? effortField({ id: `rl-${r}-effort`, agent: p?.agent || 'claude', model: L.model, provider: p, bind: `ui.dialog.form.launch.${r}.efforts.${L.provider}`, value: L.effort }) : ''}
        ${p?.agent === 'codex' && !p.assisted && !comparisonReadOnly ? field('Sandbox', html`<select id="${`rl-${r}-sandbox`}" class="input" ${bindL('sandbox')}>${[['', `default (${p.defaultSandbox && p.defaultSandbox === p.configuredSandbox ? `${p.configuredSandbox}, from your config` : p.defaultSandbox || 'workspace-write'})`], ['workspace-write', 'workspace-write'], ['read-only', 'read-only (cannot edit)']].map(([v, t]) => html`<option value="${v}"${L.sandbox === v ? raw(' selected') : ''}>${t}</option>`)}</select>`, { id: `rl-${r}-sandbox`, hint: 'Never danger-full-access; approvals are not bypassed.' }) : ''}
        ${p?.agent === 'claude' && !p.assisted && !comparisonReadOnly ? field('Permission mode', html`<select id="${`rl-${r}-perm`}" class="input" ${bindL('permissionMode')}>${[['', 'auto (default)'], ['acceptEdits', 'acceptEdits'], ['plan', 'plan (read-only)'], ['dontAsk', 'dontAsk'], ['manual', 'manual']].map(([v, t]) => html`<option value="${v}"${L.permissionMode === v ? raw(' selected') : ''}>${t}</option>`)}</select>`, { id: `rl-${r}-perm`, hint: 'auto: Claude\'s safety classifier approves routine commands such as tests. acceptEdits: file edits only, other commands are denied. Never bypassPermissions.' }) : ''}
        ${comparisonReadOnly && !p?.assisted ? html`<div class="field"><span class="field-label">Permissions</span><p class="field-hint">${p?.agent === 'codex' ? 'read-only sandbox' : f.artifacts === 'mcp' || flow.collaboration ? 'auto (plan mode cannot call the MCP tools)' : 'plan (read-only)'} — ${flow.specialists ? 'this role reviews the commit' : 'this role prepares or compares results'}.</p></div>` : ''}
        ${f.ws?.mode === 'folder' || !f.ws ? field('Working directory', html`<input id="${`rl-${r}-cwd`}" class="input mono" type="text" list="rw-cwd-list" ${bindL('cwd')} data-rerender value="${L.cwdOverride}" placeholder="${f.cwd || 'same as above'}" autocomplete="off" spellcheck="false">`, { id: `rl-${r}-cwd`, hint: 'Optional override for this role.', wide: true })
          : html`<div class="field field-wide"><span class="field-label">Working directory</span><p class="mono ws-role-path">${(() => { const t = F.arr(d?.plan?.trees).find((x) => F.arr(x.roles).includes(r)); return t ? html`<span title="${t.path}">${F.shortPath(t.path)}</span> <span class="dim">(new worktree, branch ${t.branch})</span>` : html`<span class="dim">the new worktree (see Workspace)</span>`; })()}</p></div>`}
      </div>
      ${p?.detail ? html`<p class="field-hint">${p.detail}</p>` : ''}
      ${p?.assisted ? html`<p class="role-manual">${icon('info', 14)}<span>You open the link and press Send; the hub cannot start or stop the app's thread.</span>${fallback ? btn(`Use ${fallback.label} instead`, { act: 'wizard-cli-fallback', data: { role: r, provider: fallback.id }, size: 'sm' }) : ''}</p>` : ''}`;
  }
  return html`<div class="role-setup" data-key="${`role-${r}`}">
    <div class="role-setup-head"><span class="strong">${label}</span>${def?.hint ? html`<span class="dim">${def.hint}</span>` : ''}<span class="grow"></span>
      <div class="seg seg-sm" role="radiogroup" aria-label="${`How to fill the ${label} role`}">${seg('fresh', 'Fresh session')}${seg('existing', 'Existing session')}</div></div>
    ${body}
    ${(flow.comparison || flow.collaboration) && r.startsWith('worker') ? field('Custom instructions', html`<textarea class="input" id="${`instructions-${r}`}" rows="3" data-bind="${`ui.dialog.form.workerNotes.${r}`}">${f.workerNotes?.[r] || ''}</textarea>`, { id: `instructions-${r}`, hint: flow.collaboration ? 'Optional expertise or focus within the shared plan.' : 'Optional direction or constraints for this alternative.' }) : ''}
  </div>`;
}

async function submitStartRun(d) {
  const f = d.form;
  const flow = setupFlow(flowById(f.flowId), f);
  const { errors } = runCheck(flow, f);
  if (errors.length) throw new Error(errors[0]);
  const params = {};
  for (const [k, p] of Object.entries(F.obj(flow.params))) {
    let v = f.params[k];
    if (p?.type === 'number') v = v === '' || v == null ? undefined : Number(v);
    if (p?.type === 'boolean') v = !!v;
    if (v !== undefined) params[k] = v;
  }
  const bindings = {};
  const launch = {};
  for (const r of Object.keys(F.obj(flow.roles))) {
    if (roleMode(f, r) === 'existing') { bindings[r] = f.bindings[r]; continue; }
    const L = roleLaunch(f, flow, r);
    launch[r] = { provider: L.provider, cwd: f.ws?.mode !== 'folder' && f.ws ? f.ws.root.trim() : L.cwd };
    if (providerById(L.provider)?.assisted) continue;
    if (L.model) launch[r].model = L.model;
    if (L.effort) launch[r].effort = L.effort;
    if (L.sandbox && !readOnlyRole(flow, r)) launch[r].sandbox = L.sandbox;
    // Claude Code refuses MCP tools in plan mode, so a read-only role of an MCP run runs in auto mode and is told not to edit.
    if (readOnlyRole(flow, r)) { if (providerById(L.provider)?.agent === 'codex') launch[r].sandbox = 'read-only'; else launch[r].permissionMode = f.artifacts === 'mcp' || flow.collaboration ? 'auto' : 'plan'; }
    if (L.permissionMode && !readOnlyRole(flow, r)) launch[r].permissionMode = L.permissionMode;
  }
  const body = { flowId: flow.id, bindings, params, hold: !!f.hold, ...((flow.comparison || flow.collaboration) ? { workers: comparisonWorkers(f, flow) } : {}) };
  if (!flow.specialists && (f.artifacts === 'mcp' || flow.collaboration)) body.artifacts = 'mcp';
  if (Object.keys(launch).length) body.launch = launch;
  // The previewed commit goes along: the hub refuses the start if the base moved since the preview.
  if (Object.keys(launch).length && f.ws && f.ws.mode !== 'folder') body.workspace = { mode: f.ws.mode, root: f.ws.root.trim(), base: f.ws.base.trim() || undefined, branch: f.ws.branch.trim() || undefined, suffix: f.ws.suffix, baseCommit: d.plan?.baseCommit || undefined };
  let run;
  try { run = await api('/api/runs', { method: 'POST', body }); }
  catch (err) { d.planKey = null; throw err; } // check the workspace again (e.g. the base moved): the new preview shows what a retry would create
  if (run?.status === 'starting') toast(`${flow.name || flow.id}${run?.id ? ` (${run.id})` : ''}: launching ${F.plural(Object.keys(launch).length, 'session')}; the first step starts once they are up.`, { kind: 'ok', title: 'Run starting' });
  else if (run?.status === 'failed') toast(`${flow.name || flow.id} (${run.id}) could not start. The run page shows why.`, { kind: 'error', title: 'Run failed to start' });
  else toast(`${flow.name || flow.id}${run?.id ? ` (${run.id})` : ''} is running.`, { kind: 'ok', title: 'Run started' });
  if (run?.id) {
    st.runDetails[run.id] = { data: run, loading: false, error: null };
    const i = st.runs.findIndex((r) => r.id === run.id);
    if (i < 0) st.runs.unshift(run);
    location.hash = `#/runs/${enc(run.id)}`;
  }
  refreshSoon();
  return true;
}

// ------------------------------------------------------------------ flow editor
const lineOf = (text, pos) => { let n = 1; for (let i = text.indexOf('\n'); i >= 0 && i < pos; i = text.indexOf('\n', i + 1)) n++; return n; };

/** The flow as the text now describes it: every step with its role and routes; a click goes to the step in the JSON. */
function editorOutline(flow, text, spans) {
  const graph = flowEdges(flow);
  if (!graph.steps.length) return '';
  const all = F.arr(flow.steps);
  const edit = (path, label, what) => html`<button type="button" class="linkbtn" data-act="flow-edit-prompt" data-path="${JSON.stringify(path)}" data-label="${label}">${what}</button>`;
  return html`<div class="ed-outline">
    <p class="ed-head">Outline</p>
    ${pipelineStrip(flow)}
    <ol class="ed-steps">${graph.steps.map((s, i) => {
      const n = all.indexOf(s);
      const sp = spanOf(text, spans, ['steps', n]);
      const name = s.label || s.id;
      const prompts = [
        typeof s.prompt === 'string' ? edit(['steps', n, 'prompt'], `Prompt of “${name}”`, 'Edit prompt') : '',
        ...Object.entries(F.obj(s.retry)).filter(([, r]) => typeof r?.prompt === 'string').map(([k]) => edit(['steps', n, 'retry', k, 'prompt'], `Retry prompt of “${name}”: ${F.humanize(k).toLowerCase()}`, `retry: ${F.humanize(k).toLowerCase()}`)),
      ].filter(Boolean);
      return html`<li data-key="${s.id}">
        <button type="button" class="ed-step" data-act="flow-goto" data-start="${sp?.start ?? 0}" data-end="${sp?.end ?? 0}" title="${`Go to this step in the JSON${sp ? ` (line ${lineOf(text, sp.start)})` : ''}`}"><span class="step-n">${i + 1}</span><span class="ed-step-name">${name}</span><span class="ed-step-role">${s.human ? 'You' : roleLabel(flow, s.role)}</span></button>
        ${stepRoutes(graph, i)}
        ${prompts.length ? html`<p class="ed-step-prompts">${prompts}</p>` : ''}
      </li>`;
    })}</ol>
  </div>`;
}

function flowEditorDialog(d) {
  const text = d.form.text;
  const { flow, errors, warnings, at } = checkFlowText(text);
  const builtinClash = flow?.id && st.flows.some((f) => f.builtin && f.id === flow.id);
  const allErrors = builtinClash ? [...errors, `“${flow.id}” is a built-in flow id. Save under another id.`] : errors;
  const renamed = d.mode === 'edit' && flow?.id && d.originalId && flow.id !== d.originalId;
  const exists = flow?.id && d.mode !== 'edit' && st.flows.some((f) => !f.builtin && f.id === flow.id);
  // Where each problem is: its JSON path when the text parses, the syntax error's offset when it does not.
  const spans = flow ? jsonSpans(text) : null;
  const where = (msg) => (flow ? spanOf(text, spans, problemPath(msg)) : at != null ? { start: at, end: Math.min(text.length, at + 1) } : null);
  const problems = [...allErrors.map((m) => ({ m, kind: 'bad' })), ...warnings.map((m) => ({ m, kind: 'warn' }))].map((p) => { const sp = where(p.m); return { ...p, sp, line: sp ? lineOf(text, sp.start) : null }; });
  const marks = new Map();
  for (const p of problems) if (p.line && marks.get(p.line) !== 'bad') marks.set(p.line, p.kind);
  const item = (p) => html`<li>${p.sp ? html`<button type="button" class="ed-item" data-act="flow-goto" data-start="${p.sp.start}" data-end="${p.sp.end}" title="${`Go to line ${p.line}`}"><span>${p.m}</span> <span class="ed-line">line ${p.line}</span></button>` : p.m}</li>`;
  const bad = problems.filter((p) => p.kind === 'bad');
  const warn = problems.filter((p) => p.kind === 'warn');
  const pe = d.promptEdit;
  const main = pe
    ? html`<div class="editor-main editor-prompt" data-key="ed-prompt">
        <label class="ed-prompt-head" for="flow-prompt"><span class="strong">${pe.label}</span><span class="dim">Plain text, as the role will read it. Apply writes it back into the JSON.</span></label>
        <textarea id="flow-prompt" class="input editor-text editor-prose" spellcheck="true" autocomplete="off" data-bind="ui.dialog.promptEdit.text" data-dialog-focus>${pe.text}</textarea>
      </div>`
    : html`<div class="editor-main" data-key="ed-json">
        <div class="ed-gutter" id="flow-json-lines" aria-hidden="true">${Array.from({ length: text.split('\n').length }, (_, i) => html`<div class="${cls('ln', marks.has(i + 1) && `ln-${marks.get(i + 1)}`)}">${i + 1}</div>`)}</div>
        <label class="sr-only" for="flow-json">Flow definition (JSON)</label>
        <textarea id="flow-json" class="input mono editor-text" spellcheck="false" autocomplete="off" data-bind="ui.dialog.form.text" data-rerender data-dialog-focus>${text}</textarea>
      </div>`;
  const side = pe
    ? html`<p class="ed-head">Placeholders</p>
      <p class="ed-note">The hub fills these in when it sends the prompt.</p>
      <ul class="ed-vars">${[...Object.keys(F.obj(flow?.params)).map((k) => `params.${k}`), 'message', 'checks', 'run.id', 'run.round', ...Object.keys(F.obj(flow?.roles)).map((r) => `roles.${r}.agent`), 'artifacts.plan', 'artifacts.review'].map((v) => html`<li class="mono">{{${v}}}</li>`)}</ul>
      <p class="ed-note">The full list, <span class="mono">{{a|b}}</span> fallbacks and <span class="mono">{{#if a}}…{{/if}}</span> are in <span class="mono">docs/flow-authoring.md</span> → Templates.</p>`
    : html`${bad.length ? html`<p class="ed-head ed-bad">${icon('alert', 14)}${F.plural(bad.length, 'problem')} to fix</p><ul class="ed-list ed-errors">${bad.map(item)}</ul>` : html`<p class="ed-head ed-good">${icon('check', 14)}Valid flow</p>`}
      ${warn.length ? html`<p class="ed-head ed-warn">${F.plural(warn.length, 'warning')}</p><ul class="ed-list ed-warnings">${warn.map(item)}</ul>` : ''}
      ${renamed ? html`<p class="ed-note">The id changed: saving creates <span class="mono">${flow.id}</span> and keeps <span class="mono">${d.originalId}</span>.</p>` : ''}
      ${exists ? html`<p class="ed-note">A flow called <span class="mono">${flow.id}</span> exists; saving replaces it.</p>` : ''}
      ${flow ? editorOutline(flow, text, spans) : ''}
      <p class="ed-note">Shape: see <span class="mono">docs/flow-authoring.md</span>. Saved to <span class="mono">~/.agenthub/flows/&lt;id&gt;.json</span>.</p>`;
  const body = html`<div class="editor">${main}<aside class="editor-side" aria-live="polite">${side}</aside></div>`;
  const foot = pe
    ? html`<span class="grow"></span><button type="button" class="btn" data-act="flow-prompt-cancel">Back to the JSON</button>${submitBtn('Apply', { busy: d.busy })}`
    : html`<button type="button" class="btn btn-ghost" data-act="flow-format"${flow ? '' : raw(' disabled')}>${icon('code')}<span>Format</span></button><span class="grow"></span>${cancelBtn()}${submitBtn('Save flow', { disabled: allErrors.length > 0, busy: d.busy })}`;
  return frame(d, body, foot, { wide: true, extra: 'dlg-editor' });
}

/** Write the prompt being edited back into the JSON text, in place: the rest of the text keeps its formatting. */
function applyPrompt(d) {
  const pe = d.promptEdit;
  const sp = jsonSpans(d.form.text).get(pe.path.join('\u0001'));
  if (!sp) throw new Error('That prompt is no longer in the JSON. Go back and pick it again.');
  d.form.text = `${d.form.text.slice(0, sp.start)}${JSON.stringify(pe.text)}${d.form.text.slice(sp.end)}`;
  d.promptEdit = null;
  st.ui.focus = '#flow-json';
}

async function submitFlowEditor(d) {
  if (d.promptEdit) { applyPrompt(d); return false; }
  const { flow, errors } = checkFlowText(d.form.text);
  if (!flow || errors.length) throw new Error(errors[0] || 'Fix the problems first.');
  if (st.flows.some((f) => f.builtin && f.id === flow.id)) throw new Error(`“${flow.id}” is a built-in flow id. Save under another id.`);
  const { builtin, ...body } = flow;
  const saved = await api(`/api/flows/${enc(flow.id)}`, { method: 'PUT', body });
  const result = saved && typeof saved === 'object' && saved.id ? saved : { ...body, builtin: false };
  const i = st.flows.findIndex((f) => f.id === result.id);
  if (i >= 0) st.flows[i] = result; else st.flows.push(result);
  toast(`${result.name || result.id} saved.`, { kind: 'ok', title: 'Flow saved' });
  location.hash = `#/flows/${enc(result.id)}`;
  refreshSoon();
  return true;
}

/** Keep the line numbers beside the lines they number (called after each render and when the text scrolls). */
export function syncEditorGutter() {
  const ta = document.getElementById('flow-json');
  const gutter = document.getElementById('flow-json-lines');
  if (ta && gutter && gutter.scrollTop !== ta.scrollTop) gutter.scrollTop = ta.scrollTop;
}

/** Select a range of the JSON and bring its line into view. */
function gotoText(start, end) {
  const ta = document.getElementById('flow-json');
  if (!ta) return;
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(start, Math.max(start, end));
  const lh = parseFloat(getComputedStyle(ta).lineHeight) || 19;
  const top = (lineOf(ta.value, start) - 1) * lh;
  if (top < ta.scrollTop + lh || top > ta.scrollTop + ta.clientHeight - 3 * lh) ta.scrollTop = Math.max(0, top - ta.clientHeight / 3);
  ta.scrollLeft = 0;
  syncEditorGutter();
}

// ------------------------------------------------------------------ worktree / repo
function worktreeDialog(d) {
  const f = d.form;
  const repo = st.repos.find((r) => r.root === f.root);
  const safe = f.branch.trim().replace(/[^\w.-]+/g, '-');
  const body = html`<div class="field-grid">
    ${field('Branch', html`<input id="wt-branch" class="input mono" type="text" data-bind="ui.dialog.form.branch" data-rerender data-dialog-focus value="${f.branch}" placeholder="feat/my-change" autocomplete="off" spellcheck="false">`, { id: 'wt-branch', required: true, hint: 'An existing branch is checked out; a new one is created from the base.' })}
    ${field('Base', html`<input id="wt-base" class="input mono" type="text" data-bind="ui.dialog.form.base" value="${f.base}" placeholder="${repo?.defaultBranch || 'main'}" autocomplete="off" spellcheck="false">`, { id: 'wt-base' })}
    ${field('Path', html`<input id="wt-path" class="input mono" type="text" data-bind="ui.dialog.form.path" value="${f.path}" placeholder="${`${F.shortPath(f.root)}/.worktrees/${safe || '<branch>'}`}" autocomplete="off" spellcheck="false">`, { id: 'wt-path', hint: 'Optional. Leave empty for the default location.', wide: true })}
    <div class="field field-wide"><label class="check"><input type="checkbox" data-bind="ui.dialog.form.spawnAfter"${f.spawnAfter ? raw(' checked') : ''}><span>Spawn an agent in it afterwards</span></label></div>
  </div>`;
  const ok = /^[\w./-]+$/.test(f.branch.trim());
  return frame(d, body, html`${cancelBtn()}${submitBtn('Create worktree', { disabled: !ok, busy: d.busy })}`);
}

async function submitWorktree(d) {
  const f = d.form;
  const body = { root: f.root, branch: f.branch.trim() };
  if (f.base.trim()) body.base = f.base.trim();
  if (f.path.trim()) body.path = f.path.trim();
  const r = await api('/api/repos/worktrees', { method: 'POST', body });
  toast(`${r?.branch || body.branch} at ${F.shortPath(r?.path || '')}`, { kind: 'ok', title: 'Worktree created' });
  refreshSoon();
  if (f.spawnAfter && r?.path) { setTimeout(() => openSpawn({ cwd: r.path, root: f.root }), 0); return 'keep'; }
  return true;
}

function addRepoDialog(d) {
  const body = field('Repo folder', html`<input id="repo-root" class="input mono" type="text" data-bind="ui.dialog.form.root" data-rerender data-dialog-focus value="${d.form.root}" placeholder="/Users/you/git/project" autocomplete="off" spellcheck="false">`, { id: 'repo-root', required: true, hint: 'Absolute path to a git checkout. The hub remembers it across restarts.' });
  return frame(d, body, html`${cancelBtn()}${submitBtn('Add repo', { disabled: !d.form.root.trim(), busy: d.busy })}`);
}

async function submitAddRepo(d) {
  const root = d.form.root.trim().replace(/\/+$/, '');
  if (!root.startsWith('/') && !root.startsWith('~')) throw new Error('Use an absolute path.');
  await api('/api/repos', { method: 'POST', body: { root } });
  toast(`Watching ${F.basename(root)}.`, { kind: 'ok', title: 'Repo added' });
  refreshSoon();
  return true;
}

// ------------------------------------------------------------------ render + actions
const RENDER = { confirm: confirmDialog, prompt: promptDialog, spawn: spawnDialog, 'send-to': sendToDialog, 'start-run': startRunDialog, 'flow-editor': flowEditorDialog, worktree: worktreeDialog, 'add-repo': addRepoDialog };
const SUBMIT = { spawn: submitSpawn, 'send-to': submitSendTo, 'start-run': submitStartRun, 'flow-editor': submitFlowEditor, worktree: submitWorktree, 'add-repo': submitAddRepo };

export function renderDialog() {
  const d = st.ui.dialog;
  if (!d) return '';
  const fn = RENDER[d.type];
  return fn ? fn(d) : '';
}

export const dialogActions = {
  'dialog-close': () => requestCloseDialog('button'),
  'dialog-backdrop': (el, ev) => { if (ev.target === el) requestCloseDialog('backdrop'); },
  'dialog-keep': () => keepEditing(),
  'dialog-discard': () => closeDialog(),
  'dialog-submit': async () => {
    const d = st.ui.dialog;
    if (!d || d.busy || d.confirmClose) return;
    d.busy = true;
    d.error = null;
    invalidate();
    let result = false;
    try {
      if (SUBMIT[d.type]) result = await SUBMIT[d.type](d);
      else if (d.onConfirm && confirmHandlers[d.onConfirm]) result = await confirmHandlers[d.onConfirm](d);
      else result = true;
    } catch (err) {
      d.error = err?.message || String(err);
      result = false;
    }
    if (st.ui.dialog !== d) return;
    d.busy = false;
    if (result === true) closeDialog();
    else invalidate();
  },
  'wizard-flow': (el) => {
    const d = st.ui.dialog;
    if (!d) return;
    const flow = flowById(el.dataset.id);
    if (!flow) return;
    if (d.form.flowId === flow.id) { d.form.pickedFlow = true; st.ui.focus = '.dlg [data-dialog-focus]'; invalidate(); return; } // the same flow again: keep what was typed
    if (flowById(d.form.flowId)?.collaboration && !flow.collaboration) {
      d.form.artifacts = 'message';
      d.form.ws.mode = 'folder';
    }
    // A task already typed moves to the new flow's task field.
    const before = flowById(d.form.flowId);
    const typed = before && taskParam(before) ? String(d.form.params[taskParam(before)] ?? '') : '';
    d.form.flowId = flow.id;
    d.form.pickedFlow = true; // the cards fold to this one; "Choose another flow" brings them back
    st.ui.focus = '.dlg [data-dialog-focus]';
    d.form.params = defaultParams(flow);
    if (typed.trim() && taskParam(flow)) d.form.params[taskParam(flow)] = typed;
    d.form.hold = flow.hold === true;
    if (flow.comparison?.mode === 'implementation') d.form.ws.mode = 'role-worktrees';
    else if (flow.collaboration) { d.form.ws.mode = 'shared-worktree'; d.form.artifacts = 'mcp'; }
    else if (flow.specialists) { d.form.ws.mode = 'folder'; d.form.artifacts = 'message'; }
    const keep = {};
    for (const r of Object.keys(F.obj(flow.roles))) if (d.form.bindings[r]) keep[r] = d.form.bindings[r];
    d.form.bindings = keep;
    invalidate();
  },
  'wizard-change-flow': () => { const d = st.ui.dialog; if (d) { d.form.pickedFlow = false; st.ui.focus = '.dlg [data-dialog-focus]'; invalidate(); } },
  'wizard-cli-fallback': (el) => { const d = st.ui.dialog; if (!d) return; const r = el.dataset.role; d.form.launch[r] = { ...F.obj(d.form.launch[r]), provider: el.dataset.provider }; invalidate(); },
  'flow-format': () => {
    const d = st.ui.dialog;
    if (!d) return;
    try { d.form.text = JSON.stringify(JSON.parse(d.form.text), null, 2); invalidate(); } catch { /* the editor already shows the parse error */ }
  },
  'flow-goto': (el) => gotoText(Number(el.dataset.start), Number(el.dataset.end)),
  'flow-edit-prompt': (el) => {
    const d = st.ui.dialog;
    if (!d) return;
    let path;
    let value;
    try { path = JSON.parse(el.dataset.path); value = path.reduce((o, k) => o?.[k], JSON.parse(d.form.text)); } catch { return; }
    if (typeof value !== 'string') return;
    d.promptEdit = { path, label: el.dataset.label || 'Prompt', text: value, original: value };
    d.error = null;
    st.ui.focus = '#flow-prompt';
    invalidate();
  },
  'flow-prompt-cancel': () => { const d = st.ui.dialog; if (!d) return; d.promptEdit = null; d.error = null; st.ui.focus = '#flow-json'; invalidate(); },
  'open-spawn': () => openSpawn(),
  'open-send-to': (el) => openSendTo(el?.dataset?.id || null),
};

