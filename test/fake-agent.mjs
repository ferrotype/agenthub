#!/usr/bin/env node
/**
 * Stand-in for `claude -p` / `codex exec` in tests: speaks the hook protocol to the hub the way the
 * real CLIs do through hooks/hook-client.mjs, and writes a transcript file.
 *
 *   fake-agent.mjs <claude|codex> <the CLI's own argv…>
 *
 * Behaviour comes from <cwd>/fake-agent.json: { "<agent>": { "mode": "ok" | "exit" | "silent",
 * "reply": "text", "flushLate": true } }. It records its argv and environment facts in
 * <cwd>/fake-<agent>-args.json. In "ok" mode every turn's reply is the READY word for the hub's
 * READY prompt, otherwise `reply`; a held Stop answered with {decision:"block"} starts the next turn.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [agent, ...argv] = process.argv.slice(2);
if (argv[0] === '--help') {
  // What the hub reads for its model list: the aliases quoted in the --model paragraph.
  process.stdout.write(`Usage: ${agent} [options]\n\n  --model <model>   Model for the current session. Provide\n                    an alias for the latest model (e.g.\n                    'fable', 'opus', or 'sonnet') or a\n                    model's full name.\n  --verbose         Verbose output\n`);
  process.exit(0);
} else if (agent === 'codex' && argv[0] === 'queue') {
  // `codex queue` for a thread the test drives by hand: accept it. With $FAKE_QUEUE_DIR/block-<thread>
  // present it records the delivery (queued-<thread>) and only exits once the block file is removed,
  // like a real queue command whose message the thread already acts on before the command returns.
  const thread = (argv.find((a) => a.startsWith('--thread=')) || '').slice(9);
  const dir = process.env.FAKE_QUEUE_DIR;
  if (!dir || !fs.existsSync(path.join(dir, `block-${thread}`))) process.exit(0);
  fs.writeFileSync(path.join(dir, `queued-${thread}`), (argv.find((a) => a.startsWith('--message=')) || '').slice(10));
  const t = setInterval(() => { if (!fs.existsSync(path.join(dir, `block-${thread}`))) { clearInterval(t); process.exit(0); } }, 20);
} else {
const cwd = process.cwd();
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(cwd, 'fake-agent.json'), 'utf8'))[agent] || {}; } catch { /* defaults */ }
const dash = argv.indexOf('--');
const prompt0 = dash >= 0 ? argv.slice(dash + 1).join(' ') : '';
const sidArg = argv.indexOf('--session-id');
const sessionId = agent === 'claude' && sidArg >= 0 ? argv[sidArg + 1] : crypto.randomUUID();
fs.writeFileSync(path.join(cwd, `fake-${agent}-args.json`), JSON.stringify({ argv, sessionId, launchId: process.env.AGENTHUB_LAUNCH_ID || null, hubUrl: process.env.AGENTHUB_URL || null, pid: process.pid }));

if (cfg.mode === 'exit') { process.stderr.write(`fake ${agent}: refusing to start (test)\n`); process.exit(3); }
if (cfg.mode === 'silent') { setInterval(() => {}, 1 << 30); } else {
  const hub = process.env.AGENTHUB_URL;
  const transcript = path.join(cwd, `transcript-${agent}-${sessionId}.jsonl`);
  // The model the transcript names, like the real CLIs record it (Claude per assistant message, Codex per turn).
  const flag = argv.indexOf(agent === 'claude' ? '--model' : '-m');
  const model = flag >= 0 ? argv[flag + 1] : `fake-${agent}-default`;
  const line = (role, text) => {
    const ts = new Date().toISOString();
    if (agent === 'codex' && role === 'user') fs.appendFileSync(transcript, `${JSON.stringify({ timestamp: ts, type: 'turn_context', payload: { cwd, model } })}\n`);
    const rec = agent === 'claude'
      ? { type: role, timestamp: ts, message: { role, ...(role === 'assistant' ? { model } : {}), content: [{ type: 'text', text }] } }
      : { timestamp: ts, type: 'event_msg', payload: { type: role === 'user' ? 'user_message' : 'agent_message', message: text } };
    fs.appendFileSync(transcript, `${JSON.stringify(rec)}\n`);
  };
  const hook = async (event, extra = {}) => {
    const body = { session_id: sessionId, cwd, hook_event_name: event, transcript_path: transcript, hub_agent: agent, hub_env: { AGENTHUB_LAUNCH_ID: process.env.AGENTHUB_LAUNCH_ID }, ...extra };
    try {
      const r = await fetch(`${hub}/hook/${agent}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return r.ok ? await r.json() : {};
    } catch { return {}; }
  };
  await hook('SessionStart', { source: 'startup' });
  let prompt = prompt0;
  for (let turn = 0; turn < 20; turn += 1) {
    await hook('UserPromptSubmit', { prompt });
    line('user', prompt);
    const reply = /reply with the single word READY/.test(prompt) ? 'READY' : `${cfg.reply || 'done'} (turn ${turn})`;
    if (!cfg.flushLate) line('assistant', reply);
    const answer = hook('Stop', { last_assistant_message: reply, stop_hook_active: turn > 0 });
    if (cfg.flushLate) setTimeout(() => line('assistant', reply), 300); // the final message reaches the file after Stop fired
    const out = await answer;
    if (out?.decision !== 'block') break;
    prompt = out.reason;
  }
  await new Promise((r) => setTimeout(r, cfg.flushLate ? 400 : 0));
  await hook('SessionEnd', { reason: 'other' });
  process.exit(0);
}
}
