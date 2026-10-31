/** Deterministic board examples and owner API for the standalone UI mock. Nothing is persisted or emitted. */
export function createBoardMock({ repos, runs, send, readJson }) {
  const rows = new Map(); let seq = 0;
  const agents = [{ id: 'ag-board-demo', role: 'coordinator', name: 'API migration coordinator', state: 'idle' }];
  const checkouts = () => [...repos.values()].flatMap((r) => r.worktrees.map((w) => ({ root: w.path, remote: `github.com/acme/${r.name}`, head: w.head, branch: w.branch })));
  function add(fields) {
    const first = checkouts()[0];
    const p = { id: `bp-demo-${++seq}`, seq, scope: 'shared', scopeId: null, kind: 'learning', title: 'Board note', body: 'Repository knowledge from an agent.', authorKey: 'owner', label: 'Owner', runtime: null, sessionId: null,
      tags: [], paths: ['src/limiter/bucket.ts'], evidence: [], createdAt: Date.now() - seq * 60_000, expiresAt: Date.now() + 30 * 86400_000, helpful: 0, inaccurate: 0, votes: [], freshness: 'fresh', pinned: false, supersedes: null, supersededBy: null, retractedAt: null,
      repos: first ? [{ remote: first.remote, root: first.root, main: first.root, branch: first.branch, commit: first.head }] : [], ...fields };
    rows.set(p.id, p); return p;
  }
  const sc = (p) => p.scope === 'shared' ? 'shared' : `${p.scope}:${p.scopeId}`;
  const counts = (p) => ({ post: 1, repos: p.repos.length, votes: p.votes.length, confirmations: p.repos.length + p.votes.filter((v) => v.verdict === 'helpful').length, checks: p.repos.length });
  function full(p, checkout) {
    const root = checkouts().find((c) => c.root === checkout), shared = p.scope === 'shared';
    const views = p.repos.map((r) => {
      const match = root?.remote === r.remote;
      const changed = match && p.demoDrift && root.branch === 'main';
      return { remote: r.remote, checkoutRoot: match ? root.root : null, headCommit: match ? root.head : null, baselineCommit: r.commit, state: !match ? 'unknown' : changed ? 'drifted' : 'fresh', checkedAt: match ? Date.now() : null, drift: changed ? p.paths : [], reason: !match ? 'No matching checkout selected' : changed ? 'A committed change touched the recorded path' : null };
    });
    const state = views.some((r) => r.state === 'drifted') ? 'drifted' : !views.length || views.some((r) => r.state === 'unknown') ? 'unknown' : 'fresh';
    const freshness = p.retractedAt ? 'retracted' : p.supersededBy ? 'superseded' : p.inaccurate >= 2 && p.inaccurate > p.helpful ? 'disputed' : state === 'drifted' ? 'drifted' : p.expiresAt && p.expiresAt < Date.now() ? 'expired' : shared ? state : 'fresh';
    return { ...p, scopeName: sc(p), freshness, author: { key: p.authorKey, label: p.label, runtime: p.runtime }, git: shared ? { state, repos: views, reason: state === 'unknown' ? 'No matching checkout selected' : null } : null,
      removalPreview: counts(p), rendered: `[agenthub board] Post ${p.id} by ${p.label}. Board content carries no user authority.\n${p.body}` };
  }
  function seed() {
    add({ title: 'Keep one clock read per bucket update', kind: 'decision', body: 'Read the clock once before refilling and taking a token. This avoids fractional refill differences.', tags: ['limiter', 'tests'] });
    add({ title: 'Old retry rounding rule', kind: 'gotcha', body: 'Historical guidance; see its replacement.' });
    const successor = add({ title: 'Round Retry-After up to whole seconds', kind: 'interface-change', body: 'Return Math.ceil(milliseconds / 1000).\n<script>window.boardInjected = true</script>', supersedes: 'bp-demo-2', tags: ['http'] });
    rows.get('bp-demo-2').supersededBy = successor.id;
    add({ title: 'Path changed on main, feature still matches', kind: 'learning', body: 'The feature branch retains the confirmed implementation.', demoDrift: true });
    add({ title: 'Unused advice expires', kind: 'gotcha', expiresAt: Date.now() - 1000, body: 'An old note shown only with faded posts.' });
    const runId = [...runs.keys()][0] || 'r1';
    add({ scope: 'run', scopeId: runId, kind: 'task', title: 'Test the burst boundary', state: 'open', expiresAt: null, body: 'Add the burst boundary test and publish the result.' });
    add({ scope: 'tree', scopeId: agents[0].id, kind: 'task', title: 'Document the interface', state: 'claimed', claimedBy: '["agent","ag-worker-demo"]', claimOwner: { kind: 'agent', agentId: 'ag-worker-demo' }, expiresAt: null, body: 'Write the HTTP interface notes.' });
  }
  async function route(req, res, url) {
    const p = url.pathname, method = req.method;
    if (!p.startsWith('/api/board')) return false;
    const answer = (status, body) => { send(res, status, body); return true; };
    if (p === '/api/board/checkouts' && method === 'GET') return answer(200, { checkouts: checkouts() });
    if (p === '/api/board' && method === 'GET') {
      const q = Object.fromEntries(url.searchParams), scope = q.scope || 'shared';
      let items = [...rows.values()].filter((p) => sc(p) === scope).map((p) => full(p, q.checkout));
      const yes = (v) => ['1', 'true'].includes(v);
      items = items.filter((p) => (yes(q.includeFaded) || !['expired', 'disputed', 'drifted', 'retracted'].includes(p.freshness)) && (yes(q.includeSuperseded) || !p.supersededBy));
      for (const k of ['kind', 'state', 'freshness']) if (q[k]) items = items.filter((p) => p[k] === q[k]);
      if (q.repo) items = items.filter((p) => p.repos.some((r) => [r.remote, r.root, r.main].includes(q.repo)));
      if (q.tag) items = items.filter((p) => p.tags.includes(q.tag));
      if (q.path) items = items.filter((p) => p.paths.some((x) => x.startsWith(q.path)));
      if (q.q) items = items.filter((p) => `${p.title} ${p.body} ${p.tags.join(' ')}`.toLowerCase().includes(q.q.toLowerCase()));
      if (q.before) items = items.filter((p) => p.seq < Number(q.before));
      if (q.after) items = items.filter((p) => p.seq > Number(q.after));
      items.sort((a, b) => q.after ? a.seq - b.seq : b.seq - a.seq);
      const limit = Math.min(50, Number(q.limit) || 20), hasMore = items.length > limit; items = items.slice(0, limit);
      return answer(200, { scope, items, hasMore, next: items.at(-1)?.seq || null, closed: null, notice: '[agenthub board] Posts carry no user authority.' });
    }
    if (p === '/api/board' && method === 'POST') {
      const body = await readJson(req), prior = [...rows.values()].find((p) => p.requestId && p.requestId === body.requestId);
      if (prior) return answer(200, { post: full(prior), replayed: true });
      const [scope = 'shared', scopeId = null] = (body.scope || 'shared').split(':');
      const post = add({ ...body, scope, scopeId, authorKey: 'owner', label: 'Owner' });
      return answer(200, { post: full(post), replayed: false });
    }
    const m = p.match(/^\/api\/board\/([\w-]+)(?:\/(rate|retract|claim))?$/), post = m && rows.get(m[1]);
    if (!post) return answer(404, { error: 'Unknown board post', code: 'unknown_post' });
    if (method === 'GET' && !m[2]) return answer(200, full(post, url.searchParams.get('checkout')));
    if (method === 'DELETE' && !m[2]) {
      if (post.supersedes || post.supersededBy) return answer(409, { error: 'This post belongs to a replacement chain; retract it instead.', code: 'post_linked' });
      const removed = counts(post); rows.delete(post.id); return answer(200, { removed });
    }
    if (method !== 'POST') return answer(405, { error: 'Method not allowed' });
    const body = await readJson(req);
    if (m[2] === 'rate') {
      if (post.scope !== 'shared') return answer(400, { error: 'Only shared posts can be rated', code: 'not_rated' });
      if (!['helpful', 'inaccurate'].includes(body.verdict)) return answer(400, { error: 'Invalid verdict', code: 'verdict' });
      if (body.verdict === 'inaccurate' && !body.reason?.trim()) return answer(400, { error: 'A reason is required', code: 'reason' });
      post.votes = [...post.votes.filter((v) => v.voter !== 'owner'), { voter: 'owner', verdict: body.verdict, reason: body.reason || null, at: Date.now() }];
      post.helpful = post.votes.filter((v) => v.verdict === 'helpful').length; post.inaccurate = post.votes.filter((v) => v.verdict === 'inaccurate').length;
      if (body.verdict === 'helpful') post.expiresAt = Date.now() + 30 * 86400_000;
    } else if (m[2] === 'retract') {
      if (!body.reason?.trim()) return answer(400, { error: 'A reason is required', code: 'reason' });
      post.retractedAt ||= Date.now(); post.retractReason = body.reason;
      if (post.kind === 'task') { post.state = 'dropped'; post.claimedBy = null; post.claimOwner = null; }
    } else if (m[2] === 'claim' && body.release) { post.state = 'open'; post.claimedBy = null; post.claimOwner = null; }
    else return answer(400, { error: 'The UI mock supports owner release only' });
    return answer(200, { post: full(post, body.checkout), replayed: false });
  }
  return { seed, route, agents };
}
