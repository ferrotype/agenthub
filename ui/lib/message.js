import { ACTIVE_SUMMARY_INTERVAL_MS } from './constants.js';

/** Archive labels use persisted provenance, never a prefix in the message text. */
export function messagePresentation(it) {
  const meta = it.meta || {};
  const hub = it.source === 'hub';
  const automatic = hub && !!meta.runId && ['step', 'final', 'kickoff'].includes(meta.type);
  const manual = hub && (meta.type === 'manual' || meta.from === 'ui');
  const startup = it.kind === 'user' && meta.launchPrompt === true;
  const label = automatic ? (meta.type === 'final' ? 'Flow completion' : meta.from ? 'Flow handoff' : 'Flow prompt')
    : manual ? 'Coordinator message' : hub ? 'Hub message'
      : it.kind === 'assistant' ? (it.meta?.launchReady ? 'Startup reply' : it.text?.trim() ? 'Final reply' : 'Reply unavailable')
        : it.kind === 'progress' ? 'Progress' : it.kind === 'user' ? (startup ? 'Startup prompt' : 'Prompt') : it.kind;
  // Older archives retain the queue transport after takeOutbox: deliveredAt is authoritative.
  const delivery = !hub ? null : ['cancelled', 'superseded'].includes(it.transport) ? it.transport
    : it.deliveredAt ? 'delivered' : 'queued';
  return { automatic, manual, hub, label, delivery, icon: automatic ? 'flows' : hub ? 'hub' : startup ? 'terminal' : 'conversations' };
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

export function summaryIsStale(session, at = Date.now()) {
  const sum = session.summary;
  if (!sum || session.status !== 'working') return false;
  return (sum.liveStatus && sum.liveStatus !== session.status && (session.statusAt || 0) > (sum.sourceAt || sum.ts))
    || ((session.lastEventAt || 0) > (sum.sourceAt || sum.ts || 0) && at - (sum.sourceAt || sum.ts || 0) >= ACTIVE_SUMMARY_INTERVAL_MS);
}
