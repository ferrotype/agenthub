// Leaves a live implement-review run in the "implementer held, reviewer has a queued request" state
// for manual UI testing. Ctrl-C (or stopping the run from the UI) ends it. Usage: SIM_CWD=<repo> node test/sim/sim-hold.mjs
const HUB = process.argv[2] || 'http://127.0.0.1:4777';
const cwd = process.env.SIM_CWD || process.cwd();
const j = async (p, body, method = body ? 'POST' : 'GET') => { const r = await fetch(`${HUB}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); try { return JSON.parse(t); } catch { return t; } };
const hook = (agent, sid, ev, extra = {}) => j(`/hook/${agent}`, { session_id: sid, cwd, hook_event_name: ev, transcript_path: '/nonexistent', permission_mode: 'default', model: 'sim-model', ...extra });
const A = `sim-impl-ui`, B = `sim-rev-ui`;
await hook('claude', A, 'SessionStart', { source: 'startup', session_title: 'Sim implementer (UI test)' });
await hook('codex', B, 'SessionStart', { source: 'startup' });
await j(`/api/sessions/codex:${B}/name`, { name: 'Sim reviewer (UI test)' });
const run = await j('/api/runs', { flowId: 'implement-review', bindings: { implementer: `claude:${A}`, reviewer: `codex:${B}` }, params: { task: 'Add greet(name) with a test', maxRounds: 3, testCommand: 'node --test' } });
console.log('run', run.id, run.status);
await hook('claude', A, 'UserPromptSubmit', { prompt: 'go' });
await hook('claude', A, 'PostToolUse', { tool_name: 'Write', tool_input: { file_path: `${cwd}/greet.js` } });
await hook('claude', A, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'node --test' } });
console.log('implementer ending its turn (will be held)…');
const r = await hook('claude', A, 'Stop', { last_assistant_message: 'Implemented greet(name) in greet.js and a test in greet.test.js. Ready for review.' });
console.log('implementer released with:', JSON.stringify(r).slice(0, 200));
