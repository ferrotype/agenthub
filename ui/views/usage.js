import { st } from '../lib/store.js';
import { html } from '../lib/html.js';
import * as F from '../lib/format.js';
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
