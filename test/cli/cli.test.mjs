// The agenthub command (cli/agenthub.mjs) and the MCP installer (cli/mcp-install.mjs): commands other than start
// never load the hub; adapters add, update and remove exactly one entry per client and keep everything else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startHub } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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
    assert.match(block, new RegExp(`command = ${JSON.stringify(path.join(F.hubHome, 'mcp', 'agenthub-node')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'stable launcher, without a pinned Node path');
    assert.match(block, /args = \["[^"]*my home[^"]*"/.test(block) ? /my home/ : /args = \[/);
    assert.ok(block.includes(JSON.stringify(path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs'))), 'the installed bridge, quoted');
    assert.ok(block.includes(`"--home", ${JSON.stringify(F.hubHome)}`), 'the hub home travels as an argument: a GUI client inherits no AGENTHUB_HOME');
    for (const f of ['agenthub-mcp.mjs', 'client.token', 'install.json', path.join('profiles', 'local.json')]) assert.ok(fs.existsSync(path.join(F.hubHome, 'mcp', f)), f);
    assert.equal(fs.statSync(path.join(F.hubHome, 'mcp', 'client.token')).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs'), 'utf8'), fs.readFileSync(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(path.join(F.hubHome, 'mcp', 'install.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.entries), ['codex:user:-']); assert.equal(manifest.entries['codex:user:-'].file, file);
    const again = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(again.code, 0); assert.match(again.out, /up to date: nothing to change/); assert.equal(fs.readFileSync(file, 'utf8'), after, 'idempotent');
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex', '--scope', 'project', '--project', F.base]).code, 2, 'codex has one user-level file');
    // a line the user adds to our table survives a reinstall
    const withUser = `${after}enabled = false\n`;
    fs.writeFileSync(file, withUser);
    const keep = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(keep.code, 0, keep.err); assert.match(keep.out, /up to date, 1 setting of yours \(enabled = false\) kept/); assert.equal(fs.readFileSync(file, 'utf8'), withUser);
    // an older install (the args as the manifest recorded them): the upgrade rewrites our lines in place and keeps theirs
    const manifestFile = path.join(F.hubHome, 'mcp', 'install.json');
    const oldArgs = `args = [${JSON.stringify(path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs'))}, "--profile", "local"]`;
    const ourArgs = /^args = \[.*agenthub-mcp\.mjs.*$/m; const ourCommand = new RegExp(`^command = ${JSON.stringify(path.join(F.hubHome, 'mcp', 'agenthub-node')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'); // ours, not the user's other table's
    const oldCommand = 'command = "/removed/nvm/v24.15.0/bin/node"';
    fs.writeFileSync(file, withUser.replace(ourArgs, oldArgs).replace(ourCommand, oldCommand));
    const m0 = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); m0.entries['codex:user:-'].entry = m0.entries['codex:user:-'].entry.replace(ourArgs, oldArgs).replace(ourCommand, oldCommand); fs.writeFileSync(manifestFile, JSON.stringify(m0));
    const up = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(up.code, 0, up.err); assert.match(up.out, /updated the agenthub table, keeping 1 setting of yours \(enabled = false\)/);
    assert.equal(fs.readFileSync(file, 'utf8'), withUser, 'our lines rewritten in place, theirs kept');
    // our lines changed by hand: refused (status says so); --force rewrites them and still keeps their line
    fs.writeFileSync(file, withUser.replace(ourCommand, 'command = "/somewhere/else/node"'));
    const ed = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(ed.code, 3, ed.out); assert.match(ed.err, /changed since this installer wrote it/); assert.match(fs.readFileSync(file, 'utf8'), /somewhere\/else/);
    const stE = JSON.parse(cli(F, ['mcp', 'status', '--client', 'codex', '--json', '--hub-url', 'http://127.0.0.1:9']).out);
    assert.equal(stE.installed, false); assert.match(stE.entry.note, /changed since it was installed/);
    const forced = cli(F, ['mcp', 'install', '--client', 'codex', '--force']);
    assert.equal(forced.code, 0, forced.err); assert.equal(fs.readFileSync(file, 'utf8'), withUser);
    // uninstall never drops their line silently: refused, --force removes the whole table
    const unKeep = cli(F, ['mcp', 'uninstall', '--client', 'codex']);
    assert.equal(unKeep.code, 3); assert.match(unKeep.err, /1 setting of yours \(enabled = false\)/); assert.equal(fs.readFileSync(file, 'utf8'), withUser);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'codex', '--force']).code, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), CODEX_TOML);
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 0);
    // a subtable of ours ([mcp_servers.agenthub.env]) is the user's: kept through a reinstall, never left behind by an uninstall
    fs.appendFileSync(file, '\n[mcp_servers.agenthub.env]\nMY_SETTING = "keep me"\n');
    const withEnv = fs.readFileSync(file, 'utf8');
    const sub = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(sub.code, 0, sub.err); assert.match(sub.out, /up to date, 1 setting of yours \(\[mcp_servers\.agenthub\.env\] table\) kept/); assert.equal(fs.readFileSync(file, 'utf8'), withEnv);
    const unSub = cli(F, ['mcp', 'uninstall', '--client', 'codex']);
    assert.equal(unSub.code, 3); assert.match(unSub.err, /\[mcp_servers\.agenthub\.env\] table/); assert.equal(fs.readFileSync(file, 'utf8'), withEnv);
    const unSubF = cli(F, ['mcp', 'uninstall', '--client', 'codex', '--force']);
    assert.equal(unSubF.code, 0, unSubF.err); assert.match(unSubF.out, /removed the agenthub table and its subtable/); assert.equal(fs.readFileSync(file, 'utf8'), CODEX_TOML, 'the table and its subtable go together');
    // an orphan subtable (what a careless uninstall would leave, and Codex cannot load): install restores the table, uninstall refuses, --force removes it
    fs.writeFileSync(file, `${CODEX_TOML}\n[mcp_servers.agenthub.env]\nMY_SETTING = "keep me"\n`);
    const orphan = cli(F, ['mcp', 'uninstall', '--client', 'codex']);
    assert.equal(orphan.code, 3); assert.match(orphan.err, /no \[mcp_servers\.agenthub\] table but a table of it/);
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 0);
    assert.match(fs.readFileSync(file, 'utf8'), /\[mcp_servers\.agenthub\]\n# managed/); assert.match(fs.readFileSync(file, 'utf8'), /MY_SETTING = "keep me"/);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'codex', '--force']).code, 0); assert.equal(fs.readFileSync(file, 'utf8'), CODEX_TOML);
    // args spread over several lines (the same values): rewritten on one line by its real boundaries, the user's line kept
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 0);
    const multi = `${fs.readFileSync(file, 'utf8').replace(ourArgs, (line) => `args = [ # mine\n${JSON.parse(line.slice('args = '.length)).map((x) => `  ${JSON.stringify(x)},`).join('\n')}\n]`)}enabled = false\n`;
    fs.writeFileSync(file, multi);
    const ml = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(ml.code, 0, ml.err); assert.match(ml.out, /updated the agenthub table, keeping 1 setting of yours \(enabled = false\)/); assert.equal(fs.readFileSync(file, 'utf8'), withUser);
    // multi-line args with another element: changed by hand; --force rewrites our values and still keeps their line
    fs.writeFileSync(file, multi.replace('"--profile",', '"--profile",\n  "--verbose",'));
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 3);
    const mlf = cli(F, ['mcp', 'install', '--client', 'codex', '--force']);
    assert.equal(mlf.code, 0, mlf.err); assert.equal(fs.readFileSync(file, 'utf8'), withUser, 'their line survives the forced rewrite');
    // a value this installer cannot read is never rewritten, --force or not; uninstall --force still removes the whole table
    const unreadable = withUser.replace(ourCommand, 'command = """\n/multi/line\n"""');
    fs.writeFileSync(file, unreadable);
    const ur = cli(F, ['mcp', 'install', '--client', 'codex', '--force']);
    assert.equal(ur.code, 3); assert.match(ur.err, /could not be read/); assert.equal(fs.readFileSync(file, 'utf8'), unreadable);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'codex']).code, 3); assert.equal(fs.readFileSync(file, 'utf8'), unreadable);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'codex', '--force']).code, 0); assert.equal(fs.readFileSync(file, 'utf8'), CODEX_TOML);
    // a manifest from the previous installer (command and args, no entry) still protects a hand-edited command
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 0);
    const m1 = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); delete m1.entries['codex:user:-'].entry; fs.writeFileSync(manifestFile, JSON.stringify(m1));
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(ourCommand, 'command = "/my/wrapper/node"'));
    const legacy = cli(F, ['mcp', 'install', '--client', 'codex']);
    assert.equal(legacy.code, 3, legacy.out); assert.match(legacy.err, /changed since this installer wrote it/); assert.match(fs.readFileSync(file, 'utf8'), /my\/wrapper/);
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex', '--force']).code, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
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
    assert.equal(j.theme, 'dark'); assert.equal(j.mcpServers.other.command, 'o'); assert.equal(j.mcpServers.agenthub.command, path.join(F.hubHome, 'mcp', 'agenthub-node')); assert.equal(j.mcpServers.agenthub.agenthub.managed, true);
    assert.deepEqual(j.mcpServers.agenthub.args.slice(1), ['--home', F.hubHome, '--profile', 'local']);
    // a key the user adds to our entry survives; our args changed by hand are refused unless --force (their key still kept)
    j.mcpServers.agenthub.env = { AGENTHUB_LOG: '1' }; fs.writeFileSync(cfg, JSON.stringify(j, null, 2));
    const keep = cli(F, ['mcp', 'install', '--client', 'claude-desktop']);
    assert.equal(keep.code, 0, keep.err); assert.match(keep.out, /up to date, 1 setting of yours \(env\) kept/);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfg, 'utf8')).mcpServers.agenthub.env, { AGENTHUB_LOG: '1' });
    j = JSON.parse(fs.readFileSync(cfg, 'utf8')); j.mcpServers.agenthub.args = ['/elsewhere/agenthub-mcp.mjs']; fs.writeFileSync(cfg, JSON.stringify(j, null, 2));
    const ed = cli(F, ['mcp', 'install', '--client', 'claude-desktop']);
    assert.equal(ed.code, 3, ed.out); assert.match(ed.err, /changed since this installer wrote it/); assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).mcpServers.agenthub.args[0], '/elsewhere/agenthub-mcp.mjs');
    const forced = cli(F, ['mcp', 'install', '--client', 'claude-desktop', '--force']);
    assert.equal(forced.code, 0, forced.err);
    j = JSON.parse(fs.readFileSync(cfg, 'utf8')); assert.equal(j.mcpServers.agenthub.args[0], path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs')); assert.deepEqual(j.mcpServers.agenthub.env, { AGENTHUB_LOG: '1' }, 'their key survives --force'); assert.equal(j.theme, 'dark');
    const unKeep = cli(F, ['mcp', 'uninstall', '--client', 'claude-desktop']);
    assert.equal(unKeep.code, 3); assert.match(unKeep.err, /1 setting of yours \(env\)/); assert.ok(JSON.parse(fs.readFileSync(cfg, 'utf8')).mcpServers.agenthub);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'claude-desktop', '--force']).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).mcpServers.agenthub, undefined);
    assert.equal(cli(F, ['mcp', 'install', '--client', 'claude-desktop']).code, 0);
    // a manifest from the previous installer (no entry) still protects a hand-edited command
    const dm = path.join(F.hubHome, 'mcp', 'install.json'); const m1 = JSON.parse(fs.readFileSync(dm, 'utf8')); delete m1.entries['claude-desktop:user:-'].entry; fs.writeFileSync(dm, JSON.stringify(m1));
    j = JSON.parse(fs.readFileSync(cfg, 'utf8')); j.mcpServers.agenthub.command = '/my/wrapper/node'; fs.writeFileSync(cfg, JSON.stringify(j, null, 2));
    const legacy = cli(F, ['mcp', 'install', '--client', 'claude-desktop']);
    assert.equal(legacy.code, 3, legacy.out); assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).mcpServers.agenthub.command, '/my/wrapper/node');
    assert.equal(cli(F, ['mcp', 'install', '--client', 'claude-desktop', '--force']).code, 0);
    assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).mcpServers.agenthub.command, path.join(F.hubHome, 'mcp', 'agenthub-node'));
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
if (a[0] === 'mcp' && a[1] === 'get') { const e = read()[a[2]]; if (!e) { console.error('No MCP server found'); process.exit(1); } console.log(a[2] + ': ' + e.command + ' ' + e.args.join(' ') + ' (' + e.scope + ')' + (e.env ? '\\n  Environment:\\n    EXTRA=value' : '')); process.exit(0); }
if (a[0] === 'mcp' && a[1] === 'add') { const i = a.indexOf('--'); const s = read(); s[a[i - 1]] = { scope: a[a.indexOf('--scope') + 1], command: a[i + 1], args: a.slice(i + 2) }; fs.writeFileSync(S, JSON.stringify(s)); process.exit(0); }
if (a[0] === 'mcp' && a[1] === 'add-json') { const s = read(); s[a[4]] = JSON.parse(a[5]); fs.writeFileSync(S, JSON.stringify(s)); process.exit(0); }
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
    assert.deepEqual(add.slice(0, 6), ['mcp', 'add', '--scope', 'user', 'agenthub', '--']); assert.equal(add[6], path.join(F.hubHome, 'mcp', 'agenthub-node')); assert.equal(add[7], path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs')); assert.deepEqual(add.slice(8), ['--home', F.hubHome, '--profile', 'local']);
    const st = cli(F, ['mcp', 'status', '--client', 'claude-code', '--scope', 'user', '--json', '--hub-url', 'http://127.0.0.1:9'], { path: PATH });
    assert.equal(JSON.parse(st.out).installed, true); assert.equal(JSON.parse(st.out).clientLoaded, true);
    assert.match(cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'user'], { path: PATH }).out, /up to date/);
    // the entry re-added by hand with other args (still our bridge): refused unless --force, which replaces it whole
    const S0 = JSON.parse(fs.readFileSync(state, 'utf8')); S0.agenthub.args = [path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs'), '--profile', 'mine']; fs.writeFileSync(state, JSON.stringify(S0));
    const edcc = cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'user'], { path: PATH });
    assert.equal(edcc.code, 3, edcc.out); assert.match(edcc.err, /changed since this installer wrote it/);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'claude-code', '--scope', 'user'], { path: PATH }).code, 3, 'nor removed');
    const fcc = cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'user', '--force'], { path: PATH });
    assert.equal(fcc.code, 0, fcc.err); assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')).agenthub.args, add.slice(7));
    // Migrating a managed old Node command must keep exact environment values, including newlines.
    const manifestFile = path.join(F.hubHome, 'mcp', 'install.json');
    const managed = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    const oldEntry = { type: 'stdio', command: '/old/node24', args: add.slice(7), env: { EXTRA: 'a=b c\nsecond line' } };
    const S1 = JSON.parse(fs.readFileSync(state, 'utf8')); S1.agenthub = oldEntry; fs.writeFileSync(state, JSON.stringify(S1));
    managed.entries['claude-code:user:-'].command = oldEntry.command; fs.writeFileSync(manifestFile, JSON.stringify(managed));
    const configDir = path.join(F.base, 'private-claude'); fs.mkdirSync(configDir);
    const upgrade = () => cli(F, ['mcp', 'install', '--client', 'claude-code'], { path: PATH, env: { CLAUDE_CONFIG_DIR: configDir } });
    assert.equal(upgrade().code, 3, 'unreadable extra settings are refused without removing the entry');
    assert.deepEqual(JSON.parse(fs.readFileSync(state)).agenthub, oldEntry);
    fs.writeFileSync(path.join(configDir, '.claude.json'), JSON.stringify({ mcpServers: { agenthub: oldEntry } }));
    const upgraded = upgrade(); assert.equal(upgraded.code, 0, upgraded.err);
    assert.deepEqual(JSON.parse(fs.readFileSync(state)).agenthub, { ...oldEntry, command: add[6] });
    assert.doesNotMatch(upgraded.out + upgraded.err, /second line/);
    // Restore the fake's CLI view for the independent local-scope check below.
    const S2 = JSON.parse(fs.readFileSync(state)); delete S2.agenthub.env; fs.writeFileSync(state, JSON.stringify(S2));
    const loc = cli(F, ['mcp', 'install', '--client', 'claude-code', '--scope', 'local', '--project', F.base], { path: PATH });
    assert.equal(loc.code, 0, loc.err);
    assert.equal(cli(F, ['mcp', 'uninstall', '--client', 'claude-code', '--scope', 'user'], { path: PATH }).code, 0);
    assert.ok(fs.readFileSync(log, 'utf8').includes('"remove"'));
    const manifest = JSON.parse(fs.readFileSync(path.join(F.hubHome, 'mcp', 'install.json'), 'utf8'));
    assert.deepEqual(Object.keys(manifest.entries), [`claude-code:local:${F.base}`], 'one manifest entry per client, scope and project; removed entries are gone');
  } finally { F.done(); }
});

test('status names an installed bridge that is not this checkout\'s, until it is installed again', () => {
  const F = fixture('outdated');
  try {
    const note = () => JSON.parse(cli(F, ['mcp', 'status', '--client', 'codex', '--json']).out).entry.note;
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 0);
    assert.doesNotMatch(note(), /installed bridge is/);
    const bridge = path.join(F.hubHome, 'mcp', 'agenthub-mcp.mjs');
    fs.writeFileSync(bridge, fs.readFileSync(bridge, 'utf8').replace(/BRIDGE_VERSION = '[^']+'/, "BRIDGE_VERSION = '0.13.0'"));
    assert.match(note(), /the installed bridge is 0\.13\.0, this checkout has \d+\.\d+\.\d+: install again to update it, then restart the client/);
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex']).code, 0);
    assert.doesNotMatch(note(), /installed bridge is/);
  } finally { F.done(); }
});

test('doctor against a running hub: installed, reachable, credential accepted, bridge handshake and self-test', async () => {
  const F = fixture('doctor');
  const file = path.join(F.userHome, '.codex', 'config.toml');
  let H = null;
  try {
    fs.writeFileSync(file, CODEX_TOML);
    H = await startHub({ home: F.base, env: { AGENTHUB_HOME: F.hubHome } });
    assert.equal(cli(F, ['mcp', 'install', '--client', 'codex', '--hub-url', H.base]).code, 0);
    // doctor reads the hub from the installed profile and runs the client's command with no AGENTHUB_* variable
    const d = cli(F, ['mcp', 'doctor', '--client', 'codex', '--json']);
    const j = JSON.parse(d.out);
    assert.equal(d.code, 0, `${d.err}\n${d.out}`);
    assert.equal(j.installed, true); assert.equal(j.hub.reachable, true); assert.equal(j.hub.url, H.base); assert.equal(j.credential.accepted, true); assert.equal(j.bridge.ok, true); assert.equal(j.bridge.tools, 29); assert.equal(j.bridge.stdoutClean, true); assert.equal(j.guiBridge.ok, true); assert.equal(j.guiBridge.stdoutClean, true); assert.equal(j.verified.count, 0);
    assert.equal(j.bridge.selfTest.home, F.hubHome); assert.equal(j.bridge.selfTest.credentialFile, path.join(F.hubHome, 'mcp', 'client.token'));
    const human = cli(F, ['mcp', 'doctor', '--client', 'codex']);
    assert.match(human.out, /credential accepted:\s+yes/); assert.match(human.out, /bridge self-test:\s+ok \(29 tools/);
    // the generated command itself, as a GUI client would run it: a clean environment, another HOME, nothing inherited
    const entry = JSON.parse(fs.readFileSync(path.join(F.hubHome, 'mcp', 'install.json'), 'utf8')).entries['codex:user:-'];
    const clean = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^AGENT_?HUB_/.test(k))), HOME: F.userHome };
    const self = spawnSync(entry.command, [entry.args[0], '--self-test', ...entry.args.slice(1)], { env: clean, encoding: 'utf8', timeout: 30_000 });
    const rep = JSON.parse(self.stdout.trim().split('\n').pop());
    assert.equal(rep.ok, true, self.stdout); assert.equal(rep.home, F.hubHome); assert.equal(rep.profileFile, path.join(F.hubHome, 'mcp', 'profiles', 'local.json')); assert.equal(rep.credentialFile, path.join(F.hubHome, 'mcp', 'client.token')); assert.equal(rep.hubUrl, H.base); assert.equal(rep.accepted, true);
    assert.equal(fs.existsSync(path.join(F.userHome, '.agenthub')), false, 'nothing was read from or written to ~/.agenthub');
    const launcher = path.join(F.hubHome, 'mcp', 'agenthub-node');
    fs.renameSync(launcher, launcher + '.saved');
    const missing = cli(F, ['mcp', 'doctor', '--client', 'codex', '--json']);
    assert.equal(missing.code, 1); assert.equal(JSON.parse(missing.out).bridge.ok, false);
    fs.renameSync(launcher + '.saved', launcher);
    // a hub other than the profile's is reported, not papered over
    const other = JSON.parse(cli(F, ['mcp', 'doctor', '--client', 'codex', '--json', '--hub-url', 'http://127.0.0.1:9']).out);
    assert.equal(other.bridge.ok, false); assert.match(other.bridge.error, /installed profile points at/);
    // a credential the hub does not know
    fs.writeFileSync(path.join(F.hubHome, 'mcp', 'client.token'), 'f'.repeat(64));
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(path.join(F.hubHome, 'mcp', 'client.token'), 'g'.repeat(64));
    const ok2 = cli(F, ['mcp', 'status', '--client', 'codex', '--json', '--hub-url', H.base]);
    assert.equal(JSON.parse(ok2.out).credential.accepted, true, 'the hub re-reads the credential file when it changes');
  } finally { await H?.stop(); F.done(); }
});
