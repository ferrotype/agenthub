// The agenthub command (cli/agenthub.mjs) and the MCP installer (cli/mcp-install.mjs): commands other than start
// never load the hub; adapters add, update and remove exactly one entry per client and keep everything else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHub } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'cli', 'agenthub.mjs');

function fixture(tag) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `agenthub-cli-${tag}-`));
  const userHome = path.join(base, 'my home'); // a space in the path: every entry must quote it
  const hubHome = path.join(base, 'hub');
  fs.mkdirSync(path.join(userHome, '.codex'), { recursive: true });
  return { base, userHome, hubHome, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}
function cli(F, args, { env = {}, path: PATH } = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AGENTHUB_') && !k.startsWith('AGENT_HUB_'))), HOME: F.userHome, AGENTHUB_HOME: F.hubHome, ...(PATH !== undefined ? { PATH } : {}), ...env }, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const CODEX_TOML = `# my codex config
model = "gpt-6"   # keep this comment

[mcp_servers.other]
command = "other-mcp"
args = ["--x"]   # and this one

[profiles.fast]
model = "mini"
`;

test('help, version and mcp status never start the hub or open its database', () => {
  const F = fixture('nohub');
  try {
    assert.equal(cli(F, ['help']).code, 0); assert.match(cli(F, ['help']).out, /agenthub mcp install/);
    assert.match(cli(F, ['version']).out, /^agenthub \d/);
    const st = cli(F, ['mcp', 'status', '--client', 'codex', '--json', '--hub-url', 'http://127.0.0.1:9']);
    assert.equal(st.code, 1, st.err); const j = JSON.parse(st.out); assert.equal(j.installed, false); assert.equal(j.hub.reachable, false);
    assert.equal(fs.existsSync(path.join(F.hubHome, 'state.db')), false, 'no hub state was created');
    assert.equal(cli(F, ['mcp', 'install']).code, 2, '--client is required');
    assert.equal(cli(F, ['nonsense']).code, 2);
  } finally { F.done(); }
});

test('codex: the table is added after the user\'s config byte for byte, idempotently; dry run writes nothing; a user-owned table is refused; uninstall removes exactly ours', () => {
  const F = fixture('codex');
  const file = path.join(F.userHome, '.codex', 'config.toml');
  try {
    fs.writeFileSync(file, CODEX_TOML);
    const dry = cli(F, ['mcp', 'install', '--client', 'codex', '--dry-run']);
    assert.equal(dry.code, 0, dry.err); assert.match(dry.out, /would add the agenthub table/); assert.match(dry.out, /\+\[mcp_servers\.agenthub\]/);
    assert.equal(fs.readFileSync(file, 'utf8'), CODEX_TOML, 'dry run changed nothing'); assert.equal(fs.existsSync(path.join(F.hubHome, 'mcp')), false);
    const inst = cli(F, ['mcp', 'install', '--client', 'codex'], { path: '' });
    assert.equal(inst.code, 0, inst.err); assert.match(inst.out, /added the agenthub table/);
    const after = fs.readFileSync(file, 'utf8');
    assert.ok(after.startsWith(CODEX_TOML), 'everything before our table is byte for byte the same');
    const block = after.slice(CODEX_TOML.length);
    assert.match(block, /^\n\[mcp_servers\.agenthub\]\n# managed by `agenthub mcp install`/);
    assert.match(block, new RegExp(`command = ${JSON.stringify(process.execPath).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'this node, by absolute path, even with no PATH');
    assert.match(block, /args = \["[^"]*my home[^"]*"/.test(block) ? /my home/ : /args = \[/);
    assert.ok(block.includes(JSON.stringify(path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs'))), 'the installed bridge, quoted');
    for (const f of ['agenthub-mcp.mjs', 'client.token', 'install.json', path.join('profiles', 'local.json')]) assert.ok(fs.existsSync(path.join(F.hubHome, 'mcp', f)), f);
    assert.equal(fs.statSync(path.join(F.hubHome, 'mcp', 'client.token')).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs'), 'utf8'), fs.readFileSync(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(F.hubHome, 'mcp', 'install.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.entries), ['codex:user:-']); assert.equal(manifest.entries['codex:user:-'].file, file);
    const again = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(again.code, 0); assert.match(again.out, /up to date: nothing to change/); assert.equal(fs.readFileSync(file, 'utf8'), after, 'idempotent');
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex', '--scope', 'project', '--project', F.base]).code, 2, 'codex has one user-level file');
    const un = cli(F, ['mcp', 'uninstall', '--client', 'codex']);
    assert.equal(un.code, 0, un.err); assert.equal(fs.readFileSync(file, 'utf8'), CODEX_TOML, 'uninstall leaves the user\'s file as it was');
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(F.hubHome, 'mcp', 'install.json'), 'utf8')).entries), []);
    // a table of the same name that is not ours
    fs.writeFileSync(file, `${CODEX_TOML}\n[mcp_servers.agenthub]\ncommand = "my-own-agenthub"\n`);
    const conflict = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(conflict.code, 3); assert.match(conflict.err, /did not write/); assert.match(fs.readFileSync(file, 'utf8'), /my-own-agenthub/);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'codex']).code, 3, 'nor removed');
    const stc = cli(F, ['mcp', 'status', '--client', 'codex', '--json', '--hub-url', 'http://127.0.0.1:9']);
    assert.equal(JSON.parse(stc.out).installed, false); assert.match(JSON.parse(stc.out).entry.note, /different agenthub entry/);
    // an inline definition is refused too
    fs.writeFileSync(file, `${CODEX_TOML}mcp_servers.agenthub = { command = "x" }\n`);
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 3);
  } finally { F.done(); }
});

