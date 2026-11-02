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

- Test migrations with disposable fixtures and verify the intended changes after
  applying them. Use transactions for database migrations.

## Browser tests

- On macOS, run Playwright/Chromium tests outside Codex's execution sandbox
  (`sandbox_permissions: "require_escalated"`). This includes `npm run test:ui`
  and the browser tests in `npm test`.
- Sandboxed Chromium startup has repeatedly failed with
  `bootstrap_check_in ... MachPortRendezvousServer ... Permission denied (1100)`
  and `Target page, context or browser has been closed`. Playwright's Chromium
  `--no-sandbox` flag does not remove the parent execution sandbox restriction.
- Treat that signature as a launch-environment failure, not an application test
  failure. Use the approved execution mode instead of retrying the same sandboxed
  launch or changing tests to hide the failure. Keep fixtures and browser state in
  the task's inventoried temporary directory and clean up owned processes.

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
