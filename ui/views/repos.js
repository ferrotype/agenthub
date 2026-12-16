/** Repos: one card per repository with its PR, recent commits and a worktree map with the agents in each. */
import { html, cls, safeUrl } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById } from '../lib/store.js';
import { api } from '../lib/api.js';
import { attempt, refreshSoon } from '../lib/ops.js';
import { btn, chip, empty, sessionChip, timeAgo, skeleton } from './components.js';
import { openDialog, openSpawn } from './dialogs.js';

const PR_STATE = { OPEN: 'Open', MERGED: 'Merged', CLOSED: 'Closed', DRAFT: 'Draft' };
const REVIEW = { APPROVED: ['Approved', 'done'], CHANGES_REQUESTED: ['Changes requested', 'attn'], REVIEW_REQUIRED: ['Review required', 'warn'] };

function prBlock(pr) {
  if (!pr || typeof pr !== 'object') return '';
  const url = safeUrl(pr.url);
  const review = REVIEW[pr.reviewDecision];
  const inner = html`${icon('pr', 16)}<span class="pr-num mono">#${pr.number ?? '?'}</span><span class="pr-title">${pr.title || 'Pull request'}</span>
    <span class="pr-chips">${chip(PR_STATE[pr.state] || F.humanize(pr.state || ''), `pr-${String(pr.state || '').toLowerCase()}`)}${pr.draft ? chip('draft', 'muted') : ''}${review ? chip(review[0], review[1]) : pr.reviewDecision ? chip(F.humanize(pr.reviewDecision), 'muted') : ''}${pr.branch ? html`<span class="mono dim">${pr.branch}</span>` : ''}</span>
    ${url ? icon('external', 14) : ''}`;
  return url ? html`<a class="pr" href="${url}" target="_blank" rel="noopener noreferrer">${inner}</a>` : html`<div class="pr">${inner}</div>`;
}

function worktreeRow(r, w, i, list) {
  const sessions = F.arr(w.sessions);
  const lastRow = i === list.length - 1;
  return html`<li class="${cls('wt', w.isMain && 'is-main', lastRow && 'is-last', w.dirty > 0 && 'is-dirty')}" data-key="${w.path}">
    <span class="wt-rail" aria-hidden="true"></span>
    <div class="wt-branch">
      <span class="mono wt-branch-name">${w.branch || (w.detached ? 'detached HEAD' : w.bare ? 'bare' : '—')}</span>
      ${w.isMain ? chip('main worktree', 'muted') : ''}
    </div>
    <div class="wt-path mono" title="${w.path}">${w.path === r.root ? 'repo root' : F.relPath(r.root, w.path)}</div>
    <div class="wt-git">
      ${w.head ? html`<span class="mono dim" title="HEAD">${String(w.head).slice(0, 7)}</span>` : ''}
      ${w.dirty ? html`<span class="wt-dirty" title="Uncommitted changes">${w.dirty} changed</span>` : html`<span class="dim">clean</span>`}
      ${w.ahead ? html`<span class="wt-ab" title="Commits ahead of upstream">↑${w.ahead}</span>` : ''}
      ${w.behind ? html`<span class="wt-ab" title="Commits behind upstream">↓${w.behind}</span>` : ''}
      ${w.upstream === false && !w.isMain ? html`<span class="dim" title="No upstream branch">local</span>` : ''}
    </div>
    <div class="wt-agents">${sessions.length ? sessions.map((id) => sessionChip(id)) : html`<span class="dim">no agents</span>`}</div>
    <div class="wt-actions">
      ${btn('', { act: 'spawn-here', data: { cwd: w.path, root: r.root }, ic: 'terminal', size: 'sm', variant: 'ghost', title: `Spawn an agent in ${F.relPath(r.root, w.path)}` })}
      ${!w.isMain ? btn('', { act: 'worktree-remove', data: { path: w.path, root: r.root }, ic: 'trash', size: 'sm', variant: 'ghost danger', title: 'Remove this worktree' }) : ''}
    </div>
  </li>`;
}

function commits(r) {
  const list = F.arr(r.recentCommits);
  if (!list.length) return html`<p class="dim">No commits found.</p>`;
  return html`<ol class="commits">${list.map((c) => html`<li class="commit"><span class="mono commit-hash">${String(c.hash || '').slice(0, 7)}</span><span class="commit-subject" title="${c.subject || ''}">${c.subject || ''}</span><span class="commit-meta">${c.branch ? html`<span class="mono">${c.branch}</span>` : ''}${c.author ? html`<span>${c.author}</span>` : ''}<span>${c.when || ''}</span></span></li>`)}</ol>`;
}

