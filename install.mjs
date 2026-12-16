#!/usr/bin/env node
/**
 * Installs (or removes) the agent-hub hooks in both tools' user-level config.
 *
 *   node install.mjs                 # install for Claude Code + Codex
 *   node install.mjs --uninstall
 *   node install.mjs --claude | --codex   (only one tool)
 *   node install.mjs --dry-run       # print what would change
 *   node install.mjs --project <dir> # project-local instead: <dir>/.claude/settings.json and <dir>/.codex/hooks.json
 *
 * Claude Code: ~/.claude/settings.json  → "hooks"
 * Codex:       ~/.codex/hooks.json      → "hooks"   (Codex then asks once to trust the new hooks)
 * A timestamped backup of each file is written next to it before it is modified.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// Hook scripts are copied to a stable location so the global config never points into a
// project checkout that may move or be deleted. The hub server can run from anywhere.
const HUB_HOME = process.env.AGENTHUB_HOME || process.env.AGENT_HUB_HOME || path.join(os.homedir(), '.agenthub');
const HOOK_DIR = path.join(HUB_HOME, 'hooks');
const CLIENT = path.join(HOOK_DIR, 'hook-client.mjs');
const NODE = process.execPath;
const MARKER = /agent-?hub[\\/]+hooks[\\/]+(hook-client|mailbox)\.mjs/; // every command we install contains this
const args = new Set(process.argv.slice(2));
const uninstall = args.has('--uninstall');
const dry = args.has('--dry-run');
const only = args.has('--claude') ? 'claude' : args.has('--codex') ? 'codex' : null;
const argv = process.argv.slice(2);
const projectIdx = argv.indexOf('--project');
const PROJECT = projectIdx >= 0 ? path.resolve(argv[projectIdx + 1] || '.') : null;
const CLAUDE_FILE = PROJECT ? path.join(PROJECT, '.claude', 'settings.json') : path.join(os.homedir(), '.claude', 'settings.json');
const CODEX_FILE = PROJECT ? path.join(PROJECT, '.codex', 'hooks.json') : path.join(os.homedir(), '.codex', 'hooks.json');

const MAILBOX = path.join(HOOK_DIR, 'mailbox.mjs');
const cmd = (agent) => `"${NODE}" "${CLIENT}" ${agent}`;
const hook = (agent, extra = {}) => ({ type: 'command', command: cmd(agent), ...extra });
// Claude only: background mailbox poller that can wake an idle session (asyncRewake, exit 2).
const mailboxHook = { type: 'command', command: `"${NODE}" "${MAILBOX}" claude`, async: true, asyncRewake: true, timeout: 86400, statusMessage: 'agenthub: mailbox (waits in the background for messages from the hub)' };

// Event → handler options. Stop is the long one: it is held while a paired partner works.
// Native sub-agents are only observed (recorded under their parent session); the hub never answers these with context or a decision.
const SUBAGENT_EVENTS = {
  SubagentStart: { timeout: 5, statusMessage: 'agenthub: notes a native sub-agent start' },
  SubagentStop: { timeout: 5, statusMessage: 'agenthub: notes a native sub-agent stop' },
};
const CLAUDE_EVENTS = {
  SessionStart: { timeout: 10, statusMessage: 'agenthub: registers this session with the local hub' },
  UserPromptSubmit: { timeout: 10, statusMessage: 'agenthub: records the prompt and injects queued partner messages' },
  PostToolUse: { timeout: 10, async: true, statusMessage: 'agenthub: reports tool use to the local hub' },
  Notification: { timeout: 5, async: true, statusMessage: 'agenthub: reports permission prompts to the local hub' },
  Stop: { timeout: 3600, statusMessage: 'agenthub: syncing turn (waits here while a paired partner works)' },
  StopFailure: { timeout: 5, statusMessage: 'agenthub: tells the hub the turn ended on an API error' },
  Interrupt: { timeout: 3, statusMessage: 'agenthub: notes the interrupted turn' },
  ...SUBAGENT_EVENTS,
  SessionEnd: { timeout: 5, statusMessage: 'agenthub: tells the hub this session ended' },
};
const CODEX_EVENTS = {
  SessionStart: { timeout: 10, statusMessage: 'agenthub: registers this session with the local hub' },
  UserPromptSubmit: { timeout: 10, statusMessage: 'agenthub: records the prompt and injects queued partner messages' },
  PostToolUse: { timeout: 10, async: true, statusMessage: 'agenthub: reports tool use to the local hub' },
  Stop: { timeout: 3600, statusMessage: 'agenthub: syncing turn (waits here while a paired partner works)' },
  ...SUBAGENT_EVENTS,
  Interrupt: { timeout: 3, statusMessage: 'agenthub: notes the interrupted turn' },
  SessionEnd: { timeout: 3, statusMessage: 'agenthub: tells the hub this session ended' },
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return {}; throw new Error(`${file} is not valid JSON (${e.message}); fix or move it first`); }
}

function stripOurs(hooks) {
  const out = {};
  for (const [event, groups] of Object.entries(hooks || {})) {
    const kept = (groups || []).map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !(typeof h.command === 'string' && MARKER.test(h.command))) })).filter((g) => g.hooks.length > 0);
    if (kept.length) out[event] = kept;
  }
  return out;
}

function apply(file, agent, events) {
  const data = readJson(file);
  const hooks = stripOurs(data.hooks);
  if (!uninstall) {
    for (const [event, opts] of Object.entries(events)) {
      const handlers = [hook(agent, opts)];
      if (agent === 'claude' && (event === 'SessionStart' || event === 'Stop') && !args.has('--no-mailbox')) handlers.push(mailboxHook);
      hooks[event] = [...(hooks[event] || []), { hooks: handlers }];
    }
  }
  const next = { ...data, hooks };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (dry) { console.log(`--- ${file} (dry run) ---\n${text}`); return; }
  if (fs.existsSync(file)) {
    const bak = `${file}.agent-hub.bak.${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, bak);
    console.log(`backup: ${bak}`);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  fs.writeFileSync(file, text);
  console.log(`${uninstall ? 'removed agent-hub hooks from' : 'installed agent-hub hooks in'} ${file}`);
}

if (!uninstall && !dry) {
  fs.mkdirSync(HOOK_DIR, { recursive: true });
  for (const f of ['hook-client.mjs', 'mailbox.mjs']) fs.copyFileSync(path.join(ROOT, 'hooks', f), path.join(HOOK_DIR, f));
  console.log(`hook scripts copied to ${HOOK_DIR}`);
}
if (!only || only === 'claude') apply(CLAUDE_FILE, 'claude', CLAUDE_EVENTS);
if (!only || only === 'codex') apply(CODEX_FILE, 'codex', CODEX_EVENTS);

if (!uninstall && !dry) {
  console.log(`
Next steps
  1. Start the hub:            node ${path.join(ROOT, 'server', 'core', 'hub.mjs')}      (UI: http://127.0.0.1:4777)
  2. Claude Code:              new sessions report automatically (already-running sessions appear from the live registry; restart them to get hooks).
  3. Codex:                    start \`codex\`; it shows "Hooks need review" once → choose "Trust all and continue".
                               Non-interactive: \`codex exec --dangerously-bypass-hook-trust …\`.
`);
}
