/**
 * Adapters: everything that touches the two agents' tooling or the filesystem.
 *
 *  - gitInfo(cwd)           project name / repo root / branch (cached)
 *  - readClaudeRegistry()   live Claude Code sessions from ~/.claude/sessions/*.json
 *  - readCodexSessionNames  thread names from ~/.codex/session_index.jsonl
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
let codexNamesCache = { at: 0, map: new Map() };
export function readCodexSessionNames() {
  if (Date.now() - codexNamesCache.at < 15_000) return codexNamesCache.map;
  const map = new Map();
  try {
    const text = fs.readFileSync(path.join(HOME, '.codex', 'session_index.jsonl'), 'utf8');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { const r = JSON.parse(line); if (r.id && r.thread_name) map.set(r.id, r.thread_name); } catch { /* skip */ }
    }
  } catch { /* no index */ }
  codexNamesCache = { at: Date.now(), map };
  return map;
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
