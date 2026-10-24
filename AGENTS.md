# Agent instructions

## Feedback

Give honest, direct, concise technical feedback. Focus on concrete issues, risks,
tradeoffs, and fixes. Avoid flattery and commentary about the author's judgment or
skill. Mention what works only when it is technically relevant and specific.

## Git history

- Never amend a pushed commit unless the user explicitly requests that specific amend.
- Never force-push, use `--force-with-lease`, rebase a published branch, or otherwise
  rewrite remote history unless the user explicitly requests that specific rewrite.
- Requests to update, fix, or amend a pull request authorize new commits and a normal
  push only. Ask before any proposed remote history rewrite.

## Live AgentHub data

- Read any local data policy in `info/agenthub-local.md` under the Git common
  directory (`git rev-parse --git-common-dir`). That optional file is local to the
  checkout and is not committed or shared with other machines.
- Test migrations with disposable fixtures and verify the intended changes after
  applying them. Use transactions for database migrations.

## Development cleanup

- Keep disposable hubs, databases, fixtures, and mock state in a dedicated temporary
  directory and `AGENTHUB_HOME` for each development task.
- Give development artifacts a clear task identifier. Keep an inventory of their
  paths, flow/run/session IDs, worktrees, and owned processes, with a scoped cleanup
  command or procedure. Avoid scattered, untracked temporary files.
- When dogfooding through the live hub, explicitly identify the development runs and
  flows in that inventory so they can be selected for cleanup without affecting
  ordinary user sessions or runs.
- Clean up disposable artifacts and owned processes when finished. For anything
  retained as evidence or history, record why it remains and how to remove it.
- Cleanup must stay within the recorded task artifacts. Use managed worktree archive
  tools and existing application deletion interfaces where appropriate. State clearly
  when an operation only hides a record and leaves archived messages or files behind;
  do not describe soft deletion as complete cleanup.
