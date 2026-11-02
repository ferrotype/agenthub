/**
 * Flow pictures, drawn like a transit line map.
 *
 * flowDiagram(): steps are station plates on one line; an unlabelled "next" to the adjacent step
 * is a straight segment, every other forward route arcs above the line, routes that go back arc
 * below it, labels sit at each arc's apex. Terminal steps carry an end cap. With a run, the current
 * step is lit, visits are counted, routes the run took are inked and the last one is highlighted.
 *
 * pipelineStrip(): the compact one-line version used on the overview and in lists.
 */
import { html, raw, cls } from '../lib/html.js';
import * as F from '../lib/format.js';
import { sessionById } from '../lib/store.js';

function visitLimitLabel(flow, step, run) {
  const v = step.maxVisits;
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string') {
    const m = v.match(/\{\{\s*params\.(\w+)\s*\}\}/);
    if (m) n = run?.params?.[m[1]] ?? flow?.params?.[m[1]]?.default ?? null;
    else if (/^\d+$/.test(v.trim())) n = Number(v);
  }
  return n ? `after ${n} ${step.retry ? 'rounds' : 'visits'}` : `${step.retry ? 'round' : 'visit'} limit`;
}

function stepCounts(run, step) {
  const visits = Number(run?.visits?.[step.id] || 0);
  const round = step.retry && visits ? Number(run?.rounds?.[step.id] ?? visits) : null;
  return { visits, label: round == null ? F.plural(visits, 'visit') : `round ${round} · attempt ${visits}`, badge: round == null ? `×${visits}` : `r${round} · a${visits}` };
}

/** Steps, deduplicated edges (labels merged), and the routes a run has taken. */
export function flowEdges(flow, run = null) {
  const steps = F.arr(flow?.steps).filter((s) => s && s.id);
  const index = new Map(steps.map((s, i) => [s.id, i]));
  const map = new Map();
  const add = (from, toId, label, kind, note = null) => {
    const to = index.get(toId);
    if (to == null) return;
    const key = `${from}>${to}`;
    let e = map.get(key);
    if (!e) { e = { key, from, to, labels: [], notes: [], kinds: new Set() }; map.set(key, e); }
    if (label && !e.labels.includes(label)) e.labels.push(label);
    if (note && !e.notes.includes(note)) e.notes.push(note);
    e.kinds.add(kind);
  };
  steps.forEach((s, i) => {
    if (s.gate?.step) add(i, s.gate.step, 'your review (optional)', 'human');
    if (typeof s.next === 'string') add(i, s.next, '', 'next');
    // Human review amends the originating review; its routes have one authority in the flow.
    const routing = s.human ? steps.find((review) => review.gate?.step === s.id) || s : s;
    for (const [k, v] of Object.entries(F.obj(routing.route))) {
      if (k === 'default') { if (typeof v === 'string') add(i, v, 'otherwise', 'default'); continue; }
      if (Array.isArray(v)) {
        // [{ pattern, to }] (what the hub sends for verdict routes)
        for (const item of v) {
          if (!item || typeof item !== 'object') continue;
          const to = item.to ?? item.next ?? item.step;
          if (typeof to === 'string') add(i, to, F.routeLabel(k, item.pattern ?? item.regex ?? item.match ?? item.when ?? ''), k, item.label || null);
        }
      } else if (v && typeof v === 'object') {
        if (k === 'llm') {
          // { question, options: { stepId: description } } or a plain { answer: stepId } map
          for (const [to, desc] of Object.entries(F.obj(v.options))) add(i, to, 'LLM', 'llm', typeof desc === 'string' ? `LLM: ${desc}` : null);
          for (const [answer, to] of Object.entries(v)) if (answer !== 'options' && answer !== 'question' && typeof to === 'string') add(i, to, F.routeLabel('llm', answer), 'llm', v.question || null);
        } else if (k === 'field') {
          // { path, map: { value: stepId } }: routes on a field of the turn's validated artifact (e.g. the review verdict)
          for (const [val, to] of Object.entries(F.obj(v.map))) if (typeof to === 'string') add(i, to, `${v.path || 'field'} = ${String(val).replace(/_/g, ' ')}`, 'field');
        } else if (k === 'bySpeaker') {
          for (const [role, to] of Object.entries(v)) if (typeof to === 'string') add(i, to, `after ${roleLabel(flow, role)}`, 'speaker');
        } else {
          for (const [pat, to] of Object.entries(v)) if (typeof to === 'string') add(i, to, F.routeLabel(k, pat), k);
        }
      } else if (typeof v === 'string') add(i, v, F.routeLabel(k, ''), k);
    }
    if (typeof s.onExhausted === 'string') add(i, s.onExhausted, visitLimitLabel(flow, s, run), 'exhausted');
  });
  const taken = new Set();
  let last = null;
  for (const h of F.arr(run?.history)) {
    if (h?.event !== 'routed' || !h.route) continue;
    const from = index.get(h.step);
    const to = index.get(h.route.to);
    if (from == null || to == null) continue;
    const key = `${from}>${to}`;
    if (!map.has(key)) add(from, h.route.to, h.route.by === 'manual' ? 'manual' : `by ${h.route.by || 'hub'}`, 'manual');
    taken.add(key);
    last = key;
  }
  return { steps, index, edges: [...map.values()], taken, last };
}

