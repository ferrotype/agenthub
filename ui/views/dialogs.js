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
import { refreshSoon, refreshSessionSoon } from '../lib/ops.js';
import { checkFlowText, NEW_FLOW_TEMPLATE } from '../lib/flowcheck.js';
import { agentBadge, agentMark, statusPill, whereLine, field, sessionOptions } from './components.js';
import { pipelineStrip, roleLabel } from './diagram.js';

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

// ------------------------------------------------------------------ openers
export function openSpawn({ cwd = '', root = '' } = {}) {
  const repo = st.repos.find((r) => r.root === root) || st.repos[0] || null;
  openDialog({
    type: 'spawn',
    title: 'Spawn an agent',
    form: { agent: 'claude', where: 'folder', cwd: cwd || '', model: '', prompt: '', root: repo?.root || '', branch: '', base: repo?.defaultBranch || 'main' },
  });
}

export function openSendTo(targetId = null) {
  const live = st.sessions.filter(F.isLive);
  const target = targetId && live.some((s) => s.id === targetId) ? targetId : (st.route.view === 'conversations' && live.some((s) => s.id === st.route.id) ? st.route.id : '');
  openDialog({ type: 'send-to', title: 'Send to a session', form: { target, text: '', q: '' } });
}

function defaultParams(flow) {
  const out = {};
  for (const [k, p] of Object.entries(F.obj(flow?.params))) {
    if (p?.default !== undefined) out[k] = p.default;
    else out[k] = p?.type === 'boolean' ? false : '';
  }
  return out;
}

export function openStartRun(flowId = null) {
  const flow = flowById(flowId) || null;
  openDialog({
    type: 'start-run',
    title: 'Start a run',
    form: { flowId: flow?.id || '', bindings: {}, params: defaultParams(flow), hold: flow ? flow.hold !== false : true, pickedFlow: !!flow },
  });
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
  openDialog({
    type: 'flow-editor',
    title: mode === 'edit' ? `Edit ${flow?.name || flow?.id}` : mode === 'duplicate' ? `Duplicate ${flow?.name || flow?.id}` : 'New flow',
    mode,
    originalId: mode === 'edit' ? flow?.id : null,
    form: { text: JSON.stringify(obj, null, 2) },
  });
}

