#!/usr/bin/env node
// Run the disposable CLI/hook experiment. No production server or user config is changed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import readline from 'node:readline';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(process.argv[2] || '');
if (!root.startsWith('/private/tmp/agenthub-agent-comm-') || !root.endsWith('/fabric')) throw new Error('Dedicated task root ending in /fabric required');
const dir = fileURLToPath(new URL('./', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const inventoryFile = path.join(root, 'inventory.json');
const priorInventory = fs.existsSync(path.join(dir, 'fabric-inventory.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'fabric-inventory.json'))) : null;
const inventory = { task: 'agenthub-agent-comm-20261028-fabric', root, liveHubUsed: false, worktrees: [], flowIds: [], processes: [], sessionIds: [], paths: ['config.json (private tokens)', 'state.json (private identity credentials)', 'hub/', 'codex-home/ (private auth copy)', 'claude-home/ (private auth copy)', 'private/ (MCP credentials)', 'workspaces/', 'logs/'], cleanup: 'Stop only recorded process groups, then remove this exact task directory after copying sanitized results.', ...(priorInventory ? { previousRun: priorInventory } : {}) };
const writeInventory = () => fs.writeFileSync(inventoryFile, JSON.stringify(inventory, null, 2) + '\n');
if (fs.existsSync(path.join(root, 'private-auth-source.json'))) inventory.paths.push('private-auth-source.json (temporary auth handoff; removed after copy)');
writeInventory();
const previousRun = fs.existsSync(path.join(dir, 'fabric-results.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'fabric-results.json'))) : null;
const results = { date: '2026-10-28', fixtureRevision: 'nonce-receipt-and-explicit-exec-listing', kind: 'experimental service reusing production CLI launchCommand and hook-client; not production AgentHub', versions: {}, cases: [], errors: [], ...(previousRun ? { previousRun: { ...previousRun, supersededReason: 'Strengthened receipt proof and explicit exec source listing; use latest cases for assertions.' } } : {}) };
const log = data => console.log(JSON.stringify(data));
const adminToken = crypto.randomBytes(24).toString('hex');
const sock = net.createServer(); await new Promise(resolve => sock.listen(0, '127.0.0.1', resolve));
const port = sock.address().port; await new Promise(resolve => sock.close(resolve));
const url = `http://127.0.0.1:${port}`;
const config = { port, url, adminToken };
fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config), { mode: 0o600 });
for (const name of ['hub', 'codex-home', 'claude-home', 'logs', 'private', 'workspaces']) fs.mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
const childEnv = { ...process.env, AGENTHUB_HOME: path.join(root, 'hub'), CODEX_HOME: path.join(root, 'codex-home'), CLAUDE_CONFIG_DIR: path.join(root, 'claude-home') };
delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
delete childEnv.CLAUDECODE;
const register = (proc, label) => { inventory.processes.push({ pid: proc.pid, group: proc.pid, label, state: 'running' }); writeInventory(); return proc; };
function recordAgents(snapshot) {
  for (const a of Object.values(snapshot.agents || {})) {
    if (a.pid && !inventory.processes.some(p => p.pid === a.pid)) inventory.processes.push({ pid: a.pid, group: a.pid, label: a.id, state: a.status });
    if (a.sessionId && !inventory.sessionIds.some(s => s.id === a.sessionId)) inventory.sessionIds.push({ id: a.sessionId, runtime: a.runtime, agentId: a.id });
  }
  writeInventory();
}
function readDisk() {
  if (!fs.existsSync(path.join(root, 'state.json'))) return { agents: {}, events: [] };
  const s = JSON.parse(fs.readFileSync(path.join(root, 'state.json'))); recordAgents(s); return s;
}
async function api(route, body) {
  const response = await fetch(url + route, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20_000) });
  const data = await response.json(); if (!response.ok) throw new Error(`${route}: ${data.error}`); return data;
}
let server;
async function startServer() {
  const fd = fs.openSync(path.join(root, 'logs', `server-${Date.now()}.log`), 'w');
  server = register(spawn(process.execPath, [path.join(dir, 'fabric-server.mjs'), root], { env: childEnv, detached: true, stdio: ['ignore', fd, fd] }), 'fabric-server'); fs.closeSync(fd);
  for (let i = 0; i < 100; i++) { try { if ((await fetch(url + '/healthz')).ok) return; } catch {} await pause(100); }
  throw new Error('Fabric server did not become ready');
}
async function stopGroup(pid) {
  const recorded = inventory.processes.find(p => p.pid === pid);
  if (recorded?.state === 'verified-absent') return true; // Do not signal an old ID again.
  const signal = value => { try { process.kill(-pid, value); return true; } catch { return false; } };
  signal('SIGTERM');
  for (let i = 0; i < 30; i++) { try { process.kill(-pid, 0); } catch { break; } await pause(100); }
  try { process.kill(-pid, 0); signal('SIGKILL'); await pause(200); } catch {}
  let absent = false; try { process.kill(-pid, 0); } catch (e) { absent = e.code === 'ESRCH'; }
  const p = inventory.processes.find(p => p.pid === pid); if (p) { p.state = absent ? 'verified-absent' : 'not-verified'; p.cleanedAt = new Date().toISOString(); } writeInventory();
  return absent;
}
async function until(predicate, timeout = 140_000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { last = await api('/state'); recordAgents(last); if (predicate(last)) return last; await pause(250); }
  throw Object.assign(new Error('Condition timed out'), { snapshot: last });
}
async function codexList() {
  const fd = fs.openSync(path.join(root, 'logs', `list-${Date.now()}.log`), 'w');
  const proc = register(spawn('codex', ['app-server', '--listen', 'stdio://'], { env: childEnv, detached: true, stdio: ['pipe', 'pipe', fd] }), 'codex-listing'); fs.closeSync(fd);
  const pending = new Map(); let next = 1;
  const send = msg => proc.stdin.write(JSON.stringify(msg) + '\n');
  const lines = readline.createInterface({ input: proc.stdout });
  lines.on('line', line => { try { const m = JSON.parse(line); const p = pending.get(m.id); if (p && !m.method) { pending.delete(m.id); clearTimeout(p.timer); m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result); } } catch {} });
  const rpc = (method, params) => new Promise((resolve, reject) => { const id = next++; const timer = setTimeout(() => { pending.delete(id); reject(new Error('Listing RPC timed out')); }, 15_000); pending.set(id, { resolve, reject, timer }); send({ id, method, params }); });
  try {
    await rpc('initialize', { clientInfo: { name: 'agenthub_fabric_listing', version: '0.1.0' } }); send({ method: 'initialized' });
    const interactive = await rpc('thread/list', { limit: 100 });
    const exec = await rpc('thread/list', { limit: 100, sourceKinds: ['exec'] });
    return { interactive, exec };
  }
  finally { lines.close(); await stopGroup(proc.pid); for (const p of pending.values()) clearTimeout(p.timer); }
}
async function visibility(worker) {
  if (worker.runtime === 'claude') {
    try {
      const output = execFileSync('claude', ['agents', '--json'], { env: childEnv, cwd: path.join(root, 'workspaces', worker.id), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
      return { pass: !output.includes(worker.sessionId), operation: 'claude agents --json', sessionId: worker.sessionId, childSessionEnv: true, listing: JSON.parse(output), limitation: 'Call site identifies checkpoint versus post-result timing. An exited worker disappearing from this live registry is not a hidden-session guarantee. Does not establish desktop app, resume picker, or prompt-history visibility.' };
    } catch (err) { return { pass: null, error: err.message }; }
  }
  try {
    const lists = await codexList();
    const found = lists.exec.data?.filter(t => t.id === worker.sessionId).map(t => ({ id: t.id, source: t.source, ephemeral: t.ephemeral }));
    return { pass: !found?.length, defaultInteractiveListHidden: !lists.interactive.data?.some(t => t.id === worker.sessionId), operation: 'thread/list with explicit sourceKinds:[exec], no cwd filter', sessionId: worker.sessionId, found, limitation: 'Default thread/list excludes exec sources and is not evidence that workers are unlisted everywhere.' };
  }
  catch (err) { return { pass: null, error: err.message }; }
}
async function runCase(runtime, restart) {
  const label = `${runtime}-${restart ? 'restart' : 'baseline'}-${crypto.randomBytes(3).toString('hex')}`;
  const result = { coordinatorRuntime: runtime, restart, label, assertions: {} }; results.cases.push(result); log({ case: label, phase: 'starting' });
  let child;
  try {
    const lead = await api('/start', { runtime, label }); result.coordinatorId = lead.id;
    let s = await until(s => {
      child = Object.values(s.agents).find(a => a.delegatedBy === lead.id);
      return child?.gated && s.agents[lead.id].held && s.agents[lead.id].receipts.some(r => r.text.includes(`PEER_${child.id}`));
    });
    child = s.agents[child.id]; result.workerId = child.id;
    result.assertions.peerToCoordinator = { pass: s.agents[lead.id].receipts.some(r => r.text.includes(`PEER_${child.id}`)), beforeWorkerCompletion: !child.completedAt };
    result.assertions.retrySpawn = { pass: s.events.some(e => e.kind === 'spawn_replayed' && e.coordinator === lead.id) && Object.values(s.agents).filter(a => a.delegatedBy === lead.id).length === 1 };
    result.assertions.hiddenWorker = await visibility(child);
    log({ case: label, phase: 'worker-gated-coordinator-held', hidden: result.assertions.hiddenWorker.pass });
    if (restart) {
      const oldBoot = s.boots; await stopGroup(server.pid); await pause(600); await startServer();
      result.restartedFromBoot = oldBoot; result.restartedToBoot = (await api('/state')).boots;
      result.replayedAfterRestart = await api('/replay-spawn', { agentId: lead.id });
      await until(s => s.agents[child.id].gated, 20_000);
      log({ case: label, phase: 'hub-restarted-worker-reconnected' });
    }
    await api('/release', { agentId: child.id });
    s = await until(s => s.agents[child.id].result, 100_000);
    result.workerResult = s.agents[child.id].result;
    result.assertions.coordinatorToPeer = { pass: result.workerResult.includes(`HELLO_${lead.id}`), beforeWorkerCompletion: true, transport: 'explicit inbox read after checkpoint; not active-turn push injection' };
    try { s = await until(s => s.agents[lead.id].done, restart ? 15_000 : 65_000); }
    catch (err) { s = err.snapshot || await api('/state'); }
    result.assertions.heldResultDelivery = { pass: !!s.agents[lead.id].done, exactResultWithFreshNonceConsumed: s.agents[lead.id].receipts.some(r => r.text.includes(s.agents[child.id].result)), transport: 'held Stop hook continuation; not a completed idle turn', coordinatorStatus: s.agents[lead.id].status, resultPersisted: !!s.agents[child.id].result, pendingResult: s.agents[lead.id].inbox.some(m => m.kind === 'result' && !m.injectedAt) };
    result.assertions.idleResultDelivery = { pass: null, reason: 'CLI coordinator is parked in a held Stop hook. Genuine idle continuation is tested separately through runtime transports.' };
    result.assertions.restartResultDelivery = restart ? { ...result.assertions.heldResultDelivery } : { pass: null, reason: 'No restart in baseline' };
    result.assertions.hiddenAfterResult = await visibility(s.agents[child.id]);
    result.assertions.exactlyOneWorker = { pass: Object.values(s.agents).filter(a => a.delegatedBy === lead.id).length === 1, limitation: 'Does not cover crash between OS spawn and recording its PID.' };
    result.receipts = s.agents[lead.id].receipts;
    log({ case: label, phase: 'finished', assertions: result.assertions });
  } catch (err) { result.error = err.message; log({ case: label, error: err.message }); }
  finally {
    const s = readDisk(); const involved = Object.values(s.agents).filter(a => a.id === label || a.delegatedBy === label);
    result.events = s.events.filter(e => e.agentId === label || involved.some(a => a.id === e.agentId) || e.coordinator === label);
    for (const a of involved) if (a.pid) await stopGroup(a.pid);
    fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(results, null, 2) + '\n');
  }
}
let cleanupPromise;
function cleanup() {
  return cleanupPromise ||= (async () => {
    readDisk();
    for (const p of [...inventory.processes].reverse()) await stopGroup(p.pid);
    results.cleanup = { ownedGroupsAbsent: inventory.processes.every(p => p.state === 'verified-absent'), liveHubUsed: false };
    fs.writeFileSync(path.join(dir, 'fabric-results.json'), JSON.stringify(results, null, 2) + '\n');
    for (const name of ['config.json', 'state.json', 'hub', 'codex-home', 'claude-home', 'private', 'private-auth-source.json', 'workspaces', 'logs', 'results.json']) fs.rmSync(path.join(root, name), { recursive: true, force: true });
    inventory.removedTaskState = true; inventory.retainedEvidence = 'experiments/agent-comm/fabric-results.json'; writeInventory();
    fs.writeFileSync(path.join(dir, 'fabric-inventory.json'), JSON.stringify(inventory, null, 2) + '\n');
    log({ complete: true, cleanup: results.cleanup });
  })();
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  results.errors.push(`Probe interrupted by ${signal}`);
  void cleanup().finally(() => process.exit(130));
});
try {
  results.versions.codex = execFileSync('codex', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  results.versions.claude = execFileSync('claude', ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  fs.copyFileSync(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'auth.json'), path.join(root, 'codex-home', 'auth.json')); fs.chmodSync(path.join(root, 'codex-home', 'auth.json'), 0o600);
  fs.writeFileSync(path.join(root, 'codex-home', 'config.toml'), 'model="gpt-6-astra"\nmodel_reasoning_effort="low"\nsandbox_mode="read-only"\napproval_policy="never"\n[features]\napps=false\nplugins=false\n');
  // A task-local credential copy may be supplied by the companion transport probe.
  // Never print credentials or place them in repository evidence.
  if (process.env.AGENTHUB_SPIKE_CLAUDE_CREDENTIAL_FILE) fs.copyFileSync(process.env.AGENTHUB_SPIKE_CLAUDE_CREDENTIAL_FILE, path.join(root, 'claude-home', '.credentials.json'));
  else {
    const credentials = execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    fs.writeFileSync(path.join(root, 'claude-home', '.credentials.json'), credentials, { mode: 0o600 });
  }
  fs.chmodSync(path.join(root, 'claude-home', '.credentials.json'), 0o600);
  fs.rmSync(path.join(root, 'private-auth-source.json'), { force: true });
  await startServer();
  for (const restart of [false, true]) for (const runtime of ['codex', 'claude']) await runCase(runtime, restart);
} catch (err) { results.errors.push(err.message); log({ fatal: err.message }); }
finally {
  await cleanup();
}
