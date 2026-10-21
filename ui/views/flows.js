/** Flows: flow definitions (diagram, roles, params, checks, JSON editor) and runs (detail, actions, history). */
import { html, raw, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { md } from '../lib/md.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById, flowById, runById, flowForRun, toast, isBusy } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { attempt, loadRun, refreshSoon } from '../lib/ops.js';
import { agentMark, btn, chip, empty, secHead, sessionChip, skeleton, timeAgo, lamp, transportChip, flowHref, runHref, kv } from './components.js';
import { flowDiagram, pipelineStrip, routesText, roleLabel } from './diagram.js';
import { openDialog, openStartRun, openFlowEditor } from './dialogs.js';

const RUN_LAMP = { running: 'working', done: 'done', failed: 'attention', stopped: 'ended' };

function tabs() {
  const running = st.runs.filter((r) => r.status === 'running').length;
  const onRuns = st.route.view === 'runs';
  return html`<div class="tabs" role="tablist" aria-label="Flows">
    <a role="tab" class="${cls('tab', !onRuns && 'is-on')}" href="#/flows" aria-selected="${onRuns ? 'false' : 'true'}">Definitions <span class="count">${st.flows.length}</span></a>
    <a role="tab" class="${cls('tab', onRuns && 'is-on')}" href="#/runs" aria-selected="${onRuns ? 'true' : 'false'}">Runs <span class="count">${st.runs.length}</span>${running ? html`<span class="tab-live">${lamp('working')}${running} running</span>` : ''}</a>
    <span class="grow"></span>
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
    ${runsOf.length ? html`<section>${secHead('Runs of this flow', { level: 3, count: runsOf.length })}<ul class="runlist runlist-inline">${runsOf.map((r) => runItem(r, false))}</ul></section>` : ''}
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

// ------------------------------------------------------------------ runs
function runItem(r, selected) {
  const flow = flowForRun(r);
  const step = F.arr(flow?.steps).find((s) => s.id === r.step);
  return html`<li data-key="${r.id}"><a class="${cls('ritem', selected && 'is-active', `rs-${r.status}`)}" href="${runHref(r.id)}"${selected ? raw(' aria-current="page"') : ''}>
    <span class="ritem-top">${lamp(RUN_LAMP[r.status] || 'idle')}<span class="ritem-name">${flow?.name || r.flowId}</span><span class="mono dim">${r.id}</span><span class="grow"></span>${statusChip(r)}</span>
    <span class="ritem-sub"><span>${r.status === 'running' ? `at ${step?.label || r.step || '?'}` : `ended at ${step?.label || r.step || '?'}`}</span><span class="ritem-cast">${Object.values(F.obj(r.bindings)).map((sid) => agentMark(sessionById(sid)?.agent))}</span><span>${timeAgo(r.createdAt)}</span></span>
  </a></li>`;
}

function statusChip(r) {
  if (r.status === 'running') return chip('running', 'live');
  if (r.status === 'done') return chip(r.outcome || 'done', 'done');
  if (r.status === 'failed') return chip(r.outcome || 'failed', 'attn');
  return chip(r.outcome || r.status || 'stopped', 'muted');
}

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
    case 'started':
      title = html`Run started at <strong>${stepName}</strong>`;
      break;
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
    default:
      title = html`<span class="strong">${F.humanize(h.event || 'event')}</span>${stepName ? html` on <strong>${stepName}</strong>` : ''}`;
      body = h.message ? html`<p class="hist-reason">${h.message}</p>` : '';
  }
  return html`<li class="${cls('hist', `hist-${h.event || 'other'}`, isLast && 'is-last')}" data-key="${key}">
    <span class="hist-dot" aria-hidden="true"></span>
    <div class="hist-main"><p class="hist-title">${title}</p>${body}</div>
    <time class="hist-time" title="${F.stamp(h.ts)}">${F.clock(h.ts)}</time>
  </li>`;
}

function castList(run, flow) {
  const roles = Object.keys(F.obj(flow?.roles)).length ? Object.keys(F.obj(flow.roles)) : Object.keys(F.obj(run.bindings));
  return html`<ul class="cast-list">${roles.map((role) => {
    const sid = run.bindings?.[role];
    const expecting = run.expecting?.sessionId && run.expecting.sessionId === sid;
    return html`<li class="${cls('cast-row', expecting && 'is-expecting')}"><span class="cast-role-l">${roleLabel(flow, role)}</span>${sid ? sessionChip(sid) : html`<span class="dim">unbound</span>`}${expecting ? html`<span class="chip chip-live">${lamp('working')}its turn</span>` : ''}</li>`;
  })}</ul>`;
}

function runActions(run, flow) {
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

function messageRole(run, flow) {
  const roles = Object.keys(F.obj(run.bindings));
  if (!roles.length) return '';
  const u = st.ui.runs;
  const role = roles.includes(u.msgRole) ? u.msgRole : roles[0];
  const busy = isBusy(`runmsg:${run.id}`);
  return html`<form class="composer composer-run" data-submit="run-message" data-id="${run.id}">
    <div class="composer-row">
      <label class="inline-field"><span>Message the</span><select class="input input-sm" data-bind="ui.runs.msgRole" data-rerender>${roles.map((r) => html`<option value="${r}"${r === role ? raw(' selected') : ''}>${roleLabel(flow, r)}</option>`)}</select></label>
      ${sessionChip(run.bindings[role])}
    </div>
    <textarea class="input composer-text" rows="2" data-bind="ui.runs.msgText" data-rerender data-enter-submit placeholder="${`An ad-hoc instruction for the ${roleLabel(flow, role).toLowerCase()}, sent inside this run`}" aria-label="Message">${u.msgText}</textarea>
    <div class="composer-foot"><span class="composer-note">Delivered like a hub message; the run's routing is not changed.</span><span class="grow"></span><button type="submit" class="btn btn-primary btn-sm"${busy || !u.msgText.trim() ? raw(' disabled') : ''}>${icon('send')}<span>${busy ? 'Sending…' : 'Send'}</span></button></div>
  </form>`;
}

function runDetail(run) {
  const flow = flowForRun(run);
  const entry = st.runDetails[run.id];
  const hasHistory = Array.isArray(run.history);
  const history = F.arr(run.history);
  const step = F.arr(flow?.steps).find((s) => s.id === run.step);
  const params = Object.entries(F.obj(run.params));
  const ended = F.toMs(run.endedAt);
  return html`<section class="run-detail" aria-labelledby="run-title">
    <header class="detail-head">
      <div class="detail-id"><h2 id="run-title" class="detail-title">${flow?.name || run.flowId}</h2><span class="mono dim">${run.id}</span>${statusChip(run)}</div>
      ${runActions(run, flow)}
    </header>
    <p class="detail-desc">${run.status === 'running'
      ? html`At <strong>${step?.label || run.step || '?'}</strong>${run.expecting?.sessionId ? html`, waiting on ${sessionChip(run.expecting.sessionId, { showStatus: false })}` : ''}. Started ${timeAgo(run.createdAt)}${Date.now() - (F.toMs(run.createdAt) || Date.now()) > 60e3 ? `, running for ${F.since(run.createdAt)}` : ''}.`
      : html`Ended at <strong>${step?.label || run.step || '?'}</strong>${run.outcome ? html` with outcome <strong>${run.outcome}</strong>` : ''}${ended ? html` ${timeAgo(ended)} after ${F.duration(ended - (F.toMs(run.createdAt) || ended))}` : ''}.`}</p>
    <div class="panel panel-flush">${flow ? flowDiagram(flow, { run, key: `run-${run.id}` }) : empty(`Flow “${run.flowId}” is not available.`, 'The run continues; only the picture is missing.')}</div>
    <div class="detail-grid">
      <section>${secHead('Roles', { level: 3 })}${castList(run, flow)}<p class="dim">Hold between steps: <strong>${run.hold === false ? 'off' : 'on'}</strong></p></section>
      <section>${secHead('Parameters', { level: 3 })}${params.length ? kv(params.map(([k, v]) => [flow?.params?.[k]?.label || F.humanize(k), typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v ?? ''), typeof v !== 'string' || String(v).length < 60])) : html`<p class="dim">No parameters.</p>`}</section>
    </div>
    ${checksSection(run, flow)}
    <section class="run-history">
      ${secHead('History', { level: 3, count: history.length || null, meta: entry?.loading ? html`${icon('refresh', 14, 'spin')} updating` : null })}
      ${hasHistory ? (history.length ? html`<ol class="histlist">${history.map((h, i) => histItem(h, run, flow, i, i === history.length - 1))}</ol>` : html`<p class="dim">Nothing has happened yet.</p>`) : entry?.error ? empty("Couldn't load the run history.", entry.error, btn('Try again', { act: 'run-reload', data: { id: run.id } })) : skeleton(4)}
    </section>
    ${run.status === 'running' ? messageRole(run, flow) : ''}
  </section>`;
}

function renderRuns() {
  const filter = st.ui.runs.filter;
  const all = st.runs;
  const list = all.filter((r) => filter === 'all' || (filter === 'running' ? r.status === 'running' : r.status !== 'running'));
  const sel = st.route.id ? runById(st.route.id) : list[0] || null;
  const seg = (v, label) => html`<button type="button" class="${cls('seg-btn', filter === v && 'is-on')}" data-act="runs-filter" data-v="${v}" aria-pressed="${filter === v ? 'true' : 'false'}">${label}</button>`;
  if (!all.length) {
    return html`<div class="view-pad">${tabs()}${st.booted ? empty('No runs yet.', st.flows.length ? 'A run binds each role of a flow to a live session and drives the steps between them.' : 'This hub does not offer flows yet.', st.flows.length ? btn('Start a run', { act: 'open-start-run', ic: 'play', variant: 'primary' }) : null) : skeleton(4)}</div>`;
  }
  return html`<div class="view-pad flows-view">${tabs()}
    <div class="split">
      <aside class="split-list" aria-label="Runs">
        <div class="seg seg-sm" role="group" aria-label="Show">${seg('all', 'All')}${seg('running', 'Running')}${seg('ended', 'Finished')}</div>
        <ul class="runlist">${list.length ? list.map((r) => runItem(r, sel && r.id === sel.id)) : html`<li class="picker-empty">No ${filter === 'running' ? 'running' : 'finished'} runs.</li>`}</ul>
      </aside>
      ${sel ? runDetail(sel) : html`<section class="run-detail">${empty(`No run called “${st.route.id}”.`, null, html`<a class="btn" href="#/runs">Show all runs</a>`)}</section>`}
    </div>
  </div>`;
}

export function renderFlows() {
  return st.route.view === 'runs' ? renderRuns() : renderDefinitions();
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

export const flowsActions = {
  'runs-filter': (el) => { st.ui.runs.filter = el.dataset.v; invalidate(); },
  'toggle-check': (el) => { const k = el.dataset.k; st.ui.runs.open[k] = !st.ui.runs.open[k]; invalidate(); },
  'run-reload': (el) => loadRun(el.dataset.id),
  'run-stop': (el) => {
    const run = runById(el.dataset.id);
    openDialog({ type: 'confirm', title: `Stop run ${el.dataset.id}?`, body: `The hub stops routing and releases any held Stop hooks, so ${run ? Object.values(F.obj(run.bindings)).map((sid) => F.sessionTitle(sessionById(sid) || { id: sid })).join(' and ') : 'the sessions'} go idle. The sessions keep their work.`, confirm: 'Stop run', danger: true, onConfirm: 'run-stop-confirm', data: { id: el.dataset.id } });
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
    const role = roles.includes(st.ui.runs.msgRole) ? st.ui.runs.msgRole : roles[0];
    const text = st.ui.runs.msgText.trim();
    if (!role || !text) return;
    const r = await attempt('Send to role', () => api(`/api/runs/${enc(id)}/message`, { method: 'POST', body: { role, text } }), { busy: `runmsg:${id}` });
    if (r.ok) {
      st.ui.runs.msgText = '';
      toast(`Sent to the ${roleLabel(flowForRun(run), role).toLowerCase()}: ${F.deliveryPhrase(r.value?.transport)}.`, { kind: 'ok', title: 'Message sent' });
      loadRun(id);
      invalidate();
    }
  },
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
  'open-start-run': (el) => openStartRun(el?.dataset?.flow || (st.route.view === 'flows' ? st.route.id : null)),
};

export { RUN_LAMP };
