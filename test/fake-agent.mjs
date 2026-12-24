#!/usr/bin/env node
/**
 * Stand-in for `claude -p` / `codex exec` in tests: speaks the hook protocol to the hub the way the
 * real CLIs do through hooks/hook-client.mjs, and writes a transcript file.
 *
 *   fake-agent.mjs <claude|codex> <the CLI's own argv…>
 *
 * Behaviour comes from <cwd>/fake-agent.json: { "<agent>": { "mode": "ok" | "exit" | "silent",
 * "reply": "text", "flushLate": true, "dieAt": "before-hook" | "after-start" | "after-prompt" | "after-stop",
 * "dieCode": 1, "once": true, "resumeDelayMs": 0 } }. It records its argv and environment facts in <cwd>/fake-<agent>-args.json
 * (`sessionId`, `launchId`, `name` from --name, `resume` when it continued a session). In "ok" mode every
 * turn's reply is the READY word for the hub's READY prompt, otherwise `reply`; a held Stop answered with
 * {decision:"block"} starts the next turn. `dieAt` exits with `dieCode` at that point (a process that dies
 * mid-turn); with `once` the setting is removed from the file first, so the next launch in that folder runs
 * normally (a relaunch or a resume after the death). Like the real CLIs, a Claude session continues with
 * `--resume <id>` and a Codex one with `exec … resume <id>`, keeping that session id; a Codex process prints
 * the `thread.started` event of `exec --json` first, and `codex app-server` answers `thread/name/set`
 * (recorded as $FAKE_QUEUE_DIR/named-<thread>).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const [agent, ...argv] = process.argv.slice(2);
if (argv[0] === '--help') {
  // What the hub reads for its model list: the aliases quoted in the --model paragraph.
  process.stdout.write(`Usage: ${agent} [options]\n\n  --model <model>   Model for the current session. Provide\n                    an alias for the latest model (e.g.\n                    'fable', 'opus', or 'sonnet') or a\n                    model's full name.\n  --verbose         Verbose output\n`);
  process.exit(0);
} else if (agent === 'codex' && argv[0] === 'queue') {
  // `codex queue` for a thread the test drives by hand: accept it, recording the text (queued-<thread>, the prompt the
  // thread's next turn starts with). With $FAKE_QUEUE_DIR/block-<thread> present it only exits once the block file is
  // removed, like a real queue command whose message the thread already acts on before the command returns.
  const thread = (argv.find((a) => a.startsWith('--thread=')) || '').slice(9);
  const dir = process.env.FAKE_QUEUE_DIR;
  if (dir) fs.writeFileSync(path.join(dir, `queued-${thread}`), (argv.find((a) => a.startsWith('--message=')) || '').slice(10));
  if (!dir || !fs.existsSync(path.join(dir, `block-${thread}`))) process.exit(0);
  const t = setInterval(() => { if (!fs.existsSync(path.join(dir, `block-${thread}`))) { clearInterval(t); process.exit(0); } }, 20);
} else if (agent === 'codex' && argv[0] === 'app-server') {
  // `codex app-server --listen stdio://`: JSON lines in, JSON lines out; `thread/name/set` is recorded for the test.
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.id === undefined) continue;
      if (m.method === 'thread/name/set' && process.env.FAKE_QUEUE_DIR) fs.writeFileSync(path.join(process.env.FAKE_QUEUE_DIR, `named-${m.params?.threadId}`), String(m.params?.name || ''));
      process.stdout.write(`${JSON.stringify({ id: m.id, result: {} })}\n`);
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else {
const cwd = process.cwd();
const cfgFile = path.join(cwd, 'fake-agent.json');
let all = {}; let cfg = {};
try { all = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); cfg = all[agent] || {}; } catch { /* defaults */ }
const dash = argv.indexOf('--');
let prompt0 = dash >= 0 ? argv.slice(dash + 1).join(' ') : '';
if (!prompt0 || (agent === 'codex' && prompt0 === '-')) {
  prompt0 = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) prompt0 += chunk;
}
const flagValue = (flag) => { const i = argv.indexOf(flag); return i >= 0 && (dash < 0 || i < dash) ? argv[i + 1] : null; };
const codexResume = agent === 'codex' && argv.indexOf('resume') >= 0 && (dash < 0 || argv.indexOf('resume') < dash) ? argv[argv.indexOf('resume') + 1] : null;
const resume = agent === 'claude' ? flagValue('--resume') : codexResume;
const sessionId = resume || (agent === 'claude' ? flagValue('--session-id') : null) || crypto.randomUUID();
fs.writeFileSync(path.join(cwd, `fake-${agent}-args.json`), JSON.stringify({ argv, sessionId, resume, name: flagValue('--name'), launchId: process.env.AGENTHUB_LAUNCH_ID || null, hubUrl: process.env.AGENTHUB_URL || null, pid: process.pid, prompt: prompt0 }));
if (agent === 'codex') process.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: sessionId })}\n`); // the first event of `codex exec --json`

// A death at a chosen point: `once` removes the setting first, so the next process in this folder lives.
const die = (point) => {
  if (cfg.dieAt !== point) return;
  if (cfg.once) { const next = { ...cfg }; delete next.dieAt; delete next.dieCode; delete next.once; try { fs.writeFileSync(cfgFile, JSON.stringify({ ...all, [agent]: next })); } catch { /* keep going */ } }
  process.stderr.write(`fake ${agent}: dying at ${point} (test)\n`);
  process.exit(cfg.dieCode ?? 1);
};
die('before-hook');

if (cfg.mode === 'exit') { process.stderr.write(`fake ${agent}: refusing to start (test)\n`); process.exit(3); }
if (cfg.mode === 'silent') {
  if (cfg.once) { const next = { ...cfg }; delete next.mode; delete next.once; try { fs.writeFileSync(cfgFile, JSON.stringify({ ...all, [agent]: next })); } catch { /* keep going */ } }
  setInterval(() => {}, 1 << 30);
} else {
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
  // The environment facts the real hook client forwards: the launch id, and the CLI's own pid (CLAUDE_PID; for Codex the hook's parent).
  const hubEnv = { AGENTHUB_LAUNCH_ID: process.env.AGENTHUB_LAUNCH_ID, ...(agent === 'claude' ? { CLAUDE_PID: String(process.pid) } : { PPID: String(process.pid) }) };
  const hook = async (event, extra = {}) => {
    const body = { session_id: sessionId, cwd, hook_event_name: event, transcript_path: transcript, hub_agent: agent, hub_env: hubEnv, ...extra };
    try {
      const r = await fetch(`${hub}/hook/${agent}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return r.ok ? await r.json() : {};
    } catch { return {}; }
  };
  await hook('SessionStart', { source: resume ? 'resume' : 'startup' });
  die('after-start');
  let prompt = prompt0;
  for (let turn = 0; turn < 20; turn += 1) {
    await hook('UserPromptSubmit', { prompt });
    die('after-prompt');
    if (resume && cfg.resumeDelayMs) await new Promise(resolve => setTimeout(resolve, cfg.resumeDelayMs));
    line('user', prompt);
    let reply = /reply with the single word READY/.test(prompt) ? 'READY' : `${cfg.reply || 'done'} (turn ${turn})`;
    if (cfg.reviewAfterResume && reply !== 'READY') {
      if (!resume) await new Promise(resolve => setTimeout(resolve, 60000));
      const reviewedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
      reply = '```json\n' + JSON.stringify({ schema: 'review.v1', subject: 'code', verdict: 'approve', summary: 'Reviewed on retry', items: [], notes: null, reviewedCommit }) + '\n```';
    }
    const contract = prompt.match(/```git-handoff\s*\n([\s\S]*?)\n```/);
    if (reply !== 'READY' && contract) {
      const value = JSON.parse(contract[1]);
      const git = (...args) => execFileSync('git', args, { cwd: value.cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
      if (git('branch', '--show-current') !== value.branch) git('switch', '-c', value.branch, value.base);
      value.commit = git('rev-parse', 'HEAD');
      reply += `\n\`\`\`git-handoff\n${JSON.stringify(value)}\n\`\`\``;
    }
    if (!cfg.flushLate) line('assistant', reply);
    const answer = hook('Stop', { last_assistant_message: reply, stop_hook_active: turn > 0 });
    if (cfg.flushLate) setTimeout(() => line('assistant', reply), 300); // the final message reaches the file after Stop fired
    const out = await answer;
    die('after-stop');
    if (out?.decision !== 'block') break;
    prompt = out.reason;
  }
  await new Promise((r) => setTimeout(r, cfg.flushLate ? 400 : 0));
  // A test that must use the live handle after completion can delay exit explicitly.
  // Bound the wait in case the test runner itself goes away.
  const exitDeadline = Date.now() + 10_000;
  while (fs.existsSync(path.join(cwd, 'fake-hold-exit')) && Date.now() < exitDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await hook('SessionEnd', { reason: 'other' });
  process.exit(0);
}
}