export function roleLabel(flow, roleKey) {
  if (roleKey === '$partner') return 'Partner';
  return flow?.roles?.[roleKey]?.label || F.humanize(String(roleKey || '').replace(/^\$/, ''));
}

const PH = 56;
const geometry = (n) => (n >= 7 ? { PW: 116, GAP: 30 } : n === 6 ? { PW: 126, GAP: 36 } : { PW: 140, GAP: 44 });
const PADX = 14;
const ARC0 = 28;
const ARCSTEP = 25;
const LABEL = 16;

function assignLevels(list) {
  const placed = [];
  list.sort((a, b) => Math.abs(a.to - a.from) - Math.abs(b.to - b.from));
  for (const e of list) {
    const lo = Math.min(e.from, e.to);
    const hi = Math.max(e.from, e.to);
    let lv = 1;
    for (const p of placed) if (p.lo < hi && p.hi > lo) lv = Math.max(lv, p.level + 1);
    Object.assign(e, { level: lv, lo, hi });
    placed.push(e);
  }
  return placed.reduce((m, e) => Math.max(m, e.level), 0);
}

function attachments(list, n, cx, PW) {
  const at = new Map();
  for (let i = 0; i < n; i++) {
    const items = [];
    for (const e of list) {
      if (e.from === i) items.push({ e, end: 'from', other: e.to });
      if (e.to === i) items.push({ e, end: 'to', other: e.from });
    }
    // outer (longer) arcs attach nearer the plate centre so nested arcs never cross
    const left = items.filter((x) => x.other < i).sort((a, b) => (i - a.other) - (i - b.other));
    const right = items.filter((x) => x.other > i).sort((a, b) => (b.other - i) - (a.other - i));
    const place = (group, x0, x1) => group.forEach((it, k) => {
      const x = group.length === 1 ? (x0 + x1) / 2 : x0 + ((x1 - x0) * k) / (group.length - 1);
      at.set(`${it.e.key}:${it.end}`, Math.round(x * 10) / 10);
    });
    place(left, cx(i) - PW / 2 + 16, cx(i) - 10);
    place(right, cx(i) + 10, cx(i) + PW / 2 - 16);
  }
  return at;
}

