/** The code passed between roles is a Git branch, not a copy of the workspace. */
import path from 'node:path';
import { canonicalPath, defaultBranch, headOf, repoIdentity, resolveCommit, resolveBranch, gitBytes } from '../integrations/git.mjs';

const invalid = (message) => Object.assign(new Error(message), { status: 400, code: 'git_handoff' });
const refOK = (ref) => typeof ref === 'string' && /^[\w./@-]+$/.test(ref) && !ref.startsWith('-') && !ref.includes('..');

export function parseGitHandoff(message) {
  const blocks = [...String(message || '').matchAll(/```git-handoff\s*\n([\s\S]*?)\n```/g)];
  if (!blocks.length) return null;
  try { return JSON.parse(blocks.at(-1)[1]); }
  catch { throw invalid('The git-handoff block is not valid JSON.'); }
}

/** Resolve launch choices before starting any role. This never switches or creates a branch. */
export async function planGitHandoff({ cwd, branch, base, id, flowId, mode = 'implementation', provisioned = false }) {
  const repo = cwd && await repoIdentity(cwd);
  if (!repo) throw invalid(`This code flow needs an existing Git repository: ${cwd || 'no folder selected'}.`);
  const target = base || await defaultBranch(repo.root);
  const resolvedBase = target && refOK(target) && (await resolveBranch(repo.root, target) || (await resolveCommit(repo.root, target, { strict: true }) ? { ref: target } : null));
  if (!resolvedBase) throw invalid('Select an existing base branch for this code flow.');
  const head = await headOf(repo.root);
  const requested = branch || (mode === 'review' ? head.branch : `codex/${flowId}-${id}`);
  if (!refOK(requested) || requested === target) throw invalid('Select a feature branch different from the base branch.');
  await gitBytes(['check-ref-format', '--branch', requested], cwd, { timeoutMs: 10_000 });
  const resolvedBranch = await resolveBranch(repo.root, requested);
  const selected = resolvedBranch?.ref.startsWith('refs/remotes/') ? resolvedBranch.ref.slice('refs/remotes/'.length).split('/').slice(1).join('/') : requested;
  if (selected === target || resolvedBranch?.ref === resolvedBase.ref) throw invalid('Select a feature branch different from the base branch.');
  const existing = !!resolvedBranch;
  if (mode === 'review' && !provisioned && !existing) throw invalid(`Review branch ${selected} is not available locally.`);
  return { cwd: repo.root, ...(repo.prefix ? { projectCwd: canonicalPath(cwd) } : {}), repository: repo.main, branch: selected, ...(resolvedBranch ? { branchRef: resolvedBranch.ref } : {}), base: target, baseRef: resolvedBase.ref, mode, existing: existing || provisioned };
}

/** Check the implementer's declared checkout before running tests. Dirty files are left to the reviewer. */
export async function validateGitHandoff(value, plan) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('Report { cwd, branch, base, commit } in a fenced git-handoff JSON block (or the MCP completion git field).');
  const { cwd, branch, base, commit } = value;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw invalid('git.cwd must be the absolute path of the checkout containing the implementation.');
  if (!refOK(branch) || !refOK(base) || typeof commit !== 'string' || !/^[a-f\d]{7,64}$/i.test(commit)) throw invalid('git.branch, git.base and a committed Git SHA are required.');
  if (branch !== plan.branch || base !== plan.base) throw invalid(`Use branch ${plan.branch} against ${plan.base}; reported ${branch} against ${base}.`);
  const repo = await repoIdentity(cwd);
  if (!repo || repo.main !== plan.repository) throw invalid('The reported checkout is not in the selected Git repository. Report the actual checkout of this repository.');
  const [head, resolved, baseCommit] = await Promise.all([headOf(repo.root), resolveCommit(repo.root, commit), resolveCommit(repo.root, plan.baseRef || base)]);
  if (!resolved || !baseCommit) throw invalid('The implementation commit or base cannot be read in the reported checkout.');
  if (head.branch !== branch || head.commit !== resolved) throw invalid(`The reported checkout is on ${head.branch || 'detached HEAD'} at ${head.commit?.slice(0, 12) || 'an unborn commit'}, not ${branch} at ${commit}. Commit the task changes and report its actual checkout and HEAD; AgentHub will not switch folders or branches for you.`);
  // A selected project directory remains the test cwd, even when the agent reports another worktree.
  // The Git handoff itself always names the whole checkout so review paths/diffs cannot narrow silently.
  let projectCwd;
  if (plan.projectCwd) projectCwd = canonicalPath(path.join(repo.root, path.relative(plan.cwd, plan.projectCwd)));
  if (projectCwd && projectCwd !== repo.root && !projectCwd.startsWith(repo.root + path.sep)) throw invalid('The selected project directory is outside the reported checkout.');
  return { cwd: repo.root, ...(projectCwd && projectCwd !== repo.root ? { projectCwd } : {}), repository: repo.main, branch, base, commit: resolved, baseCommit };
}

