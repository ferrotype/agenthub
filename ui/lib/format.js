/** Formatting and small derivations shared by every view. Pure functions only. */

export const arr = (v) => (Array.isArray(v) ? v : []);
export const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

export function toMs(ts) {
  if (ts == null || ts === '') return null;
  if (typeof ts === 'number') return ts < 1e12 ? ts * 1000 : ts;
  const n = Date.parse(ts);
  return Number.isNaN(n) ? null : n;
}

export function rel(ts, now = Date.now()) {
  const t = toMs(ts);
  if (!t) return '—';
  const d = now - t;
  if (d < 5e3) return 'just now';
  if (d < 60e3) return `${Math.floor(d / 1e3)}s ago`;
  if (d < 3600e3) return `${Math.floor(d / 60e3)}m ago`;
  if (d < 86400e3) return `${Math.floor(d / 3600e3)}h ago`;
  if (d < 7 * 86400e3) return `${Math.floor(d / 86400e3)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

const pad = (n) => String(n).padStart(2, '0');

export function clock(ts, { seconds = false } = {}) {
  const t = toMs(ts);
  if (!t) return '';
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}${seconds ? `:${pad(d.getSeconds())}` : ''}`;
}

export function stamp(ts) {
  const t = toMs(ts);
  if (!t) return '';
  const d = new Date(t);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const day = sameDay ? 'Today' : d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `${day} ${clock(t, { seconds: true })}`;
}

export function duration(ms) {
  if (ms == null || Number.isNaN(ms)) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60e3) return `${(ms / 1000).toFixed(ms < 10e3 ? 1 : 0)} s`;
  const m = Math.floor(ms / 60e3);
  if (m < 60) return `${m}m ${Math.floor((ms % 60e3) / 1e3)}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export const since = (ts) => { const t = toMs(ts); return t ? duration(Math.max(0, Date.now() - t)) : ''; };

export function shortPath(p) {
  if (!p) return '';
  return String(p).replace(/^\/(Users|home)\/[^/]+/, '~');
}

export function relPath(root, p) {
  if (!p) return '';
  if (root && p === root) return '.';
  if (root && p.startsWith(`${root}/`)) return p.slice(root.length + 1);
  return shortPath(p);
}

export const basename = (p) => String(p || '').replace(/\/+$/, '').split('/').pop() || '';

export function clip(s, n) {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

export const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** One-line preview without markdown punctuation (for cards, lists and pickers). */
export function plain(s) {
  return oneLine(String(s ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(^|\s)>\s/g, '$1'));
}

export function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many || `${one}s`}`;
}

export function humanize(key) {
  const s = String(key ?? '').replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim().toLowerCase();
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}

