/**
 * Review evidence (docs/api.md: Review evidence): workspace baselines and immutable review snapshots.
 *
 * A baseline is recorded for every workspace a role works in, before the run hands that role its first
 * instruction: the commit the run's changes are measured from (`base`: the worktree plan's commit, an explicit
 * ref, or HEAD when the role started; the empty tree on an unborn branch; a hashed file manifest outside Git), and
 * the changes that were already there (`initial`), kept apart so they are never attributed to the run.
 *
 * A snapshot is taken when a step that reviews a workspace is entered (`step.evidence.role`), before the reviewer
 * is prompted: every file that differs from the base — committed since, staged, unstaged, untracked — with its
 * content before and after (content-addressed blobs, server/flows/evidence/blobs.mjs), its patch, and what was left out and why
 * (credentials and runtime files by default, oversized, binary, symlinks, anything beyond the limits). The
 * working tree is read, never changed (no stash, no index update, no commit); a listing taken before and after
 * the content must agree, else the capture is retried and finally reported as failed. Once stored, a snapshot is
 * immutable: a later commit, edit or worktree removal cannot change what the review was given.
 *
 * When the review completes, the workspace is listed again against the same base and compared with the snapshot:
 * a difference that is still present ("Files changed during review") or a workspace that cannot be read ("Could
 * not check for file changes") holds the run for the owner (server/flows/engine.mjs: evidence gate).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { constants } from 'node:fs';
import { BlobStore, sha256 } from './blobs.mjs';
import { canonicalPath, repoIdentity, headOf, resolveCommit, emptyTreeOf, changesSince, workspaceStatus, treeEntries, blobAt, filePatch, untrackedPatch } from '../../integrations/git.mjs';

const envNum = (k, d) => { const v = Number(process.env[`AGENTHUB_${k}`]); return Number.isFinite(v) && v > 0 ? v : d; };
export const LIMITS = {
  fileBytes: envNum('SNAPSHOT_FILE_BYTES', 2_000_000), // one file's content, either side
  totalBytes: envNum('SNAPSHOT_TOTAL_BYTES', 64 << 20), // every blob of one snapshot together
  maxFiles: envNum('SNAPSHOT_MAX_FILES', 2000), // changed files captured per snapshot
  patchBytes: 4 << 20, // one file's patch
  manifestFiles: envNum('BASELINE_MAX_FILES', 5000), // files hashed for a non-Git baseline
  statusEntries: 2000, // pre-existing changes listed on a baseline
  passes: 3, // listings that must agree before a capture is published
};
/** Hub-wide extra exclusions (AGENTHUB_SNAPSHOT_EXCLUDE: comma-separated globs), for artifacts a team's tools leave in every workspace. */
export const CONFIG_EXCLUDES = String(process.env.AGENTHUB_SNAPSHOT_EXCLUDE || '').split(',').map((p) => p.trim()).filter(Boolean);
export const SOURCE_MAX_LINES = 240;
export const SOURCE_MAX_CHARS = 100_000;
export const DIFF_MAX_LINES = 2000;
export const DIFF_ALL_MAX_CHARS = 200_000;

/** What is never captured unless a step says otherwise: credentials, runtime databases and scratch data. */
export const DEFAULT_EXCLUDES = [
  ...['**/.env', '**/.env.*', '**/*.pem', '**/*.key', '**/*.p12', '**/*.pfx', '**/*.jks', '**/*.keystore', '**/id_rsa', '**/id_dsa', '**/id_ecdsa', '**/id_ed25519', '**/.netrc', '**/.npmrc', '**/.pypirc', '**/credentials.json', '**/secrets.json', '**/secrets.yaml', '**/secrets.yml', '**/client.token'].map((pattern) => ({ pattern, reason: 'credential' })),
  ...['**/*.sqlite', '**/*.sqlite3', '**/*.sqlite-*', '**/*.db', '**/*.db-wal', '**/*.db-shm', '**/*.log', '**/.DS_Store', '**/.git/**', '**/.worktrees/**', '**/.agenthub/**', '**/node_modules/**',
    // the agents' own runtime data (transcripts, logs, caches), never a project's source
    '**/.claude/sessions/**', '**/.claude/projects/**', '**/.claude/debug/**', '**/.claude/shell-snapshots/**', '**/.claude/todos/**', '**/.claude/statsig/**', '**/.claude/history.jsonl',
    '**/.codex/sessions/**', '**/.codex/archived_sessions/**', '**/.codex/log/**', '**/.codex/.tmp/**', '**/.codex/memories/**', '**/.codex/skills/.system/**', '**/.codex/installation_id'].map((pattern) => ({ pattern, reason: 'runtime' })),
];
const SKIP_DIRS = new Set(['.git', 'node_modules', '.worktrees', '.agenthub']);
let DEFAULT_RULES = null; // DEFAULT_EXCLUDES compiled once (globToRegExp is defined below)
const STATUS = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'added', T: 'typechange', U: 'unmerged', X: 'unknown', B: 'modified' };

/** A simple glob (`*` within a segment, `**` across segments, `?`) as an anchored regular expression. */
export function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') { if (glob[i + 1] === '*') { i += 1; if (glob[i + 1] === '/') { i += 1; re += '(?:.*/)?'; } else re += '.*'; } else re += '[^/]*'; }
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}
const excludedBy = (p, rules) => rules.find((r) => r.re.test(p)) || null;
DEFAULT_RULES = DEFAULT_EXCLUDES.map((r) => ({ ...r, re: globToRegExp(r.pattern) }));
export const isBinary = (buf) => buf.subarray(0, 8000).includes(0);
const rnd = (n) => crypto.randomBytes(n).toString('hex');
const fail = (status, code, error, extra = {}) => ({ status, body: { code, error, ...extra } });
const short = (sha) => (sha ? String(sha).slice(0, 8) : '?');

