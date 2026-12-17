/** Flows: flow definitions (the map, each step with its prompt and routes, roles, params, checks, JSON editor). Runs live in views/runs.js. */
import { html, raw, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { st, flowById, invalidate } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { attempt, refreshSoon } from '../lib/ops.js';
import { paramLabel } from '../lib/task.js';
import { btn, chip, empty, secHead, skeleton, flowHref } from './components.js';
import { flowDiagram, flowEdges, pipelineStrip, roleLabel, stepRoutes, visitLimit } from './diagram.js';
import { openDialog, openFlowEditor } from './dialogs.js';
import { runItem } from './runs.js';

// ------------------------------------------------------------------ list
const matches = (f, q) => !q || [f.name, f.id, f.description, ...Object.values(F.obj(f.roles)).map((r) => r?.label)].filter(Boolean).join(' ').toLowerCase().includes(q);

function flowItem(f, selected) {
  const steps = F.arr(f.steps);
  const roles = Object.keys(F.obj(f.roles));
  return html`<li data-key="${f.id}"><a class="${cls('fitem', selected && 'is-active')}" href="${flowHref(f.id)}"${selected ? raw(' aria-current="page"') : ''}>
    <span class="fitem-name">${f.name || f.id}</span>
    <span class="fitem-sub"><span>${F.plural(steps.length, 'step')}</span><span>${roles.map((r) => roleLabel(f, r)).join(' + ')}</span></span>
    ${pipelineStrip(f)}
  </a></li>`;
}

/** Your own flows first, then the built-ins; the filter matches a name, an id, a description or a role. */
function flowList(flows, sel) {
  const typed = st.ui.flows.q || '';
  const q = typed.trim().toLowerCase();
  const shown = flows.filter((f) => matches(f, q));
  const group = (title, list, none = null) => html`<section class="flist-group" aria-label="${`${title} flows`}">
    <h2 class="flist-title">${title}<span class="count">${list.length}</span></h2>
    ${list.length ? html`<ul class="flist">${list.map((f) => flowItem(f, sel && f.id === sel.id))}</ul>` : none ? html`<p class="flist-none">${none}</p>` : ''}
  </section>`;
  const yours = shown.filter((f) => !f.builtin);
  const builtin = shown.filter((f) => f.builtin);
  return html`<aside class="split-list flows-list" aria-label="Flows">
    <label class="search-field search-field-wide">${icon('search', 14)}<input class="input input-sm" type="search" placeholder="Filter flows" aria-label="Filter flows" data-bind="ui.flows.q" data-rerender data-search value="${typed}" autocomplete="off"></label>
    ${q && !shown.length ? html`<p class="flist-none">No flow matches “${typed.trim()}”.</p>` : html`
      ${!q || yours.length ? group('Yours', yours, 'None yet. Duplicate a built-in flow to change it, or write a new one.') : ''}
      ${builtin.length ? group('Built-in', builtin) : ''}`}
  </aside>`;
}

// ------------------------------------------------------------------ steps
const PLACEHOLDER = /(\{\{[^{}]*\}\})/g;

/** A prompt template as written, with its {{placeholders}} marked. */
function promptText(text) {
  return html`<pre class="prompt-text">${String(text).split(PLACEHOLDER).map((part, i) => (i % 2 ? html`<span class="ph">${part}</span>` : part))}</pre>`;
}

const GIT_HANDOFF = { commit: 'hands over a commit', review: 'reviews the commit handed over', prepare: 'prepares the branch' };

/** The rest of what a step does, as short facts: its checks, limits, retries, the optional human pause, Git handoff and delivery. */
function stepFacts(flow, s) {
  const out = [];
  const short = (key) => paramLabel(key, flow.params?.[key]).short;
  const checks = F.arr(s.checks);
  if (checks.length) out.push(['Checks', checks.map((c) => flow.checks?.[c]?.label || F.humanize(c)).join(', ')]);
  if (s.maxVisits != null) {
    const { n, param, unit } = visitLimit(flow, s);
    out.push(['Limit', `${n ? F.plural(n, unit) : param ? 'set when the run starts' : `a ${unit} limit`}${param ? ` (${short(param)})` : ''}`]);
  }
  const retry = Object.entries(F.obj(s.retry));
  if (retry.length) out.push(['Retries', retry.map(([k, r]) => `${F.humanize(k).toLowerCase()}${r?.max ? ` ×${r.max}` : ''}`).join(', ')]);
  if (s.gate?.step) out.push(['Your review', `an optional pause${s.gate.param ? `, set by “${short(s.gate.param)}”` : ''}`]);
  if (typeof s.git === 'string' && GIT_HANDOFF[s.git]) out.push(['Git', GIT_HANDOFF[s.git]]);
  if (s.reviewSubject) out.push(['Reviews', `the ${s.reviewSubject} document`]);
  if (F.arr(s.listen).length) out.push(['Answered by', s.listen.map((r) => roleLabel(flow, r)).join(' or ')]);
  if (s.passive) out.push(['Delivery', 'queued; it does not wake the session']);
  if (s.skipPromptIfEmpty) out.push(['Prompt', `not sent when ${s.skipPromptIfEmpty} is empty`]);
  return out.length ? html`<dl class="step-facts">${out.map(([k, v]) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`)}</dl>` : '';
}

/** The step's prompt, closed to one line until asked for; retry prompts follow it. Steps without one say why. */
function stepPrompt(s, open) {
  const retry = Object.entries(F.obj(s.retry)).filter(([, r]) => r?.prompt);
  if (!s.prompt && !retry.length) {
    const why = s.human ? 'You review here. No prompt is sent.' : s.parallel ? 'The workers run in parallel. This step has no prompt of its own.' : s.userChoice ? 'You pick the result. No prompt is sent.' : s.terminal ? '' : 'No prompt: the run waits for this role to end a turn.';
    return why ? html`<p class="step-note">${why}</p>` : '';
  }
  return html`<details class="step-prompt" data-key="${`sp-${s.id}`}"${open ? raw(' open') : ''}>
    <summary>${icon('chevR', 12, 'sp-chev')}<span class="sp-label">${s.terminal ? 'Final message' : 'Prompt'}</span><span class="sp-peek">${F.clip(F.oneLine(s.prompt || retry[0][1].prompt), 150)}</span></summary>
    ${s.prompt ? promptText(s.prompt) : html`<p class="step-note">No first prompt; only the retry prompts below.</p>`}
    ${retry.map(([k, r]) => html`<p class="sp-sub">On a retry: ${F.humanize(k).toLowerCase()}${r.max ? `, up to ${F.plural(r.max, 'time')}` : ''}</p>${promptText(r.prompt)}`)}
  </details>`;
}

function stepList(flow) {
  const graph = flowEdges(flow);
  const { steps, edges } = graph;
  if (!steps.length) return '';
  const all = !!st.ui.flows.allPrompts;
  const linked = new Set(edges.map((e) => `${Math.min(e.from, e.to)}-${Math.max(e.from, e.to)}`));
  const anyPrompt = steps.some((s) => s.prompt || Object.values(F.obj(s.retry)).some((r) => r?.prompt));
  return html`<section class="flow-steps" aria-labelledby="steps-title">
    ${secHead('Steps', { level: 3, count: steps.length, id: 'steps-title', actions: anyPrompt ? html`<button type="button" class="btn btn-sm btn-ghost" data-act="flow-prompts-all" aria-pressed="${all ? 'true' : 'false'}">${all ? 'Hide all prompts' : 'Show all prompts'}</button>` : null })}
    <ol class="steplist">${steps.map((s, i) => {
      const failed = s.terminal && s.outcome === 'failed';
      const end = s.terminal ? chip(failed ? 'ends the run · failed' : `ends the run${s.outcome && s.outcome !== 'done' ? ` · ${F.humanize(s.outcome).toLowerCase()}` : ''}`, failed ? 'attn' : 'state') : '';
      return html`<li class="${cls('step', s.terminal && 'is-term', failed && 'is-fail', s.human && 'is-human', i < steps.length - 1 && !linked.has(`${i}-${i + 1}`) && 'j-gap')}" id="${`step-${s.id}`}" data-key="${s.id}">
        <span class="step-dot" aria-hidden="true"></span>
        <div class="step-main">
          <div class="step-head"><h4 class="step-title" tabindex="-1"><span class="step-n">${i + 1}</span>${s.label || s.id}</h4><span class="step-role">${s.human ? 'You' : roleLabel(flow, s.role)}</span>${end}${s.parallel ? chip('parallel', 'state') : ''}${s.userChoice ? chip('your choice', 'state') : ''}<span class="mono step-id">${s.id}</span></div>
          ${stepPrompt(s, all)}
          ${stepRoutes(graph, i, { act: 'flow-step' })}
          ${stepFacts(flow, s)}
        </div>
      </li>`;
    })}</ol>
  </section>`;
}

// ------------------------------------------------------------------ detail
function paramTable(f) {
  const params = Object.entries(F.obj(f.params));
  if (!params.length) return html`<p class="dim">No parameters.</p>`;
  const options = (p) => (Array.isArray(p?.options) ? p.options : Array.isArray(p?.enum) ? p.enum : null);
  // The same short label as the run form and a run's Parameters tab; the flow's full wording under it.
  return html`<table class="table table-compact param-table"><thead><tr><th scope="col">Parameter</th><th scope="col">Type</th><th scope="col">Default</th></tr></thead><tbody>${params.map(([k, p]) => {
    const pl = paramLabel(k, p);
    return html`<tr><td><span class="strong">${pl.short}</span>${p?.required ? html`<span class="req" title="required">*</span>` : ''} <span class="mono dim">${k}</span>${pl.help ? html`<span class="param-help">${pl.help}</span>` : ''}</td><td class="mono">${p?.type || 'text'}${options(p) ? html`<span class="param-help">${options(p).map((o) => (typeof o === 'object' ? o?.value : o)).join(' · ')}</span>` : ''}</td><td class="mono">${p?.default === undefined || p?.default === '' ? html`<span class="dim">—</span>` : String(p.default)}</td></tr>`;
  })}</tbody></table>`;
}

function checksList(f) {
  const checks = Object.entries(F.obj(f.checks));
  if (!checks.length) return html`<p class="dim">No checks.</p>`;
  return html`<ul class="checkdefs">${checks.map(([k, c]) => html`<li><div class="checkdef-head"><span class="strong">${c?.label || F.humanize(k)}</span><span class="chip chip-muted">${c?.type || '?'}</span><span class="mono dim">${k}</span>${c?.skipIfEmpty ? chip('skipped when empty', 'muted') : ''}</div>${c?.command ? html`<code class="mono checkdef-cmd">${c.command}</code>` : ''}${c?.prompt ? html`<p class="checkdef-prompt">${F.clip(c.prompt, 240)}</p>` : ''}${c?.cwd ? html`<p class="dim">in <span class="mono">${c.cwd}</span></p>` : ''}</li>`)}</ul>`;
}

function flowDetail(f) {
  const roles = Object.entries(F.obj(f.roles));
  const runsOf = st.runs.filter((r) => r.flowId === f.id);
  return html`<section class="flow-detail" aria-labelledby="flow-title">
    <a class="flows-back" href="#/flows">${icon('chevR', 14, 'flip')}<span>All flows</span></a>
    <header class="detail-head">
      <div class="detail-id"><h2 id="flow-title" class="detail-title">${f.name || f.id}</h2>${f.builtin ? chip('built-in', 'muted') : chip('yours', 'user')}<span class="mono dim">${f.id}</span></div>
      <div class="detail-actions">
        ${btn('Duplicate', { act: 'flow-duplicate', data: { id: f.id }, ic: 'copy', size: 'sm', title: f.builtin ? 'Built-in flows are read-only; edit a copy' : 'Start a new flow from a copy of this one' })}
        ${!f.builtin ? btn('Edit', { act: 'flow-edit', data: { id: f.id }, ic: 'code', size: 'sm', title: 'Edit the definition (JSON)' }) : ''}
        ${!f.builtin ? btn('Delete', { act: 'flow-delete', data: { id: f.id }, ic: 'trash', size: 'sm', variant: 'ghost danger' }) : ''}
      </div>
    </header>
    ${f.description ? html`<p class="detail-desc">${f.description}</p>` : ''}
    <div class="panel panel-flush flow-map">${flowDiagram(f, { key: `flow-${f.id}`, act: 'flow-step' })}</div>
    ${stepList(f)}
    <section>${secHead('Roles', { level: 3, count: roles.length })}<ul class="roles">${roles.map(([k, r]) => html`<li><span class="strong">${r?.label || F.humanize(k)}</span> <span class="mono dim">${k}</span>${r?.hint ? html`<p class="dim">${r.hint}</p>` : ''}</li>`)}</ul>
      <p class="dim">Holds turns open between steps by default: <strong>${f.hold === true ? 'yes' : 'no'}</strong></p></section>
    <section>${secHead('Parameters', { level: 3, count: Object.keys(F.obj(f.params)).length })}${paramTable(f)}</section>
    <section>${secHead('Checks', { level: 3, count: Object.keys(F.obj(f.checks)).length })}${checksList(f)}</section>
    ${runsOf.length ? html`<section>${secHead('Runs of this flow', { level: 3, count: runsOf.length })}<ul class="runlist runlist-inline">${runsOf.map((r) => runItem(r, false, { ctx: 'fl' }))}</ul></section>` : ''}
    <details class="disclosure"><summary>Definition JSON</summary><pre class="json-view">${JSON.stringify(f, null, 2)}</pre></details>
  </section>`;
}

function renderDefinitions() {
  const flows = F.sortFlows(st.flows);
  if (!flows.length) {
    return html`<div class="view-pad">${st.booted ? empty('No flow definitions.', 'This hub returned no flows. Older hubs (v1) only know pairs; a v2 hub ships built-in flows, and you can write your own.', null) : skeleton(4)}</div>`;
  }
  const sel = flowById(st.route.id) || (st.route.id ? null : flows[0]);
  // On a narrow window the list and the flow take turns: the list at #/flows, a flow at #/flows/<id>.
  return html`<div class="${cls('view-pad', 'flows-view', st.route.id && 'has-pick')}">
    <div class="split">
      ${flowList(flows, sel)}
      ${sel ? flowDetail(sel) : html`<section class="flow-detail">${empty(`No flow called “${st.route.id}”.`, 'It may have been deleted.', html`<a class="btn" href="#/flows">Show all flows</a>`)}</section>`}
    </div>
  </div>`;
}

export function renderFlows() {
  return renderDefinitions();
}

// ------------------------------------------------------------------ actions
export const flowsActions = {
  'flow-new': () => openFlowEditor(null, 'new'),
  'flow-edit': (el) => openFlowEditor(flowById(el.dataset.id), 'edit'),
  'flow-duplicate': (el) => openFlowEditor(flowById(el.dataset.id), 'duplicate'),
  'flow-delete': (el) => {
    const f = flowById(el.dataset.id);
    openDialog({ type: 'confirm', title: `Delete “${f?.name || el.dataset.id}”?`, body: 'The definition file is removed from ~/.agenthub/flows. Runs that already used it keep their own copy.', confirm: 'Delete flow', danger: true, onConfirm: 'flow-delete-confirm', data: { id: el.dataset.id } });
  },
  'flow-delete-confirm': async (dlg) => {
    const id = dlg.data.id;
    const r = await attempt('Delete flow', () => api(`/api/flows/${enc(id)}`, { method: 'DELETE' }), { ok: 'Flow deleted' });
    if (r.ok) { st.flows = st.flows.filter((f) => f.id !== id); location.hash = '#/flows'; refreshSoon(); }
    return r.ok;
  },
  // A station on the map or a route's target: show that step in the list, with its prompt open.
  'flow-step': (el) => {
    const li = document.getElementById(`step-${el.dataset.step}`);
    if (!li) return;
    const prompt = li.querySelector('details.step-prompt');
    if (prompt) prompt.open = true;
    const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // Its top, under the step's scroll margin: an opened step can be taller than the view, and centring it would hide its title.
    li.scrollIntoView({ block: 'start', behavior: calm ? 'auto' : 'smooth' });
    li.querySelector('.step-title')?.focus({ preventScroll: true });
    li.classList.remove('is-target');
    void li.offsetWidth; // restart the highlight when the same step is picked twice
    li.classList.add('is-target');
    setTimeout(() => li.classList.remove('is-target'), 1800);
  },
  'flow-prompts-all': () => { st.ui.flows.allPrompts = !st.ui.flows.allPrompts; invalidate(); },
};
