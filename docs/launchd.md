# Running AgentHub with launchd and nvm

Use a stable installed command as launchd's entry point. Package files beneath
`server/` are implementation details. The public Node executable is declared by
`package.json`'s `bin.agenthub` field.

For an nvm installation, `cli/agenthub-nvm.sh` supplies a user-level launcher.
It initializes `$NVM_DIR/nvm.sh` explicitly, selects the newest **locally installed
Node 24**, reads the package's public executable from `package.json`, and replaces
itself with Node using `exec`. Selection happens on each invocation, including
each launchd restart. It does not download Node or load interactive shell profiles.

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

The nvm launcher exports `AGENTHUB_COMMAND` as its installed path. The hub uses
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
