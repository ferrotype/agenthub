import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { auditHeadlessGrants, headlessAuditExitCode, DELEGATION_TOOLS } from '../../cli/headless-grants.mjs';
import { startHub } from '../helpers.mjs';

const CLI = fileURLToPath(new URL('../../cli/agenthub.mjs', import.meta.url));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-headless-grants-'));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project'), hub = path.join(root, 'hub');
  for (const dir of [home, cwd, hub, path.join(cwd, '.git')]) fs.mkdirSync(dir, { recursive: true });
  const inventory = { task: 'headless-grants', root, paths: ['home/', 'project/', 'hub/', 'inventory.json'], processes: [], sessions: [], flows: [], worktrees: [], liveHubUsed: false, cleanup: 'Stop any recorded fixture hub, verify its PID absent, then remove this exact fixture root.' };
  const save = () => fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory, null, 2)); save();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexFile = path.join(home, '.codex', 'config.toml'), claudeFile = path.join(home, '.claude', 'settings.json');
  const audit = (client = 'codex', options = {}) => auditHeadlessGrants({ client, userHome: home, cwd, env: {}, ...options });
  return { root, home, cwd, hub, codexFile, claudeFile, audit, inventory, save };
}

test('Codex audit parses quoted/dotted/inline TOML and does not change configuration', t => {
  const f = fixture(t);
  const source = `# Comments and unrelated tables remain intact\nmodel = "fixture"\n[mcp_servers."agenthub"]\ncommand = "node"\ndefault_tools_approval_mode = "approve"\ntools.agenthub_agent_spawn = { approval_mode = "approve" }\n[mcp_servers.agenthub.tools."agenthub_agent_complete"]\napproval_mode = 'approve'\n`;
  write(f.codexFile, source);
  const audit = f.audit();
  assert.equal(audit.assessment, 'grants-configured'); assert.equal(headlessAuditExitCode(audit), 0);
  assert.deepEqual(audit.tools.map(t => t.name), DELEGATION_TOOLS);
  assert.ok(audit.tools.every(t => t.permission === 'grant'));
  assert.equal(audit.effectivePolicyVerified, false); assert.equal(audit.inferenceRun, false); assert.equal(audit.readOnly, true);
  assert.equal(fs.readFileSync(f.codexFile, 'utf8'), source);
  assert.match(audit.scope, /delegation tool grants/);
});

test('existing explicit delegation grants report the new enrollment, peer and cancellation grants missing', t => {
  const f = fixture(t);
  const oldTools = ['agenthub_session_connect', 'agenthub_instruction_read', 'agenthub_agent_spawn', 'agenthub_agent_send',
    'agenthub_agent_receive', 'agenthub_agent_complete', 'agenthub_agent_acknowledge', 'agenthub_agent_status'];
  const newTools = ['agenthub_agent_enroll', 'agenthub_agent_cancel', 'agenthub_agent_peers', 'agenthub_session_find', 'agenthub_session_assign', 'agenthub_session_send', 'agenthub_session_release', 'agenthub_board_post', 'agenthub_board_list', 'agenthub_board_get', 'agenthub_board_retract', 'agenthub_board_claim', 'agenthub_board_rate'];
  write(f.codexFile, oldTools.map(name => `[mcp_servers.agenthub.tools.${name}]\napproval_mode="approve"\n`).join(''));
  write(f.claudeFile, JSON.stringify({ permissions: { allow: oldTools.map(name => `mcp__agenthub__${name}`) } }));
  for (const client of ['codex', 'claude-code']) {
    const audit = f.audit(client);
    assert.equal(audit.assessment, 'needs-attention');
    assert.deepEqual(audit.tools.filter(tool => tool.permission === 'missing').map(tool => tool.name), newTools);
    assert.ok(audit.tools.filter(tool => oldTools.includes(tool.name)).every(tool => tool.permission === 'grant'));
  }
});

