#!/usr/bin/env node
/**
 * agenthub — local coordination server for Claude Code and Codex CLI sessions (v2).
 *
 *   node server/hub.mjs            # http://127.0.0.1:4777   (docs/api.md is the contract)
 *
 * Inputs:  hook events from both tools (hooks/hook-client.mjs), Claude Code's live-session
 *          registry (~/.claude/sessions), Codex thread names, git (worktrees, status, PRs).
 * Outputs: messages delivered into sessions (held Stop hook → mailbox → codex queue → outbox),
 *          flow runs (server/flows.mjs), LLM summaries/digest/alerts (server/brain.mjs), SSE + UI.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { FlowEngine } from './flows.mjs';
import { Brain } from './brain.mjs';
import { LLM } from './llm.mjs';
import { readTranscript } from './transcript.mjs';
import { gitInfo, readClaudeRegistry, readCodexSessionNames, codexQueue, spawnSession, claudeTrusts, readCodexThreads, readRolloutMeta } from './adapters.mjs';
import { repoInfo, createWorktree, removeWorktree, repoRootOf, mainRootOf } from './git.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
// Settings: AGENTHUB_<NAME> (the old AGENT_HUB_<NAME> spelling is still honoured).
const env = (name, fallback) => process.env[`AGENTHUB_${name}`] ?? process.env[`AGENT_HUB_${name}`] ?? fallback;
const HOST = env('HOST', '127.0.0.1');
const PORT = Number(env('PORT', 4777));
const HOME = env('HOME', '') || path.join(os.homedir(), '.agenthub');
const LEGACY_HOME = path.join(os.homedir(), '.agent-hub');
const TOKEN = env('TOKEN', '');
const HOLD_MAX_MS = Number(env('HOLD_SECONDS', 3300)) * 1000;
const MAILBOX_MAX_MS = Number(env('MAILBOX_SECONDS', 1500)) * 1000;
const REPO_REFRESH_MS = Number(env('REPO_REFRESH_SECONDS', 30)) * 1000;
const STALE_MS = Number(env('STALE_MINUTES', 180)) * 60_000;
const CODEX_DISCOVER_DAYS = Number(env('CODEX_DISCOVER_DAYS', 3)); // scan ~/.codex for threads active this many days back (0 = off)
const HOLD_ALERT_MS = Number(env('HOLD_ALERT_MINUTES', 20)) * 60_000;
const DEDUP_MS = 3000;

/** First run after the rename: move ~/.agent-hub to ~/.agenthub and leave a symlink so older hook configs keep working. */
function migrateHome() {
  if (process.env.AGENTHUB_HOME || process.env.AGENT_HUB_HOME) return null;
  let legacy; try { legacy = fs.lstatSync(LEGACY_HOME); } catch { return null; }
  if (legacy.isSymbolicLink()) return null; // already migrated
  try {
    if (!fs.existsSync(HOME)) {
      fs.renameSync(LEGACY_HOME, HOME);
    } else {
      // Both exist (e.g. the installer created ~/.agenthub/hooks first): move what the new home lacks.
      for (const name of fs.readdirSync(LEGACY_HOME)) {
        const from = path.join(LEGACY_HOME, name); const to = path.join(HOME, name);
        if (!fs.existsSync(to)) fs.renameSync(from, to);
      }
      fs.rmSync(LEGACY_HOME, { recursive: true, force: true });
    }
    try { fs.symlinkSync(HOME, LEGACY_HOME); } catch { /* best effort */ }
    return `migrated ${LEGACY_HOME} → ${HOME} (symlink left behind)`;
  } catch (err) { return `could not migrate ${LEGACY_HOME} → ${HOME}: ${err.message}`; }
}
const MIGRATION_NOTE = migrateHome();
const MAX_MESSAGES = 400;
const MAX_TEXT = 40_000;
const VERSION = '0.2.0';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json' };

const now = () => Date.now();
const asText = (v) => (typeof v === 'string' ? v : v == null ? '' : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());
const clip = (s, n = MAX_TEXT) => { const t = asText(s); return t.length > n ? `${t.slice(0, n)}… [truncated ${t.length - n} chars]` : t; };
const preview = (s, n = 140) => asText(s).replace(/\s+/g, ' ').trim().slice(0, n);
const HELPER_PROMPT = /^\s*This is an app-generated request/i; // ChatGPT app helper forks (suggested next message etc.)
const MAX_DELIVERY_TEXT = 40_000; // one hook answer or mailbox wake: pipes and prompts have limits
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const safeId = (v) => typeof v === 'string' && ID_RE.test(v) && !/(^|:)(__proto__|constructor|prototype)$/.test(v);
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const hostOf = (h) => String(h || '').replace(/:\d+$/, '').toLowerCase();
const exposed = () => !LOOPBACK.has(HOST.toLowerCase()); // bound to a LAN address on purpose: other hostnames are expected
function hostAllowed(hostHeader) {
  if (exposed()) return !!hostHeader;
  const h = hostOf(hostHeader);
  return LOOPBACK.has(h) || h === HOST.toLowerCase();
}

function summarizeToolInput(name, input) {
  if (!input || typeof input !== 'object') return '';
  const i = input;
  if (i.command) return String(i.command).slice(0, 200);
  if (i.file_path) return String(i.file_path);
  if (i.path) return String(i.path);
  if (i.pattern) return String(i.pattern);
  if (i.url) return String(i.url);
  if (i.description) return String(i.description).slice(0, 200);
  const s = JSON.stringify(i); return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}

class Hub {
  constructor() {
    this.store = new Store(path.join(HOME, 'state.json'));
    const d = this.store.data;
    d.runs ||= {}; d.alerts ||= []; d.repos ||= []; d.digest ||= null;
    this.sessions = d.sessions;
    this.runs = d.runs;
    this.alerts = d.alerts;
    this.extraRepos = d.repos;
    this.digest = d.digest;
    this.repos = {};           // mainRoot -> Repo (in-memory cache)
    this.holds = new Map();    // sessionId -> { resolve, timer }
    this.mailboxes = new Map();
    this.recent = new Map();   // sessionId -> { key, at } for the duplicate-hook guard
    this.stopping = new Set(); // sessions whose Stop hook is being answered right now (a mailbox poll must not drain them)
    this.sse = new Set();
    this.logs = [];
    // Sessions recorded before helper detection existed: mark them from their first prompt or their rollout header.
    for (const x of Object.values(this.sessions)) if (!x.helper && (x.messages || []).some((m) => m.kind === 'user' && HELPER_PROMPT.test(m.text || ''))) { x.helper = true; x.helperKind = 'app helper'; if (!x.name) x.name = 'app helper (suggested next message)'; }
    for (const x of Object.values(this.sessions)) if (x.agent === 'codex' && x.transcriptPath) { try { this.applyRolloutMeta(x); } catch { /* header unreadable */ } }
    this.msgSeq = d.msgSeq || 0;
    this.startedAt = now();
    this.llm = new LLM({ log: (t) => this.log(t) });
    this.brain = new Brain(this, this.llm);
    this.flows = new FlowEngine(this, this.brain, { userDir: path.join(HOME, 'flows') });
    for (const s of Object.values(this.sessions)) {
      if (s.status === 'waiting') s.status = 'idle';
      s.outbox ||= []; s.messages ||= []; s.muted = !!s.muted;
      if (s.runId && (!this.runs[s.runId] || this.runs[s.runId].status !== 'running')) s.runId = null;
      delete s.pairId;
    }
    for (const r of Object.values(this.runs)) if (r.status === 'running' && !r.expecting) { r.status = 'stopped'; r.outcome = 'stopped'; }
  }