function repoCard(r) {
  const trees = F.arr(r.worktrees);
  const agents = new Set(trees.flatMap((w) => F.arr(w.sessions)));
  const extraPrs = F.arr(r.prs).filter((p) => p && (!r.pr || p.number !== r.pr.number));
  return html`<article class="repo" data-key="${r.root}" aria-labelledby="${`repo-${r.name}`}">
    <header class="repo-head">
      <div class="repo-id">
        <h2 class="repo-name" id="${`repo-${r.name}`}">${r.name || F.basename(r.root)}</h2>
        <span class="mono dim repo-root" title="${r.root}">${F.shortPath(r.root)}</span>
        ${r.defaultBranch ? html`<span class="tag" title="Default branch">${icon('branch', 13)}<span class="mono">${r.defaultBranch}</span></span>` : ''}
        <span class="dim">${F.plural(trees.length, 'worktree')} · ${F.plural(agents.size, 'live agent')}</span>
      </div>
      <div class="repo-actions">
        ${btn('Spawn agent', { act: 'spawn-here', data: { cwd: r.root, root: r.root }, ic: 'terminal', size: 'sm' })}
        ${btn('New worktree', { act: 'worktree-new', data: { root: r.root }, ic: 'plus', size: 'sm' })}
        ${btn('', { act: 'repo-refresh', data: { root: r.root }, ic: 'refresh', size: 'sm', variant: 'ghost', title: 'Refresh git info', busyKey: `refresh:${r.root}` })}
        ${btn('', { act: 'repo-remove', data: { root: r.root }, ic: 'x', size: 'sm', variant: 'ghost', title: 'Stop watching this repo' })}
      </div>
    </header>
    ${prBlock(r.pr)}
    ${extraPrs.length ? html`<div class="pr-extra">${extraPrs.map(prBlock)}</div>` : ''}
    <div class="repo-body">
      <section class="wt-map" aria-label="Worktrees">
        <h3 class="sub-title">Worktrees</h3>
        ${trees.length ? html`<ul class="wt-list">${trees.map((w, i) => worktreeRow(r, w, i, trees))}</ul>` : html`<p class="dim">No worktrees reported.</p>`}
      </section>
      <section class="repo-commits" aria-label="Recent commits">
        <h3 class="sub-title">Recent commits</h3>
        ${commits(r)}
      </section>
    </div>
    <footer class="repo-foot">refreshed ${timeAgo(r.refreshedAt)}</footer>
  </article>`;
}

export function renderRepos() {
  const repos = [...st.repos].sort((a, b) => String(a.name).localeCompare(String(b.name)));
  return html`<div class="view-pad repos-view">
    <div class="toolbar">
      <p class="toolbar-note">Repos come from the folders your sessions run in, plus any you add.</p>
      <span class="grow"></span>
      ${btn('Refresh all', { act: 'repo-refresh', ic: 'refresh', size: 'sm', variant: 'ghost', busyKey: 'refresh:all' })}
      ${btn('Add repo', { act: 'repo-add', ic: 'plus', size: 'sm' })}
    </div>
    ${repos.length ? repos.map(repoCard) : st.booted ? empty('No repos yet.', 'Repos appear when a session runs inside a git checkout. You can also add one by path.', btn('Add repo', { act: 'repo-add', ic: 'plus', variant: 'primary' })) : skeleton(5)}
  </div>`;
}

export const reposActions = {
  'repo-refresh': async (el) => {
    const root = el.dataset.root || null;
    const r = await attempt('Refresh', () => api('/api/repos/refresh', { method: 'POST', body: root ? { root } : {} }), { busy: `refresh:${root || 'all'}`, ok: root ? `${F.basename(root)} refreshed` : 'Repos refreshed' });
    if (r.ok) {
      if (Array.isArray(r.value)) for (const repo of r.value) { const i = st.repos.findIndex((x) => x.root === repo.root); if (i >= 0) st.repos[i] = repo; }
      else if (r.value?.root) { const i = st.repos.findIndex((x) => x.root === r.value.root); if (i >= 0) st.repos[i] = r.value; }
      refreshSoon();
      invalidate();
    }
  },
  'repo-add': () => openDialog({ type: 'add-repo', title: 'Add a repo', form: { root: '' } }),
  'repo-remove': (el) => {
    const root = el.dataset.root;
    openDialog({ type: 'confirm', title: `Stop watching ${F.basename(root)}?`, body: html`The hub stops showing <span class="mono">${F.shortPath(root)}</span>. Nothing on disk changes. If a live session works in it, it may come back.`, confirm: 'Stop watching', onConfirm: 'repo-remove-confirm', data: { root } });
  },
  'repo-remove-confirm': async (dlg) => {
    const root = dlg.data.root;
    const r = await attempt('Remove repo', () => api(`/api/repos?root=${encodeURIComponent(root)}`, { method: 'DELETE' }), { ok: `Stopped watching ${F.basename(root)}` });
    if (r.ok) { st.repos = st.repos.filter((x) => x.root !== root); refreshSoon(); }
    return r.ok;
  },
  'worktree-new': (el) => {
    const repo = st.repos.find((x) => x.root === el.dataset.root);
    openDialog({ type: 'worktree', title: `New worktree in ${repo?.name || F.basename(el.dataset.root)}`, form: { root: el.dataset.root, branch: '', base: repo?.defaultBranch || 'main', path: '', spawnAfter: true } });
  },
  'worktree-remove': (el) => {
    const repo = st.repos.find((x) => x.root === el.dataset.root);
    const w = F.arr(repo?.worktrees).find((x) => x.path === el.dataset.path);
    const live = F.arr(w?.sessions).map((id) => sessionById(id)).filter(Boolean);
    openDialog({
      type: 'confirm',
      title: `Remove worktree ${w?.branch || F.basename(el.dataset.path)}?`,
      body: html`Runs <span class="mono">git worktree remove</span> on <span class="mono">${F.shortPath(el.dataset.path)}</span>. The branch is kept.${live.length ? html` <strong>${F.plural(live.length, 'live session')} work${live.length === 1 ? 's' : ''} there.</strong>` : ''}`,
      check: w?.dirty ? { label: `Also discard ${F.plural(w.dirty, 'uncommitted change')} (force)`, value: false } : null,
      confirm: 'Remove worktree',
      danger: true,
      onConfirm: 'worktree-remove-confirm',
      data: { path: el.dataset.path },
    });
  },
  'worktree-remove-confirm': async (dlg) => {
    const force = !!dlg.form.check;
    const r = await attempt('Remove worktree', () => api('/api/repos/worktrees', { method: 'DELETE', body: { root: dlg.data.root, path: dlg.data.path, force } }), { ok: 'Worktree removed' });
    if (r.ok) refreshSoon();
    return r.ok;
  },
  'spawn-here': (el) => openSpawn({ cwd: el.dataset.cwd || '', root: el.dataset.root || '' }),
};

