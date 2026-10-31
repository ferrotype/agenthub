// A simulated Claude "main" (driven over the hook endpoints) paired with a REAL Codex reviewer.
// Env: HUB (default http://127.0.0.1:4778), SIM_CWD (repo with the planted bug, see run script)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const HUB = process.env.HUB || 'http://127.0.0.1:4778';
const repo = process.env.SIM_CWD;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = async (p, body, method = body ? 'POST' : 'GET') => { const r = await fetch(`${HUB}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const hook = (agent, sid, ev, extra = {}) => j(`/hook/${agent}`, { session_id: sid, cwd: repo, hook_event_name: ev, transcript_path: '/nonexistent', permission_mode: 'default', ...extra });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const M = `sim-main-${Date.now()}`;
await hook('claude', M, 'SessionStart', { source: 'startup', model: 'sim' });
let codexId = null;
let lastSeen = [];
for (let i = 0; i < 120 && !codexId; i++) {
  try {
    const st = await j('/api/state');
    lastSeen = (st.sessions || []).filter((s) => s.agent === 'codex').map((s) => `${s.sessionId.slice(0, 8)}:${s.status}:${s.cwd === repo ? 'repo' : 'other'}`);
    const c = (st.sessions || []).find((s) => s.agent === 'codex' && (s.status === 'idle' || s.status === 'working') && !s.sessionId.startsWith('sim-') && s.cwd === repo);
    if (c) codexId = c.id;
  } catch (err) { log('state fetch failed:', err.message); }
  if (!codexId) await sleep(1000);
}
if (!codexId) { log('FINAL: no codex session in the repo found after 120s; codex sessions seen:', lastSeen.join(' ') || 'none'); process.exit(1); }
const pair = await j('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${M}`, reviewer: codexId }, params: { task: '', maxRounds: 3, testCommand: 'node --test' } });
if (!pair.id) { log('FINAL: could not start run', JSON.stringify(pair)); process.exit(1); }
log('run', pair.id, 'implementer', M, 'reviewer', codexId);
await hook('claude', M, 'UserPromptSubmit', { prompt: 'implement greet(name) with a test' });
await hook('claude', M, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: path.join(repo, 'greet.js') } });
let msg = 'Implemented greet(name) in greet.js and a test in greet.test.js (run: node --test). Files are staged. Ready for review.';
for (let round = 1; round <= 3; round++) {
  const t0 = Date.now();
  log(`round ${round}: main ends its turn and waits for the reviewer…`);
  const r = await hook('claude', M, 'Stop', { last_assistant_message: msg, stop_hook_active: round > 1 });
  log(`round ${round}: main released after ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  console.log('--- message delivered to main ---\n' + (r.reason || JSON.stringify(r)) + '\n--- end ---');
  if (!r.decision) { log('FINAL: main was not blocked (pair ended or hold expired)'); break; }
  if (/APPROVED the work/.test(r.reason)) { log('FINAL: APPROVED'); await hook('claude', M, 'Stop', { last_assistant_message: 'Done, all approved.', stop_hook_active: true }); break; }
  if (/review loop stopped/i.test(r.reason)) { log('FINAL: EXHAUSTED'); break; }
  // "fix" for real so the next review can approve
  fs.writeFileSync(path.join(repo, 'greet.js'), "export function greet(name) {\n  return `Hello, ${name}!`;\n}\n");
  execFileSync('git', ['add', 'greet.js'], { cwd: repo });
  await hook('claude', M, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: path.join(repo, 'greet.js') } });
  msg = 'Fixed: greet() referenced an undefined variable (nam → name) and the template string now interpolates correctly; `node --test` passes. Ready for re-review.';
}
const st = await j('/api/state');
const p = (st.runs || []).find((x) => x.id === pair.id);
log('run state:', p?.status, p?.outcome, 'step', p?.step, 'visits', JSON.stringify(p?.visits));
for (const h of p?.history || []) if (h.event === 'routed' || h.event === 'checks') console.log('  run history:', h.event, h.step, h.route ? `→ ${h.route.to} by ${h.route.by}` : (h.checks || []).map((c) => `${c.id}=${c.skipped ? 'skip' : c.pass}`).join(','));
await hook('claude', M, 'SessionEnd', { reason: 'other' });