test('Codex per-tool prompts and exposure restrictions override a server grant', t => {
  const f = fixture(t);
  write(f.codexFile, `[mcp_servers.agenthub]\ndefault_tools_approval_mode="approve"\ndisabled_tools=["agenthub_agent_send"]\n[mcp_servers.agenthub.tools.agenthub_agent_spawn]\napproval_mode="prompt"\n`);
  let audit = f.audit();
  assert.equal(audit.tools.find(t => t.name === 'agenthub_agent_spawn').permission, 'ask');
  assert.equal(audit.tools.find(t => t.name === 'agenthub_agent_send').permission, 'deny');
  assert.equal(audit.assessment, 'needs-attention'); assert.equal(headlessAuditExitCode(audit), 1);
  write(f.codexFile, '[mcp_servers.agenthub]\ndefault_tools_approval_mode="approve"\nenabled_tools=["agenthub_session_connect"]\n');
  audit = f.audit(); assert.equal(audit.tools.filter(t => t.permission === 'deny').length, DELEGATION_TOOLS.length - 1);
  write(f.codexFile, '[mcp_servers.agenthub]\ndefault_tools_approval_mode="approve"\nenabled=false\n');
  assert.ok(f.audit().tools.every(t => t.permission === 'deny'));
});

test('Codex missing grants are distinguished from conditional or unsupported policy', t => {
  const f = fixture(t);
  const missing = f.audit(); assert.equal(missing.assessment, 'needs-attention'); assert.ok(missing.tools.every(t => t.permission === 'missing'));
  for (const value of ['auto', 'writes', 'unexpected']) {
    write(f.codexFile, `[mcp_servers.agenthub]\ndefault_tools_approval_mode="${value}"\n`);
    const audit = f.audit(); assert.equal(audit.assessment, 'unknown'); assert.equal(headlessAuditExitCode(audit), 2);
  }
  write(f.codexFile, 'profile="work"\n[mcp_servers.agenthub]\ndefault_tools_approval_mode="approve"\n');
  assert.equal(f.audit().assessment, 'unknown', 'profile selection is not silently ignored');
  write(f.codexFile, 'mcp_servers="bad"\n');
  assert.equal(f.audit().assessment, 'unknown', 'invalid server structure is not a missing grant');
  write(f.codexFile, '[mcp_servers.agenthub]\ndefault_tools_approval_mode="approve"\n[mcp_servers.agenthub.tools.agenthub_agent_spawn]\nenabled=false\n');
  assert.equal(f.audit().tools.find(t => t.name === 'agenthub_agent_spawn').permission, 'unknown', 'unsupported per-tool disable must not look granted');
});

test('Codex candidate project layers and CODEX_HOME are explicit, without claiming effective trust', t => {
  const f = fixture(t), alternate = path.join(f.root, 'codex-home'), child = path.join(f.cwd, 'nested'); fs.mkdirSync(child);
  write(f.codexFile, '[mcp_servers.agenthub]\nenabled=false\n');
  write(path.join(alternate, 'config.toml'), '[mcp_servers.agenthub]\ndefault_tools_approval_mode="approve"\n');
  write(path.join(f.cwd, '.codex', 'config.toml'), '[mcp_servers.agenthub.tools.agenthub_agent_send]\napproval_mode="prompt"\n');
  const audit = f.audit('codex', { cwd: child, env: { CODEX_HOME: alternate } });
  assert.equal(audit.sources[0].path, path.join(alternate, 'config.toml'));
  assert.equal(audit.tools.find(t => t.name === 'agenthub_agent_send').permission, 'ask');
  assert.equal(audit.tools.find(t => t.name === 'agenthub_session_connect').permission, 'grant');
  assert.match(audit.limitations.join(' '), /workspace trust/);
  assert.equal(audit.effectivePolicyVerified, false);
});

test('unreadable/malformed candidate files produce unknown without leaking parser input', t => {
  const f = fixture(t);
  write(f.codexFile, '[mcp_servers.agenthub]\ndefault_tools_approval_mode="approve"\n');
  write(path.join(f.cwd, '.codex', 'config.toml'), 'private_credential="secret-not-for-report\n');
  let audit = f.audit(); assert.equal(audit.assessment, 'unknown'); assert.ok(!JSON.stringify(audit).includes('secret-not-for-report'));
  write(f.claudeFile, '{"private_credential":"secret-not-for-report", nope}');
  audit = f.audit('claude-code'); assert.equal(audit.assessment, 'unknown'); assert.ok(!JSON.stringify(audit).includes('secret-not-for-report'));
});

