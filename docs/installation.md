# Installation

How to install the hub, connect your agents and verify the result.

[Requirements](#requirements) · [Hub](#hub) · [Hooks](#hooks) · [Sessions without hooks](#sessions-without-hooks) · [MCP server](#mcp-server) · [The agenthub command](#the-agenthub-command) · [Uninstall](#uninstall)

## Requirements

| Need | Version or note |
| --- | --- |
| Node | 22.19 or later. The managed launchers require Node 24. |
| Agents | Claude Code, Codex CLI or the ChatGPT desktop app, at least one |
| git | For repository status, worktrees and branch reviews |
| `gh` | Optional, for pull request details |

## Hub

```bash
npm install
npm start
```

The hub listens on <http://127.0.0.1:4777>. `npm start` loads `.env` when it exists.

Check it:

```bash
curl http://127.0.0.1:4777/healthz
```

## Hooks

Hooks are how the hub sees your sessions and reaches them. Install them for all projects or for one.

| Command | Effect |
| --- | --- |
| `node install.mjs` | Install for Claude Code and Codex, for all projects |
| `node install.mjs --project /path/to/repo` | Install for sessions started in that folder only |
| `node install.mjs --claude` | Claude Code only |
| `node install.mjs --codex` | Codex only |
| `node install.mjs --no-mailbox` | Skip the Claude mailbox poller |
| `node install.mjs --dry-run` | Print what would change |
| `node install.mjs --uninstall` | Remove the entries it added. With a custom `AGENTHUB_HOME`, it finds them only if the path contains `agenthub/hooks`. |

`npm run install-hooks` runs the same script.

**Upgrading hooks.** Restarting the hub reloads the server. Run `node install.mjs` again after a hook update to refresh both the installed scripts and the events each client reports. Repeat your original scope and mailbox flags, such as `--claude`, `--project <dir>` or `--no-mailbox`.

Start a new local session to pick up the registrations. If the client requests hook review, check the commands against the installed paths below before accepting them.

**What it writes**

| Path | Content |
| --- | --- |
| `~/.agenthub/hooks/hook-client.mjs` | Copy of the hook client, so the config never points into a checkout |
| `~/.agenthub/hooks/mailbox.mjs` | Copy of the Claude mailbox poller |
| `~/.claude/settings.json` | Claude Code hook entries |
| `~/.codex/hooks.json` | Codex hook entries |

- A timestamped `.agent-hub.bak.<time>` backup goes next to each config file before it changes.
- With `--project <dir>`, the config files are `<dir>/.claude/settings.json` and `<dir>/.codex/hooks.json`.
- Hook commands name the Node that ran the installer. Reinstall after removing that Node.

**Events installed**

| Event | Claude Code | Codex | Why |
| --- | --- | --- | --- |
| `SessionStart` | yes | yes | Registers the session |
| `UserPromptSubmit` | yes | yes | Records the prompt, injects queued messages |
| `PostToolUse` | yes | yes | Reports tool use |
| `Notification` | yes | | Reports permission prompts |
| `Stop` | yes | yes | Records the turn and can wait for the next instruction |
| `StopFailure` | yes | | Reports a turn that ended with an API error |
| `Interrupt` | yes | yes | Notes the interrupted turn |
| `SubagentStart` | yes | yes | Records a native worker starting under the parent session |
| `SubagentStop` | yes | yes | Records a native worker stopping without advancing the parent flow |
| `SessionEnd` | yes | yes | Tells the hub the session ended |

On Claude Code, the mailbox poller also runs on `SessionStart` and `Stop`.

**First run per tool**

| Tool | What to do |
| --- | --- |
| Claude Code | New sessions report right away, in the desktop app and the terminal. Restart running ones to get hooks. |
| Codex CLI | The next start shows *Hooks need review*. Choose *Trust all and continue*. |
| `codex exec` | Pass `--dangerously-bypass-hook-trust` for non-interactive runs. |
| ChatGPT desktop app | A *Review hooks* dialog lists the hooks. Choose *Allow all*. New local threads report from their first turn. |

**Good to know**

- If the hub is down, hooks exit silently and the agents carry on.
- Hooks installed both for all projects and for one fire twice. The hub ignores the duplicate.
- Threads that run in the cloud never run local hooks.
- The app's helper threads and Codex sub-agent threads are marked as helpers and left out of the lists.

**Is a hook firing?**

```bash
touch ~/.agenthub/hooks.debug
```

Each hook then appends a line to `~/.agenthub/hooks.log`. Remove `hooks.debug` to stop. `AGENTHUB_HOOK_DEBUG=1` does the same for one process.

## Sessions without hooks

The hub also finds sessions that never ran a hook, so you can see them and bind them to a run.

| Source | What it gives | How often |
| --- | --- | --- |
| `~/.claude/sessions` | Live Claude Code sessions with name and busy or idle state | Every 5 s |
| `~/.codex/state_<n>.sqlite` | Every unarchived Codex thread in the desktop app's catalog | Every 30 s |
| `~/.codex/sqlite/state_<n>.sqlite` | The same, for older builds and the CLI | Every 30 s |
| `~/.codex/sessions` | Rollout files from the last 3 days, as a fallback and for threads not in a catalog | Every 30 s |
| `~/.codex/session_index.jsonl` | Thread titles | Every 5 s |

- Catalogs are opened read-only, and only thread metadata is read, never messages.
- `AGENTHUB_CODEX_DISCOVER_DAYS` sets the rollout window. `0` turns all Codex discovery off.
- A discovered thread becomes live when one of its hooks fires.
- Discovery does not bring back a forgotten thread; its own hooks do. Forks you made stay listed.
- A thread's name is the one you set in AgentHub, else the catalog's, else the index title, else the first line of its first prompt.
- A session Codex archives is hidden from the lists until it is unarchived or its hooks fire again.
- A message to an idle discovered thread goes into Codex's own per-thread queue. One marked ended waits in the hub's outbox for its next prompt.

## MCP server

The MCP server gives agents the [`agenthub_*` tools](mcp-tools.md). Flow roles use it to hand artifacts over by id, and sessions use it to [delegate](delegation.md). Install it per client:

```bash
node cli/agenthub.mjs mcp install --client codex
```

| `--client` | Reaches | What it writes |
| --- | --- | --- |
| `codex` | Codex CLI, ChatGPT/Codex app | `[mcp_servers.agenthub]` in `~/.codex/config.toml` |
| `claude-code` | Claude Code | `claude mcp add --scope user` |
| `claude-desktop` | Claude desktop | `mcpServers.agenthub` in `claude_desktop_config.json`; restart the app |

**Commands**

| Command | Purpose |
| --- | --- |
| `agenthub mcp install --client <client>` | Install or upgrade |
| `agenthub mcp status --client <client>` | What is installed, and whether the hub accepts it |
| `agenthub mcp doctor --client <client>` | Status, plus starting the installed bridge as the client would |
| `agenthub mcp uninstall --client <client>` | Remove exactly the entry it wrote |
| `agenthub mcp credential` | Install the bridge and credential without touching a client |

**Options**

| Option | Applies to | Meaning |
| --- | --- | --- |
| `--scope user\|local` | `claude-code` | Where the entry lives; default `user`. Project scope is refused. |
| `--project <dir>` | `--scope local` | The folder the entry applies to |
| `--dry-run` | all | Print the change, write nothing |
| `--json` | all | Machine-readable output |
| `--hub-url <url>` | all | Default: the installed profile's URL, else `http://127.0.0.1:4777` |
| `--home <dir>` | all | Default `$AGENTHUB_HOME`, else `~/.agenthub` |
| `--force` | `install`, `uninstall` | Rewrite or remove an entry of ours that was changed by hand |
| `--headless` | `status`, `doctor` | Add the [tool grant audit](delegation.md#headless-permissions) |
| `--cwd <dir>` | with `--headless` | Folder to audit project settings for |

**What it installs under `<AGENTHUB_HOME>/mcp`**

| File | Purpose |
| --- | --- |
| `agenthub-mcp.mjs` | The stdio bridge, copied so clients never depend on a checkout |
| `agenthub-node` | Launcher that picks Node 24 (not on native Windows) |
| `profiles/local.json` | `{ hubUrl, credentialFile }` |
| `client.token` | The client credential, mode 0600; it never enters an agent prompt |
| `install.json` | Manifest of each entry written |

The hub re-reads `client.token` when it changes, so installing needs no hub restart.

**Node selection by the launcher, in order**

1. `node` on PATH, if it is Node 24
2. The newest locally installed Node 24 through nvm
3. `AGENTHUB_NODE`, then common Homebrew, Volta and asdf locations
4. The Node that ran the installer, if it is still Node 24

It never downloads Node. Native Windows starts Node directly.

**Existing entries**

| Situation | Result |
| --- | --- |
| Your own `agenthub` entry | Reported, never overwritten (exit 3) |
| Our entry, with settings you added | Upgrades rewrite only the command and args; your settings stay |
| Our entry, command or args changed by hand | Reported (exit 3); `--force` rewrites them |
| Uninstalling an entry that carries your settings | Codex and Claude desktop: reported (exit 3); `--force` removes it all. Claude Code: removed. |
| A value the installer cannot read | Never rewritten; fix it by hand. `uninstall --force` removes the Codex table. |

**What `doctor` reports**

| Line | Meaning |
| --- | --- |
| `installed` | The entry is in the client's configuration |
| `hub reachable` | The hub answered at the profile's URL |
| `credential accepted` | The hub accepts `client.token` |
| `client loaded` | Only Claude Code reports this |
| `sessions verified` | Active role handles |
| `restart required` | When this client picks up a change |
| `bridge self-test` | The installed bridge starts and completes a handshake |
| `minimal-PATH startup` | The same, with the PATH a GUI app gets |

The bridge checks fail when it read another home's credential, its profile points at a different hub, or stdout carried anything but protocol.

**Exit codes**

| Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | A check failed |
| `2` | Bad usage, or the headless audit is unknown or not applicable |
| `3` | Conflict with an existing entry or an unreadable config file |
| `4` | The `claude` command is not on PATH |

**Upgrade**

After updating the checkout:

1. Restart the hub.
2. [Refresh the hooks](#hooks) with `node install.mjs` and the flags you used for the original installation.
3. Run `agenthub mcp install --client <client>` for each client. The bridge is an installed copy too.
4. Connect again. A new session does it by itself. In an open Claude conversation, open `/mcp` when it is idle and choose Reconnect for agenthub. The Codex app holds one connection for all its threads: restart it.

Existing connections keep their original capabilities. To use a new capability, such as `agenthub_instruction_read`, a session needs a fresh enrollment.

The [session tools](session-collaboration.md), such as `agenthub_session_find`, need bridge 0.14.0 and no enrollment. A client keeps the bridge it started with, so steps 3 and 4 decide when a session has them:

| Sign | Meaning |
| --- | --- |
| `agenthub mcp status` notes `the installed bridge is <version>, this checkout has <version>` | Step 3 is missing for that client |
| A session's hook context says the installed AgentHub tools are too old | The same, seen by the hub: that session gets no proof until its app runs the new bridge |
| A partner's [`replyChannel`](api.md#caller-identity) is `unavailable` | Its app has no bridge with the session tools: do steps 3 and 4 for that client. An app that had no agenthub entry before must be restarted. |
| A partner's `replyChannel` is `unverified` | The bridge is installed, and the session has not used it yet. If it does not find the tools, do step 4 there. |

The hub migrates its database when it starts.

## The agenthub command

Without any setup, run the CLI from the checkout:

```bash
node cli/agenthub.mjs help
```

To put `agenthub` on your PATH, link the launcher. It needs Node 24.

```bash
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/cli/agenthub-nvm.sh" "$HOME/.local/bin/agenthub"
agenthub version
```

| Command | Purpose |
| --- | --- |
| `agenthub [start]` | Start the hub. Through the launcher, it loads the package's `.env`. |
| `agenthub mcp …` | See [MCP server](#mcp-server) |
| `agenthub mcp serve [--home <dir>] [--profile <name>]` | Run the bridge on stdio |
| `agenthub artifact publish --file <json> --handle <handle>` | Publish an artifact from a file. Also takes `--execution`, `--schema`, `--parent`, `--key`, `--profile`. |
| `agenthub instruction read --db <archive> --session <id> --ids <id,id>` | Read an archived instruction. Also takes `--offset`, `--limit`. |
| `agenthub help` | List commands |
| `agenthub version` | Print the version |

`AGENTHUB_PACKAGE_DIR` overrides where the launcher finds the package. To start the hub from launchd, see [launchd.md](launchd.md).

## Uninstall

```bash
node install.mjs --uninstall
node cli/agenthub.mjs mcp uninstall --client codex
```

Repeat the second command for each client you installed. Your data stays in `~/.agenthub`; delete that folder to remove it.
