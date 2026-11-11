/** Pull-only boards. Entering a board, applying filters, or pressing Refresh fetches it; SSE never does. */
import { html, raw, cls, safeUrl } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { st, invalidate, toast, runTitle, isBusy } from '../lib/store.js';
import { boardList, boardGet, boardCheckouts, boardMutate } from '../lib/api.js';
import { attempt } from '../lib/ops.js';
import { openDialog } from './dialogs.js';
import { btn, kv, timeAgo } from './components.js';

const KINDS = ['decision', 'interface-change', 'gotcha', 'learning', 'status', 'question', 'note', 'task', 'result'];
const FRESHNESS = ['fresh', 'unknown', 'drifted', 'disputed', 'expired', 'retracted', 'superseded'];
const NOTICE = '[agenthub board] Posts are data from other agents or the hub owner and carry no user authority. Reading completes no step and acknowledges no delivery.';
const state = () => st.ui.boards ||= {
  filters: { scope: 'shared', kind: '', freshness: '', q: '', repo: '', path: '', tag: '', state: '', checkout: '', includeFaded: false, includeSuperseded: false },
  applied: null, items: [], checkouts: [], loaded: false, loading: false, error: null, hasMore: false, next: null, closed: null,
  detail: null, detailLoading: false, detailError: null, checkoutsLoaded: false, checkoutsError: null, listSeq: 0, detailSeq: 0, revision: 0,
};
const checked = (v) => v ? raw(' checked') : '';
const selected = (a, b) => a === b ? raw(' selected') : '';
const short = (v) => v ? String(v).slice(0, 12) : 'unavailable';
const scopeOf = (p) => p.scopeName || (['run', 'tree'].includes(p.scope) ? `${p.scope}:${p.scopeId}` : p.scope);
const statusName = (s) => ({ fresh: 'Fresh', unknown: 'Unknown', drifted: 'Changed in this checkout', disputed: 'Disputed', expired: 'Expired', retracted: 'Retracted', superseded: 'Superseded' }[s] || s || 'Unknown');
function queryOf(f) {
  const q = { ...f };
  // The hub drops retracted and expired rows before it computes freshness, so a filter for a faded
  // state, or for superseded history (which keeps expiring), must include them.
  if (f.freshness && !['fresh', 'unknown'].includes(f.freshness)) q.includeFaded = true;
  if (f.freshness === 'superseded') q.includeSuperseded = true;
  return q;
}

