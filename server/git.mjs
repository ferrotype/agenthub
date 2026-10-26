/**
 * Git awareness: repos, worktrees, status, PRs; and control: create/remove worktrees.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';

const execFileP = promisify(execFile);
// GIT_OPTIONAL_LOCKS=0: status/log must never take index.lock from under an agent's own git commands.
const git = (args, cwd, timeout = 8000) => execFileP('git', args, { cwd, timeout, maxBuffer: 4 << 20, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).then((r) => r.stdout);

let ghAvailable = null;
async function hasGh() {
  if (ghAvailable !== null) return ghAvailable;
  try { await execFileP('gh', ['--version'], { timeout: 4000 }); ghAvailable = true; } catch { ghAvailable = false; }
  return ghAvailable;
}

export async function listWorktrees(root) {
  const out = await git(['worktree', 'list', '--porcelain'], root);
  const trees = [];
  let cur = null;
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9), branch: null, head: null, bare: false, detached: false }; trees.push(cur); }
    else if (!cur) continue;
    else if (line.startsWith('HEAD ')) cur.head = line.slice(5, 12);
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '');
    else if (line === 'bare') cur.bare = true;
    else if (line === 'detached') cur.detached = true;
  }
  return trees;
}

export async function worktreeStatus(cwd) {
  try {
    const out = await git(['status', '--porcelain=v1', '-b'], cwd);
    const lines = out.split('\n').filter(Boolean);
    const head = lines.shift() || '';
    const m = head.match(/\[ahead (\d+)(?:, behind (\d+))?\]|\[behind (\d+)\]/);
    return { dirty: lines.length, ahead: m ? Number(m[1] || 0) : 0, behind: m ? Number(m[2] || m[3] || 0) : 0, upstream: /\.\.\./.test(head) };
  } catch { return { dirty: null, ahead: 0, behind: 0, upstream: false }; } // null = unknown (git failed), never "clean"
}

export async function recentCommits(cwd, n = 8) {
  try {
    const out = await git(['log', `-n${n}`, '--format=%h%x1f%s%x1f%cr%x1f%an'], cwd);
    return out.split('\n').filter(Boolean).map((l) => { const [hash, subject, when, author] = l.split('\x1f'); return { hash, subject, when, author }; });
  } catch { return []; }
}

export async function defaultBranch(root) {
  try { const ref = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], root); return ref.trim().replace(/^origin\//, ''); } catch { /* no remote HEAD */ }
  for (const b of ['main', 'master']) { try { await git(['rev-parse', '--verify', '--quiet', `refs/heads/${b}`], root); return b; } catch { /* next */ } }
  return null;
}

const prCache = new Map(); // `${cwd}` -> { at, value }
export async function prInfo(cwd) {
  const hit = prCache.get(cwd);
  if (hit && Date.now() - hit.at < 60_000) return hit.value;
  let value = null;
  if (await hasGh()) {
    try {
      const { stdout } = await execFileP('gh', ['pr', 'view', '--json', 'number,title,url,state,reviewDecision,headRefName,isDraft'], { cwd, timeout: 10_000 });
      const d = JSON.parse(stdout);
      value = { number: d.number, title: d.title, url: d.url, state: d.state, reviewDecision: d.reviewDecision || null, branch: d.headRefName, draft: !!d.isDraft };
    } catch { value = null; }
  }
  prCache.set(cwd, { at: Date.now(), value });
  return value;
}

/** Best-effort test command for a checkout (used as the default for flow checks and shown per repo). */
export function detectTestCommand(cwd) {
  try {
    if (!cwd || !fs.existsSync(cwd)) return null;
    const has = (f) => fs.existsSync(path.join(cwd, f));
    if (has('package.json')) {
      const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
      const t = pkg.scripts?.test;
      if (t && !/no test specified/.test(t)) return has('pnpm-lock.yaml') ? 'pnpm test' : has('yarn.lock') ? 'yarn test' : has('bun.lockb') || has('bun.lock') ? 'bun run test' : 'npm test';
    }
    if (has('Cargo.toml')) return 'cargo test';
    if (has('go.mod')) return 'go test ./...';
    if (has('pytest.ini') || has('pyproject.toml') || has('setup.cfg') || has('tests') && has('requirements.txt')) return 'pytest -q';
    if (has('mix.exs')) return 'mix test';
    if (has('Gemfile') && (has('spec') || has('test'))) return has('spec') ? 'bundle exec rspec' : 'bundle exec rake test';
    if (has('Makefile') && /^test:/m.test(fs.readFileSync(path.join(cwd, 'Makefile'), 'utf8'))) return 'make test';
  } catch { /* ignore */ }
  return null;
}