  // ------------------------------------------------------------------ infra
  save() { this.store.data.msgSeq = this.msgSeq; this.store.data.digest = this.digest; this.store.save(); }

  log(text) {
    const entry = { ts: now(), text };
    this.logs.push(entry); if (this.logs.length > 300) this.logs.shift();
    process.stdout.write(`${new Date(entry.ts).toISOString()} ${text}\n`);
    this.emit('log', entry);
  }

  emit(type, payload) {
    // App helper threads (see helperPrompt) never reach the UI: not as sessions, not as messages.
    if (type === 'session' && payload?.helper) return;
    if (type === 'message') { const sid = payload?.sessionId ?? payload?.session?.id ?? payload?.id; if (sid && this.sessions[sid]?.helper) return; }
    const body = type === 'session' ? this.publicSession(payload) : payload;
    const data = `event: ${type}\ndata: ${JSON.stringify(body)}\n\n`;
    for (const res of this.sse) { try { res.write(data); } catch { this.sse.delete(res); } }
  }

  alert({ level = 'info', sessionId = null, runId = null, title, detail = '', key = null }) {
    if (key && this.alerts.some((a) => a.key === key)) return null;
    const a = { id: crypto.randomBytes(3).toString('hex'), ts: now(), level, sessionId, runId, title, detail: String(detail).slice(0, 1000), acked: false, key };
    this.alerts.unshift(a);
    if (this.alerts.length > 100) this.alerts.length = 100;
    this.save(); this.emit('alert', a);
    return a;
  }

  publicSession(s) {
    const { messages, outbox, ...rest } = s;
    const last = messages?.[messages.length - 1];
    const run = s.runId ? this.runs[s.runId] : null;
    // Not holding by default: a session whose run is waiting on its partner is "waiting" while idle.
    let status = s.status; let waitingFor = null;
    if (run && run.status === 'running' && run.expecting && !run.expecting.listen.includes(s.id) && (s.status === 'idle' || s.status === 'waiting')) {
      waitingFor = run.expecting.sessionId;
      if (s.status === 'idle') status = 'waiting';
    }
    return {
      ...rest,
      status, waitingFor,
      messageCount: messages?.length || 0,
      pendingCount: outbox?.length || 0,
      held: this.holds.has(s.id),
      mailbox: this.mailboxes.has(s.id),
      lastMessage: last ? { kind: last.kind, ts: last.ts, preview: preview(last.text) } : null,
      run: run ? { id: run.id, flowId: run.flowId, role: this.flows.roleOf(run, s.id), step: run.step, status: run.status } : null,
    };
  }

  // ------------------------------------------------------------------ sessions
  upsert(agent, input, { fromRegistry = false, quiet = false } = {}) {
    const id = `${agent}:${input.session_id}`;
    let s = this.sessions[id];
    if (!s) {
      s = {
        id, agent, sessionId: input.session_id, cwd: typeof input.cwd === 'string' ? input.cwd : null,
        createdAt: now(), startedAt: now(), endedAt: null, lastEventAt: now(),
        status: 'idle', statusSource: fromRegistry ? 'registry' : 'hook', hookSeen: !fromRegistry,
        name: null, project: null, branch: null, repoRoot: null, mainRoot: null, worktree: null,
        messages: [], outbox: [], turns: 0, toolCalls: 0, runId: null, attention: null, summary: null, muted: false,
      };
      this.sessions[id] = s;
      if (!quiet) this.log(`new ${agent} session ${input.session_id}${input.cwd ? ` in ${input.cwd}` : ''}`);
      this.enrich(s);
    }
    if (typeof input.cwd === 'string' && input.cwd && input.cwd !== s.cwd) { s.cwd = input.cwd; this.enrich(s); }
    if (input.transcript_path) s.transcriptPath = input.transcript_path;
    if (agent === 'codex' && s.transcriptPath && (!s.originator || !s.helper)) this.applyRolloutMeta(s);
    if (input.model) s.model = input.model;
    if (input.permission_mode) s.permissionMode = input.permission_mode;
    if (input.hub_env) {
      const e = input.hub_env;
      if (e.CLAUDE_CODE_ENTRYPOINT) s.entrypoint = e.CLAUDE_CODE_ENTRYPOINT;
      if (e.CLAUDE_CODE_HOST_SESSION_ID) s.hostSessionId = e.CLAUDE_CODE_HOST_SESSION_ID;
      if (e.CLAUDE_PID) s.pid = Number(e.CLAUDE_PID);
      if (e.CLAUDE_CODE_MESSAGING_SOCKET) s.sock = e.CLAUDE_CODE_MESSAGING_SOCKET;
      if (e.PPID && agent === 'codex') s.pid = Number(e.PPID);
    }
    return s;
  }

  async enrich(s) {
    if (!s.cwd || typeof s.cwd !== 'string') return;
    try {
      const g = await gitInfo(s.cwd);
      Object.assign(s, g);
      this.save(); this.emit('session', s);
      if (g.mainRoot) this.scheduleRepoRefresh(g.mainRoot);
    } catch (err) { this.log(`enrich ${s.id}: ${err.message}`); }
  }

  addMessage(s, m) {
    const msg = { id: ++this.msgSeq, ts: now(), ...m, text: clip(m.text ?? '') };
    s.messages.push(msg);
    while (s.messages.length > MAX_MESSAGES) {
      // Evict tool/event chatter first so the conversation (prompts, answers, relayed instructions) survives longer.
      const i = s.messages.findIndex((x, k) => (x.kind === 'tool' || x.kind === 'event') && k < s.messages.length - 40);
      if (i >= 0) s.messages.splice(i, 1); else s.messages.shift();
    }
    this.emit('message', { sessionId: s.id, message: msg });
    this.save();
    return msg;
  }

  setStatus(s, status) {
    if (s.status !== status) { s.status = status; s.statusAt = now(); }
    this.emit('session', s);
  }

  takeOutbox(s, transport = null) {
    if (!s.outbox?.length || (s.muted && !transport)) return null; // muted: nothing is injected until unmuted
    const items = s.outbox.splice(0, s.outbox.length);
    const t = now();
    for (const it of items) { const m = s.messages.find((x) => x.id === it.id); if (m) { m.deliveredAt = t; m.transport = transport || it.transport || 'outbox'; } }
    this.save();
    const joined = items.map((it) => it.text).join('\n\n');
    return joined.length > MAX_DELIVERY_TEXT ? `${joined.slice(0, MAX_DELIVERY_TEXT)}\n\n[agenthub: ${joined.length - MAX_DELIVERY_TEXT} more characters were cut; open the hub for the full text]` : joined;
  }

