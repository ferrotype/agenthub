/** The code passed between roles is a Git branch, not a copy of the workspace. */
import path from 'node:path';
import { canonicalPath, defaultBranch, headOf, repoIdentity, resolveCommit, gitBytes } from '../integrations/git.mjs';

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
  const target = base || await defaultBranch(cwd);
  if (!target || !refOK(target) || !await resolveCommit(cwd, target)) throw invalid('Select an existing base branch for this code flow.');
  const head = await headOf(cwd);
  const selected = branch || (mode === 'review' ? head.branch : `codex/${flowId}-${id}`);
  if (!refOK(selected) || selected === target) throw invalid('Select a feature branch different from the base branch.');
  await gitBytes(['check-ref-format', '--branch', selected], cwd, { timeoutMs: 10_000 });
  const existing = !!await resolveCommit(cwd, `refs/heads/${selected}`) || !!await resolveCommit(cwd, `refs/remotes/${selected}`);
  if (mode === 'review' && !provisioned && !existing) throw invalid(`Review branch ${selected} is not available locally.`);
  return { cwd: canonicalPath(cwd), repository: repo.main, branch: selected, base: target, mode, existing: existing || provisioned };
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
  const [head, resolved, baseCommit] = await Promise.all([headOf(cwd), resolveCommit(cwd, commit), resolveCommit(cwd, base)]);
  if (!resolved || !baseCommit) throw invalid('The implementation commit or base cannot be read in the reported checkout.');
  if (head.branch !== branch || head.commit !== resolved) throw invalid(`The reported checkout is on ${head.branch || 'detached HEAD'} at ${head.commit?.slice(0, 12) || 'an unborn commit'}, not ${branch} at ${commit}. Commit the task changes and report its actual checkout and HEAD; AgentHub will not switch folders or branches for you.`);
  return { cwd: canonicalPath(cwd), repository: repo.main, branch, base, commit: resolved, baseCommit };
}

export async function existingGitHandoff(plan) {
  const commit = await resolveCommit(plan.cwd, plan.branch);
  const baseCommit = await resolveCommit(plan.cwd, plan.base);
  if (!commit || !baseCommit) throw invalid('The selected review branch or base is unavailable locally.');
  return { cwd: plan.cwd, repository: plan.repository, branch: plan.branch, base: plan.base, commit, baseCommit };
}

export function gitInstructions(run, step, git = null) {
  if (!step.git || !run.gitPlan) return '';
  const p = git || run.git || run.gitPlan;
  const shellCwd = `'${p.cwd.replaceAll("'", "'\"'\"'")}'`;
  const target = `Checkout: ${p.cwd}\nBranch: ${p.branch}\nBase: ${p.base}${p.commit ? `\nImplementation commit: ${p.commit}` : ''}`;
  if (step.git === 'review') return `\n\nGit review handoff:\n${target}\nReview this branch against its base, including commits made before the run started: git -C ${shellCwd} diff ${p.baseCommit || p.base}...${p.commit || p.branch}. Inspect status and local uncommitted changes if relevant, and decide what they mean for the review. Do not edit the implementation. Record the commit you actually reviewed in review.v1's reviewedCommit field. Later commits are not implicitly approved. Finding paths are relative to this checkout.`;
  const branch = p.commit || run.gitPlan.existing ? `Continue the existing branch ${p.branch}; preserve its history.` : `Before editing, create and switch to branch ${p.branch} from ${p.base}.`;
  const prepare = step.git === 'prepare';
  return `\n\nGit implementation handoff:\n${target}\n${branch}\nA separate worktree is optional; use the selected checkout unless the task requires another checkout of this repository. Never switch another checkout. ${prepare ? 'Workers share this branch and must not commit concurrently; the final integrator will commit the combined task changes.' : 'Before completing, commit all changes belonging to the task on this branch, including test and review repairs. Stage only your changes; do not reset, stash, amend published commits or force-push. A local commit does not authorize a push. An unchanged commit is valid when no code change was needed; explain why.'}${`\nReport the actual checkout and commit in ${run.transport === 'mcp' ? 'the git field of agenthub_step_complete (the same object below)' : 'this final-message block'}:\n\`\`\`git-handoff\n${JSON.stringify({ cwd: p.cwd, branch: p.branch, base: p.base, commit: '<full HEAD SHA>' }, null, 2)}\n\`\`\``}`;
}