export async function repoRootOf(cwd) {
  try { return (await git(['rev-parse', '--show-toplevel'], cwd)).trim(); } catch { return null; }
}

/** Main worktree root for any path inside a repo (worktrees share the main .git). */
export async function mainRootOf(cwd) {
  try {
    const common = (await git(['rev-parse', '--git-common-dir'], cwd)).trim();
    const abs = path.isAbsolute(common) ? common : path.join(cwd, common);
    return path.dirname(abs.replace(/\/\.git$/, '/.git')) === abs ? abs : path.dirname(abs);
  } catch { return null; }
}

export function worktreeFor(trees, cwd) {
  let best = null;
  for (const t of trees) if (cwd === t.path || cwd.startsWith(`${t.path}/`)) if (!best || t.path.length > best.path.length) best = t;
  return best;
}

/** Full Repo object (see docs/api.md). `sessions` = all hub sessions, used to place agents in worktrees. */
export async function repoInfo(root, sessions = []) {
  const trees = await listWorktrees(root);
  const mainPath = trees[0]?.path || root;
  const worktrees = await Promise.all(trees.map(async (t) => {
    const st = t.bare ? { dirty: 0, ahead: 0, behind: 0 } : await worktreeStatus(t.path);
    return { ...t, isMain: t.path === mainPath, ...st, sessions: [] };
  }));
  for (const s of sessions) {
    if (!s.cwd || s.status === 'ended') continue;
    const t = worktreeFor(worktrees, s.cwd);
    if (t) t.sessions.push(s.id);
  }
  const active = worktrees.filter((w) => w.sessions.length);
  const prs = (await Promise.all(active.map((w) => prInfo(w.path)))).filter(Boolean);
  const pr = prs[0] || (active.length ? null : await prInfo(mainPath));
  return {
    root: mainPath, name: path.basename(mainPath), defaultBranch: await defaultBranch(mainPath),
    worktrees, pr, prs, recentCommits: await recentCommits(active[0]?.path || mainPath), testCommand: detectTestCommand(active[0]?.path || mainPath), refreshedAt: Date.now(),
  };
}

export async function createWorktree(root, { branch, base, path: wtPath }) {
  if (!branch || !/^[\w./-]+$/.test(branch)) throw new Error('branch name required (letters, digits, / . _ -)');
  const safe = branch.replace(/[^\w.-]+/g, '-');
  const target = wtPath ? path.resolve(wtPath) : path.join(root, '.worktrees', safe);
  if (fs.existsSync(target)) throw new Error(`path exists: ${target}`);
  try { // keep .worktrees out of git status
    const exclude = path.join(root, '.git', 'info', 'exclude');
    if (fs.existsSync(path.dirname(exclude)) && !(fs.existsSync(exclude) && fs.readFileSync(exclude, 'utf8').includes('.worktrees'))) fs.appendFileSync(exclude, '\n.worktrees/\n');
  } catch { /* best effort */ }
  let exists = true;
  try { await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], root); } catch { exists = false; }
  if (exists) await git(['worktree', 'add', target, branch], root, 30_000);
  else await git(['worktree', 'add', '-b', branch, target, base || 'HEAD'], root, 30_000);
  return { path: target, branch, created: !exists };
}

export async function removeWorktree(root, wtPath, force = false) {
  const args = ['worktree', 'remove']; if (force) args.push('--force'); args.push(wtPath);
  await git(args, root, 30_000);
  return { ok: true };
}

