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

/** What makes a fetched tree stale: the session's own usage summary and its hook-reported workers. */
export function treeSignature(usage, children) {
  const kids = children && typeof children === 'object' ? Object.values(children) : [];
  return JSON.stringify([
    usage?.total ?? null, usage?.events ?? null, usage?.combined?.total ?? null, usage?.combined?.events ?? null,
    usage?.children?.workers ?? null, usage?.children?.coverage ?? null, usage?.combined?.coverage ?? null,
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
  return n.label || n.agentType || (n.nativeId ? String(n.nativeId).slice(0, 12) : 'Worker');
}
