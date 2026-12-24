/**
 * `agenthub mcp install | status | doctor | uninstall | credential` (docs/api.md: MCP; README: MCP server).
 *
 * The bridge is installed to a stable location under the hub home — <home>/mcp/agenthub-mcp.mjs, its profile
 * <home>/mcp/profiles/local.json and the client credential <home>/mcp/client.token (0600) — and every client is
 * pointed at that copy through a stable launcher (Node 24 on PATH, then nvm), never at a checkout.
 * One bounded manifest (<home>/mcp/install.json) records each entry written, so upgrade and uninstall
 * touch exactly those; nothing accumulates.
 *
 * Adapters edit only the AgentHub entry and preserve everything else, what the user added to our entry included
 * (`enabled = false`, `env = {…}`, a `[mcp_servers.agenthub.env]` subtable, a timeout): an upgrade rewrites our two
 * values (command, args) in place, by their real TOML boundaries, and keeps the rest; an entry whose command or args
 * no longer match what the manifest says we wrote was edited by hand and is a conflict (exit 3), as is uninstalling an
 * entry that carries the user's settings; `--force` rewrites our values (keeping theirs) or removes the whole entry,
 * subtables included. A value this installer cannot read (a multi-line string, a non-string element) is never
 * rewritten, `--force` or not. Claude Code's entry lives in `claude mcp`, which edits nothing partially: it is replaced
 * whole.
 *
 *   codex          ~/.codex/config.toml, table [mcp_servers.agenthub] (comments and other tables kept byte for byte;
 *                  the CLI and the ChatGPT/Codex app read the same file)
 *   claude-code    the supported `claude mcp add|get|remove` with --scope user or local (project scope is refused:
 *                  .mcp.json is tracked and would carry this machine's paths)
 *   claude-desktop claude_desktop_config.json, key mcpServers.agenthub (other keys kept; restart the app)
 * A user-owned entry under the same name that is not ours is a conflict: reported, never overwritten.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { auditHeadlessGrants, headlessAuditExitCode } from './headless-grants.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLIENTS = ['codex', 'claude-code', 'claude-desktop'];
export const SERVER_NAME = 'agenthub';
const MARK = '# managed by `agenthub mcp install`; `agenthub mcp uninstall --client codex` removes it';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
export class CliError extends Error { constructor(msg, code = 2, extra = {}) { super(msg); this.exitCode = code; Object.assign(this, extra); } }

// ------------------------------------------------------------------ arguments and paths
export function parseArgs(args) {
  const o = { flags: new Set(), values: {} };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith('--')) continue;
    const k = a.slice(2);
    if (['dry-run', 'json', 'force', 'headless'].includes(k)) o.flags.add(k);
    else { o.values[k] = args[i + 1]; i += 1; }
  }
  return o;
}

export function paths({ home = process.env.AGENTHUB_HOME || process.env.AGENT_HUB_HOME || path.join(os.homedir(), '.agenthub'), userHome = os.homedir() } = {}) {
  const dir = path.join(home, 'mcp');
  return { home, userHome, dir, launcher: path.join(dir, 'agenthub-node'), bridge: path.join(dir, 'agenthub-mcp.mjs'), profiles: path.join(dir, 'profiles'), profile: path.join(dir, 'profiles', 'local.json'), credential: path.join(dir, 'client.token'), manifest: path.join(dir, 'install.json'),
    codexConfig: path.join(userHome, '.codex', 'config.toml'), claudeDesktopConfig: claudeDesktopConfigPath(userHome) };
}
export function claudeDesktopConfigPath(userHome = os.homedir(), platform = process.platform, env = process.env) {
  if (platform === 'darwin') return path.join(userHome, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  if (platform === 'win32') return path.join(env.APPDATA || path.join(userHome, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  return path.join(env.XDG_CONFIG_HOME || path.join(userHome, '.config'), 'Claude', 'claude_desktop_config.json');
}

/**
 * The command every client runs: a stable installed launcher, the installed bridge, the hub home it belongs to and the
 * profile. The home travels as an argument because a GUI client inherits no AGENTHUB_HOME: without it the bridge would
 * read ~/.agenthub and miss a custom home's profile and credential.
 */
export function bridgeCommand(P, { profile = 'local' } = {}) {
  // nvm-sh is POSIX-only; preserve the existing native Windows installation contract.
  return { command: process.platform === 'win32' ? process.execPath : P.launcher, args: [P.bridge, '--home', P.home, '--profile', profile] };
}
const fingerprintOf = (c) => sha(JSON.stringify([c.command, ...c.args])).slice(0, 16);

const writeAtomic = (file, text, mode) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, text, mode !== undefined ? { mode } : undefined); fs.renameSync(tmp, file); };