  /** Hide a session that is not a conversation of its own: an app helper fork or a sub-agent thread (Guardian review, spawned sub-thread, compaction). */
  markHelper(s, kind, { name = null, parent = null } = {}) {
    if (s.helper) return false;
    s.helper = true; s.helperKind = kind; if (parent) s.parentThreadId = parent;
    if (!s.name && name) s.name = name;
    this.log(`${s.id} is a ${kind} thread; hidden from the session lists`);
    return true;
  }

  /** Codex rollout header → origin, and sub-agent threads become helpers. */
  applyRolloutMeta(s) {
    if (s.agent !== 'codex' || !s.transcriptPath) return false;
    const meta = readRolloutMeta(s.transcriptPath); if (!meta) return false;
    let changed = false;
    if (meta.originator && !s.originator) { s.originator = meta.originator; s.cliVersion = meta.cliVersion; changed = true; }
    if (meta.subagent && this.markHelper(s, meta.subagentKind ? `${meta.subagentKind} sub-agent` : 'sub-agent', { parent: meta.parentThreadId })) changed = true;
    return changed;
  }

  /** A run ended: its queued step prompts must not be injected later (a terminal note may stay). */
  dropRunMessages(runId) {
    let n = 0;
    for (const s of Object.values(this.sessions)) {
      if (!s.outbox?.length) continue;
      const keep = [];
      for (const it of s.outbox) {
        if (it.runId === runId && it.type !== 'final') { const m = s.messages.find((x) => x.id === it.id); if (m) m.transport = 'cancelled'; n += 1; } else keep.push(it);
      }
      if (keep.length !== s.outbox.length) { s.outbox = keep; this.emit('session', s); }
    }
    if (n) { this.save(); this.log(`run ${runId}: dropped ${n} queued message(s)`); }
    return n;
  }

  /** After an unmute (or when a push path appears): push what is queued to an idle session now. */
  async flushOutbox(s) {
    if (!s.outbox?.length || s.status !== 'idle' || s.muted) return null;
    const mb = this.mailboxes.get(s.id);
    if (mb) { const text = this.takeOutbox(s, 'mailbox'); mb.resolve({ id: 0, text }); this.setStatus(s, 'working'); this.log(`→ ${s.id} flushed ${text.length} chars via mailbox`); return 'mailbox'; }
    if (s.agent === 'codex' && s.status !== 'ended') {
      const text = s.outbox.map((it) => it.text).join('\n\n');
      const r = await codexQueue(s.sessionId, text);
      if (r.ok) { this.takeOutbox(s, 'codex-queue'); this.log(`→ ${s.id} flushed via codex queue`); return 'codex-queue'; }
    }
    return null;
  }

  // ------------------------------------------------------------------ delivery
  async deliver(sessionId, { kind = 'partner', text, meta = {} }) {
    const s = this.sessions[sessionId];
    if (!s) throw new Error(`unknown session ${sessionId}`);
    const stepLike = (t) => t === 'step' || t === 'final' || t === 'kickoff';
    if (meta.runId && stepLike(meta.type) && s.outbox.length) {
      // A newer step instruction from the run supersedes an older queued one (never a manual note).
      const dropped = s.outbox.filter((it) => it.runId === meta.runId && stepLike(it.type));
      s.outbox = s.outbox.filter((it) => !(it.runId === meta.runId && stepLike(it.type)));
      for (const it of dropped) { const old = s.messages.find((x) => x.id === it.id); if (old) old.transport = 'superseded'; }
      if (dropped.length) this.log(`${sessionId}: dropped ${dropped.length} superseded run message(s)`);
    }
    const m = this.addMessage(s, { kind, text, meta, direction: 'in' });
    const done = (transport) => { m.transport = transport; m.deliveredAt = now(); this.save(); this.emit('session', s); this.log(`→ ${sessionId} via ${transport}: ${preview(text, 80)}`); return transport; };

    const item = { id: m.id, text, runId: meta.runId, type: meta.type || kind };
    if (s.muted) {
      s.outbox.push({ ...item, transport: 'outbox-muted' });
      this.save(); this.emit('session', s);
      this.log(`→ ${sessionId} queued (muted); delivered when unmuted`);
      return 'muted';
    }

    const hold = this.holds.get(sessionId);
    if (hold) {
      if (hold.dead()) { this.log(`${sessionId}: its held Stop hook is gone (client left); not using it`); hold.resolve(undefined); }
      else { hold.resolve({ decision: 'block', reason: clip(text, MAX_DELIVERY_TEXT) }); return done('stop-hook'); }
    }

    if (!meta.passive) {
      const mb = this.mailboxes.get(sessionId);
      if (mb && s.status === 'idle' && !this.stopping.has(sessionId)) { mb.resolve({ id: m.id, text: clip(text, MAX_DELIVERY_TEXT) }); this.setStatus(s, 'working'); return done('mailbox'); }
    }

    if (s.status === 'working' || s.status === 'waiting' || this.stopping.has(sessionId)) {
      s.outbox.push({ ...item, transport: 'outbox-at-stop' });
      this.save(); this.emit('session', s);
      this.log(`→ ${sessionId} queued (session is ${s.status}); injected when its turn ends`);
      return 'outbox-at-stop';
    }

    if (!meta.passive && s.status !== 'ended' && s.agent === 'codex') {
      const r = await codexQueue(s.sessionId, clip(text, MAX_DELIVERY_TEXT));
      if (r.ok) return done('codex-queue');
      this.log(`codex queue failed for ${sessionId}: ${r.error}`);
    }

    s.outbox.push({ ...item, transport: 'outbox-next-prompt' });
    this.save(); this.emit('session', s);
    this.log(`→ ${sessionId} queued; injected at its next prompt${meta.passive ? '' : ' (or picked up by a mailbox poll)'}`);
    if (meta.runId && !meta.passive) {
      const inactive = s.status === 'ended';
      this.alert({ level: 'warn', sessionId, runId: meta.runId, title: `${s.agent} "${s.name || s.project || s.sessionId.slice(0, 8)}" ${inactive ? 'is inactive' : 'cannot be reached'} — run ${meta.runId} waits for its next prompt`, detail: inactive ? 'Resume this session with the same session ID to receive the queued message.' : s.agent === 'codex' ? `No Codex process has this thread loaded (codex queue found nothing). Open it in the ChatGPT app or with \`codex resume ${s.sessionId}\` and the message is injected at its next prompt.` : 'No mailbox poller answered. Type anything in that session, or install the hooks user-level so idle sessions can be woken.', key: `unreachable:${sessionId}:${m.id}` });
    }
    return 'outbox-next-prompt';
  }

  waitForHold(sessionId, req, res) {
    return new Promise((resolve) => {
      const entry = {
        resolve: (v) => { clearTimeout(entry.timer); if (this.holds.get(sessionId) === entry) this.holds.delete(sessionId); resolve(v); },
        dead: () => !!(res.destroyed || res.writableEnded || req.socket?.destroyed),
      };
      entry.timer = setTimeout(() => entry.resolve(null), HOLD_MAX_MS);
      entry.since = now();
      // Once the body is consumed `req` never emits 'close' again; the response (socket) tells us the client left.
      res.on('close', () => { if (this.holds.get(sessionId) === entry && !res.writableEnded) entry.resolve(undefined); });
      const previous = this.holds.get(sessionId); if (previous) previous.resolve(undefined);
      this.holds.set(sessionId, entry);
      if (entry.dead()) entry.resolve(undefined);
    });
  }

