/**
 * Adapters: everything that touches the two agents' tooling or the filesystem.
 *
 *  - gitInfo(cwd)           project name / repo root / branch (cached)
 *  - readClaudeRegistry()   live Claude Code sessions from ~/.claude/sessions/*.json
 *  - readCodexIndex()       latest thread names from ~/.codex/session_index.jsonl
 *  - readCodexCatalog()     Codex's own thread catalog (~/.codex/state_*.sqlite), read-only
 *  - codexQueue()           push a message into a running Codex session (`codex queue`)
 *  - claudeUdsSend()        push a message into a running Claude session (undocumented socket)
 *  - spawnSession()         start a new headless Claude / Codex session
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

const execFileP = promisify(execFile);
const HOME = os.homedir();

// ---------------------------------------------------------------- git info
const gitCache = new Map(); // cwd -> { at, value }
const gitPending = new Map(); // cwd -> promise: many sessions discovered at once in one folder share one lookup

export function gitInfo(cwd) {
  if (!cwd) return Promise.resolve({ project: null, repoRoot: null, branch: null });
  const hit = gitCache.get(cwd);
  if (hit && Date.now() - hit.at < 30_000) return Promise.resolve(hit.value);
  if (gitPending.has(cwd)) return gitPending.get(cwd);
  const p = readGitInfo(cwd).finally(() => gitPending.delete(cwd));
  gitPending.set(cwd, p);
  return p;
}

async function readGitInfo(cwd) {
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
/**
 * A thread Codex started for itself: its `source` names a sub-agent (`{"subagent": …}`, as an object
 * or the catalog's JSON text) or its `thread_source` says so (`subagent`, `guardian_review`). → the
 * sub-agent kind (`guardian`, `thread_spawn`, …), or null for a user thread (`user`, or none recorded).
 */
function subagentKind(source, threadSource = null) {
  let src = source;
  if (typeof src === 'string' && src.trimStart().startsWith('{')) { try { src = JSON.parse(src); } catch { /* plain text */ } }
  const sub = src && typeof src === 'object' && 'subagent' in src ? src.subagent : null;
  if (sub != null) return typeof sub === 'string' ? sub : typeof sub === 'object' ? (Object.values(sub).find((v) => typeof v === 'string') || Object.keys(sub)[0] || 'subagent') : 'subagent';
  if (typeof src === 'string' && /subagent/i.test(src)) return 'subagent'; // the plain-string form
  if (typeof threadSource === 'string' && /subagent|guardian/i.test(threadSource)) return threadSource;
  return null;
}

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
          // A fork the user made is a `user` thread (it names the thread it was forked from, not a parent) and stays visible.
          const src = p.source;
          const kind = subagentKind(src, p.thread_source);
          const parent = p.parent_thread_id || src?.subagent?.thread_spawn?.parent_thread_id || null;
          meta = {
            id: p.id || null, cwd: p.cwd || null, originator: p.originator || null, cliVersion: p.cli_version || null,
            startedAt: Date.parse(p.timestamp || j.timestamp || '') || null,
            source: typeof src === 'string' ? src : src ? JSON.stringify(src) : null,
            // Newer rollouts also name the root session of an agent tree (a spawned thread's hooks report it as session_id).
            sessionId: typeof p.session_id === 'string' ? p.session_id : null,
            parentThreadId: parent,
            subagent: kind != null || (!!parent && p.thread_source !== 'user'),
            subagentKind: kind,
          };
        }
      }
    } finally { fs.closeSync(fd); }
  } catch { /* unreadable, partial, or not a rollout */ }
  if (meta) { if (rolloutMetaCache.size > 5000) rolloutMetaCache.clear(); rolloutMetaCache.set(file, meta); }
  return meta;
}

const CATALOG_COLUMNS = ['id', 'rollout_path', 'created_at', 'created_at_ms', 'updated_at', 'updated_at_ms', 'source', 'thread_source', 'archived', 'cwd', 'model', 'originator', 'cli_version'];
const CATALOG_TEXT = ['name', 'title']; // clipped: a title is the raw first prompt
const CLASS_KEYS = ['threadSource', 'subagentKind', 'parentThreadId']; // a row's thread classification

