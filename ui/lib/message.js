import { ACTIVE_SUMMARY_INTERVAL_MS } from './constants.js';
import { plain } from './format.js';
import { kindLabel } from './collab.js';

/** Archive labels use persisted provenance, never a prefix in the message text. */
export function messagePresentation(it) {
  const meta = it.meta || {};
  const hub = it.source === 'hub';
  const automatic = hub && !!meta.runId && ['step', 'final', 'kickoff'].includes(meta.type);
  const manual = hub && (meta.type === 'manual' || meta.from === 'ui');
  const startup = it.kind === 'user' && meta.launchPrompt === true;
  // A Codex prompt that is exactly a queued hub delivery echoes it; a reply to a queue entry no run was owed is late.
  const echo = it.kind === 'user' && meta.queueEcho ? meta.queueEcho : null;
  const label = automatic ? (meta.type === 'final' ? 'Flow completion' : meta.from ? 'Flow handoff' : 'Flow prompt')
    : manual ? 'Coordinator message' : hub ? 'Hub message'
      : echo ? (echo.stale ? 'Late queued delivery' : 'Queued delivery started')
      : it.kind === 'assistant' ? (it.meta?.launchReady ? 'Startup reply' : meta.lateQueued ? 'Reply to a late queued delivery' : it.text?.trim() ? 'Final reply' : 'Reply unavailable')
        : it.kind === 'progress' ? 'Progress' : it.kind === 'user' ? (startup ? 'Startup prompt' : 'Prompt') : it.kind;
  // Older archives retain the queue transport after takeOutbox: deliveredAt is authoritative. Text handed to the Codex
  // queue is not delivered until that thread starts a turn with it ('submitted'), and 'uncertain' when the submission
  // did not finish (Codex may hold it; the hub does not send it again).
  const delivery = !hub ? null : ['cancelled', 'superseded'].includes(it.transport) ? it.transport
    : it.deliveredAt ? 'delivered' : codexQueueState(it) || 'queued';
  return { automatic, manual, hub, label, delivery, echo, icon: automatic ? 'flows' : hub || echo ? 'hub' : startup ? 'terminal' : 'conversations' };
}

/** A message handed to the Codex queue that no turn has started with: 'submitted' or 'uncertain' (else null). */
export function codexQueueState(it) {
  if (it?.transport !== 'codex-queue' || it.deliveredAt) return null;
  return it.queueState === 'uncertain' || it.queueState === 'submitting' ? 'uncertain' : 'submitted';
}

/** Resolve the sender's role at delivery time, including role swaps in older runs. */
export function senderRole(it, run) {
  const sid = it.meta?.from;
  if (!sid || !sid.includes(':')) return null;
  const binding = run?.bindingHistory?.find((b) => b.sessionId === sid && b.boundAt <= it.ts && (b.unboundAt == null || it.ts < b.unboundAt));
  if (binding) return binding.role;
  if (run?.bindingHistory?.length) return null;
  return Object.keys(run?.bindings || {}).find((role) => run.bindings[role] === sid) || null;
}

/** A Claude notification wrapper is presentation, not proof of who sent a flow instruction. */
export function agentNotification(it, agent) {
  if (agent !== 'claude' || it.kind !== 'user') return null;
  const text = String(it.text || '').trim();
  const wrapper = text.match(/^<task-notification>\s*([\s\S]*?)<\/task-notification>(?:\s*<system-reminder>[\s\S]*)?$/);
  if (!wrapper) return null;
  const title = wrapper[1].match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim();
  if (!title) return null;
  const delivery = title === 'Stop hook feedback' && /Stop hook blocking error from command "Stop":\s*\[agent-hub\]/.test(text);
  return { label: delivery ? 'Hook delivery' : 'Agent notification', preview: delivery ? 'AgentHub delivered an instruction through Claude’s Stop hook.' : title };
}

/**
 * Blocks that apps and hooks add to a prompt around the words someone typed. They are folded,
 * never dropped: the conversation shows each one under its label, one click away.
 */
const CONTEXT_TAGS = {
  'system-reminder': 'System reminder',
  'side-sessions-event': 'Side-session event',
  'artifact-view-context': 'Artifact view',
  'in-app-browser-context': 'In-app browser',
  ide_opened_file: 'Opened file',
  ide_selection: 'Editor selection',
};
const CONTEXT_RE = new RegExp(`(^|\\n)[ \\t]*<(${Object.keys(CONTEXT_TAGS).join('|')})(\\s[^>]*)?>([\\s\\S]*?)</\\2>[ \\t]*(?=\\n|$)`, 'g');
// Codex apps send "# Files mentioned by the user: …" or "# Context from my IDE setup: …" before the request itself.
const CODEX_REQUEST_RE = /^[ \t]*## My request(?: for Codex)?:[ \t]*$/m;

/**
 * A prompt split into what its author wrote (`own`) and the context blocks around it (`blocks`,
 * each { label, text }). Text without such blocks comes back whole as `own`.
 */
