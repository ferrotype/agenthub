/**
 * Fresh sessions for flow roles: the hub starts one CLI process per role, owns it until the run
 * ends, and binds the session when its first hook arrives.
 *
 *  claude-cli  `claude -p --session-id <uuid> --output-format stream-json …` — the session id is
 *              chosen by the hub, so the first hook with that id is the registration.
 *  codex-cli   `codex exec --json …` — the hook client forwards AGENTHUB_LAUNCH_ID from its
 *              environment, which identifies the launch.
 * Both are one-shot by nature; the run keeps them alive by holding their Stop hook between steps
 * (`hold` defaults to on for launched roles). When the run ends the hold is released, the
 * process finishes its turn and exits; `claude --resume <id>` / `codex resume <id>` continue it.
 *
 * Sandboxes and approvals are never bypassed: Claude gets an explicit permission mode from an
 * allow-list (default auto — Claude's classifier-reviewed mode, so an unattended role can run tests
 * without a terminal to approve them; never bypassPermissions); Codex keeps the sandbox from
 * ~/.codex/config.toml, or gets workspace-write when the config sets none (codex exec would
 * otherwise run read-only and could not edit). danger-full-access is refused.
 *
 * Desktop apps (assisted): both apps document deep links that open a new task with a folder and a
 * prefilled prompt — `codex://threads/new?path=…&prompt=…` (ChatGPT/Codex app) and
 * `claude://code/new?folder=…&q=…` (Claude desktop). The prompt carries a startup token
 * (`agenthub-launch:<id>`); the user presses Send (Claude also asks to confirm the folder) and the
 * role registers when that prompt reaches the hub through the app's hooks. Nothing is automatic:
 * the hub only builds the link, waits (AGENTHUB_ASSISTED_LAUNCH_TIMEOUT_SECONDS) and cannot stop
 * the app's thread if startup fails.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { inlineHooks } from './adapters.mjs';
import { codexConfiguredModel, codexEfforts } from './models.mjs';

export const CLAUDE_PERMISSION_MODES = ['auto', 'acceptEdits', 'plan', 'dontAsk', 'manual'];
// Claude Code takes these for every model. Codex: what its model cache lists for the model (effortsFor); these are the
// fallback for a model the cache does not describe (a custom ID, no cache).
export const EFFORT_LEVELS = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['low', 'medium', 'high', 'xhigh'] };

/**
 * The reasoning efforts a CLI launch of `agent` may request for `model` (null: the CLI's default model, which for Codex
 * is the one ~/.codex/config.toml names): { levels, modes, model, source } with source cli | local-cache | fallback.
 * `modes` are other values the model lists (ultra, persistent): not efforts, never accepted as one (models.mjs).
 */
export function effortsFor(agent, model, { home = os.homedir() } = {}) {
  if (agent !== 'codex') return { levels: EFFORT_LEVELS.claude, modes: [], model, source: 'cli' };
  const id = model || codexConfiguredModel(home);
  const cached = codexEfforts(home, id);
  return cached ? { levels: cached.efforts, modes: cached.modes, model: id, source: 'local-cache' } : { levels: EFFORT_LEVELS.codex, modes: [], model: id, source: 'fallback' };
}

/** `effort` if a CLI launch of `agent` with `model` may request it; else throws (via `bad`) naming what it accepts. */
export function checkEffort(agent, model, effort, { home = os.homedir(), bad = (msg) => Object.assign(new Error(msg), { status: 400 }) } = {}) {
  const e = effortsFor(agent, model, { home });
  if (typeof effort === 'string' && e.levels.includes(effort)) return effort;
  if (!e.levels.length) throw bad(`Codex lists no fixed reasoning effort for ${e.model}. Use the CLI default.`);
  const which = e.source === 'local-cache' ? ` for ${e.model} (Codex's model cache)` : '';
  if (e.modes.includes(effort)) throw bad(`${effort} is a Codex mode of ${e.model}, not a reasoning effort; the hub does not start it. Effort must be one of ${e.levels.join(', ')}${which}`);
  throw bad(`effort must be one of ${e.levels.join(', ')}${which}`);
}
export const CODEX_SANDBOXES = ['workspace-write', 'read-only'];