/** Catalog timestamps: `*_ms` columns, else seconds (older rows). */
const catalogTime = (ms, s) => (Number(ms) > 0 ? Number(ms) : Number(s) > 0 ? (Number(s) < 1e12 ? Number(s) * 1000 : Number(s)) : null);

/**
 * Codex's own thread catalog: `~/.codex/state_<n>.sqlite` (the desktop app) and
 * `~/.codex/sqlite/state_<n>.sqlite` (older builds and the CLI). It lists every thread, including
 * ones whose rollout file is gone or was never stored locally. Opened read-only, metadata columns
 * only (never messages), each connection closed at once; a file that is missing, locked or has no
 * usable `threads` table is skipped. Columns differ between builds, so only those present are read.
 * → Map id -> { id, file, cwd, model, originator, cliVersion, startedAt, updatedAt, name, title, archived, subagentKind, parentThreadId }
 * (the same id in two catalogs: the newer row, completed from the other).
 */
export function readCodexCatalog(home = HOME) {
  const out = new Map();
  for (const dir of [path.join(home, '.codex'), path.join(home, '.codex', 'sqlite')]) {
    let files; try { files = fs.readdirSync(dir).filter((f) => /^state_\d+\.sqlite$/.test(f)).sort().reverse(); } catch { continue; }
    for (const f of files) {
      let rows;
      try {
        const db = new DatabaseSync(path.join(dir, f), { readOnly: true, timeout: 500 });
        try {
          const have = new Set(db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name));
          if (!have.has('id')) continue;
          const cols = [...CATALOG_COLUMNS.filter((c) => have.has(c)), ...CATALOG_TEXT.filter((c) => have.has(c)).map((c) => `substr(${c}, 1, 300) AS ${c}`)];
          rows = db.prepare(`SELECT ${cols.join(', ')} FROM threads`).all();
        } finally { db.close(); }
      } catch { continue; }
      for (const r of rows) {
        if (typeof r.id !== 'string' || !r.id) continue;
        let parent = null;
        try { const src = JSON.parse(r.source); parent = src?.subagent?.thread_spawn?.parent_thread_id || null; } catch { /* plain source */ }
        const t = {
          id: r.id,
          file: typeof r.rollout_path === 'string' && path.isAbsolute(r.rollout_path) ? r.rollout_path : null,
          cwd: r.cwd || null, model: r.model || null, originator: r.originator || null, cliVersion: r.cli_version || null,
          startedAt: catalogTime(r.created_at_ms, r.created_at), updatedAt: catalogTime(r.updated_at_ms, r.updated_at) || 0,
          name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : null,
          title: typeof r.title === 'string' && r.title.trim() ? r.title.trim().split('\n')[0].slice(0, 120) : null,
          archived: 'archived' in r ? Number(r.archived) === 1 : null, threadSource: r.thread_source ?? null,
          subagentKind: subagentKind(r.source, r.thread_source), parentThreadId: parent,
        };
        const prev = out.get(t.id);
        if (!prev) { out.set(t.id, t); continue; }
        const [a, b] = t.updatedAt > prev.updatedAt ? [t, prev] : [prev, t];
        // Classification is one unit: the newer row's when it states one, else the older row's (never a mix of the two).
        const classified = (x) => x.threadSource != null || x.subagentKind != null;
        const cls = classified(a) || !classified(b) ? a : b;
        for (const k of Object.keys(a)) if (a[k] == null && !CLASS_KEYS.includes(k)) a[k] = b[k];
        for (const k of CLASS_KEYS) a[k] = cls[k];
        out.set(t.id, a);
      }
    }
  }
  return out;
}

/** Rollout files under ~/.codex/sessions/YYYY/MM/DD (local dates) modified in the last `days` days → Map id -> { id, file, mtimeMs, birthtimeMs, meta }. */
function readRecentRollouts(home, days) {
  const sessionsDir = path.join(home, '.codex', 'sessions');
  const since = Date.now() - days * 86_400_000;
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
      const prev = out.get(id);
      if (!prev || st.mtimeMs > prev.mtimeMs) out.set(id, { id, file, mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs, meta });
    }
  }
  return out;
}

