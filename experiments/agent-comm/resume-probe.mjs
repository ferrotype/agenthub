#!/usr/bin/env node
// Explicit live experiment: two runtimes, durable acknowledgements, CLI resume on boot.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(process.argv[2] || '');
if (!root.startsWith('/private/tmp/agenthub-agent-comm-resume-') || !root.endsWith('/resume')) throw new Error('Dedicated resume experiment directory required');
const dir = fileURLToPath(new URL('./', import.meta.url));
const matrix = [null, 'before-ack', 'after-ack'].flatMap(fault => ['codex', 'claude'].map(runtime => ({ runtime, fault, key: `${runtime}:${fault || 'queued'}` })));
const selection = process.argv[3]?.split(',');
if (selection?.some(key => !matrix.some(c => c.key === key))) throw new Error('Unknown case selection');
const cases = matrix.filter(c => !selection || selection.includes(c.key));
// A live provider may supply a multi-minute Retry-After. Keep the fixture bounded,
// while allowing the runtime's own retry policy to finish a recovery attempt.
const recoveryTimeoutMs = 900_000;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const inventoryFile = path.join(root, 'inventory.json');
const savedInventoryFile = path.join(dir, 'resume-inventory.json');
const previousInventory = fs.existsSync(savedInventoryFile) ? JSON.parse(fs.readFileSync(savedInventoryFile)) : null;
const inventory = { task: 'agenthub-agent-comm-resume-20261028', root, liveHubUsed: false, worktrees: [], flowIds: [], processes: [], sessions: [], paths: ['config.json', 'state.json', 'codex-home/ (private auth)', 'claude-home/ (private runtime state)', 'private/ (MCP credentials)', 'logs/', 'workspaces/', 'hub/', 'tmp/'], cleanup: 'Stop only recorded groups and remove exact task root after saving sanitized evidence.', ...(previousInventory ? { previousRun: previousInventory } : {}) };
const saveInventory = () => fs.writeFileSync(inventoryFile, JSON.stringify(inventory, null, 2) + '\n');
saveInventory();
const resultsFile = path.join(dir, 'resume-results.json');
const previousRun = fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile)) : null;
const result = { date: '2026-10-28', experiment: 'CLI resume on boot, acknowledgement-based consumption, labelled workers', caseSelection: cases.map(c => c.key), versions: {}, cases: [], errors: [], ...(previousRun ? { previousRun } : {}) };
const log = data => console.log(JSON.stringify(data));
const adminToken = crypto.randomBytes(24).toString('hex');
const probeSocket = net.createServer(); await new Promise(resolve => probeSocket.listen(0, '127.0.0.1', resolve));
const port = probeSocket.address().port; await new Promise(resolve => probeSocket.close(resolve));
const url = `http://127.0.0.1:${port}`;
for (const p of ['codex-home', 'claude-home', 'logs', 'hub', 'private', 'workspaces', 'tmp']) fs.mkdirSync(path.join(root, p), { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ port, url, adminToken, recoveryMode: 'resume' }), { mode: 0o600 });
const env = { ...process.env, AGENTHUB_HOME: path.join(root, 'hub'), CODEX_HOME: path.join(root, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(root, 'claude-home'), CLAUDE_SECURESTORAGE_CONFIG_DIR: path.join(root, 'claude-home'), TMPDIR: path.join(root, 'tmp') };
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_CHILD_SESSION', 'CODEX_THREAD_ID', 'CODEX_SESSION_ID', 'CODEX_TOOL_CALL_ID', 'CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_INTERNAL_ORIGINATOR_OVERRIDE']) delete env[k];
const recordProc = (proc, label) => { inventory.processes.push({ pid: proc.pid, group: proc.pid, label, state: 'running' }); saveInventory(); return proc; };
function recordAgents(s) {
  for (const a of Object.values(s.agents || {})) {
    for (const e of a.executions || []) if (e.pid && !inventory.processes.some(p => p.pid === e.pid)) inventory.processes.push({ pid: e.pid, group: e.pid, label: `${a.id}:${e.mode}`, executionId: e.id, state: 'recorded' });
    if (a.sessionId && !inventory.sessions.some(x => x.id === a.sessionId)) inventory.sessions.push({ id: a.sessionId, agentId: a.id, runtime: a.runtime, label: a.displayName });
  }
  saveInventory();
}
function disk() { const f = path.join(root, 'state.json'); const s = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : { agents: {}, events: [] }; recordAgents(s); return s; }
async function api(route, body) {
  const r = await fetch(url + route, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
  const data = await r.json(); if (!r.ok) throw new Error(`${route}: ${data.error}`); recordAgents(data); return data;
}
let server;
let activeCase;
let abortReason;
async function startServer() {
  const fd = fs.openSync(path.join(root, 'logs', `hub-${Date.now()}.log`), 'w');
  server = recordProc(spawn(process.execPath, [path.join(dir, 'fabric-server.mjs'), root], { env, detached: true, stdio: ['ignore', fd, fd] }), 'resume-hub'); fs.closeSync(fd);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url + '/healthz')).ok) return; } catch {} await pause(100); }
  throw new Error('Hub startup timed out');
}
async function stopGroup(pid, reason = 'cleanup') {
  const record = inventory.processes.find(x => x.pid === pid);
  if (record?.state === 'verified-absent') return;
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  for (let i = 0; i < 30; i++) { try { process.kill(-pid, 0); } catch { break; } await pause(100); }
  try { process.kill(-pid, 0); process.kill(-pid, 'SIGKILL'); await pause(150); } catch {}
  let absent = false; try { process.kill(-pid, 0); } catch (e) { absent = e.code === 'ESRCH'; }
  if (record) Object.assign(record, { state: absent ? 'verified-absent' : 'unknown', reason, checkedAt: new Date().toISOString() }); saveInventory();
  if (!absent) throw new Error(`Owned group ${pid} not verified absent`);
}
async function until(predicate, timeout = recoveryTimeoutMs, fromDisk = false) {
  const deadline = Date.now() + timeout; let s;
  while (Date.now() < deadline) {
    s = fromDisk ? disk() : await api('/state'); recordAgents(s);
    if (predicate(s)) return s;
    for (const a of Object.values(s.agents).filter(a => a.id === activeCase || a.delegatedBy === activeCase)) {
      const output = a.logFile && fs.existsSync(a.logFile) ? fs.readFileSync(a.logFile, 'utf8') : '';
      if (/"error":"authentication_failed"|OAuth session expired|Failed to authenticate/.test(output)) {
        abortReason = `Authentication failed for ${a.runtime}; stop the batch until login is repaired`;
        throw new Error(abortReason);
      }
    }
    await pause(200);
  }
  throw new Error('Timed out waiting for experiment condition');
}
async function codexLabelAndList(worker) {
  const fd = fs.openSync(path.join(root, 'logs', `listing-${Date.now()}.log`), 'w');
  const proc = recordProc(spawn('codex', ['app-server', '--listen', 'stdio://'], { env, detached: true, stdio: ['pipe', 'pipe', fd] }), 'label-and-list'); fs.closeSync(fd);
  let next = 1; const pending = new Map();
  const send = m => proc.stdin.write(JSON.stringify(m) + '\n');
  const lines = readline.createInterface({ input: proc.stdout });
  lines.on('line', line => { try { const m = JSON.parse(line), p = pending.get(m.id); if (p && !m.method) { pending.delete(m.id); clearTimeout(p.timer); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } } catch {} });
  const rpc = (method, params) => new Promise((resolve, reject) => { const id = next++; const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 15_000); pending.set(id, { resolve, reject, timer }); send({ id, method, params }); });
  try {
    await rpc('initialize', { clientInfo: { name: 'agenthub_resume_experiment', version: '0.1.0' } }); send({ method: 'initialized' });
    await rpc('thread/name/set', { threadId: worker.sessionId, name: worker.displayName });
    const list = await rpc('thread/list', { sourceKinds: ['exec'], limit: 100 });
    const found = list.data.find(x => x.id === worker.sessionId);
    return { visible: !!found, nativeLabel: found?.name, expectedLabel: worker.displayName, operation: 'thread/name/set then thread/list including exec' };
  } finally { lines.close(); for (const p of pending.values()) clearTimeout(p.timer); await stopGroup(proc.pid); }
}
async function labelled(worker) {
  const hub = { hubManaged: worker.hubManaged, role: worker.role, displayName: worker.displayName, sessionId: worker.sessionId };
  if (worker.runtime === 'codex') return { hub, ...await codexLabelAndList(worker) };
  const list = JSON.parse(execFileSync('claude', ['agents', '--json'], { env, cwd: path.join(root, 'workspaces', worker.id), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 }));
  const found = list.find(x => x.sessionId === worker.sessionId);
  return { hub, visible: !!found, nativeLabel: found?.name, expectedLabel: worker.displayName, operation: 'claude agents --json, no child-session hiding flag' };
}
async function runCase(runtime, fault) {
  const id = `${runtime}-${fault || 'queued'}-${crypto.randomBytes(3).toString('hex')}`;
  activeCase = id;
  const c = { id, coordinatorRuntime: runtime, fault: fault || 'queued-on-boot', assertions: {} }; result.cases.push(c); log({ case: id, phase: 'starting' });
  let workerId;
  try {
    await api('/start', { runtime, label: id, fault });
    let s = await until(s => {
      workerId = Object.values(s.agents).find(a => a.delegatedBy === id)?.id;
      return workerId && s.agents[workerId].gated && !alive(s.agents[id].pid) && s.agents[workerId].inbox.some(m => m.text === `HELLO_${id}`);
    });
    const originalSessionId = s.agents[id].sessionId;
    c.coordinatorSessionId = originalSessionId; c.workerId = workerId;
    c.assertions.genuinelyIdle = { pass: !alive(s.agents[id].pid) && !s.agents[id].held, initialProcessExited: true, heldStop: false };
    c.assertions.labelledWorker = await labelled(s.agents[workerId]);
    c.assertions.labelledWorker.pass = c.assertions.labelledWorker.visible && c.assertions.labelledWorker.hub.hubManaged && c.assertions.labelledWorker.nativeLabel === c.assertions.labelledWorker.expectedLabel;
    await api('/release', { agentId: workerId });
    s = await until(s => s.agents[workerId].result && !alive(s.agents[workerId].pid));
    let delivery = s.agents[id].inbox.find(m => m.kind === 'result');
    c.deliveryId = delivery.id; c.resultText = delivery.text;
    c.assertions.pendingBeforeBoot = { pass: !delivery.consumedAt && !s.agents[id].receipts.length && !s.agents[id].executions.some(e => e.mode === 'resume') };
    const initialBoot = s.boots; await stopGroup(server.pid, 'test hub restart with pending result'); await startServer();
    log({ case: id, phase: 'restarted-with-pending-result' });
    if (fault) {
      s = await until(s => s.events.some(e => e.agentId === id && e.kind === (fault === 'before-ack' ? 'fault_before_ack_commit' : 'ack_committed')) && !alive(server.pid), recoveryTimeoutMs, true);
      const before = s.agents[id].inbox.find(m => m.id === delivery.id);
      c.assertions.ackBoundary = { pass: fault === 'before-ack' ? !before.consumedAt : !!before.consumedAt, consumedBeforeRecovery: !!before.consumedAt, receiptCount: s.agents[id].receipts.length };
      c.firstResumePid = s.agents[id].pid;
      await stopGroup(c.firstResumePid, 'injected coordinator crash after hub fault, before reconnect');
      await stopGroup(server.pid, 'faulted hub reaped');
      await startServer();
      log({ case: id, phase: 'restarted-after-ack-boundary-fault' });
    }
    s = await until(s => s.agents[id].done && !!s.agents[id].inbox.find(m => m.id === delivery.id)?.consumedAt, recoveryTimeoutMs);
    await until(s => s.events.some(e => e.kind === 'boot_recovery_scan_complete' && e.boot === s.boots), 20_000);
    if (fault !== 'after-ack') s = await until(s => !alive(s.agents[id].pid), 25_000);
    delivery = s.agents[id].inbox.find(m => m.id === c.deliveryId);
    const receipts = s.agents[id].receipts.filter(r => r.deliveryId === c.deliveryId);
    const attempts = s.agents[id].executions.filter(e => e.mode === 'resume');
    c.assertions.receiptConsumed = { pass: receipts.length === 1 && receipts[0].text === delivery.text && !!delivery.consumedAt, receiptCount: receipts.length, consumedAt: delivery.consumedAt };
    c.assertions.sameSession = { pass: s.agents[id].sessionId === originalSessionId && attempts.every(e => e.requestedSessionId === originalSessionId) && !s.events.some(e => e.agentId === id && e.kind === 'session_identity_mismatch'), sessionId: s.agents[id].sessionId };
    c.assertions.contextRecovered = { pass: s.events.some(e => e.agentId === id && e.kind === 'ack_committed' && e.contextMatched), evidence: 'Exact original context proof required, omitted from resume prompt and MCP responses.' };
    c.assertions.stableDeliveryId = { pass: attempts.every(e => e.deliveries.length === 1 && e.deliveries[0] === c.deliveryId), deliveryAttempts: attempts.length };
    c.assertions.noDuplicateWorker = { pass: Object.values(s.agents).filter(a => a.delegatedBy === id).length === 1 && s.agents[workerId].executions.length === 1 };
    c.assertions.expectedResumeCount = { pass: attempts.length === (fault === 'before-ack' ? 2 : 1), count: attempts.length };
    // Restart again after consumption: the boot scanner must not resume an acknowledged result.
    const count = attempts.length; await stopGroup(server.pid, 'verify acknowledged results do not replay'); await startServer();
    s = await until(s => s.events.some(e => e.kind === 'boot_recovery_scan_complete' && e.boot === s.boots), 20_000);
    await pause(1200); s = await api('/state');
    c.assertions.noReplayAfterAck = { pass: s.agents[id].executions.filter(e => e.mode === 'resume').length === count && s.agents[id].receipts.length === 1 };
    c.boots = { initial: initialBoot, final: s.boots };
    c.pass = Object.values(c.assertions).every(a => a.pass === true);
    log({ case: id, phase: 'complete', pass: c.pass, assertions: c.assertions });
  } catch (e) {
    c.error = e.message; c.pass = false; log({ case: id, error: e.message });
    const s = disk(); c.runtimeErrors = Object.values(s.agents).filter(a => a.id === id || a.delegatedBy === id).map(a => ({ id: a.id, status: a.status, recoveryBlocked: a.recoveryBlocked, tail: a.logFile && fs.existsSync(a.logFile) ? fs.readFileSync(a.logFile, 'utf8').split('\n').slice(-4).join('\n').slice(-1800) : null }));
  } finally {
    const s = disk();
    c.events = s.events.filter(e => e.agentId === id || e.agentId === workerId || e.coordinator === id);
    for (const a of Object.values(s.agents).filter(a => a.id === id || a.id === workerId)) for (const e of a.executions || []) if (e.pid) await stopGroup(e.pid, 'case cleanup');
    fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(result, null, 2));
  }
}
let cleanupPromise;
function cleanup() {
  return cleanupPromise ||= (async () => {
    const finalState = disk();
    // Stop the recovery loop first so cleanup cannot cause another resume.
    if (server?.pid) await stopGroup(server.pid);
    for (const p of [...inventory.processes].reverse()) await stopGroup(p.pid);
    for (const c of result.cases) {
      c.events ||= finalState.events.filter(e => e.agentId === c.id || e.agentId === c.workerId || e.coordinator === c.id);
      if (c.pass === undefined) { c.status = 'interrupted'; c.pass = false; }
    }
    inventory.nativeSockets = inventory.processes.map(p => ({ path: `/tmp/cc-socks/${p.pid}.sock` })).filter(x => fs.existsSync(x.path));
    saveInventory();
    for (const socket of inventory.nativeSockets) { fs.rmSync(socket.path); socket.removed = true; }
    const service = 'Claude Code-credentials-' + crypto.createHash('sha256').update(env.CLAUDE_CONFIG_DIR).digest('hex').slice(0, 8);
    try {
      execFileSync('security', ['find-generic-password', '-s', service], { stdio: ['ignore', 'pipe', 'pipe'] });
      inventory.isolatedKeychain = { service, absent: false };
      result.errors.push('Unexpected task-scoped keychain item remains; inspect before removing this task root');
    } catch (e) { inventory.isolatedKeychain = { service, absent: e.status === 44 }; }
    const hookLog = path.join(root, 'hub', 'hooks.log');
    result.hookTransportErrors = fs.existsSync(hookLog) ? fs.readFileSync(hookLog, 'utf8').split('\n').filter(l => /unreachable/.test(l)) : [];
    result.cleanup = { ownedGroupsAbsent: inventory.processes.every(p => p.state === 'verified-absent'), liveHubUsed: false };
    // Prefer the latest trial for each scenario, including failures. A selected
    // rerun can complete the matrix without repeating already measured passes.
    result.latestMatrix = matrix.map(({ runtime, fault, key }) => {
      let run = result, depth = 0, found;
      while (run && !found) {
        found = run.cases.find(c => c.coordinatorRuntime === runtime && c.fault === (fault || 'queued-on-boot'));
        if (!found) { run = run.previousRun; depth++; }
      }
      return { key, caseId: found?.id || null, pass: found?.pass === true, evidenceDepth: found ? depth : null, versions: run?.versions || null };
    });
    fs.writeFileSync(resultsFile, JSON.stringify(result, null, 2) + '\n');
    for (const p of inventory.paths.map(p => p.split(' ')[0])) fs.rmSync(path.join(root, p), { recursive: true, force: true });
    fs.rmSync(path.join(root, 'results.json'), { force: true });
    inventory.removedPrivateState = true; inventory.cleanedAt = new Date().toISOString(); saveInventory();
    fs.writeFileSync(savedInventoryFile, JSON.stringify(inventory, null, 2) + '\n');
    log({ complete: true, passedCases: result.cases.filter(c => c.pass).length, totalCases: result.cases.length, cleanup: result.cleanup });
  })();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { result.errors.push(signal); void cleanup().finally(() => process.exit(130)); });
