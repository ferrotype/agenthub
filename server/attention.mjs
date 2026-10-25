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
