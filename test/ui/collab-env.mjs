// What the collab*.test.mjs files share: just enough browser for the views to load and render under node, and
// sessions as the hub publishes them (their app and reach come from the hub's own server/core/reach.mjs).
import { describe } from '../../server/core/reach.mjs';

const timer = globalThis.setTimeout; // a toast's own timeout must not keep the test process alive
globalThis.setTimeout = (fn, ms, ...rest) => { const t = timer(fn, ms, ...rest); if (ms > 1000) t.unref(); return t; };
globalThis.location = { search: '', hash: '', pathname: '/ui/' };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.requestAnimationFrame = (fn) => setTimeout(fn, 0);
globalThis.HTMLElement ??= class {};
globalThis.document = { activeElement: null, visibilityState: 'visible', contains: () => false };
export const screen = { small: false }; // what every media query of the page answers
globalThis.window = { matchMedia: () => ({ get matches() { return screen.small; }, addEventListener() {} }), addEventListener() {} };

export const T = Date.parse('2026-12-24T10:00:00Z');
export function session(id, name, fields = {}, live = {}) {
  const [agent, sessionId] = id.split(/:(.*)/s);
  const s = { id, agent, sessionId, name, status: 'idle', cwd: '/w/app', project: 'app', entrypoint: agent === 'claude' ? 'claude-desktop' : 'codex_cli_rs', lastEventAt: T, ...fields };
  return { ...s, ...describe(s, live), collab: { open: 0, pending: 0, total: 0 } };
}
/** What a reader sees of some markup, on one line. */
export const text = (markup) => String(markup).replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ')
  .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').replace(/ ([.,:])/g, '$1').trim();
