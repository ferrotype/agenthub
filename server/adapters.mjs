/**
 * Adapters: everything that touches the two agents' tooling or the filesystem.
 *
 *  - gitInfo(cwd)           project name / repo root / branch (cached)
 *  - readClaudeRegistry()   live Claude Code sessions from ~/.claude/sessions/*.json
 *  - readCodexIndex()       latest thread names from ~/.codex/session_index.jsonl
 *  - codexQueue()           push a message into a running Codex session (`codex queue`)
 *  - claudeUdsSend()        push a message into a running Claude session (undocumented socket)
 *  - spawnSession()         start a new headless Claude / Codex session
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);
const HOME = os.homedir();

// ---------------------------------------------------------------- git info
const gitCache = new Map(); // cwd -> { at, value }

export async function gitInfo(cwd) {
  if (!cwd) return { project: null, repoRoot: null, branch: null };
  const hit = gitCache.get(cwd);
  if (hit && Date.now() - hit.at < 30_000) return hit.value;
  let value = { project: path.basename(cwd), repoRoot: null, mainRoot: null, branch: null, worktree: null };
  try {
    const { stdout: root } = await execFileP('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 3000 });
    const repoRoot = root.trim();
    let branch = null;
    try {
      const { stdout } = await execFileP('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000 });
      branch = stdout.trim() && stdout.trim() !== 'HEAD' ? stdout.trim() : null; // detached HEAD → no branch
    } catch { /* detached / empty repo */ }
    // Worktrees share one .git; the main checkout is the parent of the common git dir.
    let mainRoot = repoRoot;
    try {
      const { stdout } = await execFileP('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], { timeout: 3000 });
      const common = stdout.trim();
      const abs = path.isAbsolute(common) ? common : path.resolve(cwd, common); // relative to the cwd git ran in
      if (path.basename(abs) === '.git') mainRoot = path.dirname(abs);
    } catch { /* keep repoRoot */ }
    value = { project: path.basename(mainRoot), repoRoot, mainRoot, branch, worktree: { path: repoRoot, isMain: mainRoot === repoRoot } };
  } catch { /* not a git repo */ }
  gitCache.set(cwd, { at: Date.now(), value });
  return value;
}

// ---------------------------------------------------------------- Claude live registry
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** Live Claude Code sessions as the CLI itself records them (same data `claude agents --json` prints). */
export function readClaudeRegistry() {
  const dir = path.join(HOME, '.claude', 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { return []; }
  const out = [];
  for (const f of files) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!rec || typeof rec.pid !== 'number' || typeof rec.sessionId !== 'string') continue;
      if (!pidAlive(rec.pid)) continue;
      out.push({
        pid: rec.pid,
        sessionId: rec.sessionId,
        cwd: rec.cwd,
        status: rec.status, // 'busy' | 'idle' | ...
        name: rec.name,
        kind: rec.kind,
        entrypoint: rec.entrypoint,
        sock: rec.messagingSocketPath,
        updatedAt: rec.updatedAt,
        version: rec.version,
        hostSessionId: rec.hostSessionId,
      });
    } catch { /* torn write; skip */ }
  }
  return out;
}

// ---------------------------------------------------------------- Codex names
let codexNamesCache = { key: null, map: new Map() };
/**
 * ~/.codex/session_index.jsonl: one line per thread update → Map id -> { name, updatedAt } (the newest line by updated_at wins; ties go to the later line).
 * Parsed again only when the file changes (a rename in Codex appends a line), so every sync sees the latest title.
 */
export function readCodexIndex(home = HOME) {
  const file = path.join(home, '.codex', 'session_index.jsonl');
  let key;
  try { const st = fs.statSync(file); key = `${home}\0${st.ino}\0${st.size}\0${st.mtimeMs}`; } catch { key = `${home}\0missing`; }
  if (codexNamesCache.key === key) return codexNamesCache.map;
  const map = new Map();
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (!r.id) continue;
        const prev = map.get(r.id) || {};
        const at = Date.parse(r.updated_at || '') || 0;
        if (prev.updatedAt && at && at < prev.updatedAt) continue; // an out-of-order older line never wins
        map.set(r.id, { name: r.thread_name || prev.name || null, updatedAt: at || prev.updatedAt || 0 });
      } catch { /* skip */ }
    }
  } catch { /* no index */ }
  codexNamesCache = { key, map };
  return map;
}

// ---------------------------------------------------------------- Codex thread discovery
const rolloutMetaCache = new Map(); // file -> meta; a rollout's first line (session_meta) never changes

