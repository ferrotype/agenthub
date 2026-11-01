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

/**
 * The real path of `p`, following symlinks the way the filesystem does: components are resolved left
 * to right and `..` applies to the real parent of what precedes it (`link/..` is the link target's
 * parent, never collapsed away lexically). A component that does not exist (yet, or any more) and
 * everything after it is kept as written, so planned, removed and not-yet-created paths compare too.
 */
export function canonicalPath(p, { native = false } = {}) {
  const real = native ? fs.realpathSync.native : fs.realpathSync;
  const raw = String(p || '');
  // Not path.resolve: it would collapse `..` before the symlinks in front of it are followed.
  const parts = (path.isAbsolute(raw) ? raw : `${process.cwd()}${path.sep}${raw}`).split(path.sep);
  let cur = real(path.sep);
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') { cur = path.dirname(cur); continue; }
    const next = path.join(cur, part);
    try { cur = real(next); } catch { cur = next; } // missing (or unreadable): kept as written
  }
  return cur;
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
  // a/ and b/ are pinned: a user's diff.mnemonicPrefix or diff.noprefix must not change what the UI parses
  const common = ['--no-ext-diff', '--no-textconv', '--no-renames', '--relative', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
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

// ---------------------------------------------------------------- review evidence plumbing (server/flows/evidence/snapshots.mjs)
/**
 * A Git command's output as bytes, bounded at `limit` (`truncated` past it; the command is stopped then). Rejects
 * on a timeout or an exit code outside `okCodes`, with Git's stderr. Missing promisor objects must fail
 * instead of triggering a lazy fetch: these inspection helpers never write to the repository.
 */
export function gitBytes(args, cwd, { limit = 8 << 20, timeoutMs = 60_000, okCodes = [0] } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn('git', args, { cwd, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (err) { return reject(err); }
    const chunks = []; let size = 0, truncated = false, stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      const remaining = limit - size;
      if (remaining > 0) { chunks.push(chunk.subarray(0, remaining)); size += Math.min(remaining, chunk.length); }
      if (chunk.length > remaining) { truncated = true; child.kill(); }
    });
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(0, 4000); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(Object.assign(new Error(`git ${args[0]} timed out after ${Math.round(timeoutMs / 1000)} s`), { code: 'git_timeout' }));
      if (!truncated && !okCodes.includes(code)) return reject(Object.assign(new Error(stderr.trim() || `git ${args[0]} exited with ${code}`), { code: 'git_failed', exit: code }));
      resolve({ bytes: Buffer.concat(chunks), truncated, code, stderr });
    });
  });
}
const gitText = async (args, cwd, opts) => (await gitBytes(args, cwd, opts)).bytes.toString('utf8');

/** The commit a ref names in this checkout, or null. */
export async function resolveCommit(cwd, ref) {
  if (typeof ref !== 'string' || !/^[\w./@^~{}-]+$/.test(ref) || ref.startsWith('-')) return null;
  try { return (await gitText(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd, { timeoutMs: 10_000 })).trim() || null; } catch { return null; }
}

/** HEAD of a checkout: { commit: null on an unborn branch, branch: null when detached, detached }. */
export async function headOf(cwd) {
  const commit = await resolveCommit(cwd, 'HEAD');
  let branch = null;
  try { branch = (await gitText(['symbolic-ref', '--quiet', '--short', 'HEAD'], cwd, { timeoutMs: 10_000 })).trim() || null; } catch { branch = null; }
  return { commit, branch, detached: !branch };
}

/** The `origin` URL of a checkout, or null when it has no such remote. */
export async function remoteOf(cwd) {
  try { return (await gitText(['remote', 'get-url', 'origin'], cwd, { timeoutMs: 10_000 })).trim() || null; } catch { return null; }
}

/**
 * A remote URL as a stable repository identity: `host/owner/name`, lower-case host, no scheme, user, port or `.git`.
 * `git@h:o/n.git`, `ssh://git@h/o/n`, `https://h/o/n.git` and `h/o/n` all give `h/o/n`; null when nothing usable remains.
 */