export function which(cmd, envPath = process.env.PATH || '') {
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, cmd);
    try { fs.accessSync(f, fs.constants.X_OK); if (fs.statSync(f).isFile()) return f; } catch { /* not here */ }
  }
  return null;
}

/** Top-level `sandbox_mode` of ~/.codex/config.toml (profiles are not resolved), or null. */
export function codexConfiguredSandbox(home = os.homedir()) {
  let text;
  try { text = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) break; // the first table header ends the top level
    const m = line.match(/^\s*sandbox_mode\s*=\s*["']([^"']+)["']/);
    if (m) return m[1];
  }
  return null;
}

export function providers({ home = os.homedir() } = {}) {
  const claude = which('claude'); const codex = which('codex');
  const sandbox = codexConfiguredSandbox(home);
  return [
    { id: 'claude-cli', agent: 'claude', kind: 'cli', label: 'Claude Code CLI', available: !!claude, path: claude,
      detail: 'claude -p with a hub-chosen session id; kept alive between steps by a held Stop hook; resumable with claude --resume <id>.',
      effortLevels: EFFORT_LEVELS.claude, permissionModes: CLAUDE_PERMISSION_MODES, defaultPermissionMode: 'auto' },
    { id: 'codex-cli', agent: 'codex', kind: 'cli', label: 'Codex CLI', available: !!codex, path: codex,
      detail: `codex exec --json; kept alive between steps by a held Stop hook; resumable with codex resume <id>. Sandbox: ${!sandbox ? 'workspace-write (your config sets none; exec alone would be read-only)' : CODEX_SANDBOXES.includes(sandbox) ? `${sandbox} (from ~/.codex/config.toml)` : `workspace-write (your config sets ${sandbox}, which hub-launched sessions do not use)`}.`,
      effortLevels: EFFORT_LEVELS.codex, sandboxes: CODEX_SANDBOXES, configuredSandbox: sandbox, defaultSandbox: sandbox && CODEX_SANDBOXES.includes(sandbox) ? sandbox : 'workspace-write' },
    { id: 'codex-app', agent: 'codex', kind: 'desktop', label: 'ChatGPT / Codex app (assisted)', available: appInstalled(['ChatGPT.app', 'Codex.app']), assisted: true,
      detail: 'The run page gives you a link that opens a new thread in the app with the folder and a short startup prompt filled in. You press Send; the role joins the run when that prompt reaches the hub (the app\'s hooks must be installed and allowed). The app keeps its own model and sandbox settings; the hub cannot hold or stop that thread.' },
    { id: 'claude-desktop', agent: 'claude', kind: 'desktop', label: 'Claude desktop (assisted)', available: appInstalled(['Claude.app']), assisted: true,
      detail: 'The run page gives you a link that opens a new Claude Code session in Claude desktop with the folder and a short startup prompt filled in. You confirm the folder and press Send; the role joins the run when that prompt reaches the hub (hooks must be installed). The app keeps its own permission settings; the hub cannot hold or stop that session.' },
  ];
}

function appInstalled(names) {
  if (process.platform !== 'darwin') return false;
  return names.some((n) => [path.join('/Applications', n), path.join(os.homedir(), 'Applications', n)].some((p) => fs.existsSync(p)));
}

/** Documented deep links that open a prefilled new task (the user still presses Send). */
export function desktopLink(provider, { cwd, prompt }) {
  if (provider === 'codex-app') return `codex://threads/new?path=${encodeURIComponent(cwd)}&prompt=${encodeURIComponent(prompt)}`;
  if (provider === 'claude-desktop') return `claude://code/new?folder=${encodeURIComponent(cwd)}&q=${encodeURIComponent(prompt)}`;
  return null;
}

