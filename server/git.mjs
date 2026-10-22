/**
 * Git awareness: repos, worktrees, status, PRs; and control: create/remove worktrees.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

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
