# Running AgentHub with launchd

Use a stable installed command as launchd's entry point. Package files beneath
`server/` are implementation details. The public Node executable is declared by
`package.json`'s `bin.agenthub` field.

`cli/agenthub-nvm.sh` supplies a user-level launcher. It first checks whether
`node` on PATH runs Node 24. If so, it uses that installation without loading nvm.
Otherwise it initializes `$NVM_DIR/nvm.sh` explicitly and selects the newest
**locally installed Node 24**. If neither is available, it checks common Homebrew,
Volta and asdf locations (`AGENTHUB_NODE` can name another Node executable). It reads the package's public executable from
`package.json` and replaces itself with Node using `exec`. Selection happens on
each invocation, including each launchd restart. It does not download Node or
load interactive shell profiles. No absolute or versioned Node path is required.
The installed launcher path is absolute so launchd can find it with a minimal PATH.

On macOS/Linux, `agenthub mcp install` installs the same Node selection policy
inside `<AGENTHUB_HOME>/mcp/agenthub-node`. Client configuration names that stable
launcher and the installed bridge, not a Node patch or checkout path. Re-run
`agenthub mcp install --client <client>` to upgrade an existing managed entry;
user-added settings are preserved. The installed MCP launcher also records the installer's
Node executable as a last resort for GUI clients using other Node managers. It validates
that fallback is still Node 24; PATH and nvm always take precedence. `mcp doctor`
checks startup with both the current environment and a minimal GUI PATH. Start a
fresh client session afterward.
Native Windows retains its existing direct Node startup; nvm-sh is POSIX-only.

These managed launchers deliberately select major version 24. The package itself
continues to support Node >=22.19 when invoked directly. Hook installation is
separate: `install.mjs` still records its Node executable in hook commands; these
launcher changes do not migrate existing hooks.

From the checkout, create the installed command (preserve any existing command
before replacing it):

```sh
mkdir -p "$HOME/.local/bin"
ln -s "$PWD/cli/agenthub-nvm.sh" "$HOME/.local/bin/agenthub"
"$HOME/.local/bin/agenthub" version
```

The symlink lets the launcher find its package without embedding the checkout
path. `AGENTHUB_PACKAGE_DIR` can override that package location; `NVM_DIR` defaults
to `$HOME/.nvm`. Starting the server loads that package's `.env` with Node's
`--env-file-if-exists`; explicit environment variables take precedence.

In `~/Library/LaunchAgents/com.cristian.agenthub.plist`, set `ProgramArguments` to
the **absolute installed launcher path** followed by `start`, for example:

```xml
<key>ProgramArguments</key>
<array>
  <string>/Users/YOU/.local/bin/agenthub</string>
  <string>start</string>
</array>
```

Use the actual home path: launchd does not expand the example's `YOU` or `$HOME`.
Keep `RunAtLoad`, `KeepAlive`, the working directory, log locations and other
settings appropriate to the installation. The job's PATH should include the user's
CLI locations and system tools; the launcher adds the selected Node's bin directory.
Validate the plist, then reload it with `launchctl bootout` and `launchctl bootstrap`
in the user's GUI domain. Reloading closes held connections; clients reconnect.

The launcher exports `AGENTHUB_COMMAND` as its installed path. The hub uses
that executable for generated archive-reader commands:

```sh
agenthub instruction read --db /path/to/state.db --session claude:SESSION --ids 123,124 --offset 0 --limit 12000
```

`AGENTHUB_COMMAND` is one executable path, with no shell arguments. A checkout
started directly with Node instead generates a command using its declared public
CLI entry point. Both forms call the same read-only reader, preserve Unicode
chunk boundaries, and fail without partial output if any message is unavailable.
The command does not start the hub, create its home, or run database migrations.
`server/core/read-instruction.mjs` remains a compatibility entry for commands issued
before the public CLI; new instructions do not expose that implementation path.

For an oversized instruction addressed to a connected MCP role or agent, the hub
instead names `agenthub_instruction_read` and archived message IDs. The tool reads
through the authenticated hub API, checks role/agent scope, and returns up to
12000 Unicode characters plus `nextOffset`, `totalChars`, and the full SHA-256.
No shell or database path is needed by that agent. Enrollment, revoked/ended
handles, terminal prompts, or mixed batches that no single handle can read use the CLI
fallback. Batches above 262144 UTF-16 units also use that fallback. Smaller batches
are cached briefly with a bounded cache; each page still rechecks scope.
Fetching pages does not acknowledge peer deliveries or complete flow steps.