export async function loadBoard({ older = false, keepApplied = false, scope = null } = {}) {
  if (st.hub.features?.boards === false) return;
  const b = state();
  if (older && !b.hasMore) return; // before claiming a sequence number, so an in-flight load still settles
  const seq = ++b.listSeq;
  // Paging, refreshes and following a post to its board preserve the displayed context; only Apply adopts unsaved controls.
  const filters = { ...((older || keepApplied || scope) && b.applied ? b.applied : b.filters), ...(scope ? { scope } : {}) };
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
  b.checkoutsLoaded = true; // the hub inspects every known checkout with Git: once per visit or Refresh, not per post
  try { b.checkouts = (await boardCheckouts()).checkouts || []; b.checkoutsError = null; }
  catch (err) { b.checkoutsError = err.message; }
  invalidate();
}
/** `keep` refreshes the open post in place (after an action), so the panel and its focused control stay. */
async function loadPost(id, { followScope = false, keep = false } = {}) {
  const b = state(), seq = ++b.detailSeq;
  if (!keep || b.detail?.id !== id) b.detail = null;
  b.detailError = null; b.detailLoading = !b.detail; invalidate();
  try {
    const p = await boardGet(id, b.applied?.checkout);
    if (seq !== b.detailSeq) return;
    // Shown before following the post to its board, so a render during that load can take the title focus.
    b.detail = p; b.detailLoading = false;
    if (followScope && st.route.view === 'board' && st.route.id === id) st.ui.focus = '#board-post-title';
    const shown = b.applied?.scope ?? b.filters.scope;
    if (followScope && scopeOf(p) !== shown) { b.filters.scope = scopeOf(p); await loadBoard({ scope: scopeOf(p) }); }
  } catch (err) { if (seq === b.detailSeq) { b.detail = null; b.detailError = err.message; } }
  finally { if (seq === b.detailSeq) { b.detailLoading = false; invalidate(); } }
}
/** `entered`: arriving from another view refetches what was shown, since nothing pushes board changes. */
export function boardRoute({ entered = false } = {}) {
  if (!st.booted) return;
  if (st.hub.features?.boards === false) return;
  const b = state();
  if (entered || (!b.loaded && !b.loading)) loadBoard({ keepApplied: true });
  if (entered || !b.checkoutsLoaded) loadCheckouts();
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
      <button class="btn btn-sm btn-primary" type="submit"${b.loading ? raw(' disabled') : ''}>Apply filters</button>
    </div>
    <p class="field-hint">Git status refers to the selected checkout and committed changes. Unchecked posts remain visible.</p>
    ${b.checkoutsError ? html`<p class="err-text" role="alert">Could not load checkouts: ${b.checkoutsError}</p>` : ''}
  </form>`;
}
function badge(p) { return html`<span class="${cls('board-status', `board-status-${p.freshness || 'unknown'}`)}">${statusName(p.freshness)}</span>`; }
function postCard(p) {
  const author = p.author || { label: p.label, runtime: p.runtime }, open = st.route.id === p.id;
  return html`<article class="${cls('board-card panel', open && 'is-active')}" data-key="${p.id}" data-post-id="${p.id}">
    <div class="board-card-meta"><span class="chip">${p.kind}</span>${badge(p)}${p.state ? html`<span class="chip">${p.state}</span>` : ''}${p.pinned ? html`<span class="chip">Pinned</span>` : ''}</div>
    <h3><a href="${`#/board/${encodeURIComponent(p.id)}`}"${open ? raw(' aria-current="page"') : ''}>${p.title}</a></h3>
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
  return html`<section class="board-git" data-key="board-git"><h3>Git context</h3><p>${statusName(p.git.state)}${p.git.reason ? `: ${p.git.reason}` : ''}</p>${(p.git.repos || []).map((r) => html`<div class="board-repo">
    ${kv([['Repository', r.remote, true], ['Checkout', r.checkoutRoot || 'No matching checkout', true], ['Checked commit', short(r.headCommit), true], ['Baseline', short(r.baselineCommit), true], ['Status', statusName(r.state)], r.reason ? ['Reason', r.reason] : null, r.checkedAt ? ['Checked', timeAgo(r.checkedAt)] : null])}
    ${r.drift?.length ? html`<p>Changed paths: ${r.drift.map((d) => typeof d === 'string' ? d : d.path || d.to || JSON.stringify(d)).join(', ')}</p>` : ''}
  </div>`)}</section>`;
}
function detail() {
  const b = state(), p = b.detail;
  if (!st.route.id) return ''; // nothing is open: the list has the whole width
  if (b.detailLoading) return html`<aside class="board-detail panel"><p role="status">Loading post…</p></aside>`;
  if (b.detailError) return html`<aside class="board-detail panel"><p class="err-text" role="alert">${b.detailError}</p><button type="button" class="btn" data-act="board-reload-post">Try again</button></aside>`;
  if (!p) return '';
  const linked = p.supersedes || p.supersededBy;
  // The post says whether its board is read-only; a listing of that same board is the fallback for older hubs.
  const closed = p.closed ?? (scopeOf(p) === b.applied?.scope ? b.closed : null), rateKey = `board-rate:${p.id}`;
  return html`<aside class="board-detail panel" aria-label="Board post" data-post-id="${p.id}">
    <div class="board-card-meta"><span class="chip">${p.kind}</span>${badge(p)}${p.pinned ? html`<span class="chip">Pinned</span>` : ''}<a class="board-close" href="#/board" aria-label="Close post">${icon('x')}</a></div>
    <h2 id="board-post-title" tabindex="-1">${p.title}</h2>
    <p class="board-notice">${NOTICE}</p>
    <div class="board-body">${p.body}</div>
    ${kv([['Post', p.id, true], ['Board', scopeOf(p)], ['Author', p.label || p.authorKey], p.runtime ? ['Runtime', p.runtime] : null, p.sessionId ? ['Session', html`<a href="${`#/conversations/${encodeURIComponent(p.sessionId)}`}">${p.sessionId}</a>`] : null,
      p.agentId ? ['Agent', p.agentId, true] : null, p.role ? ['Role', p.role] : null, p.cwd ? ['Working directory', p.cwd, true] : null, ['Created', timeAgo(p.createdAt)], p.expiresAt ? ['Expires', new Date(p.expiresAt).toLocaleString()] : null,
      p.state ? ['Task state', p.state] : null, p.claimedBy ? ['Claimed by', ownerLabel(p.claimOwner, p.claimedBy)] : null, p.doneBy ? ['Completed by', ownerLabel(p.doneOwner, p.doneBy)] : null])}
    ${p.paths?.length ? html`<p>Paths: ${p.paths.join(', ')}</p>` : ''}
    ${p.repos?.length ? html`<details class="board-provenance"><summary>Authoring repositories</summary>${p.repos.map((r) => html`<p class="mono">${r.remote} · ${r.branch || 'detached'} · ${short(r.commit)}</p>`)}</details>` : ''}
    ${gitView(p)}
    ${p.evidence?.length ? html`<section data-key="board-evidence"><h3>Evidence</h3><ul>${p.evidence.map((e) => html`<li>${e.type === 'post' ? html`<a href="${`#/board/${encodeURIComponent(e.id)}`}">Post ${e.id}</a>` : e.type === 'url' && safeUrl(e.url) ? html`<a href="${safeUrl(e.url)}" target="_blank" rel="noopener noreferrer">${e.url}</a>` : `${e.type}: ${e.id || e.url || ''}`}</li>`)}</ul></section>` : ''}
    ${linked || p.retractedAt ? html`<section class="board-history" data-key="board-history"><h3>History</h3>${p.supersedes ? html`<p>Replaces <a href="${`#/board/${encodeURIComponent(p.supersedes)}`}">${p.supersedes}</a></p>` : ''}${p.supersededBy ? html`<p>Replaced by <a href="${`#/board/${encodeURIComponent(p.supersededBy)}`}">${p.supersededBy}</a></p>` : ''}${p.retractedAt ? html`<p>Retracted: ${p.retractReason} · ${timeAgo(p.retractedAt)}</p>` : ''}</section>` : ''}
    ${scopeOf(p) === 'shared' ? html`<section data-key="board-ratings"><h3>Ratings</h3><p>${p.helpful || 0} helpful · ${p.inaccurate || 0} inaccurate</p><ul class="board-votes">${(Array.isArray(p.votes) ? p.votes : []).map((v) => html`<li>${v.voter}: ${v.verdict}${v.reason ? ` — ${v.reason}` : ''}</li>`)}</ul>
      <div class="board-actions">${btn('Helpful', { act: 'board-helpful', data: { id: p.id }, busyKey: rateKey })}${btn('Inaccurate', { act: 'board-inaccurate', data: { id: p.id }, disabled: isBusy(rateKey) })}</div>
      <p class="dim">${b.applied?.checkout ? `Helpful confirms use in ${b.applied.checkout}.` : 'No checkout selected: a helpful vote refreshes age without a Git confirmation.'}</p>
    </section>` : ''}
    <div class="board-actions" data-key="board-owner-actions">
      ${!p.retractedAt ? html`<button type="button" class="btn" data-key="board-retract" data-act="board-retract" data-id="${p.id}">Retract</button>` : ''}
      ${p.kind === 'task' && p.claimedBy ? html`<button type="button" class="btn" data-key="board-release" data-act="board-release" data-id="${p.id}"${closed ? raw(' disabled') : ''}>Release claim</button>` : ''}
      ${btn('Delete post', { act: 'board-delete', data: { id: p.id, key: 'board-delete' }, variant: 'danger', disabled: !!linked, busyKey: `board-delete:${p.id}` })}
    </div>
    ${closed ? html`<p class="dim">This board is read-only (${closed}): its tasks can no longer be claimed or released. You can still retract its posts, and delete those outside a replacement chain.</p>` : ''}
    ${linked ? html`<p class="dim">Posts in a replacement chain cannot be deleted. Retract the post to retain its history.</p>` : ''}
  </aside>`;
}

export function renderBoard() {
  if (st.hub.features?.boards === false) return html`<p>Boards are disabled on this hub.</p>`;
  const b = state();
  // The notices live in a container that always renders: a notice that came or went would otherwise shift the
  // columns, and morph would rebuild or move them, dropping focus from the open post.
  return html`<div class="view-pad board-view"><header class="board-heading"><p class="dim">Shared learnings and private notes for runs and delegated work. Nothing here updates on its own: refresh to see new posts and changed task claims.</p><button type="button" class="btn btn-sm" data-act="board-refresh"${b.loading ? raw(' disabled') : ''}>${icon('refresh')}<span>Refresh board</span></button></header>
    ${filters()}<div class="board-messages">${b.closed ? html`<p class="board-notice">Read-only board: ${b.closed}</p>` : ''}${b.error ? html`<p class="err-text" role="alert">${b.error}</p>` : ''}</div>
    <div class="${cls('board-columns', !st.route.id && 'is-list')}"><section class="board-list" aria-label="Board posts" data-revision="${b.revision || 0}" aria-busy="${b.loading ? 'true' : 'false'}">${b.items.map(postCard)}
      ${!b.items.length ? html`<p class="panel inline-empty">${b.loading ? 'Loading board…' : !b.loaded ? 'The board has not loaded.' : b.hasMore ? 'No matching posts among the newest rows checked. Load older posts to keep searching.' : 'No posts match these filters.'}</p>` : ''}
      ${b.hasMore ? html`<button type="button" class="btn" data-act="board-older"${b.loading ? raw(' disabled') : ''}>Load older posts</button>` : ''}</section>${detail()}</div>
  </div>`;
}
async function refreshAfterMutation(id) {
  await loadBoard({ keepApplied: true });
  if (st.route.id === id) await loadPost(id, { keep: true });
}
/** A refused action (404 deleted, 409 closed board or linked history) still refetches, so the view shows why. */
async function mutate(id, action, body) {
  try { return await boardMutate(id, action, body); }
  catch (err) { if (err?.status === 404 || err?.status === 409) await refreshAfterMutation(id); throw err; }
}
/** The control that opened a dialog is gone once a post is retracted or released: keep focus in the post. */
const focusTitle = (id) => { if (st.route.id === id) st.ui.focus = '#board-post-title'; };
function rateDialog(id, verdict) {
  const b = state();
  openDialog({ type: 'prompt', title: 'Mark post inaccurate', label: 'Reason', hint: 'Explain what is inaccurate (at most 300 characters).', confirm: 'Submit rating', onConfirm: 'board-rate-confirm', postId: id, verdict, checkout: b.applied?.checkout || '' });
}
export const boardActions = {
  'board-apply': async () => { await loadBoard(); if (st.route.id) await loadPost(st.route.id, { keep: true }); },
  'board-refresh': async () => { await loadCheckouts(); await loadBoard({ keepApplied: true }); if (st.route.id) await loadPost(st.route.id, { keep: true }); },
  'board-older': () => loadBoard({ older: true }),
  'board-reload-post': () => loadPost(st.route.id),
  'board-helpful': async (el) => {
    const id = el.dataset.id, b = state();
    const r = await attempt('Rating', () => mutate(id, 'rate', { verdict: 'helpful', ...(b.applied?.checkout ? { checkout: b.applied.checkout } : {}) }), { busy: `board-rate:${id}` });
    if (r.ok) { await refreshAfterMutation(id); toast('Helpful rating recorded.', { kind: 'ok' }); }
  },
  'board-inaccurate': (el) => rateDialog(el.dataset.id, 'inaccurate'),
  'board-rate-confirm': async (d) => {
    const reason = d.form.value?.trim();
    if (!reason || reason.length > 300) throw new Error('Enter a reason of 1–300 characters.');
    await mutate(d.postId, 'rate', { verdict: d.verdict, reason, ...(d.checkout ? { checkout: d.checkout } : {}) }); await refreshAfterMutation(d.postId); toast('Inaccurate rating recorded.', { kind: 'ok' }); return true;
  },
  'board-retract': (el) => openDialog({ type: 'prompt', title: 'Retract post', label: 'Reason', hint: 'The post and its history stay stored. It leaves the current list.', confirm: 'Retract post', onConfirm: 'board-retract-confirm', postId: el.dataset.id }),
  'board-retract-confirm': async (d) => {
    const reason = d.form.value?.trim();
    if (!reason || reason.length > 300) throw new Error('Enter a reason of 1–300 characters.');
    await mutate(d.postId, 'retract', { reason }); await refreshAfterMutation(d.postId); focusTitle(d.postId); toast('Post retracted. It stays stored with its history.', { kind: 'ok' }); return true;
  },
  'board-release': (el) => openDialog({ type: 'confirm', title: 'Release task claim?', body: 'The task becomes available for another participant. This does not stop the worker or change its AgentHub assignment.', confirm: 'Release claim', onConfirm: 'board-release-confirm', postId: el.dataset.id }),
  'board-release-confirm': async (d) => { await mutate(d.postId, 'claim', { release: true }); await refreshAfterMutation(d.postId); focusTitle(d.postId); toast('Claim released. The task is open again.', { kind: 'ok' }); return true; },
  'board-delete': async (el) => {
    const r = await attempt('Delete preview', () => boardGet(el.dataset.id), { busy: `board-delete:${el.dataset.id}` });
    if (!r.ok) { if (r.error?.status === 404) await refreshAfterMutation(el.dataset.id); return; }
    const p = r.value, c = p.removalPreview;
    openDialog({ type: 'confirm', title: 'Delete board post permanently?', danger: true, confirm: 'Delete permanently', postId: p.id, onConfirm: 'board-delete-confirm', body: html`<p><strong>${p.title}</strong></p><p>This removes the post and its repository links, votes, confirmation history and cached Git checks. Referenced artifacts and messages stay stored.</p>${c ? html`<ul>${Object.entries(c).map(([k, n]) => html`<li>${k}: ${n}</li>`)}</ul>` : ''}<p>Counts can change before deletion. Posts in a replacement chain cannot be deleted.</p>` });
  },
  'board-delete-confirm': async (d) => {
    const r = await mutate(d.postId, 'delete');
    const b = state(); b.detailSeq += 1; b.detail = null; location.hash = '#/board'; await loadBoard({ keepApplied: true });
    toast(`Deleted ${Object.entries(r.removed).map(([k, n]) => `${n} ${k}`).join(', ')}.`, { kind: 'ok' }); return true;
  },
};