/** lstat without following links: { kind: file | symlink | dir | other | missing, size, mtimeNs, ino }. */
function statOf(file) {
  try {
    const st = fs.lstatSync(file, { bigint: true });
    return { kind: st.isFile() ? 'file' : st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : 'other', size: Number(st.size), mtimeNs: String(st.mtimeNs), ino: String(st.ino) };
  } catch { return { kind: 'missing', size: 0, mtimeNs: '0', ino: '0' }; }
}

/** Read a regular file of at most `limit` bytes without following a symlink or blocking on a device; null when it cannot be read as such. */
function readRegular(file, limit) {
  let fd;
  try { fd = fs.openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > limit) return null;
    const buf = Buffer.alloc(limit + 1); let size = 0;
    while (size < buf.length) { const n = fs.readSync(fd, buf, size, buf.length - size, size); if (!n) break; size += n; }
    return size > limit ? null : buf.subarray(0, size);
  } catch { return null; } finally { try { fs.closeSync(fd); } catch { /* closed */ } }
}

/** Added and removed line counts of a unified patch (headers excluded). */
export function patchLines(text) {
  let added = 0, removed = 0, total = 0;
  for (const line of text.split('\n')) {
    total += 1;
    if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
  }
  return { added, removed, total: text.endsWith('\n') ? total - 1 : total };
}

/** Lines `from`..`to` of a text with `context` around them, bounded like the live source reader (docs/api.md: Review source). */
export function excerpt(text, { from = 1, to = from, context = 8 } = {}) {
  const lines = text.split(/\r?\n/); const total = lines.length;
  if (from > total) return { error: fail(416, 'range_outside_file', `Requested line ${from} is beyond the file (${total} lines)`) };
  const start = Math.max(1, from - context), requestedEnd = Math.min(total, to + context);
  const out = []; let chars = 0;
  for (let n = start; n <= requestedEnd && out.length < SOURCE_MAX_LINES && chars < SOURCE_MAX_CHARS; n += 1) {
    const t = lines[n - 1].slice(0, SOURCE_MAX_CHARS - chars); chars += t.length;
    out.push({ n, text: t, hit: n >= from && n <= to });
    if (t.length < lines[n - 1].length) break;
  }
  const end = out.at(-1)?.n || start;
  return { from, to, start, end, total, lines: out, truncated: end < requestedEnd || to > total || (out.at(-1)?.text.length ?? 0) < (lines[end - 1]?.length ?? 0) };
}

const integer = (query, key, fallback, min, max) => {
  const v = query.get(key);
  if (v == null || v === '') return fallback;
  const n = Number(v);
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(n) || n < min || n > max) throw Object.assign(new Error(`Invalid ${key}: expected an integer from ${min} to ${max}`), { status: 400, code: 'invalid_range' });
  return n;
};

export class Snapshots {
  constructor(hub, { home, limits = LIMITS } = {}) {
    this.hub = hub; this.limits = limits; this.home = canonicalPath(home, { native: true }); this.userHome = canonicalPath(os.homedir(), { native: true });
    this.blobs = new BlobStore(path.join(home, 'artifacts', 'blobs'));
    this.chain = Promise.resolve(); // captures run one at a time: bounded concurrent work on the disk and in Git
    this.lastSweep = null;
  }
  get db() { return this.hub.db; }

  // ------------------------------------------------------------------ baselines
  /**
   * The record of the workspace `role` works in (its session's folder, or `cwd`), created with its baseline the
   * first time the run sees it; the role's membership there starts now and its membership elsewhere ends.
   */
  async ensureBaseline(run, role, sid, { cwd = null } = {}) {
    const folder = cwd || this.hub.flows.cwdOfSession(run, sid);
    if (!folder) return null;
    const real = canonicalPath(folder, { native: true });
    run.workspaces ||= {};
    const now = Date.now();
    let ws = Object.values(run.workspaces).find((w) => w.path === real);
    for (const w of Object.values(run.workspaces)) for (const m of w.members) if (m.role === role && m.to == null && (w !== ws || m.sessionId !== sid)) m.to = now;
    if (!ws) {
      const tree = (run.workspace?.trees || []).find((t) => t.state === 'created' && canonicalPath(t.path, { native: true }) === real);
      ws = await this.baselineOf(real, { plan: tree ? { baseCommit: run.workspace.baseCommit, base: run.workspace.base } : null, explicit: !tree && run.evidenceBase?.ref ? run.evidenceBase.ref : null });
      run.workspaces[ws.id] = ws;
      if (ws.base.manifest?.hash) this.db?.addBlobRef(`baseline:${run.id}:${ws.id}`, ws.base.manifest.hash, ws.base.manifest.bytes || 0);
      const what = ws.base.kind === 'commit' ? `base ${short(ws.base.commit)} (${ws.base.ref || 'HEAD'}, ${ws.base.source})` : ws.base.kind === 'empty-tree' ? 'base: the empty tree (unborn branch)' : ws.base.kind === 'file-manifest' ? `base: a manifest of ${ws.base.manifest?.files ?? 0} files (not a Git repository)` : 'base unknown';
      const pre = ws.initial?.dirty ? `; ${ws.initial.dirty} pre-existing change(s) recorded apart` : '';
      this.hub.flows.history(run, { event: 'baseline', role, sessionId: sid, workspace: ws.id, note: ws.error ? `workspace ${real}: ${what}; ${ws.error}` : `workspace ${real}: ${what}${pre}` });
      this.hub.log(`run ${run.id}: baseline of ${real} for the ${role}: ${what}${ws.error ? ` (${ws.error})` : ''}`);
    }
    if (!ws.members.some((m) => m.role === role && m.sessionId === sid && m.to == null)) ws.members.push({ role, sessionId: sid, from: now, to: null });
    return ws;
  }

