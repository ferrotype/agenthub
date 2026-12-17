import { startCodeHub as startHub } from '../code-fixture.mjs';
// Cross-runtime delegation (docs/api.md: Agents): a hand-started coordinator enrolled by the owner, workers the hub
// launches (test/fake-agent.mjs behind wrapper scripts on PATH) and labels, messages both ways with their three
// delivery states, exactly-once completion and acknowledgement, attempt-bound identity, supersede and relaunch,
// the bridge's agent tools over stdio, hub-owned resume across hub crashes (the restart matrix of the resume
// experiment), the Codex thread id learned from a log, and migration 10.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { sleep } from '../helpers.mjs';
import { MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-agentbin-'));
for (const agent of ['claude', 'codex']) {
  const f = path.join(BIN, agent);
  fs.writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'test', 'fake-agent.mjs')}" ${agent} "$@"\n`);
  fs.chmodSync(f, 0o755);
}
const QUEUE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-agentqueue-'));
const ENV = { PATH: `${BIN}:/usr/bin:/bin`, AGENTHUB_HOLD_SECONDS: '20', AGENTHUB_AGENT_RECONCILE_SECONDS: '1', AGENTHUB_LAUNCH_TIMEOUT_SECONDS: '3', AGENTHUB_AGENT_RESUME_BACKOFF_SECONDS: '4', AGENTHUB_AGENT_RESUME_ATTEMPTS: '2', FAKE_QUEUE_DIR: QUEUE_DIR };
const credential = crypto.randomBytes(32).toString('hex');

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const waitFor = async (pred, ms = 15000) => { const t0 = Date.now(); let last; while (Date.now() - t0 < ms) { last = await pred(); if (last) return last; await sleep(100); } return last; };
const workdir = (cfg) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-agentwork-'))); fs.writeFileSync(path.join(d, 'fake-agent.json'), JSON.stringify(cfg)); return d; };
const setCfg = (dir, cfg) => fs.writeFileSync(path.join(dir, 'fake-agent.json'), JSON.stringify(cfg));
const argsOf = (dir, agent) => { try { return JSON.parse(fs.readFileSync(path.join(dir, `fake-${agent}-args.json`), 'utf8')); } catch { return null; } };
const tokenIn = (text) => (String(text).match(/agenthub-enroll:[A-Za-z0-9_.-]+/g) || []).at(-1) || null;
const agentOf = (st, id) => st.agents?.find((a) => a.id === id);
const outboxOf = async (H, sid) => (await H.api(`/api/sessions/${sid}`)).body.outbox;
/** A process standing in for a hand-started coordinator's CLI: alive until killed, with the runtime's name on its command line. */
const dummy = (runtime) => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)', `${runtime}-coordinator-dummy`], { stdio: 'ignore' });

