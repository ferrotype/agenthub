import { startCodeHub as startHub } from '../code-fixture.mjs';
// MCP role identity and the bridge (docs/api.md: MCP): enrollment tokens in the startup prompt, connect once for a
// handle, the probe that releases the first instruction, handle-scoped reads and writes, revocation on swap and end,
// the launched role's READY prompt, and a real stdio round trip through the bridge with the MCP SDK client.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const plan = (title, n = 2) => ({ schema: 'plan.v1', title, goal: 'Make the thing work end to end.', assumptions: ['tests exist'], steps: Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}`, title: `Step ${i + 1} ${title}`, files: [{ path: `src/f${i + 1}.js`, change: 'edit it' }], details: 'do the thing', verify: 'npm test', dependsOn: i ? [`s${i}`] : [] })), verification: ['npm test'], risks: [{ risk: 'none', mitigation: 'n/a' }], openQuestions: [] });
const review = (verdict, subject, items) => ({ schema: 'review.v1', subject, verdict, summary: 'Summary of this review.', items, notes: null });
const item = (id, severity, extra = {}) => ({ id, severity, kind: 'scope', file: null, lines: null, step: null, title: `Finding ${id}`, detail: 'Something to change here.', suggestion: 'Change it.', ...extra });

const runOf = (st, id) => st.runs.find((x) => x.id === id);
const pendingCount = (st, sid) => st.sessions.find((x) => x.id === sid)?.pendingCount || 0;
const outboxOf = async (H, sid) => (await H.api(`/api/sessions/${sid}`)).body.outbox;
const tokenIn = (text) => (String(text).match(/agenthub-enroll:[A-Za-z0-9_.-]+/) || [])[0] || null;
/** The newest token in a session's outbox (an earlier handoff may still be queued). */
const lastTokenIn = (text) => (String(text).match(/agenthub-enroll:[A-Za-z0-9_.-]+/g) || []).at(-1) || null;
const credential = crypto.randomBytes(32).toString('hex');