try {
  result.versions.codex = execFileSync('codex', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  result.versions.claude = execFileSync('claude', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  fs.copyFileSync(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json'), path.join(root, 'codex-home', 'auth.json')); fs.chmodSync(path.join(root, 'codex-home', 'auth.json'), 0o600);
  fs.writeFileSync(path.join(root, 'codex-home', 'config.toml'), 'model="gpt-6-astra"\nmodel_reasoning_effort="low"\nsandbox_mode="read-only"\napproval_policy="never"\n[features]\napps=false\nplugins=false\n');
  const credential = process.env.AGENTHUB_SPIKE_CLAUDE_CREDENTIAL_FILE ? fs.readFileSync(process.env.AGENTHUB_SPIKE_CLAUDE_CREDENTIAL_FILE) : execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const oauth = JSON.parse(credential).claudeAiOauth;
  if (!oauth?.accessToken || !(oauth.expiresAt > Date.now() + 60_000)) throw new Error('Claude access token is expired; run claude auth login before this probe');
  // Borrow only the current access token: isolated runtimes cannot rotate the user's refresh token.
  env.CLAUDE_CODE_OAUTH_TOKEN = oauth.accessToken;
  result.authentication = { claude: 'Unexpired access token in child environment only; no refresh credential copied', expiresAt: oauth.expiresAt };
  await startServer();
  for (const { runtime, fault } of cases) {
    await runCase(runtime, fault);
    if (abortReason) { result.errors.push(abortReason); break; }
  }
} catch (e) { result.errors.push(e.message); log({ fatal: e.message }); }
finally { await cleanup(); }
if (result.errors.length || result.cases.length !== cases.length || result.cases.some(c => !c.pass)) process.exitCode = 1;