// ------------------------------------------------------------------ frame
function frame(d, body, foot, { wide = false, extra = '' } = {}) {
  return html`<div class="overlay" data-act="dialog-backdrop">
    <form class="${cls('dlg', wide && 'dlg-wide', extra)}" role="dialog" aria-modal="true" aria-labelledby="dlg-title" data-submit="dialog-submit" novalidate data-key="${`dlg-${d.seq}`}">
      <header class="dlg-head"><h2 id="dlg-title" class="dlg-title">${d.title}</h2><button type="button" class="btn btn-ghost btn-icon btn-sm" data-act="dialog-close" aria-label="Close dialog">${icon('x')}</button></header>
      <div class="dlg-body">${body}${d.error ? html`<p class="dlg-error" role="alert">${icon('alert', 14)}<span>${d.error}</span></p>` : ''}</div>
      <footer class="dlg-foot">${foot}</footer>
    </form>
  </div>`;
}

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
  const models = [...new Set(st.sessions.filter((s) => s.agent === (f.agent === 'codex' ? 'codex' : 'claude')).map((s) => s.model).filter(Boolean))];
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
    ${field('Model', html`<input id="sp-model" class="input mono" type="text" list="sp-model-list" data-bind="ui.dialog.form.model" value="${f.model}" placeholder="the agent's default" autocomplete="off" spellcheck="false"><datalist id="sp-model-list">${models.map((m) => html`<option value="${m}"></option>`)}</datalist>`, { id: 'sp-model', hint: 'Optional.' })}
    ${field('Prompt', html`<textarea id="sp-prompt" class="input" rows="5" data-bind="ui.dialog.form.prompt" data-rerender placeholder="What should the new session do?">${f.prompt}</textarea>`, { id: 'sp-prompt', required: true, wide: true })}`;
  const ready = f.prompt.trim() && (f.where === 'worktree' ? f.root && /^[\w./-]+$/.test(f.branch.trim()) : f.cwd.trim());
  return frame(d, html`<div class="field-grid">${body}</div>`, html`<span class="dlg-foot-note">Spawned sessions report through the same hooks and appear in a few seconds.</span><span class="grow"></span>${cancelBtn()}${submitBtn('Spawn agent', { disabled: !ready, busy: d.busy })}`, { wide: true });
}

async function submitSpawn(d) {
  const f = d.form;
  const agent = f.agent === 'codex' ? 'codex' : 'claude';
  const body = { agent, prompt: f.prompt.trim() };
  if (f.agent === 'claude-bg') body.background = true;
  if (f.model.trim()) body.model = f.model.trim();
  if (f.where === 'worktree') {
    if (!/^[\w./-]+$/.test(f.branch.trim())) throw new Error('Branch name: letters, digits and / . _ - only.');
    body.worktree = { root: f.root, branch: f.branch.trim(), base: f.base.trim() || undefined };
    body.cwd = f.root;
  } else {
    if (!f.cwd.trim().startsWith('/') && !f.cwd.trim().startsWith('~')) throw new Error('Working directory must be an absolute path.');
    body.cwd = f.cwd.trim();
  }
  const r = await api('/api/spawn', { method: 'POST', body });
  toast(`${F.agentLabel(agent)} started${r?.pid ? ` (pid ${r.pid})` : ''} in ${F.shortPath(r?.cwd || body.cwd)}. It appears once its first hook fires.`, { kind: 'ok', title: 'Agent spawned' });
  refreshSoon();
  return true;
}

// ------------------------------------------------------------------ send to
function sendToDialog(d) {
  const f = d.form;
  const q = f.q.trim().toLowerCase();
  const live = F.sortSessions(st.sessions.filter(F.isLive)).filter((s) => !q || [s.name, s.project, s.branch, s.id].filter(Boolean).join(' ').toLowerCase().includes(q));
  const target = sessionById(f.target);
  const body = html`
    <label class="search-field search-field-wide">${icon('search', 14)}<input class="input input-sm" type="search" placeholder="Filter sessions" aria-label="Filter sessions" data-bind="ui.dialog.form.q" data-rerender value="${f.q}"${f.target ? '' : raw(' data-dialog-focus')}></label>
    <div class="target-list" role="radiogroup" aria-label="Target session">${live.length ? live.map((s) => html`<label class="${cls('target', f.target === s.id && 'is-on')}" data-key="${s.id}">
        <input type="radio" name="send-target" value="${s.id}" data-bind="ui.dialog.form.target" data-rerender${f.target === s.id ? raw(' checked') : ''}>
        ${agentBadge(s.agent, { compact: true })}<span class="target-name">${F.sessionTitle(s)}</span><span class="target-where">${whereLine(s)}</span><span class="grow"></span>${statusPill(s)}
      </label>`) : html`<p class="dim">${q ? 'No live session matches.' : 'No live sessions.'}</p>`}</div>
    ${field('Message', html`<textarea id="send-text" class="input" rows="4" data-bind="ui.dialog.form.text" data-rerender data-enter-submit placeholder="${target ? `Instruction for ${F.sessionTitle(target)}` : 'Pick a session above, then write the instruction'}"${f.target ? raw(' data-dialog-focus') : ''}>${f.text}</textarea>`, { id: 'send-text', hint: 'The hub delivers through the best path: held Stop hook, mailbox, Codex queue, or the next prompt.', wide: true })}`;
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
  const label = spec?.label || F.humanize(key);
  const type = spec?.type || 'text';
  const bind = raw(`data-bind="ui.dialog.form.params" data-bind-key="${esc(key)}"`);
  const options = Array.isArray(spec?.options) ? spec.options : Array.isArray(spec?.enum) ? spec.enum : null;
  if (type === 'boolean') {
    return html`<div class="field field-wide"><label class="check"><input id="${id}" type="checkbox" ${bind} data-rerender${value ? raw(' checked') : ''}><span>${label}</span></label>${spec?.hint ? html`<p class="field-hint">${spec.hint}</p>` : ''}</div>`;
  }
  if (options) {
    return field(label, html`<select id="${id}" class="input" ${bind}>${options.map((o) => html`<option value="${o}"${String(value) === String(o) ? raw(' selected') : ''}>${o}</option>`)}</select>`, { id, required: !!spec?.required, hint: spec?.hint });
  }
  if (type === 'number') {
    return field(label, html`<input id="${id}" class="input" type="number" ${bind} value="${value ?? ''}"${attr('min', spec?.min)}${attr('max', spec?.max)} inputmode="numeric">`, { id, required: !!spec?.required, hint: spec?.hint });
  }
  const long = spec?.multiline || /task|prompt|instruction|description|message|topic|feature/i.test(key);
  const placeholder = spec?.placeholder || (spec?.default ? `default: ${spec.default}` : '');
  return long
    ? field(label, html`<textarea id="${id}" class="input" rows="3" ${bind} data-rerender placeholder="${placeholder}">${value ?? ''}</textarea>`, { id, required: !!spec?.required, hint: spec?.hint, wide: true })
    : field(label, html`<input id="${id}" class="input" type="text" ${bind} data-rerender value="${value ?? ''}" placeholder="${placeholder}" autocomplete="off">`, { id, required: !!spec?.required, hint: spec?.hint, wide: /command|path/i.test(key) });
}

function runCheck(flow, f) {
  const errors = [];
  const notes = [];
  if (!flow) return { errors: ['Choose a flow.'], notes };
  const roles = Object.keys(F.obj(flow.roles));
  const bound = roles.map((r) => f.bindings[r]).filter(Boolean);
  for (const r of roles) if (!f.bindings[r]) errors.push(`Bind the ${roleLabel(flow, r).toLowerCase()} role.`);
  const dupes = [...new Set(bound.filter((id, i) => bound.indexOf(id) !== i))];
  for (const id of dupes) {
    const held = roles.filter((r) => f.bindings[r] === id).map((r) => roleLabel(flow, r).toLowerCase());
    notes.push(`${F.sessionTitle(sessionById(id) || { id })} holds ${held.length} roles (${held.join(' and ')}).`);
  }
  for (const [k, p] of Object.entries(F.obj(flow.params))) {
    const v = f.params[k];
    if (p?.required && (v === undefined || v === null || String(v).trim() === '')) errors.push(`Fill in “${p.label || F.humanize(k)}”.`);
    if (p?.type === 'number' && v !== '' && v != null && !Number.isFinite(Number(v))) errors.push(`“${p.label || F.humanize(k)}” must be a number.`);
  }
  const agents = [...new Set(bound)].map((id) => sessionById(id)?.agent).filter(Boolean);
  if (agents.length >= 2 && new Set(agents).size === 1) {
    notes.push(`Every role is bound to a ${F.agentLabel(agents[0])} session. A reviewer from the other tool tends to catch different problems; consider a ${F.agentLabel(agents[0] === 'claude' ? 'codex' : 'claude')} session for one role.`);
  }
  const firstRole = F.arr(flow.steps)[0]?.role;
  for (const id of new Set(bound)) {
    const s = sessionById(id);
    if (!s) continue;
    if (s.run?.id) notes.push(`${F.sessionTitle(s)} is already in run ${s.run.id}.`);
    if (s.attention) notes.push(`${F.sessionTitle(s)} is waiting on a ${F.humanize(s.attention.type || 'prompt').toLowerCase()}; it won't act on its step until you answer it.`);
    else if (s.status === 'working' && f.bindings[firstRole] === id) notes.push(`${F.sessionTitle(s)} is working right now, so the first prompt is queued until its turn ends.`);
  }
  return { errors, notes };
}

