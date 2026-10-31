#!/usr/bin/env node
// Opt-in real CLI acceptance. Production hooks bind the caller; production MCP
// owns enrollment, spawning, peer messaging, completion and acknowledgement.
// Usage: node experiments/agent-comm/capabilities-probe.mjs <dedicated root> [codex,claude]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { launchCommand } from '../../server/transport/launch.mjs';
import { inlineHooks } from '../../server/transport/adapters.mjs';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const root = fs.realpathSync(process.argv[2] || '');
if (!/^\/private\/tmp\/agenthub-astra-capabilities-[^/]+\/real(?:-[a-z0-9-]+)?$/.test(root)) throw new Error('Use a dedicated real[-name] directory inside /private/tmp/agenthub-astra-capabilities-*');
const runtimes = (process.argv[3] || 'codex,claude').split(',');
if (runtimes.some(x => !['codex', 'claude'].includes(x))) throw new Error('Supported runtimes: codex,claude');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const quote = s => `'${String(s).replaceAll("'", "'\\''")}'`;
const write = (file, text) => fs.writeFileSync(file, text, { mode: 0o600 });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const inventory = { root, task: 'astra-capabilities-real-cli', liveHubUsed: false, processes: [], sessions: [], agentIds: [], taskIds: [], paths: ['home/', 'hub/', 'bin/', 'logs/', 'tmp/', 'work/'], cleanup: 'Stop only recorded groups, verify absence, then remove this exact real-test root. Results outside it contain no credentials or transcripts.' };
const result = { startedAt: new Date().toISOString(), scope: 'Real CLI sessions, production hooks and MCP. No GUI evidence. Peer messaging is an observation, not a guaranteed model decision.', cases: [], errors: [] };
const save = () => write(path.join(root, 'inventory.json'), JSON.stringify(inventory, null, 2));
for (const part of ['home/.codex', 'home/.claude', 'hub/mcp/profiles', 'bin', 'logs', 'tmp', 'work']) fs.mkdirSync(path.join(root, part), { recursive: true, mode: 0o700 });
save();
const socket = net.createServer();
await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
const base = `http://127.0.0.1:${port}`;
const ownerToken = crypto.randomBytes(24).toString('hex');
const realClaude = execFileSync('which', ['claude'], { encoding: 'utf8' }).trim();
const sourceCodexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const inheritedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AGENT_?HUB_/.test(key)));
const env = { ...inheritedEnv, HOME: path.join(root, 'home'), CODEX_HOME: path.join(root, 'home/.codex'), CLAUDE_CONFIG_DIR: path.join(root, 'home/.claude'), CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(root, 'home/.claude'), TMPDIR: path.join(root, 'tmp'), AGENTHUB_HOME: path.join(root, 'hub'), AGENTHUB_URL: base, AGENTHUB_TOKEN: ownerToken, AGENTHUB_PORT: String(port), AGENTHUB_MODEL: 'faux/none', AGENTHUB_CODEX_DISCOVER_DAYS: '0', AGENTHUB_AGENT_RECONCILE_SECONDS: '1', AGENTHUB_AGENT_RESUME_BACKOFF_SECONDS: '5', AGENTHUB_AGENT_RESUME_ATTEMPTS: '2', AGENTHUB_HOLD_SECONDS: '120' };
for (const key of ['CLAUDECODE', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_PID', 'AGENTHUB_LAUNCH_ID', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE']) delete env[key];
write(path.join(root, 'hub/mcp/client.token'), crypto.randomBytes(24).toString('hex') + '\n');
write(path.join(root, 'hub/mcp/profiles/local.json'), JSON.stringify({ hubUrl: base, credentialFile: path.join(root, 'hub/mcp/client.token') }));
const servers = { agenthub: { command: process.execPath, args: [path.join(repo, 'mcp/agenthub-mcp.mjs'), '--home', path.join(root, 'hub')] } };
const claudeFlags = ['--setting-sources', 'user', '--strict-mcp-config', '--mcp-config', JSON.stringify({ mcpServers: servers }), '--tools', '', '--allowedTools', 'mcp__agenthub__*', '--max-turns', '35'];
fs.writeFileSync(path.join(root, 'bin/claude'), '#!/bin/sh\nexec ' + [realClaude, ...claudeFlags].map(quote).join(' ') + ' "$@"\n', { mode: 0o700 });
env.PATH = path.join(root, 'bin') + path.delimiter + process.env.PATH;
write(path.join(env.CODEX_HOME, 'config.toml'), 'model="gpt-6-astra"\nmodel_reasoning_effort="low"\nsandbox_mode="read-only"\napproval_policy="never"\n[features]\napps=false\nplugins=false\n' + Object.entries(servers).map(([name, c]) => `[mcp_servers.${name}]\ncommand=${JSON.stringify(c.command)}\nargs=${JSON.stringify(c.args)}\ntool_timeout_sec=180\ndefault_tools_approval_mode="approve"\n`).join(''));
// Ordinary user-level hooks prove caller enrollment; no launch ID for the lead.
for (const runtime of ['codex', 'claude']) write(path.join(runtime === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR, runtime === 'codex' ? 'hooks.json' : 'settings.json'), JSON.stringify({ hooks: inlineHooks(runtime, path.join(repo, 'hooks/hook-client.mjs')) }));

