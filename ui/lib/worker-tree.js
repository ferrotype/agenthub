/**
 * The worker tree's rows as the table shows them (server/core/worker-tree.mjs builds the tree).
 * Pure: which rows are visible for an expansion state, with wide branches paged. Expanding or paging
 * only chooses rows; every figure comes from the tree as the hub sent it, so no total changes.
 */

export const PAGE = 50; // children of one node shown before "Show more"

/** Nodes open by default: the session itself, and the Parent unknown group (gaps stay in view). */
export const openByDefault = (n) => n.kind === 'session' || n.kind === 'unknown-parent';

/**
 * The visible rows, depth first. expanded: node id -> true|false (unset: openByDefault).
 * pages: node id -> how many pages of its children are shown. → [{ node, depth, open, more? }]
 * A `more` row stands for the children of `node` not shown yet: { node, depth, more: count }.
 */
export function visibleRows(tree, { expanded = {}, pages = {} } = {}) {
  const out = [];
  if (!tree?.root) return out;
  const walk = (n, depth) => {
    const kids = Array.isArray(n.children) ? n.children : [];
    const open = kids.length > 0 && (Object.hasOwn(expanded, n.id) ? !!expanded[n.id] : openByDefault(n));
    out.push({ node: n, depth, open });
    if (!open) return;
    const shown = Math.min(kids.length, PAGE * Math.max(1, pages[n.id] || 1));
    for (const k of kids.slice(0, shown)) walk(k, depth + 1);
    if (shown < kids.length) out.push({ node: n, depth: depth + 1, more: kids.length - shown });
  };
  walk(tree.root, 0);
  return out;
}

/**
 * What makes a fetched tree stale: the session's own usage summary, its workers' and combined figures,
 * the final-copy adjustment (`reconciliation`, which can change cost or model with no change in tokens)
 * and its hook-reported workers.
 */
export function treeSignature(usage, children) {
  const kids = children && typeof children === 'object' ? Object.values(children) : [];
  const fig = (u) => [u?.total ?? null, u?.events ?? null, u?.estimatedCost ?? null, u?.pricedCost ?? null, u?.coverage ?? null];
  const r = usage?.reconciliation;
  return JSON.stringify([
    fig(usage), fig(usage?.combined), fig(usage?.children), usage?.children?.workers ?? null,
    r ? [r.requests ?? null, r.total ?? null, r.estimatedCost ?? null, r.pricedCost ?? null] : null,
    kids.map((c) => [c?.id, c?.status, c?.model]).sort(),
  ]);
}

/** Short labels for the tree's flags (the hub sends the full sentence as each flag's text). */
export const FLAG_LABELS = {
  'parent-unknown': 'parent unknown',
  'parent-missing': 'parent not found',
  'parent-ambiguous': 'parent ambiguous',
  cycle: 'loop cut',
  'no-transcript': 'no transcript',
  'not-read': 'not read yet',
  'partial-read': 'partly read',
  'transcript-gone': 'file removed',
  unreconciled: 'may be in session total',
  'legacy-rows': 'recovered rows',
  'link-missing': 'call not found',
  'link-pending': 'checking parent',
  'header-conflict': 'header conflict',
  'workflow-missing': 'workers missing',
  unidentified: 'no id',
  overflow: 'summed',
};

export const STATE_LABELS = { running: 'Working', idle: 'Idle', finished: 'Done', stopped: 'Stopped', unknown: 'No stop seen' };

/** A node's name: its label, else its type, else a short native id. */
export function nodeName(n) {
  if (n.kind === 'session') return n.label || 'This session';
  if (n.kind === 'unknown-parent') return 'Parent unknown';
  if (n.kind === 'adjustment') return n.label || 'Final usage from worker copies';
  return n.label || n.agentType || (n.nativeId ? String(n.nativeId).slice(0, 12) : 'Worker');
}

/**
 * What the final-copy adjustment row says beside its name. It is not a worker and adds no request: it is
 * the difference between a parent sample and the final sample of the same request.
 */
export function adjustmentDetail(n) {
  const k = Number(n?.direct?.requests) || 0;
  return `${k === 1 ? '1 session request' : `${k} session requests`} · no extra request`;
}