/** The startup token an assisted role's first prompt carries; the hub matches it in UserPromptSubmit. */
export const launchToken = (launchId) => `agenthub-launch:${launchId}`;

/** Validate one launch request → normalized spec, or throws a 400. */
export function normalizeLaunch(role, spec, { home = os.homedir(), plannedCwd = null } = {}) {
  const bad = (msg) => Object.assign(new Error(`role ${role}: ${msg}`), { status: 400 });
  if (!spec || typeof spec !== 'object') throw bad('launch must be an object');
  const provider = spec.provider || (spec.agent === 'codex' ? 'codex-cli' : spec.agent === 'claude' ? 'claude-cli' : null);
  const p = providers({ home }).find((x) => x.id === provider);
  if (!p) throw bad(`unknown provider ${provider || spec.agent}`);
  // plannedCwd: a worktree the run creates before launching (it does not exist yet)
  let cwd = plannedCwd || (typeof spec.cwd === 'string' ? spec.cwd.trim().replace(/^~(?=\/|$)/, os.homedir()) : '');
  if (!cwd) throw bad('cwd is required');
  cwd = path.resolve(cwd);
  if (!plannedCwd && (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory())) throw bad(`cwd is not a directory: ${cwd}`);
  if (cwd === path.resolve(os.homedir()) || cwd === '/') throw bad('refusing to start an agent in the home or root directory');
  const model = typeof spec.model === 'string' && spec.model.trim() ? spec.model.trim() : null;
  if (model && !/^[\w.:/@[\]-]{1,120}$/.test(model)) throw bad('model name has unexpected characters');
  const out = { provider: p.id, agent: p.agent, cwd, model };
  if (spec.effort != null) {
    if (p.assisted) throw bad('effort is controlled by the desktop app');
    out.effort = checkEffort(p.agent, model, spec.effort, { home, bad });
  }
  if (p.assisted) {
    // The app owns the session: no model, sandbox or permission flags, no held Stop hook (the thread stays open by itself).
    return { ...out, model: null, assisted: true, hold: false };
  }
  if (p.agent === 'claude') {
    const mode = spec.permissionMode || p.defaultPermissionMode;
    if (mode === 'bypassPermissions') throw bad('bypassPermissions is not allowed for hub-launched sessions');
    if (!CLAUDE_PERMISSION_MODES.includes(mode)) throw bad(`permissionMode must be one of ${CLAUDE_PERMISSION_MODES.join(', ')}`);
    out.permissionMode = mode;
  } else {
    // Always resolved to a concrete allowed mode and passed as --sandbox, so neither the config's
    // top level nor a profile can widen it. "config" means: the configured mode, if it is allowed.
    let sandbox = spec.sandbox || p.defaultSandbox;
    if (sandbox === 'config') {
      if (!p.configuredSandbox) sandbox = 'workspace-write';
      else if (!CODEX_SANDBOXES.includes(p.configuredSandbox)) throw bad(`~/.codex/config.toml sets sandbox_mode = "${p.configuredSandbox}", which is not allowed for hub-launched sessions; pick ${CODEX_SANDBOXES.join(' or ')}`);
      else sandbox = p.configuredSandbox;
    }
    if (sandbox === 'danger-full-access') throw bad('danger-full-access is not allowed for hub-launched sessions');
    if (!CODEX_SANDBOXES.includes(sandbox)) throw bad(`sandbox must be one of ${CODEX_SANDBOXES.join(', ')} (or config)`);
    out.sandbox = sandbox;
  }
  out.hold = spec.hold !== false;
  return out;
}