/**
 * Codex threads to list: every unarchived user thread in Codex's thread catalog, whatever its age
 * and whether or not its rollout file exists, plus rollouts modified in the last `days` days (the
 * fallback when no catalog can be read, and the source for threads the catalog does not have yet).
 * One entry per thread id. `archived`: true / false as a readable catalog reports it, null when no
 * catalog row says (no catalog, or the thread is not in it). Archived threads and catalog sub-agents
 * without a recent rollout come with `create: false`: the hub only reconciles a session it already
 * has with them (hide it, mark it a helper), it never records a new one. `catalogClass`: 'helper'
 * (a sub-agent source or helper thread_source), 'user' (thread_source user) or null (no catalog row,
 * or one that does not say). 'user' overrides whatever its rollout header says (a fork names a parent; a chat promoted from a spawned
 * thread keeps its old `thread_spawn` header). `file` is set only when the rollout exists. Names: `catalogName` (the name the desktop app shows), `indexName` (the
 * newest ~/.codex/session_index.jsonl line), `title` (the catalog's first-prompt title, a last resort).
 * Codex keeps no live registry; liveness comes from hooks once they fire.
 */
export function readCodexThreads({ days = 3, home = HOME } = {}) {
  const index = readCodexIndex(home);
  let catalog = new Map(); try { catalog = readCodexCatalog(home); } catch { /* rollouts only */ }
  const rollouts = readRecentRollouts(home, days);
  const out = [];
  for (const id of new Set([...catalog.keys(), ...rollouts.keys()])) {
    const c = catalog.get(id); const r = rollouts.get(id); const meta = r?.meta || {};
    const catalogClass = c?.subagentKind ? 'helper' : c?.threadSource === 'user' ? 'user' : null;
    const kind = catalogClass === 'user' ? null : c?.subagentKind || meta.subagentKind || null;
    const subagent = catalogClass !== 'user' && (kind != null || !!meta.subagent);
    const archived = c ? c.archived ?? null : null;
    let file = r?.file || null;
    if (!file && c?.file) { try { if (fs.statSync(c.file).isFile()) file = c.file; } catch { /* not stored locally */ } }
    const idx = index.get(id);
    out.push({
      id, archived, create: !archived && (!subagent || !!r), catalogClass, file, cwd: c?.cwd || meta.cwd || null, model: c?.model || null,
      originator: meta.originator || c?.originator || null, cliVersion: meta.cliVersion || c?.cliVersion || null,
      startedAt: c?.startedAt || meta.startedAt || r?.birthtimeMs || r?.mtimeMs || c?.updatedAt || null,
      lastActivityAt: Math.max(r?.mtimeMs || 0, c?.updatedAt || 0, idx?.updatedAt || 0),
      catalogName: c?.name || null, catalogNameAt: c?.name ? c.updatedAt : 0,
      indexName: idx?.name || null, indexNameAt: idx?.updatedAt || 0, title: c?.title || null,
      subagent, subagentKind: kind, parentThreadId: meta.parentThreadId || c?.parentThreadId || null,
    });
  }
  return out.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

// ---------------------------------------------------------------- Codex push
/** `codex queue --thread <id> --message <text>`: queues a user message on a live Codex session. */
/**
 * Name a Codex thread through the App Server (`thread/name/set`), the one measured way to label an `exec` thread
 * (docs/api.md: Agents). Best effort: one short-lived `codex app-server --listen stdio://`, initialize, the call,
 * exit. Resolves { ok } or { ok: false, error }; never throws.
 */
export function codexSetThreadName(threadId, name, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve) => {
    let proc;
    try { proc = spawn('codex', ['app-server', '--listen', 'stdio://'], { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (err) { return resolve({ ok: false, error: err.message }); }
    let outcome = null; let exited = false; let resolved = false;
    let killTimer; let buf = ''; let stderr = '';
    const complete = () => {
      if (resolved) return;
      resolved = true; clearTimeout(timer); clearTimeout(killTimer);
      proc.stdin?.destroy(); proc.stdout?.destroy(); proc.stderr?.destroy();
      resolve(outcome);
    };
    const finish = (r) => {
      if (outcome) return;
      outcome = r; clearTimeout(timer);
      // A completed RPC is not a completed helper lifecycle. The caller may
      // schedule another label attempt only after this owned child has exited.
      if (exited || !proc.pid) return complete();
      proc.stdin.destroy();
      try { proc.kill('SIGTERM'); } catch { /* the exit event remains authoritative */ }
      killTimer = setTimeout(() => { if (!exited) { try { proc.kill('SIGKILL'); } catch { /* wait for confirmed exit */ } } }, 250);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `app-server did not answer within ${Math.round(timeoutMs / 1000)} s` }), timeoutMs);
    const send = (m) => { if (outcome) return; try { proc.stdin.write(`${JSON.stringify(m)}\n`); } catch (err) { finish({ ok: false, error: err.message }); } };
    proc.stdin.on('error', (err) => finish({ ok: false, error: `app-server stdin: ${err.message}` }));
    proc.on('error', (err) => finish({ ok: false, error: err.message }));
    proc.on('exit', (code, signal) => {
      exited = true;
      if (!outcome) outcome = { ok: false, error: `app-server exited with ${code ?? signal}${stderr ? `: ${stderr.trim().split('\n').at(-1).slice(0, 200)}` : ''}` };
      complete();
    });
    proc.stderr.on('data', (c) => { stderr += c; if (stderr.length > 4000) stderr = stderr.slice(-4000); });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (outcome) return;
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
        if (m.method) continue; // notifications
        if (m.id === 1) { if (m.error) return finish({ ok: false, error: JSON.stringify(m.error) }); send({ method: 'initialized' }); send({ id: 2, method: 'thread/name/set', params: { threadId, name } }); }
        else if (m.id === 2) return finish(m.error ? { ok: false, error: JSON.stringify(m.error) } : { ok: true });
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'agenthub', version: '0.2.0' } } });
  });
}