  /**
   * The exclusion rules for a workspace: the defaults, a step's own, and — when the workspace contains them — the hub's
   * home and the user's home directory (the hub's data and a home full of agent state are never a project's evidence).
   */
  rulesFor(wsPath, extra = []) {
    const rules = [...DEFAULT_EXCLUDES.map((r) => ({ ...r, source: 'default' })), ...CONFIG_EXCLUDES.map((pattern) => ({ pattern, reason: 'config', source: 'config' })), ...extra.filter((p) => typeof p === 'string' && p).map((pattern) => ({ pattern, reason: 'step', source: 'step' }))];
    for (const [dir, source] of [[this.home, 'hub'], [this.userHome, 'home']]) {
      const rel = wsPath && dir ? path.relative(wsPath, dir) : '';
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) rules.push({ pattern: `${rel.split(path.sep).join('/')}/**`, reason: 'runtime', source });
    }
    return rules.map((r) => ({ ...r, re: globToRegExp(r.pattern) }));
  }

  /** The run ended: every membership closes. */
  closeMemberships(run, at = Date.now()) { for (const w of Object.values(run.workspaces || {})) for (const m of w.members) if (m.to == null) m.to = at; }

  /** A workspace record with its baseline, resolved once; a baseline that cannot be established says so (`error`) and is never substituted later. */
  async baselineOf(real, { plan = null, explicit = null } = {}) {
    const now = Date.now();
    const ws = { id: `w${rnd(4)}`, path: real, kind: 'unknown', repo: null, base: { kind: 'unknown', commit: null, ref: null, source: plan ? 'worktree-plan' : explicit ? 'explicit' : 'head-at-start', at: now }, head: null, initial: null, error: null, members: [] };
    let st; try { st = fs.statSync(real); } catch (err) { ws.error = `the workspace folder cannot be read: ${err.message}`; return ws; }
    if (!st.isDirectory()) { ws.error = 'the workspace is not a directory'; return ws; }
    let repo = null;
    try { repo = await repoIdentity(real); } catch (err) { ws.error = `git failed: ${err.message}`; return ws; }
    if (!repo) {
      ws.kind = 'files';
      try {
        const m = this.fileManifest(real, this.rulesFor(real));
        const text = Buffer.from(JSON.stringify(m.files));
        const put = this.blobs.put(text);
        ws.base = { kind: 'file-manifest', commit: null, ref: null, source: 'head-at-start', at: now, manifest: { hash: put.hash, bytes: text.length, files: m.files.length, truncated: m.truncated, unhashed: m.unhashed } };
        ws.initial = { dirty: 0, entries: [], truncated: false, note: 'not a Git repository: no pre-existing change can be told from the folder itself' };
        ws.coverage = m.unhashed ? { unhashed: m.unhashed, note: `${m.unhashed} file(s) over the hashing limits are compared by size and modification time only` } : null;
        if (m.truncated) ws.error = `the folder has more than ${this.limits.manifestFiles} files (or more bytes than the limit); the baseline manifest is incomplete`;
      } catch (err) { ws.error = `the folder could not be listed: ${err.message}`; }
      return ws;
    }
    ws.kind = 'git'; ws.repo = repo;
    try {
      const head = await headOf(real); ws.head = head;
      if (plan) ws.base = { kind: 'commit', commit: plan.baseCommit, ref: plan.base || null, source: 'worktree-plan', at: now };
      else if (explicit) {
        const c = await resolveCommit(real, explicit);
        if (c) ws.base = { kind: 'commit', commit: c, ref: explicit, source: 'explicit', at: now };
        else { ws.base = { kind: 'unknown', commit: null, ref: explicit, source: 'explicit', at: now }; ws.error = `base ${explicit} does not name a commit in ${repo.root}`; }
      } else if (head.commit) ws.base = { kind: 'commit', commit: head.commit, ref: head.branch || 'HEAD', source: 'head-at-start', at: now };
      else ws.base = { kind: 'empty-tree', commit: await emptyTreeOf(real), ref: null, source: 'head-at-start', at: now };
      // Changes already there when the run first saw the workspace, listed apart: they are not the run's work.
      const status = await workspaceStatus(real, repo.prefix);
      const inside = status.entries.filter((e) => !e.outside);
      ws.initial = { dirty: inside.length, entries: inside.slice(0, this.limits.statusEntries).map(({ xy, path: p, oldPath }) => ({ xy, path: p, ...(oldPath ? { oldPath } : {}) })), truncated: status.truncated || inside.length > this.limits.statusEntries };
    } catch (err) { ws.error = `git failed: ${err.message}`; }
    return ws;
  }

  /**
   * Every regular file under `dir` (links not followed, runtime folders skipped) with its size, modification time and
   * hash, bounded: a file over the limits keeps its size and time and says why it was not hashed (`unhashed`), so it is
   * compared by those alone, never taken as unchanged because two hashes are missing.
   */
  fileManifest(dir, rules = DEFAULT_RULES) {
    const files = []; let bytes = 0; let truncated = false; let unhashed = 0;
    const walk = (rel) => {
      if (truncated) return;
      let names = []; try { names = fs.readdirSync(path.join(dir, rel)).sort(); } catch { return; }
      for (const name of names) {
        if (truncated) return;
        const p = rel ? `${rel}/${name}` : name;
        const st = statOf(path.join(dir, p));
        if (st.kind === 'dir') { if (!SKIP_DIRS.has(name)) walk(p); continue; }
        if (st.kind !== 'file') continue;
        if (files.length >= this.limits.manifestFiles) { truncated = true; return; }
        if (excludedBy(p, rules)) { files.push({ path: p, bytes: st.size, mtimeNs: st.mtimeNs, hash: null, excluded: true }); continue; } // credentials and runtime files: listed by size, never read
        let hash = null; let why = null;
        if (st.size > this.limits.fileBytes) why = 'oversized';
        else if (bytes + st.size > this.limits.totalBytes) why = 'limit';
        else { const buf = readRegular(path.join(dir, p), this.limits.fileBytes); if (buf) { hash = sha256(buf); bytes += buf.length; } else why = 'unreadable'; }
        if (why) unhashed += 1;
        files.push({ path: p, bytes: st.size, mtimeNs: st.mtimeNs, hash, ...(why ? { unhashed: why } : {}) });
      }
    };
    walk('');
    return { files, bytes, truncated, unhashed };
  }

  // ------------------------------------------------------------------ capture
  /**
   * Take and store the snapshot of the workspace `role` works in, as evidence for `execution`. Returns the stored row,
   * or null when `wanted()` says the execution is no longer waiting for it (the run was stopped or moved on while the
   * capture ran): nothing is then published, and the blobs written meanwhile are swept with the unreferenced ones.
   */
  async capture(run, { role, sessionId, cwd, execution, exclude = [], wanted = () => true }) {
    if (!this.db) throw new Error('no database: snapshots cannot be stored');
    const ws = await this.ensureBaseline(run, role, sessionId, { cwd });
    if (!ws) throw new Error(`no workspace is known for the ${role}`);
    const rules = this.rulesFor(ws.path, Array.isArray(exclude) ? exclude : []);
    const id = `sn${rnd(6)}`;
    const result = await this.enqueue(() => this.captureWorkspace(ws, { rules }));
    if (!wanted()) { this.hub.log(`run ${run.id}: the snapshot of ${ws.path} for "${execution?.step || '?'}" is discarded: the run moved on while it was taken`); return null; }
    const row = { id, runId: run.id, executionId: execution?.id || null, role, sessionId: sessionId || null, workspaceId: ws.id, path: ws.path, kind: ws.kind, state: result.state, files: result.manifest.files.length, bytes: result.manifest.totals.bytes, manifest: result.manifest, createdAt: Date.now() };
    this.db.tx(() => { this.db.insertSnapshot(row); for (const [hash, bytes] of result.blobs) this.db.addBlobRef(id, hash, bytes); });
    this.hub.log(`run ${run.id}: snapshot ${id} of ${ws.path} for "${execution?.step || '?'}": ${result.state}, ${row.files} file(s), ${row.bytes} bytes${result.manifest.incomplete ? ` (${result.manifest.incomplete.reason})` : ''}`);
    return row;
  }

  enqueue(fn) { const p = this.chain.then(fn, fn); this.chain = p.then(() => {}, () => {}); return p; }

  /** What the workspace holds now as changes from its base, captured: { state, manifest, blobs: Map(hash → bytes) }. Reads only. */
  async captureWorkspace(ws, { rules = [], limits = this.limits } = {}) {
    const t0 = Date.now();
    const manifest = { workspace: { id: ws.id, path: ws.path, kind: ws.kind, repo: ws.repo, baseline: { ...ws.base, manifest: ws.base.manifest || undefined }, error: ws.error || null }, base: { kind: ws.base.kind, commit: ws.base.commit, ref: ws.base.ref, source: ws.base.source }, scope: null, head: null, capturedAt: t0, durationMs: 0,
      files: [], omitted: [], exclusions: rules.map(({ pattern, reason, source }) => ({ pattern, reason, source })), limits: { fileBytes: limits.fileBytes, totalBytes: limits.totalBytes, maxFiles: limits.maxFiles }, totals: { files: 0, captured: 0, bytes: 0, blobs: 0, added: 0, removed: 0 }, incomplete: null, passes: 0 };
    const failed = (reason, detail) => ({ state: 'failed', manifest: { ...manifest, durationMs: Date.now() - t0, incomplete: { reason, detail } }, blobs: new Map() });
    if (ws.kind === 'unknown') return failed('no baseline', ws.error || 'the workspace could not be examined when the run first saw it');
    if (ws.kind === 'files' && !ws.base.manifest?.hash) return failed('no baseline', ws.error || 'no file manifest was recorded for this folder');
    const delay = Number(process.env.AGENTHUB_TEST_SNAPSHOT_DELAY_MS) || 0; // tests only: a capture slow enough to stop or kill the hub during it
    if (delay) await new Promise((r) => setTimeout(r, delay));
    let listing;
    try {
      for (let pass = 1; pass <= limits.passes; pass += 1) {
        manifest.passes = pass;
        listing = await this.listChanges(ws, { rules });
        const blobs = new Map();
        const files = await this.captureEntries(ws, listing, { rules, limits, blobs });
        const again = await this.listChanges(ws, { scopeRef: listing.scopeRef, rules });
        if (listing.fingerprint !== again.fingerprint) continue; // something wrote meanwhile: what was read may mix two states
        manifest.scope = { ref: listing.scopeRef, truncated: listing.truncated };
        manifest.coverage = listing.coverage || null;
        manifest.head = listing.head;
        manifest.files = files;
        manifest.omitted = files.filter((f) => f.omitted).map((f) => ({ path: f.path, reason: f.omitted.reason, detail: f.omitted.detail }));
        let bytes = 0; for (const b of blobs.values()) bytes += b;
        manifest.totals = { files: files.length, captured: files.filter((f) => !f.omitted).length, bytes, blobs: blobs.size, added: files.reduce((n, f) => n + (f.lines?.added || 0), 0), removed: files.reduce((n, f) => n + (f.lines?.removed || 0), 0) };
        manifest.durationMs = Date.now() - t0;
        const limited = files.filter((f) => ['limit', 'oversized'].includes(f.omitted?.reason) || ['limit', 'oversized'].includes(f.before?.omitted) || f.patch?.omitted === 'limit').length;
        const unhashed = listing.coverage?.unhashed || 0;
        manifest.incomplete = ws.base.kind === 'unknown' ? { reason: 'no baseline', detail: `${ws.error || 'the base is unknown'}; the changes are measured from ${short(listing.scopeRef)} as it was at capture` }
          : listing.truncated ? { reason: 'listing truncated', detail: 'Git listed more changes than the hub reads; files past the limit are not captured' }
          : limited || unhashed ? { reason: 'limits', detail: [limited ? `${limited} file(s) have content, base content or a patch left out by the limits (${limits.fileBytes} bytes per file, ${limits.totalBytes} bytes in all, ${limits.maxFiles} files)` : '', unhashed ? `${unhashed} file(s) over the hashing limits are compared by size and modification time only` : ''].filter(Boolean).join('; ') } : null;
        return { state: manifest.incomplete ? 'incomplete' : 'complete', manifest, blobs };
      }
    } catch (err) { return failed('capture failed', err.message); }
    return failed('workspace changed during capture', `the file list or the files' sizes and times changed during each of ${limits.passes} attempts; nothing was captured`);
  }

  /**
   * The changes of a workspace from its base as Git (or the baseline manifest) sees them now, each with the stat
   * of the file on disk. `fingerprint` summarises the listing so two listings around a content read can be compared.
   */
  async listChanges(ws, { scopeRef = null, rules = DEFAULT_RULES } = {}) {
    const mark = (entries) => { for (const e of entries) e.excluded = excludedBy(e.path, rules) || (e.oldPath ? excludedBy(e.oldPath, rules) : null); return entries; };
    const print = (entries, fn) => JSON.stringify(entries.filter((e) => !e.excluded).map(fn));
    if (ws.kind === 'files') {
      const baseline = new Map(JSON.parse(this.blobs.get(ws.base.manifest.hash)?.toString('utf8') || '[]').map((f) => [f.path, f]));
      const now = this.fileManifest(ws.path, rules);
      const current = new Map(now.files.map((f) => [f.path, f]));
      const entries = []; const unhashed = [];
      for (const [p, f] of current) {
        const b = baseline.get(p);
        if (!b) { entries.push(this.entry(ws, p, 'added', { hash: f.hash })); continue; }
        // Two hashes decide; a file not hashed on either side (over the limits) is compared by size and time, and said so.
        const hashed = !!(b.hash && f.hash);
        if (!hashed && !f.excluded && !excludedBy(p, rules)) unhashed.push(p);
        const changed = hashed ? b.hash !== f.hash : (b.bytes !== f.bytes || (b.mtimeNs != null && f.mtimeNs != null && b.mtimeNs !== f.mtimeNs));
        if (changed) entries.push(this.entry(ws, p, 'modified', { hash: f.hash, byMetadata: !hashed }));
      }
      for (const p of baseline.keys()) if (!current.has(p)) entries.push(this.entry(ws, p, 'deleted', {}));
      entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)); mark(entries);
      return { head: null, scopeRef: null, entries, truncated: now.truncated, coverage: unhashed.length ? { unhashed: unhashed.length, paths: unhashed.slice(0, 50) } : null, fingerprint: print(entries, (e) => [e.path, e.status, e.hash, e.stat.size, e.stat.mtimeNs, e.stat.ino]) };
    }
    const head = await headOf(ws.path);
    const ref = scopeRef || ws.base.commit || head.commit || await emptyTreeOf(ws.path);
    const vsBase = await changesSince(ws.path, ref);
    const committed = new Set();
    if (head.commit && head.commit !== ref) for (const e of (await changesSince(ws.path, ref, { head: head.commit })).entries) { committed.add(e.path); if (e.oldPath) committed.add(e.oldPath); }
    const status = await workspaceStatus(ws.path, ws.repo.prefix);
    const flags = new Map();
    for (const e of status.entries) if (!e.outside) flags.set(e.path, { xy: e.xy, staged: e.xy[0] !== ' ' && e.xy[0] !== '?' && e.xy[0] !== '!', unstaged: e.xy[1] !== ' ' && e.xy[0] !== '?', untracked: e.xy === '??', unmerged: /U/.test(e.xy) || e.xy === 'AA' || e.xy === 'DD' });
    const preexisting = new Set((ws.initial?.entries || []).flatMap((e) => [e.path, e.oldPath].filter(Boolean)));
    const seen = new Set(); const entries = [];
    for (const e of vsBase.entries) {
      const f = flags.get(e.path) || {};
      seen.add(e.path); if (e.oldPath) seen.add(e.oldPath);
      entries.push(this.entry(ws, e.path, STATUS[e.status] || 'modified', { oldPath: e.oldPath || null, committed: committed.has(e.path) || (!!e.oldPath && committed.has(e.oldPath)), staged: !!f.staged, unstaged: !!f.unstaged, untracked: false, unmerged: !!f.unmerged, xy: f.xy || null, preexisting: preexisting.has(e.path) || (!!e.oldPath && preexisting.has(e.oldPath)) }));
    }
    for (const e of status.entries) if (!e.outside && e.xy === '??' && !seen.has(e.path)) entries.push(this.entry(ws, e.path, 'added', { untracked: true, xy: '??', preexisting: preexisting.has(e.path) }));
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)); mark(entries);
    return { head, scopeRef: ref, entries, truncated: vsBase.truncated || status.truncated, fingerprint: JSON.stringify([head.commit, print(entries, (e) => [e.path, e.oldPath, e.status, e.xy, e.stat.kind, e.stat.size, e.stat.mtimeNs, e.stat.ino])]) };
  }
  entry(ws, p, status, extra) { return { path: p, oldPath: null, committed: false, staged: false, unstaged: false, untracked: false, unmerged: false, preexisting: false, xy: null, hash: null, ...extra, status, stat: status === 'deleted' ? { kind: 'missing', size: 0, mtimeNs: '0', ino: '0' } : statOf(path.join(ws.path, p)) }; }

  /** Capture the content, the base content and the patch of each listed change into `blobs`; what is left out says why. */
  async captureEntries(ws, listing, { rules, limits, blobs }) {
    const files = []; let total = 0;
    const put = (buf) => { const r = this.blobs.put(buf); if (!blobs.has(r.hash)) { blobs.set(r.hash, buf.length); } return r.hash; };
    const git = ws.kind === 'git';
    const wanted = git && listing.scopeRef ? listing.entries.filter((e) => e.status !== 'added' && !e.untracked).map((e) => ws.repo.prefix + (e.oldPath || e.path)) : [];
    const tree = wanted.length ? await treeEntries(ws.path, listing.scopeRef, wanted) : new Map();
    for (const [i, e] of listing.entries.entries()) {
      const rec = { path: e.path, oldPath: e.oldPath || null, status: e.status, committed: !!e.committed, staged: !!e.staged, unstaged: !!e.unstaged, untracked: !!e.untracked, unmerged: !!e.unmerged, preexisting: !!e.preexisting, binary: false, before: null, after: null, patch: null, lines: null, omitted: null };
      files.push(rec);
      const sized = e.stat.kind === 'file' ? { bytes: e.stat.size, mtimeNs: e.stat.mtimeNs } : null; // what is known of a file that is not read
      if (i >= limits.maxFiles) { rec.omitted = { reason: 'limit', detail: `beyond the ${limits.maxFiles}-file limit` }; rec.after = sized; continue; }
      const rule = e.excluded;
      if (rule) { rec.omitted = { reason: 'excluded', detail: `${rule.reason}: ${rule.pattern}` }; rec.after = sized; continue; }
      // after: the file as it is now
      if (e.status !== 'deleted') {
        const st = e.stat; const file = path.join(ws.path, e.path);
        if (st.kind === 'missing') rec.omitted = { reason: 'missing', detail: 'listed as changed but not found when read' };
        else if (st.kind === 'symlink') { let target = null; try { target = fs.readlinkSync(file); } catch { target = null; } rec.after = { symlink: target }; rec.omitted = { reason: 'symlink', detail: 'a symbolic link: recorded, never followed' }; }
        else if (st.kind !== 'file') rec.omitted = { reason: 'device', detail: 'not a regular file' };
        else if (st.size > limits.fileBytes) { rec.after = sized; rec.omitted = { reason: 'oversized', detail: `${st.size} bytes is over the ${limits.fileBytes}-byte limit${e.byMetadata ? '; changed by size or time since the baseline, content unknown' : ''}` }; }
        else if (total + st.size > limits.totalBytes) { rec.after = sized; rec.omitted = { reason: 'limit', detail: `the ${limits.totalBytes}-byte capture limit was reached` }; }
        else {
          const buf = readRegular(file, limits.fileBytes);
          if (!buf) rec.omitted = { reason: 'unreadable', detail: 'the file could not be read as a regular file' };
          else { rec.after = { hash: sha256(buf), bytes: buf.length, mtimeNs: st.mtimeNs }; if (isBinary(buf)) rec.binary = true; else { put(buf); total += buf.length; } }
        }
      }
      // before: the file at the base
      if (git && e.status !== 'added' && !e.untracked && listing.scopeRef) {
        const repoPath = ws.repo.prefix + (e.oldPath || e.path);
        const te = tree.get(repoPath);
        if (!te) rec.before = null;
        else if (te.type !== 'blob') rec.before = { mode: te.mode, object: te.object, omitted: 'not a file at the base' };
        else if (te.mode === '120000') rec.before = { mode: te.mode, object: te.object, symlink: true };
        else {
          const b = await blobAt(ws.path, listing.scopeRef, repoPath, { limit: limits.fileBytes + 1 });
          if (!b) rec.before = null;
          else if (b.truncated || b.bytes.length > limits.fileBytes) rec.before = { mode: te.mode, object: te.object, bytes: b.bytes.length, omitted: 'oversized' };
          else { rec.before = { hash: sha256(b.bytes), bytes: b.bytes.length, mode: te.mode, object: te.object }; if (isBinary(b.bytes)) rec.binary = true; else if (total + b.bytes.length <= limits.totalBytes) { put(b.bytes); total += b.bytes.length; } else rec.before.omitted = 'limit'; }
        }
      } else if (!git && e.status !== 'added') rec.before = { omitted: 'not captured: a non-Git baseline records hashes only' };
      // patch: Git's own, for text files
      if (git && !rec.omitted && !rec.binary) {
        const p = e.untracked ? await untrackedPatch(ws.path, e.path, { limit: limits.patchBytes }) : await filePatch(ws.path, listing.scopeRef, [e.oldPath, e.path].filter(Boolean), { limit: limits.patchBytes });
        if (p.text) {
          const buf = Buffer.from(p.text); const counts = patchLines(p.text); rec.lines = { added: counts.added, removed: counts.removed };
          if (total + buf.length <= limits.totalBytes) { rec.patch = { hash: put(buf), bytes: buf.length, lines: counts.total, truncated: p.truncated }; total += buf.length; }
          else rec.patch = { omitted: 'limit', bytes: buf.length, lines: counts.total }; // the patch counts against the same budget as the content
        }
      }
    }
    return files;
  }

  // ------------------------------------------------------------------ verification
  /** Compare the workspace now with the snapshot a review execution was given: verified | drift (the paths) | unverifiable (why). */
  async verify(run, x) {
    const at = Date.now();
    const ev = x?.evidence || {};
    const no = (error) => ({ state: 'unverifiable', at, error, changed: [] });
    if (!ev.snapshotId) return no(`no snapshot was captured for this review${ev.error ? `: ${ev.error}` : ''}`);
    const snap = this.db?.snapshot(ev.snapshotId);
    if (!snap) return no(`snapshot ${ev.snapshotId} is not stored on this hub`);
    if (snap.state === 'failed') return no(`the snapshot capture failed: ${snap.manifest.incomplete?.reason || 'unknown reason'}${snap.manifest.incomplete?.detail ? ` (${snap.manifest.incomplete.detail})` : ''}`);
    const ws = run.workspaces?.[snap.workspaceId];
    if (!ws) return no(`the workspace record ${snap.workspaceId} is missing from the run`);
    try { if (!fs.statSync(ws.path).isDirectory()) return no(`the workspace is not a directory any more: ${ws.path}`); } catch { return no(`the workspace is gone: ${ws.path}`); }
    try {
      const rules = (snap.manifest.exclusions || []).map((r) => ({ ...r, re: globToRegExp(r.pattern) }));
      const listing = await this.listChanges(ws, { scopeRef: snap.manifest.scope?.ref || null, rules });
      if (listing.truncated) return no('Git listed more changes than the hub reads; the workspace cannot be compared');
      if (listing.entries.length > 50_000) return no(`too many changed files to compare (${listing.entries.length})`);
      const current = new Map();
      listing.entries.forEach((e, i) => { if (!e.excluded) current.set(e.path, this.fingerprint(ws, e, { read: i < this.limits.maxFiles })); });
      const unreadable = [...current].filter(([, c]) => c.unreadable).map(([p]) => p);
      if (unreadable.length) return no(`${unreadable.length} file(s) could not be read for the comparison: ${unreadable.slice(0, 10).join(', ')}${unreadable.length > 10 ? ', …' : ''}`);
      const was = new Map(snap.manifest.files.filter((f) => f.omitted?.reason !== 'excluded').map((f) => [f.path, { status: f.status, hash: f.after?.hash || null, bytes: f.after?.bytes ?? null, mtimeNs: f.after?.mtimeNs ?? null, symlink: f.after?.symlink ?? null, kind: f.omitted?.reason || null }]));
      // Hashes decide; a file that was not read on either side is compared by size and modification time, both of which must be known and equal: a missing hash or time is never evidence of equality.
      const same = (w, c) => {
        if (w.status !== c.status) return false;
        if (w.status === 'deleted') return true; // gone on both sides: nothing to compare
        if (w.hash && c.hash) return w.hash === c.hash;
        if (w.symlink != null || c.symlink != null) return w.symlink === c.symlink;
        return (w.bytes ?? null) === (c.bytes ?? null) && w.mtimeNs != null && c.mtimeNs != null && w.mtimeNs === c.mtimeNs;
      };
      const changed = [];
      for (const [p, c] of current) { const w = was.get(p); if (!w) changed.push({ path: p, change: 'added' }); else if (!same(w, c)) changed.push({ path: p, change: c.status === 'deleted' && w.status !== 'deleted' ? 'deleted' : 'modified' }); }
      for (const p of was.keys()) if (!current.has(p)) changed.push({ path: p, change: 'reverted' });
      changed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      return { state: changed.length ? 'drift' : 'verified', at, changed, files: current.size, head: listing.head ? { commit: listing.head.commit, moved: listing.head.commit !== snap.manifest.head?.commit } : null };
    } catch (err) { return no(`the workspace could not be compared: ${err.message}`); }
  }

  /** What a changed file is now, for the comparison: its status and hash (size alone for what is never read). */
  fingerprint(ws, e, { read = true } = {}) {
    if (e.status === 'deleted') return { status: 'deleted', hash: null, bytes: null, symlink: null };
    const file = path.join(ws.path, e.path); const st = e.stat;
    if (!read || st.kind !== 'file' || st.size > this.limits.fileBytes) {
      let symlink = null; if (st.kind === 'symlink') { try { symlink = fs.readlinkSync(file); } catch { symlink = null; } }
      return { status: e.status, hash: null, bytes: st.kind === 'file' ? st.size : null, mtimeNs: st.kind === 'file' ? st.mtimeNs : null, symlink };
    }
    if (e.hash) return { status: e.status, hash: e.hash, bytes: st.size, mtimeNs: st.mtimeNs, symlink: null };
    const buf = readRegular(file, this.limits.fileBytes);
    // A regular file within the limits that cannot be read now (permissions, replaced meanwhile) fails the comparison; it is never compared by size instead.
    return buf ? { status: e.status, hash: sha256(buf), bytes: buf.length, mtimeNs: st.mtimeNs, symlink: null } : { status: e.status, hash: null, bytes: st.size, mtimeNs: st.mtimeNs, symlink: null, unreadable: true };
  }

  // ------------------------------------------------------------------ reads
  meta(id) { return this.db?.snapshotMeta(id) || null; }
  list(runId) { return this.db?.snapshots(runId) || []; }
  /** The snapshot with a page of its files (sorted by path; `after` continues after a path). */
  get(id, { after = null, limit = 200 } = {}) {
    const s = this.db?.snapshot(id); if (!s) return null;
    const { manifest, ...meta } = s;
    const { files, ...rest } = manifest;
    const lim = Math.max(1, Math.min(2000, Number(limit) || 200));
    let start = 0;
    if (after != null && after !== '') { const i = files.findIndex((f) => f.path === String(after)); if (i < 0) throw Object.assign(new Error(`no file ${JSON.stringify(after)} in snapshot ${id}`), { status: 400, code: 'unknown_path' }); start = i + 1; }
    const page = files.slice(start, start + lim);
    const hasMore = start + lim < files.length;
    return { ...meta, ...rest, files: page, total: files.length, hasMore, next: hasMore ? page.at(-1).path : null };
  }
  fileOf(s, p) {
    if (typeof p !== 'string' || !p || p.includes('\0') || path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) throw Object.assign(new Error('Path must be relative to the workspace, without traversal'), { status: 400, code: 'invalid_path' });
    return s.manifest.files.find((f) => f.path === p || (f.oldPath && f.oldPath === p)) || null;
  }
  /** Lines of a file at the snapshot (`side`: after = as reviewed, before = at the base), bounded like the live reader. */
  source(id, query) {
    const s = this.db?.snapshot(id); if (!s) return fail(404, 'unknown_snapshot', `unknown snapshot ${id}`);
    try {
      const p = query.get('path'); const f = this.fileOf(s, p);
      const side = query.get('side') || 'after';
      if (!['after', 'before'].includes(side)) return fail(400, 'invalid_side', 'side must be after or before');
      const head = { snapshotId: s.id, runId: s.runId, path: p, side, workspace: s.path, base: s.manifest.base, head: s.manifest.head };
      if (!f) return fail(404, 'not_in_snapshot', `${p} is not a changed file of snapshot ${id}`, head);
      const part = side === 'after' ? f.after : f.before;
      if (f.omitted && side === 'after') return fail(422, 'omitted', `${p} was not captured: ${f.omitted.reason} (${f.omitted.detail})`, { ...head, omitted: f.omitted });
      if (!part) return fail(404, 'no_content', side === 'after' ? `${p} was deleted: it has no content after the change` : `${p} did not exist at the base`, head);
      if (part.omitted) return fail(422, 'omitted', `${p} was not captured on the ${side} side: ${part.omitted}`, { ...head, omitted: { reason: part.omitted } });
      if (part.symlink !== undefined) return fail(422, 'omitted', `${p} is a symbolic link`, { ...head, symlink: part.symlink });
      if (f.binary) return fail(415, 'binary_file', 'Binary file: no text excerpt', head);
      if (!part.hash) return fail(422, 'omitted', `${p} has no stored content on the ${side} side`, head);
      const buf = this.blobs.get(part.hash);
      if (!buf) return fail(410, 'blob_missing', `the stored content of ${p} is missing from the blob store (${part.hash.slice(0, 12)})`, head);
      const from = integer(query, 'from', 1, 1, Number.MAX_SAFE_INTEGER), to = integer(query, 'to', from, from, Number.MAX_SAFE_INTEGER), context = integer(query, 'context', 8, 0, 60);
      const ex = excerpt(buf.toString('utf8'), { from, to, context });
      if (ex.error) return { status: ex.error.status, body: { ...head, ...ex.error.body } };
      return { status: 200, body: { ...head, bytes: part.bytes, hash: part.hash, ...ex } };
    } catch (err) { return fail(err.status || 500, err.code || 'snapshot_error', err.message); }
  }
  /** The stored patch of one file (paged by line), or every patch of the snapshot together (bounded). */
  diff(id, query) {
    const s = this.db?.snapshot(id); if (!s) return fail(404, 'unknown_snapshot', `unknown snapshot ${id}`);
    try {
      const head = { snapshotId: s.id, runId: s.runId, workspace: s.path, base: s.manifest.base, head: s.manifest.head, state: s.state };
      if (query.has('path')) {
        const p = query.get('path'); const f = this.fileOf(s, p);
        if (!f) return fail(404, 'not_in_snapshot', `${p} is not a changed file of snapshot ${id}`, { ...head, path: p });
        if (f.omitted) return fail(422, 'omitted', `${p} was not captured: ${f.omitted.reason} (${f.omitted.detail})`, { ...head, path: p, omitted: f.omitted });
        if (f.binary) return fail(415, 'binary_file', 'Binary file: no patch', { ...head, path: p });
        if (f.patch?.omitted) return fail(422, 'omitted', `the patch of ${p} was not stored: ${f.patch.omitted} (${f.patch.bytes} bytes)`, { ...head, path: p, omitted: { reason: f.patch.omitted } });
        if (!f.patch) return { status: 200, body: { ...head, path: f.path, oldPath: f.oldPath, status: f.status, lines: [], total: 0, from: 1, hasMore: false, note: 'no patch was recorded for this file' } };
        const buf = this.blobs.get(f.patch.hash);
        if (!buf) return fail(410, 'blob_missing', `the stored patch of ${p} is missing from the blob store`, { ...head, path: p });
        const all = buf.toString('utf8').replace(/\n$/, '').split('\n');
        const from = integer(query, 'from', 1, 1, Number.MAX_SAFE_INTEGER), limit = integer(query, 'limit', 500, 1, DIFF_MAX_LINES);
        if (from > all.length) return fail(416, 'range_outside_file', `Requested line ${from} is beyond the patch (${all.length} lines)`, { ...head, path: p });
        const page = all.slice(from - 1, from - 1 + limit);
        return { status: 200, body: { ...head, path: f.path, oldPath: f.oldPath, status: f.status, counts: f.lines, truncatedPatch: !!f.patch.truncated, from, total: all.length, lines: page.map((text, i) => ({ n: from + i, text })), hasMore: from - 1 + limit < all.length } };
      }
      let text = ''; let truncated = false; const files = [];
      for (const f of s.manifest.files) {
        files.push({ path: f.path, oldPath: f.oldPath, status: f.status, binary: f.binary, omitted: f.omitted ? f.omitted.reason : null, lines: f.lines, committed: f.committed, staged: f.staged, unstaged: f.unstaged, untracked: f.untracked, preexisting: !!f.preexisting });
        if (!f.patch || truncated) continue;
        const buf = this.blobs.get(f.patch.hash); if (!buf) continue;
        const t = buf.toString('utf8');
        if (text.length + t.length > DIFF_ALL_MAX_CHARS) { text += t.slice(0, DIFF_ALL_MAX_CHARS - text.length); truncated = true; } else text += t;
      }
      return { status: 200, body: { ...head, diff: text, truncated, files, totals: s.manifest.totals, incomplete: s.manifest.incomplete } };
    } catch (err) { return fail(err.status || 500, err.code || 'snapshot_error', err.message); }
  }

  // ------------------------------------------------------------------ maintenance
  /** Remove blobs nothing references any more (after a grace period) and temporary files; remember the usage. */
  sweep({ graceMs = 24 * 3600_000 } = {}) {
    try {
      const referenced = this.db?.referencedBlobs?.() || new Set();
      const removed = this.blobs.sweep({ referenced: (h) => referenced.has(h), graceMs });
      this.lastSweep = { at: Date.now(), removed, usage: this.blobs.usage() };
      if (removed.blobs || removed.tmp) this.hub.log(`evidence blobs: removed ${removed.blobs} unreferenced blob(s) (${removed.bytes} bytes) and ${removed.tmp} temporary file(s)`);
    } catch (err) { this.hub.log(`evidence blobs: sweep failed: ${err.message}`); }
    return this.lastSweep;
  }
  status() { return { dir: this.blobs.dir, limits: { fileBytes: this.limits.fileBytes, totalBytes: this.limits.totalBytes, maxFiles: this.limits.maxFiles }, usage: this.lastSweep?.usage || null, sweptAt: this.lastSweep?.at || null }; }
}