// ---------------------------------------------------------------- run workspaces (worktrees owned by a run)
export const WORKSPACE_MODES = ['folder', 'shared-worktree', 'role-worktrees'];
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
/** Default branch name of a run's worktree: codex/<flow>-<suffix>; per-role trees append -<role>. */
export const runBranchName = (flowId, suffix) => `codex/${slug(flowId) || 'run'}-${slug(suffix) || 'x'}`;
const worktreePath = (mainRoot, branch) => path.join(mainRoot, '.worktrees', branch.replace(/[^\w.-]+/g, '-'));

async function validBranchName(name, cwd) {
  if (!name || name.startsWith('-') || !/^[\w./-]+$/.test(name) || name.length > 120) return false;
  try { await git(['check-ref-format', '--branch', name], cwd); return true; } catch { return false; }
}

/**
 * Resolve where a run's fresh roles will work, without changing anything: the repository (main
 * checkout), the base commit and, per tree, its branch and path. Every problem is reported in
 * `errors` (nothing is created by planning). `roles` = the fresh roles; existing sessions keep
 * their own folders and are never placed in a tree.
 *   shared-worktree:  one new tree for every fresh role (they see each other's uncommitted changes)
 *   role-worktrees:   one new tree per fresh role (isolated; changes reach the other role only once committed)
 */
export async function planWorkspace(opts) {
  // No branch and no suffix: a fresh random suffix (retried when taken), so runs that rely on the
  // defaults never collide with a kept tree. The plan returns the suffix; pass it back to repeat the preview.
  if ((typeof opts.branch === 'string' && opts.branch.trim()) || (typeof opts.suffix === 'string' && opts.suffix.trim())) return planOnce(opts);
  let plan;
  for (let i = 0; i < 6; i += 1) {
    plan = await planOnce({ ...opts, suffix: crypto.randomBytes(3).toString('hex') });
    if (!plan.trees?.some((t) => t.problems.some((p) => /already exists/.test(p)))) break;
  }
  return plan;
}

async function planOnce({ mode, root, base, branch, roles = [], flowId = 'run', suffix = '', baseCommit: expected = null }) {
  const errors = [];
  if (!WORKSPACE_MODES.includes(mode)) return { mode, errors: [`workspace mode must be one of ${WORKSPACE_MODES.join(', ')}`], trees: [] };
  if (mode === 'folder') return { mode, errors, trees: [] };
  if (!roles.length) return { mode, errors: ['no fresh role would use the new worktree; pick a fresh session for at least one role'], trees: [] };
  const given = typeof root === 'string' ? root.trim().replace(/^~(?=\/|$)/, process.env.HOME || '') : '';
  if (!given || !path.isAbsolute(given)) return { mode, errors: ['repository must be an absolute path'], trees: [] };
  if (!fs.existsSync(given)) return { mode, errors: [`repository folder does not exist: ${given}`], trees: [] };
  const found = await mainRootOf(given);
  if (!found) return { mode, errors: [`${given} is not inside a git repository`], trees: [] };
  const mainRoot = canonicalPath(found); // /tmp/x and /private/tmp/x are one repository; git reports the real path
  const baseRef = (typeof base === 'string' && base.trim()) || (await defaultBranch(mainRoot)) || 'HEAD';
  let baseCommit = null;
  if (!/^[\w./@^~-]+$/.test(baseRef) || baseRef.startsWith('-')) errors.push(`base ${baseRef} is not a valid ref`);
  else { try { baseCommit = (await git(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], mainRoot)).trim(); } catch { errors.push(`base ${baseRef} does not name a commit in ${mainRoot}`); } }
  // The commit a preview showed: the trees must start there, so a base that moved since is refused.
  if (expected != null && expected !== '') {
    if (typeof expected !== 'string' || !/^[0-9a-f]{7,40}$/i.test(expected)) errors.push('baseCommit must be a commit id (7–40 hex digits)');
    else if (baseCommit && !baseCommit.toLowerCase().startsWith(expected.toLowerCase())) errors.push(`base ${baseRef} moved since the preview (${expected.slice(0, 8)} → ${baseCommit.slice(0, 8)}); check the new preview and start again`);
  }
  const stem = (typeof branch === 'string' && branch.trim()) || runBranchName(flowId, suffix);
  const wanted = mode === 'shared-worktree' ? [{ roles: [...roles], branch: stem }] : roles.map((r) => ({ roles: [r], branch: `${stem}-${slug(r) || 'role'}` }));
  const trees = [];
  for (const t of wanted) {
    const tree = { ...t, path: worktreePath(mainRoot, t.branch), problems: [] };
    if (!(await validBranchName(t.branch, mainRoot))) tree.problems.push(`branch ${t.branch} is not a valid branch name`);
    else {
      let exists = true; try { await git(['rev-parse', '--verify', '--quiet', `refs/heads/${t.branch}`], mainRoot); } catch { exists = false; }
      if (exists) tree.problems.push(`branch ${t.branch} already exists (a run creates new branches; pick another name)`);
    }
    if (fs.existsSync(tree.path)) tree.problems.push(`${tree.path} already exists`);
    if (trees.some((x) => x.path === tree.path)) tree.problems.push(`two roles would share ${tree.path}`);
    trees.push(tree);
    for (const p of tree.problems) errors.push(p);
  }
  return { mode, root: mainRoot, repoName: path.basename(mainRoot), base: baseRef, baseCommit, branch: stem, suffix: (typeof branch === 'string' && branch.trim()) ? null : suffix, trees, errors };
}

