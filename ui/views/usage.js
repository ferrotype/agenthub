import { st } from '../lib/store.js';
import { html, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { chip, timeAgo } from './components.js';

/** A session's tokens in bar order: input by price (full, cache write, cache read), then output. */
const PARTS = [
  { k: 'input', label: 'Input', tip: 'Uncached input, billed at the full input price' },
  { k: 'cacheWrite', label: 'Cache write', tip: 'Input written to the prompt cache' },
  { k: 'cacheRead', label: 'Cache read', tip: 'Context read back from the prompt cache, billed at a fraction of the input price' },
  { k: 'output', label: 'Output', tip: 'Tokens the model generated' },
];
const PARTIAL = 'Partial: some transcript lines were not counted (history inherited from a forked or resumed session, unreadable lines, or a transcript not read to the end yet), so the totals may be low.';

function share(v, total) {
  if (!v || !total) return '0%';
  const p = (v / total) * 100;
  return p < 0.1 ? '<0.1%' : p < 10 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
}

/** The cost as far as it is known: whole, a lower bound when some requests have no price, or none. */
function costOf(u) {
  if (u.estimatedCost != null) return { text: F.money(u.estimatedCost), note: null };
  if (u.pricedCost > 0) return { text: `${F.money(u.pricedCost)}+`, note: `${F.plural(u.unpricedEvents, 'usage record')} without a catalog price ${u.unpricedEvents === 1 ? 'is' : 'are'} not included` };
  return { text: '—', note: 'No catalog price for this model' };
}

/**
 * Token usage of one session for its conversation: cost and totals as tiles, the input/cache/
 * output split as one thin bar, and per-model figures behind Details. Partial or missing data
 * says so instead of showing zeros.
 */
export function usagePanel(u, { agent = null, id = '', transcript = true } = {}) {
  const total = Number(u?.total) || 0;
  if (!u || !u.events || !total) {
    const why = !u ? 'This hub reports no token usage for its sessions.'
      : !transcript ? 'The session has no transcript to read usage from.'
        : u.events ? 'Its usage records carry no tokens.'
          : 'No requests counted from its transcript.';
    return html`<section class="usage usage-none" aria-label="Token usage"><span class="usage-k">Token usage</span><span class="usage-none-v">Not available</span><span class="usage-none-why">${why}</span></section>`;
  }
  const open = !!st.ui.conv.usageOpen;
  const cost = costOf(u);
  const parts = PARTS.map((p) => ({ ...p, v: Number(u[p.k]) || 0 }));
  const split = parts.map((p) => `${p.label.toLowerCase()} ${F.compact(p.v)} (${share(p.v, total)})`).join(', ');
  const models = Object.entries(F.obj(u.models)).filter(([, m]) => PARTS.some((p) => Number(m[p.k]) > 0));
  const moreId = `usage-more-${String(id).replace(/[^\w-]/g, '_')}`;
  return html`<section class="${cls('usage', `ag-${F.agentKey(agent)}`)}" aria-label="Token usage">
    <div class="usage-row">
      <span class="usage-tile usage-tile-cost" title="${u.costLabel || 'Estimated API cost; not your subscription bill'}"><span class="usage-k">Est. cost</span><span class="usage-v">${cost.text}</span></span>
      <span class="usage-tile usage-tile-total"><span class="usage-k">Tokens</span><span class="usage-v">${F.compact(total)}</span></span>
      <span class="usage-parts">${parts.map((p) => html`<span class="${cls('usage-tile', `usage-part-${p.k}`)}" title="${`${p.tip}: ${F.num(p.v)} tokens, ${share(p.v, total)}`}"><span class="usage-k"><i class="usage-sw" aria-hidden="true"></i>${p.label}</span><span class="usage-v">${F.compact(p.v)}</span></span>`)}</span>
      <span class="usage-flags">${u.coverage === 'partial' ? chip('partial', 'warn', PARTIAL) : ''}${cost.note ? chip('cost incomplete', 'warn', cost.note) : ''}</span>
      <button type="button" class="usage-toggle" data-act="toggle-usage" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${moreId}">${icon(open ? 'chevD' : 'chevR', 14)}<span>Details</span></button>
    </div>
    <div class="usage-bar" role="img" aria-label="${`Token split: ${split}`}">${parts.filter((p) => p.v > 0).map((p) => html`<span class="${cls('usage-seg', `usage-part-${p.k}`)}" style="${`flex-grow:${((p.v / total) * 1000).toFixed(2)}`}" title="${`${p.label}: ${F.num(p.v)} (${share(p.v, total)})`}"></span>`)}</div>
    <div class="usage-more" id="${moreId}"${open ? '' : html` hidden`}>
      <div class="usage-scroll"><table class="usage-models">
        <thead><tr><th scope="col">Model</th><th scope="col" title="Usage records read from the transcript, about one per model request">Records</th>${PARTS.map((p) => html`<th scope="col">${p.label}</th>`)}<th scope="col">Est. cost</th></tr></thead>
        <tbody>${models.map(([name, m]) => html`<tr><th scope="row" class="mono">${name}</th><td>${F.num(m.events)}</td>${PARTS.map((p) => html`<td>${F.num(Number(m[p.k]) || 0)}</td>`)}<td>${m.estimatedCost != null ? F.money(m.estimatedCost) : html`<span class="dim">no price</span>`}</td></tr>`)}</tbody>
        ${models.length > 1 ? html`<tfoot><tr><th scope="row">Total</th><td>${F.num(u.events)}</td>${parts.map((p) => html`<td>${F.num(p.v)}</td>`)}<td>${cost.text}</td></tr></tfoot>` : ''}
      </table></div>
      <ul class="usage-notes">
        ${u.coverage === 'partial' ? html`<li class="usage-note-warn">${PARTIAL}</li>` : html`<li>The whole transcript is counted.</li>`}
        ${cost.note ? html`<li class="usage-note-warn">${cost.note}.</li>` : ''}
        ${u.reasoning ? html`<li>Output includes ${F.num(u.reasoning)} reasoning tokens.</li>` : ''}
        <li>${u.scopeLabel || 'Direct session usage; excludes subagents'}. ${u.costLabel || 'Estimated API cost; not your subscription bill'}, priced from the installed model catalog.</li>
        ${u.updatedAt ? html`<li>Read from ${u.source || 'provider transcripts'} ${timeAgo(u.updatedAt)}.</li>` : ''}
      </ul>
    </div>
  </section>`;
}
export const tokens = u => u?.events ? `${F.num(u.total)} tokens` : 'Tokens unavailable';
export const cost = u => u?.estimatedCost == null ? 'Cost unavailable' : `$${u.estimatedCost.toFixed(4)} estimated`;
export function usageCompact(u) {
  return html`<span class="usage-compact" title="${u?.costLabel || 'Provider-reported tokens; estimated API cost, not your subscription bill'}. ${u?.scopeLabel || 'Direct session usage; excludes subagents'}">${tokens(u)} · ${cost(u)}${u?.coverage === 'partial' ? ' · partial' : ''}${u?.scope !== 'hub' ? ' · excludes subagents' : ''}</span>`;
}
export function usageDetail(u) {
  return html`<details class="usage-detail"><summary>${usageCompact(u)}</summary><dl class="usage-numbers">${[['Uncached input', u?.input], ['Cache read', u?.cacheRead], ['Cache write', u?.cacheWrite], ['Output', u?.output], ['Reasoning (included in output)', u?.reasoning]].map(([label, v]) => html`<dt>${label}</dt><dd>${u?.events ? Number(v || 0).toLocaleString() : 'Unavailable'}</dd>`)}</dl><p class="dim">${u?.scopeLabel || 'Direct session usage; excludes subagents'}. Coverage: ${u?.coverage || 'unavailable'}. ${u?.updatedAt ? `Updated ${new Date(u.updatedAt).toLocaleString()}.` : ''} Prices are estimates from the installed model catalog, not subscription charges. Unknown prices remain unavailable.</p>${Object.entries(u?.models || {}).map(([model, m]) => html`<div>${model}: ${F.num(m.input + m.cacheRead + m.cacheWrite + m.output)} tokens${m.unpricedEvents ? ' · price unavailable' : ` · $${m.estimatedCost.toFixed(4)} estimated`}</div>`)}</details>`;
}
export function runUsage(run) {
  const u = run.usage;
  return html`<section class="run-usage"><h3>This run</h3>${usageDetail(u)}<p class="dim">${u?.attribution || 'Usage is collected from provider transcripts.'}</p><div class="usage-scroll"><table class="usage-table"><thead><tr><th>Session / role</th><th>This run</th><th>Session lifetime (excludes subagents)</th></tr></thead><tbody>${(u?.sessions || []).map(s => html`<tr><th><a href="${`#/conversations/${encodeURIComponent(s.sessionId)}`}">${s.name}</a></th><td>${usageDetail(s.usage)}</td><td>${usageDetail(s.lifetime)}</td></tr>`)}</tbody></table></div><h3>Shared Hub overhead</h3>${usageDetail(st.hub?.usage)}<p class="dim">Across all runs since usage collection was enabled. Shared Hub overhead is recorded separately; it is not charged to each worker or added repeatedly to runs.</p></section>`;
}
