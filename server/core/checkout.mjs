/**
 * The folder and the code a request between two sessions names, checked against what is on this disk before anything is
 * stored (docs/api.md: Session collaboration). Two sides stay apart: the repository, branch, base and commit are the
 * caller's claims and are looked up in the checkout they come from; the target only has to be able to read the commit
 * from the folder it works in. Reads only, and never fetches.
 */
import fs from 'node:fs';
import path from 'node:path';
import { canonicalPath, gitBytes, mainRootOf, normalizeRemote, resolveBranch, resolveCommit } from '../integrations/git.mjs';

const REVIEW = /(^|[^\p{L}\p{N}])review(er)?$/iu;
const CHANGES_TOO = /(^|[^\p{L}])(implement|fix|write|develop|refactor|edit|apply).*([&+,;/]|[^\p{L}](and|then)[^\p{L}])/iu; // not "implementation review" or "fix review"
const HASH = /^[0-9a-f]{7,64}$/i;

/**
 * A review that names a commit is judged by that commit, wherever the reviewer sits. Any other role works in the folder
 * it was given, and so does one that reviews and changes code ("implement and review").
 */
export const reviewsByCommit = ({ role, code } = {}) => !!code?.commit && REVIEW.test(String(role || '').trim()) && !CHANGES_TOO.test(String(role));

const isFolder = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
/** One spelling per folder: symlinks followed, and the letter case the disk has. */
const real = (p) => canonicalPath(p, { native: true });

/** The top folder of the Git checkout `folder` is in, or null. A worktree and a submodule are checkouts of their own. */
export function checkoutRoot(folder) {
  for (let dir = real(folder); isFolder(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) break;
  }
  return null;
}

/**
 * Whether a session that reports one folder is where a request for the other wants it: the same folder, two folders of
 * one checkout, or, outside Git, a folder below the requested one (a shell that changed directory reports the new one).
 */
export function samePlace(requested, reported) {
  const [a, b] = [requested, reported].map(real);
  if (a === b) return true;
  const [ours, theirs] = [checkoutRoot(a), checkoutRoot(b)];
  return ours || theirs ? ours === theirs : b.startsWith(a.endsWith(path.sep) ? a : a + path.sep);
}

/** The addresses of a checkout's remotes, and the name of its main folder: what a repository is called by. */
async function namesOf(root) {
  let urls = [];
  try { urls = (await gitBytes(['config', '--get-regexp', '^remote\\..*\\.url$'], root, { okCodes: [0, 1], timeoutMs: 10_000 })).bytes.toString('utf8').split('\n').map((l) => l.slice(l.indexOf(' ') + 1)).filter(Boolean); } catch { /* unreadable: none */ }
  return { remotes: urls.map((u) => normalizeRemote(u)?.toLowerCase()).filter(Boolean), folder: path.basename(await mainRootOf(root).catch(() => null) || root).toLowerCase() };
}
/** Whether `repo` (an address, `owner/name` or a name) is what this checkout is called. */
async function isCalled(root, repo) {
  const { remotes, folder } = await namesOf(root);
  const address = normalizeRemote(repo)?.toLowerCase();
  const name = String(repo).trim().replace(/\.git$/i, '').toLowerCase();
  return name === folder || remotes.some((r) => r === address || r === name || r.endsWith(`/${name}`));
}

const wrong = (field, value, folder, reason) => ({ ok: false, code: 'code_mismatch', reason: `${reason} Nothing was sent.`, field, value: String(value).slice(0, 256), folder });

/**
 * Whether the code a request names is there: → { ok: true, code } with the whole commit hash, or
 * { ok: false, code: 'code_mismatch' | 'commit_inaccessible', reason, ...extra }.
 *   folder  the folder the request names, or null: it has the commit too;
 *   caller  the folder the caller works in;
 *   target  the folder the target reports.
 */
export async function checkCode(code, { folder = null, caller = null, target = null, targetName = 'the target' } = {}) {
  try { return await check(code, { folder, caller, target, targetName }); }
  catch (err) { return wrong('repo', code.repo, folder || caller || target, `Git could not check the code this request names: ${err.message}.`); }
}

async function check(code, { folder, caller, target, targetName }) {
  const named = String(code.commit);
  if (!HASH.test(named)) return wrong('commit', named, null, `"${named.slice(0, 80)}" is no commit hash. A branch or a tag can move between the request and the review: name the commit it stands for now.`);
  const read = async (where) => { const full = await resolveCommit(where, named); return full?.startsWith(named.toLowerCase()) ? full : null; }; // not a branch that is called like a hash
  const commit = target ? await read(target) : null;
  if (!commit) return { ok: false, code: 'commit_inaccessible', reason: `commit ${named} cannot be read from ${target || `the folder of ${targetName} (it reports none)`}, so a review there would look at another checkout. Nothing was sent.`, commit: named, folder: target };
  if (folder && await read(folder) !== commit) return wrong('commit', named, folder, `commit ${named} cannot be read from ${folder}, the folder this request names.`);

  // The checkout the claims are about: the one `repo` is the path of, else the first of these folders' that is called `repo`.
  const repo = String(code.repo);
  let source = null;
  if (path.isAbsolute(repo)) {
    source = checkoutRoot(repo);
    if (!source) return wrong('repo', repo, repo, `${repo} is no Git checkout on this machine.`);
  } else {
    const roots = [...new Set([folder, caller, target].filter(Boolean).map(checkoutRoot).filter(Boolean))];
    for (const root of roots) if (await isCalled(root, repo)) { source = root; break; }
    if (!source) return wrong('repo', repo, roots[0] || null, `the repository "${repo.slice(0, 200)}" is not the one of ${roots.length ? roots.join(' or ') : 'any folder of this request'}. Name the path of the checkout, the address of one of its remotes, or the name of its folder.`);
  }
  if (await read(source) !== commit) return wrong('commit', named, source, `commit ${named} is not in ${source}, the checkout this request names.`);

  // A local branch can be behind its remote one: any branch of that name that has the commit will do.
  const branch = String(code.branch).replace(/^refs\/(heads|remotes)\//, '');
  const isIt = (ref) => ref === `refs/heads/${branch}` || (ref.startsWith('refs/remotes/') && [2, 3].some((n) => ref.split('/').slice(n).join('/') === branch));
  const refs = async (...args) => (await gitBytes(['for-each-ref', '--format=%(refname)', ...args, `refs/heads/${branch}`, `refs/remotes/${branch}`, `refs/remotes/*/${branch}`], source, { timeoutMs: 20_000 })).bytes.toString('utf8').split('\n').filter(isIt); // Git also lists what is below a name
  if (/[*?[\\~^:]/.test(branch) || !(await refs()).length) return wrong('branch', code.branch, source, `there is no branch "${code.branch}" in ${source}.`);
  if (!(await refs(`--contains=${commit}`)).length) return wrong('commit', named, source, `commit ${named} is not on branch "${code.branch}" in ${source}.`);

  const base = String(code.base);
  if (!await resolveCommit(source, base) && !await resolveBranch(source, base).catch(() => true)) return wrong('base', base, source, `the base "${base}" is no branch, tag or commit in ${source}.`);
  return { ok: true, code: { ...code, commit } };
}