/**
 * What a tree left behind, checked against git and the disk (not assumed from the last step):
 * { branch, path, registered } — the branch exists, the folder exists, git lists it as a worktree.
 */
export function inspectTreeSync(root, t) {
  const run = (args) => { try { return execFileSync('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 8000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).toString(); } catch { return null; } };
  const branch = run(['rev-parse', '--verify', '--quiet', `refs/heads/${t.branch}`]) != null;
  const list = run(['worktree', 'list', '--porcelain']) || '';
  // Compare canonical paths: git lists real paths (/private/tmp/…) while a plan may hold a symlinked one (/tmp/…).
  const want = canonicalPath(t.path);
  const registered = list.split('\n').some((l) => l.startsWith('worktree ') && canonicalPath(l.slice(9)) === want);
  return { branch, path: fs.existsSync(t.path), registered };
}

const PROVENANCE_MAX_PATHS = 5000; // changed and untracked files hashed per capture; beyond that the tree is reported unknown, not clean

/** The entries of `git status --porcelain=v1 -z`: [{ code, path }], a rename's old path consumed with its entry. */
function parseStatusZ(text) {
  const tokens = text.split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t) continue;
    const code = t.slice(0, 2); const p = t.slice(3);
    if (code[0] === 'R' || code[0] === 'C') i += 1; // the original path follows as its own token
    entries.push({ code, path: p });
  }
  return entries;
}

/**
 * What a command check ran against, read without changing anything: the HEAD commit, how many
 * entries `git status` lists, and a fingerprint of the whole working tree (the repository the
 * folder belongs to, from a subdirectory too) sensitive to content — HEAD, the status entries,
 * the index (every tracked file's staged blob), the blob hash of each changed or untracked file
 * as it is on disk and the target of each changed or untracked symlink — so two captures around
 * a command tell whether anything changed while it ran, including an edit that keeps a file's
 * line count or repoints a link. Outside a Git repository every field is null; inside one, a
 * read that fails, times out or overflows, or a changed entry whose content cannot be captured
 * (a submodule, a device, a FIFO), leaves `fingerprint` and `dirty` null (unknown), never an
 * empty "clean" capture.
 */
export function workspaceProvenanceSync(cwd) {
  const gitIn = (dir, args, input) => { try { return execFileSync('git', args, { cwd: dir, input, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'ignore'], timeout: 8000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).toString(); } catch { return null; } };
  const inside = gitIn(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (!inside || inside.trim() !== 'true') return { commit: null, fingerprint: null, dirty: null };
  // Status paths are relative to the repository root: every read and lookup below happens there.
  const root = (gitIn(cwd, ['rev-parse', '--show-toplevel']) || '').trim();
  if (!root) return { commit: null, fingerprint: null, dirty: null };
  const git = (args, input) => gitIn(root, args, input);
  const commit = (git(['rev-parse', '--verify', '--quiet', 'HEAD']) || '').trim() || null; // null in an unborn repository
  const unknown = { commit, fingerprint: null, dirty: null };
  const status = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (status == null) return unknown;
  const entries = parseStatusZ(status);
  const index = git(['ls-files', '-s', '-z']);
  if (index == null) return unknown;
  const files = []; const links = [];
  for (const e of entries) {
    let st;
    try { st = fs.lstatSync(path.join(root, e.path)); } catch { continue; } // deleted: the status entry records that
    if (st.isFile()) files.push(e.path);
    else if (st.isSymbolicLink()) { try { links.push(`${e.path}\0${fs.readlinkSync(path.join(root, e.path))}`); } catch { return unknown; } }
    else return unknown; // a submodule, device or FIFO: its content cannot be captured here
  }
  if (files.length > PROVENANCE_MAX_PATHS || files.some((p) => p.includes('\n'))) return unknown;
  const blobs = files.length ? git(['hash-object', '--stdin-paths'], `${files.join('\n')}\n`) : '';
  if (blobs == null) return unknown;
  const fingerprint = crypto.createHash('sha256').update([commit || '', status, index, blobs, links.join('\0')].join('\0')).digest('hex').slice(0, 16);
  return { commit, fingerprint, dirty: entries.length };
}

/**
 * The real path of `p`, following symlinks; for a path that does not exist (yet, or any more), its
 * nearest existing ancestor is resolved and the rest appended, so planned and removed trees compare too.
 */
export function canonicalPath(p) {
  const abs = path.resolve(String(p || ''));
  let head = abs; const rest = [];
  for (;;) {
    try { return path.join(fs.realpathSync(head), ...rest); } catch { /* not there: try its parent */ }
    const parent = path.dirname(head);
    if (parent === head) return abs;
    rest.unshift(path.basename(head)); head = parent;
  }
}
const leftSomething = (r) => !!(r && (r.branch || r.path || r.registered));

/**
 * Create the planned trees in order (new branch at the planned base commit), checking `cancelled()`
 * before each and calling `onProgress()` after each so the caller can persist it. Stops at the first
 * failure or cancellation. Nothing is ever removed: each tree ends as created | failed (with
 * `residue`: what git and the disk still hold) | not-created (never attempted).
 * Returns { created: [path…], failed: { path, error, residue } | null, cancelled }.
 */
export async function createPlannedWorktrees(plan, { cancelled = () => false, onProgress = () => {} } = {}) {
  const created = [];
  try { // keep .worktrees out of git status
    const exclude = path.join(plan.root, '.git', 'info', 'exclude');
    if (fs.existsSync(path.dirname(exclude)) && !(fs.existsSync(exclude) && fs.readFileSync(exclude, 'utf8').includes('.worktrees'))) fs.appendFileSync(exclude, '\n.worktrees/\n');
  } catch { /* best effort */ }
  const skipRest = (i) => { for (const rest of plan.trees.slice(i)) if (!rest.state || rest.state === 'planned') rest.state = 'not-created'; };
  for (let i = 0; i < plan.trees.length; i += 1) {
    const t = plan.trees[i];
    if (cancelled()) { skipRest(i); onProgress(); return { created, failed: null, cancelled: true }; }
    try {
      if (fs.existsSync(t.path)) throw new Error(`${t.path} already exists`);
      await git(['worktree', 'add', '-b', t.branch, t.path, plan.baseCommit || plan.base], plan.root, 60_000);
      t.state = 'created'; t.createdAt = Date.now(); created.push(t.path);
      onProgress();
    } catch (err) {
      t.state = 'failed'; t.error = String(err.stderr || err.message || err).trim().split('\n').slice(-3).join(' ').slice(0, 400);
      t.residue = inspectTreeSync(plan.root, t); // e.g. a failing post-checkout hook leaves the tree and its branch registered
      skipRest(i + 1);
      onProgress();
      return { created, failed: { path: t.path, error: t.error, residue: t.residue }, cancelled: false };
    }
  }
  return { created, failed: null, cancelled: false };
}

/** Trees of a run that hold something on disk or in git (created, or failed with residue), as text. */
export function retainedTrees(W) {
  return (W?.trees || []).filter((t) => t.state === 'created' || leftSomething(t.residue)).map((t) => {
    if (t.state === 'created') return `${t.path} (${t.branch})`;
    const r = t.residue; const parts = [r.registered ? 'registered worktree' : r.path ? 'folder' : null, r.branch ? `branch ${t.branch}` : null].filter(Boolean);
    return `${t.path}: ${parts.join(' and ')} left by the failed creation`;
  });
}

/** Bounded Git output for the review workspace. */
// Consume bounded output directly: a large diff must not become an empty success.
function boundedGit(args, cwd, limit) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = []; let size = 0, truncated = false, stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 30_000);
    child.stdout.on('data', (chunk) => {
      const remaining = limit - size;
      if (remaining > 0) { chunks.push(chunk.subarray(0, remaining)); size += Math.min(remaining, chunk.length); }
      if (chunk.length > remaining) { truncated = true; child.kill(); }
    });
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(0, 4000); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error('Git timed out while reading the working tree'));
      if (code !== 0 && !truncated) return reject(new Error(stderr.trim() || `Git exited with ${code}`));
      const decoder = new StringDecoder('utf8');
      const text = decoder.write(Buffer.concat(chunks)) + (truncated ? '' : decoder.end());
      resolve({ text, truncated });
    });
  });
}