function startRunDialog(d) {
  const f = d.form;
  const flow = flowById(f.flowId);
  const live = F.sortSessions(st.sessions.filter(F.isLive));
  const { errors, notes } = runCheck(flow, f);
  const flows = [...st.flows].sort((a, b) => Number(!!b.builtin) - Number(!!a.builtin) || String(a.name).localeCompare(String(b.name)));
  const step1 = html`<section class="wiz-step"><h3 class="wiz-title"><span class="wiz-n">1</span>Flow</h3>
    ${f.pickedFlow && flow ? html`<div class="flowpick is-on is-solo"><span class="flowpick-name">${flow.name || flow.id}</span><span class="flowpick-desc">${flow.description || ''}</span>${pipelineStrip(flow)}<button type="button" class="linkbtn" data-act="wizard-change-flow">Choose another flow</button></div>`
      : flows.length ? html`<div class="flowpicks" role="radiogroup" aria-label="Flow">${flows.map((fl, i) => html`<label class="${cls('flowpick', f.flowId === fl.id && 'is-on')}"><input class="sr-only" type="radio" name="wiz-flow" value="${fl.id}" data-act="wizard-flow" data-id="${fl.id}"${f.flowId === fl.id ? raw(' checked') : ''}${i === 0 ? raw(' data-dialog-focus') : ''}><span class="flowpick-name">${fl.name || fl.id}${fl.builtin ? '' : html` <span class="chip chip-user">yours</span>`}</span><span class="flowpick-desc">${fl.description || ''}</span>${pipelineStrip(fl)}</label>`)}</div>`
      : html`<p class="dim">This hub has no flows.</p>`}
  </section>`;
  if (!flow) return frame(d, step1, html`${cancelBtn()}${submitBtn('Start run', { disabled: true })}`, { wide: true, extra: 'dlg-wizard' });
  const roles = Object.entries(F.obj(flow.roles));
  const params = Object.entries(F.obj(flow.params));
  const body = html`${step1}
    <section class="wiz-step"><h3 class="wiz-title"><span class="wiz-n">2</span>Roles</h3>
      <div class="field-grid">${roles.map(([r, def], i) => field(def?.label || F.humanize(r), html`<select id="${`rb-${r}`}" class="input" data-bind="ui.dialog.form.bindings" data-bind-key="${r}" data-rerender${i === 0 && f.pickedFlow ? raw(' data-dialog-focus') : ''}>${sessionOptions(live, f.bindings[r])}</select>`, { id: `rb-${r}`, required: true, hint: def?.hint ? `Hint: ${def.hint}` : null }))}</div>
      ${!live.length ? html`<p class="dim">No live sessions to bind. Start or spawn one first.</p>` : ''}
    </section>
    <section class="wiz-step"><h3 class="wiz-title"><span class="wiz-n">3</span>Parameters</h3>
      ${params.length ? html`<div class="field-grid">${params.map(([k, p]) => paramField(k, p, f.params[k]))}</div>` : html`<p class="dim">This flow takes no parameters.</p>`}
    </section>
    <section class="wiz-step"><h3 class="wiz-title"><span class="wiz-n">4</span>Hold</h3>
      <label class="switch"><input type="checkbox" role="switch" data-bind="ui.dialog.form.hold" data-rerender${f.hold ? raw(' checked') : ''}><span class="switch-track" aria-hidden="true"></span><span>Hold each session's turn open while its partner works</span></label>
      <p class="field-hint">Held sessions show as <em>waiting for partner</em>, and the next step reaches them instantly through the held Stop hook. Without a hold, steps are delivered by mailbox, Codex queue or next prompt.</p>
    </section>
    ${notes.length ? html`<ul class="wiz-notes">${notes.map((n) => html`<li>${icon('info', 14)}<span>${n}</span></li>`)}</ul>` : ''}`;
  return frame(d, body, html`<span class="dlg-foot-note">${errors.length ? errors[0] : `Starts at ${F.arr(flow.steps)[0]?.label || 'the first step'}: its prompt goes to the ${roleLabel(flow, F.arr(flow.steps)[0]?.role).toLowerCase()} right away.`}</span><span class="grow"></span>${cancelBtn()}${submitBtn('Start run', { disabled: errors.length > 0, busy: d.busy })}`, { wide: true, extra: 'dlg-wizard' });
}

