// Exercises the LLM check (plan-has-steps) and the LLM router (review without a verdict line).
const HUB = process.argv[2] || 'http://127.0.0.1:4777';
const cwd = process.env.SIM_CWD || process.cwd();
const j = async (p, body, method = body ? 'POST' : 'GET') => { const r = await fetch(`${HUB}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const hook = (agent, sid, ev, extra = {}) => j(`/hook/${agent}`, { session_id: sid, cwd, hook_event_name: ev, transcript_path: '/nonexistent', permission_mode: 'default', model: 'sim', ...extra });
const assert = (c, msg) => { if (!c) { console.error('FAIL:', msg); process.exitCode = 1; } else console.log('ok  :', msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 60000) => { const t0 = Date.now(); let st; while (Date.now() - t0 < ms) { st = await j('/api/state'); if (pred(st)) return st; await sleep(200); } return st; };
const P = `sim-plan-${Date.now()}`, I = `sim-impl-${Date.now()}`, R = `sim-rev-${Date.now()}`;
for (const [a, s] of [['codex', P], ['claude', I], ['codex', R]]) await hook(a, s, 'SessionStart', { source: 'startup' });
const run = await j('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: `codex:${P}`, implementer: `claude:${I}`, reviewer: `codex:${R}` }, params: { task: 'Add greet(name) returning "Hello, <name>!" with a test', maxRounds: 2 } });
assert(run.status === 'running' && run.step === 'plan', `run ${run.id} at ${run.step}`);
await hook('codex', P, 'UserPromptSubmit', { prompt: 'plan' });
// 1) a vague plan → LLM check fails → replan
let t0 = Date.now();
let r = await hook('codex', P, 'Stop', { last_assistant_message: 'I will just do it, should be easy.' });
assert(r.decision === 'block' && /plan check failed/i.test(r.reason), `vague plan rejected by the LLM check and sent back to the planner (${((Date.now() - t0) / 1000).toFixed(1)}s): ${(r.reason || '').split('\n')[1]?.slice(0, 120)}`);
// 2) a concrete plan → check passes → implementer gets it; planner is held
t0 = Date.now();
const planStop = hook('codex', P, 'Stop', { last_assistant_message: '1. Create greet.js exporting greet(name) that returns `Hello, ${name}!`.\n2. Add greet.test.js using node:test asserting greet("Ana") === "Hello, Ana!".\n3. Verify with `node --test`.\nRisk: none; no existing callers.', stop_hook_active: true });
await until((s) => s.sessions.find((x) => x.id === `codex:${P}`)?.status === 'waiting');
let st = await j('/api/state'); let RUN = st.runs.find((x) => x.id === run.id);
assert(RUN.step === 'implement', `concrete plan accepted (${((Date.now() - t0) / 1000).toFixed(1)}s); run at step ${RUN.step}; checks: ${RUN.history.filter((h) => h.event === 'checks').map((h) => h.checks.map((c) => `${c.id}=${c.skipped ? 'skip' : c.pass}`).join(',')).join(' | ')}`);
let i = await j(`/api/sessions/claude:${I}`);
assert(i.outbox.length === 1 && /Plan from the planner/.test(i.outbox[0].text), 'implementer received the plan (queued until its next prompt)');
await hook('claude', I, 'UserPromptSubmit', { prompt: 'go' });
const implStop = hook('claude', I, 'Stop', { last_assistant_message: 'Implemented greet.js and greet.test.js as planned; node --test passes.' });
await until((s) => s.sessions.find((x) => x.id === `claude:${I}`)?.status === 'waiting');
await hook('codex', R, 'UserPromptSubmit', { prompt: 'review' });
// 3) review WITHOUT a verdict line → LLM router must decide
t0 = Date.now();
const revStop = hook('codex', R, 'Stop', { last_assistant_message: 'I went through greet.js and the test. The implementation matches the plan, the template string is correct and the test covers the happy path. I have no blocking findings; ship it.' });
const implBack = await implStop;
assert(implBack.decision === 'block' && /APPROVED/.test(implBack.reason), `router treated the verdict-less review as approval (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
st = await j('/api/state'); RUN = st.runs.find((x) => x.id === run.id);
const routed = RUN.history.filter((h) => h.event === 'routed').map((h) => `${h.step}→${h.route.to}(${h.route.by}${h.route.reason ? ': ' + h.route.reason.slice(0, 60) : ''})`);
assert(RUN.status === 'done' && RUN.outcome === 'approved' && routed.some((x) => /review→finish\(llm/.test(x)), `run ${RUN.status}/${RUN.outcome}; routes: ${routed.join(' | ')}`);
const planBack = await planStop; assert(JSON.stringify(planBack) === '{}', 'planner released when the run ended');
assert(JSON.stringify(await revStop) === '{}', 'reviewer not held after approval');
await hook('claude', I, 'Stop', { last_assistant_message: 'Done.', stop_hook_active: true });
for (const [a, s] of [['codex', P], ['claude', I], ['codex', R]]) await hook(a, s, 'SessionEnd', { reason: 'other' });
console.log('llm stats:', (await j('/api/llm')).calls, 'calls, $' + (await j('/api/llm')).cost.toFixed(4));
console.log(process.exitCode ? 'SMART FAILED' : 'SMART PASSED');
