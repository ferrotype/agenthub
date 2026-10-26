/** What a check retry did, in words: from the effects the hub applied (POST /api/runs/:id/retry-checks), not from raw verdicts. */
export function retrySummary(value) {
  const base = summarize(value);
  const checks = Array.isArray(value?.checks) ? value.checks : [];
  const ws = checks.length && checks.every((c) => c.verifies === 'workspace');
  const msg = checks.length && checks.every((c) => c.verifies === 'message');
  return ws ? { ...base, text: `Ran again on the current code. ${base.text}` } : msg ? { ...base, text: `Re-validated the recorded turn. ${base.text}` } : base;
}

function summarize(value) {
  const effects = Array.isArray(value?.effects) ? value.effects : [];
  const n = (e) => effects.filter((x) => x.effect === e).length;
  const plural = (k, one) => `${k} ${one}${k === 1 ? '' : 's'}`;
  if (n('failed')) return { kind: 'error', text: `${plural(n('failed'), 'check')} failed again; the failure stays unresolved.` };
  if (n('unmatched')) return { kind: 'error', text: 'It passed here, but the recorded failure ran somewhere the hub cannot match (an older run); it stays unresolved. Waive it with a reason once you have checked it.' };
  if (n('stale')) return { kind: 'error', text: 'Ignored: a newer result of this check was already recorded, so this older evidence changes nothing.' };
  const resolved = effects.filter((x) => x.effect === 'resolved');
  if (resolved.length) {
    const accepted = resolved.filter((x) => x.by === 'accepted').length;
    return { kind: 'ok', text: accepted === resolved.length ? 'Resolved: the answer is plain text, which this optional format check accepts.' : `Passed: ${plural(resolved.length, 'failure')} resolved.` };
  }
  // An optional format check that found no block accepted the answer: nothing was evaluated, so it is not a pass.
  if (effects.some((x) => x.effect === 'passed' && x.by === 'accepted') && !effects.some((x) => x.effect === 'passed' && x.by !== 'accepted')) return { kind: 'ok', text: 'Accepted: the answer has no JSON block, which this optional format check allows; nothing was unresolved.' };
  if (n('skipped') && !n('passed')) return { kind: 'error', text: 'No verdict (skipped): nothing changed.' };
  return { kind: 'ok', text: 'Passed; there was no unresolved failure of this check.' };
}
