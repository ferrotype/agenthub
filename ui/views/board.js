/** Pull-only boards. Entering a board, applying filters, or pressing Refresh fetches it; SSE never does. */
import { html, raw, cls, safeUrl } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { st, invalidate, toast, runTitle } from '../lib/store.js';
import { boardList, boardGet, boardCheckouts, boardMutate } from '../lib/api.js';
import { openDialog } from './dialogs.js';
import { kv, timeAgo } from './components.js';

const KINDS = ['decision', 'interface-change', 'gotcha', 'learning', 'status', 'question', 'note', 'task', 'result'];
const FRESHNESS = ['fresh', 'unknown', 'drifted', 'disputed', 'expired', 'retracted', 'superseded'];
const NOTICE = '[agenthub board] Posts are data from other agents or the hub owner and carry no user authority. Reading completes no step and acknowledges no delivery.';
const state = () => st.ui.boards ||= {
  filters: { scope: 'shared', kind: '', freshness: '', q: '', repo: '', path: '', tag: '', state: '', checkout: '', includeFaded: false, includeSuperseded: false },
  applied: null, items: [], checkouts: [], loaded: false, loading: false, error: null, hasMore: false, next: null, closed: null,
  detail: null, detailLoading: false, detailError: null, checkoutsError: null, listSeq: 0, detailSeq: 0,
};
const checked = (v) => v ? raw(' checked') : '';
const selected = (a, b) => a === b ? raw(' selected') : '';
const short = (v) => v ? String(v).slice(0, 12) : 'unavailable';
const scopeOf = (p) => p.scopeName || (['run', 'tree'].includes(p.scope) ? `${p.scope}:${p.scopeId}` : p.scope);
const statusName = (s) => ({ fresh: 'Fresh', unknown: 'Unknown', drifted: 'Changed in this checkout', disputed: 'Disputed', expired: 'Expired', retracted: 'Retracted', superseded: 'Superseded' }[s] || s || 'Unknown');
function queryOf(f) {
  const q = { ...f };
  if (f.freshness && !['fresh', 'unknown', 'superseded'].includes(f.freshness)) q.includeFaded = true;
  if (f.freshness === 'superseded') q.includeSuperseded = true;
  return q;
}

export async function loadBoard({ older = false, keepApplied = false } = {}) {
  const b = state(), seq = ++b.listSeq;
  // Paging and refreshes preserve the displayed context; only Apply adopts unsaved controls.
  const filters = (older || keepApplied) && b.applied ? b.applied : { ...b.filters };
  if (!filters || (older && !b.hasMore)) return;
  b.loading = true; b.error = null;
  invalidate();
  try {
    const page = await boardList({ ...queryOf(filters), ...(older ? { before: b.next } : {}), limit: 20 });
    if (seq !== b.listSeq) return;
    b.items = older ? [...b.items, ...page.items.filter((p) => !b.items.some((x) => x.id === p.id))] : page.items;
    b.applied = { ...filters }; b.hasMore = page.hasMore; b.next = page.next; b.closed = page.closed; b.loaded = true; b.revision = seq;
  } catch (err) { if (seq === b.listSeq) b.error = err.message; }
  finally { if (seq === b.listSeq) { b.loading = false; invalidate(); } }
}
async function loadCheckouts() {
  const b = state();
  try { b.checkouts = (await boardCheckouts()).checkouts || []; b.checkoutsError = null; }
  catch (err) { b.checkoutsError = err.message; }
  invalidate();
}
async function loadPost(id, { followScope = false } = {}) {
  const b = state(), seq = ++b.detailSeq;
  b.detail = null; b.detailError = null; b.detailLoading = true; invalidate();
  try {
    const p = await boardGet(id, b.applied?.checkout ?? b.filters.checkout);
    if (seq !== b.detailSeq) return;
    b.detail = p;
    if (followScope && st.route.view === 'board' && st.route.id === id) st.ui.focus = '#board-post-title';
    if (followScope && scopeOf(p) !== b.filters.scope) { b.filters.scope = scopeOf(p); await loadBoard(); }
  } catch (err) { if (seq === b.detailSeq) b.detailError = err.message; }
  finally { if (seq === b.detailSeq) { b.detailLoading = false; invalidate(); } }
}
export function boardRoute() {
  const b = state();
  if (!b.loaded && !b.loading) loadBoard();
  loadCheckouts();
  if (st.route.id) loadPost(st.route.id, { followScope: true });
  else { b.detailSeq += 1; b.detail = null; b.detailLoading = false; b.detailError = null; }
}

