/** The top-level views (rail order = keyboard shortcuts 1-8). */
export const VIEWS = [
  { id: 'overview', label: 'Overview', icon: 'overview', href: '#/overview', desc: 'Digest, what needs you, live sessions' },
  { id: 'sessions', label: 'Sessions', icon: 'sessions', href: '#/sessions', desc: 'Every session, grouped and filterable' },
  { id: 'conversations', label: 'Conversations', icon: 'conversations', href: '#/conversations', desc: 'Timelines and sending' },
  { id: 'runs', label: 'Runs', icon: 'runs', href: '#/runs', desc: 'Flow runs: messages, history, workspaces' },
  { id: 'flows', label: 'Flows', icon: 'flows', href: '#/flows', desc: 'Flow definitions' },
  { id: 'repos', label: 'Repos', icon: 'repos', href: '#/repos', desc: 'Worktrees, PRs, commits' },
  { id: 'activity', label: 'Activity', icon: 'activity', href: '#/activity', desc: 'Hub log, LLM, ask the hub' },
  { id: 'board', label: 'Boards', icon: 'file', href: '#/board', desc: 'Shared learnings and private run or delegation boards' },
];

/** One feature-filtered list for the rail, palette and numbered keyboard shortcuts. */
export const visibleViews = (features = {}) => VIEWS.filter(v => v.id !== 'board' || features.boards !== false);

export const ROUTES = new Set(VIEWS.map((v) => v.id));

export function parseRoute(hash) {
  const parts = String(hash || '').replace(/^#\/?/, '').split('/');
  const view = parts[0] || 'overview';
  let id = null;
  if (parts.length > 1 && parts.slice(1).join('/')) {
    try { id = decodeURIComponent(parts.slice(1).join('/')); } catch { id = parts.slice(1).join('/'); }
  }
  return ROUTES.has(view) ? { view, id } : { view: 'overview', id: null };
}

/** The rail entry a route highlights: Runs and Flows are separate entries. */
export const navView = (route) => route.view;