/** A hub whose home carries the bridge credential (what `agenthub mcp install` writes). */
async function hubWithCredential(extra = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-'));
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 });
  const H = await startHub({ home, ...extra });
  const client = async (p, body, method = body ? 'POST' : 'GET', handle = null) => {
    const r = await fetch(`${H.base}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, ...(handle ? { 'x-agenthub-session': handle } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  return { H, home, hubHome: path.join(home, 'hub'), client };
}

test('bridge enrolls the calling Claude and Codex sessions from hook tickets, replays handles and scopes peer/cancel tools', async () => {
  const { H, home, hubHome } = await hubWithCredential();
  let mcp;
  try {
    const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'), '--home', hubHome], env: { ...process.env, AGENTHUB_URL: H.base }, stderr: 'pipe' });
    mcp = new Client({ name: 'agenthub-bootstrap-test', version: '1' });
    await mcp.connect(transport);
    fs.writeFileSync(path.join(home, 'inventory.json'), JSON.stringify({ task: 'astra-capabilities-mcp-enrollment', paths: [home], processes: [H.child.pid, transport.pid].filter(Boolean), sessions: ['claude:bridge-enroll-claude', 'codex:bridge-enroll-codex'], liveHubUsed: false, cleanup: 'Close bridge and stop fixture hub, then remove this exact home.' }));
    const call = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args });
      return { error: !!r.isError, body: r.structuredContent ?? JSON.parse(r.content[0].text) };
    };
    const tools = (await mcp.listTools()).tools;
    for (const name of ['agenthub_agent_enroll', 'agenthub_agent_peers', 'agenthub_agent_cancel']) assert.ok(tools.some(tool => tool.name === name));
    assert.equal(tools.find(tool => tool.name === 'agenthub_agent_spawn').inputSchema.properties.name.maxLength, 80);
    assert.equal(tools.find(tool => tool.name === 'agenthub_agent_enroll').inputSchema.properties.handle, undefined);
    assert.equal((await call('agenthub_agent_enroll', { requestId: 'missing-ticket' })).body.code, 'invalid_arguments');
    assert.equal((await call('agenthub_agent_peers', {})).body.code, 'invalid_arguments');
    const enrolled = [];
    for (const runtime of ['claude', 'codex']) {
      const sid = `bridge-enroll-${runtime}`;
      const hook = await H.hook(runtime, sid, 'SessionStart', { source: 'startup' });
      const context = hook.body.hookSpecificOutput?.additionalContext || '';
      const ticket = context.match(/agenthub-bootstrap:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)?.[0];
      assert.ok(ticket, `${runtime} hook supplies its enrollment ticket`);
      const secondHook = await H.hook(runtime, sid, 'UserPromptSubmit', { prompt: 'Before enrollment' });
      const unusedTicket = secondHook.body.hookSpecificOutput?.additionalContext?.match(/agenthub-bootstrap:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)?.[0];
      assert.ok(unusedTicket);
      const r = await call('agenthub_agent_enroll', { ticket, requestId: `enroll-${runtime}` });
      assert.equal(r.error, false, JSON.stringify(r.body));
      assert.equal(r.body.sessionId, `${runtime}:${sid}`); assert.equal(r.body.agent.role, 'coordinator');
      assert.equal(r.body.requirements.probe, false); assert.deepEqual(r.body.clientCapabilities, ['instruction_read', 'session_links']);
      assert.deepEqual(r.body.tasks, []);
      assert.match(r.body.instructions, /agenthub_agent_peers/);
      assert.match(r.body.instructions, /agenthub_agent_cancel/);
      const again = await call('agenthub_agent_enroll', { ticket, requestId: `enroll-${runtime}` });
      assert.equal(again.error, false); assert.equal(again.body.replayed, true); assert.equal(again.body.handle, r.body.handle);
      const copied = await call('agenthub_agent_enroll', { ticket: unusedTicket, requestId: `copied-${runtime}` });
      assert.equal(copied.error, true); assert.equal(copied.body.code, 'bootstrap_connected');
      assert.equal(JSON.stringify(copied.body).includes(r.body.handle), false);
      const connectedHook = await H.hook(runtime, sid, 'UserPromptSubmit', { prompt: 'Already enrolled' });
      assert.doesNotMatch(JSON.stringify(connectedHook.body), /agenthub-bootstrap:/);
      const status = await call('agenthub_agent_status', { handle: r.body.handle });
      assert.equal(status.error, false); assert.equal(status.body.id, r.body.agent.id); assert.deepEqual(status.body.tasks, []);
      const roster = await call('agenthub_agent_peers', { handle: r.body.handle });
      assert.equal(roster.error, false); assert.deepEqual(roster.body.items.map(item => item.id), [r.body.agent.id]);
      assert.equal(roster.body.items[0].sessionId, undefined); assert.equal(roster.body.items[0].pendingDeliveries, undefined);
      const forbidden = await call('agenthub_agent_cancel', { handle: r.body.handle, agentId: r.body.agent.id });
      assert.equal(forbidden.error, true); assert.equal(forbidden.body.code, 'wrong_agent');
      // Forward optional name to server validation, without starting a runtime process.
      const invalid = await call('agenthub_agent_spawn', { handle: r.body.handle, requestId: 'invalid-name', runtime, name: ' ', prompt: 'This must not launch.' });
      assert.equal(invalid.error, true); assert.equal(invalid.body.code, 'name');
      enrolled.push(r.body);
    }
    assert.notEqual(enrolled[0].handle, enrolled[1].handle, 'one shared bridge preserves both caller identities');
    const foreign = await call('agenthub_agent_cancel', { handle: enrolled[0].handle, agentId: enrolled[1].agent.id });
    assert.equal(foreign.error, true); assert.equal(foreign.body.code, 'wrong_agent');
    assert.equal((await H.api('/api/agents')).body.items.length, 2, 'retries and refused spawns/cancellations created no extra agents');
  } finally { await mcp?.close(); await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('MCP run: enrollment in the first prompt, connect once, the probe releases the instruction; handles are scoped, revoked on swap and end', async () => {
  const { H, hubHome, client } = await hubWithCredential();
  try {
    const P = 'mc-p', I = 'mc-i', R = 'mc-r';
    for (const [a, id] of [['claude', P], ['claude', I], ['codex', R]]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const bindings = { planner: `claude:${P}`, implementer: `claude:${I}`, reviewer: `codex:${R}` };
    // without the credential the transport is refused before anything starts
    const tokenFile = path.join(hubHome, 'mcp', 'client.token');
    const saved = fs.readFileSync(tokenFile); fs.unlinkSync(tokenFile);
    let r = await H.api('/api/runs', { flowId: 'plan-implement-review', bindings, params: { task: 'T' }, artifacts: 'mcp' });
    assert.equal(r.status, 400); assert.equal(r.body.code, 'mcp_not_installed');
    fs.writeFileSync(tokenFile, saved);
    assert.equal((await H.api('/api/runs', { flowId: 'plan-implement-review', bindings, params: { task: 'T' }, artifacts: 'telepathy' })).status, 400);
    assert.equal((await H.api('/api/state')).body.hub.mcp.configured, true);
    r = await H.api('/api/runs', { flowId: 'plan-implement-review', bindings, params: { task: 'T' }, artifacts: 'mcp' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const run = r.body;
    assert.equal(run.transport, 'mcp'); assert.equal(run.step, 'plan'); assert.equal(run.execution.state, 'open');
    assert.deepEqual(Object.keys(run.enrollment).sort(), ['implementer', 'planner', 'reviewer']);
    assert.equal(run.enrollment.planner.state, 'issued'); assert.equal(run.awaiting.role, 'planner'); assert.equal(run.awaiting.stepId, 'plan');
    assert.ok(run.history.some((h) => h.event === 'awaiting-connect' && h.role === 'planner'));
    // the planner holds its enrollment handoff, not the plan prompt
    let box = await outboxOf(H, `claude:${P}`);
    assert.equal(box.length, 1); assert.match(box[0].text, /agenthub_session_connect/); assert.doesNotMatch(box[0].text, /Investigate the repository/);
    const token = tokenIn(box[0].text); assert.ok(token, 'the token is in the handoff');
    assert.ok(!(await H.api(`/api/runs/${run.id}`)).body.history.some((h) => h.event === 'delivered' && h.step === 'plan'), 'the step prompt is held');
    // the client credential reaches the role-scoped API only, and needs a handle beyond connect
    assert.equal((await client('/api/mcp/whoami')).body.client, true);
    r = await client('/api/state'); assert.equal(r.status, 403); assert.equal(r.body.code, 'client_scope');
    r = await client('/api/artifacts', { schema: 'plan.v1', content: plan('x') }); assert.equal(r.status, 401); assert.equal(r.body.code, 'handle_required');
    assert.equal((await fetch(`${H.base}/api/state`, { headers: { authorization: 'Bearer nope' } })).status, 200, 'a tokenless hub still serves the owner on loopback');
    // connect: distinct refusals, one use, replay by requestId
    r = await client('/api/mcp/connect', { token: 'agenthub-enroll:exxxxxxxxxxxx.0123456789abcdef0123456789abcdef', requestId: 'x' }); assert.equal(r.status, 404); assert.equal(r.body.code, 'unknown_token');
    r = await client('/api/mcp/connect', { token }); assert.equal(r.status, 400); assert.equal(r.body.code, 'request_id');
    r = await client('/api/mcp/connect', { token, requestId: 'c1' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.role, 'planner'); assert.equal(r.body.sessionId, `claude:${P}`); assert.equal(r.body.replayed, false); assert.match(r.body.handle, /^agenthub-session:h[0-9a-f]+\./); assert.equal(r.body.requirements.probe, true);
    const hP = r.body.handle;
    r = await client('/api/mcp/connect', { token, requestId: 'c1' }); assert.equal(r.status, 200); assert.equal(r.body.replayed, true); assert.equal(r.body.handle, hP);
    r = await client('/api/mcp/connect', { token, requestId: 'c2' }); assert.equal(r.status, 409); assert.equal(r.body.code, 'already_used');
    let R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.enrollment.planner.state, 'connected'); assert.equal(R0.awaiting.role, 'planner', 'connected is not verified: the instruction still waits');
    assert.ok(R0.history.some((h) => h.event === 'mcp-connected' && h.role === 'planner'));
    // the handle names the role: context without a role parameter
    r = await client(`/api/runs/${run.id}/context`, null, 'GET', hP);
    assert.equal(r.status, 200); assert.equal(r.body.role, 'planner'); assert.equal(r.body.connection.verified, false); assert.equal(r.body.connection.awaiting, 'plan'); assert.deepEqual(r.body.execution.expects, [{ schema: 'plan.v1', strict: true }]);
    r = await client(`/api/runs/${run.id}/context?role=reviewer`, null, 'GET', hP); assert.equal(r.body.role, 'planner', 'a declared role cannot override the handle');
    // the probe: bounded, round-tripped, releases the held instruction
    r = await client('/api/mcp/probe', { payload: 'x'.repeat(5000) }, 'POST', hP); assert.equal(r.status, 400); assert.equal(r.body.code, 'probe_too_large');
    r = await client('/api/mcp/probe', { payload: 'hello ünïcode 🚀' }, 'POST', hP);
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.match(r.body.probeId, /^probe_/); assert.equal(r.body.echo, 'hello ünïcode 🚀'); assert.equal(r.body.hash, crypto.createHash('sha256').update('hello ünïcode 🚀').digest('hex')); assert.equal(r.body.verified.role, 'planner');
    const probeId = r.body.probeId;
    let st = await H.until((s) => pendingCount(s, `claude:${P}`) >= 2);
    R0 = runOf(st, run.id);
    assert.equal(R0.awaiting, null); assert.ok(R0.capabilities.planner.verifiedAt); assert.equal(R0.enrollment.planner.state, 'verified');
    box = await outboxOf(H, `claude:${P}`);
    const stepPrompt = box.find((it) => /PLANNER in flow run/.test(it.text));
    assert.ok(stepPrompt, 'the plan prompt was released'); assert.match(stepPrompt.text, /agenthub_artifact_publish/, 'the MCP blueprint, not the fenced-block one'); assert.doesNotMatch(stepPrompt.text, /end your final message with exactly one fenced/);
    assert.ok(R0.history.some((h) => h.event === 'released' && h.role === 'planner'));
    // a probe is not an artifact; publishing and completing go by the handle alone
    r = await client(`/api/runs/${run.id}/executions/current/complete`, { requestId: 'q1', artifactId: probeId }, 'POST', hP); assert.equal(r.status, 400); assert.equal(r.body.code, 'probe_not_artifact');
    r = await client('/api/artifacts', { schema: 'plan.v1', content: plan('By MCP', 3) }, 'POST', hP);
    assert.equal(r.status, 201, JSON.stringify(r.body)); const art = r.body.artifact; assert.equal(art.executionId, R0.execution.id); assert.equal(art.role, 'planner'); assert.equal(art.source, 'api');
    fs.mkdirSync(path.dirname(path.join(run.gitPlan.cwd, run.params.planFile)), { recursive: true });
    fs.writeFileSync(path.join(run.gitPlan.cwd, run.params.planFile), JSON.stringify(plan('By MCP', 3), null, 2));
    execFileSync('git', ['add', run.params.planFile], { cwd: run.gitPlan.cwd });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Commit reviewed plan'], { cwd: run.gitPlan.cwd });
    const planGit = { cwd: run.gitPlan.cwd, branch: run.gitPlan.branch, base: run.gitPlan.base, commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: run.gitPlan.cwd, encoding: 'utf8' }).trim() };
    r = await client(`/api/runs/${run.id}/executions/current/complete`, { requestId: 'q2', artifactId: art.id, summary: 'Published the plan.', git: planGit }, 'POST', hP);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    st = await H.until((s) => runOf(s, run.id)?.step === 'plan-review');
    R0 = runOf(st, run.id);
    assert.equal(R0.awaiting?.role, 'reviewer', 'the reviewer has not verified: its instruction waits');
    // the reviewer: its handoff, connect, probe; the released prompt carries a compact reference, not the whole plan
    const tR = tokenIn((await outboxOf(H, `codex:${R}`)).map((it) => it.text).join('\n')); assert.ok(tR);
    r = await client('/api/mcp/connect', { token: tR, requestId: 'r1' }); assert.equal(r.status, 200); const hR = r.body.handle; assert.equal(r.body.role, 'reviewer');
    r = await client('/api/mcp/probe', {}, 'POST', hR); assert.equal(r.status, 200);
    st = await H.until((s) => pendingCount(s, `codex:${R}`) >= 2);
    const reviewPrompt = (await outboxOf(H, `codex:${R}`)).find((it) => /REVIEWER in flow run/.test(it.text));
    assert.ok(reviewPrompt); assert.match(reviewPrompt.text, new RegExp(`Plan artifact ${art.id}`)); assert.match(reviewPrompt.text, /s1: Step 1 By MCP/); assert.match(reviewPrompt.text, /agenthub_artifact_get/); assert.doesNotMatch(reviewPrompt.text, /\*\*s1 — Step 1/, 'no full rendering in the handoff');
    r = await client(`/api/artifacts/${art.id}`, null, 'GET', hR); assert.equal(r.status, 200); assert.equal(r.body.content.title, 'By MCP');
    r = await client(`/api/artifacts/${art.id}/findings?limit=2`, null, 'GET', hR); assert.equal(r.status, 200); assert.equal(r.body.total, 3);
    // another run's handle cannot read this run's artifacts or Git review source
    for (const [a, id] of [['claude', 'mc-p2'], ['claude', 'mc-i2'], ['codex', 'mc-r2']]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const run2 = (await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: 'claude:mc-p2', implementer: 'claude:mc-i2', reviewer: 'codex:mc-r2' }, params: { task: 'T2' }, artifacts: 'mcp' })).body;
    const t2 = tokenIn((await outboxOf(H, 'claude:mc-p2'))[0].text);
    const h2 = (await client('/api/mcp/connect', { token: t2, requestId: 'p2' })).body.handle;
    r = await client(`/api/artifacts/${art.id}`, null, 'GET', h2); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_run');
    r = await client(`/api/runs/${run.id}/context`, null, 'GET', h2); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_run');
    for (const part of ['files', 'source', 'diff']) {
      r = await client(`/api/runs/${run.id}/review-${part}?execution=${R0.execution.id}&path=${encodeURIComponent(run.params.planFile)}`, null, 'GET', h2);
      assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_run');
    }
    await H.api(`/api/runs/${run2.id}/stop`, {});
    r = await client('/api/mcp/whoami', null, 'GET', h2); assert.equal(r.status, 410); assert.equal(r.body.code, 'run_ended');
    // the owner reissues: the old token and handle are gone, a new handoff goes out
    r = await H.api(`/api/runs/${run.id}/enroll`, { role: 'reviewer' });
    assert.equal(r.status, 200); assert.equal(r.body.enrollment.reviewer.state, 'issued'); assert.equal(r.body.capabilities.reviewer, null);
    r = await client('/api/mcp/whoami', null, 'GET', hR); assert.equal(r.status, 403); assert.equal(r.body.code, 'handle_revoked');
    const tR2 = lastTokenIn((await outboxOf(H, `codex:${R}`)).map((it) => it.text).join('\n')); assert.ok(tR2 && tR2 !== tR, 'a new token was sent');
    r = await client('/api/mcp/connect', { token: tR, requestId: 'r9' }); assert.equal(r.status, 409); assert.equal(r.body.code, 'already_used', 'a consumed token stays consumed');
    const hR2 = (await client('/api/mcp/connect', { token: tR2, requestId: 'r2' })).body.handle;
    // an unused token of a role that is re-enrolled is refused as reassigned
    const tI0 = tokenIn((await outboxOf(H, `claude:${I}`))[0].text); assert.ok(tI0);
    assert.equal((await H.api(`/api/runs/${run.id}/enroll`, { role: 'implementer' })).status, 200);
    r = await client('/api/mcp/connect', { token: tI0, requestId: 'i9' }); assert.equal(r.status, 409); assert.equal(r.body.code, 'role_reassigned');
    // a swap re-enrolls both roles and moves the waiting instruction to the role's new session
    assert.equal((await client('/api/mcp/probe', {}, 'POST', hR2)).status, 200);
    r = await H.api(`/api/runs/${run.id}/swap`, { a: 'implementer', b: 'reviewer' });
    assert.equal(r.status, 200); assert.equal(r.body.bindings.reviewer, `claude:${I}`);
    assert.equal(r.body.enrollment.reviewer.state, 'issued'); assert.equal(r.body.enrollment.implementer.state, 'issued'); assert.equal(r.body.capabilities.reviewer, null);
    r = await client('/api/mcp/whoami', null, 'GET', hR2); assert.equal(r.status, 403);
    await H.until((s) => pendingCount(s, `claude:${I}`) >= 1);
    assert.ok(lastTokenIn((await outboxOf(H, `claude:${I}`)).map((it) => it.text).join('\n')), 'the new reviewer session got a handoff');
    // the planner's handle is untouched by the swap
    assert.equal((await client('/api/mcp/whoami', null, 'GET', hP)).status, 200);
    // the end revokes everything
    await H.api(`/api/runs/${run.id}/stop`, {});
    r = await client('/api/mcp/whoami', null, 'GET', hP); assert.equal(r.status, 410); assert.equal(r.body.code, 'run_ended');
    const status = (await H.api('/api/mcp/status')).body;
    assert.equal(status.credential.configured, true); assert.ok(Array.isArray(status.handles));
  } finally { await H.stop(); }
});

test('an assisted launched role carries its enrollment in the prefilled prompt and cannot connect before it registers; the artifact CLI publishes a file', async () => {
  const { H, hubHome, client } = await hubWithCredential();
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-mcp-role-'));
    await H.hook('claude', 'ml-p', 'SessionStart', { source: 'startup' }); await H.hook('claude', 'ml-i', 'SessionStart', { source: 'startup' });
    const res = await H.api('/api/runs', { flowId: 'plan-implement-review', bindings: { planner: 'claude:ml-p', implementer: 'claude:ml-i' }, params: { task: 'T' }, launch: { reviewer: { provider: 'codex-app', cwd: dir } }, artifacts: 'mcp' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const run = res.body;
    assert.equal(run.status, 'starting');
    const prompt = decodeURIComponent(run.launch.reviewer.url.split('&prompt=')[1]);
    const tok = tokenIn(prompt); assert.ok(tok, 'the READY prompt carries the enrollment'); assert.match(prompt, /Before you reply READY/);
    let r = await client('/api/mcp/connect', { token: tok, requestId: 'a1' }); assert.equal(r.status, 409); assert.equal(r.body.code, 'registration_pending');
    assert.equal((await H.api(`/api/runs/${run.id}/enroll`, { role: 'reviewer' })).status, 409, 'nothing to reissue before registration');
    await H.hook('codex', 'ml-r', 'SessionStart', { source: 'startup', cwd: dir });
    await H.hook('codex', 'ml-r', 'UserPromptSubmit', { prompt, cwd: dir });
    await H.until((s) => runOf(s, run.id)?.status === 'running');
    r = await client('/api/mcp/connect', { token: tok, requestId: 'a1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.sessionId, 'codex:ml-r');
    // the planner publishes from a file with the CLI helper (the hub never reads the path; the helper sends the bytes)
    const tP = tokenIn((await outboxOf(H, 'claude:ml-p'))[0].text);
    const hP = (await client('/api/mcp/connect', { token: tP, requestId: 'p1' })).body.handle;
    assert.equal((await client('/api/mcp/probe', {}, 'POST', hP)).status, 200);
    const file = path.join(dir, 'plan.json'); fs.writeFileSync(file, JSON.stringify(plan('From a file'), null, 2));
    const out = execFileSync(process.execPath, [path.join(ROOT, 'cli', 'agenthub.mjs'), 'artifact', 'publish', '--file', file, '--handle', hP], { env: { ...process.env, AGENTHUB_HOME: hubHome, AGENTHUB_URL: H.base }, encoding: 'utf8' });
    const pub = JSON.parse(out.trim());
    assert.match(pub.id, /^a[0-9a-f]+$/); assert.equal(pub.kind, 'plan'); assert.equal(pub.summary, '2 step(s): From a file');
    assert.deepEqual((await H.api(`/api/runs/${run.id}/artifacts`)).body.items.map((x) => x.id), [pub.id]);
    let failed = null; try { execFileSync(process.execPath, [path.join(ROOT, 'cli', 'agenthub.mjs'), 'artifact', 'publish', '--file', path.join(dir, 'nope.json'), '--handle', hP], { env: { ...process.env, AGENTHUB_HOME: hubHome, AGENTHUB_URL: H.base }, encoding: 'utf8', stdio: 'pipe' }); } catch (err) { failed = err; }
    assert.ok(failed && failed.status === 2, 'a missing file is a usage error');
    await H.api(`/api/runs/${run.id}/stop`, {});
    fs.rmSync(dir, { recursive: true, force: true });
  } finally { await H.stop(); }
});

test('bridge round trip over stdio with the MCP SDK client: tools, connect, probe, context, publish, paged reads, completion; readable after a hub restart without routing twice', async () => {
  let { H, home, hubHome } = await hubWithCredential();
  let transport = null; let mcp = null;
  const errLines = [];
  try {
    await H.hook('claude', 'mb-i', 'SessionStart', { source: 'startup' }); await H.hook('codex', 'mb-r', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:mb-i', reviewer: 'codex:mb-r' }, params: { task: 'T', maxRounds: 3 }, artifacts: 'mcp' })).body;
    assert.equal(run.transport, 'mcp');
    const connectBridge = async () => {
      transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'), '--profile', 'local'], env: { ...process.env, AGENTHUB_HOME: hubHome, AGENTHUB_URL: H.base }, stderr: 'pipe' });
      transport.stderr?.on('data', (d) => errLines.push(String(d)));
      mcp = new Client({ name: 'agenthub-test', version: '1' });
      await mcp.connect(transport);
    };
    await connectBridge();
    const tools = (await mcp.listTools()).tools.map((t) => t.name);
    assert.deepEqual(tools, ['agenthub_session_connect', 'agenthub_session_probe', 'agenthub_instruction_read', 'agenthub_run_context', 'agenthub_artifact_publish', 'agenthub_artifact_get', 'agenthub_artifact_list_findings', 'agenthub_artifact_get_finding', 'agenthub_step_complete', 'agenthub_review_get',
      'agenthub_agent_enroll', 'agenthub_agent_spawn', 'agenthub_agent_cancel', 'agenthub_agent_peers', 'agenthub_agent_send', 'agenthub_agent_receive', 'agenthub_agent_complete', 'agenthub_agent_acknowledge', 'agenthub_agent_status',
      'agenthub_session_find', 'agenthub_session_assign', 'agenthub_session_send', 'agenthub_session_release',
      'agenthub_board_post', 'agenthub_board_list', 'agenthub_board_get', 'agenthub_board_retract', 'agenthub_board_claim', 'agenthub_board_rate']);
    const call = async (name, args) => { const r = await mcp.callTool({ name, arguments: args }); return { isError: !!r.isError, body: r.structuredContent ?? JSON.parse(r.content[0].text) }; };
    // the implementer connects and probes through the bridge; its instruction is released
    const tI = tokenIn((await outboxOf(H, 'claude:mb-i'))[0].text);
    let r = await call('agenthub_session_connect', { token: tI, requestId: 'b1' });
    assert.equal(r.isError, false, JSON.stringify(r.body)); const hI = r.body.handle; assert.equal(r.body.role, 'implementer');
    r = await call('agenthub_session_probe', { handle: hI }); assert.equal(r.isError, false); assert.match(r.body.probeId, /^probe_/);
    await H.until((s) => pendingCount(s, 'claude:mb-i') >= 2);
    r = await call('agenthub_run_context', { handle: hI }); assert.equal(r.isError, false); assert.equal(r.body.execution.step, 'implement'); assert.equal(r.body.connection.verified, true);
    fs.writeFileSync(path.join(run.gitPlan.cwd, 'limiter.js'), 'export const limit = 10;\n');
    execFileSync('git', ['add', 'limiter.js'], { cwd: run.gitPlan.cwd });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Implement limiter'], { cwd: run.gitPlan.cwd });
    r = await call('agenthub_step_complete', { handle: hI, requestId: 'b2', summary: 'Implemented the limiter.', git: { cwd: run.gitPlan.cwd, branch: run.gitPlan.branch, base: run.gitPlan.base, commit: execFileSync('git', ['rev-parse','HEAD'], { cwd: run.gitPlan.cwd, encoding: 'utf8' }).trim() } }); assert.equal(r.isError, false); assert.equal(r.body.receipt.state, 'completed');
    let st = await H.until((s) => runOf(s, run.id)?.step === 'review');
    assert.equal(runOf(st, run.id).awaiting?.role, 'reviewer');
    // the reviewer, through the same bridge process (handles per call, nothing shared)
    const tR = tokenIn((await outboxOf(H, 'codex:mb-r')).map((it) => it.text).join('\n'));
    r = await call('agenthub_session_connect', { token: tR, requestId: 'b3' }); assert.equal(r.isError, false); const hR = r.body.handle;
    r = await call('agenthub_session_probe', { handle: hR, payload: 'nonce-1' }); assert.equal(r.isError, false); assert.equal(r.body.echo, 'nonce-1');
    await H.until((s) => pendingCount(s, 'codex:mb-r') >= 2);
    r = await call('agenthub_artifact_publish', { handle: hR, schema: 'review.v1', content: review('approve', 'code', [item('b1', 'blocker')]) });
    assert.equal(r.isError, true); assert.equal(r.body.code, 'invalid'); assert.ok(r.body.problems.some((p) => p.path === '$.verdict'));
    const big = review('changes_requested', 'code', Array.from({ length: 300 }, (_, i) => item(`f${i + 1}`, i % 2 ? 'minor' : 'major', { file: `src/m${i}.js`, lines: [i + 1], detail: `Detail ${'x'.repeat(200)}` })));
    r = await call('agenthub_artifact_publish', { handle: hR, schema: 'review.v1', content: big, idempotencyKey: 'rev-1' });
    assert.equal(r.isError, false, JSON.stringify(r.body)); const rev = r.body.artifact; assert.equal(rev.kind, 'review'); assert.equal(rev.summary, 'changes_requested with 300 item(s)');
    r = await call('agenthub_artifact_publish', { handle: hR, schema: 'review.v1', content: big, idempotencyKey: 'rev-1' }); assert.equal(r.body.artifact.id, rev.id, 'idempotent');
    r = await call('agenthub_artifact_get', { handle: hR, artifactId: rev.id, maxChars: 5000 });
    assert.equal(r.isError, false); assert.equal(r.body.complete, false); assert.equal(r.body.items, 300); assert.equal(r.body.content, undefined); assert.match(r.body.next, /agenthub_artifact_list_findings/);
    r = await call('agenthub_artifact_list_findings', { handle: hR, artifactId: rev.id, limit: 100 });
    assert.equal(r.body.total, 300); assert.equal(r.body.items.length, 100); assert.equal(r.body.hasMore, true); assert.equal(r.body.next, 'f100');
    r = await call('agenthub_artifact_list_findings', { handle: hR, artifactId: rev.id, after: 'f250', limit: 100 }); assert.equal(r.body.items.length, 50); assert.equal(r.body.hasMore, false);
    r = await call('agenthub_artifact_get_finding', { handle: hR, artifactId: rev.id, itemId: 'f17' }); assert.equal(r.body.item.file, 'src/m16.js');
    r = await call('agenthub_review_get', { handle: hR, executionId: 'x-missing' }); assert.equal(r.isError, true); assert.equal(r.body.code, 'unknown_execution');
    const reviewExecution = (await H.api(`/api/runs/${run.id}`)).body.execution.id;
    r = await call('agenthub_review_get', { handle: hR, executionId: reviewExecution }); assert.equal(r.isError, false); assert.equal(r.body.branch, run.gitPlan.branch); assert.deepEqual(r.body.files.map(f => f.path), ['limiter.js']);
    r = await call('agenthub_step_complete', { handle: hR, requestId: 'b4', artifactId: rev.id, summary: 'Changes requested.' }); assert.equal(r.isError, false);
    st = await H.until((s) => runOf(s, run.id)?.step === 'implement');
    let R0 = runOf(st, run.id);
    assert.equal(R0.history.filter((h) => h.event === 'routed').at(-1).route.by, 'field');
    assert.equal(R0.awaiting, null, 'the implementer is verified: its fix prompt goes out at once');
    const fixPrompt = (await outboxOf(H, 'claude:mb-i')).find((it) => /Review round \d+ from the REVIEWER/.test(it.text));
    assert.ok(fixPrompt); assert.match(fixPrompt.text, new RegExp(`Review artifact ${rev.id}`)); assert.match(fixPrompt.text, /f1: \[major\] Finding f1/); assert.match(fixPrompt.text, /… 260 more/); assert.ok(fixPrompt.text.length < 6000, 'a compact handoff, not 300 findings');
    // restart the hub: the handle and the revision survive; nothing is routed again
    const routedBefore = R0.history.filter((h) => h.event === 'routed').length;
    const port = H.port;
    await H.stop();
    H = await startHub({ home, port }); // the same address: the bridge's profile still points at it
    r = await call('agenthub_artifact_get', { handle: hI, artifactId: rev.id, maxChars: 2_000_000 });
    assert.equal(r.isError, false, JSON.stringify(r.body)); assert.equal(r.body.complete, true); assert.equal(r.body.content.items.length, 300);
    R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.step, 'implement'); assert.equal(R0.history.filter((h) => h.event === 'routed').length, routedBefore);
    r = await call('agenthub_step_complete', { handle: hR, requestId: 'b4', artifactId: rev.id, summary: 'Changes requested.' }); assert.equal(r.isError, false, JSON.stringify(r.body)); assert.equal(r.body.repeated, true, 'the same completion again returns its receipt, although the run moved on'); assert.equal(r.body.receipt.completion.requestId, 'b4');
    r = await call('agenthub_step_complete', { handle: hR, requestId: 'b5', summary: 'again' }); assert.equal(r.isError, true); assert.equal(r.body.code, 'no_execution');
    r = await call('nonexistent_tool', {}); assert.equal(r.isError, true); assert.equal(r.body.code, 'unknown_tool');
    assert.ok(errLines.join('').includes('serving local'), 'the bridge logs on stderr');
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { try { await mcp?.close(); } catch { /* closed */ } await H.stop(); }
});

test('a completion retry after the role\'s next step opened returns the first receipt; before its probe a role completes nothing: its Stop is recorded and not routed, the API answers awaiting_connect', async () => {
  const { H, client } = await hubWithCredential();
  try {
    const flow = { id: 'same-role-twice', name: 'Same role twice', roles: { a: { label: 'A' }, b: { label: 'B' } }, params: {}, checks: {},
      steps: [{ id: 's1', role: 'a', prompt: 'First task', next: 's2' }, { id: 's2', role: 'a', prompt: 'Second task', next: 'end' }, { id: 'end', role: 'b', terminal: true }] };
    assert.equal((await H.api(`/api/flows/${flow.id}`, flow, 'PUT')).status, 200);
    for (const id of ['rt-a', 'rt-b']) await H.hook('claude', id, 'SessionStart', { source: 'startup' });
    let r = await H.api('/api/runs', { flowId: flow.id, bindings: { a: 'claude:rt-a', b: 'claude:rt-b' }, artifacts: 'mcp' });
    assert.equal(r.status, 200, JSON.stringify(r.body)); const run = r.body;
    assert.equal(run.awaiting?.stepId, 's1');
    const token = tokenIn((await outboxOf(H, 'claude:rt-a'))[0].text); assert.ok(token);
    // the role reads its enrollment handoff and replies without connecting: not the answer to s1
    await H.hook('claude', 'rt-a', 'UserPromptSubmit', { prompt: 'Begin' });
    await H.hook('claude', 'rt-a', 'Stop', { last_assistant_message: 'MCP tools are unavailable. I cannot connect.' });
    await sleep(200);
    let R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.status, 'running'); assert.equal(R0.step, 's1'); assert.equal(R0.awaiting?.role, 'a'); assert.equal(R0.execution.state, 'open'); assert.equal(R0.execution.step, 's1');
    const nr = R0.history.find((h) => h.event === 'not-routed');
    assert.ok(nr, 'the reply is recorded'); assert.equal(nr.role, 'a'); assert.match(nr.note, /MCP tools are unavailable/); assert.match(nr.note, /still held/);
    assert.ok(!R0.history.some((h) => h.event === 'message' || h.event === 'routed'), 'nothing completed, nothing routed');
    // connected but not probed: still nothing to complete, by Stop or by the API
    r = await client('/api/mcp/connect', { token, requestId: 'c1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const hA = r.body.handle;
    r = await client(`/api/runs/${run.id}/executions/current/complete`, { requestId: 'early', summary: 'Done before probing.' }, 'POST', hA);
    assert.equal(r.status, 409); assert.equal(r.body.code, 'awaiting_connect'); assert.deepEqual(r.body.connection, { verified: false, awaiting: 's1' });
    r = await client(`/api/runs/${run.id}/executions/${R0.execution.id}/complete`, { requestId: 'early2', summary: 'Done before probing.' }, 'POST', hA);
    assert.equal(r.status, 409); assert.equal(r.body.code, 'awaiting_connect', 'the explicit execution id changes nothing');
    await H.hook('claude', 'rt-a', 'Stop', { last_assistant_message: 'Connected; here is my work anyway.' });
    await sleep(200);
    R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.step, 's1'); assert.equal(R0.history.filter((h) => h.event === 'not-routed').length, 2); assert.equal(R0.execution.state, 'open');
    // the probe releases the instruction; now the completion counts
    r = await client('/api/mcp/probe', {}, 'POST', hA); assert.equal(r.status, 200, JSON.stringify(r.body));
    let st = await H.until((s) => pendingCount(s, 'claude:rt-a') >= 1);
    assert.equal(runOf(st, run.id).awaiting, null);
    assert.ok((await outboxOf(H, 'claude:rt-a')).some((it) => /First task/.test(it.text)), 'the s1 prompt went out');
    const first = await client(`/api/runs/${run.id}/executions/current/complete`, { requestId: 'finish-once', summary: 'First task completed' }, 'POST', hA);
    assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(first.body.repeated, undefined); assert.equal(first.body.receipt.step, 's1');
    st = await H.until((s) => runOf(s, run.id)?.step === 's2');
    const x2 = runOf(st, run.id).execution; assert.equal(x2.state, 'open'); assert.equal(x2.step, 's2'); assert.equal(x2.role, 'a'); assert.notEqual(x2.id, first.body.receipt.executionId);
    // the same request again (its answer lost on the way back): the first receipt, and s2 stays open
    const again = await client(`/api/runs/${run.id}/executions/current/complete`, { requestId: 'finish-once', summary: 'First task completed' }, 'POST', hA);
    assert.equal(again.status, 200, JSON.stringify(again.body)); assert.equal(again.body.repeated, true); assert.equal(again.body.receipt.executionId, first.body.receipt.executionId); assert.equal(again.body.receipt.step, 's1');
    await sleep(200);
    R0 = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(R0.status, 'running'); assert.equal(R0.step, 's2'); assert.equal(R0.execution.id, x2.id); assert.equal(R0.execution.state, 'open');
    assert.deepEqual(R0.history.filter((h) => h.event === 'message').map((h) => h.step), ['s1'], 'one completion, not two');
    // a new request completes s2
    r = await client(`/api/runs/${run.id}/executions/current/complete`, { requestId: 'finish-two', summary: 'Second task completed' }, 'POST', hA);
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.receipt.executionId, x2.id);
    st = await H.until((s) => runOf(s, run.id)?.status === 'done');
    assert.deepEqual(runOf(st, run.id).history.filter((h) => h.event === 'message').map((h) => [h.step, h.message]), [['s1', 'First task completed'], ['s2', 'Second task completed']]);
    // once the run ended, the retry still answers with its receipt (the handle is gone with the run: by the owner's API)
    r = await H.api(`/api/runs/${run.id}/executions/${first.body.receipt.executionId}/complete`, { requestId: 'finish-once', role: 'a', summary: 'First task completed' });
    assert.equal(r.status, 200); assert.equal(r.body.repeated, true);
  } finally { await H.stop(); }
});

for (const fresh of [false, true]) test(`comparison MCP: ${fresh ? 'assisted fresh' : 'existing'} workers enroll only in their child runs and complete through their scoped handles`, async () => {
  const { H, home, client } = await hubWithCredential();
  try {
    const roles = {coordinator:'mc-c',worker1:'mc-a',worker2:'mc-b'};
    const setup = fresh
      ? {launch:Object.fromEntries(Object.keys(roles).map(role => [role,{provider:'claude-desktop',cwd:home}]))}
      : {bindings:Object.fromEntries(Object.entries(roles).map(([role,sid]) => [role,`claude:${sid}`]))};
    if (!fresh) for (const sid of Object.values(roles)) await H.hook('claude',sid,'SessionStart');
    const started = await H.api('/api/runs',{flowId:'parallel-research',...setup,params:{task:'Compare independent approaches'},workers:[{},{}],artifacts:'mcp'});
    assert.equal(started.status,200,JSON.stringify(started.body));
    const id = started.body.id;
    let parent = started.body;
    let coordinatorToken;
    if (fresh) {
      const st = await H.until(s => Object.values(runOf(s,id)?.launch || {}).length===3 && Object.values(runOf(s,id).launch).every(l => l.state==='awaiting-user'));
      parent = runOf(st,id);
      for (const [role,sid] of Object.entries(roles)) {
        const launch = parent.launch[role];
        const prompt = new URL(launch.url).searchParams.get('q');
        assert.ok(prompt);
        if (role==='coordinator') coordinatorToken = tokenIn(prompt);
        else assert.equal(tokenIn(prompt),null,'worker startup has no parent token');
        await H.hook('claude',sid,'SessionStart');
        await H.hook('claude',sid,'UserPromptSubmit',{prompt});
      }
    } else coordinatorToken = tokenIn((await outboxOf(H,'claude:mc-c')).map(x=>x.text).join('\n'));
    parent = (await H.api(`/api/runs/${id}`)).body;
    assert.deepEqual(Object.keys(parent.enrollment),['coordinator']);
    assert.ok(coordinatorToken);
    for (const sid of ['mc-a','mc-b']) assert.equal(tokenIn((await outboxOf(H,`claude:${sid}`)).map(x=>x.text).join('\n')),null);
    const refused = await H.api(`/api/runs/${id}/enroll`,{role:'worker1'});
    assert.equal(refused.status,409); assert.equal(refused.body.code,'child_enrollment');
    const connect = async (token,requestId,runId) => {
      const res = await client('/api/mcp/connect',{token,requestId});
      assert.equal(res.status,200,JSON.stringify(res.body)); assert.equal(res.body.run.id,runId);
      const handle = res.body.handle;
      assert.equal((await client('/api/mcp/probe',{},'POST',handle)).status,200);
      return handle;
    };
    const complete = async (runId,handle,requestId,summary) => {
      const res = await client(`/api/runs/${runId}/executions/current/complete`,{requestId,summary},'POST',handle);
      assert.equal(res.status,200,JSON.stringify(res.body));
    };
    const coordinator = await connect(coordinatorToken,'coordinator',id);
    await complete(id,coordinator,'brief','Shared brief: compare speed and memory.');
    const st = await H.until(s => s.runs.filter(r => r.parentRunId===id && r.awaiting?.role==='worker').length===2);
    const children = st.runs.filter(r => r.parentRunId===id);
    assert.equal(children.length,2);
    for (const child of children) {
      const sid = child.bindings.worker;
      const text = (await outboxOf(H,sid)).map(x=>x.text).join('\n');
      assert.equal((text.match(/agenthub-enroll:[A-Za-z0-9_.-]+/g) || []).length,1,'exactly one worker token');
      const handle = await connect(tokenIn(text),child.parentRole,child.id);
      assert.equal((await client(`/api/runs/${id}/context`,null,'GET',handle)).status,403,'child handle cannot act as the coordinator');
      const prompt = (await outboxOf(H,sid)).find(x=>x.type==='step');
      assert.ok(prompt?.text.includes('Shared brief: compare speed and memory.'));
      await complete(child.id,handle,'result',`Independent result ${child.parentRole}`);
    }
    const ready = await H.until(s => runOf(s,id)?.step==='compare');
    assert.equal(runOf(ready,id)?.step,'compare');
    parent = (await H.api(`/api/runs/${id}`)).body;
    assert.deepEqual(Object.keys(parent.enrollment),['coordinator']);
    assert.equal(parent.awaiting,null,'the coordinator reuses its verified parent handle');
    await complete(id,coordinator,'report','Option 1 favors speed; option 2 favors memory.');
    const choice = await H.until(s=>runOf(s,id)?.status==='paused');
    assert.equal(runOf(choice,id)?.step,'choice');
    assert.equal((await H.api(`/api/runs/${id}/comparison/choose`,{role:'worker1'})).status,200);
    assert.equal((await client('/api/mcp/whoami',null,'GET',coordinator)).status,410,'parent handle ends with the comparison');
  } finally { await H.stop(); fs.rmSync(home,{recursive:true,force:true}); }
});

test('an immediately delivered large final prompt remains readable after the role handle is revoked', async () => {
  const { H, home, client } = await hubWithCredential();
  try {
    const session = 'claude:final-reader';
    await H.hook('claude', 'final-reader', 'SessionStart');
    const text = 'Final instruction 🚀\n'.repeat(2500) + 'FINAL REQUIREMENT';
    const flow = { id: 'final-reader', name: 'Final reader', roles: { worker: {} }, params: {}, steps: [
      { id: 'work', role: 'worker', prompt: 'Wait for completion.', next: 'finish' },
      { id: 'finish', role: 'worker', terminal: true, outcome: 'approved', prompt: text },
    ] };
    assert.equal((await H.api(`/api/flows/${flow.id}`, flow, 'PUT')).status, 200);
    const run = (await H.api('/api/runs', { flowId: flow.id, bindings: { worker: session }, artifacts: 'mcp' })).body;
    const token = tokenIn((await outboxOf(H, session))[0].text);
    const connected = await client('/api/mcp/connect', { token, requestId: 'final-reader', capabilities: ['instruction_read'] });
    const handle = connected.body.handle; assert.ok(handle);
    await client('/api/mcp/probe', {}, 'POST', handle);
    await H.hook('claude', 'final-reader', 'UserPromptSubmit', { prompt: 'Ready' });
    await H.hook('claude', 'final-reader', 'SessionStart', { source: 'resume' });
    // A waiting mailbox receives the final prompt while the run and handle are still live.
    const poll = fetch(`${H.base}/mailbox/${session}?wait=5000`).then(r => r.json());
    await sleep(150);
    assert.equal((await H.api(`/api/runs/${run.id}/advance`, { stepId: 'finish' })).status, 200);
    const delivered = await poll;
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'done');
    assert.equal((await client('/api/mcp/whoami', null, 'GET', handle)).status, 410);
    assert.doesNotMatch(delivered.text, /Call agenthub_instruction_read/);
    const command = delivered.text.split('\n').find(line => line.includes("'instruction' 'read'"));
    assert.ok(command, JSON.stringify(delivered));
    assert.equal(execFileSync('/bin/sh', ['-c', command.replace(' --offset 0 --limit 12000', '')], { encoding: 'utf8' }), text);
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('oversized instructions read through MCP: Unicode paging, exact scope, restart, revocation and fallback', async () => {
  let { H, home, hubHome, client } = await hubWithCredential();
  let mcp;
  const session = 'claude:instruction-reader';
  fs.writeFileSync(path.join(home, 'inventory.json'), JSON.stringify({ task: 'mcp-instruction-test', root: home, processes: [H.child.pid], sessions: [session, 'claude:instruction-other'], liveHubUsed: false, cleanup: 'Close MCP client, stop hub and remove this root' }));
  try {
    for (const sid of ['instruction-reader', 'instruction-other']) await H.hook('claude', sid, 'SessionStart');
    // Clear enrollment before probing so the delivery contains precisely the step prompt.
    const task = 'Read every character 🚀é\n'.repeat(2300) + 'FINAL REQUIREMENT';
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: session, reviewer: 'claude:instruction-other' }, params: { task }, artifacts: 'mcp' })).body;
    const enrollment = (await outboxOf(H, session))[0];
    const token = tokenIn(enrollment.text);
    await H.hook('claude', 'instruction-reader', 'UserPromptSubmit', { prompt: 'Connect' });
    mcp = new Client({ name: 'instruction-test', version: '1' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'mcp/agenthub-mcp.mjs'), '--home', hubHome], env: { ...process.env, AGENTHUB_URL: H.base }, stderr: 'pipe' }));
    const call = async (name, args) => {
      const r = await mcp.callTool({ name, arguments: args });
      return { error: !!r.isError, body: r.structuredContent ?? JSON.parse(r.content[0].text) };
    };
    const connected = await call('agenthub_session_connect', { token, requestId: 'instruction-connect' });
    const handle = connected.body.handle;
    assert.ok(handle, JSON.stringify(connected));
    await call('agenthub_session_probe', { handle });
    const box = await outboxOf(H, session);
    const instruction = box.find(it => it.text.includes('FINAL REQUIREMENT'));
    assert.ok(instruction);
    const delivered = (await H.hook('claude', 'instruction-reader', 'Stop', { last_assistant_message: 'ready', turn_id: 'instructions-ready' })).body.reason;
    assert.match(delivered, /agenthub_instruction_read/);
    assert.doesNotMatch(delivered, /--db|state\.db|'instruction' 'read'/);
    const ids = [instruction.id];
    let offset = 0, text = '', pages = 0;
    do {
      const r = await call('agenthub_instruction_read', { handle, messageIds: ids, offset });
      assert.equal(r.error, false, JSON.stringify(r));
      text += r.body.text; pages++; offset = r.body.nextOffset;
      assert.equal(r.body.totalChars, Array.from(instruction.text).length);
      assert.equal(r.body.sha256, crypto.createHash('sha256').update(instruction.text).digest('hex'));
    } while (offset !== null);
    assert.ok(pages > 1); assert.equal(text, instruction.text);
    const port = H.port;
    await H.stop(); H = await startHub({ home, port });
    const afterRestart = await call('agenthub_instruction_read', { handle, messageIds: ids, limit: 3 });
    assert.equal(afterRestart.error, false); assert.equal(afterRestart.body.text, Array.from(text).slice(0, 3).join(''));
    await H.api(`/api/sessions/${session}/send`, { text: task });
    const restartedDelivery = (await H.hook('claude', 'instruction-reader', 'UserPromptSubmit', { prompt: 'After restart' })).body;
    assert.match(JSON.stringify(restartedDelivery), /agenthub_instruction_read/, 'negotiated capability survives restart');
    // The hub bounds its own paging work; larger archives remain accessible through the CLI.
    assert.equal((await H.api(`/api/sessions/${session}/send`, { text: 'x'.repeat(262145) })).status, 200);
    const overLimit = (await outboxOf(H, session)).at(-1);
    assert.equal((await call('agenthub_instruction_read', { handle, messageIds: [overLimit.id] })).body.code, 'instruction_too_large');
    const boundedDelivery = (await H.hook('claude', 'instruction-reader', 'UserPromptSubmit', { prompt: 'Large archive' })).body;
    assert.match(JSON.stringify(boundedDelivery), /'instruction' 'read'/);
    assert.doesNotMatch(JSON.stringify(boundedDelivery), /Call agenthub_instruction_read/);
    const inventoryFile = path.join(home, 'inventory.json'); const inventory = JSON.parse(fs.readFileSync(inventoryFile)); inventory.processes.push(H.child.pid); fs.writeFileSync(inventoryFile, JSON.stringify(inventory));
    const otherId = (await outboxOf(H, 'claude:instruction-other'))[0].id;
    for (const messageIds of [[instruction.id, otherId], [999999999], [instruction.id, instruction.id]]) {
      const r = await call('agenthub_instruction_read', { handle, messageIds });
      assert.equal(r.error, true); assert.equal(r.body.text, undefined);
    }
    for (const query of ['offset=-1', 'offset=', 'offset=9007199254740992', 'limit=0', 'limit=12001', 'limit=1e3', `offset=${Array.from(text).length + 1}`]) {
      const r = await client(`/api/mcp/instructions?messageIds=${instruction.id}&${query}`, null, 'GET', handle);
      assert.equal(r.status, 400, JSON.stringify(r));
    }
    assert.equal((await client(`/api/mcp/instructions?messageIds=${instruction.id}`)).status, 401);
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.execution.state, 'open', 'reading never completes the step');
    await H.api(`/api/runs/${run.id}/enroll`, { role: 'implementer' });
    const newToken = lastTokenIn(JSON.stringify(await outboxOf(H, session)));
    const revoked = await call('agenthub_instruction_read', { handle, messageIds: ids });
    assert.equal(revoked.error, true); assert.equal(revoked.body.code, 'handle_revoked');
    // No usable handle: a large manual instruction remains readable through the public CLI.
    await H.api(`/api/sessions/${session}/send`, { text: task });
    const fallback = (await H.hook('claude', 'instruction-reader', 'UserPromptSubmit', { prompt: 'Continue' })).body;
    assert.match(JSON.stringify(fallback), /'instruction' 'read'/);
    // A bridge predating instruction_read connects without capabilities: do not send it a missing tool.
    assert.ok(newToken);
    const legacy = await client('/api/mcp/connect', { token: newToken, requestId: 'legacy-connect' });
    assert.equal(legacy.status, 200);
    const legacyReplay = await call('agenthub_session_connect', { token: newToken, requestId: 'legacy-connect' });
    assert.deepEqual(legacyReplay.body.clientCapabilities, [], 'retries preserve the original receipt even through a newer bridge');
    await client('/api/mcp/probe', {}, 'POST', legacy.body.handle);
    await H.api(`/api/sessions/${session}/send`, { text: task });
    const oldBridge = (await H.hook('claude', 'instruction-reader', 'UserPromptSubmit', { prompt: 'Legacy client' })).body;
    assert.match(JSON.stringify(oldBridge), /'instruction' 'read'/);
    assert.doesNotMatch(JSON.stringify(oldBridge), /Call agenthub_instruction_read/);
    // Agent identities use their own scope even when the same runtime also has flow-role tools.
    await H.hook('claude', 'instruction-agent', 'SessionStart');
    await H.api('/api/agents/enroll', { sessionId: 'claude:instruction-agent' });
    const agentEnrollment = (await outboxOf(H, 'claude:instruction-agent'))[0];
    const agentConnected = await call('agenthub_session_connect', { token: tokenIn(agentEnrollment.text), requestId: 'agent-connect' });
    const agentHandle = agentConnected.body.handle; assert.ok(agentHandle);
    const agentRead = await call('agenthub_instruction_read', { handle: agentHandle, messageIds: [agentEnrollment.id] });
    assert.equal(agentRead.error, false); assert.equal(agentRead.body.text, agentEnrollment.text);
    assert.equal((await call('agenthub_instruction_read', { handle: agentHandle, messageIds: ids })).error, true);
    assert.equal((await call('agenthub_instruction_read', { handle: legacy.body.handle, messageIds: [agentEnrollment.id] })).error, true);
    await H.api('/api/agents/enroll', { sessionId: 'claude:instruction-agent' });
    assert.equal((await call('agenthub_instruction_read', { handle: agentHandle, messageIds: [agentEnrollment.id] })).error, true);
  } finally { await mcp?.close(); await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});
