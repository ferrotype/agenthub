/**
 * A session's native workers as an expandable tree under its usage panel: who each worker is, which
 * parent the evidence names, its model, state and time, and its own (Direct) and subtree (Combined)
 * figures. The tree is fetched when the section is opened and again when the session's own events
 * (which already re-render the page) change its usage or its workers; it never polls by itself.
 * Expanding a row only shows more rows: every figure is the hub's, so no total changes.
 */
import { invalidate } from '../lib/store.js';
import { api, enc } from '../lib/api.js';
import { html, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { chip, lamp, timeAgo } from './components.js';
import { visibleRows, treeSignature, nodeName, adjustmentDetail, FLAG_LABELS, STATE_LABELS, PAGE } from '../lib/worker-tree.js';

const KEEP = 8;        // trees kept in memory, most recently opened first
const MIN_GAP = 2500;  // ms between two fetches of one session's tree
// open: sid -> section shown; expanded: sid -> { nodeId: bool }; pages: sid -> { nodeId: pages shown };
// trees: sid -> { data, sig, at, loading, error, timer }
const wt = { open: {}, expanded: {}, pages: {}, trees: new Map() };

async function load(sid, sig) {
  const prev = wt.trees.get(sid);
  const e = { data: prev?.data || null, sig, at: Date.now(), loading: true, error: null, timer: null };
  wt.trees.delete(sid); wt.trees.set(sid, e);
  while (wt.trees.size > KEEP) wt.trees.delete(wt.trees.keys().next().value);
  try { e.data = await api(`/api/sessions/${enc(sid)}/usage/workers`); } catch (err) { e.error = err?.message || String(err); } finally { e.loading = false; invalidate(); }
}

/** The tree for `sid`, fetched when missing or stale (its signature changed), at most once per MIN_GAP. */
function ensure(sid, sig) {
  const e = wt.trees.get(sid);
  if (!e) { load(sid, sig); return wt.trees.get(sid); }
  if (e.loading || e.sig === sig) return e;
  const wait = MIN_GAP - (Date.now() - e.at);
  if (wait <= 0) { load(sid, sig); return wt.trees.get(sid); }
  e.timer ??= setTimeout(() => { e.timer = null; invalidate(); }, wait);
  return e;
}

const short = (id) => String(id || '').slice(0, 12);

function stateCell(n) {
  if (n.kind === 'unknown-parent') return html`<span class="dim">—</span>`;
  const label = STATE_LABELS[n.state] || F.humanize(n.state || 'unknown');
  const k = n.state === 'running' ? 'working' : n.state === 'idle' ? 'idle' : n.state === 'finished' || n.state === 'stopped' ? 'ended' : null;
  const title = n.state === 'unknown' ? 'No stop or finish was recorded for it' : null;
  return k ? html`<span class="wtree-state-v">${lamp(k)}${label}</span>` : html`<span class="dim"${title ? html` title="${title}"` : ''}>${label}</span>`;
}

function timeCell(n) {
  const title = [n.startedAt ? `Started ${F.stamp(n.startedAt)}` : null, n.endedAt ? `ended ${F.stamp(n.endedAt)}` : null, n.lastActivityAt ? `last activity ${F.stamp(n.lastActivityAt)}` : null].filter(Boolean).join(' · ');
  if (n.elapsedMs != null) return html`<span title="${title}">${F.duration(n.elapsedMs) || '0 s'}</span>`;
  return n.lastActivityAt ? timeAgo(n.lastActivityAt) : html`<span class="dim">—</span>`;
}

function flagChips(n) {
  // Under the Parent unknown group its own flag says nothing new; the notes below the table keep it.
  const out = (n.flags || []).filter((f) => f.code !== 'parent-unknown').map((f) => chip(FLAG_LABELS[f.code] || f.code, f.warn ? 'warn' : '', f.text));
  const repeated = (n.repeated || 0) + (n.repeatedOfSession || 0);
  if (repeated) {
    const why = [n.repeatedOfSession ? `${F.plural(n.repeatedOfSession, 'request')} also in the session’s own transcript` : null, n.repeated ? `${F.plural(n.repeated, 'request')} counted under another worker that holds the final copy` : null].filter(Boolean).join('; ');
    out.push(chip(`${F.num(repeated)} repeated`, '', `Counted once elsewhere, not here: ${why}.`));
  }
  return out;
}

function nodeRow(sid, { node: n, depth, open }, figure) {
  const kids = n.children?.length || 0;
  const name = nodeName(n);
  if (n.kind === 'adjustment') return adjustmentRow({ node: n, depth }, figure);
  const group = n.kind === 'workflow' || n.kind === 'unknown-parent';
  const sub = [n.kind === 'workflow' ? 'workflow' : n.agentType && n.agentType !== name ? n.agentType : null, n.kind !== 'session' && n.nativeId ? short(n.nativeId) : null].filter(Boolean).join(' · ');
  const via = n.parentVia ? `Parent from ${n.parentVia}` : n.kind === 'unknown-parent' ? 'Workers of this session whose parent no evidence names' : '';
  const model = n.model ? F.modelShort(n.model) : '';
  const wf = n.workflow?.agentCount != null ? ` (${n.workflow.found} of ${n.workflow.agentCount})` : '';
  return html`<tr class="${cls('wtree-row', `wtree-${n.kind}`)}" data-node="${n.id}">
    <th scope="row" class="wtree-name" style="${`--wtree-depth:${depth}`}">
      ${kids ? html`<button type="button" class="wtree-twisty" data-act="toggle-worker-node" data-id="${sid}" data-node="${n.id}" data-open="${open ? '1' : '0'}" aria-expanded="${open ? 'true' : 'false'}" aria-label="${`${open ? 'Collapse' : 'Expand'} ${name}`}">${icon(open ? 'chevD' : 'chevR', 12)}</button>` : html`<span class="wtree-leaf" aria-hidden="true"></span>`}<span class="wtree-label"${via ? html` title="${via}"` : ''}>${name}${wf}</span>${sub ? html`<span class="wtree-sub mono">${sub}</span>` : ''}${kids && !open ? html`<span class="wtree-count" title="Workers below">${F.num(n.workers || kids)}</span>` : ''}
      ${flagChips(n)}
    </th>
    <td>${stateCell(n)}</td>
    <td class="wtree-model mono"${model ? html` title="${`From ${n.modelSource || 'the recorded requests'}`}"` : ''}>${model || html`<span class="dim">—</span>`}</td>
    <td class="wtree-time">${timeCell(n)}</td>
    <td class="num">${group ? html`<span class="dim" title="A group has no requests of its own">—</span>` : figure(n.direct)}</td>
    <td class="num">${figure(n.combined)}</td>
  </tr>`;
}

/** The final-copy adjustment: the session's own requests whose final usage a worker's copy holds. Not a worker, no extra request. */
function adjustmentRow({ node: n, depth }, figure) {
  const why = 'Worker records updated the final token count or price for requests already counted in this session. This row shows only the difference.';
  return html`<tr class="wtree-row wtree-adjustment" data-node="${n.id}">
    <th scope="row" class="wtree-name" style="${`--wtree-depth:${depth}`}"><span class="wtree-leaf" aria-hidden="true"></span><span class="wtree-label" title="${why}">${nodeName(n)}</span><span class="wtree-sub">${adjustmentDetail(n)}</span></th>
    <td colspan="3"><span class="dim">—</span></td>
    <td class="num">${figure(n.direct)}</td>
    <td class="num">${figure(n.combined)}</td>
  </tr>`;
}

function moreRow(sid, { node: n, depth, more }) {
  return html`<tr class="wtree-more"><td colspan="6" style="${`--wtree-depth:${depth}`}"><button type="button" class="linkbtn" data-act="worker-node-more" data-id="${sid}" data-node="${n.id}">Show ${F.num(Math.min(PAGE, more))} more of ${F.num(more)}</button></td></tr>`;
}

/**
 * The Workers section of a session's usage panel, or '' when the session has no native workers.
 * `figure(summary)`: the panel's own compact figure (usage.js).
 */
export function workerTreeSection(s, u, { figure }) {
  if (!s?.id || !u?.children) return '';
  const sid = s.id;
  const open = !!wt.open[sid];
  const bodyId = `wtree-${sid.replace(/[^\w-]/g, '_')}`;
  const count = u.children.workers || 0;
  const toggle = html`<button type="button" class="usage-toggle wtree-toggle" data-act="toggle-worker-tree" data-id="${sid}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${bodyId}">${icon(open ? 'chevD' : 'chevR', 14)}<span>Workers${count ? ` (${F.num(count)})` : ''}</span></button>`;
  if (!open) return html`<div class="wtree">${toggle}</div>`;
  const e = ensure(sid, treeSignature(u, s.children));
  const t = e?.data;
  let body;
  if (!t && e?.error) body = html`<p class="wtree-status usage-note-warn" role="alert">Could not load the workers: ${e.error} <button type="button" class="linkbtn" data-act="worker-tree-retry" data-id="${sid}">Try again</button></p>`;
  else if (!t) body = html`<p class="wtree-status dim">${icon('refresh', 14, 'spin')} Loading workers…</p>`;
  else {
    const rows = visibleRows(t, { expanded: wt.expanded[sid] || {}, pages: wt.pages[sid] || {} });
    const gaps = (t.gaps || []).filter((g) => g.warn);
    const adjusted = (t.root?.children || []).some((k) => k.kind === 'adjustment');
    body = html`<p class="wtree-scope">${t.scopeLabel || 'Session lifetime'}.${e.loading ? html` <span class="dim">${icon('refresh', 12, 'spin')} updating</span>` : ''}${e.error ? html` <span class="usage-note-warn">Refresh failed: ${e.error}</span>` : ''}</p>
      <div class="usage-scroll"><table class="wtree-table" aria-label="Workers of this session">
        <thead><tr><th scope="col">Worker</th><th scope="col">State</th><th scope="col">Model</th><th scope="col">Time</th><th scope="col" class="num" title="The worker’s own requests">Direct</th><th scope="col" class="num" title="Its own requests and everything below it, each request once">Combined</th></tr></thead>
        <tbody>${rows.map((r) => (r.more ? moreRow(sid, r) : nodeRow(sid, r, figure)))}</tbody>
      </table></div>
      <ul class="usage-notes">
        <li>Direct counts a worker’s own requests; Combined adds everything below it. Each request is counted once, under the session when its own transcript has it, otherwise under the worker holding its final copy, so the Direct figures add up to the session’s Combined figure.</li>
        ${adjusted ? html`<li>The adjustment reflects final token counts or prices from worker records. Each request still counts once.</li>` : ''}
        ${gaps.map((g) => html`<li class="usage-note-warn">${FLAG_LABELS[g.code] || g.code}${g.count > 1 ? ` (${F.num(g.count)})` : ''}: ${g.text}</li>`)}
        <li>Names come from each worker’s metadata or rollout header; prompts, tool input and output are not shown.${t.generatedAt ? html` Read ${timeAgo(t.generatedAt)}.` : ''}</li>
      </ul>`;
  }
  return html`<div class="wtree">${toggle}<div class="wtree-body" id="${bodyId}">${body}</div></div>`;
}

export const workerTreeActions = {
  'toggle-worker-tree': (el) => { const id = el.dataset.id; if (!id) return; wt.open[id] = !wt.open[id]; invalidate(); },
  'toggle-worker-node': (el) => {
    const { id, node } = el.dataset; if (!id || !node) return;
    const m = (wt.expanded[id] ||= {});
    m[node] = el.dataset.open !== '1';
    invalidate();
  },
  'worker-node-more': (el) => { const { id, node } = el.dataset; if (!id || !node) return; const p = (wt.pages[id] ||= {}); p[node] = (p[node] || 1) + 1; invalidate(); },
  'worker-tree-retry': (el) => { const e = wt.trees.get(el.dataset.id); if (e) { e.sig = null; e.at = 0; } invalidate(); },
};
