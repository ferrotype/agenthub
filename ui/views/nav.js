/** The six top-level views (rail order = keyboard shortcuts 1-6). */
export const VIEWS = [
  { id: 'overview', label: 'Overview', icon: 'overview', href: '#/overview', desc: 'Digest, what needs you, live sessions' },
  { id: 'sessions', label: 'Sessions', icon: 'sessions', href: '#/sessions', desc: 'Every session, filterable' },
  { id: 'conversations', label: 'Conversations', icon: 'conversations', href: '#/conversations', desc: 'Timelines and sending' },
  { id: 'flows', label: 'Flows', icon: 'flows', href: '#/flows', desc: 'Definitions and runs' },
  { id: 'repos', label: 'Repos', icon: 'repos', href: '#/repos', desc: 'Worktrees, PRs, commits' },
  { id: 'activity', label: 'Activity', icon: 'activity', href: '#/activity', desc: 'Hub log, LLM, ask the hub' },
];

export const ROUTES = new Set(['overview', 'sessions', 'conversations', 'flows', 'runs', 'repos', 'activity']);

export function parseRoute(hash) {
  const parts = String(hash || '').replace(/^#\/?/, '').split('/');
  const view = parts[0] || 'overview';
  let id = null;
  if (parts.length > 1 && parts.slice(1).join('/')) {
    try { id = decodeURIComponent(parts.slice(1).join('/')); } catch { id = parts.slice(1).join('/'); }
  }
  return ROUTES.has(view) ? { view, id } : { view: 'overview', id: null };
}

export const navView = (route) => (route.view === 'runs' ? 'flows' : route.view);
