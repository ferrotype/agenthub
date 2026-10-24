/** Flows: flow definitions (diagram, roles, params, checks, JSON editor). Runs live in views/runs.js. */
import { html, raw, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { md } from '../lib/md.js';
import * as F from '../lib/format.js';
import { st, flowById } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { attempt, refreshSoon } from '../lib/ops.js';
import { btn, chip, empty, secHead, skeleton, lamp, flowHref } from './components.js';
import { flowDiagram, pipelineStrip, routesText, roleLabel } from './diagram.js';
import { openDialog, openFlowEditor } from './dialogs.js';
import { runItem } from './runs.js';


function tabs() {
  const active = st.runs.filter((r) => r.status === 'running' || r.status === 'starting' || r.status === 'paused').length;
  return html`<div class="view-head">
    <p class="dim">${F.plural(st.flows.length, 'flow definition')}</p>
    <span class="grow"></span>
    <a class="btn btn-ghost btn-sm" href="#/runs">${icon('runs')}<span>Runs</span>${active ? html`<span class="tab-live">${lamp('working')}${active} active</span>` : ''}</a>
    ${btn('New flow', { act: 'flow-new', ic: 'plus', variant: 'ghost', size: 'sm' })}
    ${st.flows.length ? btn('Start a run', { act: 'open-start-run', ic: 'play', variant: 'primary', size: 'sm' }) : ''}
  </div>`;
}

// ------------------------------------------------------------------ definitions
function flowItem(f, selected) {
  const steps = F.arr(f.steps);
  const roles = Object.keys(F.obj(f.roles));
  return html`<li data-key="${f.id}"><a class="${cls('fitem', selected && 'is-active')}" href="${flowHref(f.id)}"${selected ? raw(' aria-current="page"') : ''}>
    <span class="fitem-top"><span class="fitem-name">${f.name || f.id}</span>${f.builtin ? chip('built-in', 'muted') : chip('yours', 'user')}</span>
    <span class="fitem-sub"><span class="mono">${f.id}</span><span>${F.plural(steps.length, 'step')}</span><span>${roles.map((r) => roleLabel(f, r)).join(' + ')}</span></span>
    ${pipelineStrip(f)}
  </a></li>`;
}

function paramTable(f) {
  const params = Object.entries(F.obj(f.params));
  if (!params.length) return html`<p class="dim">No parameters.</p>`;
  return html`<table class="table table-compact"><thead><tr><th scope="col">Parameter</th><th scope="col">Type</th><th scope="col">Default</th></tr></thead><tbody>${params.map(([k, p]) => html`<tr><td><span class="strong">${p?.label || F.humanize(k)}</span>${p?.required ? html`<span class="req" title="required">*</span>` : ''} <span class="mono dim">${k}</span></td><td class="mono">${p?.type || 'text'}${Array.isArray(p?.options) ? html` <span class="dim">(${p.options.join(', ')})</span>` : ''}</td><td class="mono">${p?.default === undefined || p?.default === '' ? html`<span class="dim">—</span>` : String(p.default)}</td></tr>`)}</tbody></table>`;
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
    <header class="detail-head">
      <div class="detail-id"><h2 id="flow-title" class="detail-title">${f.name || f.id}</h2>${f.builtin ? chip('built-in', 'muted') : chip('yours', 'user')}<span class="mono dim">${f.id}</span></div>
      <div class="detail-actions">
        ${btn('Start a run', { act: 'open-start-run', data: { flow: f.id }, ic: 'play', variant: 'primary', size: 'sm' })}
        ${f.builtin ? btn('Duplicate', { act: 'flow-duplicate', data: { id: f.id }, ic: 'copy', size: 'sm', title: 'Built-in flows are read-only; edit a copy' }) : btn('Edit JSON', { act: 'flow-edit', data: { id: f.id }, ic: 'code', size: 'sm' })}
        ${!f.builtin ? btn('Delete', { act: 'flow-delete', data: { id: f.id }, ic: 'trash', size: 'sm', variant: 'ghost danger' }) : ''}
      </div>
    </header>
    ${f.description ? html`<p class="detail-desc">${f.description}</p>` : ''}
    <div class="panel panel-flush">${flowDiagram(f, { key: `flow-${f.id}` })}</div>
    <details class="disclosure"><summary>Steps and routes as text</summary>${routesText(f)}</details>
    <div class="detail-grid">
      <section>${secHead('Roles', { level: 3, count: roles.length })}<ul class="roles">${roles.map(([k, r]) => html`<li><span class="strong">${r?.label || F.humanize(k)}</span> <span class="mono dim">${k}</span>${r?.hint ? html`<p class="dim">${r.hint}</p>` : ''}</li>`)}</ul>
        <p class="dim">Holds turns open between steps: <strong>${f.hold === false ? 'no' : 'yes'}</strong></p></section>
      <section>${secHead('Parameters', { level: 3 })}${paramTable(f)}</section>
      <section class="span-2">${secHead('Checks', { level: 3 })}${checksList(f)}</section>
    </div>
    ${runsOf.length ? html`<section>${secHead('Runs of this flow', { level: 3, count: runsOf.length })}<ul class="runlist runlist-inline">${runsOf.map((r) => runItem(r, false, { ctx: 'fl' }))}</ul></section>` : ''}
    <details class="disclosure"><summary>Definition JSON</summary><pre class="json-view">${JSON.stringify(f, null, 2)}</pre></details>
  </section>`;
}

function renderDefinitions() {
  const flows = [...st.flows].sort((a, b) => Number(!!b.builtin) - Number(!!a.builtin) || String(a.name || a.id).localeCompare(String(b.name || b.id)));
  if (!flows.length) {
    return html`<div class="view-pad">${tabs()}${st.booted ? empty('No flow definitions.', 'This hub returned no flows. Older hubs (v1) only know pairs; a v2 hub ships built-in flows, and you can write your own.', btn('New flow', { act: 'flow-new', ic: 'plus', variant: 'primary' })) : skeleton(4)}</div>`;
  }
  const sel = flowById(st.route.id) || (st.route.id ? null : flows[0]);
  return html`<div class="view-pad flows-view">${tabs()}
    <div class="split">
      <aside class="split-list" aria-label="Flow definitions"><ul class="flist">${flows.map((f) => flowItem(f, sel && f.id === sel.id))}</ul></aside>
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
    openDialog({ type: 'confirm', title: `Delete “${f?.name || el.dataset.id}”?`, body: 'The definition file is removed from ~/.agent-hub/flows. Runs that already used it keep their own copy.', confirm: 'Delete flow', danger: true, onConfirm: 'flow-delete-confirm', data: { id: el.dataset.id } });
  },
  'flow-delete-confirm': async (dlg) => {
    const id = dlg.data.id;
    const r = await attempt('Delete flow', () => api(`/api/flows/${enc(id)}`, { method: 'DELETE' }), { ok: 'Flow deleted' });
    if (r.ok) { st.flows = st.flows.filter((f) => f.id !== id); location.hash = '#/flows'; refreshSoon(); }
    return r.ok;
  },
};

