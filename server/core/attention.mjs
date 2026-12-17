/** Last recorded activity for the session a run is waiting on, not time spent doing useful work. */
export function stallActivity(run, sessions) {
  return Math.max(run.expecting?.since || 0, sessions[run.expecting?.sessionId]?.lastEventAt || 0);
}

/** Resolve only conditions whose current state proves they are over. Keep the historical alert. */
export function attentionResolutions(alerts, sessions, runs) {
  const resolutions = new Map();
  const activeSummaries = new Set();
  for (const a of [...alerts].sort((a, b) => b.ts - a.ts)) {
    if (a.resolved) continue;
    const s = sessions[a.sessionId], r = runs[a.runId], key = a.key || '';
    let by;
    if (s?.helper) by = 'helper-hidden';
    else if (key.startsWith('needs-human:') && s) {
      if (s.status === 'ended') by = 'session-ended';
      else if ((s.summary?.sourceAt ?? s.summary?.ts) >= a.ts && !s.summary.needsHuman) by = 'summary-cleared';
      else if (activeSummaries.has(s.id)) by = 'attention-superseded';
      else activeSummaries.add(s.id);
    } else if (key.startsWith(`launch-link:${r?.id}:`) && r) {
      const role = key.slice(`launch-link:${r.id}:`.length);
      if (r.launch?.[role]?.state === 'registered') by = 'session-registered';
      else if (r.status !== 'starting') by = 'startup-finished';
    } else if (r && (key.startsWith(`connect:${r.id}:`) || key.startsWith(`mcp-connect:${r.id}:`))) {
      // Registration alone is insufficient. The probe must belong to this session and role.
      const role = key.split(':')[2];
      const cap = r.capabilities?.[role];
      if (cap?.sessionId === a.sessionId && cap.verifiedAt >= a.ts && !cap.revokedAt) by = 'verified';
      else if (['stopped', 'done', 'failed'].includes(r.status) || (r.bindings?.[role] && r.bindings[role] !== a.sessionId)) by = 'run-progressed';
    } else if (s && key === `codex-queue-ended:${s.id}:${a.runId}`) {
      if (s.codexQueued?.some(q => q.state === 'started' && q.items.some(i => i.runId === a.runId && i.ended))) by = 'codex-queue-started';
    } else if (s && key.startsWith(`unreachable:${s.id}:`)) {
      const id = Number(key.slice(`unreachable:${s.id}:`.length));
      const message = s.messages?.find(m => m.id === id);
      if (message?.deliveredAt) by = 'message-delivered';
      else if (['superseded', 'cancelled'].includes(message?.transport) || ['stopped', 'done', 'failed'].includes(r?.status)) by = 'run-progressed';
    } else if (key.startsWith('turn-failed:')) {
      // Tool callbacks, startup messages and a retry being sent are not evidence of a successful reply.
      if (s?.messages?.some(m => m.kind === 'assistant' && m.ts > a.ts && !m.meta?.launchReady && m.text?.trim())) by = 'turn-recovered';
      else if (['stopped', 'done', 'failed'].includes(r?.status)) by = 'run-progressed';
    } else if (key.startsWith('gate:') && r) {
      if (r.status !== 'paused' || !r.gate || r.gate.kind === 'checks' || key !== `gate:${r.id}:${r.gate.since}`) by = 'review-finished';
    } else if (key.startsWith('workspace-gate:') && r) {
      if (r.status !== 'paused' || r.gate?.kind !== 'workspace' || key !== `workspace-gate:${r.id}:${r.gate.since}`) by = 'workspace-gate-finished';
    } else if (key.startsWith('stall:') && r) {
      const prefix = `stall:${r.id}:${r.expecting?.since}`;
      if (r.status !== 'running' || !r.expecting || (key !== prefix && !key.startsWith(prefix + ':'))) by = 'run-progressed';
      else if (stallActivity(r, sessions) > a.ts) by = 'session-progressed';
    } else if (key.startsWith('perm:') && s && (s.status === 'ended' || (s.lastEventAt >= a.ts && s.attention?.type !== 'permission_prompt'))) {
      by = 'permission-cleared';
    }
    if (by) resolutions.set(a.id, by);
  }
  return resolutions;
}