function agentGlyph(agent, x, y) {
  if (agent === 'claude') return raw(`<circle class="dg-amark dg-amark-claude" cx="${x}" cy="${y}" r="3.6"/>`);
  if (agent === 'codex') return raw(`<rect class="dg-amark dg-amark-codex" x="${x - 3}" y="${y - 3}" width="6" height="6" rx="1" transform="rotate(45 ${x} ${y})"/>`);
  return raw(`<circle class="dg-amark dg-amark-none" cx="${x}" cy="${y}" r="3"/>`);
}

/** Full diagram. `key` keeps marker ids stable between renders. */
export function flowDiagram(flow, { run = null, key = 'flow' } = {}) {
  const { steps, edges, taken, last } = flowEdges(flow, run);
  if (!steps.length) return html`<div class="dg-empty">This flow has no steps yet.</div>`;
  const id = `dg-${String(key).replace(/[^\w-]/g, '_')}`;
  const n = steps.length;
  const { PW, GAP } = geometry(n);
  const pitch = PW + GAP;
  const cx = (i) => PADX + PW / 2 + i * pitch;

  const straight = [];
  const above = [];
  const below = [];
  const self = [];
  for (const e of edges) {
    if (e.from === e.to) self.push(e);
    else if (e.to === e.from + 1 && !e.labels.length) straight.push(e);
    else if (e.to > e.from) above.push(e);
    else below.push(e);
  }
  const maxUp = assignLevels(above);
  const maxDown = assignLevels(below);
  const arcH = (lv) => ARC0 + (lv - 1) * ARCSTEP;
  const padTop = maxUp ? arcH(maxUp) + LABEL : 14;
  const downLevels = Math.max(maxDown, self.length ? 1 : 0);
  const padBot = downLevels ? arcH(downLevels) + LABEL : 14;
  const W = PADX * 2 + n * PW + (n - 1) * GAP;
  const H = padTop + PH + padBot;
  const yTop = padTop;
  const yMid = padTop + PH / 2;
  const yBot = padTop + PH;
  const upAt = attachments(above, n, cx, PW);
  const downAt = attachments(below, n, cx, PW);

  const state = (e) => (last === e.key ? 'last' : taken.has(e.key) ? 'taken' : 'base');
  const edgeCls = (e) => cls('dg-edge', `dg-edge-${state(e)}`, e.kinds.has('exhausted') && 'dg-edge-exhaust', e.kinds.has('manual') && 'dg-edge-manual');
  const marker = (e) => `url(#${id}-${state(e)})`;
  const title = (e) => `${steps[e.from].label || steps[e.from].id} → ${steps[e.to].label || steps[e.to].id}${e.labels.length ? `: ${e.labels.join(', ')}` : ''}${e.notes?.length ? ` (${e.notes.join('; ')})` : ''}`;
  const maxChars = (e) => Math.max(9, Math.floor((Math.max(1, Math.abs(e.to - e.from)) * pitch + 24) / 6.4));

  const paths = [];
  const labels = [];
  for (const e of straight) {
    const x1 = cx(e.from) + PW / 2;
    const x2 = cx(e.to) - PW / 2;
    paths.push(html`<path class="${edgeCls(e)}" d="${`M${x1} ${yMid}H${x2 - 1.5}`}" marker-end="${marker(e)}"><title>${title(e)}</title></path>`);
  }
  for (const e of above) {
    const x1 = upAt.get(`${e.key}:from`);
    const x2 = upAt.get(`${e.key}:to`);
    const h = arcH(e.level);
    const k = h / 0.75;
    paths.push(html`<path class="${edgeCls(e)}" d="${`M${x1} ${yTop}C${x1} ${yTop - k} ${x2} ${yTop - k} ${x2} ${yTop - 1.5}`}" marker-end="${marker(e)}"><title>${title(e)}</title></path>`);
    if (e.labels.length) labels.push(html`<text class="${cls('dg-elabel', `dg-elabel-${state(e)}`)}" x="${(x1 + x2) / 2}" y="${yTop - h}">${F.clip(e.labels.join(' · '), maxChars(e))}<title>${title(e)}</title></text>`);
  }
  for (const e of below) {
    const x1 = downAt.get(`${e.key}:from`);
    const x2 = downAt.get(`${e.key}:to`);
    const h = arcH(e.level);
    const k = h / 0.75;
    paths.push(html`<path class="${edgeCls(e)}" d="${`M${x1} ${yBot}C${x1} ${yBot + k} ${x2} ${yBot + k} ${x2} ${yBot + 1.5}`}" marker-end="${marker(e)}"><title>${title(e)}</title></path>`);
    if (e.labels.length) labels.push(html`<text class="${cls('dg-elabel', `dg-elabel-${state(e)}`)}" x="${(x1 + x2) / 2}" y="${yBot + h}">${F.clip(e.labels.join(' · '), maxChars(e))}<title>${title(e)}</title></text>`);
  }
  for (const e of self) {
    const x1 = cx(e.from) + PW / 2 - 34;
    const x2 = cx(e.from) + PW / 2 - 14;
    const k = ARC0 / 0.75;
    paths.push(html`<path class="${edgeCls(e)}" d="${`M${x1} ${yBot}C${x1} ${yBot + k} ${x2} ${yBot + k} ${x2} ${yBot + 1.5}`}" marker-end="${marker(e)}"><title>${title(e)}</title></path>`);
    if (e.labels.length) labels.push(html`<text class="dg-elabel" x="${(x1 + x2) / 2}" y="${yBot + ARC0}">${F.clip(e.labels.join(' · '), 18)}</text>`);
  }

  const plates = steps.map((s, i) => {
    const x0 = cx(i) - PW / 2;
    const isCur = !!run && run.step === s.id;
    const { visits, label: countLabel, badge } = stepCounts(run, s);
    const bound = run?.bindings?.[s.role] ? sessionById(run.bindings[s.role]) : null;
    const roleText = s.human ? 'You' : run?.checkActivity?.step === s.id ? 'Hub tests' : bound ? F.sessionTitle(bound) : roleLabel(flow, s.role);
    const checks = F.arr(s.checks);
    const failed = s.terminal && s.outcome === 'failed';
    const foot = run?.checkActivity?.step === s.id ? 'Testing' : s.human ? 'optional review pause' : checks.length ? `checks: ${checks.join(', ')}` : s.terminal ? (failed ? 'end · fails the run' : 'end of the run') : '';
    const live = isCur && run?.status === 'running';
    return html`<g class="${cls('dg-step', isCur && 'is-cur', live && 'is-live', visits > 0 && 'is-visited', s.terminal && 'is-term', failed && 'is-fail', bound && `ag-${F.agentKey(bound.agent)}`)}" transform="${`translate(${x0} ${yTop})`}">
      <title>${s.label || s.id} (step "${s.id}", role ${roleLabel(flow, s.role)}${bound ? `: ${F.sessionTitle(bound)}` : ''})${s.terminal ? ', ends the run' : ''}${visits ? `, ${countLabel}` : ''}</title>
      ${live ? raw(`<rect class="dg-ping" x="-4" y="-4" width="${PW + 8}" height="${PH + 8}" rx="13"/>`) : ''}
      <rect class="dg-plate" width="${PW}" height="${PH}" rx="10"/>
      ${s.terminal ? raw(`<rect class="dg-cap" x="${PW - 7}" y="10" width="3" height="${PH - 20}" rx="1.5"/>`) : ''}
      <text class="dg-label" x="12" y="21">${F.clip(s.label || s.id, Math.floor((PW - (visits ? s.retry ? 76 : 40 : 22)) / 7.6))}</text>
      ${visits ? html`<text class="dg-visits" aria-label="${countLabel}" x="${PW - (s.terminal ? 13 : 10)}" y="21">${badge}</text>` : ''}
      ${agentGlyph(bound?.agent, 15.5, 35)}
      <text class="dg-role" x="24" y="38.5">${F.clip(roleText, Math.floor((PW - 30) / 6.4))}</text>
      ${foot ? html`<text class="dg-foot" x="12" y="50">${F.clip(foot, Math.floor((PW - 18) / 5.3))}</text>` : ''}
    </g>`;
  });

  const aria = `${flow?.name || 'Flow'}: ${steps.map((s) => s.label || s.id).join(', ')}${run ? `. Current step: ${steps.find((s) => s.id === run.step)?.label || run.step || 'none'}` : ''}`;
  const mk = (name) => raw(`<marker id="${id}-${name}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path class="dg-arrow dg-arrow-${name}" d="M0 1.2L10 5L0 8.8z"/></marker>`);
  return html`<div class="dg-wrap"><svg class="dg" viewBox="${`0 0 ${W} ${H}`}" width="${W}" height="${H}" style="${`--dg-w:${W}px`}" role="img" aria-label="${aria}">
    <defs>${mk('base')}${mk('taken')}${mk('last')}</defs>
    <g class="dg-edges">${paths}</g>
    <g class="dg-steps">${plates}</g>
    <g class="dg-labels">${labels}</g>
  </svg></div>`;
}