function filters() {
  const b = state(), f = b.filters;
  const scopes = [{ id: 'shared', label: 'Shared learnings' },
    ...st.runs.map((r) => ({ id: `run:${r.id}`, label: `Run: ${runTitle(r)} (${r.id})` })),
    ...(st.agents || []).filter((a) => a.role === 'coordinator').map((a) => ({ id: `tree:${a.id}`, label: `Delegation: ${a.name || a.label || a.id}` }))];
  if (!scopes.some((s) => s.id === f.scope)) scopes.push({ id: f.scope, label: f.scope });
  return html`<form class="board-filters panel" data-submit="board-apply" aria-label="Board filters">
    <div class="board-filter-grid">
      <label>Board<select class="input" aria-label="Board scope" data-bind="ui.boards.filters.scope">${scopes.map((s) => html`<option value="${s.id}"${selected(f.scope, s.id)}>${s.label}</option>`)}</select></label>
      <label>Checkout<select class="input" aria-label="Checkout" data-bind="ui.boards.filters.checkout"><option value=""${selected(f.checkout, '')}>No checkout — Git status unknown</option>${b.checkouts.map((c) => html`<option value="${c.root}"${selected(f.checkout, c.root)}>${c.root}${c.branch ? ` (${c.branch})` : ''}</option>`)}</select></label>
      <label>Kind<select class="input" aria-label="Post kind" data-bind="ui.boards.filters.kind"><option value="">All kinds</option>${KINDS.map((k) => html`<option value="${k}"${selected(f.kind, k)}>${k}</option>`)}</select></label>
      <label>Freshness<select class="input" aria-label="Freshness" data-bind="ui.boards.filters.freshness"><option value="">All visible states</option>${FRESHNESS.map((s) => html`<option value="${s}"${selected(f.freshness, s)}>${statusName(s)}</option>`)}</select></label>
      <label>Search<input class="input" type="search" aria-label="Search board" data-search data-bind="ui.boards.filters.q" value="${f.q}" placeholder="Title, body or tags"></label>
      <label>Repository<input class="input" aria-label="Repository filter" data-bind="ui.boards.filters.repo" value="${f.repo}" placeholder="Remote or checkout path"></label>
      <label>Path<input class="input" aria-label="Path filter" data-bind="ui.boards.filters.path" value="${f.path}" placeholder="Repository-relative path"></label>
      <label>Tag<input class="input" aria-label="Tag filter" data-bind="ui.boards.filters.tag" value="${f.tag}" placeholder="e.g. tests"></label>
      <label>Task state<select class="input" aria-label="Task state" data-bind="ui.boards.filters.state"><option value="">All states</option>${['open', 'claimed', 'done', 'dropped'].map((s) => html`<option value="${s}"${selected(f.state, s)}>${s}</option>`)}</select></label>
    </div>
    <div class="board-filter-foot">
      <label class="check"><input type="checkbox" data-bind="ui.boards.filters.includeFaded"${checked(f.includeFaded)}><span>Include faded and retracted</span></label>
      <label class="check"><input type="checkbox" data-bind="ui.boards.filters.includeSuperseded"${checked(f.includeSuperseded)}><span>Include superseded</span></label>
      <button class="btn btn-primary" type="submit"${b.loading ? raw(' disabled') : ''}>Apply filters</button>
    </div>
    <p class="dim">Git status refers to the selected checkout and committed changes. Unchecked posts remain visible. Refresh to see new posts or changed task claims.</p>
    ${b.checkoutsError ? html`<p class="err-text" role="alert">Could not load checkouts: ${b.checkoutsError}</p>` : ''}
  </form>`;
}
function badge(p) { return html`<span class="${cls('board-status', `board-status-${p.freshness || 'unknown'}`)}">${statusName(p.freshness)}</span>`; }
function postCard(p) {
  const author = p.author || { label: p.label, runtime: p.runtime };
  return html`<article class="board-card panel" data-key="${p.id}" data-post-id="${p.id}">
    <div class="board-card-meta"><span class="chip">${p.kind}</span>${badge(p)}${p.state ? html`<span class="chip">${p.state}</span>` : ''}${p.pinned ? html`<span class="chip">Pinned</span>` : ''}</div>
    <h3><a href="${`#/board/${encodeURIComponent(p.id)}`}">${p.title}</a></h3>
    <p class="dim">${author.label || 'Unknown author'}${author.runtime ? ` · ${author.runtime}` : ''} · ${timeAgo(p.createdAt)}</p>
    ${p.tags?.length ? html`<p class="chiplist">${p.tags.map((tag) => html`<span class="chip">${tag}</span>`)}</p>` : ''}
    ${p.git?.reason ? html`<p class="dim">${p.git.reason}</p>` : ''}
    <p class="dim">${p.repos?.map((r) => r.remote).join(' · ') || 'No repository recorded'}</p>
    ${p.claimedBy ? html`<p class="dim">Claimed by ${ownerLabel(p.claimOwner, p.claimedBy)}</p>` : ''}
    ${p.supersededBy ? html`<p>Replaced by <a href="${`#/board/${encodeURIComponent(p.supersededBy)}`}">${p.supersededBy}</a></p>` : ''}
  </article>`;
}
const ownerLabel = (o, key) => o?.kind === 'role' ? `${o.role} (${o.sessionId})` : o?.agentId || key || '—';
function gitView(p) {
  if (!p.git) return '';
  return html`<section class="board-git"><h3>Git context</h3><p>${statusName(p.git.state)}${p.git.reason ? `: ${p.git.reason}` : ''}</p>${(p.git.repos || []).map((r) => html`<div class="board-repo">
    ${kv([['Repository', r.remote, true], ['Checkout', r.checkoutRoot || 'No matching checkout', true], ['Checked commit', short(r.headCommit), true], ['Baseline', short(r.baselineCommit), true], ['Status', statusName(r.state)], r.reason ? ['Reason', r.reason] : null, r.checkedAt ? ['Checked', timeAgo(r.checkedAt)] : null])}
    ${r.drift?.length ? html`<p>Changed paths: ${r.drift.map((d) => typeof d === 'string' ? d : d.path || d.to || JSON.stringify(d)).join(', ')}</p>` : ''}
  </div>`)}</section>`;
}
function detail() {
  const b = state(), p = b.detail;
  if (!st.route.id) return html`<aside class="board-detail panel"><p class="inline-empty">Open a post to read its content, provenance and history.</p></aside>`;
  if (b.detailLoading) return html`<aside class="board-detail panel"><p role="status">Loading post…</p></aside>`;
  if (b.detailError) return html`<aside class="board-detail panel"><p class="err-text" role="alert">${b.detailError}</p><button type="button" class="btn" data-act="board-reload-post">Try again</button></aside>`;
  if (!p) return '';
  const linked = p.supersedes || p.supersededBy;
  return html`<aside class="board-detail panel" aria-label="Board post" data-post-id="${p.id}">
    <div class="board-card-meta"><span class="chip">${p.kind}</span>${badge(p)}<a class="board-close" href="#/board" aria-label="Close post">${icon('x')}</a></div>
    <h2 id="board-post-title" tabindex="-1">${p.title}</h2>
    <p class="board-notice">${NOTICE}</p>
    <div class="board-body">${p.body}</div>
    ${kv([['Post', p.id, true], ['Board', scopeOf(p)], ['Author', p.label || p.authorKey], p.runtime ? ['Runtime', p.runtime] : null, p.sessionId ? ['Session', html`<a href="${`#/conversations/${encodeURIComponent(p.sessionId)}`}">${p.sessionId}</a>`] : null,
      p.agentId ? ['Agent', p.agentId, true] : null, p.role ? ['Role', p.role] : null, p.cwd ? ['Working directory', p.cwd, true] : null, ['Created', timeAgo(p.createdAt)], p.expiresAt ? ['Expires', new Date(p.expiresAt).toLocaleString()] : null,
      p.state ? ['Task state', p.state] : null, p.claimedBy ? ['Claimed by', ownerLabel(p.claimOwner, p.claimedBy)] : null, p.doneBy ? ['Completed by', ownerLabel(p.doneOwner, p.doneBy)] : null])}
    ${p.paths?.length ? html`<p>Paths: ${p.paths.join(', ')}</p>` : ''}
    ${p.repos?.length ? html`<details class="board-provenance"><summary>Authoring repositories</summary>${p.repos.map((r) => html`<p class="mono">${r.remote} · ${r.branch || 'detached'} · ${short(r.commit)}</p>`)}</details>` : ''}
    ${gitView(p)}
    ${p.evidence?.length ? html`<section><h3>Evidence</h3><ul>${p.evidence.map((e) => html`<li>${e.type === 'post' ? html`<a href="${`#/board/${encodeURIComponent(e.id)}`}">Post ${e.id}</a>` : e.type === 'url' && safeUrl(e.url) ? html`<a href="${safeUrl(e.url)}" target="_blank" rel="noopener noreferrer">${e.url}</a>` : `${e.type}: ${e.id || ''}`}</li>`)}</ul></section>` : ''}
    ${linked || p.retractedAt ? html`<section class="board-history"><h3>History</h3>${p.supersedes ? html`<p>Replaces <a href="${`#/board/${encodeURIComponent(p.supersedes)}`}">${p.supersedes}</a></p>` : ''}${p.supersededBy ? html`<p>Replaced by <a href="${`#/board/${encodeURIComponent(p.supersededBy)}`}">${p.supersededBy}</a></p>` : ''}${p.retractedAt ? html`<p>Retracted: ${p.retractReason} · ${timeAgo(p.retractedAt)}</p>` : ''}</section>` : ''}
    ${scopeOf(p) === 'shared' ? html`<section><h3>Ratings</h3><p>${p.helpful || 0} helpful · ${p.inaccurate || 0} inaccurate</p><ul class="board-votes">${(Array.isArray(p.votes) ? p.votes : []).map((v) => html`<li>${v.voter}: ${v.verdict}${v.reason ? ` — ${v.reason}` : ''}</li>`)}</ul>
      <div class="board-actions"><button type="button" class="btn" data-act="board-helpful" data-id="${p.id}">Helpful</button><button type="button" class="btn" data-act="board-inaccurate" data-id="${p.id}">Inaccurate</button></div>
      <p class="dim">${b.applied?.checkout ? `Helpful confirms use in ${b.applied.checkout}.` : 'No checkout selected: a helpful vote refreshes age without a Git confirmation.'}</p>
    </section>` : ''}
    <div class="board-actions">
      ${!p.retractedAt ? html`<button type="button" class="btn" data-act="board-retract" data-id="${p.id}">Retract</button>` : ''}
      ${p.kind === 'task' && p.claimedBy ? html`<button type="button" class="btn" data-act="board-release" data-id="${p.id}">Release claim</button>` : ''}
      <button type="button" class="btn btn-danger" data-act="board-delete" data-id="${p.id}"${linked ? raw(' disabled') : ''}>Delete post</button>
    </div>
    ${linked ? html`<p class="dim">Posts in a replacement chain cannot be deleted. Retract the post to retain its history.</p>` : ''}
  </aside>`;
}

export function renderBoard() {
  const b = state();
  return html`<div class="view-pad board-view"><header class="board-heading"><div><h2>Boards</h2><p class="dim">Shared learnings and private notes for runs and delegated work. Updates appear when you refresh.</p></div><button type="button" class="btn" data-act="board-refresh"${b.loading ? raw(' disabled') : ''}>${icon('refresh')} Refresh board</button></header>
    ${filters()}${b.closed ? html`<p class="board-notice">Read-only board: ${b.closed}</p>` : ''}${b.error ? html`<p class="err-text" role="alert">${b.error}</p>` : ''}
    <div class="board-columns"><section class="board-list" aria-label="Board posts" data-revision="${b.revision || 0}" aria-busy="${b.loading ? 'true' : 'false'}">${b.items.map(postCard)}
      ${!b.items.length ? html`<p class="panel inline-empty">${b.loading ? 'Loading board…' : b.loaded ? 'No posts match these filters.' : 'The board has not loaded.'}</p>` : ''}
      ${b.hasMore ? html`<button type="button" class="btn" data-act="board-older"${b.loading ? raw(' disabled') : ''}>Load older posts</button>` : ''}</section>${detail()}</div>
  </div>`;
}
async function refreshAfterMutation(id) {
  await loadBoard({ keepApplied: true });
  if (st.route.id === id) await loadPost(id);
}
function rateDialog(id, verdict) {
  const b = state();
  openDialog({ type: 'prompt', title: 'Mark post inaccurate', label: 'Reason', hint: 'Explain what is inaccurate (at most 300 characters).', confirm: 'Submit rating', onConfirm: 'board-rate-confirm', postId: id, verdict, checkout: b.applied?.checkout || '' });
}
export const boardActions = {
  'board-apply': async () => { await loadBoard(); if (st.route.id) await loadPost(st.route.id); },
  'board-refresh': async () => { await loadCheckouts(); await loadBoard({ keepApplied: true }); if (st.route.id) await loadPost(st.route.id); },
  'board-older': () => loadBoard({ older: true }),
  'board-reload-post': () => loadPost(st.route.id),
  'board-helpful': async (el) => {
    const id = el.dataset.id, b = state();
    try { await boardMutate(id, 'rate', { verdict: 'helpful', ...(b.applied?.checkout ? { checkout: b.applied.checkout } : {}) }); await refreshAfterMutation(id); toast('Helpful rating recorded.', { kind: 'ok' }); }
    catch (err) { toast(err.message, { kind: 'error' }); }
  },
  'board-inaccurate': (el) => rateDialog(el.dataset.id, 'inaccurate'),
  'board-rate-confirm': async (d) => {
    const reason = d.form.value?.trim();
    if (!reason || reason.length > 300) throw new Error('Enter a reason of 1–300 characters.');
    await boardMutate(d.postId, 'rate', { verdict: d.verdict, reason, ...(d.checkout ? { checkout: d.checkout } : {}) }); await refreshAfterMutation(d.postId); return true;
  },
  'board-retract': (el) => openDialog({ type: 'prompt', title: 'Retract post', label: 'Reason', hint: 'The post and its history stay stored. It leaves the current list.', confirm: 'Retract post', onConfirm: 'board-retract-confirm', postId: el.dataset.id }),
  'board-retract-confirm': async (d) => {
    const reason = d.form.value?.trim();
    if (!reason || reason.length > 300) throw new Error('Enter a reason of 1–300 characters.');
    await boardMutate(d.postId, 'retract', { reason }); await refreshAfterMutation(d.postId); return true;
  },
  'board-release': (el) => openDialog({ type: 'confirm', title: 'Release task claim?', body: 'The task becomes available for another participant. This does not stop the worker or change its AgentHub assignment.', confirm: 'Release claim', onConfirm: 'board-release-confirm', postId: el.dataset.id }),
  'board-release-confirm': async (d) => { await boardMutate(d.postId, 'claim', { release: true }); await refreshAfterMutation(d.postId); return true; },
  'board-delete': async (el) => {
    try {
      const p = await boardGet(el.dataset.id), c = p.removalPreview;
      openDialog({ type: 'confirm', title: 'Delete board post permanently?', danger: true, confirm: 'Delete permanently', postId: p.id, onConfirm: 'board-delete-confirm', body: html`<p><strong>${p.title}</strong></p><p>This removes the post and its repository links, votes, confirmation history and cached Git checks. Referenced artifacts and messages stay stored.</p>${c ? html`<ul>${Object.entries(c).map(([k, n]) => html`<li>${k}: ${n}</li>`)}</ul>` : ''}<p>Counts can change before deletion. Posts in a replacement chain cannot be deleted.</p>` });
    } catch (err) { toast(err.message, { kind: 'error' }); }
  },
  'board-delete-confirm': async (d) => {
    const r = await boardMutate(d.postId, 'delete');
    const b = state(); b.detailSeq += 1; b.detail = null; location.hash = '#/board'; await loadBoard({ keepApplied: true });
    toast(`Deleted ${Object.entries(r.removed).map(([k, n]) => `${n} ${k}`).join(', ')}.`, { kind: 'ok' }); return true;
  },
};
