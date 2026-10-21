/** Sessions: every session in one sortable, filterable table. */
import { html, cls } from '../lib/html.js';
import * as F from '../lib/format.js';
import { st, invalidate, savePref } from '../lib/store.js';
import { icon } from '../lib/icons.js';
import { agentBadge, statusPill, whereLine, runBadge, timeAgo, empty, btn, unreadBadge } from './components.js';

export function filteredSessions() {
  const f = st.ui.sessions;
  const q = f.q.trim().toLowerCase();
  let list = st.sessions.filter((s) => {
    if (!f.showEnded && s.status === 'ended' && f.status !== 'ended') return false;
    if (f.agent !== 'all' && s.agent !== f.agent) return false;
    if (f.status !== 'all' && F.statusKey(s) !== f.status) return false;
    if (f.project !== 'all' && (s.project || '') !== f.project) return false;
    if (q) {
      const hay = [s.name, s.project, s.branch, s.cwd, s.id, s.model, s.summary?.headline, s.lastMessage?.preview].filter(Boolean).join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  const dir = f.sort === 'asc' ? 1 : -1;
  list = list.sort((a, b) => dir * ((F.toMs(a.lastEventAt) || 0) - (F.toMs(b.lastEventAt) || 0)));
  return list;
}

function row(s) {
  const k = F.statusKey(s);
  const sum = s.summary && typeof s.summary === 'object' ? s.summary : null;
  return html`<tr class="${cls('srow', `st-${k}`)}" data-key="${s.id}" data-act="open-session" data-id="${s.id}" tabindex="0" aria-label="${`Open ${F.sessionTitle(s)}`}">
    <td class="col-agent">${agentBadge(s.agent)}</td>
    <td class="col-name"><div class="srow-name">${F.sessionTitle(s)}${unreadBadge(s.id)}</div><div class="srow-sub">${sum?.headline || F.plain(s.lastMessage?.preview)}</div></td>
    <td class="col-where">${whereLine(s)}</td>
    <td class="col-status">${statusPill(s)}</td>
    <td class="col-run">${runBadge(s, { link: false }) || html`<span class="dim">—</span>`}</td>
    <td class="col-act num"><span title="Turns">${F.num(s.turns ?? 0)}</span><span class="dim"> / </span><span title="Tool calls">${F.num(s.toolCalls ?? 0)}</span></td>
    <td class="col-last"><div>${timeAgo(s.lastEventAt)}</div><div class="srow-sub mono">${s.lastEvent || ''}</div></td>
  </tr>`;
}

export function renderSessions() {
  const f = st.ui.sessions;
  const projects = [...new Set(st.sessions.map((s) => s.project).filter(Boolean))].sort();
  const list = filteredSessions();
  const total = st.sessions.length;
  const endedHidden = !f.showEnded ? st.sessions.filter((s) => s.status === 'ended').length : 0;
  const seg = (v, label) => html`<button type="button" class="${cls('seg-btn', f.agent === v && 'is-on')}" data-act="sessions-agent" data-v="${v}" aria-pressed="${f.agent === v ? 'true' : 'false'}">${v !== 'all' ? html`<span class="${`amark amark-${v}`}" aria-hidden="true"></span>` : ''}${label}</button>`;
  return html`<div class="view-pad sessions">
    <div class="toolbar" role="search">
      <div class="seg" role="group" aria-label="Agent">${seg('all', 'All agents')}${seg('claude', 'Claude')}${seg('codex', 'Codex')}</div>
      <label class="inline-field"><span>Status</span><select class="input input-sm" data-bind="ui.sessions.status" data-rerender data-persist="sessions">
        ${[['all', 'Any'], ['attention', 'Needs you'], ['working', 'Working'], ['waiting', 'Waiting for partner'], ['idle', 'Idle'], ['ended', 'Ended']].map(([v, l]) => html`<option value="${v}"${f.status === v ? html` selected` : ''}>${l}</option>`)}
      </select></label>
      <label class="inline-field"><span>Project</span><select class="input input-sm" data-bind="ui.sessions.project" data-rerender data-persist="sessions">
        <option value="all"${f.project === 'all' ? html` selected` : ''}>Any</option>
        ${projects.map((p) => html`<option value="${p}"${f.project === p ? html` selected` : ''}>${p}</option>`)}
      </select></label>
      <label class="check"><input type="checkbox" data-bind="ui.sessions.showEnded" data-rerender data-persist="sessions"${f.showEnded ? html` checked` : ''}><span>Show ended</span></label>
      <span class="grow"></span>
      <label class="search-field">${icon('search', 14)}<input class="input input-sm" type="search" placeholder="Filter by name, branch, folder, id" aria-label="Filter sessions" data-bind="ui.sessions.q" data-rerender data-search value="${f.q}"></label>
    </div>
    <p class="table-caption">${list.length === total ? F.plural(total, 'session') : `${list.length} of ${F.plural(total, 'session')}`}${endedHidden ? ` · ${endedHidden} ended hidden` : ''}</p>
    ${list.length ? html`<div class="table-wrap"><table class="table sessions-table">
      <thead><tr>
        <th class="col-agent" scope="col">Agent</th>
        <th class="col-name" scope="col">Session</th>
        <th class="col-where" scope="col">Where</th>
        <th class="col-status" scope="col">Status</th>
        <th class="col-run" scope="col">Run</th>
        <th class="col-act num" scope="col"><span title="Turns / tool calls">Turns / tools</span></th>
        <th class="col-last" scope="col" aria-sort="${f.sort === 'asc' ? 'ascending' : 'descending'}"><button type="button" class="th-sort" data-act="sessions-sort">Last event ${icon(f.sort === 'asc' ? 'chevU' : 'chevD', 14)}</button></th>
      </tr></thead>
      <tbody>${list.map(row)}</tbody>
    </table></div>` : st.booted
      ? empty(total ? 'No session matches these filters.' : 'No sessions yet.', total ? 'Clear the filters or include ended sessions.' : 'Start Claude Code or Codex with the hooks installed, or spawn an agent.', total ? btn('Clear filters', { act: 'sessions-clear' }) : btn('Spawn an agent', { act: 'open-spawn', ic: 'terminal', variant: 'primary' }))
      : html`<div class="skel-table">${[0, 1, 2, 3].map(() => html`<span class="skel-line"></span>`)}</div>`}
  </div>`;
}

function persist() {
  const f = st.ui.sessions;
  savePref('sessionsFilter', { agent: f.agent, status: f.status, project: f.project, showEnded: f.showEnded, sort: f.sort });
}

export const sessionsActions = {
  'sessions-agent': (el) => { st.ui.sessions.agent = el.dataset.v; persist(); invalidate(); },
  'sessions-sort': () => { st.ui.sessions.sort = st.ui.sessions.sort === 'asc' ? 'desc' : 'asc'; persist(); invalidate(); },
  'sessions-clear': () => { Object.assign(st.ui.sessions, { agent: 'all', status: 'all', project: 'all', showEnded: true, q: '' }); persist(); invalidate(); },
};

export { persist as persistSessionFilters };