/**
 * `codex queue`: { ok, stdout } once it accepted the text. A failure it reported (an exit status, or no `codex` to
 * start) is { ok: false }; one that ended without an answer (timed out or killed by a signal, after it may have
 * submitted the text) is also `uncertain`.
 */
export async function codexQueue(threadId, text, { timeout = 20_000 } = {}) {
  try {
    const { stdout, stderr } = await execFileP('codex', ['queue', `--thread=${threadId}`, `--message=${text}`], { timeout, maxBuffer: 1 << 20 });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const uncertain = !!(err.killed || err.signal);
    return { ok: false, uncertain, error: (err.stderr || err.stdout || err.message || '').toString().trim() || (uncertain ? `no answer within ${Math.round(timeout / 1000)} s` : 'failed') };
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
export function inlineHooks(agent, hookClient, mailboxScript = null, { managed = false } = {}) {
  const cmd = `"${process.execPath}" "${hookClient}" ${agent}${managed ? " --managed" : ""}`;
  const h = (extra = {}) => ({ type: 'command', command: cmd, ...extra });
  // SubagentStart/SubagentStop record native children under their session, in order (not async); the hub never answers them with a decision or context.
  const events = agent === 'claude'
    ? { SessionStart: h({ timeout: 10 }), UserPromptSubmit: h({ timeout: 10 }), PostToolUse: h({ timeout: 10, async: true }), Stop: h({ timeout: 3600 }), StopFailure: h({ timeout: 5 }), Interrupt: h({ timeout: 3 }), SubagentStart: h({ timeout: 5 }), SubagentStop: h({ timeout: 5 }), SessionEnd: h({ timeout: 5 }) }
    : { SessionStart: h({ timeout: 10 }), UserPromptSubmit: h({ timeout: 10 }), PostToolUse: h({ timeout: 10, async: true }), Stop: h({ timeout: 3600 }), SubagentStart: h({ timeout: 5 }), SubagentStop: h({ timeout: 5 }), Interrupt: h({ timeout: 3 }), SessionEnd: h({ timeout: 3 }) };
  const out = Object.fromEntries(Object.entries(events).map(([ev, hook]) => [ev, [{ hooks: [hook] }]]));
  if (agent === 'claude' && mailboxScript) {
    const mb = { type: 'command', command: `"${process.execPath}" "${mailboxScript}" claude${managed ? " --managed" : ""}`, async: true, asyncRewake: true, timeout: 86400 };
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

const PS = { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] };
/** The parent of every process: ids only, nobody's command line or environment. */
const parentIds = () => new Map(execFileSync('ps', ['-axo', 'pid=,ppid='], PS).trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number)));
/** Whether process `pid` runs below process `ancestor`, as a CLI started from another conversation's shell does. */
export function runsInside(pid, ancestor) {
  let parents;
  try { parents = parentIds(); } catch { return false; }
  const seen = new Set(); // the table is not read in one instant: a pid reused meanwhile must not make a loop
  for (let p = parents.get(pid); p > 1 && !seen.has(p); p = parents.get(p)) { if (p === ancestor) return true; seen.add(p); }
  return false;
}

/** Whether nothing but process 1 is above process `pid`, as with a CLI whose shell has exited, while something still is above process `other`. */
export function leftBehind(pid, other) {
  try { const parents = parentIds(); return parents.get(pid) === 1 && parents.get(other) > 1; } catch { return false; }
}

/** When process `pid` started (ms), or null. `ps` prints its age as [[dd-]hh:]mm:ss, in every locale. */
export function processStartedAt(pid) {
  try {
    const [, days = 0, hours = 0, minutes, seconds] = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(execFileSync('ps', ['-o', 'etime=', '-p', String(pid)], PS).trim());
    return Date.now() - (((+days * 24 + +hours) * 60 + +minutes) * 60 + +seconds) * 1000;
  } catch { return null; }
}

export async function spawnSession({ agent, cwd, prompt, model, effort = null, background, logDir, hookClient = null, mailboxScript = null, hubUrl = null, onExit = null }) {
  if (agent !== 'claude' && agent !== 'codex') throw Object.assign(new Error(`unknown agent ${agent}`), { status: 400 });
  const dir = logDir || path.join(HOME, '.agenthub', 'spawned');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logFile = path.join(dir, `${agent}-${stamp}.log`);
  const out = fs.openSync(logFile, 'a');
  let cmd; let args; let oneShot; let sessionUuid = null;
  if (agent === 'claude') {
    cmd = 'claude';
    const bg = background !== false;
    oneShot = !bg;
    // A one-shot `claude -p` gets its session id up front and managed hooks (like a launched role): its mailbox poller
    // ends at its last Stop instead of holding the exit, and the user-level hooks stand aside for it. A `--bg` session
    // lives on in Claude's dispatcher: its poller keeps waking it.
    if (!bg) sessionUuid = crypto.randomUUID();
    args = bg ? ['--bg', '--', prompt] : ['-p', '--session-id', sessionUuid, '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', '--', prompt];
    if (effort) args.unshift('--effort', effort); // validated by the caller (launch.mjs checkEffort); --bg takes it too
    if (model) args.unshift('--model', model);
    if (hookClient) args.unshift('--settings', JSON.stringify({ hooks: inlineHooks('claude', hookClient, mailboxScript, { managed: !bg }) }));
  } else {
    cmd = 'codex';
    oneShot = true;
    args = ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '-C', cwd];
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${tomlString(effort)}`);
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
  delete env.CLAUDE_CODE_ENTRYPOINT; delete env.CLAUDE_CODE_HOST_SESSION_ID; // the app and window this hub was started in, not the new session's
  delete env.AGENTHUB_LAUNCH_ID; delete env.AGENTHUB_MANAGED_HOOK_SESSION; // not a flow launch; managed only when set below
  if (sessionUuid && hookClient) env.AGENTHUB_MANAGED_HOOK_SESSION = sessionUuid;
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
    return { pid: child.pid, logFile, command: [cmd, ...args].join(' '), hooksInline: !!hookClient, oneShot, started, ...(sessionUuid ? { sessionId: sessionUuid } : {}) };
  } finally { try { fs.closeSync(out); } catch { /* */ } }
}