  releaseHold(sessionId, decision = null, { gone = false } = {}) {
    const h = this.holds.get(sessionId); if (h) h.resolve(decision);
    const mb = this.mailboxes.get(sessionId); if (mb) mb.resolve(gone ? { gone: true } : null);
  }

  // ------------------------------------------------------------------ hooks
  async handleHook(agent, input, req, res) {
    const ev = input.hook_event_name;
    if (!safeId(input.session_id) || typeof ev !== 'string' || ev.length > 64) return { error: 'invalid hook input' };
    for (const k of ['prompt', 'last_assistant_message', 'message']) if (input[k] != null && typeof input[k] !== 'string') input[k] = asText(input[k]);
    const s = this.upsert(agent, input);
    // A new prompt, a (re)start, an interrupt or the session's end proves that an older held Stop hook is gone.
    if (this.holds.has(s.id) && ['UserPromptSubmit', 'SessionStart', 'Interrupt', 'SessionEnd'].includes(ev)) { this.log(`${s.id}: ${ev} arrived while a Stop hook was held; releasing the stale hold`); this.releaseHold(s.id, null); }
    // Hooks installed both user- and project-level fire twice for the same event: keep the first.
    const dedupKey = `${ev}|${input.turn_id || ''}|${input.prompt_id || ''}|${input.tool_use_id || ''}|${input.stop_hook_active ? 1 : 0}|${String(input.prompt ?? input.last_assistant_message ?? '').slice(0, 2000)}`;
    const prev = this.recent.get(s.id);
    if (prev && prev.key === dedupKey && now() - prev.at < DEDUP_MS && ev !== 'Notification') {
      s.duplicates = (s.duplicates || 0) + 1;
      if (!prev.warnedAt || now() - prev.warnedAt > 60_000) { prev.warnedAt = now(); this.log(`${s.id}: duplicate ${ev} ignored (${s.duplicates} so far — hooks installed twice? user-level and project-level both fire)`); }
      return {};
    }
    this.recent.set(s.id, { key: dedupKey, at: now(), warnedAt: prev?.warnedAt || 0 });
    s.lastEventAt = now(); s.lastEvent = ev; s.hookSeen = true; s.statusSource = 'hook';
    if (s.status === 'ended' && ev !== 'SessionEnd') { s.endedAt = null; s.endReason = null; } // any later event revives it

    switch (ev) {
      case 'SessionStart': {
        s.endedAt = null; s.endReason = null; s.source = input.source;
        if (input.session_title) s.name = input.session_title;
        this.setStatus(s, 'idle');
        this.addMessage(s, { kind: 'event', text: `session start (${input.source || 'startup'})` });
        const ctx = [];
        const run = this.flows.runOf(s.id);
        if (run) ctx.push(`[agenthub] This session takes part in flow run ${run.id} ("${run.flow.name}") as ${this.flows.roleOf(run, s.id).toUpperCase()}. Instructions from the hub arrive prefixed with [agent-hub]; your final message of each turn is relayed according to the flow.`);
        const pending = this.takeOutbox(s);
        if (pending) ctx.push(pending);
        this.save();
        return ctx.length ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx.join('\n\n') } } : {};
      }
      case 'UserPromptSubmit': {
        s.turns += 1; s.attention = null;
        this.setStatus(s, 'working');
        this.addMessage(s, { kind: 'user', text: input.prompt || '' });
        if (!s.helper && HELPER_PROMPT.test(input.prompt || '')) {
          // The ChatGPT app forks a short helper thread per turn ("suggest a next message"); it is not a conversation.
          this.markHelper(s, 'app helper', { name: 'app helper (suggested next message)' });
          this.emit('state', {}); // the UI already saw its SessionStart: make it reload the filtered list
        }
        const pending = this.takeOutbox(s);
        return pending ? { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: pending } } : {};
      }
      case 'PreToolUse':
      case 'PostToolUse': {
        s.attention = null;
        if (ev === 'PostToolUse') {
          s.toolCalls += 1;
          this.addMessage(s, { kind: 'tool', text: `${input.tool_name}: ${summarizeToolInput(input.tool_name, input.tool_input)}`, meta: { tool: input.tool_name, id: input.tool_use_id } });
        }
        this.setStatus(s, 'working');
        return {};
      }
      case 'Stop': {
        const text = input.last_assistant_message || '';
        s.attention = null;
        this.addMessage(s, { kind: 'assistant', text, meta: { stopHookActive: !!input.stop_hook_active, turnId: input.turn_id } });
        this.setStatus(s, 'idle');
        this.brain.onTurn(s);
        if (s.mainRoot) this.scheduleRepoRefresh(s.mainRoot);
        this.stopping.add(s.id);
        try {
          let decision = null;
          let relay = null;
          const run = this.flows.runOf(s.id);
          if (s.muted) this.log(`${s.id} is muted; its turn is not relayed`);
          else if (run && !run.hold) {
            // No hold: answer the hook now; checks and routing go on in the background so the agent is not frozen.
            const routed = this.flows.onStop(s, text).catch((err) => { this.log(`flow error on ${s.id}: ${err.message}`); return null; });
            await Promise.race([routed, new Promise((r) => setTimeout(r, 50))]); // the synchronous part (busy-target guard) has run by then
          } else if (run) {
            try { relay = await this.flows.onStop(s, text); } catch (err) { this.log(`flow error on ${s.id}: ${err.message}`); }
          }
          const pending = this.takeOutbox(s);
          if (pending) decision = { decision: 'block', reason: pending };
          else if (relay?.hold) {
            this.setStatus(s, 'waiting');
            this.log(`holding ${s.id} until its partner answers`);
            const got = await this.waitForHold(s.id, req, res);
            if (got === undefined) { this.log(`${s.id} dropped its held Stop hook (Esc, hook timeout or a new turn)`); if (s.status === 'waiting') this.setStatus(s, 'idle'); return null; }
            if (got) decision = got; else { this.log(`hold on ${s.id} expired without a message`); if (s.status === 'waiting') this.setStatus(s, 'idle'); }
          }
          if (decision && s.status !== 'ended') this.setStatus(s, 'working');
          this.save();
          return decision || {};
        } finally { this.stopping.delete(s.id); }
      }
      case 'Interrupt': {
        this.addMessage(s, { kind: 'event', text: 'turn interrupted' });
        this.setStatus(s, 'idle');
        this.flushOutbox(s).catch((err) => this.log(`flush ${s.id}: ${err.message}`));
        return {};
      }
      case 'SessionEnd': {
        s.endedAt = now(); s.endReason = input.reason || 'other';
        this.addMessage(s, { kind: 'event', text: `session end (${s.endReason})` });
        this.setStatus(s, 'ended');
        this.releaseHold(s.id, null, { gone: true });
        const run = this.flows.runOf(s.id);
        if (run && s.endReason !== 'clear' && s.endReason !== 'resume') this.alert({ level: 'warn', sessionId: s.id, runId: run.id, title: `${s.agent} session in run ${run.id} ended`, detail: `role ${this.flows.roleOf(run, s.id)}; the run cannot continue until it is resumed or rebound`, key: `ended:${s.id}:${run.id}` });
        this.save();
        return {};
      }
      case 'Notification': {
        const t = input.notification_type || 'notification';
        this.addMessage(s, { kind: 'event', text: `${t}: ${input.message || ''}` });
        if (['permission_prompt', 'elicitation_dialog'].includes(t)) { // idle_prompt only means "idle for a minute": not an alert
          s.attention = { type: t, message: input.message || '', ts: now() };
          this.emit('session', s);
          if (t === 'permission_prompt') this.alert({ level: 'warn', sessionId: s.id, title: `${s.agent} "${s.name || s.project || s.sessionId.slice(0, 8)}" needs a permission`, detail: input.message || '', key: `perm:${s.id}:${s.toolCalls}` });
        }
        return {};
      }
      case 'SubagentStart': case 'SubagentStop': case 'PreCompact': case 'PostCompact': case 'TaskCreated': case 'TaskCompleted': {
        this.addMessage(s, { kind: 'event', text: `${ev}${input.agent_type ? ` (${input.agent_type})` : ''}${input.task_subject ? `: ${input.task_subject}` : ''}` });
        return {};
      }
      default:
        this.addMessage(s, { kind: 'event', text: ev });
        return {};
    }
  }

  /** A run that has waited a long time for one session probably means that session is stuck or needs a human. */
  checkStalls() {
    for (const run of Object.values(this.runs)) {
      if (run.status !== 'running' || !run.expecting?.since || now() - run.expecting.since < HOLD_ALERT_MS) continue;
      const sid = run.expecting.sessionId; const s = this.sessions[sid];
      this.alert({ level: 'warn', sessionId: sid, runId: run.id, title: `Run ${run.id} has waited ${Math.round((now() - run.expecting.since) / 60000)} min for ${s?.agent || ''} "${s?.name || s?.project || sid}" at step "${run.step}"`, detail: `that session is ${s?.status || 'unknown'}${s?.muted ? ' and muted' : ''}; the partner is ${this.holds.has(Object.values(run.bindings).find((x) => x !== sid)) ? 'held' : 'idle'}`, key: `stall:${run.id}:${run.expecting.since}` });
    }
  }

  // ------------------------------------------------------------------ registry sync (Claude live sessions)
  /**
   * Codex keeps no live registry, so recent threads are discovered from ~/.codex (rollouts + index):
   * they appear like Claude's registry sessions (idle while recently active, ended when not) and
   * become live the moment one of their hooks fires. Pushing into one works whenever a Codex
   * process still has the thread loaded (ChatGPT app, TUI); otherwise the message waits for its
   * next prompt.
   */
  syncCodexThreads() {
    if (!(CODEX_DISCOVER_DAYS > 0)) return;
    let changed = false; let found = 0;
    let threads = [];
    try { threads = readCodexThreads({ days: CODEX_DISCOVER_DAYS }); } catch (err) { this.log(`codex discovery: ${err.message}`); return; }
    for (const t of threads) {
      const id = `codex:${t.id}`;
      let s = this.sessions[id];
      if (!s) {
        s = this.upsert('codex', { session_id: t.id, cwd: t.cwd, transcript_path: t.file }, { fromRegistry: true, quiet: true });
        s.discovered = true; s.createdAt = t.startedAt; s.startedAt = t.startedAt; s.lastEventAt = t.lastActivityAt;
        if (t.name) { s.name = t.name; s.nameSource = 'index'; }
        if (now() - t.lastActivityAt > STALE_MS) { s.status = 'ended'; s.endedAt = t.lastActivityAt; s.endReason = 'inactive'; }
        this.addMessage(s, { kind: 'event', text: `discovered in ~/.codex (${t.originator || 'unknown origin'}); transcript available, no hook event yet` });
        found += 1; changed = true;
      }
      if (t.originator && !s.originator) { s.originator = t.originator; s.cliVersion = t.cliVersion; changed = true; }
      if (!s.transcriptPath) { s.transcriptPath = t.file; changed = true; }
      if (t.subagent && this.markHelper(s, t.subagentKind ? `${t.subagentKind} sub-agent` : 'sub-agent', { parent: t.parentThreadId })) changed = true;
      if (t.name && !s.name) { s.name = t.name; s.nameSource = 'index'; changed = true; }
      // Activity without hooks (hooks not trusted yet, or an older thread resumed): keep it from going stale.
      if (!s.hookSeen && t.lastActivityAt > (s.lastEventAt || 0)) {
        s.lastEventAt = t.lastActivityAt;
        if (s.status === 'ended' && (s.endReason === 'inactive' || /^stale/.test(s.endReason || '')) && now() - t.lastActivityAt <= STALE_MS) { s.status = 'idle'; s.endedAt = null; s.endReason = null; }
        changed = true;
      }
    }
    if (found) this.log(`discovered ${found} codex thread(s) from ~/.codex (last ${CODEX_DISCOVER_DAYS} days)`);
    if (changed) { this.save(); this.emit('state', {}); }
  }

  syncRegistry() {
    let changed = false;
    const seen = new Set();
    for (const r of readClaudeRegistry()) {
      const id = `claude:${r.sessionId}`; seen.add(id);
      let s = this.sessions[id];
      if (!s) { s = this.upsert('claude', { session_id: r.sessionId, cwd: r.cwd }, { fromRegistry: true }); changed = true; }
      const before = JSON.stringify([s.status, s.name, s.pid, s.registryStatus]);
      s.pid = r.pid; s.sock = r.sock; s.entrypoint = r.entrypoint || s.entrypoint; s.hostSessionId = r.hostSessionId || s.hostSessionId;
      s.registryStatus = r.status; s.alive = true;
      if (r.name && s.nameSource !== 'user') s.name = r.name;
      if (s.status === 'ended') { s.status = 'idle'; s.endedAt = null; s.endReason = null; }
      // Hooks are authoritative once seen: every turn start fires UserPromptSubmit. The registry only
      // (a) drives sessions without hooks and (b) rescues a session stuck in "working" (e.g. Esc, no Stop).
      // The registry reports "busy" while async hooks (the mailbox poller) run, so it must never flip idle→working.
      if (!s.hookSeen) s.status = r.status === 'busy' ? 'working' : 'idle';
      else if (s.status === 'working' && r.status === 'idle' && now() - s.lastEventAt > 15000 && !this.holds.has(id) && !this.stopping.has(id)) { s.status = 'idle'; this.flushOutbox(s).catch(() => {}); }
      if (before !== JSON.stringify([s.status, s.name, s.pid, s.registryStatus])) changed = true;
    }
    for (const s of Object.values(this.sessions)) {
      if (s.agent === 'claude' && s.alive && !seen.has(s.id)) {
        s.alive = false;
        if (s.status !== 'ended') { s.status = 'ended'; s.endedAt = now(); s.endReason = 'process gone'; this.releaseHold(s.id, null); changed = true; }
      }
    }
    const names = readCodexSessionNames();
    for (const s of Object.values(this.sessions)) {
      if (s.agent === 'codex' && !s.name && names.get(s.sessionId)) { s.name = names.get(s.sessionId); changed = true; }
      // Sessions we cannot see a process for (Codex, simulations) go stale after STALE_MS without any hook event.
      if (s.status !== 'ended' && s.agent !== 'claude' && !this.holds.has(s.id) && !this.flows.runOf(s.id) && now() - (s.lastEventAt || 0) > STALE_MS) {
        s.status = 'ended'; s.endedAt = now(); s.endReason = 'stale (no events for a long time)'; this.releaseHold(s.id, null); changed = true;
        if (!s.helper) this.log(`${s.id} marked ended: no events for ${Math.round(STALE_MS / 60000)} min`);
      }
    }
    if (changed) { this.save(); this.emit('state', { reason: 'registry' }); }
  }

  // ------------------------------------------------------------------ repos
  repoRoots() {
    const roots = new Set(this.extraRepos);
    for (const s of Object.values(this.sessions)) if (s.status !== 'ended' && s.mainRoot) roots.add(s.mainRoot);
    return [...roots];
  }

  scheduleRepoRefresh(root) {
    this.repoTimers ||= new Map();
    if (this.repoTimers.has(root)) return;
    this.repoTimers.set(root, setTimeout(() => { this.repoTimers.delete(root); this.refreshRepo(root).catch((e) => this.log(`repo ${root}: ${e.message}`)); }, 2000));
  }

  async refreshRepo(root) {
    const info = await repoInfo(root, Object.values(this.sessions));
    this.repos[root] = info;
    this.emit('repo', info);
    return info;
  }

  async refreshRepos() {
    const roots = this.repoRoots();
    for (const r of Object.keys(this.repos)) if (!roots.includes(r)) delete this.repos[r];
    await Promise.all(roots.map((r) => this.refreshRepo(r).catch((e) => this.log(`repo ${r}: ${e.message}`))));
  }

  // ------------------------------------------------------------------ views
  stateView() {
    const sessions = Object.values(this.sessions).filter((s) => !s.helper).map((s) => this.publicSession(s)).sort((a, b) => (b.lastEventAt || 0) - (a.lastEventAt || 0));
    return {
      hub: { version: VERSION, startedAt: this.startedAt, home: HOME, holds: [...this.holds.keys()], mailboxes: [...this.mailboxes.keys()], hookClient: path.join(HOME, 'hooks', 'hook-client.mjs'), llm: this.llm.status() },
      sessions,
      runs: Object.values(this.runs).map((r) => this.flows.publicRun(r)).sort((a, b) => b.createdAt - a.createdAt),
      flows: this.flows.list(),
      repos: Object.values(this.repos).sort((a, b) => a.name.localeCompare(b.name)),
      digest: this.digest,
      alerts: [...this.alerts].sort((a, b) => Number(a.acked) - Number(b.acked) || b.ts - a.ts),
    };
  }
}

