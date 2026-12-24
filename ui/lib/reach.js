/**
 * Where a conversation lives and how the next message gets into it, as the hub publishes it on every session
 * (server/core/reach.mjs). Read here, never worked out again: what an agent's receipt says and what this UI
 * says must be the same words. Pure.
 *
 *   app       the app it was last verified in: { id, kind: desktop | terminal | ide | unknown, label, lastSeen };
 *   activity  working | needs-input | idle | ended;
 *   reach     how the next message gets in: { key, label, next, command, open };
 *   identity  whether the id still points at the saved conversation: { state, note }.
 */
import { obj } from './format.js';

const UNKNOWN = { id: 'unknown', kind: 'unknown', label: 'app not seen yet', lastSeen: null };

export const appOf = (s) => ({ ...UNKNOWN, ...obj(s?.app) });
export const reachOf = (s) => ({ key: null, label: '', next: null, command: null, open: null, ...obj(s?.reach) });

/** "last seen in a terminal", when the interface seen last is not the app the conversation belongs to. */
export const lastSeenIn = (app) => (app.lastSeen ? `last seen in ${app.lastSeen.kind === 'terminal' ? 'a terminal' : app.lastSeen.label}` : '');

/** Waits that end only when the person does something, by reach.key. A busy session counts when it waits for an answer. */
const YOURS = new Set(['reopen', 'turn', 'muted', 'uncertain']);
export const needsYou = (reach, activity = null) => YOURS.has(reach?.key) || (reach?.key === 'busy' && activity === 'needs-input');

/** The hub's verified address of exactly this conversation, or null. Only the apps' own schemes become a link. */
export const openHref = (reach) => (/^(claude|codex|chatgpt):\/\/\S+$/.test(String(reach?.open || '')) ? reach.open : null);

/** "resume that session" or "reopen that session in Claude Desktop": what `what` needs once its process has ended. */
export function reopenPhrase(s, what = 'that session') {
  const app = appOf(s);
  if (app.kind === 'terminal') return `resume ${what}`;
  return `reopen ${what} ${app.kind === 'unknown' ? 'where it ran' : `in ${app.label}`}`;
}