export function promptParts(text) {
  const blocks = [];
  let rest = String(text ?? '').replace(CONTEXT_RE, (_, lead, tag, attrs, inner) => {
    blocks.push({ tag, label: CONTEXT_TAGS[tag], text: inner.trim() });
    return lead;
  });
  const req = rest.match(CODEX_REQUEST_RE);
  if (req) {
    const before = rest.slice(0, req.index).trim();
    if (before) blocks.push({ tag: 'codex-context', label: before.match(/^#+\s*(.+?):?\s*$/m)?.[1] || 'Attached context', text: before });
    rest = rest.slice(req.index + req[0].length);
  }
  return { own: rest.replace(/\n{3,}/g, '\n\n').trim(), blocks };
}

/** A shell command run from the prompt (Claude's `!` prefix): its command and output. */
export function shellInput(text) {
  const t = String(text ?? '').trim();
  const m = t.match(/^<bash-input>([\s\S]*?)<\/bash-input>\s*(?:<bash-stdout>([\s\S]*?)<\/bash-stdout>)?\s*(?:<bash-stderr>([\s\S]*?)<\/bash-stderr>)?$/);
  const out = (v) => (v || '').replace(/^\n+|\s+$/g, ''); // keep leading spaces: `git status --short` columns
  return m ? { command: m[1].trim(), stdout: out(m[2]), stderr: out(m[3]) } : null;
}

/**
 * A report a Claude subagent or teammate sent into the conversation: who sent it, the harness's
 * one-line frame header (`header`, if any) and the report, without the indent the harness adds.
 * A clipped message may have lost its closing tag.
 */
export function agentMessage(text) {
  const m = String(text ?? '').trim().match(/^<agent-message(?:\s+from="([^"]*)")?[^>]*>\n?([\s\S]*?)(?:\n?<\/agent-message>)?$/);
  if (!m) return null;
  let body = m[2];
  const header = body.match(/^\[Subagent hand-back\][^\n]*/)?.[0] || null;
  if (header) body = body.slice(header.length).replace(/^\n/, '');
  const lines = body.split('\n');
  if (lines.some((l) => l.trim()) && lines.every((l) => !l.trim() || l.startsWith('  '))) body = lines.map((l) => l.slice(2)).join('\n');
  body = body.replace(/^\s*<persisted-output>[ \t]*\n?/, '').replace(/\n?[ \t]*<\/persisted-output>\s*$/, '').trim();
  return { from: m[1] || null, header, body };
}

/**
 * A delegation delivery (server/core/delegation.mjs renderDelivery): its first line is the hub's
 * header for the receiving agent; the rest is what the peer wrote.
 */
export function peerDelivery(text) {
  const t = String(text ?? '');
  const nl = t.indexOf('\n');
  const header = nl < 0 ? t : t.slice(0, nl);
  const m = header.match(/^\[agenthub peer\] Delivery (\S+) from agent (\S+): (?:the result of task (\S+?)|a message(?: about task (\S+?))?)\.(?:\s|$)/);
  if (!m) return null;
  return { id: m[1], from: m[2], task: m[3] || m[4] || null, result: !!m[3], header, body: nl < 0 ? '' : t.slice(nl + 1).trim() };
}

/**
 * A message another session sent under an assignment (server/core/session-links.mjs render): the hub wrote everything
 * up to the first blank line (who sent it, the folder, the commit), that session the rest. Who and which kind come
 * from `meta`.
 */
export function collabDelivery(text) {
  const t = String(text ?? '');
  if (!/^\[agenthub session\] Delivery \S+ /.test(t)) return { header: null, body: t };
  const end = t.indexOf('\n\n');
  return end < 0 ? { header: t, body: '' } : { header: t.slice(0, end), body: t.slice(end + 2).trim() };
}

/** "Request from Checkout form", read from the header of such a delivery, also when that was cut short; '' for other text. */
export function collabTitle(text) {
  const m = /^\[agenthub session\] Delivery \S+ \(([a-z-]+)\) from "([^"]*)/.exec(String(text ?? ''));
  return m ? `${kindLabel(m[1])} from ${m[2]}` : '';
}

/** A session's last message as one line for lists. The hub's preview of a session delivery ends inside the hub's own header. */
export const lastLine = (last) => (last?.kind === 'collab' && collabTitle(last.preview)) || plain(last?.preview);

export function summaryIsStale(session, at = Date.now()) {
  const sum = session.summary;
  if (!sum || session.status !== 'working') return false;
  return (sum.liveStatus && sum.liveStatus !== session.status && (session.statusAt || 0) > (sum.sourceAt || sum.ts))
    || ((session.lastEventAt || 0) > (sum.sourceAt || sum.ts || 0) && at - (sum.sourceAt || sum.ts || 0) >= ACTIVE_SUMMARY_INTERVAL_MS);
}