/** Text version of the same graph (for screen readers and for reading exact route rules). */
export function routesText(flow) {
  const { steps, edges } = flowEdges(flow);
  return html`<ol class="routes-text">${steps.map((s, i) => {
    const out = edges.filter((e) => e.from === i);
    return html`<li><span class="rt-step">${s.label || s.id}</span> <span class="rt-role">${roleLabel(flow, s.role)}</span>${s.terminal ? html` <span class="chip ${s.outcome === 'failed' ? 'chip-attn' : 'chip-state'}">${s.outcome === 'failed' ? 'ends · failed' : 'ends the run'}</span>` : ''}${F.arr(s.checks).length ? html` <span class="rt-checks">checks: ${F.arr(s.checks).join(', ')}</span>` : ''}
      ${out.length ? html`<ul>${out.map((e) => html`<li>→ ${steps[e.to].label || steps[e.to].id}${e.labels.length ? html` <span class="rt-when">when ${e.labels.join(' / ')}</span>` : ''}</li>`)}</ul>` : ''}</li>`;
  })}</ol>`;
}

/** Compact one-line strip. Segments are solid where a route links neighbours, dotted otherwise. */
export function pipelineStrip(flow, run = null) {
  const { steps, edges } = flowEdges(flow, run);
  if (!steps.length) return '';
  const linked = new Set(edges.map((e) => `${Math.min(e.from, e.to)}-${Math.max(e.from, e.to)}`));
  return html`<ol class="strip" aria-label="${`Steps: ${steps.map((s) => s.label || s.id).join(', ')}`}">${steps.map((s, i) => {
    const { visits, label: countLabel, badge } = stepCounts(run, s);
    const cur = !!run && run.step === s.id;
    const bound = run?.bindings?.[s.role] ? sessionById(run.bindings[s.role]) : null;
    const join = i === 0 ? '' : linked.has(`${i - 1}-${i}`) ? 'j-link' : 'j-gap';
    return html`<li class="${cls('stn', join, cur && 'is-cur', cur && run?.status === 'running' && 'is-live', visits > 0 && 'is-visited', s.terminal && 'is-term', s.terminal && s.outcome === 'failed' && 'is-fail', bound && `ag-${F.agentKey(bound.agent)}`)}" title="${`${s.label || s.id}${bound ? ` · ${F.sessionTitle(bound)}` : ''}${visits ? ` · ${countLabel}` : ''}`}"><span class="stn-dot"></span><span class="stn-label">${s.label || s.id}${visits > 1 || (visits && s.retry) ? html`<span class="stn-visits" aria-label="${countLabel}">${badge}</span>` : ''}</span></li>`;
  })}</ol>`;
}