// ---------------------------------------------------------------------- HTTP
const hub = new Hub();

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(data);
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const json = async (req) => JSON.parse((await readBody(req)) || '{}');

function authorized(req, url) {
  if (!TOKEN) return true;
  const h = req.headers.authorization || '';
  return h === `Bearer ${TOKEN}` || url.searchParams.get('token') === TOKEN;
}

function serveStatic(res, rel) {
  const file = path.normalize(path.join(ROOT, 'ui', rel));
  const uiRoot = path.join(ROOT, 'ui');
  if (!file.startsWith(uiRoot) || file.startsWith(path.join(uiRoot, 'mock')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { send(res, 404, 'not found'); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store', 'content-security-policy': "frame-ancestors 'none'" });
  const stream = fs.createReadStream(file);
  stream.on('error', (err) => { hub.log(`static ${rel}: ${err.message}`); res.destroy(); });
  stream.pipe(res);
}

/** A browser request must come from this hub's own page (or another loopback page); other local tools send no Origin. */
function crossSite(req) {
  const origin = req.headers.origin;
  if (origin === 'null') return 'opaque origin';
  if (origin) {
    let o; try { o = new URL(origin); } catch { return `origin ${origin}`; }
    const same = o.host.toLowerCase() === String(req.headers.host || '').toLowerCase();
    if (!same && !(LOOPBACK.has(hostOf(o.host)) && hostAllowed(req.headers.host))) return `origin ${origin}`;
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') return 'sec-fetch-site cross-site';
  return null;
}

const sessionById = (res, id) => { const sid = decodeURIComponent(id); const s = safeId(sid) ? hub.sessions[sid] : null; if (!s) send(res, 404, { error: 'unknown session' }); return s; };

const server = http.createServer(async (req, res) => {
  let p = '';
  let m;
  try {
    const url = new URL(req.url, 'http://localhost'); // the base only serves relative parsing; a bad request line is a 400, not a crash
    p = url.pathname;
    if (!hostAllowed(req.headers.host)) return send(res, 400, { error: 'unexpected Host header' }); // DNS-rebinding guard
    const xs = crossSite(req);
    if (xs) return send(res, 403, { error: `cross-site request refused (${xs})` });
    if (p === '/' || p === '/index.html') return serveStatic(res, 'index.html');
    if (p.startsWith('/ui/')) return serveStatic(res, p.slice(4));
    if (p === '/healthz') return send(res, 200, { ok: true, version: VERSION });
    if (!authorized(req, url)) return send(res, 401, { error: 'unauthorized' });
    const hasBody = Number(req.headers['content-length'] || 0) > 0 || !!req.headers['transfer-encoding'];
    if (req.method !== 'GET' && hasBody && !/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'send JSON with Content-Type: application/json' });

    // ---- hooks
    if ((m = p.match(/^\/hook\/(claude|codex)$/)) && req.method === 'POST') {
      const input = await json(req);
      if (!input || typeof input !== 'object' || Array.isArray(input)) return send(res, 400, { error: 'hook input must be a JSON object' });
      const out = await hub.handleHook(m[1], input, req, res);
      if (out === null) return;
      if (out?.error) { hub.log(`rejected ${m[1]} hook (${input.hook_event_name || 'no event'} from ${String(input.session_id || '?').slice(0, 8)}): ${out.error}`); return send(res, 400, out); }
      return send(res, 200, out);
    }

    // ---- mailbox long-poll
    if ((m = p.match(/^\/mailbox\/([^/]+)$/)) && req.method === 'GET') {
      const sid = decodeURIComponent(m[1]); const s = safeId(sid) ? hub.sessions[sid] : null;
      if (!s) return send(res, 404, { error: 'unknown session' });
      if (s.status === 'ended') return send(res, 410, { error: 'session ended' });
      // Only an idle session that is not mid-Stop may be woken by a poll; otherwise the outbox waits for its turn end.
      const pending = s.status === 'idle' && !hub.stopping.has(sid) && !s.muted ? hub.takeOutbox(s, 'mailbox') : null;
      if (pending) { hub.setStatus(s, 'working'); hub.log(`→ ${sid} via mailbox (a poll picked up the outbox)`); return send(res, 200, { text: pending }); }
      const wait = Math.min(Number(url.searchParams.get('wait') || 25000), MAILBOX_MAX_MS);
      const got = await new Promise((resolve) => {
        const entry = { resolve: (v) => { clearTimeout(entry.timer); if (hub.mailboxes.get(sid) === entry) hub.mailboxes.delete(sid); resolve(v); } };
        entry.timer = setTimeout(() => entry.resolve(null), wait);
        req.on('close', () => entry.resolve(undefined));
        const stale = hub.mailboxes.get(sid); if (stale) stale.resolve({ replaced: true });
        hub.mailboxes.set(sid, entry); hub.emit('session', s);
      });
      hub.emit('session', s);
      if (got === undefined) return;
      if (got?.replaced) return send(res, 409, { error: 'replaced by a newer poller' }); // the old poller exits
      if (got?.gone) return send(res, 410, { error: 'session ended' });
      if (!got) { res.writeHead(204); return res.end(); }
      return send(res, 200, got);
    }

    // ---- SSE
    if (p === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(': connected\n\n');
      hub.sse.add(res);
      const ka = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* */ } }, 15000);
      req.on('close', () => { clearInterval(ka); hub.sse.delete(res); });
      return;
    }

    // ---- state / log
    if (p === '/api/state' && req.method === 'GET') return send(res, 200, hub.stateView());
    if (p === '/api/log' && req.method === 'GET') return send(res, 200, hub.logs);

    // ---- sessions
    if ((m = p.match(/^\/api\/sessions\/([^/]+)$/))) {
      const s = sessionById(res, m[1]); if (!s) return;
      if (req.method === 'GET') return send(res, 200, { ...hub.publicSession(s), messages: s.messages, outbox: s.outbox, runDetail: s.runId ? hub.flows.publicRun(hub.runs[s.runId]) : null });
      if (req.method === 'DELETE') { const run = hub.flows.runOf(s.id); if (run) hub.flows.stop(run.id, 'session forgotten'); hub.releaseHold(s.id); delete hub.sessions[s.id]; hub.save(); hub.emit('state', {}); return send(res, 200, { ok: true }); }
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/transcript$/)) && req.method === 'GET') {
      const s = sessionById(res, m[1]); if (!s) return;
      return send(res, 200, readTranscript(s, { limit: Number(url.searchParams.get('limit') || 300) }));
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/send$/)) && req.method === 'POST') {
      const s = sessionById(res, m[1]); if (!s) return;
      const body = await json(req);
      if (!body.text?.trim()) return send(res, 400, { error: 'text required' });
      const transport = await hub.deliver(s.id, { kind: body.kind || 'hub', text: body.text, meta: { from: 'ui' } });
      return send(res, 200, { ok: true, transport });
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/release$/)) && req.method === 'POST') {
      const s = sessionById(res, m[1]); if (!s) return;
      hub.releaseHold(s.id, null); hub.log(`hold on ${s.id} released by user`);
      return send(res, 200, { ok: true });
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/name$/)) && req.method === 'POST') {
      const s = sessionById(res, m[1]); if (!s) return;
      const body = await json(req);
      s.name = body.name || null; s.nameSource = body.name ? 'user' : null; hub.save(); hub.emit('session', s);
      return send(res, 200, { ok: true });
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/mute$/)) && req.method === 'POST') {
      const s = sessionById(res, m[1]); if (!s) return;
      const body = await json(req);
      s.muted = body.muted !== false;
      hub.log(`${s.id} ${s.muted ? 'muted' : 'unmuted'}`);
      let flushed = null;
      if (!s.muted) flushed = await hub.flushOutbox(s);
      hub.save(); hub.emit('session', s);
      return send(res, 200, { ok: true, muted: s.muted, flushed });
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/summarize$/)) && req.method === 'POST') {
      const s = sessionById(res, m[1]); if (!s) return;
      if (!hub.llm.enabled) return send(res, 409, { error: `llm disabled: ${hub.llm.reason}` });
      const summary = await hub.brain.summarize(s, { force: true });
      return send(res, 200, { summary });
    }

    // ---- flows / runs
    if (p === '/api/flows' && req.method === 'GET') return send(res, 200, hub.flows.list());
    if ((m = p.match(/^\/api\/flows\/([\w-]+)$/))) {
      if (req.method === 'GET') { const f = hub.flows.get(m[1]); return f ? send(res, 200, f) : send(res, 404, { error: 'unknown flow' }); }
      if (req.method === 'PUT') { const body = await json(req); body.id = m[1]; return send(res, 200, hub.flows.save(body)); }
      if (req.method === 'DELETE') { hub.flows.remove(m[1]); return send(res, 200, { ok: true }); }
    }
    if (p === '/api/runs' && req.method === 'GET') return send(res, 200, Object.values(hub.runs).map((r) => hub.flows.publicRun(r)).sort((a, b) => b.createdAt - a.createdAt));
    if (p === '/api/runs' && req.method === 'POST') { const run = await hub.flows.start(await json(req)); return send(res, 200, hub.flows.publicRun(run)); }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)$/)) && req.method === 'GET') { const r = hub.runs[m[1]]; return r ? send(res, 200, { ...hub.flows.publicRun(r), flow: r.flow }) : send(res, 404, { error: 'unknown run' }); }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/(stop|advance|swap|retry-checks|message|delete)$/)) && req.method === 'POST') {
      const [, id, action] = m; const body = await json(req);
      if (!hub.runs[id]) return send(res, 404, { error: 'unknown run' });
      if (action === 'stop') return send(res, 200, hub.flows.publicRun(hub.flows.stop(id)));
      if (action === 'advance') return send(res, 200, hub.flows.publicRun(await hub.flows.advance(id, body.stepId)));
      if (action === 'swap') return send(res, 200, hub.flows.publicRun(hub.flows.swap(id, body.a, body.b)));
      if (action === 'retry-checks') return send(res, 200, { checks: await hub.flows.retryChecks(id) });
      if (action === 'message') return send(res, 200, await hub.flows.message(id, body.role, body.text));
      hub.flows.stop(id, 'deleted'); delete hub.runs[id]; hub.save(); hub.emit('state', {}); return send(res, 200, { ok: true });
    }

    // ---- repos / worktrees / spawn
    const knownRoot = async (root) => { if (!root) return null; if (hub.repos[root]) return root; const real = await repoRootOf(path.resolve(root)); return real && hub.repos[real] ? real : null; };
    if (p === '/api/repos' && req.method === 'GET') return send(res, 200, Object.values(hub.repos));
    if (p === '/api/repos' && req.method === 'POST') {
      const body = await json(req); const root = await repoRootOf(path.resolve(body.root || ''));
      if (!root) return send(res, 400, { error: 'not a git repository' });
      if (!hub.extraRepos.includes(root)) { hub.extraRepos.push(root); hub.save(); }
      return send(res, 200, await hub.refreshRepo(root));
    }
    if (p === '/api/repos' && req.method === 'DELETE') {
      const given = url.searchParams.get('root') || '';
      const root = (await knownRoot(given)) || given;
      const i = hub.extraRepos.indexOf(root);
      if (i >= 0) hub.extraRepos.splice(i, 1); delete hub.repos[root]; hub.save(); hub.emit('state', {});
      return send(res, 200, { ok: true });
    }
    if (p === '/api/repos/refresh' && req.method === 'POST') { const body = await json(req); if (body.root) { const root = (await knownRoot(body.root)) || body.root; await hub.refreshRepo(root); } else await hub.refreshRepos(); return send(res, 200, Object.values(hub.repos)); }
    if (p === '/api/repos/worktrees' && req.method === 'POST') {
      const body = await json(req);
      const root = await knownRoot(body.root);
      if (!root) return send(res, 400, { error: 'unknown repo root (add it first)' });
      const r = await createWorktree(root, { branch: body.branch, base: body.base, path: body.path });
      hub.log(`worktree ${r.created ? 'created' : 'added'}: ${r.path} (${r.branch})`);
      await hub.refreshRepo(root);
      return send(res, 200, r);
    }
    if (p === '/api/repos/worktrees' && req.method === 'DELETE') {
      const body = await json(req);
      if (!body.path || typeof body.path !== 'string') return send(res, 400, { error: 'path required' });
      const wanted = path.resolve(body.path);
      const owner = Object.entries(hub.repos || {}).find(([, r]) => (r?.worktrees || []).some((w) => path.resolve(w?.path || '') === wanted));
      const viaGit = async () => { try { const mr = await mainRootOf(wanted); return mr ? knownRoot(mr) : null; } catch { return null; } };
      const root = (await knownRoot(body.root)) || (owner ? await knownRoot(owner[1].root || owner[0]) : null) || (await viaGit());
      if (!root) return send(res, 400, { error: 'no watched repo owns that worktree path (pass root)' });
      await removeWorktree(root, body.path, !!body.force);
      hub.log(`worktree removed: ${body.path}`);
      await hub.refreshRepo(root);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/spawn' && req.method === 'POST') {
      const body = await json(req);
      if (!body.agent || !body.prompt) return send(res, 400, { error: 'agent and prompt are required' });
      let cwd = typeof body.cwd === 'string' ? body.cwd.replace(/^~(?=\/|$)/, os.homedir()) : '';
      if (body.worktree?.root) {
        const root = await knownRoot(body.worktree.root);
        if (!root) return send(res, 400, { error: 'worktree.root must be a repo the hub already watches' });
        const r = await createWorktree(root, { branch: body.worktree.branch, base: body.worktree.base }); cwd = r.path; hub.log(`worktree ${r.created ? 'created' : 'added'} for spawn: ${r.path}`); hub.refreshRepo(root).catch(() => {});
      }
      if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return send(res, 400, { error: `cwd is not a directory: ${cwd}` });
      if (path.resolve(cwd) === os.homedir() || path.resolve(cwd) === '/') return send(res, 400, { error: 'refusing to start an agent in the home or root directory' });
      const hookClient = [path.join(HOME, 'hooks', 'hook-client.mjs'), path.join(ROOT, 'hooks', 'hook-client.mjs')].find((f) => fs.existsSync(f)) || null;
      const mailboxScript = hookClient ? path.join(path.dirname(hookClient), 'mailbox.mjs') : null;
      if (body.agent === 'claude' && body.background !== false && !claudeTrusts(cwd)) return send(res, 400, { error: `Claude Code will not start a background session in ${cwd}: that folder's trust prompt was never accepted. Run claude there once and accept it, or pass background:false for a one-shot session.` });
      let info = null;
      const onExit = ({ code, signal, ms, logFile }) => {
        if (code === 0 && (info?.oneShot || ms > 20_000)) return; // a one-shot that finished, or a long-lived session that ended normally
        let tail = ''; try { tail = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-3).join('\n').slice(0, 600); } catch { /* no log */ }
        hub.log(`spawned ${body.agent} (pid ${info?.pid}) exited with ${code ?? signal} after ${(ms / 1000).toFixed(1)} s: ${tail.split('\n')[0] || 'no output'}`);
        hub.alert({ level: 'warn', title: `Spawned ${body.agent} session exited after ${(ms / 1000).toFixed(0)} s (${code ?? signal})`, detail: tail || `no output; see ${logFile}`, key: `spawn-exit:${info?.pid}` });
      };
      info = await spawnSession({ agent: body.agent, cwd, prompt: String(body.prompt), model: body.model, background: body.background, logDir: path.join(HOME, 'spawned'), hookClient, mailboxScript: mailboxScript && fs.existsSync(mailboxScript) ? mailboxScript : null, hubUrl: `http://${HOST}:${PORT}`, onExit });
      const r = info;
      hub.log(`spawn uses inline hooks: ${r.hooksInline}`);
      hub.log(`spawned ${body.agent} (pid ${r.pid}) in ${cwd}: ${r.command.slice(0, 160)}`);
      return send(res, 200, { ...r, cwd });
    }

    // ---- llm / digest / alerts
    if (p === '/api/llm' && req.method === 'GET') return send(res, 200, hub.llm.status());
    if (p === '/api/llm/ask' && req.method === 'POST') { const body = await json(req); if (!body.question?.trim()) return send(res, 400, { error: 'question required' }); return send(res, 200, { answer: await hub.brain.answer(body.question) }); }
    if (p === '/api/digest/refresh' && req.method === 'POST') { if (!hub.llm.enabled) return send(res, 409, { error: `llm disabled: ${hub.llm.reason}` }); return send(res, 200, await hub.brain.digest()); }
    if (p === '/api/alerts/ack-all' && req.method === 'POST') { for (const a of hub.alerts) a.acked = true; hub.save(); hub.emit('state', {}); return send(res, 200, { ok: true }); }
    if (p === '/api/alerts' && req.method === 'DELETE') { hub.alerts.length = 0; hub.save(); hub.emit('state', {}); return send(res, 200, { ok: true }); }
    if ((m = p.match(/^\/api\/alerts\/([\w-]+)\/ack$/)) && req.method === 'POST') { const a = hub.alerts.find((x) => x.id === m[1]); if (!a) return send(res, 404, { error: 'unknown alert' }); a.acked = true; hub.save(); hub.emit('state', {}); return send(res, 200, { ok: true }); }

    send(res, 404, { error: 'not found' });
  } catch (err) {
    const status = err.status || (err instanceof SyntaxError || err.code === 'ERR_INVALID_URL' ? 400 : 500);
    hub.log(`error ${req.method} ${p || req.url}: ${err.message}`);
    if (!res.headersSent) send(res, status, { error: status === 400 ? `bad request: ${err.message}` : err.message });
    else res.destroy();
  }
});

// A bad request or a lost child process must never take the hub down with every session's state in flight.
process.on('unhandledRejection', (err) => { hub.log(`unhandled rejection: ${err?.stack || err}`); try { hub.store.flush(); } catch { /* best effort */ } });
process.on('uncaughtException', (err) => { hub.log(`uncaught exception: ${err?.stack || err}`); try { hub.store.flush(); } catch { /* best effort */ } });

server.listen(PORT, HOST, async () => {
  hub.log(`agenthub ${VERSION} listening on http://${HOST}:${PORT} (state in ${HOME})`);
  hub.syncRegistry();
  setInterval(() => hub.syncRegistry(), 5000).unref();
  hub.syncCodexThreads();
  setInterval(() => hub.syncCodexThreads(), 30_000).unref();
  setInterval(() => hub.checkStalls(), 60_000).unref();
  if (MIGRATION_NOTE) hub.log(MIGRATION_NOTE);
  hub.llm.init().then(() => { hub.emit('state', { reason: 'llm' }); if (hub.llm.enabled) hub.brain.markDirty(); });
  hub.refreshRepos().catch(() => {});
  setInterval(() => hub.refreshRepos().catch(() => {}), REPO_REFRESH_MS).unref();
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { hub.store.flush(); process.exit(0); });