export async function existingGitHandoff(plan) {
  const commit = await resolveCommit(plan.cwd, plan.branchRef || plan.branch, { strict: true });
  const baseCommit = await resolveCommit(plan.cwd, plan.baseRef || plan.base, { strict: true });
  if (!commit || !baseCommit) throw invalid('The selected review branch or base is unavailable locally.');
  return { cwd: plan.cwd, ...(plan.projectCwd ? { projectCwd: plan.projectCwd } : {}), repository: plan.repository, branch: plan.branch, base: plan.base, commit, baseCommit };
}

export function gitInstructions(run, step, git = null) {
  if (!step.git || !run.gitPlan) return '';
  const p = git || run.git || run.gitPlan;
  const shellCwd = `'${p.cwd.replaceAll("'", "'\"'\"'")}'`;
  const target = `Checkout: ${p.cwd}${p.projectCwd ? `\nProject directory: ${p.projectCwd}` : ''}\nBranch: ${p.branch}\nBase: ${p.base}${p.commit ? `\nHandoff commit: ${p.commit}` : ''}`;
  if (step.git === 'review') {
    const subject = ['plan', 'design'].includes(step.reviewSubject) ? `Review the committed ${step.reviewSubject} against the repository: verify its assumptions, feasibility, coverage and risks. Read the relevant existing source as context. The branch diff locates the proposed document; assess its content even when no implementation code changed.` : 'Review this branch against its base, including commits made before the run started.';
    return `\n\nGit review handoff:\n${target}\n${subject}\nBranch diff: git -C ${shellCwd} diff ${p.baseCommit || p.baseRef || p.base}...${p.commit || p.branchRef || p.branch}. Inspect status and local uncommitted changes if relevant, and decide what they mean for the review. Do not edit the reviewed work. Record the commit you actually reviewed in review.v1's reviewedCommit field. Later commits are not implicitly approved. Finding paths are relative to this checkout.`;
  }
  const branch = p.commit || run.gitPlan.existing ? `Continue the existing branch ${p.branch}; preserve its history.${run.gitPlan.branchRef?.startsWith('refs/remotes/') ? ` If it has no local branch yet, create a local branch ${p.branch} tracking ${run.gitPlan.branchRef.slice('refs/remotes/'.length)} before editing.` : ''}` : `Before editing, create and switch to branch ${p.branch} from ${p.baseRef || p.base}.`;
  const prepare = step.git === 'prepare';
  const checkout = run.flow?.collaboration || run.collaborationStage
    ? 'All cooperative roles share the selected checkout. Keep this run in that checkout; do not move it to another worktree.'
    : 'A separate worktree is optional; use the selected checkout unless the task requires another checkout of this repository. Never switch another checkout.';
  return `\n\nGit work handoff:\n${target}\n${branch}\n${checkout} ${prepare ? 'Workers share this branch and must not commit concurrently; the final integrator will commit the combined task changes.' : 'Before completing, commit all changes belonging to the task on this branch, including test and review repairs. Stage only your changes; do not reset, stash, amend published commits or force-push. A local commit does not authorize a push. An unchanged commit is valid when no code change was needed; explain why.'}${`\nReport the actual checkout and commit in ${run.transport === 'mcp' ? 'the git field of agenthub_step_complete (the same object below)' : 'this final-message block'}:\n\`\`\`git-handoff\n${JSON.stringify({ cwd: p.cwd, branch: p.branch, base: p.base, commit: '<full HEAD SHA>' }, null, 2)}\n\`\`\``}`;
}
