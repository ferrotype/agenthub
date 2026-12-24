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
import crypto from 'node:crypto';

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
// The end of a `claude mcp ...` command that our installer or doctor ran (cli/mcp-install.mjs): there was no conversation.
if (agent === 'claude' && process.env.AGENTHUB_NO_CONVERSATION === '1' && String(input.hook_event_name).toLowerCase() === 'sessionend') process.exit(0);

// A few environment facts the hooks' JSON does not carry.
const env = {};
// AGENTHUB_LAUNCH_ID: set by the hub on sessions it launched for a flow role (it identifies the launch).
// AGENTHUB_REQUESTED_MODEL: the model the hub asked for when it started this session.
for (const k of ['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_HOST_SESSION_ID', 'CLAUDE_PID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'TERM_PROGRAM', 'TMUX', 'AGENTHUB_LAUNCH_ID', 'AGENTHUB_REQUESTED_MODEL']) {
  if (process.env[k]) env[k] = process.env[k];
}
if (process.ppid) env.PPID = String(process.ppid);

// Opt-in trace for "are my hooks even firing?": touch ~/.agenthub/hooks.debug (or set AGENTHUB_HOOK_DEBUG=1)
// and every invocation appends one line to ~/.agenthub/hooks.log.
const HUB_HOME = process.env.AGENTHUB_HOME || process.env.AGENT_HUB_HOME || path.join(os.homedir(), '.agenthub');

// Events this client could not hand over (the hub stayed unreachable through its retries) are counted in
// hooks-dropped.jsonl and reported with the next event that reaches the hub (hub_dropped), so losses are visible. The
// hub also learns from it which answer never arrived, when it stopped while it wrote one.
const DROPS = path.join(HUB_HOME, 'hooks-dropped.jsonl');
let reporting = null; let dropped = [];
try {
  reporting = `${DROPS}.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  fs.renameSync(DROPS, reporting); // atomic: one client reports each recorded drop
  dropped = fs.readFileSync(reporting, 'utf8').split('\n').filter(Boolean).slice(-200).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
} catch { reporting = null; }
function recordDrop(code) {
  try {
    const lines = [...dropped, { event: String(input.hook_event_name || '?').slice(0, 64), agent, at: Date.now(), code: String(code || 'error').slice(0, 40), id: eventId, session: input.session_id }].map((d) => JSON.stringify(d)).join('\n');
    fs.appendFileSync(DROPS, `${lines}\n`);
    if (reporting) fs.rmSync(reporting, { force: true });
  } catch { /* counting only */ }
}

// One id for this event across retries: the hub answers a retry of an event it already handled with that answer
// instead of handling it again (docs/api.md: Hooks).
const eventId = crypto.randomUUID();
const payload = JSON.stringify({ ...input, hub_agent: agent, hub_env: env, hub_client_version: 2, hub_event_id: eventId, ...(dropped.length ? { hub_dropped: dropped } : {}) });
const DEBUG = process.env.AGENTHUB_HOOK_DEBUG === '1' || fs.existsSync(path.join(HUB_HOME, 'hooks.debug'));
function trace(msg) {
  if (!DEBUG) return;
  try { fs.appendFileSync(path.join(HUB_HOME, 'hooks.log'), `${new Date().toISOString()} ${agent} ${input.hook_event_name || '?'} ${String(input.session_id || '-').slice(0, 8)} ${msg}\n`); } catch { /* tracing only */ }
}

let attempt = 0;
function post() {
  let settled = false;
  function interrupted(err) {
    if (settled) return;
    settled = true;
    trace(`hub unreachable: ${err.code || err.message}`);
    // Transient connection errors are retried a bounded number of times with the same event id, so the hub handles the
    // event at most once: a refused connection is the hub being down (a restart lasts a second or two); a reset socket
    // ("socket hang up", EPIPE) is a full accept queue under a burst, or a held Stop whose hub went away mid-hold
    // (docs/api.md: Agents). A Stop gets more attempts (losing one drops a turn from a run); other events stay fast.
    const max = input.hook_event_name === 'Stop' ? 5 : 3;
    if (['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(err.code) && attempt < max) { attempt += 1; setTimeout(post, (input.hook_event_name === 'Stop' ? 100 + 200 * attempt : 25 * 2 ** attempt) + Math.floor(Math.random() * 50)); return; }
    recordDrop(err.code || err.message);
    process.exit(0);
  }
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
    // A reset after headers reaches the response stream. Keep this event id until the entire decision arrives.
    res.on('error', interrupted);
    res.on('end', () => {
      if (settled) return;
      settled = true;
      const text = body.trim();
      trace(`hub answered ${res.statusCode}${text && text !== '{}' ? ` with ${text.length} chars` : ''}${res.statusCode >= 400 ? `: ${text.slice(0, 120)}` : ''}`);
      if (reporting) { try { fs.rmSync(reporting, { force: true }); } catch { /* reported */ } }
      if (res.statusCode >= 200 && res.statusCode < 300 && text && text !== '{}') {
        // Only ever print the JSON decision object — both tools parse stdout. Exit once it is flushed (pipes above 64 KiB).
        process.stdout.write(text + '\n', () => process.exit(0));
        return;
      }
      process.exit(0);
    });
  });
  req.on('error', interrupted);
  req.end(payload);
}
try { post(); } catch { process.exit(0); }
