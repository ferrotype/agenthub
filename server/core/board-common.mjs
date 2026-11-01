/** What the board modules share: the API error shape, which run states keep a run board open, and path overlap. */
import path from 'node:path';

/** The hub's API error: `status`, `code`, and a `body` the request handler spreads into the reply. */
export const fail = (status, code, msg, extra = {}) => Object.assign(new Error(msg), { status, code, body: { code, ...extra } });

/** Run states in which a run's board accepts writes and role claims stay alive. */
export const ACTIVE_RUN = ['starting', 'running', 'paused'];

/** Two repository-relative paths overlap when one is the other or contains it; "." is the repository root. */
export const pathsOverlap = (a, b) => {
  a = path.posix.normalize(a); b = path.posix.normalize(b);
  return a === '.' || b === '.' || a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
};