async function submitStartRun(d) {
  const f = d.form;
  const flow = flowById(f.flowId);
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
  for (const r of Object.keys(F.obj(flow.roles))) bindings[r] = f.bindings[r];
  const run = await api('/api/runs', { method: 'POST', body: { flowId: flow.id, bindings, params, hold: !!f.hold } });
  toast(`${flow.name || flow.id}${run?.id ? ` (${run.id})` : ''} is running.`, { kind: 'ok', title: 'Run started' });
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
function flowEditorDialog(d) {
  const { flow, errors, warnings } = checkFlowText(d.form.text);
  const builtinClash = flow?.id && st.flows.some((f) => f.builtin && f.id === flow.id);
  const allErrors = builtinClash ? [...errors, `“${flow.id}” is a built-in flow id. Save under another id.`] : errors;
  const renamed = d.mode === 'edit' && flow?.id && d.originalId && flow.id !== d.originalId;
  const exists = flow?.id && d.mode !== 'edit' && st.flows.some((f) => !f.builtin && f.id === flow.id);
  const body = html`<div class="editor">
    <div class="editor-main">
      <label class="sr-only" for="flow-json">Flow definition (JSON)</label>
      <textarea id="flow-json" class="input mono editor-text" spellcheck="false" autocomplete="off" data-bind="ui.dialog.form.text" data-rerender data-dialog-focus>${d.form.text}</textarea>
    </div>
    <aside class="editor-side" aria-live="polite">
      ${allErrors.length ? html`<p class="ed-head ed-bad">${icon('alert', 14)}${F.plural(allErrors.length, 'problem')} to fix</p><ul class="ed-list ed-errors">${allErrors.map((e) => html`<li>${e}</li>`)}</ul>` : html`<p class="ed-head ed-good">${icon('check', 14)}Valid flow</p>`}
      ${warnings.length ? html`<p class="ed-head ed-warn">${F.plural(warnings.length, 'warning')}</p><ul class="ed-list ed-warnings">${warnings.map((w) => html`<li>${w}</li>`)}</ul>` : ''}
      ${renamed ? html`<p class="ed-note">The id changed: saving creates <span class="mono">${flow.id}</span> and keeps <span class="mono">${d.originalId}</span>.</p>` : ''}
      ${exists ? html`<p class="ed-note">A flow called <span class="mono">${flow.id}</span> exists; saving replaces it.</p>` : ''}
      ${!allErrors.length && flow ? html`<div class="ed-preview"><p class="ed-head">Preview</p>${pipelineStrip(flow)}</div>` : ''}
      <p class="ed-note">Shape: see <span class="mono">docs/api.md</span> → Flow. Saved to <span class="mono">~/.agent-hub/flows/&lt;id&gt;.json</span>.</p>
    </aside>
  </div>`;
  return frame(d, body, html`<button type="button" class="btn btn-ghost" data-act="flow-format"${flow ? '' : raw(' disabled')}>${icon('code')}<span>Format</span></button><span class="grow"></span>${cancelBtn()}${submitBtn('Save flow', { disabled: allErrors.length > 0, busy: d.busy })}`, { wide: true, extra: 'dlg-editor' });
}

async function submitFlowEditor(d) {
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
  const body = field('Repo folder', html`<input id="repo-root" class="input mono" type="text" data-bind="ui.dialog.form.root" data-rerender data-dialog-focus value="${d.form.root}" placeholder="/Users/you/git/project" autocomplete="off" spellcheck="false">`, { id: 'repo-root', required: true, hint: 'Absolute path to a git checkout. The hub keeps it in ~/.agent-hub/repos.json.' });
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
  'dialog-close': () => closeDialog(),
  'dialog-backdrop': (el, ev) => { if (ev.target === el && !st.ui.dialog?.busy) closeDialog(); },
  'dialog-submit': async () => {
    const d = st.ui.dialog;
    if (!d || d.busy) return;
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
    if (!flow || d.form.flowId === flow.id) return;
    d.form.flowId = flow.id;
    d.form.params = defaultParams(flow);
    d.form.hold = flow.hold !== false;
    const keep = {};
    for (const r of Object.keys(F.obj(flow.roles))) if (d.form.bindings[r]) keep[r] = d.form.bindings[r];
    d.form.bindings = keep;
    invalidate();
  },
  'wizard-change-flow': () => { const d = st.ui.dialog; if (d) { d.form.pickedFlow = false; invalidate(); } },
  'flow-format': () => {
    const d = st.ui.dialog;
    if (!d) return;
    try { d.form.text = JSON.stringify(JSON.parse(d.form.text), null, 2); invalidate(); } catch { /* the editor already shows the parse error */ }
  },
  'open-spawn': () => openSpawn(),
  'open-send-to': (el) => openSendTo(el?.dataset?.id || null),
};