test('Claude exact and server-scoped grants combine with deny and ask precedence across candidate files', t => {
  const f = fixture(t), alternate = path.join(f.root, 'claude-config');
  write(f.claudeFile, JSON.stringify({ permissions: { deny: ['mcp__agenthub__*'] } }));
  write(path.join(alternate, 'settings.json'), JSON.stringify({ permissions: { allow: ['mcp__agenthub__*'] } }));
  write(path.join(f.cwd, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: ['mcp__agenthub__agenthub_agent_spawn'], allow: ['mcp__agenthub__agenthub_agent_send'] } }));
  write(path.join(f.cwd, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['mcp__agenthub__agenthub_agent_send'] } }));
  const audit = f.audit('claude-code', { env: { CLAUDE_CONFIG_DIR: alternate } });
  assert.equal(audit.sources[0].path, path.join(alternate, 'settings.json'));
  assert.equal(audit.tools.find(t => t.name === 'agenthub_agent_spawn').permission, 'ask');
  assert.equal(audit.tools.find(t => t.name === 'agenthub_agent_send').permission, 'deny');
  assert.equal(audit.tools.find(t => t.name === 'agenthub_session_connect').permission, 'grant');
  assert.equal(audit.effectivePolicyVerified, false);
});

test('Claude supports server-only grants, skips unanchored allow globs and handles deny globs', t => {
  const f = fixture(t);
  write(f.claudeFile, JSON.stringify({ permissions: { allow: ['mcp__agenthub'] } }));
  assert.equal(f.audit('claude-code').assessment, 'grants-configured');
  write(f.claudeFile, JSON.stringify({ permissions: { allow: ['*', 'mcp__*'] } }));
  assert.ok(f.audit('claude-code').tools.every(t => t.permission === 'missing'));
  write(f.claudeFile, JSON.stringify({ permissions: { allow: ['mcp__agenthub__*'], deny: ['mcp__*'] } }));
  assert.ok(f.audit('claude-code').tools.every(t => t.permission === 'deny'));
  write(f.claudeFile, JSON.stringify({ permissions: { allow: ['mcp__agenthub__*'], ask: ['mcp*'] } }));
  assert.ok(f.audit('claude-code').tools.every(t => t.permission === 'ask'), 'bare-name ask globs match the full tool name');
});

test('Claude argument-scoped or unsupported relevant rules cannot establish unconditional grants', t => {
  const f = fixture(t);
  write(f.claudeFile, JSON.stringify({ permissions: { allow: ['mcp__agenthub__*'], deny: ['mcp__agenthub__agenthub_agent_spawn(runtime:claude)'] } }));
  let audit = f.audit('claude-code'); assert.equal(audit.tools.find(t => t.name === 'agenthub_agent_spawn').permission, 'unknown');
  assert.equal(audit.assessment, 'unknown');
  write(f.claudeFile, JSON.stringify({ permissions: { allow: ['mcp__agenthub__[abc]'] } }));
  assert.equal(f.audit('claude-code').assessment, 'unknown');
  write(f.claudeFile, JSON.stringify({ permissions: { allow: 'mcp__agenthub__*' } }));
  assert.equal(f.audit('claude-code').assessment, 'unknown');
});

test('Claude repeated and interleaved star rules finish within a bounded audit', { timeout: 5000 }, async t => {
  const f = fixture(t);
  write(f.claudeFile, JSON.stringify({ permissions: {
    allow: ['mcp__agenthub__' + '*'.repeat(64), 'mcp__agenthub__*a*g*e*n*t*h*u*b*'],
    deny: ['mcp__agenthub__' + '*'.repeat(64) + 'Z', 'mcp__agenthub__' + '*a'.repeat(64) + 'Z'],
  } }));
  // Isolate the audit so a regression to backtracking regex can be timed out
  // and terminated instead of hanging the test runner's event loop.
  const worker = new Worker(`const {parentPort,workerData}=require('node:worker_threads'); import(workerData.module).then(({auditHeadlessGrants})=>parentPort.postMessage(auditHeadlessGrants(workerData.options)));`, {
    eval: true, workerData: { module: new URL('../../cli/headless-grants.mjs', import.meta.url).href, options: { client: 'claude-code', cwd: f.cwd, userHome: f.home, env: {} } },
  });
  let timer;
  try {
    const audit = await new Promise((resolve, reject) => {
      worker.once('message', resolve); worker.once('error', reject);
      timer = setTimeout(() => reject(new Error('Valid star-only rules stalled the audit')), 2000);
    });
    assert.equal(audit.assessment, 'grants-configured');
    assert.ok(audit.tools.every(tool => tool.permission === 'grant'));
  } finally { clearTimeout(timer); await worker.terminate(); }
});