/** First line of a rollout: { id, cwd, originator, cliVersion, startedAt } or null. */
export function readRolloutMeta(file) {
  const hit = rolloutMetaCache.get(file); if (hit) return hit;
  let meta = null;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const line = buf.toString('utf8', 0, n).split('\n')[0];
      if (line) {
        const j = JSON.parse(line); const p = j.payload || j;
        if (p && (j.type === 'session_meta' || p.id)) {
          // Sub-agent threads (Guardian reviews, spawned sub-threads, compaction) carry a `subagent` source and a parent thread.
          const src = p.source;
          const sub = src && typeof src === 'object' && 'subagent' in src ? src.subagent : null;
          const subagentKind = sub == null ? null : typeof sub === 'string' ? sub : typeof sub === 'object' ? (Object.values(sub).find((v) => typeof v === 'string') || Object.keys(sub)[0] || 'subagent') : 'subagent';
          meta = {
            id: p.id || null, cwd: p.cwd || null, originator: p.originator || null, cliVersion: p.cli_version || null,
            startedAt: Date.parse(p.timestamp || j.timestamp || '') || null,
            source: typeof src === 'string' ? src : src ? JSON.stringify(src) : null,
            parentThreadId: p.parent_thread_id || null,
            subagent: sub != null || !!p.parent_thread_id,
            subagentKind,
          };
        }
      }
    } finally { fs.closeSync(fd); }
  } catch { /* unreadable, partial, or not a rollout */ }
  if (meta) { if (rolloutMetaCache.size > 5000) rolloutMetaCache.clear(); rolloutMetaCache.set(file, meta); }
  return meta;
}

/**
 * Codex threads active in the last `days` days, from the rollout files under ~/.codex/sessions/YYYY/MM/DD
 * (local dates) joined with the index for names. Codex keeps no live registry, so this is the best
 * "what threads exist" source; liveness comes from hooks once they fire.
 */
