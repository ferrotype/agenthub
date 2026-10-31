// Shared by the check-resolution tests: a small implementer / reviewer flow driven through hooks on an isolated hub.
import assert from 'node:assert/strict';
import { openFailures } from '../server/flows/checks.mjs';

export const runOf = (st, id) => st.runs.find((x) => x.id === id);
export const pending = (st, sid) => (st.sessions.find((x) => x.id === sid)?.pendingCount || 0) >= 1;
export const openOf = (r) => openFailures(r.checkState);
export const checkAlerts = (st, runId) => st.alerts.filter((a) => a.runId === runId && a.check);

/** implementer / reviewer loop; `implement` and `fix` run `checks`; the reviewer approves with APPROVED. */
export function flow(id, checks, defs) {
  return {
    id, name: `Check test ${id}`, roles: { implementer: { label: 'Implementer' }, reviewer: { label: 'Reviewer' } }, params: { task: { type: 'text', default: '' } },
    checks: defs,
    steps: [
      { id: 'implement', role: 'implementer', prompt: 'implement {{params.task}}', checks, next: 'review' },
      { id: 'review', role: 'reviewer', prompt: 'review {{message}} {{checks}}', route: { verdict: [{ pattern: '^APPROVED', to: 'finish' }, { pattern: 'CHANGES', to: 'fix' }], default: 'fix' } },
      { id: 'fix', role: 'implementer', prompt: 'fix {{message}}', checks, next: 'review' },
      { id: 'finish', role: 'implementer', prompt: 'approved, wrap up', terminal: true, outcome: 'approved' },
      { id: 'giveup', role: 'implementer', terminal: true, outcome: 'failed' },
    ],
  };
}
export const SHELL = { tests: { type: 'shell', label: 'Tests pass', command: 'test -f pass.flag' }, lint: { type: 'shell', label: 'Lint', command: 'test -f lint.flag' } };

let n = 0;
export async function setup(H, flowDef, params = {}) {
  assert.equal((await H.api(`/api/flows/${flowDef.id}`, flowDef, 'PUT')).status, 200);
  const I = `ci${++n}`, R = `cr${n}`;
  await H.hook('claude', I, 'SessionStart', { source: 'startup' }); await H.hook('codex', R, 'SessionStart', { source: 'startup' });
  const run = (await H.api('/api/runs', { flowId: flowDef.id, bindings: { implementer: `claude:${I}`, reviewer: `codex:${R}` }, params })).body;
  assert.ok(run.id, JSON.stringify(run));
  return { run, I: `claude:${I}`, R: `codex:${R}`, i: I, r: R };
}
/** Wait for the step prompt, take it and end the turn; then wait for `until`. */
export async function answer(H, runId, sid, step, text, until, extra = {}) {
  const [agent, raw] = sid.split(':');
  const st = await H.until((s) => runOf(s, runId)?.step === step && pending(s, sid));
  assert.ok(pending(st, sid), `prompt of ${step} reached ${sid}`);
  await H.hook(agent, raw, 'UserPromptSubmit', { prompt: `p-${step}-${Date.now()}`, ...extra });
  await H.hook(agent, raw, 'Stop', { last_assistant_message: text, ...extra });
  return runOf(await H.until((s) => until(runOf(s, runId), s), 10000), runId);
}
export const checksDone = (k) => (r) => r.history.filter((h) => h.event === 'checks').length >= k;