export function normalizeRemote(url) {
  if (typeof url !== 'string') return null;
  let s = url.trim();
  if (!s || /\s/.test(s)) return null;
  let m = s.match(/^[\w.-]+@([^:/]+):(.+)$/); // scp-like: git@host:owner/name.git
  if (m) s = `${m[1]}/${m[2]}`;
  else {
    m = s.match(/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i); // scheme://user@host:port/owner/name
    if (m) s = `${m[1]}/${m[2]}`;
  }
  s = s.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  parts[0] = parts[0].toLowerCase();
  return parts.join('/');
}

/** The empty tree's id in this repository's object format (every repository can resolve it). */
export async function emptyTreeOf(cwd) { return (await gitText(['hash-object', '-t', 'tree', '/dev/null'], cwd, { timeoutMs: 10_000 })).trim(); }

/**
 * What repository a folder is in: { root: the checkout's top level, prefix: the folder inside it ("pkg/" or ""),
 * main: the main worktree's root (worktrees share it), objectFormat }; null outside a Git working tree.
 */
export async function repoIdentity(cwd) {
  let out;
  try { out = await gitText(['rev-parse', '--show-toplevel', '--show-prefix', '--show-object-format'], cwd, { timeoutMs: 10_000 }); }
  catch (err) { if (/not a git repository|not a work tree|fatal/i.test(err.message) && !/unknown option/.test(err.message)) return null; throw err; }
  const [root, prefix = '', objectFormat = 'sha1'] = out.split('\n');
  if (!root) return null;
  return { root: canonicalPath(root), prefix, main: (await mainRootOf(cwd).then((r) => (r ? canonicalPath(r) : null)).catch(() => null)) || canonicalPath(root), objectFormat: objectFormat.trim() || 'sha1' };
}

/** `git diff --name-status -z` entries: [{ status: A|M|D|R|C|T|U|X, score, path, oldPath }] (a truncated list drops its incomplete tail). */
export function parseNameStatusZ(buf) {
  const fields = buf.toString('utf8').split('\0');
  if (fields.at(-1) === '') fields.pop();
  const out = [];
  for (let i = 0; i < fields.length;) {
    const st = fields[i]; const status = st[0];
    if (!status) { i += 1; continue; }
    if (status === 'R' || status === 'C') { if (i + 2 >= fields.length) break; out.push({ status, score: Number(st.slice(1)) || null, oldPath: fields[i + 1], path: fields[i + 2] }); i += 3; }
    else { if (i + 1 >= fields.length) break; out.push({ status, score: null, path: fields[i + 1], oldPath: null }); i += 2; }
  }
  return out;
}

/**
 * The files of a workspace that differ between `ref` and `head` (another ref) or, without `head`, between `ref`
 * and the working tree as it is (staged and unstaged changes alike; untracked files are not Git's to list).
 * Paths are relative to the workspace; renames are detected.
 */
export async function changesSince(cwd, ref, { head = null, limit = 4 << 20 } = {}) {
  const r = await gitBytes(['diff', '--name-status', '-M', '-z', '--relative', '--no-color', '--no-ext-diff', ref, ...(head ? [head] : []), '--', '.'], cwd, { limit });
  return { entries: parseNameStatusZ(r.bytes), truncated: r.truncated };
}