export function readCodexThreads({ days = 3, home = HOME } = {}) {
  const sessionsDir = path.join(home, '.codex', 'sessions');
  const since = Date.now() - days * 86_400_000;
  const index = readCodexIndex(home);
  const two = (n) => String(n).padStart(2, '0');
  const out = new Map();
  for (let t = since - 86_400_000; t <= Date.now() + 86_400_000; t += 86_400_000) {
    const d = new Date(t);
    const dir = path.join(sessionsDir, String(d.getFullYear()), two(d.getMonth() + 1), two(d.getDate()));
    let files; try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      const m = f.match(/^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
      if (!m) continue;
      const file = path.join(dir, f);
      let st; try { st = fs.statSync(file); } catch { continue; }
      if (st.mtimeMs < since) continue;
      const meta = readRolloutMeta(file) || {};
      const id = meta.id || m[1];
      const idx = index.get(id);
      const entry = { id, file, cwd: meta.cwd || null, originator: meta.originator || null, cliVersion: meta.cliVersion || null, startedAt: meta.startedAt || st.birthtimeMs || st.mtimeMs, lastActivityAt: Math.max(st.mtimeMs, idx?.updatedAt || 0), name: idx?.name || null, nameAt: idx?.updatedAt || 0, subagent: !!meta.subagent, subagentKind: meta.subagentKind || null, parentThreadId: meta.parentThreadId || null };
      const prev = out.get(id);
      if (!prev || entry.lastActivityAt > prev.lastActivityAt) out.set(id, entry);
    }
  }
  return [...out.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

// ---------------------------------------------------------------- Codex push
/** `codex queue --thread <id> --message <text>`: queues a user message on a live Codex session. */
export async function codexQueue(threadId, text) {
  try {
    const { stdout, stderr } = await execFileP('codex', ['queue', `--thread=${threadId}`, `--message=${text}`], { timeout: 20_000, maxBuffer: 1 << 20 });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    return { ok: false, error: (err.stderr || err.stdout || err.message || '').toString().trim() };
  }
}

// ---------------------------------------------------------------- Claude push (experimental)
/**
 * Claude Code sessions listen on a per-session Unix socket (/tmp/cc-socks/<pid>.sock) used by
 * Claude Code itself for cross-session messages. The wire format is undocumented; this is a
 * best-effort client that is only used when AGENT_HUB_CLAUDE_UDS=1. See docs/findings.md.
 */
export function claudeUdsSend(sock, frame) {
  return new Promise((resolve) => {
    if (!sock || !fs.existsSync(sock)) return resolve({ ok: false, error: 'no socket' });
    const c = net.createConnection({ path: sock });
    let done = false;
    const finish = (r) => { if (!done) { done = true; try { c.destroy(); } catch { /* */ } resolve(r); } };
    c.setTimeout(5000, () => finish({ ok: false, error: 'timeout' }));
    c.on('error', (e) => finish({ ok: false, error: e.message }));
    c.on('connect', () => { c.write(frame); setTimeout(() => c.end(), 200); });
    c.on('close', () => finish({ ok: true }));
  });
}

// ---------------------------------------------------------------- spawn
/**
 * Start a new session. Returns { pid, logFile, command }.
 *  - claude: `claude -p <prompt>` (headless; hooks fire; stream-json goes to the log)
 *            or `claude --bg <prompt>` when background=true (attachable with `claude attach`).
 *  - codex:  `codex exec --json <prompt>` (headless; hooks fire; resumable with `codex resume <id>`).
 */
/**
 * Hook definitions passed inline to a spawned session so it reports to the hub even when no hooks
 * are installed globally. `hookClient` is the absolute path of hooks/hook-client.mjs; `hubUrl` is
 * where it should post (the hook reads AGENT_HUB_URL, which we also set in the environment).
 */
export function inlineHooks(agent, hookClient, mailboxScript = null) {
  const cmd = `"${process.execPath}" "${hookClient}" ${agent}`;
  const h = (extra = {}) => ({ type: 'command', command: cmd, ...extra });
  const events = agent === 'claude'
    ? { SessionStart: h({ timeout: 10 }), UserPromptSubmit: h({ timeout: 10 }), PostToolUse: h({ timeout: 10, async: true }), Stop: h({ timeout: 3600 }), SessionEnd: h({ timeout: 5 }) }
    : { SessionStart: h({ timeout: 10 }), UserPromptSubmit: h({ timeout: 10 }), PostToolUse: h({ timeout: 10, async: true }), Stop: h({ timeout: 3600 }), Interrupt: h({ timeout: 3 }), SessionEnd: h({ timeout: 3 }) };
  const out = Object.fromEntries(Object.entries(events).map(([ev, hook]) => [ev, [{ hooks: [hook] }]]));
  if (agent === 'claude' && mailboxScript) {
    const mb = { type: 'command', command: `"${process.execPath}" "${mailboxScript}" claude`, async: true, asyncRewake: true, timeout: 86400 };
    out.SessionStart[0].hooks.push(mb); out.Stop[0].hooks.push(mb);
  }
  return out;
}

function tomlString(s) { return JSON.stringify(String(s)); } // JSON string escaping is valid TOML basic-string escaping for our paths

/**
 * Start a session. Claude defaults to `claude --bg` (a persistent, attachable session that can take
 * part in flows); `background: false` gives a one-shot `claude -p`. Codex `exec` is one-shot by
 * nature. Resolves once the process has actually started; rejects on ENOENT etc.
 */
/** Claude Code refuses to start a background session in a folder whose trust prompt was never accepted (one-shot `-p` runs do not need it). */
export function claudeTrusts(cwd, home = HOME) {
  try {
    const projects = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).projects || {};
    const candidates = [cwd, path.resolve(cwd)];
    try { candidates.push(fs.realpathSync(cwd)); } catch { /* keep the others */ }
    return candidates.some((c) => projects[c]?.hasTrustDialogAccepted === true);
  } catch { return false; }
}

export async function spawnSession({ agent, cwd, prompt, model, background, logDir, hookClient = null, mailboxScript = null, hubUrl = null, onExit = null }) {
  if (agent !== 'claude' && agent !== 'codex') throw Object.assign(new Error(`unknown agent ${agent}`), { status: 400 });
  const dir = logDir || path.join(HOME, '.agenthub', 'spawned');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logFile = path.join(dir, `${agent}-${stamp}.log`);
  const out = fs.openSync(logFile, 'a');
  let cmd; let args; let oneShot;
  if (agent === 'claude') {
    cmd = 'claude';
    const bg = background !== false;
    oneShot = !bg;
    args = bg ? ['--bg', '--', prompt] : ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--', prompt];
    if (model) args.unshift('--model', model);
    if (hookClient) args.unshift('--settings', JSON.stringify({ hooks: inlineHooks('claude', hookClient, mailboxScript) }));
  } else {
    cmd = 'codex';
    oneShot = true;
    args = ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '-C', cwd];
    if (model) args.push('-m', model);
    if (hookClient) {
      // inline [hooks] tables: -c 'hooks.<Event>=[{hooks=[{type="command",command="…",timeout=N,async=true}]}]'
      for (const [ev, groups] of Object.entries(inlineHooks('codex', hookClient))) {
        const inner = groups[0].hooks.map((h) => `{type="command",command=${tomlString(h.command)},timeout=${h.timeout}${h.async ? ',async=true' : ''}}`).join(',');
        args.push('-c', `hooks.${ev}=[{hooks=[${inner}]}]`);
      }
    }
    args.push('--', prompt);
  }
  const env = { ...process.env };
  delete env.CLAUDECODE; // allow starting claude from inside a claude session
  if (hubUrl) { env.AGENTHUB_URL = hubUrl; env.AGENT_HUB_URL = hubUrl; }
  if (model) env.AGENTHUB_REQUESTED_MODEL = model; else delete env.AGENTHUB_REQUESTED_MODEL; // the hook client reports it as the session's requested model
  try {
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', out, out] });
    const startedAt = Date.now();
    const started = await new Promise((resolve, reject) => {
      child.once('spawn', () => resolve(true));
      child.once('error', (err) => reject(Object.assign(new Error(`could not start ${cmd}: ${err.message}`), { status: 502 })));
    });
    if (onExit) child.once('exit', (code, signal) => { try { onExit({ code, signal, ms: Date.now() - startedAt, logFile }); } catch { /* reporting only */ } });
    child.unref();
    return { pid: child.pid, logFile, command: [cmd, ...args].join(' '), hooksInline: !!hookClient, oneShot, started };
  } finally { try { fs.closeSync(out); } catch { /* */ } }
}
