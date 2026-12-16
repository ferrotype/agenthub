/** Command palette (Cmd/Ctrl-K): jump to views, sessions, runs, flows, repos, or run an action. */
import { html, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { st, invalidate, flowForRun, runTitle } from '../lib/store.js';
import { enc } from '../lib/api.js';
import { visibleViews } from './nav.js';
import { agentMark, lamp } from './components.js';
import { runTask, runRepo } from './runs.js';

let actionRunner = null;
/** app.js hands in a function that runs a named action (same registry as data-act). */
export function setPaletteRunner(fn) { actionRunner = fn; }

export function openPalette(q = '') {
  st.ui.palette = { q, idx: 0, prevFocus: document.activeElement instanceof HTMLElement ? document.activeElement : null };
  st.ui.focus = '.pal-input';
  invalidate();
}

export function closePalette({ restore = true } = {}) {
  const prev = st.ui.palette?.prevFocus;
  st.ui.palette = null;
  invalidate();
  if (restore && prev && document.contains(prev)) setTimeout(() => { try { prev.focus({ preventScroll: true }); } catch { /* gone */ } }, 60);
}

function allItems() {
  const out = [];
  visibleViews(st.hub.features).forEach((v, i) => out.push({ key: `v:${v.id}`, group: 'Views', title: v.label, sub: v.desc, ic: v.icon, kbd: String(i + 1), href: v.href }));
  const dark = (st.ui.theme || (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')) === 'dark';
  out.push(
    { key: 'a:spawn', group: 'Actions', title: 'Spawn an agent…', sub: 'claude -p, claude --bg or codex exec', ic: 'terminal', act: 'open-spawn' },
    { key: 'a:send', group: 'Actions', title: 'Send to a session…', sub: 'Any live session, either agent', ic: 'send', act: 'open-send-to' },
    { key: 'a:run', group: 'Actions', title: 'Start a run…', sub: 'Pick a flow, give it a task, choose who plays each role', ic: 'play', act: 'open-start-run' },
    { key: 'a:flow', group: 'Actions', title: 'New flow…', sub: 'Write a flow definition in JSON', ic: 'code', act: 'flow-new' },
    { key: 'a:repo', group: 'Actions', title: 'Add a repo…', sub: 'Watch another git checkout', ic: 'repos', act: 'repo-add' },
    { key: 'a:digest', group: 'Actions', title: 'Refresh the digest', sub: 'Ask the hub’s LLM for a new cross-session digest', ic: 'refresh', act: 'digest-refresh' },
    { key: 'a:rail', group: 'Actions', title: 'Collapse or expand the sidebar', sub: 'Saved in this browser', ic: 'sidebar', act: 'rail-toggle', kbd: '[' },
    { key: 'a:theme', group: 'Actions', title: dark ? 'Switch to light theme' : 'Switch to dark theme', sub: 'Saved in this browser', ic: dark ? 'sun' : 'moon', act: 'toggle-theme' },
  );
  for (const s of F.sortSessions(st.sessions)) {
    const k = F.statusKey(s);
    out.push({ key: `s:${s.id}`, group: 'Sessions', title: F.sessionTitle(s), sub: [F.agentLabel(s.agent), F.STATUS[k].label.toLowerCase(), s.project, s.branch].filter(Boolean).join(' · '), agent: s.agent, lamp: k, href: `#/conversations/${enc(s.id)}`, live: k !== 'ended' });
  }
  for (const r of st.runs) {
    const flow = flowForRun(r);
    const step = F.arr(flow?.steps).find((x) => x.id === r.step);
    const task = runTask(r); const repo = runRepo(r);
    out.push({ key: `r:${r.id}`, group: 'Runs', title: runTitle(r), sub: [flow?.name || r.flowId, r.id, r.status, step ? `at ${step.label || step.id}` : '', repo?.name, task ? F.clip(task, 70) : ''].filter(Boolean).join(' · '), ic: 'runs', href: `#/runs/${enc(r.id)}`, live: r.status === 'running' || r.status === 'starting' });
  }
  for (const f of st.flows) out.push({ key: `f:${f.id}`, group: 'Flows', title: f.name || f.id, sub: `${f.id}${f.builtin ? ' · built-in' : ''}`, ic: 'flows', href: `#/flows/${enc(f.id)}` });
  for (const r of st.repos) out.push({ key: `p:${r.root}`, group: 'Repos', title: r.name || F.basename(r.root), sub: F.shortPath(r.root), ic: 'repos', href: '#/repos' });
  return out;
}

export function paletteItems() {
  const q = (st.ui.palette?.q || '').trim();
  const all = allItems();
  if (!q) {
    const sessions = all.filter((i) => i.group === 'Sessions' && i.live).slice(0, 6);
    const runs = all.filter((i) => i.group === 'Runs' && i.live).slice(0, 3);
    return [...all.filter((i) => i.group === 'Views' || i.group === 'Actions'), ...sessions, ...runs];
  }
  // Every word typed has to be in the item's text. Letters in order ("imprev" finds Implement → review)
  // also match a title, but only from five letters on: "rate" would otherwise find every title that
  // happens to hold r, a, t and e somewhere.
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const loose = q.replace(/\s+/g, '').length >= 5;
  return all
    .map((i) => {
      const hay = `${i.title} ${i.sub || ''} ${i.group}`;
      const a = loose || i.title.toLowerCase().includes(q.toLowerCase()) ? F.fuzzy(q, i.title) : null;
      const b = words.every((w) => hay.toLowerCase().includes(w)) ? F.fuzzy(q, hay) ?? 300 : null;
      const score = Math.max(a == null ? -Infinity : a + 50, b == null ? -Infinity : b);
      return { i, score: score === -Infinity ? null : score + (i.live ? 5 : 0) };
    })
    .filter((x) => x.score != null)
    .sort((x, y) => y.score - x.score)
    .slice(0, 40)
    .map((x) => x.i);
}

export function runPaletteItem(idx) {
  const items = paletteItems();
  const item = items[Math.max(0, Math.min(idx, items.length - 1))];
  if (!item) return;
  closePalette({ restore: !item.href });
  if (item.href) location.hash = item.href;
  else if (item.act && actionRunner) setTimeout(() => actionRunner(item.act), 0);
}

export function movePalette(delta) {
  const p = st.ui.palette;
  if (!p) return;
  const n = paletteItems().length;
  if (!n) return;
  p.idx = (p.idx + delta + n) % n;
  invalidate();
}

export function renderPalette() {
  const p = st.ui.palette;
  if (!p) return '';
  const items = paletteItems();
  const idx = Math.max(0, Math.min(p.idx, items.length - 1));
  const searching = !!p.q.trim();
  let lastGroup = null;
  const rows = items.map((it, i) => {
    const head = !searching && it.group !== lastGroup ? html`<li class="pal-group" role="presentation">${it.group}</li>` : '';
    lastGroup = it.group;
    return html`${head}<li id="${`pal-${i}`}" class="${cls('pal-item', i === idx && 'is-on')}" role="option" aria-selected="${i === idx ? 'true' : 'false'}" data-act="palette-run" data-i="${i}">
      <span class="pal-ic">${it.agent ? agentMark(it.agent) : icon(it.ic || 'chevR', 16)}</span>
      <span class="pal-text"><span class="pal-title">${it.title}</span>${it.sub ? html`<span class="pal-sub">${it.sub}</span>` : ''}</span>
      ${it.lamp ? lamp(it.lamp) : ''}
      ${searching ? html`<span class="pal-tag">${it.group}</span>` : ''}
      ${it.kbd ? html`<kbd>${it.kbd}</kbd>` : ''}
    </li>`;
  });
  return html`<div class="overlay overlay-top" data-act="palette-backdrop">
    <div class="palette" role="dialog" aria-modal="true" aria-label="Jump to">
      <div class="pal-input-wrap">${icon('search', 18)}<input class="pal-input" type="text" role="combobox" aria-expanded="true" aria-controls="pal-list" aria-activedescendant="${items.length ? `pal-${idx}` : ''}" aria-autocomplete="list" placeholder="Jump to a session, run, flow, view or action" data-bind="ui.palette.q" data-rerender data-palette-input value="${p.q}" autocomplete="off" spellcheck="false"><kbd>esc</kbd></div>
      <ul class="pal-list" id="pal-list" role="listbox" aria-label="Results">${items.length ? rows : html`<li class="pal-empty">Nothing matches “${p.q}”.</li>`}</ul>
      <p class="pal-foot"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> open</span><span><kbd>1</kbd>–<kbd>${visibleViews(st.hub.features).length}</kbd> views, <kbd>[</kbd> sidebar, outside text fields</span></p>
    </div>
  </div>`;
}

export const paletteActions = {
  'open-palette': () => openPalette(),
  'palette-backdrop': (el, ev) => { if (ev.target === el) closePalette(); },
  'palette-run': (el) => runPaletteItem(Number(el.dataset.i) || 0),
};
