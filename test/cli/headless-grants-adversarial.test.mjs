import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { auditHeadlessGrants, DELEGATION_TOOLS } from '../../cli/headless-grants.mjs';

const write = (file, contents) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, contents); };
const full = name => `mcp__agenthub__${name}`;
const grant = '[mcp_servers.agenthub]\ndefault_tools_approval_mode="approve"\n';
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-grants-adversarial-')));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project'), hub = path.join(root, 'hub');
  for (const dir of [home, cwd, hub, path.join(cwd, '.git')]) fs.mkdirSync(dir, { recursive: true });
  write(path.join(root, 'inventory.json'), JSON.stringify({ task: 'headless-grants-adversarial', root,
    paths: ['home/', 'project/', 'hub/', 'inventory.json'], processes: [], sessions: [], flows: [], worktrees: [], liveHubUsed: false,
    cleanup: 'Tests own only this exact fixture root and in-process workers. Terminate workers, then remove this root.' }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const codexFile = path.join(home, '.codex/config.toml'), claudeFile = path.join(home, '.claude/settings.json');
  const audit = (client = 'codex', options = {}) => auditHeadlessGrants({ client, cwd, userHome: home, env: {}, ...options });
  return { root, home, cwd, hub, codexFile, claudeFile, audit };
}
const permissions = result => Object.fromEntries(result.tools.map(tool => [tool.name, tool.permission]));

test('a symlinked working directory cannot omit restrictive repository ancestors', t => {
  const f = fixture(t), child = path.join(f.cwd, 'nested'), alias = path.join(f.root, 'alias');
  fs.mkdirSync(child); fs.symlinkSync(child, alias, 'dir');
  write(f.codexFile, grant);
  write(path.join(f.cwd, '.codex/config.toml'), '[mcp_servers.agenthub]\nenabled=false\n');
  write(f.claudeFile, JSON.stringify({ permissions: { allow: ['mcp__agenthub__*'] } }));
  write(path.join(f.cwd, '.claude/settings.local.json'), JSON.stringify({ permissions: { deny: ['mcp__agenthub__*'] } }));
  for (const client of ['codex', 'claude-code']) {
    const canonical = f.audit(client, { cwd: child }), linked = f.audit(client, { cwd: alias });
    assert.ok(canonical.tools.every(tool => tool.permission === 'deny'));
    assert.deepEqual(permissions(linked), permissions(canonical), client);
    assert.equal(linked.assessment, 'needs-attention');
  }
});

test('Codex generated exposure and explicit-grant combinations obey independent truth table', t => {
  const f = fixture(t), tool = 'agenthub_agent_spawn';
  const modes = [undefined, 'approve', 'prompt', 'auto', 'writes'];
  let cases = 0;
  for (const enabled of [undefined, true, false]) for (const included of [undefined, true, false]) {
    for (const disabled of [false, true]) for (const serverMode of modes) for (const toolMode of modes) {
      const lines = ['[mcp_servers.agenthub]'];
      if (enabled !== undefined) lines.push(`enabled=${enabled}`);
      if (included !== undefined) lines.push(`enabled_tools=${JSON.stringify(included ? DELEGATION_TOOLS : DELEGATION_TOOLS.filter(name => name !== tool))}`);
      if (disabled) lines.push(`disabled_tools=["${tool}"]`);
      if (serverMode !== undefined) lines.push(`default_tools_approval_mode="${serverMode}"`);
      if (toolMode !== undefined) lines.push(`[mcp_servers.agenthub.tools.${tool}]`, `approval_mode="${toolMode}"`);
      write(f.codexFile, lines.join('\n'));
      const mode = toolMode ?? serverMode;
      const expected = enabled === false || included === false || disabled ? 'deny'
        : mode === undefined ? 'missing' : ({ approve: 'grant', prompt: 'ask', auto: 'unknown', writes: 'unknown' })[mode];
      assert.equal(permissions(f.audit())[tool], expected, JSON.stringify({ enabled, included, disabled, serverMode, toolMode }));
      cases++;
    }
  }
  assert.equal(cases, 450);
});

test('Claude exact rules retain deny and ask precedence across every three-layer placement', t => {
  const f = fixture(t), tool = 'agenthub_agent_send';
  const files = [f.claudeFile, path.join(f.cwd, '.claude/settings.json'), path.join(f.cwd, '.claude/settings.local.json')];
  const choices = ['none', 'allow', 'ask', 'deny'];
  let cases = 0;
  for (const user of choices) for (const project of choices) for (const local of choices) {
    const selection = [user, project, local];
    files.forEach((file, i) => write(file, JSON.stringify({ permissions: selection[i] === 'none' ? {} : { [selection[i]]: [full(tool)] } })));
    const expected = selection.includes('deny') ? 'deny' : selection.includes('ask') ? 'ask' : selection.includes('allow') ? 'grant' : 'missing';
    const audit = f.audit('claude-code');
    assert.equal(permissions(audit)[tool], expected, selection.join('/'));
    assert.ok(audit.tools.filter(entry => entry.name !== tool).every(entry => entry.permission === 'missing'));
    cases++;
  }
  assert.equal(cases, 64);
});

test('Claude generated anchored glob rules agree with a short-pattern regex oracle', t => {
  const f = fixture(t), prefix = 'mcp__agenthub__';
  // Keep the independent regex oracle deliberately short: these patterns have
  // at most three wildcards and cannot reproduce the production glob DoS case.
  const suffixes = ['', '*', '**', 'agenthub_*', 'agenthub_agent_*', 'agenthub_*_send', '*send', 'agenthub.agent.send', 'AGENTHUB*'];
  for (const name of DELEGATION_TOOLS) for (const i of [0, Math.floor(name.length / 2), name.length]) suffixes.push(name.slice(0, i) + '*' + name.slice(i));
  for (const suffix of new Set(suffixes)) {
    const pattern = prefix + suffix;
    const regex = new RegExp('^' + pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    write(f.claudeFile, JSON.stringify({ permissions: { allow: [pattern] } }));
    for (const entry of f.audit('claude-code').tools) assert.equal(entry.permission, regex.test(full(entry.name)) ? 'grant' : 'missing', pattern + ':' + entry.name);
  }
});

test('Codex nested candidate overrides replace arrays and retain unrelated per-tool grants', t => {
  const f = fixture(t), child = path.join(f.cwd, 'a/b'); fs.mkdirSync(child, { recursive: true });
  write(f.codexFile, grant + 'disabled_tools=["agenthub_agent_send"]\n[mcp_servers.agenthub.tools.agenthub_agent_spawn]\napproval_mode="prompt"\n');
  write(path.join(f.cwd, '.codex/config.toml'), '[mcp_servers.agenthub]\ndisabled_tools=[]\nenabled_tools=["agenthub_session_connect"]\n');
  const last = path.join(child, '.codex/config.toml');
  write(last, '[mcp_servers.agenthub]\nenabled_tools=["agenthub_session_connect","agenthub_agent_send","agenthub_agent_spawn"]\n[mcp_servers.agenthub.tools.agenthub_agent_send]\napproval_mode="prompt"\n');
  const audit = f.audit('codex', { cwd: child });
  assert.deepEqual(permissions(audit), { agenthub_session_connect: 'grant', agenthub_instruction_read: 'deny', agenthub_agent_enroll: 'deny', agenthub_agent_spawn: 'ask', agenthub_agent_cancel: 'deny', agenthub_agent_peers: 'deny', agenthub_agent_send: 'ask', agenthub_agent_receive: 'deny', agenthub_agent_complete: 'deny', agenthub_agent_acknowledge: 'deny', agenthub_agent_status: 'deny', agenthub_session_find: 'deny', agenthub_session_assign: 'deny', agenthub_session_send: 'deny', agenthub_session_release: 'deny', agenthub_board_post: 'deny', agenthub_board_list: 'deny', agenthub_board_get: 'deny', agenthub_board_retract: 'deny', agenthub_board_claim: 'deny', agenthub_board_rate: 'deny' });
  assert.equal(audit.tools.find(tool => tool.name === 'agenthub_agent_send').source, last);
  assert.equal(audit.tools.find(tool => tool.name === 'agenthub_agent_spawn').source, f.codexFile);
});

test('repository markers bound candidate inspection, including file markers and no-repository cwd', t => {
  const f = fixture(t), child = path.join(f.cwd, 'nested'); fs.mkdirSync(child);
  write(f.codexFile, grant);
  write(path.join(f.root, '.codex/config.toml'), '[mcp_servers.agenthub]\nenabled=false\n');
  fs.rmSync(path.join(f.cwd, '.git'), { recursive: true });
  write(path.join(f.cwd, '.git'), 'gitdir: elsewhere\n');
  let audit = f.audit('codex', { cwd: child });
  assert.equal(audit.assessment, 'grants-configured');
  assert.ok(!audit.sources.some(source => source.path === path.join(f.root, '.codex/config.toml')));
  fs.rmSync(path.join(f.cwd, '.git'));
  write(path.join(f.cwd, '.codex/config.toml'), '[mcp_servers.agenthub]\nenabled=false\n');
  audit = f.audit('codex', { cwd: child });
  assert.equal(audit.assessment, 'grants-configured', 'without a repository marker only cwd is a candidate');
  assert.equal(audit.sources.length, 2);
});

test('missing files differ from directories, invalid documents and oversized input; reports redact contents', t => {
  const f = fixture(t), secret = 'PRIVATE_FIXTURE_VALUE_DO_NOT_ECHO';
  for (const [client, file, valid] of [['codex', f.codexFile, grant], ['claude-code', f.claudeFile, JSON.stringify({ permissions: { allow: ['mcp__agenthub'] } })]]) {
    assert.equal(f.audit(client).assessment, 'needs-attention');
    fs.mkdirSync(file, { recursive: true });
    assert.equal(f.audit(client).assessment, 'unknown');
    fs.rmSync(file, { recursive: true });
    for (const text of [secret, '[' + secret, 'null', '[]', valid + secret.repeat(70000)]) {
      write(file, text);
      const audit = f.audit(client);
      assert.equal(audit.assessment, 'unknown', client + ':' + text.slice(0, 12));
      assert.ok(!JSON.stringify(audit).includes(secret));
    }
  }
});

test('the 2 MiB file-size boundary is explicit and does not alter readonly configuration', t => {
  const f = fixture(t), limit = 2 * 1024 * 1024;
  const text = grant + '#' + 'x'.repeat(limit - Buffer.byteLength(grant) - 1);
  write(f.codexFile, text); fs.chmodSync(f.codexFile, 0o400);
  const before = fs.statSync(f.codexFile);
  assert.equal(f.audit().assessment, 'grants-configured');
  const after = fs.statSync(f.codexFile);
  assert.equal(fs.readFileSync(f.codexFile, 'utf8'), text);
  for (const key of ['ino', 'mode', 'mtimeMs', 'size']) assert.equal(after[key], before[key], key);
  fs.chmodSync(f.codexFile, 0o600); fs.appendFileSync(f.codexFile, 'x');
  const audit = f.audit();
  assert.equal(audit.assessment, 'unknown');
  assert.match(audit.sources[0].reason, /2 MiB/);
});

test('unsupported relevant structures never become grants or pollute object prototypes', t => {
  const f = fixture(t);
  const toml = [
    'mcp_servers=[]', '[mcp_servers]\nagenthub=[]', grant + 'tools=[]', grant + 'enabled_tools="agenthub_agent_spawn"',
    grant + 'disabled_tools=[1]', grant + 'omit_tools_from=["other"]', grant + 'tools.agenthub_agent_spawn=17',
    grant + 'tools.agenthub_agent_spawn={approval_mode="approve",deny=false}',
    '[mcp_servers.agenthub.__proto__]\npolluted="yes"',
  ];
  for (const source of toml) { write(f.codexFile, source); assert.equal(f.audit().assessment, 'unknown', source); }
  const json = [
    { permissions: null }, { permissions: [] }, { permissions: { allow: [null] } }, { permissions: { ask: true } },
    { permissions: { allow: ['mcp__agenthub__*'], deny: [full('agenthub_agent_spawn') + '(runtime:claude)'] } },
  ];
  for (const source of json) { write(f.claudeFile, JSON.stringify(source)); assert.equal(f.audit('claude-code').assessment, 'unknown'); }
  write(f.claudeFile, '{"__proto__":{"polluted":"yes"},"permissions":{"allow":["mcp__agenthub"]}}');
  assert.equal(f.audit('claude-code').assessment, 'grants-configured');
  assert.equal({}.polluted, undefined);
});

test('deep merged TOML tables are reported without crashing the audit process', { timeout: 10000 }, async t => {
  const f = fixture(t), nested = Array.from({ length: 6000 }, (_, i) => 'a' + i).join('.');
  write(f.codexFile, grant + `[mcp_servers.agenthub.extra.${nested}]\nvalue=1\n`);
  write(path.join(f.cwd, '.codex/config.toml'), `[mcp_servers.agenthub.extra.${nested}]\nvalue=2\n`);
  const worker = new Worker(`const {parentPort,workerData}=require('node:worker_threads'); import(workerData.module).then(({auditHeadlessGrants})=>parentPort.postMessage(auditHeadlessGrants(workerData.options)));`, {
    eval: true, workerData: { module: new URL('../../cli/headless-grants.mjs', import.meta.url).href, options: { client: 'codex', cwd: f.cwd, userHome: f.home, env: {} } },
  });
  let timer;
  try {
    const audit = await new Promise((resolve, reject) => {
      worker.once('message', resolve); worker.once('error', reject);
      timer = setTimeout(() => reject(new Error('Deep configuration stalled the static audit')), 5000);
    });
    assert.ok(['unknown', 'grants-configured'].includes(audit.assessment));
  } finally { clearTimeout(timer); await worker.terminate(); }
});