export function readyPrompt({ run, role, label, cwd, token = null, enroll = null }) {
  const folder = cwd ? `\n\nSet working folder to ${JSON.stringify(cwd)}\n\n` : ' ';
  return `[agenthub] You were started by AgentHub for flow run ${run.id} ("${run.flow?.name || run.flowId}") as the ${String(label || role).toUpperCase()}.${folder}When ready, reply with the single word READY and end your turn. The hub sends your first instruction next; later instructions arrive prefixed with [agent-hub].${enroll ? `\n\n${enroll}` : ''}${token ? `\n\n(${token})` : ''}`;
}

/**
 * argv + env for one launch. `launchId` goes into the environment; Claude also gets a preassigned session id.
 * `name` labels the session (`claude --name`; Codex has no flag on exec, the hub names the thread after registration).
 * `resume: { sessionId }` continues an existing runtime session instead of starting one: `--session-id <uuid>` becomes
 * `--resume <uuid>` for Claude; for Codex `resume <threadId>` goes after the flags and before the `--` delimiter, and
 * the prompt after `--` is sent into the resumed thread (docs/api.md: Agents). `budget.maxBudgetUsd` is forwarded to
 * Claude as `--max-budget-usd`; Codex has no equivalent flag.
 * `stdinPrompt` passes the text through stdin instead of argv (bounded OS argument space).
 */
export function launchCommand(spec, { hookClient, hubUrl, launchId, sessionUuid, prompt, name = null, resume = null, budget = null, stdinPrompt = false }) {
  let cmd; let args;
  if (spec.agent === 'claude') {
    cmd = 'claude';
    args = ['-p', ...(resume ? ['--resume', resume.sessionId] : ['--session-id', sessionUuid]), '--output-format', 'stream-json', '--verbose', '--permission-mode', spec.permissionMode];
    if (name) args.push('--name', name);
    if (spec.model) args.push('--model', spec.model);
    if (spec.effort) args.push('--effort', spec.effort);
    if (budget?.maxBudgetUsd != null) args.push('--max-budget-usd', String(budget.maxBudgetUsd));
    if (hookClient) args.push('--settings', JSON.stringify({ hooks: inlineHooks('claude', hookClient, path.join(path.dirname(hookClient), 'mailbox.mjs'), { managed: true }) }));
    args.push('--', ...(stdinPrompt ? [] : [prompt]));
  } else {
    cmd = 'codex';
    args = ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-hook-trust', '-C', spec.cwd];
    if (!CODEX_SANDBOXES.includes(spec.sandbox)) throw new Error(`refusing to launch codex with sandbox ${spec.sandbox}`);
    args.push('--sandbox', spec.sandbox);
    if (spec.model) args.push('-m', spec.model);
    if (spec.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(spec.effort)}`);
    if (hookClient) {
      for (const [ev, groups] of Object.entries(inlineHooks('codex', hookClient))) {
        const inner = groups[0].hooks.map((h) => `{type="command",command=${JSON.stringify(h.command)},timeout=${h.timeout}${h.async ? ',async=true' : ''}}`).join(',');
        args.push('-c', `hooks.${ev}=[{hooks=[${inner}]}]`);
      }
    }
    if (resume) args.push('resume', resume.sessionId);
    args.push('--', stdinPrompt ? '-' : prompt);
  }
  const env = { ...process.env, AGENTHUB_LAUNCH_ID: launchId };
  if (spec.model) env.AGENTHUB_REQUESTED_MODEL = spec.model; else delete env.AGENTHUB_REQUESTED_MODEL;
  delete env.AGENTHUB_MANAGED_HOOK_SESSION;
  if (spec.agent === 'claude' && hookClient) env.AGENTHUB_MANAGED_HOOK_SESSION = resume?.sessionId || sessionUuid;
  delete env.CLAUDECODE; // allow starting claude from inside a claude session
  if (hubUrl) { env.AGENTHUB_URL = hubUrl; env.AGENT_HUB_URL = hubUrl; }
  return { cmd, args, env, ...(stdinPrompt ? { stdin: prompt } : {}) };
}

export const newLaunchId = () => crypto.randomBytes(8).toString('hex');
export const newUuid = () => crypto.randomUUID();

/**
 * Start the process (own process group, output to a log). Resolves { pid, logFile, command } once it
 * has started; rejects when the binary cannot be started. `onExit({ code, signal, ms, tail })`.
 * Optional synchronous `onSpawn({ pid, logFile, command })` persists ownership before
 * stdin is released. If it fails, the child is killed without receiving its prompt.
 */
export async function startProcess({ cmd, args, env, stdin: input }, { cwd, logDir, label, onExit = null, onSpawn = null }) {
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, `${label}-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
  const out = fs.openSync(logFile, 'a');
  try {
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: [input === undefined ? 'ignore' : 'pipe', out, out] });
    // Keep task/enrollment and recovery payloads out of argv: multiple pending
    // deliveries can exceed the OS argument limit even when each is allowed.
    if (child.stdin) child.stdin.on('error', (err) => {
      try { fs.appendFileSync(logFile, `\nAgentHub prompt input failed: ${err.message}\n`); } catch { /* process exit remains authoritative */ }
    });
    const startedAt = Date.now();
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', (err) => reject(Object.assign(new Error(`could not start ${cmd}: ${err.message}`), { status: 502 })));
    });
    let reportExit = false;
    child.once('exit', (code, signal) => {
      if (!onExit || !reportExit) return;
      try { onExit({ pid: child.pid, code, signal, ms: Date.now() - startedAt, tail: logTail(logFile), outcome: processOutcome(logFile) }); } catch { /* reporting only */ }
    });
    const shown = args.map((a) => (a.length > 120 ? `${a.slice(0, 60)}…` : a));
    const receipt = { pid: child.pid, logFile, command: [cmd, ...shown].join(' ') };
    try {
      const outcome = onSpawn?.(receipt);
      if (outcome?.then) throw new Error('onSpawn must persist synchronously');
    } catch (err) {
      const closed = new Promise(resolve => child.once('close', resolve));
      child.stdin?.destroy();
      try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      await closed;
      throw err;
    }
    reportExit = true;
    if (child.stdin) child.stdin.end(input);
    child.unref();
    return receipt;
  } finally { try { fs.closeSync(out); } catch { /* */ } }
}

