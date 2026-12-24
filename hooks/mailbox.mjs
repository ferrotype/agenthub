#!/usr/bin/env node
/**
 * agenthub mailbox — lets the hub wake an IDLE Claude Code session.
 *
 * Installed as an async + asyncRewake command hook on SessionStart and Stop (Claude Code only).
 * Claude Code starts it in the background and keeps the session idle; this process long-polls
 * the hub for a message addressed to the session. When one arrives it exits with code 2 and the
 * message on stderr, which Claude Code treats as "wake up and handle this" (asyncRewake).
 * Without a message it exits 0 quietly before the hook timeout. With `--managed` (the hooks of a hub-launched
 * one-shot `claude -p`) the hub also ends it as soon as a Stop returns without a continuation (410 `final`), so the
 * exiting CLI does not wait for it.
 *
 *   node mailbox.mjs claude [--managed]
 */
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';

const agent = process.argv[2] || 'claude';
const hubUrl = new URL(process.env.AGENTHUB_URL || process.env.AGENT_HUB_URL || 'http://127.0.0.1:4777');
const token = process.env.AGENTHUB_TOKEN || process.env.AGENT_HUB_TOKEN || '';
const totalSecs = Number(process.env.AGENTHUB_MAILBOX_TOTAL_SECONDS || process.env.AGENT_HUB_MAILBOX_TOTAL_SECONDS);
const DEADLINE_MS = (Number.isFinite(totalSecs) && totalSecs > 0 ? totalSecs : 20 * 3600) * 1000; // stay well under the hook timeout
const POLL_MS = 20 * 60 * 1000;
const retrySecs = Number(process.env.AGENTHUB_MAILBOX_RETRY_SECONDS);
const RETRY_MS = (Number.isFinite(retrySecs) && retrySecs >= 0 ? retrySecs : 90) * 1000; // how long to wait for a restarting hub
const STARTUP_GRACE_MS = 15_000; // SessionStart's synchronous hook may revive an ended session after this poller starts
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

let input = {};
try { const raw = fs.readFileSync(0, 'utf8'); input = raw.trim() ? JSON.parse(raw) : {}; } catch { /* ignore */ }
// Managed launches own these hooks only for their exact runtime session. Other sessions
// (including a nested manual CLI) keep their installed hooks. Never suppress Notification.
if (agent === 'claude' && process.env.AGENTHUB_MANAGED_HOOK_SESSION
    && process.env.AGENTHUB_MANAGED_HOOK_SESSION === input.session_id
    && input.hook_event_name !== 'Notification' && !process.argv.includes('--managed')) process.exit(0);

if (!input.session_id) process.exit(0);
const sid = `${agent}:${input.session_id}`;
const managed = process.argv.includes('--managed');
// The Claude process this listener belongs to. It can outlive that process.
const claudePid = /^\d+$/.test(process.env.CLAUDE_PID || '') ? process.env.CLAUDE_PID : null;
/**
 * Ends this listener once that process is gone (killed): a message would wake nobody. The hub gives it none either, but
 * cannot always tell: it knows only the latest process of a conversation, and it cannot see one in a container.
 */
function endWithClaude() {
  if (!claudePid) return;
  try { process.kill(Number(claudePid), 0); } catch (err) { if (err.code === 'ESRCH') process.exit(0); }
}
// This listener, in all its polls. It ends once it has a text, so when it asks again the hub knows that it never got one.
const self = crypto.randomUUID();
const started = Date.now();

function poll(waitMs) {
  return new Promise((resolve) => {
    const req = http.request({
      host: hubUrl.hostname, port: hubUrl.port || 80, method: 'GET',
      path: `/mailbox/${encodeURIComponent(sid)}?wait=${waitMs}&listener=${self}${managed ? '&managed=1' : ''}${claudePid ? `&pid=${claudePid}` : ''}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('error', () => resolve({ ok: false, error: true })); // the hub stopped in the middle of its answer
      res.on('end', () => {
        if (res.statusCode === 200) { try { resolve({ ok: true, data: JSON.parse(body) }); } catch { resolve({ ok: false }); } }
        else if (res.statusCode === 204) resolve({ ok: true, data: null });
        else { let final = false; try { final = JSON.parse(body)?.final === true; } catch { /* no body */ } resolve({ ok: false, status: res.statusCode, final }); }
      });
    });
    req.on('error', () => resolve({ ok: false, error: true }));
    req.end();
  });
}

let downSince = null;
let notFound = 0;
setInterval(endWithClaude, 2000).unref(); // a poll can last 20 minutes
for (;;) {
  endWithClaude();
  const left = DEADLINE_MS - (Date.now() - started);
  if (left < 5000) process.exit(0);
  const r = await poll(Math.min(POLL_MS, left - 2000));
  if (!r.ok) {
    if (r.status === 409) process.exit(0);                                              // replaced by a newer poller
    if (r.status === 410) {
      if (r.final || Date.now() - started >= STARTUP_GRACE_MS) process.exit(0);         // final: this one-shot CLI's turn is over                    // still ended after SessionStart had time to run
      await sleep(500);
      continue;
    }
    if (r.status === 404) { notFound += 1; if (notFound > 5) process.exit(0); await sleep(1000); continue; } // our SessionStart may not have landed yet
    if (r.status) process.exit(0);                                                      // any other answer: give up quietly
    downSince ??= Date.now();                                                           // unreachable: the hub may be restarting
    if (Date.now() - downSince >= RETRY_MS) process.exit(0);
    await sleep(Math.min(5000, 1000 + (Date.now() - downSince) / 10));
    continue;
  }
  downSince = null; notFound = 0;
  if (r.data && r.data.text) {
    process.stderr.write(r.data.text, () => process.exit(2));            // exit 2 + stderr = wake the session with this text
    await new Promise(() => {});                                         // wait for the flush callback
  }
  // 204: nothing yet, poll again
}