// ------------------------------------------------------------------ the installed bridge, profile and credential
const BRIDGE_SOURCE = path.join(ROOT, 'mcp', 'agenthub-mcp.mjs');
const versionIn = (file) => { try { return (fs.readFileSync(file, 'utf8').match(/BRIDGE_VERSION = '([^']+)'/) || [])[1] || null; } catch { return null; } };
/** Copy the bridge, write the profile and make sure a credential exists. Returns what changed. */
export function ensureInstalled(P, { hubUrl = 'http://127.0.0.1:4777', dry = false } = {}) {
  const src = fs.readFileSync(BRIDGE_SOURCE, 'utf8');
  const version = versionIn(BRIDGE_SOURCE) || '0';
  const changes = [];
  const fallback = process.execPath.replaceAll("'", "'\\''");
  const launcher = `#!/bin/bash\nAGENTHUB_NODE_FALLBACK='${fallback}'\n${fs.readFileSync(path.join(ROOT, 'shared', 'node24.sh'), 'utf8')}\nexec node "$@"\n`;
  let haveLauncher = null; try { haveLauncher = fs.readFileSync(P.launcher, 'utf8'); } catch { /* not installed */ }
  const launcherChanged = process.platform !== 'win32' && (haveLauncher !== launcher || (fs.statSync(P.launcher).mode & 0o111) !== 0o111);
  if (launcherChanged) changes.push({ file: P.launcher, action: haveLauncher === null ? 'create' : 'update', note: 'Node 24 on PATH, then locally installed nvm 24' });
  let have = null; try { have = fs.readFileSync(P.bridge, 'utf8'); } catch { have = null; }
  if (have !== src) changes.push({ file: P.bridge, action: have === null ? 'create' : 'update', note: `bridge ${version}` });
  const profile = `${JSON.stringify({ hubUrl, credentialFile: P.credential }, null, 2)}\n`;
  let haveProfile = null; try { haveProfile = fs.readFileSync(P.profile, 'utf8'); } catch { haveProfile = null; }
  if (haveProfile !== profile) changes.push({ file: P.profile, action: haveProfile === null ? 'create' : 'update', note: `profile local → ${hubUrl}` });
  const hasCredential = fs.existsSync(P.credential) && fs.readFileSync(P.credential, 'utf8').trim().length >= 32;
  if (!hasCredential) changes.push({ file: P.credential, action: 'create', note: 'client credential (mode 0600; never shown)' });
  if (!dry) {
    fs.mkdirSync(P.dir, { recursive: true, mode: 0o700 });
    if (launcherChanged) { writeAtomic(P.launcher, launcher, 0o755); fs.chmodSync(P.launcher, 0o755); }
    if (have !== src) writeAtomic(P.bridge, src, 0o644);
    if (haveProfile !== profile) writeAtomic(P.profile, profile, 0o644);
    if (!hasCredential) { writeAtomic(P.credential, `${crypto.randomBytes(32).toString('hex')}\n`, 0o600); try { fs.chmodSync(P.credential, 0o600); } catch { /* platform */ } }
  }
  return { version, changes };
}

export function readManifest(P) { try { const m = JSON.parse(fs.readFileSync(P.manifest, 'utf8')); return m && typeof m === 'object' && m.entries ? m : { version: 1, entries: {} }; } catch { return { version: 1, entries: {} }; } }
export function writeManifest(P, m) { writeAtomic(P.manifest, `${JSON.stringify(m, null, 2)}\n`, 0o644); }
const entryKey = (client, scope, project) => `${client}:${scope}:${project || '-'}`;

// ------------------------------------------------------------------ codex: ~/.codex/config.toml
const CODEX_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"agenthub"|'agenthub'|agenthub)\s*\]\s*(#.*)?$/;
const CODEX_SUBTABLE = /^\s*\[\[?\s*mcp_servers\s*\.\s*(?:"agenthub"|'agenthub'|agenthub)\s*\.[^\]]*\]\]?\s*(#.*)?$/;
const ANY_HEADER = /^\s*\[/;
const CODEX_INLINE = /^\s*mcp_servers\s*\.\s*(?:"agenthub"|'agenthub'|agenthub)\s*(\.|=)/;
const CODEX_OUR_KEY = /^(\s*)(command|args)(\s*=\s*)/;
const tomlStr = (s) => JSON.stringify(String(s)); // TOML basic strings accept JSON's escapes for the characters paths contain

/** Our table, exactly. */
export function codexBlock(c) { return [`[mcp_servers.${SERVER_NAME}]`, MARK, `command = ${tomlStr(c.command)}`, `args = [${c.args.map(tomlStr).join(', ')}]`].join('\n'); }

/** Where our table (or a user's table of the same name) sits in the file: [start, end) line indexes, or null. */
export function findCodexBlock(lines) {
  const start = lines.findIndex((l) => CODEX_HEADER.test(l));
  if (start < 0) return null;
  return { start, end: tableEnd(lines, start) };
}
/** Every [mcp_servers.agenthub.<sub>] table in the file (the user's: `env`, …): [start, end) each, with its header. */
export function findCodexSubtables(lines) {
  const out = [];
  lines.forEach((l, i) => { if (CODEX_SUBTABLE.test(l)) out.push({ start: i, end: tableEnd(lines, i), header: l.trim().replace(/\s*#.*$/, '') }); });
  return out;
}
/** A table runs to the next header; trailing blank lines belong to the gap, not to the table. */
function tableEnd(lines, start) {
  let end = start + 1;
  while (end < lines.length && !ANY_HEADER.test(lines[end])) end += 1;
  while (end > start + 1 && lines[end - 1].trim() === '') end -= 1;
  return end;
}

/** A single-line TOML string at s[i] (basic, with its escapes, or literal): { value, end } or null for anything else (multi-line strings included). */
function tomlString(s, i) {
  const q = s[i];
  if (q !== '"' && q !== "'") return null;
  if (s.startsWith(q + q + q, i)) return null;
  if (q === "'") { const j = s.indexOf("'", i + 1); return j < 0 || s.slice(i + 1, j).includes('\n') ? null : { value: s.slice(i + 1, j), end: j + 1 }; }
  const esc = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
  let out = ''; let j = i + 1;
  while (j < s.length) {
    const ch = s[j];
    if (ch === '"') return { value: out, end: j + 1 };
    if (ch === '\n') return null;
    if (ch !== '\\') { out += ch; j += 1; continue; }
    const e = s[j + 1];
    if (e in esc) { out += esc[e]; j += 2; continue; }
    const n = e === 'u' ? 4 : e === 'U' ? 8 : 0; const hex = s.slice(j + 2, j + 2 + n);
    if (!n || hex.length < n || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
    try { out += String.fromCodePoint(parseInt(hex, 16)); } catch { return null; }
    j += 2 + n;
  }
  return null;
}
/** A TOML array of strings at s[i] === '[' (over several lines, with comments and a trailing comma, if the user likes): { value: string[], end } or null. */
function tomlStringArray(s, i) {
  if (s[i] !== '[') return null;
  const out = []; let j = i + 1; let expect = 'value';
  while (j < s.length) {
    const ch = s[j];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { j += 1; continue; }
    if (ch === '#') { const nl = s.indexOf('\n', j); if (nl < 0) return null; j = nl; continue; }
    if (ch === ']') return { value: out, end: j + 1 };
    if (ch === ',') { if (expect !== 'comma') return null; expect = 'value'; j += 1; continue; }
    if (expect !== 'value') return null;
    const str = tomlString(s, j); if (!str) return null;
    out.push(str.value); j = str.end; expect = 'comma';
  }
  return null;
}

/**
 * A table we wrote, read: our two values (command, args) with the line ranges they occupy, the user's lines (anything
 * else but the header and the mark), and `unparsed` when a value could not be read — one we never write (a multi-line
 * string, a non-string element, a key set twice, something after the value): such a table is never rewritten.
 */
function codexParts(blockLines) {
  const text = blockLines.join('\n');
  const starts = []; let o = 0; for (const l of blockLines) { starts.push(o); o += l.length + 1; }
  const lineAt = (off) => { let k = 0; while (k + 1 < starts.length && starts[k + 1] <= off) k += 1; return k; };
  const inRange = (ranges, k) => ranges.some((r) => k >= r.start && k < r.end);
  const values = {}; const ranges = []; let unparsed = null;
  for (let k = 1; k < blockLines.length && !unparsed; k += 1) {
    if (inRange(ranges, k)) continue;
    const m = blockLines[k].match(CODEX_OUR_KEY); if (!m) continue;
    const key = m[2];
    if (key in values) { unparsed = `${key} is set twice`; break; }
    const at = starts[k] + m[0].length;
    const v = key === 'command' ? tomlString(text, at) : tomlStringArray(text, at);
    if (!v) { unparsed = `the value of ${key} could not be read (this installer understands single-line strings and arrays of strings)`; break; }
    const nl = text.indexOf('\n', v.end); const rest = text.slice(v.end, nl < 0 ? text.length : nl);
    if (!/^[ \t]*(#.*)?$/.test(rest)) { unparsed = `something follows the value of ${key} on its line`; break; }
    values[key] = v.value; ranges.push({ key, start: k, end: lineAt(v.end - 1) + 1 });
  }
  const users = [];
  for (let k = 1; k < blockLines.length; k += 1) { if (inRange(ranges, k) || blockLines[k].trim() === MARK) continue; users.push(blockLines[k]); }
  return { command: values.command ?? null, args: values.args ?? null, ranges, unparsed, users, kept: users.filter((l) => l.trim()).map((l) => l.trim()) };
}
/** Our values rewritten in place (each over the lines its old value occupied), the user's lines and their order kept, the header as the user has it, the mark once, missing keys after it. */
function codexMerge(blockLines, want, parts) {
  const w = want.split('\n'); const byKey = { command: w[2], args: w[3] };
  const out = [blockLines[0]]; const seen = new Set(); let mark = false;
  for (let k = 1; k < blockLines.length; k += 1) {
    const r = parts.ranges.find((x) => k >= x.start && k < x.end);
    if (r) { if (k === r.start) { out.push(byKey[r.key]); seen.add(r.key); } continue; }
    if (blockLines[k].trim() === MARK) { if (!mark) { out.push(MARK); mark = true; } continue; }
    out.push(blockLines[k]);
  }
  if (!mark) out.splice(1, 0, MARK);
  out.splice(2, 0, ...['command', 'args'].filter((k) => !seen.has(k)).map((k) => byKey[k]));
  return out.join('\n');
}
/** What this installer wrote last time, by the manifest: the table it recorded (`entry`), else the command and args it recorded (manifests written before `entry` existed). */
function codexBaseline(recorded) {
  if (!recorded) return null;
  if (typeof recorded.entry === 'string') { const p = codexParts(recorded.entry.split('\n')); if (!p.unparsed && p.command != null && p.args) return { command: p.command, args: p.args }; }
  if (typeof recorded.command === 'string' && Array.isArray(recorded.args)) return { command: recorded.command, args: recorded.args };
  return null;
}
const describeKept = (kept) => (kept.length ? `${kept.length} setting${kept.length === 1 ? '' : 's'} of yours (${kept.join('; ')})` : '');
/** The lines without the given ranges; a blank line left next to another blank line goes with them, as do trailing blanks. */
function withoutRanges(lines, ranges) {
  const out = [...lines];
  for (const r of [...ranges].sort((a, b) => b.start - a.start)) {
    out.splice(r.start, r.end - r.start);
    if (r.start > 0 && r.start < out.length && out[r.start].trim() === '' && out[r.start - 1].trim() === '') out.splice(r.start, 1);
  }
  while (out.length > 1 && out[out.length - 1].trim() === '' && out[out.length - 2].trim() === '') out.pop();
  return out;
}

/**
 * What to do to ~/.codex/config.toml. `recorded` is the manifest entry of the last install: our values are compared
 * with what it says we wrote, so a table whose command or args were changed by hand is reported instead of
 * overwritten, and the user's own lines in our table — and their [mcp_servers.agenthub.<sub>] tables — are kept
 * through an upgrade and never left behind by an uninstall.
 */
export function codexPlan(file, c, { uninstall = false, recorded = null, force = false } = {}) {
  let text = ''; let exists = true;
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw new CliError(`cannot read ${file}: ${err.message}`, 1); exists = false; }
  const lines = text.split('\n');
  const inline = lines.findIndex((l) => CODEX_INLINE.test(l));
  if (inline >= 0) throw new CliError(`${file} defines mcp_servers.${SERVER_NAME} inline at line ${inline + 1}; that entry is yours, not one this installer wrote. Remove or rename it, then install again.`, 3, { conflict: true });
  const block = findCodexBlock(lines);
  const subs = findCodexSubtables(lines);
  const current = block ? lines.slice(block.start, block.end).join('\n') : null;
  const ours = current !== null && current.split('\n').some((l) => l.trim() === MARK);
  const want = codexBlock(c);
  const none = (note) => ({ file, exists, changed: false, action: 'none', before: text, after: text, note });
  const parts = ours ? codexParts(current.split('\n')) : null;
  const rec = codexBaseline(recorded);
  const edited = !!parts && !parts.unparsed && !!rec && (parts.command !== rec.command || !same(parts.args, rec.args));
  const kept = [...(parts ? parts.kept : []), ...subs.map((t) => `${t.header} table`)];
  const removed = () => ({ file, exists, changed: true, action: 'remove', before: text, after: withoutRanges(lines, [...(block ? [block] : []), ...subs]).join('\n'), note: `remove the agenthub table${subs.length ? ` and its ${subs.length === 1 ? 'subtable' : 'subtables'}` : ''}${kept.length ? ` with ${describeKept(kept)}` : ''}` });
  if (uninstall) {
    if (!block) {
      if (!subs.length) return none('no agenthub table in the file');
      if (!force) throw new CliError(`${file} has no [mcp_servers.${SERVER_NAME}] table but ${subs.length === 1 ? 'a table' : `${subs.length} tables`} of it (${subs.map((t) => t.header).join(', ')}), which Codex cannot load without it; run again with --force to remove ${subs.length === 1 ? 'it' : 'them'}, or \`agenthub mcp install --client codex\` to restore the table.`, 3, { conflict: true, edited: true });
      return { ...removed(), note: `remove ${subs.length === 1 ? 'the orphan agenthub subtable' : `${subs.length} orphan agenthub subtables`}` };
    }
    if (!ours) throw new CliError(`${file} has a [mcp_servers.${SERVER_NAME}] table that this installer did not write; it is left alone. Remove it by hand if it is yours to remove.`, 3, { conflict: true });
    if ((edited || parts.unparsed || kept.length) && !force) throw new CliError(`${file}: the [mcp_servers.${SERVER_NAME}] table was changed since this installer wrote it${kept.length ? ` and carries ${describeKept(kept)}` : parts.unparsed ? ` (${parts.unparsed})` : ' (its command or args differ from what was installed)'}; it is left alone. Remove it by hand, or run again with --force to remove the whole entry${subs.length ? ', subtables included' : ''}.`, 3, { conflict: true, edited: true });
    return removed();
  }
  if (block && !ours) {
    if (current.trim() === want.trim()) return none('an identical table is already there');
    throw new CliError(`${file} already has a [mcp_servers.${SERVER_NAME}] table that this installer did not write:\n${current}\nIt is left alone. Remove or rename it, then install again.`, 3, { conflict: true });
  }
  if (block && current === want) return none(`the agenthub table is up to date${kept.length ? `, ${describeKept(kept)} kept` : ''}`);
  let out;
  if (block) {
    if (parts.unparsed) throw new CliError(`${file}: the [mcp_servers.${SERVER_NAME}] table cannot be rewritten in place: ${parts.unparsed}. It is left alone, --force or not: fix it by hand, or remove it and install again.\n${current}`, 3, { conflict: true, edited: true });
    if (edited && !force) throw new CliError(`${file}: the [mcp_servers.${SERVER_NAME}] table was changed since this installer wrote it (its command or args differ from what was installed):\n${current}\nIt is left alone. Restore or remove it, or run again with --force to rewrite the command and args (your other settings are kept).`, 3, { conflict: true, edited: true });
    const merged = codexMerge(current.split('\n'), want, parts);
    if (merged === current) return none(`the agenthub table is up to date${kept.length ? `, ${describeKept(kept)} kept` : ''}`);
    out = [...lines.slice(0, block.start), ...merged.split('\n'), ...lines.slice(block.end)];
    return { file, exists, changed: true, action: 'update', before: text, after: out.join('\n'), note: `update the agenthub table${kept.length ? `, keeping ${describeKept(kept)}` : ''}` };
  }
  out = [...lines]; while (out.length && out[out.length - 1].trim() === '') out.pop(); if (out.length) out.push(''); out.push(...want.split('\n'), '');
  return { file, exists, changed: true, action: 'add', before: text, after: out.join('\n'), note: `add the agenthub table${subs.length ? ` (${describeKept(kept)} stay${kept.length === 1 ? 's' : ''})` : ''}` };
}

// ------------------------------------------------------------------ claude desktop: claude_desktop_config.json
const DESKTOP_OUR_KEYS = ['command', 'args', 'agenthub'];
/** Our entry, exactly. */
export function desktopEntry(c) { return { command: c.command, args: c.args, agenthub: { managed: true, fingerprint: fingerprintOf(c) } }; }

/** What to do to claude_desktop_config.json; `recorded` as for codexPlan (keys the user added to our entry, such as `env`, are kept). */
export function desktopPlan(file, c, { uninstall = false, recorded = null, force = false } = {}) {
  let text = ''; let exists = true; let data = {};
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw new CliError(`cannot read ${file}: ${err.message}`, 1); exists = false; }
  if (exists && text.trim()) { try { data = JSON.parse(text); } catch (err) { throw new CliError(`${file} is not valid JSON (${err.message}); fix or move it first. Nothing was changed.`, 3); } }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CliError(`${file} does not hold a JSON object; nothing was changed.`, 3);
  const servers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers) ? data.mcpServers : {};
  const have = servers[SERVER_NAME];
  const want = desktopEntry(c);
  const ours = !!(have && typeof have === 'object' && have.agenthub && have.agenthub.managed === true);
  const render = (d) => `${JSON.stringify(d, null, 2)}\n`;
  const none = (note) => ({ file, exists, changed: false, action: 'none', before: text, after: text, note });
  // What we wrote last time: the entry the manifest recorded, else the command and args it recorded (older manifests).
  let rec = null; try { rec = typeof recorded?.entry === 'string' ? JSON.parse(recorded.entry) : null; } catch { rec = null; }
  if (!(rec && typeof rec.command === 'string') && recorded && typeof recorded.command === 'string' && Array.isArray(recorded.args)) rec = { command: recorded.command, args: recorded.args };
  const kept = ours ? Object.keys(have).filter((k) => !DESKTOP_OUR_KEYS.includes(k)) : [];
  const edited = ours && !!rec && !(have.command === rec.command && same(have.args || [], rec.args || []));
  const describe = () => (kept.length ? `${kept.length} setting${kept.length === 1 ? '' : 's'} of yours (${kept.join(', ')})` : '');
  if (uninstall) {
    if (!have) return none('no agenthub entry in the file');
    if (!ours) throw new CliError(`${file} has an mcpServers.${SERVER_NAME} entry that this installer did not write; it is left alone.`, 3, { conflict: true });
    if ((edited || kept.length) && !force) throw new CliError(`${file}: the mcpServers.${SERVER_NAME} entry was changed since this installer wrote it${kept.length ? ` and carries ${describe()}` : ' (its command or args differ from what was installed)'}; it is left alone. Remove it by hand, or run again with --force to remove the whole entry.`, 3, { conflict: true, edited: true });
    const next = { ...data, mcpServers: Object.fromEntries(Object.entries(servers).filter(([k]) => k !== SERVER_NAME)) };
    if (!Object.keys(next.mcpServers).length && !(data.mcpServers && Object.keys(data.mcpServers).length > 1)) delete next.mcpServers;
    return { file, exists, changed: true, action: 'remove', before: text, after: render(next), note: `remove the agenthub entry${kept.length ? ` with ${describe()}` : ''}` };
  }
  if (have && !ours) {
    if (have.command === c.command && same(have.args || [], c.args)) return none('an identical entry is already there');
    throw new CliError(`${file} already has an mcpServers.${SERVER_NAME} entry that this installer did not write:\n${JSON.stringify(have, null, 2)}\nIt is left alone. Remove or rename it, then install again.`, 3, { conflict: true });
  }
  if (have && same(have, want)) return none('the agenthub entry is up to date');
  if (have && edited && !force) throw new CliError(`${file}: the mcpServers.${SERVER_NAME} entry was changed since this installer wrote it (its command or args differ from what was installed):\n${JSON.stringify(have, null, 2)}\nIt is left alone. Restore or remove it, or run again with --force to rewrite the command and args (your other keys are kept).`, 3, { conflict: true, edited: true });
  const merged = have ? { ...have, ...want } : want;
  if (have && same(merged, have)) return none(`the agenthub entry is up to date${kept.length ? `, ${describe()} kept` : ''}`);
  const next = { ...data, mcpServers: { ...servers, [SERVER_NAME]: merged } };
  return { file, exists, changed: true, action: have ? 'update' : 'add', before: text, after: render(next), note: have ? `update the agenthub entry${kept.length ? `, keeping ${describe()}` : ''}` : 'add the agenthub entry' };
}

// ------------------------------------------------------------------ claude code: the claude CLI
function claudeBin(env = process.env) {
  for (const dir of (env.PATH || '').split(path.delimiter)) { if (!dir) continue; const f = path.join(dir, 'claude'); try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* next */ } }
  return null;
}
/** `claude mcp ...` opens no conversation, and yet Claude Code fires SessionEnd when it exits: the variable tells our hook client that this one is not to be reported. */
function runClaude(bin, args, { cwd } = {}) {
  const r = spawnSync(bin, args, { cwd: cwd || process.cwd(), encoding: 'utf8', timeout: 30_000, env: { ...process.env, AGENTHUB_NO_CONVERSATION: '1' } });
  if (r.error) throw new CliError(`${bin} MCP operation: ${r.error.message}`, 1);
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}
/** What `claude mcp get agenthub` knows: { present, ours, text }. */
function claudeEntry(bin, c, cwd) {
  const r = runClaude(bin, ['mcp', 'get', SERVER_NAME], { cwd });
  if (r.code !== 0) return { present: false, ours: false, text: r.out };
  return { present: true, ours: r.out.includes(c.args[0]), text: r.out };
}

// ------------------------------------------------------------------ the commands
export async function mcpCommand(sub, rawArgs, { stdout = process.stdout, stderr = process.stderr, env = process.env, home = null, userHome = null } = {}) {
  const a = parseArgs(rawArgs);
  const P = paths({ home: a.values.home || home || undefined, userHome: userHome || undefined });
  const json = a.flags.has('json');
  const say = (t) => stdout.write(`${t}\n`);
  const emit = (o, human) => { if (json) say(JSON.stringify(o, null, 2)); else say(human); };
  try {
    const headless = a.flags.has('headless');
    if ((headless || a.values.cwd !== undefined) && !['status', 'doctor'].includes(sub)) throw new CliError('--headless and --cwd apply only to mcp status or doctor');
    if (a.values.cwd !== undefined && !headless) throw new CliError('--cwd requires --headless');
    if (rawArgs.includes('--cwd') && (typeof a.values.cwd !== 'string' || !a.values.cwd || a.values.cwd.startsWith('--'))) throw new CliError('--cwd requires a working directory');
    if (sub === 'credential') {
      const r = ensureInstalled(P, { hubUrl: a.values['hub-url'] || readHubUrl(P), dry: a.flags.has('dry-run') });
      emit({ ...r, credential: P.credential }, `${r.changes.length ? r.changes.map((x) => `${x.action} ${x.file} (${x.note})`).join('\n') : 'nothing to do'}\ncredential: ${P.credential}`);
      return 0;
    }
    const client = a.values.client;
    if (!CLIENTS.includes(client)) throw new CliError(`--client is required: one of ${CLIENTS.join(', ')} (never every client at once)`);
    const scope = a.values.scope || (client === 'claude-code' ? 'user' : 'user');
    const project = a.values.project ? path.resolve(a.values.project) : null;
    if (client !== 'claude-code' && scope !== 'user') throw new CliError(`${client} reads MCP servers from one user-level file; --scope ${scope} is not available for it`, 2, { unsupported: true });
    if (client === 'claude-code' && scope === 'project') throw new CliError('Claude Code\'s project scope writes .mcp.json, a tracked file that would carry this machine\'s Node and hub paths. Use --scope local --project <dir> (this folder only, kept in your user configuration) or --scope user.', 2, { unsupported: true });
    if (client === 'claude-code' && !['user', 'local'].includes(scope)) throw new CliError(`--scope must be user or local for claude-code`);
    if (client === 'claude-code' && scope === 'local' && !project) throw new CliError('--scope local needs --project <dir>: the folder the entry applies to');
    const dry = a.flags.has('dry-run'); const force = a.flags.has('force');
    const hubUrl = a.values['hub-url'] || readHubUrl(P);
    const c = bridgeCommand(P);
    const key = entryKey(client, scope, project);
    if (sub === 'install' || sub === 'uninstall') {
      const uninstall = sub === 'uninstall';
      const inst = uninstall ? { version: null, changes: [] } : ensureInstalled(P, { hubUrl, dry });
      const manifest = readManifest(P);
      const recorded = manifest.entries[key] || null;
      let result;
      if (client === 'codex') result = applyFilePlan(codexPlan(P.codexConfig, c, { uninstall, recorded, force }), dry);
      else if (client === 'claude-desktop') result = applyFilePlan(desktopPlan(P.claudeDesktopConfig, c, { uninstall, recorded, force }), dry);
      else result = applyClaudeCode({ c, scope, project, uninstall, dry, env, recorded, force });
      if (!dry) {
        if (uninstall) delete manifest.entries[key];
        // `entry` is our part of the entry exactly as written: the next install or uninstall compares the file with it.
        else manifest.entries[key] = { client, scope, project, file: result.file || null, command: c.command, args: c.args, fingerprint: fingerprintOf(c), entry: client === 'codex' ? codexBlock(c) : client === 'claude-desktop' ? JSON.stringify(desktopEntry(c)) : null, bridgeVersion: inst.version, installedAt: recorded?.installedAt || Date.now(), updatedAt: Date.now() };
        manifest.bridgeVersion = inst.version || manifest.bridgeVersion || null;
        writeManifest(P, manifest);
      }
      const lines = [...inst.changes.map((x) => `${dry ? 'would ' : ''}${x.action} ${x.file} (${x.note})`), `${result.changed ? (dry ? `would ${result.note}` : past(result.note)) : `${result.note}: nothing to change`}${result.file ? ` in ${result.file}` : ''}`];
      if (dry && result.diff) lines.push(result.diff);
      if (!uninstall && !dry) lines.push(client === 'claude-desktop' ? 'Restart Claude desktop if it was running: it reads the file at start.' : client === 'codex' ? 'New Codex CLI sessions and new ChatGPT/Codex app threads see the server; restart the app if it was running.' : 'New Claude Code sessions see the server. In an open one, open /mcp when it is idle and choose Reconnect for agenthub; restart it if /mcp does not list agenthub.');
      if (!uninstall && !dry) lines.push(`Then: agenthub mcp doctor --client ${client}${scope !== 'user' ? ` --scope ${scope}${project ? ` --project ${project}` : ''}` : ''}`);
      emit({ client, scope, project, dry, bridge: inst, result: { ...result, before: undefined, after: undefined } }, lines.join('\n'));
      return 0;
    }
    if (sub === 'status' || sub === 'doctor') {
      // A headless audit must inspect the runtime's selected home, not silently
      // combine grants from CODEX_HOME with an install check of another file.
      if (headless && client === 'codex' && env.CODEX_HOME) P.codexConfig = path.join(path.resolve(env.CODEX_HOME), 'config.toml');
      const st = await status({ P, client, scope, project, c, hubUrl, env });
      if (sub === 'doctor') {
        st.bridge = await bridgeCheck(P, c, { env, hubUrl });
        if (process.platform !== 'win32') st.guiBridge = await bridgeCheck(P, c, { env: { HOME: env.HOME || os.homedir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }, hubUrl });
      }
      st.runtimePermissionsVerified = false;
      if (headless) st.headless = auditHeadlessGrants({ client, cwd: a.values.cwd || project || process.cwd(), userHome: P.userHome, env });
      const states = [
        `installed:            ${st.installed === true ? 'yes' : st.installed === false ? 'no' : 'unknown'}${st.entry?.note ? ` (${st.entry.note})` : ''}`,
        `hub reachable:        ${st.hub.reachable ? `yes (${st.hub.url}, ${st.hub.version})` : `no (${st.hub.url}${st.hub.error ? `: ${st.hub.error}` : ''})`}`,
        `credential accepted:  ${st.credential.accepted === true ? 'yes' : st.credential.accepted === false ? `no${st.credential.error ? ` (${st.credential.error})` : ''}` : st.credential.present ? 'unknown (hub unreachable)' : 'no credential installed'}`,
        `client loaded:        ${st.clientLoaded === true ? 'yes' : st.clientLoaded === false ? 'no' : 'unknown (the client does not report it; start a session and watch for the agenthub_* tools)'}`,
        `sessions verified:    ${st.verified == null ? 'unknown' : st.verified.count ? `${st.verified.count} role handle(s) active${st.verified.latest ? `, latest ${new Date(st.verified.latest).toISOString()}` : ''}` : 'none yet'}`,
        `restart required:     ${st.restart}`,
      ];
      if (st.bridge) states.push(`bridge self-test:     ${st.bridge.ok ? `ok (${st.bridge.tools} tools, protocol ${st.bridge.protocol || '?'})` : `failed (${st.bridge.error})`}`);
      if (st.guiBridge) states.push(`minimal-PATH startup: ${st.guiBridge.ok ? 'ok' : `failed (${st.guiBridge.error})`}`);
      if (st.headless) {
        states.push(`headless grants:      ${st.headless.assessment} (static audit; effective runtime policy unverified)`);
        states.push(`audit scope:          ${st.headless.scope}; cwd ${st.headless.cwd}`);
        for (const source of st.headless.sources) states.push(`  ${source.state}: ${source.path}${source.reason ? ` (${source.reason})` : ''}`);
        for (const tool of st.headless.tools.filter(t => t.permission !== 'grant')) states.push(`  ${tool.name}: ${tool.permission} — ${tool.reason}\n    ${tool.nextAction}`);
        for (const limit of st.headless.limitations) states.push(`  Note: ${limit}`);
        if (st.headless.reason) states.push(`  ${st.headless.reason}`);
      } else states.push('runtime permissions:  not checked (use --headless for a static delegation-tool grant audit)');
      emit(st, states.join('\n'));
      if (st.headless && headlessAuditExitCode(st.headless) !== 0) return headlessAuditExitCode(st.headless);
      return st.installed && st.hub.reachable && st.credential.accepted && (!st.bridge || st.bridge.ok) && (!st.guiBridge || st.guiBridge.ok) ? 0 : 1;
    }
    throw new CliError(`unknown mcp command ${sub}`);
  } catch (err) {
    if (err instanceof CliError) { stderr.write(`agenthub mcp: ${err.message}\n`); return err.exitCode; }
    stderr.write(`agenthub mcp: ${err.message}\n`); return 1;
  }
}

const past = (note) => note.replace(/^(add|update|remove)\b/, (v) => (v.endsWith('e') ? `${v}d` : `${v}ed`));
function readHubUrl(P) { try { return JSON.parse(fs.readFileSync(P.profile, 'utf8')).hubUrl || 'http://127.0.0.1:4777'; } catch { return 'http://127.0.0.1:4777'; } }

function applyFilePlan(plan, dry) {
  const diff = plan.changed ? unifiedish(plan.before, plan.after, plan.file) : '';
  if (plan.changed && !dry) writeAtomic(plan.file, plan.after);
  return { file: plan.file, changed: plan.changed, note: plan.note, diff };
}

/**
 * Claude Code keeps its entries in `claude mcp`, which adds and removes whole entries: ours is replaced whole on an
 * upgrade. An entry that still names our bridge but no longer shows the command and args the manifest recorded was
 * changed by hand (`claude mcp add` again, or the file edited): reported unless --force.
 */
function applyClaudeCode({ c, scope, project, uninstall, dry, env, recorded = null, force = false }) {
  const bin = claudeBin(env);
  if (!bin) throw new CliError('the claude command is not on PATH: install Claude Code (or put its folder on PATH) and run this again; `claude mcp add` is the supported way to configure it', 4, { unsupported: true });
  const cwd = scope === 'local' ? project : undefined;
  const have = claudeEntry(bin, c, cwd);
  const file = `claude mcp (${scope})`;
  const rec = recorded && typeof recorded.command === 'string' && Array.isArray(recorded.args) ? recorded : null;
  const edited = have.present && have.ours && !!rec && !(have.text.includes(rec.command) && have.text.includes(rec.args.join(' ')));
  if (uninstall) {
    if (!have.present) return { file, changed: false, action: 'none', note: 'no agenthub entry' };
    if (!have.ours) throw new CliError(`claude mcp has an ${SERVER_NAME} entry that this installer did not write; it is left alone:\n${have.text.trim()}`, 3, { conflict: true });
    if (edited && !force) throw new CliError(`claude mcp: the ${SERVER_NAME} entry was changed since this installer wrote it:\n${have.text.trim()}\nIt is left alone. Remove it with \`claude mcp remove --scope ${scope} ${SERVER_NAME}\`, or run again with --force.`, 3, { conflict: true, edited: true });
    if (!dry) { const r = runClaude(bin, ['mcp', 'remove', '--scope', scope, SERVER_NAME], { cwd }); if (r.code !== 0) throw new CliError(`claude mcp remove failed: ${r.out.trim()}`, 1); }
    return { file, changed: true, action: 'remove', note: 'remove the agenthub entry', diff: `claude mcp remove --scope ${scope} ${SERVER_NAME}` };
  }
  if (have.present && !have.ours) throw new CliError(`claude mcp already has an ${SERVER_NAME} entry that this installer did not write:\n${have.text.trim()}\nIt is left alone. Remove or rename it, then install again.`, 3, { conflict: true });
  let args = ['mcp', 'add', '--scope', scope, SERVER_NAME, '--', c.command, ...c.args];
  let preserved = false;
  if (have.present && /\n\s+Environment:/.test(have.text)) {
    // Get the exact JSON rather than reparsing human-readable KEY=value lines (which can contain newlines).
    const configFile = env.CLAUDE_CONFIG_DIR ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(os.homedir(), '.claude.json');
    let entry;
    try {
      const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      entry = scope === 'user' ? config.mcpServers?.[SERVER_NAME] : config.projects?.[fs.realpathSync(project)]?.mcpServers?.[SERVER_NAME];
    } catch { /* refuse rather than drop settings */ }
    if (!entry || !rec || entry.command !== rec.command || !same(entry.args, rec.args)) throw new CliError('Claude MCP has additional settings that could not be verified; no entry was replaced. Preserve them before migrating.', 3, { conflict: true });
    args = ['mcp', 'add-json', '--scope', scope, SERVER_NAME, JSON.stringify({ ...entry, command: c.command, args: c.args })];
    preserved = true;
  }
  if (have.present && have.text.includes(c.command) && have.text.includes(c.args.join(' '))) return { file, changed: false, action: 'none', note: 'the agenthub entry is up to date' };
  if (edited && !force) throw new CliError(`claude mcp: the ${SERVER_NAME} entry was changed since this installer wrote it:\n${have.text.trim()}\nIt is left alone. Restore or remove it, or run again with --force to replace it (claude mcp keeps no part of an entry).`, 3, { conflict: true, edited: true });
  if (!dry) {
    if (have.present) runClaude(bin, ['mcp', 'remove', '--scope', scope, SERVER_NAME], { cwd });
    const r = runClaude(bin, args, { cwd });
    if (r.code !== 0) throw new CliError(`claude mcp add failed: ${r.out.trim()}`, 1);
  }
  return { file, changed: true, action: have.present ? 'update' : 'add', note: have.present ? 'update the agenthub entry' : 'add the agenthub entry', diff: `${bin} ${preserved ? 'mcp add-json (existing settings preserved; values redacted)' : args.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(' ')}` };
}

async function status({ P, client, scope, project, c, hubUrl, env }) {
  const manifest = readManifest(P);
  const entry = manifest.entries[entryKey(client, scope, project)] || null;
  let installed; let note = null; let clientLoaded = null;
  const describe = (plan, file) => (plan.action === 'add' ? `no agenthub entry in ${file}` : plan.action === 'update' ? `an older agenthub entry is in ${file}` : plan.note);
  const failed = (err) => (err.edited ? 'the agenthub entry was changed since it was installed (install --force rewrites it)' : err.conflict ? 'a different agenthub entry is there' : err.message);
  if (client === 'codex') { try { const plan = codexPlan(P.codexConfig, c, { recorded: entry }); installed = !plan.changed && fs.existsSync(P.codexConfig); note = describe(plan, P.codexConfig); } catch (err) { installed = false; note = failed(err); } }
  else if (client === 'claude-desktop') { try { const plan = desktopPlan(P.claudeDesktopConfig, c, { recorded: entry }); installed = !plan.changed && fs.existsSync(P.claudeDesktopConfig); note = describe(plan, P.claudeDesktopConfig); } catch (err) { installed = false; note = failed(err); } }
  else { const bin = claudeBin(env); if (!bin) { installed = null; note = 'claude is not on PATH'; } else { const have = claudeEntry(bin, c, scope === 'local' ? project : undefined); installed = have.present && have.ours; note = have.present ? (have.ours ? 'claude mcp get lists it' : 'a different agenthub entry is there') : 'claude mcp get does not list it'; clientLoaded = installed || null; } }
  if (process.platform !== 'win32' && !fs.existsSync(P.launcher)) { installed = false; note = `${note ? `${note}; ` : ''}the Node launcher is missing; install again`; }
  if (!fs.existsSync(P.bridge)) { installed = false; note = `${note ? `${note}; ` : ''}the bridge is not installed at ${P.bridge}`; }
  else {
    // Clients start the installed copy: updating the checkout alone gives them no new tool.
    const [have, latest] = [versionIn(P.bridge), versionIn(BRIDGE_SOURCE)];
    if (have !== latest) note = `${note ? `${note}; ` : ''}the installed bridge is ${have || 'of an unknown version'}, this checkout has ${latest}: install again to update it, then ${client === 'claude-code' ? 'choose Reconnect for agenthub in /mcp of each open conversation' : 'restart the client'}`;
  }
  const hub = { url: hubUrl, reachable: false, version: null, error: null };
  const credential = { present: fs.existsSync(P.credential), accepted: null, error: null };
  let verified = null;
  const { HubClient } = await import(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'));
  let cred = null; try { cred = fs.readFileSync(P.credential, 'utf8').trim() || null; } catch { cred = null; }
  const hc = new HubClient({ hubUrl, credential: cred });
  try { const h = await hc.request('GET', '/healthz', { timeoutMs: 4000 }); hub.reachable = h.status === 200; hub.version = h.body?.version || null; if (!hub.reachable) hub.error = `status ${h.status}`; }
  catch (err) { hub.error = err.message; }
  if (hub.reachable && cred) {
    try { const w = await hc.request('GET', '/api/mcp/whoami', { timeoutMs: 4000 }); credential.accepted = w.status === 200 && w.body?.client === true; if (!credential.accepted) credential.error = w.body?.error || `whoami answered ${w.status}`; }
    catch (err) { credential.accepted = false; credential.error = err.message; }
    try { const owner = new HubClient({ hubUrl, credential: env.AGENTHUB_TOKEN || env.AGENT_HUB_TOKEN || null }); const s = await owner.request('GET', '/api/mcp/status', { timeoutMs: 4000 }); if (s.status === 200) verified = { count: (s.body.handles || []).length, latest: (s.body.handles || []).map((h) => h.lastUsedAt || h.createdAt).sort((x, y) => y - x)[0] || null }; }
    catch { verified = null; }
  }
  const restart = client === 'claude-desktop' ? 'if the app was running when the entry was written (it reads the file at start)' : client === 'codex' ? 'new CLI sessions and new app threads pick it up; restart the app if it was running' : 'no: new sessions pick it up; an open one does with Reconnect for agenthub in /mcp';
  return { client, scope, project, installed, entry: entry ? { ...entry, note } : { note }, bridge: null, hub, credential, clientLoaded, verified, restart, manifest: P.manifest };
}

/**
 * Start the installed bridge exactly the way a client would — the generated command, with no AGENTHUB_* variable in
 * its environment (a GUI client passes none) — do the MCP handshake, list the tools and run its self-test; then check
 * that the bridge read this installation's profile and credential, and that its hub is the one checked here.
 */
async function bridgeCheck(P, c, { env, hubUrl }) {
  const out = { ok: false, tools: 0, protocol: null, error: null, stdoutClean: true };
  if (!fs.existsSync(P.bridge)) { out.error = `the bridge is not installed at ${P.bridge}`; return out; }
  const clientEnv = Object.fromEntries(Object.entries(env).filter(([k]) => !/^AGENT_?HUB_/.test(k)));
  const run = (args, input) => new Promise((resolve) => {
    const child = spawn(c.command, args, { env: clientEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    let so = ''; let se = '';
    child.stdout.on('data', (d) => { so += d; });
    child.stderr.on('data', (d) => { se += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    child.on('close', () => { clearTimeout(timer); resolve({ so, se }); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ so, se: err.message }); });
    child.stdin.on('error', () => {}); // a missing launcher may close stdin before the handshake is written
    child.stdin.write(input); child.stdin.end();
  });
  try {
    const req = (id, method, params) => `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    const r = await run([...c.args], req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agenthub-doctor', version: '1' } }) + req(2, 'tools/list', {}));
    const lines = r.so.split('\n').filter((l) => l.trim());
    const msgs = []; for (const l of lines) { try { msgs.push(JSON.parse(l)); } catch { out.stdoutClean = false; } }
    const init = msgs.find((m) => m.id === 1)?.result; const list = msgs.find((m) => m.id === 2)?.result;
    out.protocol = init?.protocolVersion || null; out.tools = Array.isArray(list?.tools) ? list.tools.length : 0;
    if (!init) out.error = `no initialize answer (stderr: ${r.se.trim().slice(0, 300) || 'empty'})`;
    else if (!out.tools) out.error = 'tools/list returned no tools';
    const self = await run([c.args[0], '--self-test', ...c.args.slice(1)], '');
    let st = null; try { st = JSON.parse(self.so.trim().split('\n').pop() || 'null'); } catch { st = null; }
    if (!st) out.error = out.error || `no self-test report (stderr: ${self.se.trim().slice(0, 300) || 'empty'})`;
    else {
      const origin = (u) => { try { return new URL(u).origin; } catch { return String(u); } };
      if (st.credentialFile && path.resolve(st.credentialFile) !== path.resolve(P.credential)) out.error = out.error || `the bridge reads the credential at ${st.credentialFile}, not the installed ${P.credential}: the client's command does not name this hub home`;
      else if (st.hubUrl && origin(st.hubUrl) !== origin(hubUrl)) out.error = out.error || `the installed profile points at ${st.hubUrl}, not ${hubUrl} (install again with --hub-url to change it)`;
      else if (!st.ok) out.error = out.error || st.error || 'self-test failed';
    }
    out.selfTest = st;
    out.ok = !out.error && out.stdoutClean && !!st?.ok;
  } catch (err) { out.error = err.message; }
  return out;
}

/** A readable before/after of the lines that differ (not a full diff algorithm: enough to preview an entry). */
function unifiedish(before, after, file) {
  const a = before.split('\n'); const b = after.split('\n');
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s += 1;
  let ea = a.length; let eb = b.length; while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea -= 1; eb -= 1; }
  return [`--- ${file}`, `+++ ${file}`, `@@ line ${s + 1} @@`, ...a.slice(s, ea).map((l) => `-${l}`), ...b.slice(s, eb).map((l) => `+${l}`)].join('\n');
}