test('claude desktop: other keys kept, invalid JSON refused untouched; claude code: the claude command with user or local scope, project scope refused', () => {
  const F = fixture('claude');
  try {
    const cfg = path.join(F.userHome, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    fs.mkdirSync(path.dirname(cfg), { recursive: true });
    fs.writeFileSync(cfg, JSON.stringify({ theme: 'dark', mcpServers: { other: { command: 'o' } } }, null, 2));
    const d = cli(F, ['mcp', 'install', '--client', 'claude-desktop']);
    assert.equal(d.code, 0, d.err); assert.match(d.out, /Restart Claude desktop/);
    let j = JSON.parse(fs.readFileSync(cfg, 'utf8'));
    assert.equal(j.theme, 'dark'); assert.equal(j.mcpServers.other.command, 'o'); assert.equal(j.mcpServers.agenthub.command, process.execPath); assert.equal(j.mcpServers.agenthub.agenthub.managed, true);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'claude-desktop']).code, 0);
    j = JSON.parse(fs.readFileSync(cfg, 'utf8')); assert.equal(j.mcpServers.agenthub, undefined); assert.equal(j.mcpServers.other.command, 'o');
    fs.writeFileSync(cfg, '{ not json');
    const bad = cli(F, ['mcp', 'install', '--client', 'claude-desktop']);
    assert.equal(bad.code, 3); assert.match(bad.err, /not valid JSON/); assert.equal(fs.readFileSync(cfg, 'utf8'), '{ not json');
    // claude code through a stand-in `claude` that records its arguments
    const bin = path.join(F.base, 'bin'); fs.mkdirSync(bin);
    const state = path.join(F.base, 'claude-mcp.json'); const log = path.join(F.base, 'claude-args.log');
    fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(F.base, 'fake-claude.mjs')}" "$@"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(F.base, 'fake-claude.mjs'), `import fs from 'node:fs';