/**
 * What a launched CLI's JSON output says about how its last turn ended, beyond its exit status (both CLIs can exit 0
 * after a failed request or a denied tool): { error, details, denials } from Claude's stream-json `result`
 * (is_error, permission_denials) or Codex's `turn.failed` / `error` events. Nulls and [] when the log says nothing.
 */
export function processOutcome(file, maxBytes = 256 * 1024) {
  const out = { error: null, details: null, denials: [] };
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try { const size = fs.fstatSync(fd).size; const start = Math.max(0, size - maxBytes); const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); text = buf.toString('utf8'); } finally { fs.closeSync(fd); }
  } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.type === 'result') {
      out.denials = Array.isArray(d.permission_denials) ? d.permission_denials.map((x) => String(x?.tool_name || x?.tool || '?').slice(0, 120)).slice(0, 16) : [];
      if (d.is_error === true || (typeof d.subtype === 'string' && d.subtype.startsWith('error'))) { out.error = String(d.subtype && d.subtype !== 'success' ? d.subtype : 'api_error'); out.details = String(d.result || d.error || '').slice(0, 500) || null; }
      else { out.error = null; out.details = null; }
    } else if (d.type === 'turn.failed') { out.error = 'turn_failed'; out.details = String(d.error?.message || d.message || '').slice(0, 500) || null; }
    else if (d.type === 'error' && (d.message || d.error)) { out.error ||= 'error'; out.details ||= String(d.message || d.error?.message || d.error).slice(0, 500); }
    else if (d.type === 'turn.completed') { out.error = null; out.details = null; }
  }
  return out;
}