test('unsupported desktop and unavailable cwd audits return unknown exit status without reading configuration', t => {
  const f = fixture(t);
  const desktop = f.audit('claude-desktop'); assert.equal(desktop.assessment, 'not-applicable'); assert.equal(headlessAuditExitCode(desktop), 2); assert.equal(desktop.sources.length, 0);
  assert.equal(headlessAuditExitCode(f.audit('codex', { cwd: path.join(f.root, 'missing') })), 2);
});

test('CLI headless audit exit codes are separate from ordinary bridge connectivity and never grant permissions', async t => {
  const f = fixture(t);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^AGENT_?HUB_/.test(key))), HOME: f.home, AGENTHUB_HOME: f.hub, CODEX_HOME: path.join(f.home, '.codex'), CLAUDE_CONFIG_DIR: path.join(f.home, '.claude') };
  const cli = args => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: f.cwd, env, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(r.error); return { code: r.status, out: r.stdout, error: r.stderr };
  };
  const hub = await startHub({ home: f.root, env: { AGENTHUB_HOME: f.hub } });
  f.inventory.processes.push({ pid: hub.child.pid, label: 'fixture-hub', state: 'running' }); f.save();
  try {
    const install = cli(['mcp', 'install', '--client', 'codex', '--hub-url', hub.base]); assert.equal(install.code, 0, install.error);
    const normal = cli(['mcp', 'doctor', '--client', 'codex', '--json']); assert.equal(normal.code, 0, normal.error);
    assert.equal(JSON.parse(normal.out).runtimePermissionsVerified, false); assert.equal(JSON.parse(normal.out).headless, undefined);
    const baseText = fs.readFileSync(f.codexFile, 'utf8');
    const args = ['mcp', 'doctor', '--client', 'codex', '--headless', '--cwd', f.cwd, '--json'];
    let result = cli(args); assert.equal(result.code, 1); assert.equal(JSON.parse(result.out).headless.assessment, 'needs-attention');
    assert.equal(fs.readFileSync(f.codexFile, 'utf8'), baseText, 'audit did not add grants');
    write(f.codexFile, `${baseText}\ndefault_tools_approval_mode="approve"\n`);
    result = cli(args); assert.equal(result.code, 0, result.out); assert.equal(JSON.parse(result.out).headless.assessment, 'grants-configured');
    const human = cli(args.filter(x => x !== '--json')); assert.match(human.out, /effective runtime policy unverified/);
    write(path.join(f.cwd, '.codex', 'config.toml'), 'invalid = [');
    result = cli(args); assert.equal(result.code, 2); assert.equal(JSON.parse(result.out).headless.assessment, 'unknown');
    fs.rmSync(path.join(f.cwd, '.codex'), { recursive: true });
    const alternate = path.join(f.root, 'other-codex'); env.CODEX_HOME = alternate;
    write(path.join(alternate, 'config.toml'), fs.readFileSync(f.codexFile, 'utf8'));
    result = cli(args); assert.equal(result.code, 0); assert.equal(JSON.parse(result.out).headless.sources[0].path, path.join(alternate, 'config.toml'));
    write(path.join(alternate, 'config.toml'), '[mcp_servers.agenthub]\ncommand="different"\nargs=[]\ndefault_tools_approval_mode="approve"\n');
    result = cli(args); assert.equal(result.code, 1, 'ordinary installation check must use the same CODEX_HOME as grants'); assert.equal(JSON.parse(result.out).installed, false);
    assert.equal(cli(['mcp', 'status', '--client', 'codex', '--cwd']).code, 2);
    assert.equal(cli(['mcp', 'install', '--client', 'codex', '--headless']).code, 2);
  } finally {
    await hub.stop();
    assert.throws(() => process.kill(hub.child.pid, 0), error => error.code === 'ESRCH');
    f.inventory.processes[0].state = 'verified-absent'; f.save();
  }
});