export function money(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (v === 0) return '$0';
  return v < 0.1 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`;
}

export function num(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString() : '—';
}

/** 1,284 · 12.9K · 220K · 40.4M: whole below 10,000, then three significant figures at most. */
export function compact(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a < 10_000) return Math.round(v).toLocaleString();
  for (const [d, unit] of [[1e3, 'K'], [1e6, 'M'], [1e9, 'B'], [1e12, 'T']]) {
    const x = a / d;
    const r = x < 100 ? Math.round(x * 10) / 10 : Math.round(x);
    if (r < 1000 || unit === 'T') return `${v < 0 ? '-' : ''}${r}${unit}`;
  }
  return String(v);
}

export const AGENTS = {
  claude: { label: 'Claude' },
  codex: { label: 'Codex' },
};
export const agentKey = (a) => (a === 'claude' || a === 'codex' ? a : 'other');
export const agentLabel = (a) => AGENTS[a]?.label || (a ? humanize(a) : 'Agent');

const ORIGINS = { 'Codex Desktop': 'ChatGPT app', codex_exec: 'codex exec', codex_cli_rs: 'Codex TUI', codex_vscode: 'VS Code', 'claude-desktop': 'desktop app', cli: 'terminal' };
export const originLabel = (o) => (o ? ORIGINS[o] || humanize(o) : '');

/** As the hub shortens it (server/core/reach.mjs): a version 7 id begins with a time, so its first eight characters are not enough. */
export const shortId = (s) => {
  const id = String(s?.sessionId || s?.id || '').replace(/^\w+:/, '');
  return id.slice(0, /^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(id) ? 13 : 8);
};

export function sessionTitle(s) {
  if (!s) return 'Unknown session';
  if (s.name) return s.name;
  return `${s.project || 'Session'} ${shortId(s)}`.trim();
}

export const isLive = (s) => s && s.status !== 'ended';
export const isWorktree = (s) => !!(s?.worktree && s.worktree.isMain === false);

/** One status key per session: ended | attention | waiting | working | idle. */
export function statusKey(s) {
  if (!s) return 'idle';
  if (s.status === 'ended') return 'ended';
  if (s.attention) return 'attention';
  if (s.status === 'waiting') return 'waiting';
  if (s.status === 'working') return 'working';
  return 'idle';
}

export const STATUS = {
  attention: { label: 'Needs you', rank: 0 },
  working: { label: 'Working', rank: 1 },
  waiting: { label: 'Waiting for partner', rank: 2 },
  idle: { label: 'Idle', rank: 3 },
  ended: { label: 'Ended', rank: 4 },
};

export function statusTitle(s) {
  const k = statusKey(s);
  if (k === 'attention') return `Needs you: ${s.attention?.message || humanize(s.attention?.type || '')}`;
  if (k === 'waiting') return s.held ? 'Its Stop hook is held until the partner session answers' : `Idle until the partner session answers; the hub delivers the reply by mailbox, Codex queue or at its next prompt${s.muted ? ' (muted: deliveries wait)' : ''}`;
  return STATUS[k].label;
}

export function sortSessions(list) {
  return [...list].sort((a, b) => (STATUS[statusKey(a)].rank - STATUS[statusKey(b)].rank) || ((toMs(b.lastEventAt) || 0) - (toMs(a.lastEventAt) || 0)));
}

const TRANSPORTS = {
  'stop-hook': 'held Stop hook',
  mailbox: 'mailbox wake-up',
  'codex-queue': 'Codex queue',
  'outbox-at-stop': 'queued for its next Stop',
  'outbox-next-prompt': 'queued for its next prompt',
  'outbox-muted': 'held while muted',
  'cli-resume-prompt': 'resumed with it as the prompt',
  muted: 'held while muted',
  'held-flow': 'held until its flow run ends',
  'held-worker': 'held until its worker task ends',
  'held-uncertain': 'held until the original session is back',
  'held-terminal': 'held until it is open in its own app again',
  receive: 'its own receive call',
  reply: 'its own reply',
  acknowledged: 'its own acknowledgement',
  cancelled: 'cancelled (run ended)',
  outbox: 'outbox',
  superseded: 'superseded',
};
export const transportLabel = (t) => TRANSPORTS[t] || humanize(t || '');
/** An outbox transport names where a message waited; once delivered, how it went out. Null for a direct transport. */
const WENT_OUT = { 'outbox-at-stop': 'at its next Stop', 'outbox-next-prompt': 'with its next prompt', 'outbox-muted': 'after unmute', 'held-flow': 'after its flow run', 'held-worker': 'after its worker task', 'held-uncertain': 'once its session was back', 'held-terminal': 'once it was open in its own app', outbox: 'from the outbox' };
export const wentOut = (t) => WENT_OUT[t] || null;
export const isQueuedTransport = (t) => /^(outbox|held-)/.test(t || '') || t === 'muted';
/** "delivered via the held Stop hook" / "queued for its next Stop" / "sent". */
export function deliveryPhrase(t) {
  if (!t) return 'sent';
  if (isQueuedTransport(t)) return transportLabel(t);
  if (t === 'superseded') return 'superseded before delivery';
  return `delivered via ${transportLabel(t)}`;
}

export function modelShort(m) {
  return String(m || '').replace(/^[\w-]+\//, '');
}

/** "^\\s*(\\*\\*)?\\s*(APPROVED|LGTM)\\b" -> "APPROVED / LGTM" (labels only, not a regex parser). */
export function humanRegex(src) {
  return String(src ?? '')
    .replace(/^\(\?[a-z]+\)/i, '')
    .replace(/\((?:\\.|[^()\\])*\)\?/g, '')
    .replace(/\\s[*+?]?/g, ' ')
    .replace(/\\[bB]|\^|\$/g, '')
    .replace(/\\(.)/g, '$1')
    .replace(/\|/g, ' / ')
    .replace(/[()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const CHECK_ROUTES = { any_fail: 'a check fails', anyFail: 'a check fails', fail: 'checks fail', failed: 'checks fail', all_pass: 'all checks pass', allPass: 'all checks pass', pass: 'checks pass', passed: 'checks pass' };

export function routeLabel(key, pattern) {
  if (key === 'default') return 'otherwise';
  if (key === 'checks') return CHECK_ROUTES[pattern] || (pattern ? `checks: ${humanize(pattern).toLowerCase()}` : 'checks');
  const p = humanRegex(pattern);
  if (key === 'verdict') return p || 'verdict';
  if (key === 'llm') return p ? `LLM: ${p}` : 'LLM';
  return p ? `${humanize(key).toLowerCase()}: ${p}` : humanize(key).toLowerCase();
}

export const KIND_LABEL = { user: 'Prompt', assistant: 'Reply', progress: 'Progress', tool: 'Tool', event: 'Event', partner: 'Partner', collab: 'Collaboration', hub: 'Hub' };

export function countBy(list, fn) {
  const out = {};
  for (const x of list) { const k = fn(x); out[k] = (out[k] || 0) + 1; }
  return out;
}

/** Subsequence fuzzy score (higher is better); null when not a match. */
export function fuzzy(query, text) {
  const q = query.toLowerCase().trim();
  if (!q) return 0;
  const t = String(text || '').toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct * 2 - (t.length - q.length) * 0.1 + (direct === 0 || /\W/.test(t[direct - 1]) ? 200 : 0);
  let ti = 0;
  let score = 0;
  let run = 0;
  for (const ch of q) {
    if (ch === ' ') continue;
    const found = t.indexOf(ch, ti);
    if (found < 0) return null;
    run = found === ti ? run + 1 : 0;
    score += 10 + run * 5 - Math.min(found - ti, 10);
    ti = found + 1;
  }
  return score;
}

/** Your own flows first, then the built-ins, each by name. The Flows list and the global Start a run action share this order. */
export const sortFlows = (flows) => [...flows].sort((a, b) => Number(!!a.builtin) - Number(!!b.builtin) || String(a.name || a.id).localeCompare(String(b.name || b.id)));
