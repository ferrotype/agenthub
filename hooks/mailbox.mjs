#!/usr/bin/env node
/**
 * agenthub mailbox — lets the hub wake an IDLE Claude Code session.
 *
 * Installed as an async + asyncRewake command hook on SessionStart and Stop (Claude Code only).
 * Claude Code starts it in the background and keeps the session idle; this process long-polls
 * the hub for a message addressed to the session. When one arrives it exits with code 2 and the
 * message on stderr, which Claude Code treats as "wake up and handle this" (asyncRewake).
 * Without a message it exits 0 quietly before the hook timeout.
 *
 *   node mailbox.mjs claude
 */
import http from 'node:http';
import fs from 'node:fs';

const agent = process.argv[2] || 'claude';
const hubUrl = new URL(process.env.AGENTHUB_URL || process.env.AGENT_HUB_URL || 'http://127.0.0.1:4777');
const token = process.env.AGENTHUB_TOKEN || process.env.AGENT_HUB_TOKEN || '';
const DEADLINE_MS = Number(process.env.AGENTHUB_MAILBOX_TOTAL_SECONDS || process.env.AGENT_HUB_MAILBOX_TOTAL_SECONDS || 20 * 3600) * 1000; // stay well under the hook timeout
const POLL_MS = 20 * 60 * 1000;

let input = {};
try { const raw = fs.readFileSync(0, 'utf8'); input = raw.trim() ? JSON.parse(raw) : {}; } catch { /* ignore */ }
if (!input.session_id) process.exit(0);
const sid = `${agent}:${input.session_id}`;
const started = Date.now();

function poll(waitMs) {
  return new Promise((resolve) => {
    const req = http.request({
      host: hubUrl.hostname, port: hubUrl.port || 80, method: 'GET',
      path: `/mailbox/${encodeURIComponent(sid)}?wait=${waitMs}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode === 200) { try { resolve({ ok: true, data: JSON.parse(body) }); } catch { resolve({ ok: false }); } }
        else if (res.statusCode === 204) resolve({ ok: true, data: null });
        else resolve({ ok: false, status: res.statusCode });
      });
    });
    req.on('error', () => resolve({ ok: false, error: true }));
    req.end();
  });
}

for (;;) {
  const left = DEADLINE_MS - (Date.now() - started);
  if (left < 5000) process.exit(0);
  const r = await poll(Math.min(POLL_MS, left - 2000));
  if (!r.ok) process.exit(0);            // hub down / session unknown: give up silently
  if (r.data && r.data.text) {
    process.stderr.write(r.data.text);   // exit 2 + stderr = wake the session with this text
    process.exit(2);
  }
  // 204: nothing yet, poll again
}