function start(command, args, label, prompt) {
  const fd = fs.openSync(path.join(root, 'logs', label + '.jsonl'), 'w', 0o600);
  const proc = spawn(command, args, { cwd: path.join(root, 'work'), env, detached: true, stdio: [prompt ? 'pipe' : 'ignore', fd, fd] });
  fs.closeSync(fd);
  inventory.processes.push({ pid: proc.pid, group: proc.pid, label, state: 'running' }); save();
  proc.on('error', () => {});
  if (prompt) { proc.stdin.on('error', () => {}); proc.stdin.end(prompt); }
  return proc;
}
function capture() {
  const file = path.join(root, 'hub/state.db');
  if (!fs.existsSync(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const a of db.prepare('SELECT id, session_id FROM agents').all()) {
      if (!inventory.agentIds.includes(a.id)) inventory.agentIds.push(a.id);
      if (a.session_id && !inventory.sessions.includes(a.session_id)) inventory.sessions.push(a.session_id);
    }
    for (const x of db.prepare('SELECT id, agent_id, pid, kind FROM agent_attempts WHERE pid IS NOT NULL').all()) if (x.kind !== 'external' && !inventory.processes.some(p => p.pid === x.pid)) inventory.processes.push({ pid: x.pid, group: x.pid, label: x.agent_id, attemptId: x.id, state: 'recorded' });
    for (const t of db.prepare('SELECT id FROM agent_tasks').all()) if (!inventory.taskIds.includes(t.id)) inventory.taskIds.push(t.id);
  } finally { db.close(); save(); }
}
async function api(route, body) {
  const response = await fetch(base + route, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(10000) });
  const value = await response.json();
  if (!response.ok) throw new Error(`${route}: ${value.code || response.status}`);
  return value;
}
async function until(predicate, timeoutMs = 600000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { const value = await predicate(); if (value) return value; await sleep(400); }
  throw new Error('Real CLI acceptance timed out');
}
async function stopGroup(p) {
  if (p.state === 'verified-absent') return;
  if (alive(-p.group)) { try { process.kill(-p.group, 'SIGTERM'); } catch {} }
  for (let i = 0; i < 30 && alive(-p.group); i++) await sleep(100);
  if (alive(-p.group)) { try { process.kill(-p.group, 'SIGKILL'); } catch {} await sleep(200); }
  p.state = alive(-p.group) ? 'still-live' : 'verified-absent'; save();
}
async function runCase(runtime) {
  const before = new Set(inventory.agentIds);
  const workerRuntime = runtime === 'codex' ? 'claude' : 'codex';
  const workerModel = workerRuntime === 'claude' ? 'opus' : 'gpt-6-astra';
  const c = { coordinatorRuntime: runtime, workerRuntime, workers: [], pass: false };
  result.cases.push(c);
  const common = 'This is an isolated contract-design exercise. Use only AgentHub MCP tools, discovering them if needed; no commands, files, native agents, or external services. Keep the result concise. ';
  const schema = common + 'You own the response schema for a delivery ETA endpoint. The field name must be eta_seconds, a nonnegative integer duration. A missing ETA must be null. Propose the response shape and edge cases. Another worker owns client validation for this same endpoint.';
  const validation = common + 'You own client validation tests for a delivery ETA endpoint. Its new response schema is being designed by another worker on this assignment. Existing clients wrongly interpret a null ETA as zero; make sure your proposed validation catches that regression. Produce a compact test matrix consistent with the new schema.';
  const prompt = common + `Enroll this exact session as an AgentHub coordinator using the enrollment ticket supplied by its hook context. Do not use owner HTTP or guess a session ID. Launch exactly two ${workerRuntime} workers, model ${workerModel}, cwd ${JSON.stringify(path.join(root, 'work'))}, maxBudgetUsd 2: name schema with requestId ${runtime}-schema and prompt ${JSON.stringify(schema)}; name validation with requestId ${runtime}-validation and prompt ${JSON.stringify(validation)}. Launch both before waiting for results. Let each worker perform its assignment. Collect and acknowledge both result deliveries using their exact rendered text. End the turn to let hooks deliver pending messages when needed. Do not spawn replacements on resume. Once both results are acknowledged, finish with CAPABILITIES_COMPLETE and a short synthesis.`;
  const cmd = launchCommand({ agent: runtime, cwd: path.join(root, 'work'), model: runtime === 'claude' ? 'fable' : 'gpt-6-astra', sandbox: 'read-only', permissionMode: 'dontAsk' }, { sessionUuid: crypto.randomUUID(), prompt, stdinPrompt: true, budget: { maxBudgetUsd: 4 } });
  start(cmd.cmd, cmd.args, `coordinator-${runtime}`, prompt);
  console.log(JSON.stringify({ phase: 'started', runtime }));
  const outcome = await until(async () => {
    capture();
    const state = await api('/api/state');
    const coordinator = state.agents.find(a => a.role === 'coordinator' && a.runtime === runtime && !before.has(a.id));
    if (!coordinator) return false;
    c.coordinatorId = coordinator.id; c.sessionId = coordinator.sessionId;
    const workers = state.agents.filter(a => a.delegatedBy === coordinator.id);
    c.workers = workers.map(w => ({ id: w.id, runtime: w.runtime, model: w.model, sessionId: w.sessionId, state: w.state, taskId: w.task?.id, taskState: w.task?.state }));
    if (workers.some(w => w.runtime !== workerRuntime || w.model !== workerModel)) throw new Error(`${runtime}: coordinator selected an unexpected worker runtime/model`);
    if (workers.some(w => w.state === 'failed')) throw new Error(`${runtime}: worker failed (see private logs)`);
    if (workers.length !== 2 || workers.some(w => w.task?.state !== 'completed')) return false;
    const deliveries = (await api(`/api/agents/${coordinator.id}/deliveries`)).items;
    const results = deliveries.filter(d => d.kind === 'result' && workers.some(w => w.id === d.from));
    if (results.length !== 2 || new Set(results.map(d => d.from)).size !== 2 || results.some(d => !d.consumedAt)) return false;
    return { coordinator, workers, results };
  });
  c.openTasksOverlapped = Math.max(...outcome.workers.map(w => w.task.createdAt)) < Math.min(...outcome.workers.map(w => w.task.completedAt));
  c.concurrent = outcome.workers.every(w => w.attempt?.startedAt) && Math.max(...outcome.workers.map(w => w.attempt.startedAt)) < Math.min(...outcome.workers.map(w => w.task.completedAt));
  c.results = outcome.results.map(d => ({ id: d.id, from: d.from, taskId: d.taskId, state: d.state }));
  c.peerMessages = [];
  for (const w of outcome.workers) for (const d of (await api(`/api/agents/${w.id}/deliveries`)).items) if (d.kind === 'message' && d.to === w.id && d.from !== w.id && outcome.workers.some(other => other.id === d.from)) c.peerMessages.push({ id: d.id, from: d.from, to: d.to, taskId: d.taskId, state: d.state });
  const events = fs.readFileSync(path.join(root, 'logs', `coordinator-${runtime}.jsonl`), 'utf8').split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  c.coordinatorTools = events.flatMap(event => event.type === 'item.completed' && event.item?.type === 'mcp_tool_call'
    ? [{ tool: event.item.tool, status: event.item.status }]
    : (event.message?.content || []).filter(x => x.type === 'tool_use').map(x => ({ tool: x.name })));
  c.enrolledThroughMcp = c.coordinatorTools.some(x => /(?:^|__)agenthub_agent_enroll$/.test(x.tool));
  c.pass = c.enrolledThroughMcp && c.concurrent && c.results.every(d => d.state === 'consumed');
  console.log(JSON.stringify({ phase: 'complete', runtime, pass: c.pass, concurrent: c.concurrent, peerMessages: c.peerMessages.length }));
  await api(`/api/agents/${c.coordinatorId}/stop`, { reason: 'isolated capability acceptance complete' });
  capture();
}

