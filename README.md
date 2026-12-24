# AgentHub

A local hub for **Claude Code** and **Codex** sessions. See what every session is doing, pass messages between them, run review loops and delegate work across the two tools.

![Claude Code and Codex sessions report to a local hub, which delivers instructions back and serves a web UI](docs/assets/overview.svg)

[Quick start](#quick-start) · [Web UI](#web-ui) · [Message a session](#message-a-session) · [Collaborate](#work-with-another-session) · [Run a flow](#run-a-flow) · [Review work](#review-work) · [Delegate](#delegate-to-workers) · [Configure](#configure) · [Troubleshoot](#troubleshoot) · [All docs](#documentation)

## What it does

| Feature | What you get |
| --- | --- |
| **See every session** | Status, project, branch, model and token usage in one list |
| **Message any session** | Send text to a session; the hub finds a way to deliver it |
| **Work with another session** | A session asks an existing one by name for a review or a task, and the answer returns to it |
| **Run flows** | Implementer and reviewer loops with checks, routing and round limits |
| **Review a Git branch** | Commit handoffs, test feedback, and optional pauses to edit findings |
| **Compare alternatives** | Independent workers on one task; you pick the result |
| **Compare sessions** | Outputs, wall time and estimated cost of 2–6 existing chats on one task, read-only; see [Session comparisons](docs/api.md#session-comparisons) |
| **Delegate across tools** | A session starts Claude Code or Codex workers and collects their results |
| **Share board posts** | Shared learnings, private tasks and checkout-specific freshness; see [Boards](docs/api.md#boards) |
| **Summarize** (optional) | Digest, session summaries, topics and run titles from a cheap model |

## Quick start

You need Node 22.19 or later, and Claude Code or Codex.

**1. Start the hub.**

```bash
npm install
npm start
```

Open <http://127.0.0.1:4777>.

**2. Install the hooks.** This writes to `~/.claude/settings.json` and `~/.codex/hooks.json`, with backups.

```bash
node install.mjs
```

| Tool | What happens next |
| --- | --- |
| Claude Code | New sessions report right away. Restart running ones to get hooks. |
| Codex CLI | The next start shows *Hooks need review*. Choose *Trust all and continue*. |
| ChatGPT desktop app | A *Review hooks* dialog appears. Choose *Allow all*. |

**3. Start a session.** Run `claude` or `codex` in any project. It appears under **Sessions**.

**4. Optional: install the MCP server.** Delegation, work between existing sessions and artifact handoffs by id need it.

```bash
node cli/agenthub.mjs mcp install --client claude-code
node cli/agenthub.mjs mcp doctor --client claude-code
```

Use `--client codex` for Codex and the ChatGPT app, `--client claude-desktop` for Claude desktop. See [Installation](docs/installation.md).

## Web UI

| View | Key | Use it to |
| --- | --- | --- |
| **Overview** | `1` | Read the digest, see what needs you, watch live sessions |
| **Sessions** | `2` | Filter and group every session by project, repository, folder, topic, flow run, agent, model or status |
| **Conversations** | `3` | Read a session's timeline and send it messages |
| **Runs** | `4` | Follow a flow run: messages, roles, usage, task, checks, parameters, history |
| **Flows** | `5` | Browse flow definitions and write your own |
| **Repos** | `6` | See worktrees, pull requests and recent commits |
| **Activity** | `7` | Read the hub log, check the LLM, ask the hub a question |
| **Boards** | `8` | Read shared learnings and private tasks, choose a checkout, rate or retract posts |

Press `Cmd/Ctrl-K` to jump anywhere or start an action, `[` to collapse the sidebar and `/` to focus a view's search box.

The tab's title starts with the number of things that need you, so a background tab shows it.
*Notify me* on the **Overview** adds a desktop notification for each new one while the tab is hidden.

**Session states**

| State | Meaning |
| --- | --- |
| Working | Between a prompt and the end of the turn |
| Waiting for partner | Its run expects the other session, or its Stop hook is held |
| Idle | Turn finished, nothing pending |
| Needs you | The tool is asking you something, such as a permission prompt |
| Ended | The session ended, or looks inactive |

## Message a session

Open it in **Conversations**, or press `Cmd/Ctrl-K` and choose *Send to a session…*. The hub tries these paths in order:

![The hub tries four delivery paths in order: held Stop hook, mailbox, Codex queue, outbox](docs/assets/delivery-ladder.svg)

- **Mute** a session to keep its messages out of flows. Deliveries wait until you unmute.
- **Forget** a session to hide it and stop its run. Its archive stays. It returns at its next hook, and a live Claude session returns within seconds.

## Work with another session

A session can hand a task to a session that already exists, once the hooks and the MCP server are installed. Name it in a prompt:

> Use the Claude session "Checkout review" to review this branch. Ask it to flag blockers as it goes.

- The hub finds the session by name. A request goes only to a title that exactly one session has, or to a whole session id.
  For anything looser it lists the ones that come close, and nothing is sent until you choose one.
- The two sessions exchange questions, updates, blockers and results under one assignment. Each reply returns to the session it answers.
- Nothing is started: no new session, flow, branch or worktree.
- A closed session gets its message after you open it again in its own app.
  Claude is woken with the message, or reads it with your first prompt when nothing is listening. A Codex thread reads it with its next turn.
- A Claude Desktop conversation is never continued in a terminal.
- **Sessions** and **Conversations** list each collaboration under **Collaborations**, with what it waits on, who owes an answer and a **Release** button.
- A release tells the other session nothing. A result that is still on its way is not taken back: the session that releases is told to wait for it, or to read it first.

See [Session collaboration](docs/session-collaboration.md) and the [MCP tools](docs/mcp-tools.md).

## Run a flow

A flow is a runbook: steps bound to roles, with checks after each step and routing between steps.

1. Press **Start a run** in the top bar, or `Cmd/Ctrl-K` and choose *Start a run…*.
2. Pick a flow and write the task.
3. Choose where fresh sessions work, and who plays each role.
4. Set the options and start the run.
5. Follow it under **Runs**. **Run again** on an ended run starts a new one with the same settings.

**Built-in flows**

| Flow | Roles | Use it to |
| --- | --- | --- |
| `implement-review` | implementer, reviewer | Loop on real code until the reviewer approves |
| `specialist-review` | implementer, correctness, tests | Review one commit in parallel for correctness and test coverage, then decide on findings together |
| `plan-implement-review` | planner, implementer, reviewer | Agree a plan first, then implement and review |
| `design-review` | architect, reviewer | Challenge a solution design before any plan |
| `review-only` | reviewer | Review a branch or pull request once |
| `ping-pong` | a, b | Alternate turns on a shared task |
| `relay` | a, b | Forward final messages as context, with no waiting |
| `parallel-research` | coordinator, 2–12 workers | Compare independent research |
| `parallel-implementation` | coordinator, 2–12 workers | Compare independent implementations |
| `brainstorm` | coordinator, 2–12 workers | Discuss a question in rounds, then write the plan |
| `cooperative-coordinator` | planner, coordinator, 2–12 workers | Experimental: divide a plan into assigned tasks in one shared worktree |
| `cooperative-board` | planner, 2–12 workers | Experimental: let workers claim ready tasks from the run board in one shared worktree |

![The implement-review flow: implement, review, then approve, fix or hand to a human](docs/assets/flow-implement-review.svg)

The cooperative experiments require boards and MCP bridge 0.12.0 or later.
Workers claim task/file ownership before editing; the coordinator (or worker 1 in board mode) integrates and verifies after worker turns finish.
Claims coordinate cooperating agents; they do not sandbox filesystem writes.
See [Cooperative experiments](docs/api.md#cooperative-experiments) for limits and failure behavior.

**Who plays a role**

| Choice | What the hub does |
| --- | --- |
| Fresh session, CLI (default) | Starts `claude -p` or `codex exec` and keeps it alive between steps |
| Fresh session, desktop app | Gives you a link that opens the app with the prompt filled in; you press Send |
| Existing session | Binds a session you already have; an inactive one waits until it resumes |

**Where fresh sessions work**

| Mode | Roles see each other's changes? | Good for |
| --- | --- | --- |
| Existing folder | Yes | Quick work in a checkout |
| New shared worktree | Yes | Implement and review |
| Worktree per role | Only after a merge or cherry-pick | Isolated alternatives |

The hub never merges or removes a run's worktrees. See [Running flows](docs/running-flows.md), or write your own with [Flow authoring](docs/flow-authoring.md).

## Review work

| Feature | What it gives you |
| --- | --- |
| **Git handoff** | The reviewer gets the implementation branch, base and commit |
| **Test feedback** | Failed tests repeat Implement before Review; active checks show their command and elapsed time |
| **Pause for your review** | Set `humanReview` to keep, drop or edit findings before they go on |
| **Review workspace** | Findings beside the diff, with viewed marks and keyboard navigation |
| **Check history** | Failed checks stay open until they pass or you waive them with a reason |

See [Running flows](docs/running-flows.md#review-a-run).

## Delegate to workers

Any ordinary Claude Code or Codex session can start workers in either tool, once the hooks and the MCP server are installed. Just ask:

> Use AgentHub to delegate the implementation and tests to separate Opus workers.

![A coordinator session spawns workers through the hub, and each result comes back as a delivery](docs/assets/delegation.svg)

- Workers are visible sessions, labelled `agenthub:worker:<id>`.
- Up to 8 run at once by default.
- A worker with an unacknowledged delivery and no live process is resumed in its own session.

See [Delegation](docs/delegation.md) and the [MCP tools](docs/mcp-tools.md).

## Configure

Set environment variables, or put them in `.env` next to `package.json`. `npm start` loads that file.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AGENTHUB_PORT` | `4777` | HTTP port |
| `AGENTHUB_HOME` | `~/.agenthub` | Database, hook scripts, logs, user flows |
| `AGENTHUB_TOKEN` | none | Require a bearer token on the API |
| `AGENTHUB_MODEL` | see below | The hub's own LLM; features stay off without one |

The default model list starts with `openai-codex/gpt-5.6-luna`. See [Configuration](docs/configuration.md) for every variable and LLM setup.

## Troubleshoot

| Symptom | What to check |
| --- | --- |
| A session does not appear | Run `touch ~/.agenthub/hooks.debug`, start a turn, read `~/.agenthub/hooks.log` |
| Nothing reaches the hub | Open <http://127.0.0.1:4777/healthz>. Hooks exit silently when the hub is down. |
| A Codex session stays silent | Accept its hook trust prompt. Threads running in the cloud never run local hooks. |
| `agenthub_*` tools are missing | Run `node cli/agenthub.mjs mcp doctor --client <client>`, then start a new session |
| No enrollment ticket in the session | Check the hooks and the MCP server, then start a new turn. An enrolled coordinator keeps its handle and gets no new ticket. |
| A run waits on a session | The session is inactive or unreachable. Its step arrives at its next prompt. |
| A message for another session waits | **Collaborations** says why: the session is closed, muted, busy or in a flow run. Open it in its app, or unmute it. |
| A session got a request and cannot answer | It has no `agenthub_session_send` tool. Claude: open `/mcp` in that conversation when it is idle and choose **Reconnect** for agenthub. Codex: restart the app. |
| Summaries and topics are missing | Open **Activity** to see why the LLM is off, or run `npm run llm:smoke` |

## Documentation

| Document | Covers |
| --- | --- |
| [Installation](docs/installation.md) | Hooks, the MCP server, the `agenthub` command, uninstalling |
| [Configuration](docs/configuration.md) | Environment variables, files on disk, LLM setup |
| [Running flows](docs/running-flows.md) | Roles, workspaces, checks, gates, the review workspace |
| [Flow authoring](docs/flow-authoring.md) | Flow file format, routing, templates, artifact schemas |
| [Delegation](docs/delegation.md) | Coordinators, workers, recovery, headless permissions |
| [Session collaboration](docs/session-collaboration.md) | Working with an existing session by name: assignments, replies, waiting, release |
| [MCP tools](docs/mcp-tools.md) | The 29 tools: parameters, results, errors |
| [HTTP API](docs/api.md) | Every endpoint, object and event |
| [Developer guide](docs/developer-guide.md) | Architecture, repository layout, tests, conventions |

An HTML version of this page, with a contents rail and light and dark themes, is in [README.html](README.html). Open it from a checkout.
