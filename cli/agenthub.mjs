#!/usr/bin/env node
/**
 * The `agenthub` command.
 *
 *   agenthub                                   start the hub (same as node server/core/hub.mjs)
 *   agenthub mcp install --client <codex|claude-code|claude-desktop> [--scope user|local] [--project <dir>] [--dry-run]
 *   agenthub mcp status|doctor --client <…>    installed, hub reachable, credential accepted, client loaded, sessions verified
 *   agenthub mcp uninstall --client <…> [--scope …] [--project <dir>]
 *   agenthub mcp serve [--profile local]       run the MCP bridge on stdio (what the clients start)
 *   agenthub artifact publish --file <json> --handle <handle> [--execution <id>] [--schema <id>]
 *
 * The command is parsed before any server code loads: only the start command imports server/core/hub.mjs, which
 * constructs the hub and listens at module top level. Nothing else binds the port or opens the state database.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [cmd, ...rest] = process.argv.slice(2);

const HELP = `agenthub — a local hub for Claude Code and Codex sessions

Commands
  agenthub [start]                                  start the hub (http://127.0.0.1:4777; AGENTHUB_* settings apply)
  agenthub mcp install --client <client> [options]  install the AgentHub MCP server for a client
  agenthub mcp status --client <client> [options]   what is installed and whether the hub accepts it
  agenthub mcp doctor --client <client> [options]   status plus a live check of the installed bridge
  agenthub mcp uninstall --client <client> [options]
  agenthub mcp serve [--home <dir>] [--profile <name>]  run the MCP bridge on stdio
  agenthub artifact publish --file <json> --handle <handle> [--execution <id>] [--schema <id>] [--parent <id>] [--key <idempotency key>]
  agenthub instruction read --db <archive> --session <id> --ids <id,id,...> [--offset <n>] [--limit <n>]
  agenthub help | version

Clients: codex (CLI and the ChatGPT/Codex app share ~/.codex/config.toml), claude-code (claude mcp add; --scope user or local),
claude-desktop (claude_desktop_config.json). Options: --scope user|local, --project <dir> (for local), --dry-run, --json,
--hub-url <url> (default http://127.0.0.1:4777), --home <dir> (default $AGENTHUB_HOME or ~/.agenthub), --force (rewrite or
remove an entry of ours that was changed by hand or carries lines of yours; never one this installer did not write).

For status/doctor: --headless [--cwd <dir>] adds a read-only audit of the delegation and session collaboration tool grants.
It runs no model and never changes permission settings. A configured grant is not verified runtime authorization.
Explicit audit exits: 0 = grants configured and ordinary checks pass; 1 = missing/ask/deny grants or an ordinary
check failed; 2 = unknown/unsupported audit. Without --headless, exit status covers installation and connectivity only.
`;

function fail(msg, code = 2) { process.stderr.write(`agenthub: ${msg}\n`); process.exit(code); }

async function main() {
  if (cmd === undefined || cmd === 'start') { await import(path.join(ROOT, 'server', 'core', 'hub.mjs')); return; }
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') { process.stdout.write(HELP); return; }
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') { const { BRIDGE_VERSION } = await import(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs')); process.stdout.write(`agenthub ${BRIDGE_VERSION}\n`); return; }
  if (cmd === 'mcp') {
    const [sub, ...args] = rest;
    if (sub === 'serve') { const { serve, loadProfile } = await import(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs')); serve({ profile: loadProfile({ name: valueOf(args, 'profile') || 'local', home: valueOf(args, 'home') || undefined }) }); return; }
    if (!['install', 'status', 'doctor', 'uninstall', 'credential'].includes(sub)) fail(`unknown mcp command ${JSON.stringify(sub ?? '')}; one of install, status, doctor, uninstall, serve, credential`);
    const { mcpCommand } = await import(path.join(ROOT, 'cli', 'mcp-install.mjs'));
    const code = await mcpCommand(sub, args);
    process.exit(code);
  }
  if (cmd === 'artifact') {
    const [sub, ...args] = rest;
    if (sub !== 'publish') fail(`unknown artifact command ${JSON.stringify(sub ?? '')}; only publish exists`);
    const { publishFromFile } = await import(path.join(ROOT, 'cli', 'artifact.mjs'));
    process.exit(await publishFromFile(args));
  }
  if (cmd === 'instruction') {
    const [sub, ...args] = rest;
    if (sub !== 'read') fail(`unknown instruction command ${JSON.stringify(sub ?? '')}; only read exists`);
    const { readFromArchive } = await import('./instruction.mjs');
    process.exitCode = readFromArchive(args);
    return;
  }
  fail(`unknown command ${JSON.stringify(cmd)}\n${HELP}`);
}

function valueOf(args, name) { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; }

main().catch((err) => fail(err.message, 1));
