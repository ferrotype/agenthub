// Simulated implement-review RUN (v2 flows API) against a running hub. Both "agents" are driven
// through the hook endpoints; the shell check runs for real in SIM_CWD.
import fs from 'node:fs';
import path from 'node:path';
const HUB = process.argv[2] || 'http://127.0.0.1:4777';
const cwd = process.env.SIM_CWD || process.cwd();
const j = async (p, body, method = body ? 'POST' : 'GET') => { const r = await fetch(`${HUB}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const hook = (agent, sid, ev, extra = {}) => j(`/hook/${agent}`, { session_id: sid, cwd, hook_event_name: ev, transcript_path: '/nonexistent', permission_mode: 'default', model: 'sim', ...extra });
const assert = (c, msg) => { if (!c) { console.error('FAIL:', msg); process.exitCode = 1; } else console.log('ok  :', msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 15000) => { const t0 = Date.now(); let st; while (Date.now() - t0 < ms) { st = await j('/api/state'); if (pred(st)) return st; await sleep(150); } return st; };

const A = `sim-impl-${Date.now()}`, B = `sim-rev-${Date.now()}`;
fs.writeFileSync(path.join(cwd, 'greet.js'), 'export function greet(name) {\n  return "Hello, " + nam;\n}\n'); // plant the bug
await hook('claude', A, 'SessionStart', { source: 'startup' });
await hook('codex', B, 'SessionStart', { source: 'startup' });
const run = await j('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${A}`, reviewer: `codex:${B}` }, params: { task: 'Add greet(name)', maxRounds: 3, testCommand: 'node --test' } });
assert(run.id && run.status === 'running' && run.step === 'implement', `run ${run.id} started at step ${run.step}`);
let a = await j(`/api/sessions/claude:${A}`);
assert(a.outbox.length === 1 && a.outbox[0].text.includes('IMPLEMENTER'), 'kickoff queued for the implementer');
let r = await hook('claude', A, 'UserPromptSubmit', { prompt: 'go' });
assert(r.hookSpecificOutput?.additionalContext?.includes('Add greet(name)'), 'kickoff injected at next prompt');

// implementer finishes (bug still there) → shell check runs (fails) → review requested; implementer held
const stop1 = hook('claude', A, 'Stop', { last_assistant_message: 'Implemented greet(name) in greet.js with a test. Ready for review.' });
let st = await until((s) => s.sessions.find((x) => x.id === `claude:${A}`)?.status === 'waiting', 30000);
assert(st.sessions.find((x) => x.id === `claude:${A}`)?.status === 'waiting', 'implementer waiting (held) while reviewer works');
let runs = await j('/api/runs'); let R = runs.find((x) => x.id === run.id);
assert(R.step === 'review' && R.visits.review === 1, `run at step ${R.step} (review visits ${R.visits.review})`);
const checks = R.history.find((h) => h.event === 'checks')?.checks || [];
assert(checks.some((c) => c.id === 'tests' && c.pass === false), `shell check ran and failed as expected: ${checks.map((c) => `${c.id}=${c.skipped ? 'skip' : c.pass}`).join(',')}`);
let b = await j(`/api/sessions/codex:${B}`);
assert(b.outbox.length === 1 && /Tests pass: FAIL/.test(b.outbox[0].text), 'review request (with failing check) queued for reviewer');

// reviewer reads it at its next prompt and requests changes → feedback to implementer; reviewer held
r = await hook('codex', B, 'UserPromptSubmit', { prompt: 'review' });
assert(r.hookSpecificOutput?.additionalContext?.includes('round 1'), 'review request injected into reviewer');
const revStop1 = hook('codex', B, 'Stop', { last_assistant_message: 'CHANGES REQUESTED\n1. greet.js:2 `nam` is undefined; use the `name` argument and add the exclamation mark the test expects.' });
const m1 = await stop1;
assert(m1.decision === 'block' && /CHANGES REQUESTED/.test(m1.reason), 'implementer released with the review');
st = await until((s) => s.sessions.find((x) => x.id === `codex:${B}`)?.status === 'waiting');
assert(st.sessions.find((x) => x.id === `codex:${B}`)?.status === 'waiting', 'reviewer waiting for the fix');

// implementer fixes for real → check passes → reviewer gets round 2 → approves
fs.writeFileSync(path.join(cwd, 'greet.js'), 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n');
const stop2 = hook('claude', A, 'Stop', { last_assistant_message: 'Fixed: greet() now uses the name argument; node --test passes.', stop_hook_active: true });
const r1 = await revStop1;
assert(r1.decision === 'block' && /round 2/.test(r1.reason) && /Tests pass: PASS/.test(r1.reason), 'reviewer released with round-2 request showing passing check');
await until((s) => s.sessions.find((x) => x.id === `claude:${A}`)?.status === 'waiting');
const revStop2 = await hook('codex', B, 'Stop', { last_assistant_message: 'APPROVED\nLooks correct now.', stop_hook_active: true });
const m2 = await stop2;
assert(m2.decision === 'block' && /APPROVED/.test(m2.reason), 'implementer released with approval');
assert(JSON.stringify(revStop2) === '{}', 'reviewer not held after approval');
runs = await j('/api/runs'); R = runs.find((x) => x.id === run.id);
assert(R.status === 'done' && R.outcome === 'approved', `run finished: ${R.status}/${R.outcome}, routes: ${R.history.filter((h) => h.event === 'routed').map((h) => `${h.step}→${h.route.to}(${h.route.by})`).join(' ')}`);
await hook('claude', A, 'Stop', { last_assistant_message: 'All done.', stop_hook_active: true });

// give the brain a moment (debounced 4s + model latency), then look at eval/summary/digest
await sleep(9000);
a = await j(`/api/sessions/claude:${A}`);
const evald = a.messages.filter((m) => m.kind === 'assistant' && m.eval);
console.log('llm evals on implementer messages:', evald.map((m) => `[${m.eval.state}] ${m.eval.gist}`));
console.log('implementer summary:', a.summary);
st = await j('/api/state');
console.log('llm:', st.hub.llm.enabled, st.hub.llm.model, 'calls', st.hub.llm.calls, 'cost $' + st.hub.llm.cost.toFixed(4));
console.log('repos:', st.repos.map((x) => `${x.name} (${x.worktrees.length} worktrees, pr ${x.pr?.number || '-'})`).join('; '));
console.log('alerts:', st.alerts.slice(0, 5).map((x) => `${x.level}: ${x.title}`));
await hook('claude', A, 'SessionEnd', { reason: 'other' });
await hook('codex', B, 'SessionEnd', { reason: 'other' });
console.log(process.exitCode ? 'SIM RUN FAILED' : 'SIM RUN PASSED');
