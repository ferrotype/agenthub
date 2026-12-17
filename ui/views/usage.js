/**
 * Token usage, read the same way everywhere: estimated cost and total tokens first, then the
 * split of input (full price, cache write, cache read) and output, per-model figures on request.
 * Partial counts, unpriced records and missing usage are said plainly, never shown as zeros.
 */
import { st, invalidate, savePref, sessionById } from '../lib/store.js';
import { html, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { chip, timeAgo, agentMark, convHref } from './components.js';
import { workerTreeSection, workerTreeActions } from './worker-tree.js';

/** The parts of a token count in bar order: input by price (full, cache write, cache read), then output. */
const PARTS = [
  { k: 'input', label: 'Input', tip: 'Uncached input, billed at the full input price' },
  { k: 'cacheWrite', label: 'Cache write', tip: 'Input written to the prompt cache' },
  { k: 'cacheRead', label: 'Cache read', tip: 'Context read back from the prompt cache, billed at a fraction of the input price' },
  { k: 'output', label: 'Output', tip: 'Tokens the model generated' },
];
const SESSION_PARTIAL = 'Partial: some transcript lines were not counted (history inherited from a forked or resumed session, unreadable lines, or a transcript not read to the end yet), so the totals may be low.';
const RUN_ESTIMATE = 'Time-window estimate: requests crossing run boundaries may be counted partly.';
const CHILD_PARTIAL = 'Partial: a subagent or workflow worker was named but its transcript was not found or not read to the end yet, so the subagent total may be low.';
const COMBINED_PARTIAL = 'Partial: the session’s own count or its subagents’ count is incomplete.';
const NODE_PARTIAL = 'Partial: some requests of this worker, or of the workers below it, are not counted yet; its flags say which.';
/** How each kind of usage reads: what "partial" means for it and what to say when there is none. */
const KINDS = {
  session: { flag: 'partial', partial: SESSION_PARTIAL, complete: 'The whole transcript is counted.' },
  run: { flag: 'time-window estimate', partial: RUN_ESTIMATE, complete: 'Every request in the run’s time window is counted.', none: 'No usage recorded for its sessions yet.' },
  hub: { flag: 'partial', partial: 'Partial: some of the hub’s own requests were not recorded.', complete: 'Every request the hub made itself is counted.', none: 'The hub has made no model requests of its own yet.' },
};

const hasUsage = (u) => !!(u && u.events && Number(u.total) > 0);

function share(v, total) {
  if (!v || !total) return '0%';
  const p = (v / total) * 100;
  return p < 0.1 ? '<0.1%' : p < 10 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
}

/** The cost as far as it is known: whole, a lower bound when some records have no price, or none. */
function costOf(u) {
  if (u.estimatedCost != null) return { text: F.money(u.estimatedCost), note: null };
  if (u.pricedCost > 0) return { text: `${F.money(u.pricedCost)}+`, note: `Price unavailable for ${F.plural(u.unpricedEvents, 'usage record')}` };
  return { text: '—', note: 'Price unavailable for the recorded usage' };
}

/** The split as one thin bar; output takes the agent colour of the element it sits in. */
export function usageBar(u, { thin = false } = {}) {
  const total = Number(u.total) || 0;
  const parts = PARTS.map((p) => ({ ...p, v: Number(u[p.k]) || 0 }));
  const split = parts.map((p) => `${p.label.toLowerCase()} ${F.compact(p.v)} (${share(p.v, total)})`).join(', ');
  return html`<div class="${cls('usage-bar', thin && 'usage-bar-thin')}" role="img" aria-label="${`Token split: ${split}`}">${parts.filter((p) => p.v > 0).map((p) => html`<span class="${cls('usage-seg', `usage-part-${p.k}`)}" style="${`flex-grow:${((p.v / total) * 1000).toFixed(2)}`}" title="${`${p.label}: ${F.num(p.v)} (${share(p.v, total)})`}"></span>`)}</div>`;
}

/** One legend for a column of bars. */
export function usageLegend() {
  return html`<span class="usage-legend">${PARTS.map((p) => html`<span class="${cls('usage-k', `usage-part-${p.k}`)}"><i class="usage-sw" aria-hidden="true"></i>${p.label}</span>`)}</span>`;
}

/**
 * Cost and tokens in a few characters, for lists, table cells and cards, with a flag when they
 * are incomplete. `partial`: what a partial count means here, or false where it is expected.
 */
export function usageFigures(u, { partial = SESSION_PARTIAL } = {}) {
  if (u?.requests && u.events === 0) {
    const cost = u.estimatedCost == null ? 'cost incomplete' : F.money(u.estimatedCost);
    return html`<span class="usage-fig" title="${F.plural(u.requests, 'request')} updated from worker records. Each request counts once.">${cost} · ${F.num(u.total)} tokens</span>`;
  }
  if (!hasUsage(u)) return html`<span class="usage-fig is-none" title="No token usage counted">—</span>`;
  const cost = costOf(u);
  const flagged = !!partial && u.coverage === 'partial';
  const flag = [flagged ? 'partial' : '', cost.note ? 'cost incomplete' : ''].filter(Boolean).join(' · ');
  const title = [`${F.num(u.total)} tokens`, cost.note, flagged ? partial : '', u.scopeLabel].filter(Boolean).join('. ');
  return html`<span class="usage-fig" title="${title}"><span class="${cls('usage-fig-cost', cost.text === '—' && 'dim')}">${cost.text === '—' ? 'no price' : cost.text}</span> <span class="usage-fig-tokens">${F.compact(u.total)} tokens</span>${flag ? html` <span class="usage-fig-flag">${flag}</span>` : ''}</span>`;
}

/** Figures for a subagent or combined total: like usageFigures, but "none counted yet" (flagged) when it is partial and empty. */
function treeFigure(u, partial) {
  if (hasUsage(u) || u?.coverage !== 'partial') return usageFigures(u, { partial });
  return html`<span class="usage-fig is-none" title="${partial}">none counted yet <span class="usage-fig-flag">partial</span></span>`;
}

/** The session's worker tree, under its usage figures (views/worker-tree.js). */
const workers = (u, id) => workerTreeSection(sessionById(id), u, { figure: (x) => treeFigure(x, NODE_PARTIAL) });

/**
 * A session's native subagents and the combined total, beside its own (direct) figures and never added to them:
 * the combined total counts each request once, under the thread that made it. '' for a session without subagents.
 * `compact`: the combined figure only (list cells).
 */
export function subagentFigures(u, { compact = false } = {}) {
  if (!u?.children) return '';
  const combined = html`<span class="usage-tree-k" title="Direct usage plus its subagents; each request counted once">with subagents</span>${treeFigure(u.combined, COMBINED_PARTIAL)}`;
  if (compact) return html`<span class="usage-tree">${combined}</span>`;
  return html`<span class="usage-tree"><span class="usage-tree-k" title="${u.children.scopeLabel || ''}">subagents${u.children.workers ? ` (${u.children.workers})` : ''}</span>${treeFigure(u.children, CHILD_PARTIAL)}${u.reconciliation ? html`<span class="usage-tree-k">final worker copies</span>${usageFigures(u.reconciliation)}` : ''}${combined}</span>`;
}

/**
 * Usage as a panel: cost and totals as tiles, the split as a bar (when one agent produced the
 * output), per-model figures and notes behind Details. kind: session | run | hub.
 */
export function usagePanel(u, { kind = 'session', agent = null, id = '', transcript = true, bar = true } = {}) {
  const K = KINDS[kind];
  const label = kind === 'hub' ? 'Hub token usage' : kind === 'run' ? 'Run token usage' : 'Token usage';
  const total = Number(u?.total) || 0;
  if (!hasUsage(u)) {
    const why = K.none || (!u ? 'This hub reports no token usage for its sessions.'
      : !transcript ? 'The session has no transcript to read usage from.'
        : u.events ? 'Its usage records carry no tokens.'
          : 'No requests counted from its transcript.');
    return html`<section class="usage usage-none" aria-label="${label}"><span class="usage-k">${u?.children ? 'Direct usage' : 'Token usage'}</span><span class="usage-none-v">Not available</span><span class="usage-none-why">${why}</span>${kind === 'session' ? html`${subagentFigures(u)}${workers(u, id)}` : ''}</section>`;
  }
  const open = !!st.ui.usageOpen[kind];
  const cost = costOf(u);
  const partialNote = kind === 'run' ? u.attribution || K.partial : K.partial;
  const parts = PARTS.map((p) => ({ ...p, v: Number(u[p.k]) || 0 }));
  const models = Object.entries(F.obj(u.models)).filter(([, m]) => PARTS.some((p) => Number(m[p.k]) > 0));
  const moreId = `usage-more-${kind}-${String(id).replace(/[^\w-]/g, '_')}`;
  return html`<section class="${cls('usage', `ag-${F.agentKey(agent)}`, !bar && 'usage-nobar')}" aria-label="${label}">
    <div class="usage-row">
      <span class="usage-tile usage-tile-cost" title="${u.costLabel || 'Estimated API cost; not your subscription bill'}"><span class="usage-k">Est. cost</span><span class="usage-v">${cost.text}</span></span>
      <span class="usage-tile usage-tile-total"><span class="usage-k">Tokens</span><span class="usage-v">${F.compact(total)}</span></span>
      <span class="usage-parts">${parts.map((p) => html`<span class="${cls('usage-tile', `usage-part-${p.k}`)}" title="${`${p.tip}: ${F.num(p.v)} tokens, ${share(p.v, total)}`}"><span class="usage-k">${bar ? html`<i class="usage-sw" aria-hidden="true"></i>` : ''}${p.label}</span><span class="usage-v">${F.compact(p.v)}</span></span>`)}</span>
      <span class="usage-flags">${u.coverage === 'partial' ? chip(K.flag, 'warn', partialNote) : ''}${cost.note ? chip('cost incomplete', 'warn', cost.note) : ''}</span>
      <button type="button" class="usage-toggle" data-act="toggle-usage" data-k="${kind}" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${moreId}">${icon(open ? 'chevD' : 'chevR', 14)}<span>Details</span></button>
    </div>
    ${bar ? usageBar(u) : ''}
    ${kind === 'session' && u.children ? html`<p class="usage-tree-row"><span class="usage-tree-k">this session</span>${usageFigures(u)}${subagentFigures(u)}</p>${workers(u, id)}` : ''}
    <div class="usage-more" id="${moreId}"${open ? '' : html` hidden`}>
      <div class="usage-scroll"><table class="usage-models">
        <thead><tr><th scope="col">Model</th><th scope="col" title="Usage records read from the transcripts, about one per model request">Records</th>${PARTS.map((p) => html`<th scope="col">${p.label}</th>`)}<th scope="col">Est. cost</th></tr></thead>
        <tbody>${models.map(([name, m]) => html`<tr><th scope="row" class="mono">${name}</th><td>${F.num(m.events)}</td>${PARTS.map((p) => html`<td>${F.num(Number(m[p.k]) || 0)}</td>`)}<td>${m.estimatedCost != null ? F.money(m.estimatedCost) : html`<span class="dim">no price</span>`}</td></tr>`)}</tbody>
        ${models.length > 1 ? html`<tfoot><tr><th scope="row">Total</th><td>${F.num(u.events)}</td>${parts.map((p) => html`<td>${F.num(p.v)}</td>`)}<td>${cost.text}</td></tr></tfoot>` : ''}
      </table></div>
      <ul class="usage-notes">
        ${u.coverage === 'partial' ? html`<li class="usage-note-warn">${partialNote}</li>` : html`<li>${K.complete}</li>`}
        ${cost.note ? html`<li class="usage-note-warn">${cost.note}.</li>` : ''}
        ${u.reasoning ? html`<li>Output includes ${F.num(u.reasoning)} reasoning tokens.</li>` : ''}
        <li>${u.scopeLabel || 'Direct session usage; excludes subagents'}. ${u.costLabel || 'Estimated API cost; not your subscription bill'}. Rates come from the model catalog or published provider rates.</li>
        ${u.children ? html`<li>${u.children.scopeLabel || 'Native subagents'}: counted separately${u.children.coverage === 'partial' ? html` (<span class="usage-note-warn">${CHILD_PARTIAL}</span>)` : ''}. The figures above are this session’s own; “with subagents” adds theirs, each request once.</li>` : ''}
        ${u.updatedAt ? html`<li>Read from ${u.source || 'provider transcripts'} ${timeAgo(u.updatedAt)}.</li>` : ''}
      </ul>
    </div>
  </section>`;
}

function roleRow(r) {
  const s = sessionById(r.sessionId);
  const agent = s?.agent || String(r.sessionId || '').split(':')[0];
  const who = s ? F.sessionTitle(s) : String(r.sessionId || '').replace(/^\w+:/, '').slice(0, 8);
  return html`<tr class="${`ag-${F.agentKey(agent)}`}">
    <th scope="row">${r.name || F.humanize(r.role)}</th>
    <td class="usage-roles-who"><a href="${convHref(r.sessionId)}" title="${r.sessionId}">${agentMark(agent)}<span>${who}</span></a></td>
    <td class="num">${usageFigures(r.usage, { partial: false })}</td>
    <td class="usage-roles-split">${hasUsage(r.usage) ? usageBar(r.usage, { thin: true }) : ''}</td>
    <td class="num">${usageFigures(r.lifetime)}${subagentFigures(r.lifetime, { compact: true })}</td>
  </tr>`;
}

/** The run's Usage tab: the run's total, each role's share with its own split, and the hub's own overhead. */
export function runUsage(run) {
  const u = run.usage;
  const rows = F.arr(u?.sessions);
  return html`<section class="run-usage">
    <h3>This run</h3>
    ${usagePanel(u, { kind: 'run', id: run.id, bar: false })}
    ${rows.length ? html`<div class="usage-roles-head"><h3>By role</h3>${usageLegend()}</div>
      <div class="usage-scroll"><table class="usage-roles">
        <thead><tr><th scope="col">Role</th><th scope="col">Session</th><th scope="col" class="num">This run</th><th scope="col">Split</th><th scope="col" class="num">Session lifetime</th></tr></thead>
        <tbody>${rows.map(roleRow)}</tbody>
      </table></div>
      <p class="usage-foot">This run counts each session’s requests while it was bound to the run, a time-window estimate. Session lifetime counts everything the session did, in and out of runs. Both exclude subagents. The separate “with subagents” figure includes native workers.</p>` : ''}
    <h3>Shared hub overhead</h3>
    ${usagePanel(st.hub?.usage, { kind: 'hub', id: 'hub', bar: false })}
    <p class="usage-foot">The hub’s own model requests (summaries, titles, evaluations) across all runs since usage collection began. Recorded once, not charged to any run.</p>
  </section>`;
}

export const usageActions = {
  ...workerTreeActions,
  'toggle-usage': (el) => { const k = el.dataset.k || 'session'; st.ui.usageOpen[k] = !st.ui.usageOpen[k]; savePref('usageDetails', st.ui.usageOpen); invalidate(); },
};