export async function workingTreeInfo(cwd) {
  let branch;
  try { branch = (await git(['rev-parse', '--is-inside-work-tree'], cwd)).trim(); }
  catch (err) {
    if (/not a git repository/i.test(err.stderr || '')) return { repo: false, branch: null };
    throw err;
  }
  if (branch !== 'true') throw new Error('The workspace is not a Git working tree');
  branch = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd).catch(async () => git(['symbolic-ref', '--short', 'HEAD'], cwd))).trim();
  return { repo: true, branch };
}

export async function workingDiff(cwd, { file = null } = {}) {
  const info = await workingTreeInfo(cwd);
  if (!info.repo) return { cwd, ...info, diff: '', stat: '', files: [], untracked: [], truncated: false };
  let head = true;
  try { await git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd); } catch { head = false; }
  // --relative + pathspec keeps subdirectory workspaces scoped, including rename sources.
  const common = ['--no-ext-diff', '--no-textconv', '--no-renames', '--relative', '--no-color'];
  const diffArgs = head ? ['HEAD'] : ['--cached'];
  const scope = file ? `:(literal)${file}` : '.';
  const read = (extra, limit, rev = diffArgs) => boundedGit(['diff', ...common, ...extra, ...rev, '--', scope], cwd, limit);
  const [patch, stat, names, others, unstaged, unstagedNames] = await Promise.all([
    read([], 200_000), read(['--stat'], 20_000), read(['--name-only', '-z'], 64_000),
    boundedGit(['ls-files', '--others', '--exclude-standard', '-z', '--', scope], cwd, 64_000),
    head ? null : read([], 200_000, []),
    head ? null : read(['--name-only', '-z'], 64_000, []),
  ]);
  // A truncated NUL list drops its incomplete last entry; never invent a filename.
  const list = (r) => r.text.split('\0').slice(0, -1);
  // Unborn indexes can contain intent-to-add entries absent from --cached. Merge both lists,
  // deduplicate files changed in both, and keep the same byte budget for the returned union.
  const files = []; let fileBytes = 0;
  let filesTruncated = names.truncated || !!unstagedNames?.truncated;
  for (const name of new Set([...list(names), ...(unstagedNames ? list(unstagedNames) : [])])) {
    const bytes = Buffer.byteLength(name) + 1;
    if (fileBytes + bytes > 64_000) { filesTruncated = true; break; }
    files.push(name); fileBytes += bytes;
  }
  const combined = Buffer.from(patch.text + (unstaged?.text || ''));
  const diff = new StringDecoder('utf8').write(combined.subarray(0, 200_000));
  return { cwd, ...info, base: head ? 'HEAD' : 'unborn', coverage: 'staged+unstaged; untracked listed separately; ignored excluded',
    diff, stat: stat.text.trim(), files, untracked: list(others),
    truncated: patch.truncated || !!unstaged?.truncated || combined.length > 200_000,
    statTruncated: stat.truncated, filesTruncated, untrackedTruncated: others.truncated };
}
