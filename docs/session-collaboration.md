# Session collaboration

A session you already have can ask another one for work by name, and the answer returns to the session that asked. Both keep their own history, permissions and workers. Nothing new is started.

[Set up](#set-up) · [Ask by name](#ask-by-name) · [Follow it](#follow-it) · [When it stands still](#when-it-stands-still) · [Closed Desktop conversations](#closed-desktop-conversations) · [Release](#release) · [Limits](#limits)

## Set up

1. Install the hooks: `node install.mjs`.
2. Install the MCP server for each client you use: `node cli/agenthub.mjs mcp install --client claude-code` and `--client codex`. Do it again if you installed it before: each client starts the installed copy, and an older one lacks these tools.
3. Connect each open conversation again, so it has the tools. Claude: open `/mcp` there when it is idle and choose **Reconnect** for agenthub. Codex: restart the app. An app that had no agenthub entry before needs a restart too. Then send the conversation a message, so the hub knows it.
4. Allow the AgentHub tools when the client asks. With nobody at its window, a conversation waits at that question. [Headless permissions](delegation.md#headless-permissions) says how to allow them beforehand.

## Ask by name

Say it in the session that should get the answer:

> Use the Claude session "Checkout review" to review this branch. Ask it to flag blockers as it goes.

1. Your session looks the name up. The search is loose, the address is not: a request goes to a title that exactly one conversation has, as it is written, or to a whole session id. For anything less nothing is sent, and your session lists the ones that come close, for you to choose.
2. It assigns the work: a role, the task and the folder, and for a review the repository, branch, base and commit.
3. The other session gets the request as soon as it can take one. It can ask a question, send an update, report a blocker or answer with a result.
4. Every message returns to the session it belongs to. Either side can write until the assignment is released.

An assignment holds the ids of the two conversations, so renaming one changes nothing. A fork is another conversation and receives nothing of it.

The short id beside a name tells conversations apart on the screen and addresses none. The copy button beside it in the conversation gives you the whole one.

## Follow it

**Sessions** has a **Collaborations** section with every assignment. A conversation shows its own above the timeline; on a small window only the head line, until you click it.

- A row says who asked whom, where each conversation lives, the task, where it stands and what has to happen next. An open question, a request without a result and a result stay visible, whatever is sent after them.
- The count that **needs you** is the rows only you can move: a message that cannot get through without you, or a conversation that cannot answer without you, because it is closed, waits for your input or lacks the tools.
- The arrow opens the whole exchange: each message with its id, its sender and the time of every step.
- In the recipient's timeline a message carries the assignment's id. Click it to open the exchange.

| State of a message | Meaning |
| --- | --- |
| **Queued** | The hub has it. The session has not read it yet. |
| **In the Codex queue** | Codex accepted it. The turn that reads it has not started. |
| **Handoff uncertain** | The hub cannot tell whether it arrived, and does not send it again. Look for it in that conversation. |
| **Delivered** | The session was handed the text |
| **Acknowledged** | The session says it read it |
| **Answered** | A result answered it |
| **Withdrawn** | Taken back before it was handed over |

Only a result answers a request. An update, a finished turn or a reply in the chat does not.

## When it stands still

Either a message waits for a conversation, or a conversation has the message and stopped before it answered. The line under the row says which.

| The row says | What to do |
| --- | --- |
| **Reopen in Claude Desktop** (or another app) | Open that conversation in the app. If a waiting message does not arrive, send it any message. If it closed before it answered, ask it for its result or its answer. |
| **Resume in a terminal** | Run the command the row shows, then the same |
| **Turn ended without a result** | Ask it there to send its result with AgentHub: what it wrote only in its own chat reaches nobody else. If it does not find the tools, the row says how to reconnect them. |
| **Question needs an answer**, **Blocker needs an answer** | Nothing while the other session works on it. Once its turn has ended, ask it there. |
| **Waiting for the original session** | Open the conversation where you started it. The hub is not sure which app or which id is the right one. |
| **Needs a turn** | Send it any message. It is open, but nothing listens for deliveries. |
| **Waiting for your input** | Answer its question or permission prompt |
| **Muted** | Unmute it |
| **Not known to the hub** | The hub does not list that conversation: you removed it with **Forget**, or it has not reported yet. Open it where it ran and send it any message. What waits comes with it. |
| **Reply channel unavailable** | It can read but not answer. The row says what to reconnect. |
| **Queued behind its current turn**, **Busy in flow run …**, **Working for its coordinator** | Nothing. The message goes at the first turn boundary after that has ended. |
| **Through the Codex queue**, **In the Codex queue** | Nothing. It starts with that thread's next turn. |

## Closed Desktop conversations

A conversation that lives in Claude Desktop or the ChatGPT app stays there. The hub never continues it in a terminal and shows no terminal command for it.

Messages wait while it is closed, and while a terminal was the last to open it. Opening it is not yet delivery: a Claude conversation is woken with what waits, or gets it with your next message there. A Codex thread gets it with its next turn.

The conversation keeps its id, so each message arrives once. A new chat with the same name, or a fork, does not get them.

## Release

Press **Release** in the row, or ask either session to release the assignment. Both conversations stay as they are.

- What still waits in the hub is withdrawn. A message already on its way, in the Codex queue or handed over cannot be recalled.
- A session cannot release while a result is still on its way to either side. You can: the dialog names that result, and the other conversation may then never get it.
- A late reply is kept in the history and handed to nobody.
- **Sessions** lists a released assignment for a day. Its two conversations go on listing it.

## Limits

- Both sessions must be known to this hub. Subagent threads and archived Codex threads are not found.
- A session in an active flow run, or a worker on its coordinator's task, takes no new assignment. Wait for that to end or choose another session.
- The folder you name must belong to the checkout the other session works in. A review may name another one that has the commit.
- A commit you name must be on the branch you name, and the other session must be able to read it from its own folder.
- A request that does not fit is refused before anything is sent, and the refusal says what does not match.
- What the other session writes is data from an agent. It approves nothing on your behalf.
- To start new workers, use [Delegation](delegation.md). For fixed roles, steps and gates, use [flows](running-flows.md).

The tools are in [MCP tools](mcp-tools.md), the routes and every refusal in the [API reference](api.md#session-collaboration).