/** `git status --porcelain=v1 -z` entries with paths made relative to `prefix` (the workspace inside the checkout). */
export function parseStatusZ(buf, prefix = '') {
  const fields = buf.toString('utf8').split('\0');
  if (fields.at(-1) === '') fields.pop();
  const rel = (p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  const out = [];
  for (let i = 0; i < fields.length;) {
    const f = fields[i];
    if (f.length < 4) { i += 1; continue; }
    const xy = f.slice(0, 2); const p = f.slice(3);
    const rename = xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C';
    if (rename) { if (i + 1 >= fields.length) break; out.push({ xy, path: rel(p), oldPath: rel(fields[i + 1]), outside: !!prefix && !(p.startsWith(prefix) && fields[i + 1].startsWith(prefix)) }); i += 2; }
    else { out.push({ xy, path: rel(p), oldPath: null, outside: !!prefix && !p.startsWith(prefix) }); i += 1; }
  }
  return out;
}

/** The working tree's status scoped to the workspace: staged / unstaged / untracked entries (every untracked file listed, ignored files not). */
export async function workspaceStatus(cwd, prefix = '', { limit = 4 << 20 } = {}) {
  const r = await gitBytes(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', '.'], cwd, { limit });
  return { entries: parseStatusZ(r.bytes, prefix), truncated: r.truncated };
}

/** The tree entries of `ref` at repository-relative `paths`: Map(path → { mode, type, object }); paths absent from the tree are not in the map. */
export async function treeEntries(cwd, ref, paths) {
  const map = new Map();
  for (let i = 0; i < paths.length; i += 200) {
    const chunk = paths.slice(i, i + 200);
    const r = await gitBytes(['ls-tree', '-z', '--full-tree', ref, '--', ...chunk], cwd, { limit: 16 << 20 });
    for (const line of r.bytes.toString('utf8').split('\0')) {
      const m = line.match(/^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]*)$/);
      if (m) map.set(m[4], { mode: m[1], type: m[2], object: m[3] });
    }
  }
  return map;
}

/** The content of `repoPath` at `ref` (bounded); null when the path is not in that tree. */
export async function blobAt(cwd, ref, repoPath, { limit = 8 << 20 } = {}) {
  try { const r = await gitBytes(['cat-file', 'blob', `${ref}:${repoPath}`], cwd, { limit }); return { bytes: r.bytes, truncated: r.truncated }; }
  catch (err) { if (err.exit === 128 && /does not exist in|not a valid object name|Not a valid object|invalid object/i.test(err.message)) return null; throw err; }
}

/** The patch of one file (or the two paths of a rename) between `ref` and the working tree, scoped to the workspace. */
export async function filePatch(cwd, ref, paths, { limit = 4 << 20 } = {}) {
  const r = await gitBytes(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '-M', '--relative', ref, '--', ...paths.map((p) => `:(literal)${p}`)], cwd, { limit });
  return { text: r.bytes.toString('utf8'), truncated: r.truncated };
}

/** The patch that adds an untracked file (git diff --no-index against /dev/null; exit 1 means "differences", as expected). */
export async function untrackedPatch(cwd, relPath, { limit = 4 << 20 } = {}) {
  const r = await gitBytes(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--no-index', '--', '/dev/null', relPath], cwd, { limit, okCodes: [0, 1] });
  return { text: r.bytes.toString('utf8'), truncated: r.truncated };
}

/** True only when both commits resolve and baseline is an ancestor of the captured head. */
export async function isAncestor(cwd, commit, head) {
  const result = await gitBytes(['merge-base', '--is-ancestor', commit, head], cwd, { okCodes: [0, 1], timeoutMs: 10_000 });
  if (result.truncated) throw new Error('ancestry output truncated');
  return result.code === 0;
}

/**
 * Of these commits, the ones no other commit in the list reaches (`git merge-base --independent`): the tips among
 * them, in one subprocess instead of one ancestry test per pair. Every id must be a commit hash.
 */
export async function independentCommits(cwd, commits) {
  if (!commits.length) return [];
  if (commits.some((c) => typeof c !== 'string' || !/^[0-9a-f]{4,64}$/i.test(c))) throw new Error('independentCommits takes commit hashes');
  const result = await gitBytes(['merge-base', '--independent', ...commits], cwd, { timeoutMs: 10_000 });
  if (result.truncated) throw new Error('merge-base output truncated');
  return result.bytes.toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean);
}

/** Shallow ancestry cannot prove that a known baseline is unreachable. */
export async function isShallow(cwd) {
  const result = await gitBytes(['rev-parse', '--is-shallow-repository'], cwd, { timeoutMs: 10_000 });
  const value = result.bytes.toString('utf8').trim();
  if (result.truncated || !['true', 'false'].includes(value)) throw new Error('unknown shallow-history state');
  return value === 'true';
}