const a = process.argv.slice(2); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n');
const S = ${JSON.stringify(state)}; const read = () => { try { return JSON.parse(fs.readFileSync(S, 'utf8')); } catch { return {}; } };
if (a[0] === 'mcp' && a[1] === 'get') { const e = read()[a[2]]; if (!e) { console.error('No MCP server found'); process.exit(1); } console.log(a[2] + ': ' + e.command + ' ' + e.args.join(' ') + ' (' + e.scope + ')'); process.exit(0); }
if (a[0] === 'mcp' && a[1] === 'add') { const i = a.indexOf('--'); const s = read(); s[a[i - 1]] = { scope: a[a.indexOf('--scope') + 1], command: a[i + 1], args: a.slice(i + 2) }; fs.writeFileSync(S, JSON.stringify(s)); process.exit(0); }
if (a[0] === 'mcp' && a[1] === 'remove') { const s = read(); delete s[a[a.length - 1]]; fs.writeFileSync(S, JSON.stringify(s)); process.exit(0); }
process.exit(1);`);
    const PATH = `${bin}:/usr/bin:/bin`;
    const proj = cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'project', '--project', F.base], { path: PATH });
    assert.equal(proj.code, 2); assert.match(proj.err, /\.mcp\.json/); assert.match(proj.err, /--scope local/);
    assert.equal(cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'local'], { path: PATH }).code, 2, 'local needs --project');
    const nopath = cli(F, ['mcp', 'install', '--client', 'claude-code'], { path: '/usr/bin:/bin' });
    assert.equal(nopath.code, 4); assert.match(nopath.err, /claude command is not on PATH/);
    const u = cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'user'], { path: PATH });
    assert.equal(u.code, 0, u.err);
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const add = calls.find((c) => c[1] === 'add');
    assert.deepEqual(add.slice(0, 6), ['mcp', 'add', '--scope', 'user', 'agenthub', '--']); assert.equal(add[6], process.execPath); assert.equal(add[7], path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs')); assert.deepEqual(add.slice(8), ['--profile', 'local']);
    const st = cli(F, ['mcp', 'status', '--client', 'claude-code', '--scope', 'user', '--json', '--hub-url', 'http://127.0.0.1:9'], { path: PATH });
    assert.equal(JSON.parse(st.out).installed, true); assert.equal(JSON.parse(st.out).clientLoaded, true);
    assert.match(cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'user'], { path: PATH }).out, /up to date/);
    const loc = cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'local', '--project', F.base], { path: PATH });
    assert.equal(loc.code, 0, loc.err);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'claude-code', '--scope', 'user'], { path: PATH }).code, 0);
    assert.ok(fs.readFileSync(log, 'utf8').includes('"remove"'));
    const manifest = JSON.parse(fs.readFileSync(path.join(F.hubHome, 'mcp', 'install.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.entries), [`claude-code:local:${F.base}`], 'one manifest entry per client, scope and project; removed entries are gone');
  } finally { F.done(); }
});

test('doctor against a running hub: installed, reachable, credential accepted, bridge handshake and self-test', async () => {
  const F = fixture('doctor');
  const file = path.join(F.userHome, '.codex', 'config.toml');
  let H = null;
  try {
    fs.writeFileSync(file, CODEX_TOML);
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 0);
    H = await startHub({ home: F.base, env: { AGENTHUB_HOME: F.hubHome } });
    const d = cli(F, ['mcp', 'doctor', '--client', 'codex', '--json', '--hub-url', H.base]);
    const j = JSON.parse(d.out);
    assert.equal(d.code, 0, `${d.err}\n${d.out}`);
    assert.equal(j.installed, true); assert.equal(j.hub.reachable, true); assert.equal(j.credential.accepted, true); assert.equal(j.bridge.ok, true); assert.equal(j.bridge.tools, 9); assert.equal(j.bridge.stdoutClean, true); assert.equal(j.verified.count, 0);
    const human = cli(F, ['mcp', 'doctor', '--client', 'codex', '--hub-url', H.base]);
    assert.match(human.out, /credential accepted:\s+yes/); assert.match(human.out, /bridge self-test:\s+ok \(9 tools/);
    // a credential the hub does not know
    fs.writeFileSync(path.join(F.hubHome, 'mcp', 'client.token'), 'f'.repeat(64));
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(path.join(F.hubHome, 'mcp', 'client.token'), 'g'.repeat(64));
    const ok2 = cli(F, ['mcp', 'status', '--client', 'codex', '--json', '--hub-url', H.base]);
    assert.equal(JSON.parse(ok2.out).credential.accepted, true, 'the hub re-reads the credential file when it changes');
  } finally { await H?.stop(); F.done(); }
});