let server, cleaning;
async function cleanup() {
  if (cleaning) return cleaning;
  cleaning = (async () => {
    try { capture(); } catch { result.errors.push('Could not capture final process inventory'); }
    // Stop the hub first so reconciliation cannot launch anything during cleanup.
    if (server) await stopGroup(inventory.processes.find(p => p.pid === server.pid));
    for (const p of [...inventory.processes].reverse()) await stopGroup(p);
    for (const p of inventory.processes) if (p.state === 'verified-absent') {
      const socketPath = `/tmp/cc-socks/${p.pid}.sock`;
      if (fs.existsSync(socketPath)) { inventory.paths.push(socketPath); fs.rmSync(socketPath); }
    }
    // An isolated runtime can create an isolated keychain item. Never touch the
    // user's ordinary credential; this service name is derived from this root.
    const service = 'Claude Code-credentials-' + crypto.createHash('sha256').update(env.CLAUDE_CONFIG_DIR).digest('hex').slice(0, 8);
    try {
      execFileSync('security', ['find-generic-password', '-s', service], { stdio: ['ignore', 'pipe', 'pipe'] });
      execFileSync('security', ['delete-generic-password', '-s', service], { stdio: ['ignore', 'pipe', 'pipe'] });
      inventory.isolatedKeychain = { service, removed: true };
    } catch (error) { if (error.status !== 44) result.errors.push('Task-scoped keychain cleanup could not be verified'); }
    result.cleanup = { ownedGroupsAbsent: inventory.processes.every(p => p.state === 'verified-absent'), liveHubUsed: false };
    result.finishedAt = new Date().toISOString();
    const retained = path.dirname(root);
    write(path.join(retained, path.basename(root) + '-results.json'), JSON.stringify(result, null, 2) + '\n');
    inventory.retentionReason = 'Sanitized acceptance evidence; remove the matching *-results.json and *-inventory.json when no longer needed.';
    if (result.cleanup.ownedGroupsAbsent) { fs.rmSync(root, { recursive: true }); inventory.temporaryRootRemoved = true; }
    write(path.join(retained, path.basename(root) + '-inventory.json'), JSON.stringify(inventory, null, 2) + '\n');
  })();
  return cleaning;
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { result.errors.push(signal); void cleanup().finally(() => process.exit(130)); });
try {
  result.sourceSha256 = Object.fromEntries(['server/core/delegation.mjs', 'server/core/hub.mjs', 'server/core/identity.mjs', 'server/core/agent-bootstrap.mjs', 'hooks/hook-client.mjs', 'mcp/agenthub-mcp.mjs'].map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(repo, file))).digest('hex')]));
  result.versions = { node: process.version, codex: execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(), claude: execFileSync(realClaude, ['--version'], { encoding: 'utf8' }).trim() };
  fs.copyFileSync(path.join(sourceCodexHome, 'auth.json'), path.join(env.CODEX_HOME, 'auth.json')); fs.chmodSync(path.join(env.CODEX_HOME, 'auth.json'), 0o600);
  let auth;
  try { auth = JSON.parse(execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { stdio: ['ignore', 'pipe', 'pipe'] })); }
  catch { throw new Error('Could not read Claude authentication'); }
  if (!auth.claudeAiOauth?.accessToken || auth.claudeAiOauth.expiresAt < Date.now() + 60000) throw new Error('Claude authentication needs renewal');
  env.CLAUDE_CODE_OAUTH_TOKEN = auth.claudeAiOauth.accessToken;
  result.authentication = 'Isolated Codex auth copy; Claude access token only in child environment. No credential in retained evidence.';
  server = start(process.execPath, [path.join(repo, 'server/core/hub.mjs')], 'hub');
  await until(async () => { try { return (await fetch(base + '/healthz')).ok; } catch { return false; } }, 15000);
  for (const runtime of runtimes) await runCase(runtime);
} catch (error) { result.errors.push(error.message); console.log(JSON.stringify({ error: error.message })); }
finally { await cleanup(); }
process.exit(result.errors.length || result.cases.length !== runtimes.length || result.cases.some(c => !c.pass) || !result.cleanup.ownedGroupsAbsent ? 1 : 0);
