#!/usr/bin/env node
/**
 * agenthub hook client — shared by Claude Code and Codex CLI.
 *
 * Both tools run this as a `command` hook: they pipe the hook's JSON input on
 * stdin and read an optional JSON decision from stdout. This script forwards
 * the input to the local hub and relays the hub's answer back verbatim.
 *
 *   node hook-client.mjs claude      # from ~/.claude/settings.json
 *   node hook-client.mjs codex       # from ~/.codex/hooks.json
 *
 * Design rules:
 *  - never fail the agent: any hub error -> exit 0 with empty output
 *  - no client-side timeout: the hub decides how long a Stop hook is held
 *    (the agent's own per-hook `timeout` is the hard upper bound)
 *  - uses node:http (not fetch) so long-polls are not cut by undici's
 *    300s headersTimeout
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const agent = process.argv[2];
if (agent !== 'claude' && agent !== 'codex') {
  process.stderr.write('usage: hook-client.mjs <claude|codex>\n');
  process.exit(0);
}

const hubUrl = new URL(process.env.AGENTHUB_URL || process.env.AGENT_HUB_URL || 'http://127.0.0.1:4777');
const token = process.env.AGENTHUB_TOKEN || process.env.AGENT_HUB_TOKEN || '';

let raw = '';
try { raw = fs.readFileSync(0, 'utf8'); } catch { raw = ''; }
let input = {};
try { input = raw.trim() ? JSON.parse(raw) : {}; } catch { input = { raw }; }

// Managed launches own these hooks only for their exact runtime session. Other sessions
// (including a nested manual CLI) keep their installed hooks. Never suppress Notification.
if (agent === 'claude' && process.env.AGENTHUB_MANAGED_HOOK_SESSION
    && process.env.AGENTHUB_MANAGED_HOOK_SESSION === input.session_id
    && input.hook_event_name !== 'Notification' && !process.argv.includes('--managed')) process.exit(0);

// A few environment facts the hooks' JSON does not carry.
const env = {};
// AGENTHUB_LAUNCH_ID: set by the hub on sessions it launched for a flow role (it identifies the launch).
// AGENTHUB_REQUESTED_MODEL: the model the hub asked for when it started this session.
for (const k of ['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_PID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'TERM_PROGRAM', 'TMUX', 'AGENTHUB_LAUNCH_ID', 'AGENTHUB_REQUESTED_MODEL']) {
  if (process.env[k]) env[k] = process.env[k];
}
if (process.ppid) env.PPID = String(process.ppid);

const payload = JSON.stringify({ ...input, hub_agent: agent, hub_env: env, hub_client_version: 1 });

// Opt-in trace for "are my hooks even firing?": touch ~/.agenthub/hooks.debug (or set AGENTHUB_HOOK_DEBUG=1)
// and every invocation appends one line to ~/.agenthub/hooks.log.
const HUB_HOME = process.env.AGENTHUB_HOME || process.env.AGENT_HUB_HOME || path.join(os.homedir(), '.agenthub');
const DEBUG = process.env.AGENTHUB_HOOK_DEBUG === '1' || fs.existsSync(path.join(HUB_HOME, 'hooks.debug'));
function trace(msg) {
  if (!DEBUG) return;
  try { fs.appendFileSync(path.join(HUB_HOME, 'hooks.log'), `${new Date().toISOString()} ${agent} ${input.hook_event_name || '?'} ${String(input.session_id || '-').slice(0, 8)} ${msg}\n`); } catch { /* tracing only */ }
}

let attempt = 0;
function post() {
const req = http.request({
  host: hubUrl.hostname,
  port: hubUrl.port || 80,
  path: `/hook/${agent}`,
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  },
  // No socket timeout on purpose; see header comment.
}, (res) => {
  let body = '';
  res.setEncoding('utf8');
  res.on('data', (c) => { body += c; });
  res.on('end', () => {
    const text = body.trim();
    trace(`hub answered ${res.statusCode}${text && text !== '{}' ? ` with ${text.length} chars` : ''}${res.statusCode >= 400 ? `: ${text.slice(0, 120)}` : ''}`);
    if (res.statusCode >= 200 && res.statusCode < 300 && text && text !== '{}') {
      // Only ever print the JSON decision object — both tools parse stdout. Exit once it is flushed (pipes above 64 KiB).
      process.stdout.write(text + '\n', () => process.exit(0));
      return;
    }
    process.exit(0);
  });
});
req.on('error', (err) => {
  trace(`hub unreachable: ${err.code || err.message}`);
  // A hub restart lasts a second or two: retry a Stop briefly (losing one drops a turn from a run, or ends a turn whose
  // held hook was waiting for a peer's answer); other events stay silent and fast. A refused connection is the hub
  // being down; a reset socket ("socket hang up", EPIPE) is a held Stop whose hub went away mid-hold (docs/api.md: Agents).
  if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(err.code) && input.hook_event_name === 'Stop' && attempt < 5) { attempt += 1; setTimeout(post, 100 + 200 * attempt); return; }
  process.exit(0);
});
req.end(payload);
}
try { post(); } catch { process.exit(0); }