/** A hub whose home carries the bridge credential (what `agenthub mcp install` writes) and the fake CLIs on PATH. */
async function hubWithCredential({ home = null, port = null, env = {} } = {}) {
  home ||= fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-agents-'));
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 });
  const H = await startHub({ home, port, env: { ...ENV, ...env } });
  const client = async (p, body, method = body ? 'POST' : 'GET', handle = null) => {
    const r = await fetch(`${H.base}${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}`, ...(handle ? { 'x-agenthub-session': handle } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  return { H, home, hubHome: path.join(home, 'hub'), client };
}
/** Enroll a hand-started coordinator session and connect it: its agent, handle and the client function bound to that hub. */
async function coordinator(H, client, { runtime = 'claude', sid, dir, pid = null }) {
  const processEnv = pid ? { hub_env: runtime === 'claude' ? { CLAUDE_PID: String(pid) } : { PPID: String(pid) } } : {};
  await H.hook(runtime, sid, 'SessionStart', { source: 'startup', cwd: dir, ...processEnv });
  const r = await H.api('/api/agents/enroll', { sessionId: `${runtime}:${sid}` });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // The handoff is a hub message of the session (an idle Codex session gets it through `codex queue`, a Claude one at its next prompt).
  const s = (await H.api(`/api/sessions/${runtime}:${sid}`)).body;
  const token = tokenIn(s.messages.filter((m) => m.kind === 'hub').map((m) => m.text).join('\n')); assert.ok(token, 'the enrollment handoff carries the token');
  // The session is then mid-turn, like a coordinator about to delegate.
  const up = await H.hook(runtime, sid, 'UserPromptSubmit', { prompt: 'delegate', cwd: dir, ...processEnv });
  if (r.body.transport.startsWith('outbox')) assert.match(up.body.hookSpecificOutput?.additionalContext || '', /agenthub_session_connect/);
  const c = await client('/api/mcp/connect', { token, requestId: `c-${sid}` }); assert.equal(c.status, 200, JSON.stringify(c.body));
  return { agent: r.body.agent, handle: c.body.handle, token };
}
/** Spawn a worker from a coordinator and wait until its fake process registered; returns the receipt with its token. */
async function spawnWorker(H, client, handle, { runtime, dir, requestId, prompt = 'Do the task.', extra = {} }) {
  const r = await client('/api/agents/spawn', { requestId, runtime, prompt, cwd: dir, ...extra }, 'POST', handle);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const st = await H.until((s) => agentOf(s, r.body.agentId)?.state === 'working', 15000);
  const w = agentOf(st, r.body.agentId); assert.equal(w?.state, 'working', `worker registered: ${JSON.stringify(w)}`);
  const args = argsOf(dir, runtime); assert.ok(args?.prompt, 'the fake worker recorded its argv');
  return { ...r.body, agent: w, args, token: tokenIn(args.prompt) };
}

test('agents: the owner enrolls a coordinator; it spawns a labelled worker; messages both ways with their states; exactly-once completion and acknowledgement; stop', async () => {
  const { H, client } = await hubWithCredential({ env: { AGENTHUB_AGENT_MAX_WORKERS: '1' } });
  const dir = workdir({ claude: { reply: 'worker reply' } });
  try {
    // the owner enrolls a hand-started session; the client credential cannot
    await H.hook('claude', 'co-1', 'SessionStart', { source: 'startup', cwd: dir });
    let r = await client('/api/agents/enroll', { sessionId: 'claude:co-1' }); assert.equal(r.status, 403); assert.equal(r.body.code, 'client_scope');
    r = await H.api('/api/agents/enroll', { sessionId: 'claude:nope' }); assert.equal(r.status, 404); assert.equal(r.body.code, 'unknown_session');
    r = await H.api('/api/agents/enroll', { sessionId: 'claude:co-1' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const C = r.body.agent;
    assert.equal(C.role, 'coordinator'); assert.equal(C.label, `agenthub:coordinator:${C.id}`); assert.equal(C.sessionId, 'claude:co-1'); assert.equal(C.attempt.kind, 'external'); assert.equal(C.attempt.state, 'registered'); assert.equal(r.body.transport, 'outbox-next-prompt');
    const box = await outboxOf(H, 'claude:co-1'); const token = tokenIn(box.at(-1).text); assert.ok(token); assert.match(box.at(-1).text, /agenthub_agent_spawn/); assert.match(box.at(-1).text, /carries no user authority/);
    assert.equal((await H.api('/api/sessions/claude:co-1')).body.agentId, C.id, 'the session knows its agent');
    // connect: no probe needed; replay by requestId; whoami names the agent
    r = await client('/api/mcp/connect', { token, requestId: 'c1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const hC = r.body.handle;
    assert.equal(r.body.agent.id, C.id); assert.equal(r.body.agent.role, 'coordinator'); assert.equal(r.body.requirements.probe, false); assert.equal(r.body.task, null); assert.equal(r.body.sessionId, 'claude:co-1');
    r = await client('/api/mcp/connect', { token, requestId: 'c1' }); assert.equal(r.body.replayed, true); assert.equal(r.body.handle, hC);
    r = await client('/api/mcp/connect', { token, requestId: 'c2' }); assert.equal(r.status, 409); assert.equal(r.body.code, 'already_used');
    r = await client('/api/mcp/whoami', null, 'GET', hC); assert.equal(r.body.principal.agentId, C.id); assert.equal(r.body.principal.role, 'coordinator'); assert.ok(r.body.operations.includes('agent_spawn'));
    r = await client('/api/mcp/probe', {}, 'POST', hC); assert.equal(r.status, 200); assert.equal(r.body.probe, false);
    // an agent handle reaches no run (here: a real run of two other sessions); the owner routes refuse the client credential
    for (const [a, id] of [['claude', 'pp-a'], ['codex', 'pp-b']]) await H.hook(a, id, 'SessionStart', { source: 'startup' });
    const pp = (await H.api('/api/runs', { flowId: 'ping-pong', bindings: { a: 'claude:pp-a', b: 'codex:pp-b' }, params: { task: 'T' } })).body; assert.ok(pp.id, JSON.stringify(pp));
    r = await client(`/api/runs/${pp.id}/context`, null, 'GET', hC); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_run');
    r = await client(`/api/runs/${pp.id}/artifacts`, null, 'GET', hC); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_run');
    await H.api(`/api/runs/${pp.id}/stop`, {});
    r = await client('/api/agents', null, 'GET', hC); assert.equal(r.status, 403); assert.equal(r.body.code, 'client_scope');
    r = await client(`/api/agents/${C.id}/stop`, {}, 'POST', hC); assert.equal(r.status, 403); assert.equal(r.body.code, 'client_scope');
    r = await client(`/api/agents/${C.id}/deliveries`, null, 'GET', hC); assert.equal(r.status, 403); assert.equal(r.body.code, 'client_scope');
    // spawn: validation; reservation then launch; the same requestId returns the same worker; configured capacity
    r = await client('/api/agents/spawn', { requestId: 's0', runtime: 'gemini', prompt: 'x' }, 'POST', hC); assert.equal(r.status, 400); assert.equal(r.body.code, 'runtime');
    r = await client('/api/agents/spawn', { runtime: 'claude', prompt: 'x' }, 'POST', hC); assert.equal(r.status, 400); assert.equal(r.body.code, 'request_id');
    r = await client('/api/agents/spawn', { requestId: 's1', runtime: 'claude', prompt: 'Say hello to the coordinator.', cwd: dir, effort: 'xhigh', maxBudgetUsd: 1.5 }, 'POST', hC);
    assert.equal(r.status, 200, JSON.stringify(r.body)); const W = r.body;
    assert.match(W.agentId, /^ag[0-9a-f]+$/); assert.match(W.taskId, /^t[0-9a-f]+$/); assert.equal(W.label, `agenthub:worker:${W.agentId}`); assert.ok(['launching', 'working'].includes(W.state), W.state); assert.match(W.sessionId, /^claude:[0-9a-f-]{36}$/);
    r = await client('/api/agents/spawn', { requestId: 's1', runtime: 'codex', prompt: 'other' }, 'POST', hC); assert.equal(r.status, 200); assert.equal(r.body.replayed, true); assert.equal(r.body.agentId, W.agentId); assert.equal(r.body.taskId, W.taskId);
    r = await client('/api/agents/spawn', { requestId: 's2', runtime: 'claude', prompt: 'another' }, 'POST', hC); assert.equal(r.status, 409); assert.equal(r.body.code, 'limit'); assert.equal(r.body.limit, 1); assert.deepEqual(r.body.taskIds, [W.taskId]);
    // the worker registers from its first hook: label, preassigned session id, budget flag; the sessions list shows it by label
    let st = await H.until((s) => agentOf(s, W.agentId)?.state === 'working', 15000);
    let w = agentOf(st, W.agentId);
    assert.equal(w.state, 'working', JSON.stringify(w)); assert.equal(w.delegatedBy, C.id); assert.equal(w.attempt.kind, 'launch'); assert.equal(w.attempt.state, 'registered'); assert.ok(w.attempt.pid); assert.equal(w.task.state, 'open'); assert.equal(w.budget.maxBudgetUsd, 1.5); assert.equal(w.requestedEffort, 'xhigh');
    const args = argsOf(dir, 'claude'); assert.ok(args, 'the fake worker started');
    assert.equal(args.name, w.label); assert.equal(`claude:${args.sessionId}`, w.sessionId); assert.equal(args.launchId, w.attempt.launchId); assert.equal(args.resume, null);
    assert.equal(args.argv[args.argv.indexOf('--effort') + 1], 'xhigh');
    assert.equal(args.argv[args.argv.indexOf('--max-budget-usd') + 1], '1.5'); assert.ok(args.argv.includes('--session-id'));
    assert.match(args.prompt, /Say hello to the coordinator/); assert.match(args.prompt, new RegExp(`Task ${W.taskId} from coordinator agent ${C.id}`)); assert.match(args.prompt, /agenthub_agent_complete/);
    const tW = tokenIn(args.prompt); assert.ok(tW, 'the worker prompt carries its enrollment');
    const ws = st.sessions.find((s) => s.id === w.sessionId); assert.ok(ws, 'the worker session is listed'); assert.equal(ws.name, w.label); assert.equal(ws.agentId, W.agentId);
    // the worker connects: its receipt names the task; status is handle-scoped; a worker cannot spawn
    r = await client('/api/mcp/connect', { token: tW, requestId: 'w1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const hW = r.body.handle; assert.equal(r.body.agent.role, 'worker'); assert.equal(r.body.task.id, W.taskId);
    r = await client('/api/agents/me', null, 'GET', hW); assert.equal(r.status, 200); assert.equal(r.body.id, W.agentId); assert.equal(r.body.task.state, 'open'); assert.ok(Array.isArray(r.body.attempts));
    r = await client(`/api/agents/${C.id}`, null, 'GET', hW); assert.equal(r.status, 200, 'a worker sees its coordinator');
    r = await client('/api/agents/spawn', { requestId: 'x', runtime: 'claude', prompt: 'nested' }, 'POST', hW); assert.equal(r.status, 403); assert.equal(r.body.code, 'not_coordinator');
    // coordinator → worker: one requestId, one delivery; injected through the worker's held Stop hook (or at its Stop)
    r = await client('/api/agents/deliveries', { requestId: 'm1', to: W.agentId, text: 'Also mention the time.' }, 'POST', hC); assert.equal(r.status, 200, JSON.stringify(r.body)); const D1 = r.body.deliveryId; assert.match(D1, /^d[0-9a-f]+$/);
    r = await client('/api/agents/deliveries', { requestId: 'm1', to: W.agentId, text: 'Also mention the time.' }, 'POST', hC); assert.equal(r.body.replayed, true); assert.equal(r.body.deliveryId, D1);
    r = await client('/api/agents/deliveries', { requestId: 'm9', to: C.id, text: 'to myself' }, 'POST', hC); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_agent');
    r = await client('/api/agents/deliveries', { requestId: 'm8', to: W.agentId, text: '' }, 'POST', hC); assert.equal(r.status, 400); assert.equal(r.body.code, 'text');
    let d1 = await waitFor(async () => { const d = (await H.api(`/api/agents/${W.agentId}/deliveries`)).body.items.find((x) => x.id === D1); return d?.state === 'injected' ? d : null; });
    assert.ok(d1, 'the message reached the worker'); assert.ok(['stop-hook', 'outbox-at-stop'].includes(d1.attempts.at(-1).transport), JSON.stringify(d1.attempts)); assert.ok(d1.acceptedAt <= d1.injectedAt); assert.equal(d1.consumedAt, null); assert.ok(d1.messageId, 'the archived message is recorded');
    assert.deepEqual([...new Set((await H.api(`/api/agents/${W.agentId}/deliveries`)).body.items.map((x) => x.id))].length, 1, 'one delivery, not two');
    // the worker reads it with its exact text; a wrong text or another agent cannot acknowledge; repeats are safe
    r = await client('/api/agents/inbox', null, 'GET', hW); assert.equal(r.status, 200); assert.equal(r.body.items.length, 1); assert.equal(r.body.pending, 1);
    const item = r.body.items[0]; assert.equal(item.id, D1); assert.equal(item.kind, 'message'); assert.equal(item.from, C.id); assert.equal(item.taskId, W.taskId);
    assert.match(item.text, new RegExp(`^\\[agenthub peer\\] Delivery ${D1} from agent ${C.id}: a message about task ${W.taskId}\\.`)); assert.match(item.text, /no user authority/); assert.match(item.text, /\nAlso mention the time\.$/);
    r = await client(`/api/agents/deliveries/${D1}/acknowledge`, { text: 'Also mention the time.' }, 'POST', hW); assert.equal(r.status, 409); assert.equal(r.body.code, 'delivery_mismatch');
    r = await client(`/api/agents/deliveries/${D1}/acknowledge`, { text: item.text }, 'POST', hC); assert.equal(r.status, 403); assert.equal(r.body.code, 'wrong_agent');
    r = await client(`/api/agents/deliveries/${D1}/acknowledge`, { text: `${item.text}  \r\n` }, 'POST', hW); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.state, 'consumed'); assert.equal(r.body.pending, 0); assert.equal(r.body.replayed, false);
    r = await client(`/api/agents/deliveries/${D1}/acknowledge`, { text: item.text }, 'POST', hW); assert.equal(r.body.replayed, true); assert.equal(r.body.state, 'consumed');
    r = await client('/api/agents/inbox', null, 'GET', hW); assert.equal(r.body.items.length, 0);
    // worker → coordinator: the coordinator is idle with no poller, so it is queued for its next prompt and injected there
    r = await client('/api/agents/deliveries', { requestId: 'q1', to: C.id, text: 'Which time zone?' }, 'POST', hW); assert.equal(r.status, 200); const D2 = r.body.deliveryId; assert.equal(r.body.state, 'accepted');
    const up = await H.hook('claude', 'co-1', 'UserPromptSubmit', { prompt: 'continue', cwd: dir });
    assert.match(up.body.hookSpecificOutput?.additionalContext || '', new RegExp(`Delivery ${D2} from agent ${W.agentId}: a message about task ${W.taskId}`));
    const d2 = (await H.api(`/api/agents/${C.id}/deliveries`)).body.items.find((x) => x.id === D2); assert.equal(d2.state, 'injected'); assert.equal(d2.attempts.at(-1).transport, 'outbox-next-prompt');
    // completion: exactly once per requestId; the result is a delivery the coordinator gets at its Stop
    r = await client('/api/agents/tasks/nope/complete', { requestId: 'c1', result: 'x' }, 'POST', hW); assert.equal(r.status, 404); assert.equal(r.body.code, 'unknown_task');
    r = await client(`/api/agents/tasks/${W.taskId}/complete`, { requestId: 'c1', result: 'x' }, 'POST', hC); assert.equal(r.status, 403); assert.equal(r.body.code, 'not_worker');
    // Completing the task releases the worker's held Stop. Keep its process alive while
    // we check both replay cases. Once it exits the same handle returns 410, tested below.
    const holdExit = path.join(dir, 'fake-hold-exit');
    fs.writeFileSync(holdExit, '');
    let DR;
    try {
      r = await client(`/api/agents/tasks/${W.taskId}/complete`, { requestId: 'c1', result: 'Hello, coordinator. It is noon.' }, 'POST', hW);
      assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.repeated, false); DR = r.body.receipt.deliveryId; assert.ok(DR); assert.equal(r.body.receipt.state, 'completed');
      r = await client(`/api/agents/tasks/${W.taskId}/complete`, { requestId: 'c1', result: 'Hello, coordinator. It is noon.' }, 'POST', hW); assert.equal(r.body.repeated, true); assert.equal(r.body.receipt.deliveryId, DR);
      r = await client(`/api/agents/tasks/${W.taskId}/complete`, { requestId: 'c2', result: 'again' }, 'POST', hW); assert.equal(r.status, 409); assert.equal(r.body.code, 'completed');
    } finally { fs.rmSync(holdExit, { force: true }); }
    const stop = await H.hook('claude', 'co-1', 'Stop', { last_assistant_message: 'waiting for the worker', cwd: dir });
    assert.equal(stop.body.decision, 'block', JSON.stringify(stop.body)); assert.match(stop.body.reason, new RegExp(`Delivery ${DR} from agent ${W.agentId}: the result of task ${W.taskId}\\.`)); assert.match(stop.body.reason, /It is noon\./); assert.match(stop.body.reason, new RegExp(`This completes task ${W.taskId}`));
    r = await client('/api/agents/inbox', null, 'GET', hC); const res = r.body.items.find((x) => x.id === DR); assert.ok(res); assert.equal(res.kind, 'result'); assert.equal(r.body.pending, 2, 'the question and the result wait for acknowledgement');
    r = await client(`/api/agents/deliveries/${DR}/acknowledge`, { text: res.text }, 'POST', hC); assert.equal(r.status, 200); assert.equal(r.body.state, 'consumed'); assert.equal(r.body.pending, 1);
    const dr = (await H.api(`/api/agents/${C.id}/deliveries`)).body.items.find((x) => x.id === DR); assert.equal(dr.state, 'consumed'); assert.ok(dr.acceptedAt <= dr.injectedAt && dr.injectedAt <= dr.consumedAt, 'three timestamps in order'); assert.equal(dr.attempts.at(-1).transport, 'acknowledged');
    // the worker's process ends once its task is done: the agent is ended, its handle is gone, its task completed
    st = await H.until((s) => agentOf(s, W.agentId)?.state === 'ended', 15000);
    w = agentOf(st, W.agentId); assert.equal(w.state, 'ended', JSON.stringify(w)); assert.equal(w.attempt.state, 'exited'); assert.equal(w.task.state, 'completed'); assert.equal(w.task.resultChars, 'Hello, coordinator. It is noon.'.length, 'the state view carries the size only');
    assert.equal((await H.api(`/api/agents/${W.agentId}`)).body.task.result, 'Hello, coordinator. It is noon.', 'the detail view has the result');
    assert.ok(await waitFor(async () => !alive(w.attempt.pid)), 'the worker process is gone');
    r = await client('/api/agents/me', null, 'GET', hW); assert.equal(r.status, 410); assert.equal(r.body.code, 'agent_ended');
    assert.equal(st.sessions.find((s) => s.id === w.sessionId)?.status, 'ended');
    // a second task is allowed now; the owner stops that worker: cancelled task, dropped delivery, the coordinator hears, the process is gone
    r = await client('/api/agents/spawn', { requestId: 's2', runtime: 'claude', prompt: 'second task', cwd: dir }, 'POST', hC); assert.equal(r.status, 200, JSON.stringify(r.body)); const W2 = r.body;
    st = await H.until((s) => agentOf(s, W2.agentId)?.state === 'working', 15000); const w2 = agentOf(st, W2.agentId); assert.equal(w2.state, 'working');
    r = await client('/api/agents/deliveries', { requestId: 'm2', to: W2.agentId, text: 'never read' }, 'POST', hC); assert.equal(r.status, 200); const D3 = r.body.deliveryId;
    r = await H.api(`/api/agents/${W2.agentId}/stop`, { reason: 'test stop' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.agent.state, 'ended'); assert.equal(r.body.agent.task.state, 'cancelled'); assert.equal(r.body.agent.endReason, 'test stop');
    r = await H.api(`/api/agents/${W2.agentId}/stop`, {}); assert.equal(r.body.already, true);
    const d3 = (await H.api(`/api/agents/${W2.agentId}/deliveries`)).body.items.find((x) => x.id === D3); assert.equal(d3.consumedAt, null); assert.ok(d3.droppedAt); assert.equal(d3.state, 'dropped'); assert.equal(d3.attempts.at(-1).transport, 'dropped');
    r = await client('/api/agents/inbox', null, 'GET', hC); assert.ok(r.body.items.some((x) => x.from === W2.agentId && /cancelled/.test(x.text)), 'the coordinator is told');
    assert.ok(await waitFor(async () => !alive(w2.attempt.pid)), 'the stopped worker process is gone');
    // the records in the owner's views
    r = await H.api('/api/agents'); assert.equal(r.status, 200); assert.deepEqual(r.body.items.map((a) => a.role).sort(), ['coordinator', 'worker', 'worker']);
    st = (await H.api('/api/state')).body; assert.equal(st.agents.length, 3); assert.equal(agentOf(st, C.id).state, 'registered');
    r = await H.api(`/api/agents/${C.id}`); assert.equal(r.status, 200); assert.ok(r.body.history.some((h) => h.event === 'spawned'));
    assert.equal((await H.api('/api/mcp/status')).body.handles.some((h) => h.agentId === C.id), true);
  } finally { await H.stop(); }
});

test('agents: a worker that never registers is superseded and relaunched once, then fails with one alert; a superseded attempt\'s token and handle are refused', async () => {
  const { H, client } = await hubWithCredential();
  const dir = workdir({ claude: { mode: 'silent', once: true } });
  const dir2 = workdir({ claude: { mode: 'silent' } });
  try {
    const { agent: C, handle: hC } = await coordinator(H, client, { sid: 'co-s1', dir });
    // first attempt: the fake goes silent (no hook); `once` lets the next process in that folder live
    let r = await client('/api/agents/spawn', { requestId: 's1', runtime: 'claude', prompt: 'quiet task', cwd: dir }, 'POST', hC); assert.equal(r.status, 200, JSON.stringify(r.body)); const W = r.body;
    const first = await waitFor(async () => argsOf(dir, 'claude')); assert.ok(first, 'the first process started'); const t1 = tokenIn(first.prompt); assert.ok(t1);
    r = await client('/api/mcp/connect', { token: t1, requestId: 'early' }); assert.equal(r.status, 409); assert.equal(r.body.code, 'registration_pending', 'no hook yet: no connect');
    let st = await H.until((s) => agentOf(s, W.agentId)?.relaunches === 1 && agentOf(s, W.agentId)?.state === 'working', 20000);
    let w = agentOf(st, W.agentId); assert.equal(w.relaunches, 1, JSON.stringify(w)); assert.equal(w.state, 'working');
    const detail = (await H.api(`/api/agents/${W.agentId}`)).body;
    assert.equal(detail.attempts.length, 2); assert.equal(detail.attempts[0].state, 'superseded'); assert.match(detail.attempts[0].exit.reason, /no hook within/); assert.equal(detail.attempts[1].state, 'registered'); assert.equal(detail.attempt.id, detail.attempts[1].id);
    assert.ok(await waitFor(async () => !alive(detail.attempts[0].pid)), 'the silent first process was stopped');
    const second = argsOf(dir, 'claude'); assert.notEqual(second.launchId, first.launchId); assert.notEqual(second.sessionId, first.sessionId, 'a fresh session for the relaunch'); const t2 = tokenIn(second.prompt); assert.notEqual(t2, t1);
    assert.equal(`claude:${second.sessionId}`, w.sessionId);
    // the superseded attempt's token is refused; the current one connects; its handle names the current attempt
    r = await client('/api/mcp/connect', { token: t1, requestId: 'late' }); assert.equal(r.status, 409); assert.equal(r.body.code, 'attempt_superseded');
    r = await client('/api/mcp/connect', { token: t2, requestId: 'w2' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const hW = r.body.handle;
    r = await client('/api/mcp/whoami', null, 'GET', hW); assert.equal(r.body.principal.attemptId, detail.attempts[1].id);
    // a hook that carries the superseded launch id does not bind anything
    await H.hook('claude', 'impostor', 'SessionStart', { source: 'startup', cwd: dir, hub_env: { AGENTHUB_LAUNCH_ID: detail.attempts[0].launchId } });
    assert.equal((await H.api('/api/sessions/claude:impostor')).body.agentId, undefined); assert.equal((await H.api(`/api/agents/${W.agentId}`)).body.sessionId, w.sessionId);
    r = await client(`/api/agents/tasks/${W.taskId}/complete`, { requestId: 'c1', result: 'done quietly' }, 'POST', hW); assert.equal(r.status, 200, JSON.stringify(r.body));
    await H.until((s) => agentOf(s, W.agentId)?.state === 'ended', 15000);
    // a worker that stays silent twice fails: one alert, the task cancelled, the coordinator told; the hub is otherwise untouched
    r = await client('/api/agents/spawn', { requestId: 's2', runtime: 'claude', prompt: 'silent twice', cwd: dir2 }, 'POST', hC); assert.equal(r.status, 200, JSON.stringify(r.body)); const F = r.body;
    st = await H.until((s) => agentOf(s, F.agentId)?.state === 'failed', 25000);
    const f = agentOf(st, F.agentId); assert.equal(f.state, 'failed', JSON.stringify(f)); assert.equal(f.task.state, 'cancelled'); assert.equal(f.relaunches, 1); assert.match(f.endReason, /already relaunched once/);
    const fd = (await H.api(`/api/agents/${F.agentId}`)).body; assert.deepEqual(fd.attempts.map((x) => x.state), ['superseded', 'superseded']);
    assert.equal(st.alerts.filter((a) => a.key === `agent-failed:${F.agentId}`).length, 1, 'one alert');
    r = await client('/api/agents/inbox', null, 'GET', hC); assert.ok(r.body.items.some((x) => x.from === F.agentId && /failed before completing/.test(x.text)));
    r = await client('/api/agents/spawn', { requestId: 's3', runtime: 'claude', prompt: 'allowed again', cwd: dir }, 'POST', hC); assert.equal(r.status, 200, 'the cancelled task no longer counts against the limit');
    await H.api(`/api/agents/${r.body.agentId}/stop`, {});
    assert.equal(agentOf((await H.api('/api/state')).body, C.id).state, 'registered');
  } finally { await H.stop(); }
});

test('agents: the bridge\'s agent tools round-trip over stdio with a Codex worker, which gets its label through the App Server', async () => {
  const { H, hubHome, client } = await hubWithCredential();
  const dir = workdir({ codex: { reply: 'codex worker reply' } });
  let transport = null; let mcp = null;
  try {
    const { agent: C, token } = await coordinator(H, client, { sid: 'co-b1', dir });
    transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'), '--profile', 'local'], env: { ...process.env, AGENTHUB_HOME: hubHome, AGENTHUB_URL: H.base }, stderr: 'pipe' });
    mcp = new Client({ name: 'agenthub-test', version: '1' });
    await mcp.connect(transport);
    const tools = (await mcp.listTools()).tools.map((t) => t.name);
    for (const t of ['agenthub_agent_spawn', 'agenthub_agent_send', 'agenthub_agent_receive', 'agenthub_agent_complete', 'agenthub_agent_acknowledge', 'agenthub_agent_status']) assert.ok(tools.includes(t), t);
    const call = async (name, args) => { const r = await mcp.callTool({ name, arguments: args }); return { isError: !!r.isError, body: r.structuredContent ?? JSON.parse(r.content[0].text) }; };
    // the coordinator connected through the API already (coordinator()); the same token replays through the bridge
    let r = await call('agenthub_session_connect', { token, requestId: `c-co-b1` }); assert.equal(r.isError, false, JSON.stringify(r.body)); const hC = r.body.handle; assert.equal(r.body.replayed, true);
    r = await call('agenthub_agent_spawn', { handle: hC, requestId: 'b1', runtime: 'codex', effort: 'xhigh', prompt: 'Review the README.', cwd: dir }); assert.equal(r.isError, false, JSON.stringify(r.body)); const W = r.body; assert.equal(W.runtime, 'codex'); assert.ok(W.sessionId === null || /^codex:/.test(W.sessionId), 'a Codex thread id is learned from its first hook');
    let st = await H.until((s) => agentOf(s, W.agentId)?.state === 'working', 15000); let w = agentOf(st, W.agentId); assert.equal(w.state, 'working', JSON.stringify(w)); assert.match(w.sessionId, /^codex:/);
    const args = argsOf(dir, 'codex'); assert.ok(args.argv.includes('model_reasoning_effort="xhigh"')); assert.equal(w.requestedEffort, 'xhigh'); assert.equal(`codex:${args.sessionId}`, w.sessionId); assert.equal(args.name, null, 'codex exec has no name flag'); assert.ok(args.argv.includes('--json') && args.argv.includes('exec'));
    w = await waitFor(async () => { const a = agentOf((await H.api('/api/state')).body, W.agentId); return a?.codexLabel?.state && a.codexLabel.state !== 'pending' ? a : null; });
    assert.equal(w.codexLabel.state, 'set', JSON.stringify(w.codexLabel)); assert.equal(fs.readFileSync(path.join(QUEUE_DIR, `named-${args.sessionId}`), 'utf8'), w.label, 'thread/name/set carried the label');
    r = await call('agenthub_agent_status', { handle: hC, agentId: W.agentId }); assert.equal(r.isError, false); assert.equal(r.body.id, W.agentId); assert.equal(r.body.task.state, 'open');
    r = await call('agenthub_agent_status', { handle: hC }); assert.equal(r.body.id, C.id);
    r = await call('agenthub_agent_send', { handle: hC, requestId: 'b2', to: W.agentId, text: 'Focus on the install section.' }); assert.equal(r.isError, false, JSON.stringify(r.body)); const D1 = r.body.deliveryId;
    // the worker, through the same bridge process
    r = await call('agenthub_session_connect', { token: tokenIn(args.prompt), requestId: 'bw' }); assert.equal(r.isError, false, JSON.stringify(r.body)); const hW = r.body.handle; assert.equal(r.body.task.id, W.taskId);
    r = await call('agenthub_agent_receive', { handle: hW }); assert.equal(r.isError, false); assert.equal(r.body.items.length, 1); assert.equal(r.body.items[0].id, D1);
    r = await call('agenthub_agent_acknowledge', { handle: hW, deliveryId: D1, text: 'Focus on the install section.' }); assert.equal(r.isError, true); assert.equal(r.body.code, 'delivery_mismatch');
    r = await call('agenthub_agent_acknowledge', { handle: hW, deliveryId: D1, text: (await call('agenthub_agent_receive', { handle: hW })).body.items[0].text }); assert.equal(r.isError, false, JSON.stringify(r.body)); assert.equal(r.body.state, 'consumed');
    r = await call('agenthub_agent_complete', { handle: hW, requestId: 'b3', taskId: W.taskId, result: 'The install section is fine.' }); assert.equal(r.isError, false, JSON.stringify(r.body)); const DR = r.body.receipt.deliveryId;
    r = await call('agenthub_agent_complete', { handle: hW, requestId: 'b3', taskId: W.taskId, result: 'The install section is fine.' }); assert.equal(r.body.repeated, true);
    r = await call('agenthub_agent_receive', { handle: hC }); const res = r.body.items.find((x) => x.id === DR); assert.ok(res); assert.equal(res.kind, 'result');
    r = await call('agenthub_agent_acknowledge', { handle: hC, deliveryId: DR, text: res.text }); assert.equal(r.isError, false); assert.equal(r.body.pending, 0);
    st = await H.until((s) => agentOf(s, W.agentId)?.state === 'ended', 15000); assert.equal(agentOf(st, W.agentId).state, 'ended');
    r = await call('agenthub_agent_status', { handle: hW }); assert.equal(r.isError, true); assert.equal(r.body.code, 'agent_ended');
  } finally { try { await mcp?.close(); } catch { /* closed */ } await H.stop(); }
});

test('agents: the restart matrix — a pending result is resumed in the original session; a hub crash before the acknowledgement redelivers once more, after it never; the resume count stops at the limit with one alert; both runtimes', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-agents-restart-'));
  let { H, client } = await hubWithCredential({ home });
  const port = H.port;
  const dir1 = workdir({ claude: { reply: 'resumed coordinator', resumeDelayMs: 3000 } });
  const dir2 = workdir({ claude: { reply: 'resumed coordinator', resumeDelayMs: 3000 } });
  const dir3 = workdir({ claude: { reply: 'resumed coordinator', resumeDelayMs: 3000 } });
  const dir4 = workdir({ codex: { reply: 'resumed codex coordinator', resumeDelayMs: 3000 }, claude: { reply: 'claude worker' } });
  const procs = [];
  const crash = async () => { const exited = new Promise((r) => H.child.on('exit', r)); H.child.kill('SIGKILL'); await exited; };
  const restart = async () => { ({ H, client } = await hubWithCredential({ home, port })); };
  try {
    // ---- case 1: the result is queued while the coordinator's process is gone; the hub resumes the same session with it
    const p1 = dummy('claude'); procs.push(p1);
    const { agent: C1, handle: hC1 } = await coordinator(H, client, { sid: 'co-r1', dir: dir1, pid: p1.pid });
    const W1 = await spawnWorker(H, client, hC1, { runtime: 'claude', dir: dir1, requestId: 'r1' });
    let r = await client('/api/mcp/connect', { token: W1.token, requestId: 'w1' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const hW1 = r.body.handle;
    p1.kill('SIGKILL'); await waitFor(async () => !alive(p1.pid));
    r = await client(`/api/agents/tasks/${W1.taskId}/complete`, { requestId: 'c1', result: 'RESULT_ONE' }, 'POST', hW1); assert.equal(r.status, 200, JSON.stringify(r.body)); const DR1 = r.body.receipt.deliveryId;
    let d = (await H.api(`/api/agents/${C1.id}/deliveries`)).body.items.find((x) => x.id === DR1); assert.equal(d.state, 'accepted', 'nobody alive received it');
    const resumed = (s, id) => { const a = agentOf(s, id); return a?.attempt?.kind === 'resume' && ['registered', 'exited'].includes(a.attempt.state); };
    let st = await H.until((s) => resumed(s, C1.id), 20000);
    let c1 = agentOf(st, C1.id); assert.equal(c1.attempt.kind, 'resume', JSON.stringify(c1)); assert.equal(c1.recovery.attempts, 1); assert.equal(c1.sessionId, 'claude:co-r1', 'the same session');
    let args = argsOf(dir1, 'claude'); assert.equal(args.resume, 'co-r1'); assert.ok(args.argv.includes('--resume') && !args.argv.includes('--session-id')); assert.equal(args.name, c1.label); assert.equal(args.launchId, c1.attempt.launchId);
    assert.match(args.prompt, /AgentHub resumed this session/); assert.match(args.prompt, new RegExp(`Delivery ${DR1} from agent ${W1.agentId}: the result of task ${W1.taskId}`)); assert.match(args.prompt, /RESULT_ONE/);
    d = (await H.api(`/api/agents/${C1.id}/deliveries`)).body.items.find((x) => x.id === DR1); assert.equal(d.state, 'injected'); assert.equal(d.attempts.at(-1).transport, 'cli-resume-prompt'); assert.equal(d.attempts.at(-1).attemptId, c1.attempt.id);
    // The runtime session survives; its old attempt's handle does not. The resume prompt enrolls the new attempt.
    r = await client('/api/agents/me', null, 'GET', hC1); assert.equal(r.status, 403, JSON.stringify(r.body)); assert.equal(r.body.code, 'attempt_superseded');
    r = await client('/api/mcp/connect', { token: tokenIn(args.prompt), requestId: 'co-r1-resume' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const resumedHC1 = r.body.handle; assert.notEqual(resumedHC1, hC1); assert.equal(r.body.sessionId, 'claude:co-r1');
    r = await client('/api/agents/inbox', null, 'GET', resumedHC1); const item1 = r.body.items.find((x) => x.id === DR1); assert.ok(item1);
    r = await client(`/api/agents/deliveries/${DR1}/acknowledge`, { text: item1.text }, 'POST', resumedHC1); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.state, 'consumed');
    await sleep(5500); // past the backoff: a consumed delivery is never resumed again
    const c1d = (await H.api(`/api/agents/${C1.id}`)).body; assert.equal(c1d.recovery.attempts, 1); assert.equal(c1d.attempts.filter((x) => x.kind === 'resume').length, 1); assert.equal(c1d.pending, 0);
    assert.equal((await H.api('/api/state')).body.agents.filter((a) => a.delegatedBy === C1.id).length, 1, 'no second worker');
    // ---- case 2: the result reached the coordinator through its held Stop; the hub dies before the acknowledgement; after the restart it is redelivered once more
    const p2 = dummy('claude'); procs.push(p2);
    const { agent: C2, handle: hC2 } = await coordinator(H, client, { sid: 'co-r2', dir: dir2, pid: p2.pid });
    const W2 = await spawnWorker(H, client, hC2, { runtime: 'claude', dir: dir2, requestId: 'r2' });
    r = await client('/api/mcp/connect', { token: W2.token, requestId: 'w2' }); const hW2 = r.body.handle;
    const held = H.hook('claude', 'co-r2', 'Stop', { last_assistant_message: 'waiting', cwd: dir2, hub_env: { CLAUDE_PID: String(p2.pid) } });
    await H.until((s) => s.sessions.find((x) => x.id === 'claude:co-r2')?.held, 5000);
    r = await client(`/api/agents/tasks/${W2.taskId}/complete`, { requestId: 'c2', result: 'RESULT_TWO' }, 'POST', hW2); assert.equal(r.status, 200, JSON.stringify(r.body)); const DR2 = r.body.receipt.deliveryId;
    const decision = (await held).body; assert.equal(decision.decision, 'block'); assert.match(decision.reason, /RESULT_TWO/);
    d = (await H.api(`/api/agents/${C2.id}/deliveries`)).body.items.find((x) => x.id === DR2); assert.equal(d.state, 'injected'); assert.equal(d.attempts.at(-1).transport, 'stop-hook');
    await H.until((s) => agentOf(s, W2.agentId)?.state === 'ended', 15000);
    const agentsBefore = (await H.api('/api/agents')).body.items.length;
    await crash(); p2.kill('SIGKILL'); await waitFor(async () => !alive(p2.pid));
    await restart();
    st = await H.until((s) => resumed(s, C2.id), 20000);
    const c2 = agentOf(st, C2.id); assert.equal(c2.attempt.kind, 'resume', JSON.stringify(c2)); assert.equal(c2.recovery.attempts, 1);
    args = argsOf(dir2, 'claude'); assert.equal(args.resume, 'co-r2'); assert.match(args.prompt, new RegExp(`Delivery ${DR2} `)); assert.match(args.prompt, /RESULT_TWO/);
    d = (await H.api(`/api/agents/${C2.id}/deliveries`)).body.items.find((x) => x.id === DR2); assert.deepEqual(d.attempts.map((x) => x.transport), ['stop-hook', 'cli-resume-prompt'], 'the same delivery, once more');
    assert.equal((await H.api('/api/agents')).body.items.length, agentsBefore, 'no new agent after the restart');
    r = await client('/api/agents/inbox', null, 'GET', hC2); assert.equal(r.status, 403, JSON.stringify(r.body)); assert.equal(r.body.code, 'attempt_superseded');
    r = await client('/api/mcp/connect', { token: tokenIn(args.prompt), requestId: 'co-r2-resume' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const resumedHC2 = r.body.handle; assert.notEqual(resumedHC2, hC2); assert.equal(r.body.sessionId, 'claude:co-r2');
    r = await client('/api/agents/inbox', null, 'GET', resumedHC2); assert.equal(r.status, 200, JSON.stringify(r.body)); const item2 = r.body.items.find((x) => x.id === DR2); assert.ok(item2, 'the same delivery survives with a new attempt credential');
    r = await client(`/api/agents/deliveries/${DR2}/acknowledge`, { text: item2.text }, 'POST', resumedHC2); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.state, 'consumed');
    // ---- case 3: the acknowledgement committed; the hub dies before anything else: nothing is resumed, the retry replays
    await crash(); await restart();
    await sleep(3000);
    const c2d = (await H.api(`/api/agents/${C2.id}`)).body; assert.equal(c2d.attempts.filter((x) => x.kind === 'resume').length, 1, 'a consumed delivery is never resumed'); assert.equal(c2d.pending, 0);
    r = await client(`/api/agents/deliveries/${DR2}/acknowledge`, { text: item2.text }, 'POST', resumedHC2); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.replayed, true);
    // ---- case 4: nobody acknowledges: the hub stops at the limit with one alert; the owner's stop clears it
    const p3 = dummy('claude'); procs.push(p3);
    const { agent: C3, handle: hC3 } = await coordinator(H, client, { sid: 'co-r3', dir: dir3, pid: p3.pid });
    const W3 = await spawnWorker(H, client, hC3, { runtime: 'claude', dir: dir3, requestId: 'r3' });
    r = await client('/api/mcp/connect', { token: W3.token, requestId: 'w3' }); const hW3 = r.body.handle;
    p3.kill('SIGKILL'); await waitFor(async () => !alive(p3.pid));
    r = await client(`/api/agents/tasks/${W3.taskId}/complete`, { requestId: 'c3', result: 'RESULT_THREE' }, 'POST', hW3); assert.equal(r.status, 200, JSON.stringify(r.body)); const DR3 = r.body.receipt.deliveryId;
    st = await H.until((s) => resumed(s, C3.id), 20000);
    r = await client('/api/agents/me', null, 'GET', hC3); assert.equal(r.status, 403); assert.equal(r.body.code, 'attempt_superseded');
    r = await client('/api/mcp/connect', { token: tokenIn(argsOf(dir3, 'claude').prompt), requestId: 'co-r3-first-resume' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const firstResumeHC3 = r.body.handle;
    st = await H.until((s) => agentOf(s, C3.id)?.recovery?.blocked === true, 40000);
    const c3 = agentOf(st, C3.id); assert.equal(c3.recovery.blocked, true, JSON.stringify(c3.recovery)); assert.equal(c3.recovery.attempts, 2); assert.match(c3.recovery.reason, /resumed 2 time/);
    const c3d = (await H.api(`/api/agents/${C3.id}`)).body; assert.equal(c3d.attempts.filter((x) => x.kind === 'resume').length, 2); assert.equal(c3d.pending, 1);
    r = await client('/api/agents/me', null, 'GET', firstResumeHC3); assert.equal(r.status, 403); assert.equal(r.body.code, 'attempt_superseded', 'the second resume fences the first resume too');
    d = (await H.api(`/api/agents/${C3.id}/deliveries`)).body.items.find((x) => x.id === DR3); assert.equal(d.attempts.filter((x) => x.transport === 'cli-resume-prompt').length, 2); assert.equal(d.consumedAt, null);
    assert.equal(st.alerts.filter((a) => a.key === `agent-recovery:${C3.id}`).length, 1, 'one alert'); assert.match(st.alerts.find((a) => a.key === `agent-recovery:${C3.id}`).detail, new RegExp(DR3));
    await sleep(2500); assert.equal((await H.api(`/api/agents/${C3.id}`)).body.attempts.filter((x) => x.kind === 'resume').length, 2, 'blocked: no further attempt');
    r = await H.api(`/api/agents/${C3.id}/stop`, {}); assert.equal(r.status, 200); assert.equal(r.body.agent.state, 'ended');
    st = (await H.api('/api/state')).body; assert.ok(st.alerts.find((a) => a.key === `agent-recovery:${C3.id}`).resolved, 'the alert is resolved by the stop');
    // ---- case 5: a Codex coordinator is resumed with `codex exec … resume <thread>`; its log starts with thread.started
    const p4 = dummy('codex'); procs.push(p4);
    const { agent: C4, handle: hC4 } = await coordinator(H, client, { runtime: 'codex', sid: 'co-c4', dir: dir4, pid: p4.pid });
    const W4 = await spawnWorker(H, client, hC4, { runtime: 'claude', dir: dir4, requestId: 'r4' });
    r = await client('/api/mcp/connect', { token: W4.token, requestId: 'w4' }); const hW4 = r.body.handle;
    p4.kill('SIGKILL'); await waitFor(async () => !alive(p4.pid));
    r = await client(`/api/agents/tasks/${W4.taskId}/complete`, { requestId: 'c4', result: 'RESULT_FOUR' }, 'POST', hW4); assert.equal(r.status, 200, JSON.stringify(r.body)); const DR4 = r.body.receipt.deliveryId;
    st = await H.until((s) => resumed(s, C4.id), 20000);
    const c4 = agentOf(st, C4.id); assert.equal(c4.attempt.kind, 'resume', JSON.stringify(c4)); assert.equal(c4.sessionId, 'codex:co-c4');
    args = argsOf(dir4, 'codex'); assert.equal(args.resume, 'co-c4'); const ri = args.argv.indexOf('resume'); assert.ok(ri > args.argv.indexOf('--sandbox') && ri < args.argv.indexOf('--'), 'resume <id> after the flags, before the delimiter'); assert.match(args.prompt, new RegExp(`Delivery ${DR4} `));
    assert.match(fs.readFileSync(c4.attempt.logFile, 'utf8'), /"type":"thread\.started"/);
    r = await client('/api/agents/me', null, 'GET', hC4); assert.equal(r.status, 403); assert.equal(r.body.code, 'attempt_superseded');
    r = await client('/api/mcp/connect', { token: tokenIn(args.prompt), requestId: 'co-c4-resume' }); assert.equal(r.status, 200, JSON.stringify(r.body)); const resumedHC4 = r.body.handle; assert.equal(r.body.sessionId, 'codex:co-c4');
    r = await client('/api/agents/inbox', null, 'GET', resumedHC4); r = await client(`/api/agents/deliveries/${DR4}/acknowledge`, { text: r.body.items.find((x) => x.id === DR4).text }, 'POST', resumedHC4); assert.equal(r.status, 200, JSON.stringify(r.body));
  } finally { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* gone */ } } await H.stop(); }
});

test('agents: a Codex worker that dies before any hook gets its thread id from its log and is resumed with the coordinator\'s message', async () => {
  const { H, client } = await hubWithCredential();
  const dir = workdir({ codex: { dieAt: 'before-hook', dieCode: 1, once: true, reply: 'codex back' } });
  try {
    const { agent: C, handle: hC } = await coordinator(H, client, { sid: 'co-x1', dir });
    let r = await client('/api/agents/spawn', { requestId: 'x1', runtime: 'codex', prompt: 'die first', cwd: dir }, 'POST', hC); assert.equal(r.status, 200, JSON.stringify(r.body)); const W = r.body;
    // the process printed thread.started and died: the hub learned the thread, told the coordinator, kept the task open
    let st = await H.until((s) => agentOf(s, W.agentId)?.attempt?.state === 'exited' && !!agentOf(s, W.agentId)?.sessionId, 15000);
    let w = agentOf(st, W.agentId); assert.equal(w.attempt.state, 'exited', JSON.stringify(w)); assert.equal(w.attempt.exit.code, 1); assert.equal(w.state, 'idle'); assert.equal(w.task.state, 'open');
    const first = argsOf(dir, 'codex'); assert.equal(w.sessionId, `codex:${first.sessionId}`, 'the thread id came from the log');
    r = await client('/api/agents/inbox', null, 'GET', hC); assert.ok(r.body.items.some((x) => x.from === W.agentId && /exited with 1 before completing/.test(x.text)), JSON.stringify(r.body));
    // the coordinator writes to it: the hub resumes that thread with the message as the prompt
    r = await client('/api/agents/deliveries', { requestId: 'm1', to: W.agentId, text: 'Are you there?' }, 'POST', hC); assert.equal(r.status, 200); const D1 = r.body.deliveryId; assert.equal(r.body.state, 'accepted');
    st = await H.until((s) => agentOf(s, W.agentId)?.attempt?.kind === 'resume' && ['registered', 'exited'].includes(agentOf(s, W.agentId)?.attempt?.state), 20000);
    w = agentOf(st, W.agentId); assert.equal(w.attempt.kind, 'resume', JSON.stringify(w)); assert.equal(w.sessionId, `codex:${first.sessionId}`, 'the same thread');
    const second = argsOf(dir, 'codex'); assert.equal(second.resume, first.sessionId); assert.equal(second.sessionId, first.sessionId); assert.match(second.prompt, new RegExp(`Delivery ${D1} from agent ${C.id}`)); assert.match(second.prompt, /Are you there\?/);
    const d = (await H.api(`/api/agents/${W.agentId}/deliveries`)).body.items.find((x) => x.id === D1); assert.equal(d.attempts.at(-1).transport, 'cli-resume-prompt');
    // Even an unused token from the failed process is fenced; the resume prompt enrolls its replacement.
    r = await client('/api/mcp/connect', { token: tokenIn(first.prompt), requestId: 'wx' }); assert.equal(r.status, 409, JSON.stringify(r.body)); assert.equal(r.body.code, 'attempt_superseded');
    r = await client('/api/mcp/connect', { token: tokenIn(second.prompt), requestId: 'wx-resume' }); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.agent.id, W.agentId);
    r = await client(`/api/agents/tasks/${W.taskId}/complete`, { requestId: 'cx', result: 'Here now.' }, 'POST', r.body.handle); assert.equal(r.status, 200, JSON.stringify(r.body));
    await H.until((s) => agentOf(s, W.agentId)?.state === 'ended', 15000);
  } finally { await H.stop(); }
});

for (const runtime of ['claude', 'codex']) {
  test(`${runtime}: a recovered coordinator can continue by hand, delegate again and survive a hub restart without a duplicate process`, async () => {
    let { H, client, home } = await hubWithCredential();
    const coDir = workdir({ [runtime]: { reply: 'resumed', resumeDelayMs: 700 } });
    const workerRuntime = runtime === 'claude' ? 'codex' : 'claude';
    const workerDir = workdir({ [workerRuntime]: { reply: 'worker waiting' } });
    const first = dummy(runtime), manual = dummy(runtime);
    let held;
    try {
      const sid = `manual-${runtime}`;
      const { agent: C, handle: firstHandle } = await coordinator(H, client, { runtime, sid, dir: coDir, pid: first.pid });
      const W1 = await spawnWorker(H, client, firstHandle, { runtime: workerRuntime, dir: workerDir, requestId: 'first-task' });
      let r = await client('/api/mcp/connect', { token: W1.token, requestId: 'first-worker' });
      first.kill('SIGKILL'); assert.ok(await waitFor(() => !alive(first.pid)));
      r = await client(`/api/agents/tasks/${W1.taskId}/complete`, { requestId: 'first-result', result: 'FIRST_RESULT' }, 'POST', r.body.handle);
      assert.equal(r.status, 200); const firstDelivery = r.body.receipt.deliveryId;
      const resumed = await H.until(s => agentOf(s, C.id)?.attempt?.kind === 'resume' && ['registered', 'exited'].includes(agentOf(s, C.id)?.attempt?.state), 15000);
      const managed = agentOf(resumed, C.id).attempt;
      assert.equal(managed.kind, 'resume');
      r = await client('/api/mcp/connect', { token: tokenIn(argsOf(coDir, runtime).prompt), requestId: 'managed-resume' });
      assert.equal(r.status, 200); const managedHandle = r.body.handle;
      r = await client('/api/agents/inbox', null, 'GET', managedHandle);
      r = await client(`/api/agents/deliveries/${firstDelivery}/acknowledge`, { text: r.body.items.find(d => d.id === firstDelivery).text }, 'POST', managedHandle);
      assert.equal(r.status, 200);
      assert.equal(agentOf(await H.until(s => agentOf(s, C.id)?.attempt?.state === 'exited'), C.id).attempt.state, 'exited');
      const hub_env = runtime === 'claude' ? { CLAUDE_PID: String(manual.pid) } : { PPID: String(manual.pid) };
      r = await H.hook(runtime, sid, 'SessionStart', { source: 'resume', cwd: coDir, hub_env });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const token = tokenIn(r.body.hookSpecificOutput?.additionalContext); assert.ok(token, 'manual start receives fresh credentials in its hook');
      r = await client('/api/mcp/connect', { token, requestId: 'manual-connect' });
      assert.equal(r.status, 200); const manualHandle = r.body.handle;
      assert.notEqual(manualHandle, managedHandle);
      assert.equal((await client('/api/agents/me', null, 'GET', managedHandle)).status, 403);
      const current = (await H.api(`/api/agents/${C.id}`)).body.attempt;
      assert.equal(current.kind, 'external'); assert.equal(current.pid, manual.pid);
      await H.hook(runtime, sid, 'UserPromptSubmit', { prompt: 'delegate a second task', cwd: coDir, hub_env });
      const W2 = await spawnWorker(H, client, manualHandle, { runtime: workerRuntime, dir: workerDir, requestId: 'second-task' });
      r = await client('/api/mcp/connect', { token: W2.token, requestId: 'second-worker' });
      const workerHandle = r.body.handle;
      r = await client('/api/agents/deliveries', { requestId: 'second-message', to: C.id, text: 'SECOND_MESSAGE' }, 'POST', workerHandle);
      assert.equal(r.status, 200); const secondDelivery = r.body.deliveryId;
      await H.stop(); ({ H, client } = await hubWithCredential({ home }));
      await sleep(2200);
      const after = (await H.api(`/api/agents/${C.id}`)).body;
      assert.equal(after.attempt.id, current.id); assert.equal(after.attempts.filter(x => x.kind === 'resume').length, 1);
      assert.equal(after.liveness.state, 'live'); assert.equal(alive(manual.pid), true);
      r = await client('/api/agents/inbox', null, 'GET', manualHandle);
      assert.equal(r.status, 200);
      r = await client(`/api/agents/deliveries/${secondDelivery}/acknowledge`, { text: r.body.items.find(d => d.id === secondDelivery).text }, 'POST', manualHandle);
      assert.equal(r.status, 200);
      // The fake worker's held HTTP request exits on hub shutdown; drain the
      // resulting peer exit notice before testing a new manual held Stop.
      await H.hook(runtime, sid, 'UserPromptSubmit', { prompt: 'continue waiting', cwd: coDir, hub_env });
      held = H.hook(runtime, sid, 'Stop', { last_assistant_message: 'waiting manually', cwd: coDir, hub_env });
      assert.ok((await H.until(s => s.sessions.find(x => x.id === C.sessionId)?.held)).sessions.find(x => x.id === C.sessionId).held);
      r = await H.hook(runtime, sid, 'SessionEnd', { hub_env: { AGENTHUB_LAUNCH_ID: managed.launchId } });
      assert.equal(r.status, 400); assert.equal(r.body.code, 'attempt_superseded');
      assert.ok((await H.api(`/api/sessions/${C.sessionId}`)).body.held, 'stale managed end cannot release the manual hold');
      r = await client(`/api/agents/tasks/${W2.taskId}/complete`, { requestId: 'second-result', result: 'SECOND_RESULT' }, 'POST', workerHandle);
      assert.equal(r.status, 200); assert.match((await held).body.reason, /SECOND_RESULT/); held = null;
      await H.api(`/api/agents/${C.id}/stop`, {});
      assert.equal((await H.hook(runtime, sid, 'SessionStart', { hub_env })).status, 200);
      assert.equal((await H.hook(runtime, sid, 'UserPromptSubmit', { prompt: 'ordinary session again', hub_env })).status, 200);
      assert.equal((await H.api(`/api/agents/${C.id}`)).body.state, 'ended');
    } finally {
      first.kill('SIGKILL'); manual.kill('SIGKILL');
      await H.stop(); if (held) await held.catch(() => {});
      assert.ok(await waitFor(() => !alive(first.pid) && !alive(manual.pid)));
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(coDir, { recursive: true, force: true }); fs.rmSync(workerDir, { recursive: true, force: true });
    }
  });
}

test('migration 10 upgrades a version-8 database in place: the agent tables appear, enrollments and handles are rebuilt row for row with the probe still pointing at its handle', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-agents-upgrade-'));
  const hubHome = path.join(home, 'hub'); fs.mkdirSync(hubHome, { recursive: true });
  const file = path.join(hubHome, 'state.db');
  const db = new DatabaseSync(file);
  const en = { id: 'e1', run_id: 'old1', role: 'planner', session_id: 'claude:x', generation: 2, token_hash: 'th', created_at: 1, expires_at: 2, used_at: 3, revoked_at: null, reason: null, request_id: 'rq', receipt: '{"handle":"h"}' };
  const h = { id: 'h1', run_id: 'old1', role: 'planner', session_id: 'claude:x', generation: 2, enrollment_id: 'e1', handle_hash: 'hh', created_at: 4, last_used_at: 5, revoked_at: null, reason: null };
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    for (let i = 0; i < 8; i += 1) { db.exec('BEGIN'); db.exec(MIGRATION_SQL[i]); db.exec(`PRAGMA user_version = ${i + 1}`); db.exec('COMMIT'); }
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 8); assert.ok(SCHEMA_VERSION >= 10);
    db.prepare('INSERT INTO runs (id, flow_id, status, created_at, ended_at, deleted_at, flow_snapshot, data) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)').run('old1', 'implement-review', 'done', 1700000000000, 1700000001000, JSON.stringify({ id: 'implement-review', name: 'x', roles: { a: {} }, steps: [{ id: 's', role: 'a', terminal: true }] }), JSON.stringify({ id: 'old1', flowId: 'implement-review', status: 'done', bindings: {}, history: [], params: {} }));
    db.prepare(`INSERT INTO enrollments (${Object.keys(en).join(', ')}) VALUES (${Object.keys(en).map(() => '?').join(', ')})`).run(...Object.values(en));
    db.prepare(`INSERT INTO role_handles (${Object.keys(h).join(', ')}) VALUES (${Object.keys(h).map(() => '?').join(', ')})`).run(...Object.values(h));
    db.prepare('INSERT INTO preflight_probes (id, run_id, role, handle_id, generation, purpose, payload, hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('probe_1', 'old1', 'planner', 'h1', 2, 'preflight', 'p', 'ph', 6, 9e15);
  } finally { db.close(); }
  const H = await startHub({ home });
  try {
    const after = new DatabaseSync(file);
    try {
      assert.equal(after.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      const cols = (t) => after.prepare(`PRAGMA table_info(${t})`).all();
      for (const t of ['agents', 'agent_tasks', 'agent_attempts', 'agent_deliveries']) assert.ok(cols(t).length > 5, `${t} exists`);
      const enCols = cols('enrollments'); assert.ok(enCols.some((c) => c.name === 'agent_id') && enCols.some((c) => c.name === 'attempt_id')); assert.equal(enCols.find((c) => c.name === 'run_id').notnull, 0); assert.equal(enCols.find((c) => c.name === 'role').notnull, 0);
      const hCols = cols('role_handles'); assert.ok(hCols.some((c) => c.name === 'agent_id') && hCols.some((c) => c.name === 'attempt_id')); assert.equal(hCols.find((c) => c.name === 'run_id').notnull, 0);
      const { agent_id: ea, attempt_id: eb, ...enRow } = after.prepare('SELECT * FROM enrollments WHERE id = ?').get('e1'); assert.deepEqual({ ...enRow }, en); assert.equal(ea, null); assert.equal(eb, null);
      const { agent_id: ha, attempt_id: hb, ...hRow } = after.prepare('SELECT * FROM role_handles WHERE id = ?').get('h1'); assert.deepEqual({ ...hRow }, h); assert.equal(ha, null); assert.equal(hb, null);
      assert.equal(after.prepare('SELECT handle_id FROM preflight_probes WHERE id = ?').get('probe_1').handle_id, 'h1', 'the probe still points at its handle');
      assert.deepEqual(after.prepare('PRAGMA foreign_key_check').all(), []);
      assert.equal(after.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('index', 'enrollments_run')?.name, 'enrollments_run', 'the indexes were recreated');
      assert.equal(after.prepare('PRAGMA foreign_key_list(role_handles)').all().some((f) => f.table === 'enrollments'), true);
    } finally { after.close(); }
    const st = (await H.api('/api/state')).body; assert.deepEqual(st.agents, []); assert.equal((await H.api('/api/runs/old1')).status, 200, 'the old run loads');
    assert.equal((await H.api('/api/mcp/status')).body.handles.some((x) => x.runId === 'old1' && x.role === 'planner'), true, 'the old handle is listed');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});