/**
 * Tool calls matching `tools` in a launched CLI's JSON output (the last `maxBytes`): Codex `exec --json` reports MCP
 * calls as item.started/item.completed (type mcp_tool_call, status completed|failed, error.message); Claude stream-json
 * as assistant tool_use and user tool_result lines, with refusals in system permission_denied lines and in the result's
 * permission_denials. → [{ tool, callId, answered, isError, denied, result }] (result: for classification only).
 */
export function launchToolCalls(file, tools, maxBytes = 1024 * 1024) {
  const calls = new Map();
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try { const size = fs.fstatSync(fd).size; const start = Math.max(0, size - maxBytes); const buf = Buffer.alloc(size - start); fs.readSync(fd, buf, 0, buf.length, start); text = buf.toString('utf8'); } finally { fs.closeSync(fd); }
  } catch { return []; }
  const call = (id, tool) => { const k = id || `#${calls.size}`; if (!calls.has(k)) calls.set(k, { tool, callId: id || null, answered: false, isError: false, denied: false, result: '' }); return calls.get(k); };
  const deny = (id, tool) => { const c = (id && calls.get(id)) || (tool && tools.test(tool) ? call(id, tool) : null); if (c) Object.assign(c, { answered: true, isError: true, denied: true }); };
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    const item = d.item;
    if ((d.type === 'item.started' || d.type === 'item.completed') && item?.type === 'mcp_tool_call' && tools.test(String(item.tool || ''))) {
      const c = call(item.id, String(item.tool));
      if (d.type === 'item.completed' || (item.status && item.status !== 'in_progress')) {
        const err = item.error ? String(item.error.message || item.error) : '';
        Object.assign(c, { answered: true, isError: item.status === 'failed' || !!err, result: err.slice(0, 600) });
      }
    } else if (d.type === 'assistant' && Array.isArray(d.message?.content)) {
      for (const b of d.message.content) if (b?.type === 'tool_use' && tools.test(String(b.name || ''))) call(b.id, String(b.name));
    } else if (d.type === 'user' && Array.isArray(d.message?.content)) {
      for (const b of d.message.content) {
        const c = b?.type === 'tool_result' && b.tool_use_id ? calls.get(b.tool_use_id) : null;
        if (!c) continue;
        const r = typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text || '').join(' ') : '';
        Object.assign(c, { answered: true, isError: b.is_error === true, result: r.slice(0, 600) });
      }
    } else if (d.type === 'system' && d.subtype === 'permission_denied') {
      deny(d.tool_use_id || d.tool?.id || null, String(d.tool_name || d.tool?.name || d.name || ''));
    } else if (d.type === 'result' && Array.isArray(d.permission_denials)) {
      for (const x of d.permission_denials) deny(x?.tool_use_id || null, String(x?.tool_name || x?.tool || ''));
    }
  }
  return [...calls.values()];
}

export function logTail(file, lines = 6) {
  try { return fs.readFileSync(file, 'utf8').trim().split('\n').slice(-lines).join('\n').slice(-1200); } catch { return ''; }
}

export function alive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

/** The command line of a pid (to avoid signalling a reused pid after a hub restart), or ''. */
export function commandOf(pid) { try { return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000 }).trim(); } catch { return ''; } }

/** Terminate a launched process group: SIGTERM, then SIGKILL after `graceMs` if still there. */
export function killGroup(pid, graceMs = 3000) {
  if (!pid) return false;
  // Keep the target that accepted SIGTERM. The leader may exit while children
  // remain in its group; escalation must still reach them, without switching
  // from a vanished group to a potentially reused leader pid.
  let target = -pid;
  try { process.kill(target, 'SIGTERM'); }
  catch {
    target = pid;
    try { process.kill(target, 'SIGTERM'); } catch { return false; }
  }
  setTimeout(() => { if (alive(target)) { try { process.kill(target, 'SIGKILL'); } catch { /* already gone */ } } }, graceMs).unref();
  return true;
}
