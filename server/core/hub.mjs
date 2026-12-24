#!/usr/bin/env node
import { Usage } from './usage.mjs';
import { catalogUsageRates } from './usage-prices.mjs';
import { hookChild, noteChild, foreignTranscript } from './native-children.mjs';
import { expandComparison } from '../flows/comparisons.mjs';
import { expandCollaboration } from '../flows/collaborations.mjs';
/**
 * agenthub — local coordination server for Claude Code and Codex CLI sessions (v2).
 *
 *   node server/core/hub.mjs            # http://127.0.0.1:4777   (docs/api.md is the contract)
 *
 * Inputs:  hook events from both tools (hooks/hook-client.mjs), Claude Code's live-session
 *          registry (~/.claude/sessions), Codex thread names, git (worktrees, status, PRs).
 * Outputs: messages delivered into sessions (held Stop hook → mailbox → codex queue → outbox),
 *          flow runs (server/flows/engine.mjs), LLM summaries/digest/alerts (server/brain/brain.mjs), SSE + UI.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Db } from './db.mjs';
import { attentionResolutions, stallActivity } from './attention.mjs';
import { deliveryText } from './delivery.mjs';
import { describe as describeReach, desktopEvidence, inTerminal, interfaceOf, recoveryOf, shortId, titleOf } from './reach.mjs';
import { readInstructionPage } from './instructions.mjs';
import { FlowEngine, SCHEMAS } from '../flows/engine.mjs';
import { Artifacts, canonical } from '../flows/artifacts.mjs';
import { RoleIdentity, PROTOCOL as MCP_PROTOCOL, fail as apiFail, redactSecrets } from './identity.mjs';
import { Agents } from './delegation.mjs';
import { AgentBootstrap } from './agent-bootstrap.mjs';
import { Board, BOARD_SENTENCE } from './board.mjs';
import { SessionComparisons } from './session-comparisons.mjs';
import { SessionDiscovery } from './session-discovery.mjs';
import { SessionLinks } from './session-links.mjs';
import { checkCode, reviewsByCommit, samePlace } from './checkout.mjs';
import { Handoffs } from './handoff.mjs';
import { gitReviewContext } from '../flows/evidence/git-context.mjs';
import { ReviewDrafts } from '../flows/evidence/review-drafts.mjs';
import { Brain } from '../brain/brain.mjs';
import { LLM } from '../brain/llm.mjs';
import { MessageSummaries } from '../brain/summaries.mjs';
import { TaskSummaries } from '../brain/task-summaries.mjs';
import { RunTitles } from '../brain/run-titles.mjs';
import { observedModel, modelCatalog } from '../transport/models.mjs';
import { BIND_GRACE_MS, readTranscript, ingestTranscript, recordStopEntry } from '../transport/transcript.mjs';
import { providers as launchProviders, which, checkEffort, alive } from '../transport/launch.mjs';
import { gitInfo, readClaudeRegistry, readCodexIndex, codexQueue, spawnSession, claudeTrusts, readCodexThreads, readRolloutMeta, runsInside, leftBehind } from '../transport/adapters.mjs';
import { reviewContext } from '../flows/evidence/review-context.mjs';
import { repoInfo, createWorktree, removeWorktree, repoRootOf, mainRootOf, canonicalPath } from '../integrations/git.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
// Settings: AGENTHUB_<NAME> (the old AGENT_HUB_<NAME> spelling is still honoured).
const env = (name, fallback) => process.env[`AGENTHUB_${name}`] ?? process.env[`AGENT_HUB_${name}`] ?? fallback;
const HOST = env('HOST', '127.0.0.1');
const PORT = Number(env('PORT', 4777));
const HOME = env('HOME', '') || path.join(os.homedir(), '.agenthub');
const LEGACY_HOME = path.join(os.homedir(), '.agent-hub');
const TOKEN = env('TOKEN', '');
// Public executable contract: an installed command, or the bin declared by this checkout.
const CLI_BIN = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).bin;
const CLI_ENTRY = typeof CLI_BIN === 'string' ? CLI_BIN : CLI_BIN.agenthub;
const INSTRUCTION_COMMAND = env('COMMAND', '')
  ? [env('COMMAND'), 'instruction', 'read']
  : [process.execPath, '--no-warnings', path.resolve(ROOT, CLI_ENTRY), 'instruction', 'read'];
const HOLD_MAX_MS = Number(env('HOLD_SECONDS', 3300)) * 1000;
const MAILBOX_MAX_MS = Number(env('MAILBOX_SECONDS', 1500)) * 1000;
const REPO_REFRESH_MS = Number(env('REPO_REFRESH_SECONDS', 30)) * 1000;
const STALE_MS = Number(env('STALE_MINUTES', 180)) * 60_000;
const CODEX_DISCOVER_DAYS = Number(env('CODEX_DISCOVER_DAYS', 3)); // Codex discovery: every unarchived catalog thread + rollouts modified this many days back (0 = off)
const HOLD_ALERT_MS = Number(env('HOLD_ALERT_MINUTES', 20)) * 60_000;
const LAUNCH_TIMEOUT_MS = Number(env('LAUNCH_TIMEOUT_SECONDS', 120)) * 1000; // a launched role must send its first hook within this
const AGENT_RECONCILE_MS = Number(env('AGENT_RECONCILE_SECONDS', 5)) * 1000; // agents (docs/api.md: Agents): exited attempts, stale reservations, resumes
const AGENT_RESUME_ATTEMPTS = Number(env('AGENT_RESUME_ATTEMPTS', 3)); // resumes per pending set before the owner is asked
const AGENT_RESUME_BACKOFF_MS = Number(env('AGENT_RESUME_BACKOFF_SECONDS', 60)) * 1000; // between resumes, doubled per attempt
const AGENT_MAX_WORKERS = Number(env('AGENT_MAX_WORKERS', 8));
const BOARDS_ENABLED = !['false', '0'].includes(String(env('BOARDS_ENABLED', 'true')).toLowerCase());
const BOARD_EXPIRY_MS = Number(env('BOARD_EXPIRY_DAYS', 30)) * 86_400_000; // boards (docs/api.md: Boards): a shared post expires this long after its last confirmed use
const ASSISTED_LAUNCH_TIMEOUT_MS = Number(env('ASSISTED_LAUNCH_TIMEOUT_SECONDS', 900)) * 1000; // a desktop role: a person opens the link and presses Send
const DEDUP_MS = 3000;
const WAKE_CONFIRM_MS = 2000; // how long a sender waits to hear that the turn its message causes began (about 0.1 s)
const CAPTURE_DELAYS_MS = [0, 1500, 5000, 15000]; // transcript passes after a Stop: the file is often flushed after the hook fires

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
const realDir = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(String(p)); } };
const HELPER_PROMPT = /^\s*This is an app-generated request/i; // ChatGPT app helper forks (suggested next message etc.)
const promptHash = (text) => crypto.createHash('sha256').update(text).digest('hex');
/**
 * The duplicate-hook guard compares digests: no prompt or reply text is kept for it. A SessionStart names its source:
 * a compaction right after a start is another event (it wiped the context the first one filled), never a duplicate.
 */
/** The provider process a hook reports from (the hook client passes it on), or null. */
const hookPid = (agent, input) => { const pid = Number(input?.hub_env?.[agent === 'claude' ? 'CLAUDE_PID' : 'PPID']); return Number.isSafeInteger(pid) && pid > 1 ? pid : null; };
const hookDedupKey = (key, input) => promptHash(JSON.stringify([key, input.turn_id || '', input.prompt_id || '', input.tool_use_id || '', input.stop_hook_active ? 1 : 0, String(input.prompt ?? input.last_assistant_message ?? '').slice(0, 2000), typeof input.source === 'string' ? input.source : '']));
/** Count under a name taken from hook input (an own property, whatever the name). */
const bump = (o, k) => { const n = (Object.hasOwn(o, k) && Number.isFinite(o[k]) ? o[k] : 0) + 1; Object.defineProperty(o, k, { value: n, enumerable: true, writable: true, configurable: true }); return n; };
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
  // Cut after the secrets are: a handle or proof passed as an argument must not survive as a clipped half.
  if (i.command) return unsecret(String(i.command)).slice(0, 200);
  if (i.file_path) return String(i.file_path);
  if (i.path) return String(i.path);
  if (i.pattern) return String(i.pattern);
  if (i.url) return String(i.url);
  if (i.description) return unsecret(String(i.description)).slice(0, 200);
  const s = unsecret(JSON.stringify(i)); return s.length > 200 ? `${s.slice(0, 200)}…` : s;
}
/**
 * What a runtime reports (a prompt, a reply, a tool call with its arguments and result) is recorded without the
 * session handles, tickets and proofs in it: a record must not hand a session's identity to whoever reads it.
 */
const unsecret = (text) => (typeof text === 'string' && text.includes('agenthub-') ? redactSecrets(text) : text);
const unsecretMeta = (meta) => (meta && typeof meta === 'object' && Object.values(meta).some((v) => typeof v === 'string' && v.includes('agenthub-')) ? Object.fromEntries(Object.entries(meta).map(([k, v]) => [k, unsecret(v)])) : meta);

class Hub {
  constructor() {
    this.boardsEnabled = BOARDS_ENABLED;
    this.repos = {};           // mainRoot -> Repo (in-memory cache)
    this.holds = new Map();    // sessionId -> { resolve, timer }
    this.mailboxes = new Map();
    this.recent = new Map();   // sessionId -> { key, at } for the duplicate-hook guard
    this.hookEvents = new Map(); // client event id -> { at, result } (retried hook events: docs/api.md Hooks)
    this.recentChildren = new Map(); // `${sessionId}\0${childId}` -> { key, at }, the same guard per native child
    this.stopping = new Set(); // sessions whose Stop hook is being answered right now (a mailbox poll must not drain them)
    this.arriving = new Set(); // sessions whose SessionStart or prompt hook is being answered: what another session sends them now goes with that hook
    this.hostIndex = new Map(); // desktop host session id -> { sessionId, at }: the conversation that host showed last (identityOf)
    this.sse = new Set();
    this.logs = [];
    this.saveTimer = null;
    this.messageUpdates = new Map(); // message id -> { transport, deliveredAt, eval } not yet written to the archive
    this.archiveQueue = [];          // archive rows not written yet (a write failed): retried in order, never capped or dropped
    this.captureErrors = new Map();  // sessionId -> last transcript capture error (logged once)
    // SQLite is the primary store; a v1 state.json is imported once and kept as a backup (server/core/db.mjs).
    this.db = new Db(path.join(HOME, 'state.db'));
    const imported = this.db.importStateJson(path.join(HOME, 'state.json'));
    const d = this.db.load({ messageWindow: MAX_MESSAGES, clipText: (t) => clip(t) });
    this.sessions = d.sessions;
    this.runs = d.runs;
    this.alerts = d.alerts;
    this.extraRepos = d.repos;
    this.digest = d.digest;
    this.msgSeq = d.msgSeq;
    // Sessions recorded before helper detection existed: mark them from their first prompt or their rollout header.
    // `appHelper` records the prompt even on a session already hidden for another reason, so lifting that other mark keeps it hidden.
    for (const x of Object.values(this.sessions)) if (!x.appHelper && (x.messages || []).some((m) => m.kind === 'user' && HELPER_PROMPT.test(m.text || ''))) { x.appHelper = true; if (!x.helper) { x.helper = true; x.helperKind = 'app helper'; if (!x.name) x.name = 'app helper (suggested next message)'; } }
    for (const x of Object.values(this.sessions)) this.repairChildPollution(x);
    // Sessions recorded before desktop evidence was kept apart: what their last entrypoint proves, and which conversation each host showed last.
    // A worker is a CLI this hub launched, whatever its process inherited (a hub started from a shell inside a desktop app
    // hands its entrypoint down): it never gets a desktop home, or it would wait to be reopened there.
    const launchedHere = new Set(this.db.agents().filter((a) => a.role === 'worker' && a.sessionId).map((a) => a.sessionId));
    for (const x of Object.values(this.sessions)) if (!x.desktop && launchedHere.has(x.id)) x.hubStarted = true;
    // Claude's variables on a Codex conversation came from the shell it was started in: neither they nor a home they proved are its own.
    for (const x of Object.values(this.sessions)) if (x.agent === 'codex') { delete x.entrypoint; delete x.hostSessionId; if (x.desktop && x.desktop.entrypoint !== x.originator) delete x.desktop; }
    for (const x of Object.values(this.sessions).sort((a, b) => (a.desktop?.seenAt || a.lastEventAt || 0) - (b.desktop?.seenAt || b.lastEventAt || 0))) {
      if (!x.desktop && !x.hubStarted && !/-cli$/.test(x.launch?.provider || '')) { const ev = desktopEvidence(x.agent, { entrypoint: x.entrypoint || (x.agent === 'codex' ? x.originator : null), hostSessionId: x.hostSessionId }); if (ev) x.desktop = { ...ev, at: x.createdAt || now(), seenAt: x.lastEventAt || x.createdAt || now() }; }
      if (x.desktop?.hostSessionId) this.hostIndex.set(x.desktop.hostSessionId, { sessionId: x.id, at: x.desktop.seenAt || 0 });
    }
    // A Codex queue submission the hub stopped during may or may not have reached Codex; its receipt fields live only here.
    this.recoveredQueue = [];
    for (const x of Object.values(this.sessions)) if (x.codexQueued?.length) {
      for (const q of x.codexQueued) if (q.state === 'submitting') { q.state = 'uncertain'; q.error = 'the hub stopped before `codex queue` answered'; this.recoveredQueue.push({ s: x, q }); }
      const fields = this.codexQueueFields(x.id);
      for (const m of x.messages || []) { const f = fields.get(m.id); if (f) Object.assign(m, f); }
    }
    for (const x of Object.values(this.sessions)) if (x.agent === 'codex' && x.transcriptPath) { try { this.applyRolloutMeta(x); } catch { /* header unreadable */ } }
    this.startedAt = now();
    this.llm = new LLM({ log: (t) => this.log(t) });
    this.usage = new Usage(this, { rates: (agent, model) => catalogUsageRates(this.llm.models, agent, model) });
    this.sessionComparisons = new SessionComparisons(this); // read-only comparisons of existing sessions (server/core/session-comparisons.mjs)
    this.llm.recordUsage = event => this.usage.hubCall(event);
    this.brain = new Brain(this, this.llm);
    this.summaries = new MessageSummaries(this, this.llm);
    this.taskSummaries = new TaskSummaries(this, this.llm);
    this.runTitles = new RunTitles(this, this.llm);
    this.artifacts = new Artifacts(this, SCHEMAS); // immutable plan / review / design revisions (server/flows/artifacts.mjs)
    this.mcp = new RoleIdentity(this, { home: HOME, enrollTtlMs: Number(env('ENROLL_SECONDS', 900)) * 1000 }); // MCP role identity: credential, enrollment, handles, probes (server/core/identity.mjs)
    this.reviewDrafts = new ReviewDrafts(this); // the owner's working copy at a review pause, kept across reloads and tabs (server/flows/evidence/review-drafts.mjs)
    this.flows = new FlowEngine(this, this.brain, {
      userDir: path.join(HOME, 'flows'),
      // Launched sessions use this checkout's hook client: it forwards AGENTHUB_LAUNCH_ID, an older installed copy may not.
      launch: { hookClient: path.join(ROOT, 'hooks', 'hook-client.mjs'), hubUrl: `http://${HOST}:${PORT}`, logDir: path.join(HOME, 'spawned'), timeoutMs: LAUNCH_TIMEOUT_MS, assistedTimeoutMs: ASSISTED_LAUNCH_TIMEOUT_MS, home: os.homedir() },
    });
    // Cross-runtime delegation (server/core/delegation.mjs): agents, tasks, attempts, deliveries; the same launcher and hook client as flow roles.
    this.agents = new Agents(this, { launch: { hookClient: path.join(ROOT, 'hooks', 'hook-client.mjs'), hubUrl: `http://${HOST}:${PORT}`, logDir: path.join(HOME, 'spawned'), home: os.homedir() }, maxWorkers: AGENT_MAX_WORKERS, launchTimeoutMs: LAUNCH_TIMEOUT_MS, resumeAttempts: AGENT_RESUME_ATTEMPTS, resumeBackoffMs: AGENT_RESUME_BACKOFF_MS });
    this.bootstrap = new AgentBootstrap(this);
    // Collaboration between two existing sessions (docs/api.md: Session collaboration): finding one by name, and the
    // assignments and deliveries between them. Neither starts, stops or resumes anything; delivery uses this hub's one ladder.
    this.discovery = new SessionDiscovery(this);
    this.links = new SessionLinks(this);
    this.handoffs = new Handoffs(this); // what a hook's answer or a listener has in hand, until it was read
    // Boards (server/core/board.mjs): pull-only shared learnings and private run/tree notes; nothing here emits or delivers.
    this.board = new Board({ db: this.db, identity: this.mcp, agents: this.agents, session: (id) => this.sessions[id] || null, run: (id) => this.runs[id] || null, checkouts: () => [...Object.values(this.sessions).filter((s) => !s.helper && s.status !== 'ended').map((s) => s.cwd), ...this.repoRoots(), ...Object.values(this.repos).flatMap(r => (r.worktrees || []).map(w => w.path))], log: (t) => this.log(t), expiryMs: BOARD_EXPIRY_MS });
    let repairedEnds = 0;
    for (const s of Object.values(this.sessions)) {
      if (s.status === 'waiting') s.status = 'idle';
      s.outbox ||= []; s.messages ||= []; s.muted = !!s.muted;
      delete s.pairId;
      if (s.topicState?.status === 'pending') s.topicState = null; // its job died with the previous process
      // Before hook events were matched case-insensitively a camelCase `sessionEnd` left the session idle: end it as of that event.
      if (s.status !== 'ended' && typeof s.lastEvent === 'string' && s.lastEvent !== 'SessionEnd' && s.lastEvent.toLowerCase() === 'sessionend') {
        s.status = 'ended'; s.statusAt = s.lastEventAt; s.endedAt = s.lastEventAt; s.endReason ||= 'other';
        repairedEnds += 1;
      }
    }
    this.flows.recoverAfterRestart(); // runs that were still starting cannot continue
    this.flows.reconcileChecks(); // current check state of runs recorded before it existed; resolve alerts of failures that are over
    for (const s of Object.values(this.sessions)) {
      const r = s.runId ? this.runs[s.runId] : null;
      if (s.runId && (!r || (r.status !== 'running' && r.status !== 'paused'))) s.runId = null;
    }
    for (const r of Object.values(this.runs)) if (r.status === 'running' && !r.expecting) { r.status = 'stopped'; r.outcome = 'stopped'; }
    this.flows.reconcileExecutions(); // executions and artifact revisions of runs recorded before they existed; rows an interrupted transition left open
    this.reconcileAttentionAlerts();
    this.startupNotes = [];
    if (imported.note) this.startupNotes.push({ level: imported.status === 'imported' && !imported.rejected ? 'info' : imported.status === 'already-imported' ? null : 'warn', text: imported.note, key: `import:${imported.status}` });
    for (const p of d.problems) this.startupNotes.push({ level: 'warn', text: p, key: `load:${p}` });
    if (repairedEnds) { this.startupNotes.push({ level: null, text: `marked ${repairedEnds} session(s) ended whose last hook was a non-canonical SessionEnd spelling` }); this.save(); }
  }

  /** Log what loading the state found; called once the hub is listening (alerts need the logger). */
  reportStartup() {
    for (const n of this.startupNotes) {
      this.log(n.text);
      if (n.level) this.alert({ level: n.level, title: n.level === 'warn' ? 'Hub state needs attention' : 'Hub state migrated to SQLite', detail: n.text, key: n.key });
    }
    this.startupNotes = [];
    this.recoverStartedQueue();
    this.handoffs.recover(this.sessions);
    for (const { s, q } of this.recoveredQueue || []) if (q.state === 'uncertain') this.codexQueueUncertain(s, q);
    if (this.recoveredQueue?.length) this.save();
    this.recoveredQueue = [];
  }

  // ------------------------------------------------------------------ infra
  save(delay = 250) {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.flush(); }, delay);
  }

  /** One transaction with every changed session/run/alert and pending message updates. */
  flush() {
    clearTimeout(this.saveTimer); this.saveTimer = null;
    try {
      this.persistNow();
      if (this.writeFailing) { this.writeFailing = false; this.log('state writes work again'); }
    } catch (err) {
      if (!this.writeFailing) { this.writeFailing = true; this.log(`state write failed (retrying every 2 s): ${err.message}`); }
      this.save(2000);
    }
  }

  /**
   * Write every changed session, run and alert and the pending message updates now. Inside a caller's
   * transaction it joins it (the flow engine commits a queued instruction together with the step that
   * queued it); a failure throws to the caller.
   */
  persistNow() {
    // Session/run state is written even while archive writes fail; updates of still-queued messages are already in their queued rows.
    const archived = this.drainArchive();
    const queued = archived ? null : new Set(this.archiveQueue.map((x) => x.id));
    const updates = queued ? [...this.messageUpdates].filter(([id]) => !queued.has(id)) : [...this.messageUpdates];
    this.db.persist({ sessions: this.sessions, runs: this.runs, alerts: this.alerts, repos: this.extraRepos, digest: this.digest, msgSeq: this.msgSeq, messageUpdates: updates });
    this.db.onCommit(() => { for (const [id, u] of updates) if (this.messageUpdates.get(id) === u) this.messageUpdates.delete(id); });
  }

  /**
   * Commit the current state now, in its own transaction, before an action that cannot be undone (a native queue
   * submission). Throws when that is not possible: inside a caller's open transaction (its commit is not this
   * action's to wait for), when the write fails, or when the archive rows `ids` are still unwritten.
   */
  commitNow(ids = []) {
    if (!this.db) return;
    if (this.db.inTx) throw new Error('a database transaction is open');
    clearTimeout(this.saveTimer); this.saveTimer = null;
    try { this.db.tx(() => this.persistNow()); }
    catch (err) { this.save(2000); throw err; }
    if (ids.length && this.archiveQueue.some((x) => ids.includes(x.id))) throw new Error(`message archive writes are failing (${this.archiveError || 'unknown error'})`);
  }

  /** commitNow where possible, else the debounced save (which retries). */
  commitSoon() { try { this.commitNow(); } catch { this.save(); } }

  /** A recorded message changed after it was archived (delivered, superseded, evaluated): update both copies. */
  noteMessage(id, fields, s = null) {
    const m = s?.messages?.find((x) => x.id === id);
    if (m) Object.assign(m, fields);
    const queued = this.archiveQueue.find((x) => x.id === id);
    if (queued) Object.assign(queued, fields);
    if (fields.deliveredAt) {
      // The first actual handoff starts a specialist's clock, including delivery from the outbox.
      const meta = (m || queued || this.db.message(id))?.meta;
      if (meta?.type === 'step') {
        // An assignment may sit in the queue while the session finishes the preceding turn.
        // Persist its place in the archive at delivery, even for replies in the same millisecond.
        fields = { ...fields, deliveredAfterId: this.msgSeq };
        meta.deliveredAfterId = this.msgSeq;
        const attempt = this.runs[meta.runId]?.specialist;
        if (attempt) attempt.deliveredAt ??= fields.deliveredAt;
      }
    }
    this.messageUpdates.set(id, { ...(this.messageUpdates.get(id) || {}), ...fields });
    if (s) this.emit('message', { sessionId: s.id, message: m || { id, ...fields }, update: true });
  }

  /**
   * Write queued archive rows, oldest first. A failure keeps the row and everything after it queued
   * (in memory, uncapped), raises an alert and retries with the next flush; nothing is dropped.
   * Returns true when the queue is empty.
   */
  drainArchive() {
    while (this.archiveQueue.length) {
      try { this.db.insertMessage(this.archiveQueue[0]); }
      catch (err) {
        this.archiveError = err.message;
        if (!this.archiveFailing) {
          this.archiveFailing = true;
          this.log(`message archive write failed (${err.message}); ${this.archiveQueue.length} message(s) kept in memory, retrying every 2 s`);
          this.alert({ level: 'warn', title: 'Message archive writes are failing', detail: `${err.message}. New messages are kept in memory and written once the database accepts them again; they would be lost if the hub stopped before then.`, key: `archive-fail:${now()}` });
        }
        this.save(2000);
        return false;
      }
      this.archiveQueue.shift();
    }
    if (this.archiveFailing) { this.archiveFailing = false; this.archiveError = null; this.log('message archive writes work again; the queued messages were written'); }
    return true;
  }

  /** A session the hub launched whose first (READY) turn has not ended yet: nothing may be injected into that turn. */
  awaitingReady(s) {
    if (!s?.launch || s.launch.ready) return false;
    const r = this.runs[s.launch.runId];
    return !!(r && (r.status === 'starting' || r.status === 'running' || r.status === 'paused'));
  }

  log(text) {
    const entry = { ts: now(), text };
    this.logs.push(entry); if (this.logs.length > 300) this.logs.shift();
    process.stdout.write(`${new Date(entry.ts).toISOString()} ${text}\n`);
    this.emit('log', entry);
  }

  emit(type, payload) {
    if (type === 'session' || type === 'run') this.reconcileAttentionAlerts();
    // App helper threads (see helperPrompt) never reach the UI: not as sessions, not as messages.
    // Codex threads archived in Codex (codexArchived) are hidden the same way.
    if (type === 'session' && (payload?.helper || payload?.codexArchived)) return;
    if (type === 'message') { const sid = payload?.sessionId ?? payload?.session?.id ?? payload?.id; if (sid && (this.sessions[sid]?.helper || this.sessions[sid]?.codexArchived)) return; }
    const body = type === 'session' ? this.publicSession(payload) : payload;
    const data = `event: ${type}\ndata: ${JSON.stringify(body)}\n\n`;
    for (const res of this.sse) { try { res.write(data); } catch { this.sse.delete(res); } }
  }

  alert({ level = 'info', sessionId = null, runId = null, title, detail = '', key = null, check = null }) {
    if (sessionId && this.sessions[sessionId]?.helper) return null;
    if (key && this.alerts.some((a) => a.key === key)) return null;
    const a = { id: crypto.randomBytes(3).toString('hex'), ts: now(), level, sessionId, runId, title: unsecret(title), detail: unsecret(String(detail)).slice(0, 1000), acked: false, key, ...(check ? { check } : {}) };
    this.alerts.unshift(a);
    if (this.alerts.length > 100) this.alerts.length = 100;
    this.save(); this.emit('alert', a);
    return a;
  }

  /** The condition an alert reported is over (e.g. its failed check passed or was waived): keep it, marked resolved; `acked` is untouched. */
  resolveAlerts(match, resolution) {
    let n = 0;
    for (const a of this.alerts) {
      if (a.resolved || !match(a)) continue;
      a.resolved = { ...resolution, at: now() };
      n += 1; this.emit('alert', a);
    }
    if (n) this.save();
    return n;
  }

  reconcileAttentionAlerts() {
    const resolutions = attentionResolutions(this.alerts, this.sessions, this.runs);
    for (const by of new Set(resolutions.values())) this.resolveAlerts((a) => resolutions.get(a.id) === by, { by });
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
    // Every run this session took part in (ended ones too), from run_sessions; live status from memory.
    const runs = (this.db.sessionRunsMap().get(s.id) || []).map((x) => ({ ...x, status: this.runs[x.runId]?.status || x.status }));
    // Submitted to the Codex queue (or possibly, after a crash or timeout) with no turn started from it. A submission
    // still in flight is neither: its CLI call either succeeds (queued) or fails (back in the outbox).
    const codexHeld = (s.codexQueued || []).reduce((n, q) => n + (q.state === 'queued' || q.state === 'uncertain' ? q.items.length : 0), 0);
    return {
      ...rest, usage: this.usage.session(s.id),
      launchWorkspace: this.flows.workspaceStatus(this.runs[s.runId || s.launch?.runId] || { launch: {} }, s.id),
      status, waitingFor,
      repoKey: s.mainRoot || s.repoRoot || null, // canonical repository identity (the main checkout), never a basename
      runs,
      messageCount: messages?.length || 0,
      // Undelivered: in the hub's outbox, or handed to the Codex queue with no turn started from it yet (codexQueuedCount).
      pendingCount: (outbox?.length || 0) + codexHeld,
      codexQueuedCount: codexHeld,
      held: this.holds.has(s.id),
      mailbox: !!this.listener(s),
      // Where it lives, what it is doing, how the next message gets in, and whether its id is still the one its app shows (server/core/reach.mjs).
      ...this.reach(s),
      collab: this.links.counts(s.id) || { open: 0, pending: 0, total: 0 },
      lastMessage: last ? { kind: last.kind, ts: last.ts, preview: preview(last.text) } : null,
      run: run ? { id: run.id, flowId: run.flowId, role: this.flows.roleOf(run, s.id), step: run.step, status: run.status } : null,
    };
  }

  // ------------------------------------------------------------------ interface and reachability
  /**
   * One hook of a conversation says where it runs. `entrypoint` and `hostSessionId` stay what was seen last. What
   * the conversation showed first is kept apart and never rewritten: a desktop home (`s.desktop`), or a start by
   * this hub's own CLI launch (`s.hubStarted`). So a later CLI attempt on a desktop conversation does not erase
   * its home, and a CLI the hub started is a terminal conversation whatever environment it inherited.
   * Both values are Claude's own variables, and a process started from a conversation's shell inherits them: they say
   * nothing about a Codex conversation, nor about a CLI that runs inside another conversation (startedInside).
   */
  noteInterface(s, { entrypoint = null, hostSessionId = null, hubLaunch = false, shown = true, pid = null } = {}) {
    if (s.agent !== 'claude') { entrypoint = null; hostSessionId = null; }
    else if (!hubLaunch && this.startedInside(s, hostSessionId, pid)) { entrypoint = 'cli'; hostSessionId = null; }
    if (entrypoint) s.entrypoint = entrypoint;
    if (hostSessionId) s.hostSessionId = hostSessionId;
    if (hubLaunch) { if (!s.desktop) s.hubStarted = true; return; }
    if (s.hubStarted) return;
    const ev = desktopEvidence(s.agent, { entrypoint: entrypoint || (s.agent === 'codex' ? s.originator : null), hostSessionId });
    if (!ev) return;
    const t = now();
    if (pid && s.agent === 'claude') s.appPid = pid; // the process that runs it in its app
    // `shown` false: the hook proves where this conversation lived, not that its window shows it now (the index is
    // rebuilt from `seenAt` at a restart, so neither moves).
    s.desktop = { entrypoint: s.desktop?.entrypoint || ev.entrypoint, hostSessionId: ev.hostSessionId || s.desktop?.hostSessionId || null, at: s.desktop?.at || t, seenAt: shown || !s.desktop ? t : s.desktop.seenAt };
    if (s.desktop.hostSessionId && (shown || !this.hostIndex.has(s.desktop.hostSessionId))) this.hostIndex.set(s.desktop.hostSessionId, { sessionId: s.id, at: t });
  }

  /** Whether this process of `s`, which names a window that shows another conversation, is a CLI that inherited that window
   * from the other one's shell. It is if it runs below the process of the one shown. If that shell is gone, nothing leads
   * there any more, and two other signs tell:
   * - The hooks of `s` have already said that it lives elsewhere, in a window of its own or outside the desktop app. The app
   *   never opens such a conversation in another one's window.
   * - As the hub first hears of its process, nothing is above it, though the app runs the one shown now, with the app above
   *   it. The app starts a fork, a new conversation or an earlier one of that window the same way. Later on this proves
   *   nothing: a chat can lose the helper above it. Nor does another process above it, a script say: the one shown may be
   *   such a CLI itself.
   * `nestedPid` keeps the answer for as long as that process reports, also after the other one is gone. */
  startedInside(s, hostSessionId, pid) {
    if (!pid) return false;
    if (s.nestedPid === pid) return true;
    const shows = hostSessionId ? this.sessions[this.hostIndex.get(hostSessionId)?.sessionId] : null;
    if (!shows || shows.id === s.id) return false;
    const elsewhere = s.desktop ? !!s.desktop.hostSessionId && s.desktop.hostSessionId !== hostSessionId : !!s.proc && s.proc !== pid;
    const alone = () => s.proc !== pid && shows.status !== 'ended' && !inTerminal(shows) && leftBehind(pid, shows.pid);
    if (!elsewhere && !(shows.pid && (runsInside(pid, shows.pid) || alone()))) return false;
    s.nestedPid = pid;
    return true;
  }

  /**
   * Whether this id is still the conversation its desktop app shows. A host session id is supporting evidence only:
   * when the app's record of this conversation was last seen under another session id, messages for this one pause
   * until its own id reports again. A name or a folder never settles that, and a fork is another conversation.
   * A held Stop hook or a mailbox poll under this id is its own process reporting now: no doubt while one is there, unless
   * nothing was heard from that process itself (unheard).
   */
  identityOf(s) {
    if (this.unheard(s)) return { state: 'uncertain', note: `This conversation is open again but has not reported to the hub yet, so it is not known whether ${interfaceOf(s).label} opened it. Messages for ${shortId(s)} wait until it does, at the latest with its next prompt.` };
    const host = s?.desktop?.hostSessionId;
    const cur = host ? this.hostIndex.get(host) : null;
    if (!cur || cur.sessionId === s.id || this.holds.has(s.id) || this.listener(s)) return { state: 'confirmed', note: null };
    const other = this.sessions[cur.sessionId];
    const app = interfaceOf(s).label;
    return { state: 'uncertain', note: `${app} last showed this conversation's window under another session id${other ? `, "${titleOf(other)}" (${shortId(other)})` : ''}. Messages for ${shortId(s)} wait until this id reports again; if the work continued under the other id, send them there.` };
  }

  /**
   * Whether process `pid` of a conversation of the desktop app has not said where it runs: Claude's list of sessions or a
   * listener names it, but it is neither the one that ran the conversation in the app nor the one that started or prompted
   * it last. It may be a CLI that another conversation's shell started.
   */
  unheard(s, pid = s?.pid) {
    if (s?.agent !== 'claude' || !s.desktop || s.status === 'ended' || !pid || inTerminal(s)) return false;
    return !!(s.appPid || s.proc) && pid !== s.appPid && pid !== s.proc;
  }

  /**
   * The open poll that can wake this conversation now, or null. A listener outlives the process it was started in: one
   * whose process is gone, or was replaced by a newer one that runs, wakes nobody.
   */
  listener(s) {
    const mb = this.mailboxes.get(s.id);
    return mb && !this.listenerOver(s, mb.pid) ? mb : null;
  }

  /**
   * Why a listener of process `pid` gets nothing: 'gone', 'replaced', 'unheard' (until the start hook of that process, or
   * Claude's list, shows it), or null. One installed before listeners said whose they are has no pid.
   */
  listenerOver(s, pid) {
    if (!pid) return null;
    if (!alive(pid)) return 'gone';
    if (s.proc && s.proc !== pid && alive(s.proc)) return 'replaced';
    return pid !== s.pid && this.unheard(s, pid) ? 'unheard' : null;
  }

  /** How to bring a conversation back to a prompt, for alert text: never a terminal command for one that lives in a desktop app or an IDE. */
  reopenHint(s) {
    const r = recoveryOf(s);
    if (r.app.kind === 'desktop' || r.app.kind === 'ide') return r.text;
    if (s.agent === 'codex') return r.app.kind === 'terminal' ? `Run \`${r.command}\`.` : `Open the thread in ChatGPT or run \`${r.command}\`.`;
    return r.command ? `${r.text} (\`${r.command}\`)` : r.text;
  }

  /** What an ended conversation needs before it can take a queued message. */
  inactiveHint(s) {
    const r = recoveryOf(s);
    if (r.app.kind === 'desktop' || r.app.kind === 'ide') return `${r.text} It receives the queued message there, under the same session ID. ${r.wake}`;
    return 'Resume this session with the same session ID to receive the queued message.';
  }

  /** The four facts of one session: { app, activity, reach, identity } (docs/api.md: Sessions). */
  reach(s) {
    const run = s ? this.flows.runOf(s.id) : null;
    const worker = s ? this.workerOf(s) : null;
    return describeReach(s, { held: !!s && this.holds.has(s.id), mailbox: !!s && !!this.listener(s), run: run ? { id: run.id, role: this.flows.roleOf(run, s.id) } : null, worker: worker ? { id: worker.id, coordinator: this.coordinatorLabel(worker) } : null, identity: s ? this.identityOf(s) : null, behindQueue: !!s && this.codexQueueHoldsLinks(s) });
  }

  /**
   * The live worker this session is in a coordinator's delegation (docs/delegation.md), or null. Its turns belong to
   * that task: only its coordinator and teammates reach it. A coordinator is no worker: it works with other
   * sessions as any conversation does, whatever it has delegated.
   */
  workerOf(s) {
    const a = s ? this.agents.agentOfSession(s.id) : null;
    return a?.role === 'worker' ? a : null;
  }

  /** `coordinator ag… ("its conversation")`, for a sentence about one of its workers. */
  coordinatorLabel(worker) {
    const c = this.agents.agent(worker.delegatedBy);
    const cs = c ? this.sessions[c.sessionId] : null;
    return `coordinator ${c?.id || worker.delegatedBy || 'unknown'}${cs ? ` ("${titleOf(cs)}")` : ''}`;
  }

  /**
   * Why a message from another session must not go to this one now: 'flow' while it is bound to an active run
   * (the message would take one of the flow's turns), 'worker' while it is a coordinator's live worker (it would
   * take one of that task's turns), 'terminal' while a conversation of a desktop app is open in a terminal (the
   * message is for the one in the app), 'uncertain' while its identity is in doubt, else null. Flow instructions, the
   * owner's notes and agent deliveries are not held by any of them.
   */
  linkHold(s) {
    if (this.flows.runOf(s.id)) return 'flow';
    if (this.workerOf(s)) return 'worker';
    if (s.status !== 'ended' && inTerminal(s)) return 'terminal';
    return this.identityOf(s).state === 'uncertain' ? 'uncertain' : null;
  }

  /**
   * May `fromId` work with `toId` under an assignment (docs/api.md: Session collaboration)?
   * → { ok: true, code? } | { ok: false, status, code, reason, ...extra }. Besides a caller the hub does not list, only a new assignment is ever refused, before
   * anything is stored: a target bound to an active run (flow_conflict), a target that is a coordinator's live worker
   * (worker_conflict), a working folder in another checkout than the one the
   * target reports (folder_mismatch, with both paths: the caller corrects it and asks again), a commit the target's
   * checkout cannot read (commit_inaccessible), a repository, branch, base or commit that do not fit (code_mismatch).
   * A muted, ended, busy or doubtful target is no refusal: its delivery is accepted and waits. A review that names a
   * commit is judged by that commit, since a reviewer may sit in another worktree of the same repository. `code` comes
   * back with the whole commit hash.
   */
  async routeCheck(fromId, toId, { assign = false, role = null, cwd = null, code = null } = {}) {
    const to = this.sessions[toId];
    // A message under an assignment that exists is taken also for a party the owner has forgotten: it waits, wakes
    // nothing, and goes to that conversation if it reports under this id again. Only a new assignment needs its target listed.
    if (!this.sessions[fromId] || (assign && !to)) return { ok: false, status: 404, code: 'unknown_session', reason: `no session ${this.sessions[fromId] ? toId : fromId}` };
    if (!assign) return { ok: true };
    const run = this.flows.runOf(toId);
    if (run) return { ok: false, status: 409, code: 'flow_conflict', reason: `"${titleOf(to)}" takes part in flow run ${run.id}: a request from another session would take one of that flow's turns. Ask again when the run has ended.`, runId: run.id };
    const worker = this.workerOf(to);
    if (worker) return { ok: false, status: 409, code: 'worker_conflict', reason: `"${titleOf(to)}" is worker ${worker.id} of ${this.coordinatorLabel(worker)}: a request from another session would take one of that task's turns. Nothing was sent. Ask its coordinator instead, which reaches it with agenthub_agent_send.`, agentId: worker.id, coordinatorId: worker.delegatedBy || null };
    const reported = to.cwd ? canonicalPath(to.cwd) : null;
    const requested = cwd ? canonicalPath(String(cwd)) : null;
    if (requested && !(reported && samePlace(requested, reported)) && !reviewsByCommit({ role, code })) return { ok: false, status: 409, code: 'folder_mismatch', reason: `the request names ${requested}, but "${titleOf(to)}" reports ${reported || 'no folder'}. Nothing was sent. Ask again with the folder it reports, or without one.`, requested, reported };
    if (code?.commit == null) return { ok: true };
    const checked = await checkCode(code, { folder: requested, caller: this.sessions[fromId].cwd, target: reported, targetName: `"${titleOf(to)}"` });
    return checked.ok ? checked : { status: 409, ...checked };
  }

  /**
   * The outbox items that may be handed over now: all of them, minus session deliveries that a listener or a hook has in
   * hand (handoff.mjs), and all session deliveries while a hold is on, or while an older one sits in this thread's Codex
   * queue (it runs first: what follows it goes with the turn it starts).
   */
  deliverable(s, items = s.outbox) {
    if (!items?.some((it) => it.linkDeliveryId)) return items;
    const held = this.linkHold(s) || this.codexQueueHoldsLinks(s);
    return items.filter((it) => !it.linkDeliveryId || (!held && !it.taken));
  }

  /** Whether a peer delivery (agent or session) still wants handing over, and the note that a transport handed it over. */
  owed(it) {
    if (it.deliveryId) return this.agents.deliveryPending(it.deliveryId);
    if (it.linkDeliveryId) return !!it.again || this.links.deliveryPending(it.linkDeliveryId); // again: it counts as read, and was not (handoff.mjs)
    return true;
  }

  handedOver(it, transport) {
    if (it.deliveryId) this.agents.injected(it.deliveryId, transport);
    if (it.linkDeliveryId) this.links.injected(it.linkDeliveryId, transport);
  }

  /**
   * This session can take deliveries again (its own SessionStart or prompt, an unmute, the end of its run): the
   * assignment service puts what is still queued for it into the outbox, so it goes with this very hook.
   */
  async collectLinked(s, reason) {
    this.arriving.add(s.id);
    try { await this.links.wake(s.id, reason); }
    catch (err) { this.log(`${s.id}: collecting session deliveries (${reason}) failed: ${err.message}`); }
    finally { this.arriving.delete(s.id); }
    // A hold may have begun or ended since these were queued: their route says what they wait for now.
    const held = this.linkHold(s);
    for (const it of s.outbox || []) {
      if (!it.linkDeliveryId || it.taken) continue;
      const route = held ? `held-${held}` : String(it.transport).startsWith('held-') ? 'outbox-next-prompt' : it.transport;
      if (route !== it.transport) { it.transport = route; this.handoffs.route(s, it, route); }
    }
  }

  /** A hold on this session ended (unmuted, run over, identity confirmed): hand over what waited, and ask for what never got queued. */
  async releaseLinked(s, reason) {
    if (!s || s.status === 'ended') return;
    await this.collectLinked(s, reason);
    if ((s.outbox || []).some((it) => it.linkDeliveryId)) this.flushOutbox(s);
  }

  /** This session answered through the collaboration tools before, with the bridge credential installed now. */
  replyReady(s) { try { return this.bootstrap.replyChannel(s).state === 'ready'; } catch { return false; } }

  /**
   * The reply capability that goes with session deliveries (never archived): the proof to answer with, and, until
   * this session has used the tools, what its user has to do when it does not have them (install the bridge again
   * after an upgrade, restart the app). Where a hook context already carries a proof to a session that has
   * answered before, the caller passes `linked` false.
   */
  withReplyCapability(s, linked, text) {
    if (!text || !linked) return text;
    let line = null;
    try { line = this.bootstrap.replyCapability(s) || null; } catch (err) { this.log(`${s.id}: reply capability: ${err.message}`); }
    return line ? `${text}\n\n${line}` : text;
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
    // Never another thread's file (a native child's rollout names its own thread first): see repairChildPollution.
    if (input.transcript_path && !foreignTranscript(agent, s.sessionId, input.transcript_path)) s.transcriptPath = input.transcript_path;
    if (agent === 'codex' && s.transcriptPath && (!s.originator || !s.helper)) this.applyRolloutMeta(s);
    if (typeof input.model === 'string' && input.model && (input.model !== s.model || s.modelSource === 'catalog')) { s.model = input.model; s.modelSource = 'hook'; s.modelObservedAt = now(); }
    if (!fromRegistry && s.codexArchived) delete s.codexArchived; // its hooks fire: live again, whatever the catalog says
    if (input.permission_mode) s.permissionMode = input.permission_mode;
    if (input.hub_env) {
      const e = input.hub_env;
      // A start or a prompt shows the conversation in its window. Its SessionEnd does not, nor does a callback that
      // arrives after it ended (PostToolUse and Notification are installed async and may come late).
      const event = String(input.hook_event_name || '').toLowerCase();
      const shown = event === 'sessionstart' || event === 'userpromptsubmit' || (s.status !== 'ended' && event !== 'sessionend');
      this.noteInterface(s, { entrypoint: e.CLAUDE_CODE_ENTRYPOINT, hostSessionId: e.CLAUDE_CODE_HOST_SESSION_ID, hubLaunch: !!e.AGENTHUB_LAUNCH_ID, shown, pid: hookPid(agent, input) });
      if (e.CLAUDE_PID) s.pid = Number(e.CLAUDE_PID);
      if (e.CLAUDE_CODE_MESSAGING_SOCKET) s.sock = e.CLAUDE_CODE_MESSAGING_SOCKET;
      if (e.PPID && agent === 'codex') s.pid = Number(e.PPID);
      if (e.AGENTHUB_REQUESTED_MODEL && !s.requestedModel) s.requestedModel = String(e.AGENTHUB_REQUESTED_MODEL).slice(0, 120);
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

  /**
   * The model the session actually runs, from its transcript (bounded read, cached by file size):
   * hooks only carry a model at some events, and a session can switch models mid-way.
   */
  observeModel(s) {
    if (!s?.transcriptPath || foreignTranscript(s.agent, s.sessionId, s.transcriptPath)) return false;
    const prev = s.modelScan?.file === s.transcriptPath ? s.modelScan : null;
    const r = observedModel(s.transcriptPath, s.agent === 'claude' ? 'claude' : 'codex', prev);
    if (!r) return false;
    const moved = !prev || prev.size !== r.size || prev.ino !== r.ino;
    s.modelScan = { file: s.transcriptPath, size: r.size, ino: r.ino, model: r.model };
    // More appended than one read covers: keep reading soon, from where this one stopped.
    this.modelScans ||= new Set(); // sessions with a follow-up read scheduled (in memory only)
    if (r.more && !this.modelScans.has(s.id)) { this.modelScans.add(s.id); setTimeout(() => { this.modelScans.delete(s.id); try { this.observeModel(s); } catch { /* unreadable */ } }, 250).unref(); }
    const m = r.model;
    if (!m || (m === s.model && s.modelSource === 'transcript')) { if (moved) this.save(); return false; }
    s.model = m; s.modelSource = 'transcript'; s.modelObservedAt = now();
    this.save(); this.emit('session', s);
    return true;
  }

  /**
   * Bring known sessions' models up to date without waiting for their next turn (a session recorded
   * before models were observed, or one that worked while the hub was down): a stat per session,
   * and a read only when its transcript changed since the last one. At most `limit` reads per call,
   * rotating through the sessions so every one gets its turn.
   */
  observeModels({ limit = 20 } = {}) {
    const list = Object.values(this.sessions).filter((s) => !s.helper && s.transcriptPath);
    if (!list.length) return 0;
    this.modelCursor = (this.modelCursor || 0) % list.length;
    let reads = 0;
    for (let i = 0; i < list.length && reads < limit; i += 1) {
      const s = list[(this.modelCursor + i) % list.length];
      if (s.modelScan?.file === s.transcriptPath) {
        let size; try { size = fs.statSync(s.transcriptPath).size; } catch { continue; }
        if (size === s.modelScan.size) continue;
      } else if (!fs.existsSync(s.transcriptPath)) continue;
      reads += 1;
      try { this.observeModel(s); } catch { /* unreadable */ }
      if (reads >= limit) { this.modelCursor = (this.modelCursor + i + 1) % list.length; return reads; }
    }
    this.modelCursor = 0;
    return reads;
  }

  /**
   * Record a message: the full text goes to the archive first (it survives clipping, window
   * eviction and forgetting the session), then the clipped copy joins the in-memory window.
   * `archiveMeta` is extra metadata kept only in the archive (a tool call's full input). `runId: null` keeps the
   * message out of every run's archive (it stays in the session's): text the current run neither sent nor is owed.
   */
  addMessage(s, m, { archiveMeta = null, runId: only } = {}) {
    const full = unsecret(asText(m.text ?? ''));
    archiveMeta = unsecretMeta(archiveMeta);
    const msg = { id: ++this.msgSeq, ts: now(), ...m, ...(m.meta ? { meta: unsecretMeta(m.meta) } : {}), text: clip(full) };
    if (full.length > MAX_TEXT) msg.fullChars = full.length;
    const bound = s.runId && this.runs[s.runId] && ['running', 'starting', 'paused'].includes(this.runs[s.runId].status) ? s.runId : null;
    const runId = only !== undefined ? only : (typeof m.meta?.runId === 'string' && m.meta.runId) || bound;
    const run = runId ? this.runs[runId] : null;
    this.archiveQueue.push({ ...msg, text: full, meta: archiveMeta ? { ...(msg.meta || {}), ...archiveMeta } : msg.meta, sessionId: s.id, runId, runRole: run ? this.flows.roleOf(run, s.id) : null, source: msg.direction === 'in' ? 'hub' : 'hook' });
    this.drainArchive();
    if (runId) this.summaries.onArchived({ id: msg.id, run_id: runId, kind: msg.kind, text: full, meta: msg.meta }); // queued only; never waits for the model
    this.publishMessage(s, msg);
    return msg;
  }

  publishMessage(s, msg) {
    s.messages.push(msg);
    while (s.messages.length > MAX_MESSAGES) {
      // Evict tool/event chatter first so the conversation (prompts, answers, relayed instructions) survives longer.
      const i = s.messages.findIndex((x, k) => (x.kind === 'tool' || x.kind === 'event') && k < s.messages.length - 40);
      if (i >= 0) s.messages.splice(i, 1); else s.messages.shift();
    }
    this.emit('message', { sessionId: s.id, message: msg });
    this.save();
  }

  setStatus(s, status) {
    if (s.status !== status) { s.status = status; s.statusAt = now(); }
    if (status === 'working') delete s.turnClosed; // a turn runs again (a prompt, a continuation the hub handed over, a wake-up)
    this.emit('session', s);
  }

  pruneSettledOutbox(s, items = s.outbox) {
    // The acknowledgement transaction may have committed before the debounced
    // session save. Never replay a stale queued copy after a restart (or stop).
    const settled = items.filter((it) => (it.deliveryId || it.linkDeliveryId) && !this.owed(it));
    if (settled.length) {
      const settledIds = new Set(settled.map((it) => it.id));
      s.outbox = s.outbox.filter((it) => !settledIds.has(it.id));
      items = items.filter((it) => !settledIds.has(it.id));
      this.save();
    }
    return items;
  }

  /**
   * What goes out now, as one text, or null. With a `mark`, what another session sent is only taken with it: it is
   * delivered once it was read (handoff.mjs). Everything else is delivered here.
   */
  takeOutbox(s, transport = null, items = s.outbox, deliveredText = null, mark = null) {
    if (!items?.length || (s.muted && !transport)) return null; // muted: nothing is injected until unmuted
    const before = items.length;
    items = this.deliverable(s, this.pruneSettledOutbox(s, items)); // a held session delivery stays queued
    if (!items.length) return null;
    if (items.length !== before) deliveredText = null; // an earlier rendering may include settled or held copies
    const text = deliveredText ?? this.deliveryText(s, items);
    const taken = mark ? items.filter((it) => it.linkDeliveryId) : [];
    const ids = new Set(items.filter((it) => !taken.includes(it)).map((it) => it.id));
    s.outbox = s.outbox.filter((it) => !ids.has(it.id));
    this.handoffs.take(s, taken, mark);
    const t = now();
    for (const it of items) {
      if (ids.has(it.id)) this.noteMessage(it.id, { deliveredAt: t, transport: transport || it.transport || 'outbox' }, s);
      this.expectCompletionReply(s, it, text);
      if (ids.has(it.id)) this.handedOver(it, transport || it.transport || 'outbox'); // a peer delivery handed over at a prompt or a Stop (docs/api.md: Agents, Session collaboration)
    }
    this.noteHandoff(s);
    this.save();
    return text;
  }

  /**
   * The answer for a poll: { text, mark }, or null when nothing may go. It is on disk before the listener has it, so a
   * hub that stops in between does not start with a message it already gave away.
   */
  takeForListener(s, { pid, listener }, items = s.outbox) {
    const linked = this.deliverable(s, items)?.some((it) => it.linkDeliveryId);
    const mark = this.handoffs.mark('mailbox', { pid, listener, transport: 'mailbox' });
    const text = this.takeOutbox(s, 'mailbox', items, null, mark);
    if (!text) return null;
    this.setStatus(s, 'working');
    mark.since = s.statusAt;
    if (linked) this.commitSoon();
    return { text: this.withReplyCapability(s, linked, text), mark };
  }

  /**
   * The hub handed this session an instruction (through its Stop hook as blocking feedback, a held hook, the
   * mailbox, the Codex queue or at its next prompt): counted with the provider turn it happened in, so the flow
   * engine can tell a reply to that instruction from the lingering Stop of a turn completed through the API.
   */
  noteHandoff(s) { s.handoff = { n: (s.handoff?.n || 0) + 1, at: now(), turnSeq: s.turns || 0, turnId: s.turnId || null }; }

  deliveryText(s, items) {
    const mcpReader = () => this.mcp.instructionReaderFor(s.id, items);
    const text = deliveryText(items, { db: this.db, dbPath: path.resolve(HOME, 'state.db'), sessionId: s.id, mcpReader, instructionCommand: INSTRUCTION_COMMAND });
    // A long delivery is replaced by a pointer to the archive. The head of each session delivery stays above it: who
    // sent it, under which assignment, that it is another session's data, and how to answer.
    const joined = items.map((it) => it.text).join('\n\n');
    if (text === joined || !items.some((it) => it.linkDeliveryId)) return text;
    const heads = items.filter((it) => it.linkDeliveryId).map((it) => String(it.text).split('\n\n', 1)[0]);
    return `${heads.join('\n\n')}\n\n${text}`;
  }

  /** Only an actually delivered terminal prompt owns the next Stop, even after unbinding. */
  expectCompletionReply(s, item, deliveredText) {
    delete s.completionReply;
    // Fingerprint the exact transport payload, including batching and archive references, without
    // duplicating up to 40k of prompt text in every public session/state update.
    if (item.type === 'final' && this.runs[item.runId]) s.completionReply = { runId: item.runId, messageId: item.id, promptHash: promptHash(deliveredText) };
  }

  /**
   * The Codex title to apply, the same on both sync paths: the name Codex's thread catalog holds
   * once one was seen (the name the desktop app shows; session_index.jsonl can lag behind it, so the
   * index is not consulted for that thread any more), else the newest index line. → [title, at]
   */
  codexTitle(s, indexEntry) {
    if (s.catalogName) return [s.catalogName, Math.max(s.catalogNameAt || 0, s.indexNameAt || 0)];
    return indexEntry ? [indexEntry.name, indexEntry.updatedAt] : [null, 0];
  }

  /**
   * The latest Codex title of a thread (see codexTitle): the authority for a Codex thread's name.
   * Both discovery paths call this with the same title, and a title older than the one already
   * applied (by its timestamp) is ignored, so a name never flips back. It replaces an
   * index-sourced, hook (SessionStart title) or legacy unsourced name whenever they differ, and a
   * launch label once Codex records a title after the label was set. A name set in AgentHub (user)
   * and a helper's label are kept.
   */
  applyCodexIndexName(s, title, updatedAt = 0) {
    if (s.agent !== 'codex') return false;
    // An index line older than the title already applied: keep enforcing the newer title.
    if (updatedAt < (s.indexNameAt || 0)) { title = s.indexName; updatedAt = s.indexNameAt; }
    if (!title || typeof title !== 'string') return false;
    const changed = title !== s.indexName || updatedAt !== s.indexNameAt;
    s.indexName = title; s.indexNameAt = updatedAt;
    if (s.name === title) { if (s.nameSource) return changed; s.nameSource = 'index'; return true; }
    if (s.name && (s.nameSource === 'user' || s.helper)) return changed;
    if (s.name && s.nameSource === 'launch' && !(updatedAt > (s.nameSetAt || 0))) return changed;
    if (s.name) this.log(`${s.id} renamed from the Codex index: ${JSON.stringify(s.name)} → ${JSON.stringify(title)}`);
    s.name = title; s.nameSource = 'index';
    this.emit('session', s);
    return true;
  }

  /** Hide a session that is not a conversation of its own: an app helper fork or a sub-agent thread (Guardian review, spawned sub-thread, compaction). */
  markHelper(s, kind, { name = null, parent = null } = {}) {
    if (s.helper) return false;
    s.helper = true; s.helperKind = kind; if (parent) s.parentThreadId = parent;
    if (!s.name && name) s.name = name;
    this.log(`${s.id} is a ${kind} thread; hidden from the session lists`);
    return true;
  }

  /**
   * Before native children were told apart, a Codex child's hook (it names the root session) could
   * leave the child's rollout as its parent's transcript, and that header then marked the parent a
   * sub-agent of itself. Drop such a path (Codex discovery or the session's next hook sets its own
   * again) and lift that self-referencing mark. Recorded usage is reconciled on read (usage.mjs).
   */
  repairChildPollution(s) {
    if (s.agent !== 'codex') return false;
    let changed = false;
    if (s.transcriptPath && foreignTranscript('codex', s.sessionId, s.transcriptPath)) {
      this.log(`${s.id}: its recorded transcript belongs to another thread (a native child's rollout); dropped until its own is seen again`);
      s.transcriptPath = null; delete s.modelScan; changed = true;
    }
    if (s.helper && !s.appHelper && /sub-agent$/.test(s.helperKind || '') && s.parentThreadId === s.sessionId) {
      delete s.helper; delete s.helperKind; delete s.parentThreadId; changed = true;
      this.log(`${s.id} was hidden as a sub-agent of itself (from a native child's rollout header); listed again`);
    }
    return changed;
  }

  /** Codex rollout header → origin, and sub-agent threads become helpers (unless Codex's catalog calls it a user thread: see syncCodexThreads). */
  applyRolloutMeta(s) {
    if (s.agent !== 'codex' || !s.transcriptPath) return false;
    const meta = readRolloutMeta(s.transcriptPath); if (!meta) return false;
    let changed = false;
    if (meta.originator && !s.originator) { s.originator = meta.originator; s.cliVersion = meta.cliVersion; changed = true; }
    if (meta.subagent && !s.catalogUser && this.markHelper(s, meta.subagentKind ? `${meta.subagentKind} sub-agent` : 'sub-agent', { parent: meta.parentThreadId })) changed = true;
    return changed;
  }

  /** A run ended: its queued step prompts must not be injected later (a terminal note may stay). */
  dropRunMessages(runId) {
    let n = 0;
    for (const s of Object.values(this.sessions)) {
      if (!s.outbox?.length) continue;
      const keep = [];
      for (const it of s.outbox) {
        if (it.runId === runId && it.type !== 'final') { this.noteMessage(it.id, { transport: 'cancelled' }, s); n += 1; } else keep.push(it);
      }
      if (keep.length !== s.outbox.length) { s.outbox = keep; this.emit('session', s); }
    }
    if (n) { this.save(); this.log(`run ${runId}: dropped ${n} queued message(s)`); }
    // What the Codex queue holds (or may hold, while the CLI still runs) cannot be recalled: say so, and route nothing from it.
    for (const s of Object.values(this.sessions)) for (const q of s.codexQueued || []) {
      if (q.state === 'started') continue;
      const mine = q.items.filter((it) => it.runId === runId && it.type !== 'final' && !it.ended);
      if (!mine.length) continue;
      for (const it of mine) it.ended = true;
      this.save(); this.emit('session', s);
      const where = q.state === 'submitting' ? 'was being submitted to the Codex queue' : q.state === 'uncertain' ? 'may be in the Codex queue (its submission did not finish)' : 'is in the Codex queue';
      this.alert({ level: 'warn', sessionId: s.id, runId, title: `Run ${runId} ended while its message ${where} of "${s.name || s.project || s.sessionId.slice(0, 8)}"`, detail: `Submitted ${new Date(q.at).toISOString()}${q.queueId ? ` (queue entry ${q.queueId})` : ''}; no turn has started with it. The hub cannot recall it: if Codex holds it, it runs when that thread is next opened or resumed, and its reply is not routed to the ended run.`, key: `codex-queue-ended:${s.id}:${runId}` });
    }
    return n;
  }

  // ------------------------------------------------------------------ run archive: transcript cache
  /**
   * A bound session ended a turn: keep its final message as a cache entry now (the transcript file
   * is often flushed after the Stop hook fires), then read the transcript a few times as it settles.
   */
  captureStop(s, msg, text) {
    const run = (msg.meta?.completionPromptId && this.runs[msg.meta.runId]) || (msg.meta?.lateQueued ? null : this.flows.runOf(s.id));
    if (run) {
      try { recordStopEntry(this.db, s, { messageId: msg.id, text, runId: run.id, role: this.flows.roleOf(run, s.id), redact: unsecret }); }
      catch (err) { this.log(`run ${run.id}: could not cache the final message of ${s.id}: ${err.message}`); }
    }
    this.scheduleCapture(s.id, run?.id, CAPTURE_DELAYS_MS);
  }

  scheduleCapture(sessionId, runId, delays) {
    for (const ms of delays) {
      if (!ms) { this.captureTranscript(sessionId, runId); continue; }
      setTimeout(() => this.captureTranscript(sessionId, runId), ms).unref();
    }
  }

  /**
   * Copy new transcript entries of one session into the run archive (idempotent; see ingestTranscript).
   * `runId` only says which run asked (for the log): entries go to the run whose binding interval
   * contains them, so a delayed pass of an ended run never takes a later run's entries.
   */
  captureTranscript(sessionId, runId, { maxPasses = 64 } = {}) {
    const s = this.sessions[sessionId];
    if (!s) return null;
    if (s.transcriptPath && foreignTranscript(s.agent, s.sessionId, s.transcriptPath)) return null; // a native child's file is never this session's progress
    const context = runId ? `run ${runId}: ` : '';
    const failures = [];
    try {
      const late = this.lateQueuedTurn(s);
      // Most captures see no prompts. Build the lookup once, only when this pass reads one.
      let origin;
      const provenance = (text, ts) => {
        if (origin === undefined) origin = this.promptProvenance(s);
        return origin?.(unsecret(text), ts); // compared with the archived prompt, which is kept without its secrets
      };
      const r = ingestTranscript(this.db, s, { maxPasses, provenance, redact: unsecret, onFailure: (f) => failures.push(f), onProgress: (e) => {
        // Progress of a turn that answers a queue entry the run is not owed is the session's, like its reply.
        const runId = late && e.ts >= (s.turnStartedAt || 0) - 1000 ? null : e.runId;
        const msg = { id: ++this.msgSeq, ts: e.ts, kind: 'progress', source: 'transcript', text: clip(e.text),
          meta: { file: e.file, pos: e.pos, ...(runId ? { runId } : {}), ...(e.lateQueued || runId !== e.runId ? { lateQueued: late || { live: [] } } : {}) } };
        if (e.text.length > MAX_TEXT) msg.fullChars = e.text.length;
        this.db.insertMessage({ ...msg, text: e.text, sessionId, runId, runRole: runId ? e.runRole : null });
        this.db.onCommit(() => this.publishMessage(s, msg));
      } });
      if (r.error) { if (this.captureErrors.get(sessionId) !== r.error) { this.captureErrors.set(sessionId, r.error); this.log(`${context}transcript of ${sessionId} not cached yet (${r.error})`); } }
      else this.captureErrors.delete(sessionId);
      if (r.rotated) this.log(`transcript of ${sessionId} was replaced or truncated; re-read from the top (duplicates skipped)`);
      for (const [rid, added] of Object.entries(r.byRun || {})) this.emit('archive', { runId: rid, sessionId, added });
      // A provider error recorded during the current turn ends it (Codex writes no Stop for it; Claude's StopFailure hook may be missing).
      const f = failures.findLast((x) => x.ts && s.turnStartedAt && x.ts >= s.turnStartedAt - 1000);
      if (f && s.status === 'working') this.turnFailed(s, { error: f.error, details: f.details, source: 'transcript', turnId: s.turnId || null });
      return r;
    } catch (err) { this.log(`${context}transcript capture for ${sessionId} failed: ${err.message}`); return null; }
  }

  /** Progress is visible during a long turn, including before its next tool hook. */
  captureActiveTranscripts() {
    for (const s of Object.values(this.sessions)) {
      if (!s.helper && !s.codexArchived && s.status === 'working' && s.transcriptPath) this.captureTranscript(s.id, s.runId, { maxPasses: 1 });
    }
  }

  /** Every bound session now; with `final`, a couple of delayed passes for late flushes. */
  captureRunTranscripts(run, { final = false } = {}) {
    for (const sid of new Set(Object.values(run.bindings || {}))) {
      if (!sid) continue;
      this.captureTranscript(sid, run.id);
      if (final) this.scheduleCapture(sid, run.id, [2000, 10000]);
    }
  }

  /** After an unmute (or when a push path appears): push what is queued to an idle session now. */
  async flushOutbox(s) {
    if (!s.outbox?.length || s.status !== 'idle' || s.muted || this.awaitingReady(s)) return null;
    const ready = this.deliverable(s, this.pruneSettledOutbox(s)); // a held session delivery stays where it is
    if (!ready.length) return null;
    const mb = this.listener(s);
    if (mb) { const got = this.takeForListener(s, mb, ready); if (!got) return null; mb.resolve({ id: 0, ...got }); this.log(`→ ${s.id} flushed ${got.text.length} chars via mailbox`); return 'mailbox'; }
    if (s.agent === 'codex' && s.status !== 'ended' && !this.codexQueuePending(s)) {
      const items = [...ready];
      const text = this.deliveryText(s, items);
      const reserved = new Set(items.map((it) => it.id));
      s.outbox = s.outbox.filter((it) => !reserved.has(it.id)); // reserved for the queue: nothing else injects these while the CLI runs
      const r = await this.submitCodexQueue(s, items, text);
      if (r.state !== 'failed') { this.log(`→ ${s.id} ${r.state === 'uncertain' ? 'may have reached' : 'submitted to'} the codex queue (${items.length} message(s)); delivered once that thread starts a turn with it`); return 'codex-queue'; }
      const back = items.filter((it) => r.keep.has(it.id)); // Codex did not take them: back to the front of the outbox, in order
      for (const it of back) this.noteMessage(it.id, { transport: it.transport || 'outbox', queueState: undefined, submittedAt: undefined }, s);
      s.outbox = [...back, ...s.outbox];
      this.commitSoon(); this.emit('session', s);
    }
    return null;
  }

  /** What other sessions sent this one goes to its open poll, once the hook that is being handled was answered. */
  flushSoon(s) { if (s.outbox?.some((it) => it.linkDeliveryId)) setTimeout(() => this.flushOutbox(s).catch((err) => this.log(`flush ${s.id}: ${err.message}`)), 0).unref(); }

  /**
   * Hand text to this thread's Codex queue (`codex queue`). Codex holds it until that thread next runs a turn,
   * which may be never (no process has it loaded), and the hub cannot recall it: a receipt, not a delivery. One
   * durable receipt is reserved on the session before the CLI runs, so a turn that starts with the text before
   * the CLI exits still delivers it, no other path injects the same messages meanwhile, and a run that ends
   * meanwhile warns. The messages stay undelivered (their step unanswered) until a turn starts with exactly that
   * text (consumeCodexQueue). Codex's queue entry id is kept for reference only; the turn carries another id.
   * → { state: 'queued' (accepted, or its turn already started) | 'uncertain' (the CLI did not finish: Codex may
   *   hold the text, so it is never sent again) | 'failed' (the CLI reported failure: no receipt is kept),
   *   keep: ids the caller still owes delivery after a failure (not superseded, not of an ended run) }
   */
  async submitCodexQueue(s, items, text) {
    const receipt = { at: now(), state: 'submitting', hash: promptHash(String(text).trim()), queueId: null, items: items.map((it) => ({ id: it.id, runId: it.runId || null, type: it.type || null, ...(it.deliveryId ? { deliveryId: it.deliveryId } : {}), ...(it.linkDeliveryId ? { linkDeliveryId: it.linkDeliveryId } : {}) })) };
    s.codexQueued = [...(s.codexQueued || []), receipt];
    this.markCodexQueued(s, receipt);
    // The receipt, its messages and the caller's outbox removal are durable before Codex can hold the text: a hub that
    // dies while the CLI runs restarts with the receipt uncertain, never with the messages owed again.
    try { this.commitNow(receipt.items.map((it) => it.id)); }
    catch (err) {
      s.codexQueued = s.codexQueued.filter((q) => q !== receipt);
      if (!s.codexQueued.length) delete s.codexQueued;
      for (const it of receipt.items) this.noteMessage(it.id, { queueState: undefined, submittedAt: undefined }, s);
      this.log(`${s.id}: codex queue not used: its receipt could not be saved first (${err.message})`);
      return { state: 'failed', keep: new Set(receipt.items.map((it) => it.id)), why: new Map() };
    }
    this.emit('session', s);
    const call = codexQueue(s.sessionId, text);
    (this.codexInFlight ||= new Set()).add(call);
    let r; try { r = await call; } finally { this.codexInFlight.delete(call); }
    if (r.ok) {
      receipt.queueId = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(r.stdout || '')?.[1] || null;
      if (receipt.state === 'submitting') receipt.state = 'queued';
    } else if (receipt.state === 'started') {
      this.log(`${s.id}: codex queue reported failure (${preview(r.error, 160)}) after a turn already started with its text; kept as delivered`);
    } else if (r.uncertain) {
      receipt.state = 'uncertain'; receipt.error = preview(r.error, 300) || 'it timed out';
      this.codexQueueUncertain(s, receipt);
    } else {
      s.codexQueued = s.codexQueued.filter((q) => q !== receipt);
      if (!s.codexQueued.length) delete s.codexQueued;
      const keep = new Set(); const why = new Map();
      for (const it of receipt.items) {
        if (it.superseded || it.ended) { why.set(it.id, it.superseded ? 'superseded' : 'cancelled'); this.noteMessage(it.id, { transport: why.get(it.id), queueState: undefined, submittedAt: undefined }, s); continue; }
        if ((it.deliveryId || it.linkDeliveryId) && !this.owed(it)) { why.set(it.id, 'settled-before-outbox'); continue; } // read and settled meanwhile
        keep.add(it.id);
      }
      if (receipt.items.some((it) => it.ended)) this.resolveAlerts((a) => a.key === `codex-queue-ended:${s.id}:${receipt.items.find((it) => it.ended).runId}`, { by: 'codex-queue-failed' });
      this.log(`codex queue failed for ${s.id}: ${preview(r.error, 200)}`);
      this.emit('session', s); // the caller restores what it keeps and commits
      return { state: 'failed', keep, why };
    }
    this.markCodexQueued(s, receipt);
    // A session delivery Codex holds is submitted, not delivered: only the turn that starts with it delivers it.
    if (receipt.state === 'queued' || receipt.state === 'uncertain') for (const it of receipt.items) if (it.linkDeliveryId) this.links.submitted(it.linkDeliveryId, receipt.state === 'uncertain' ? 'codex-queue-uncertain' : 'codex-queue');
    this.commitSoon(); this.emit('session', s);
    return { state: receipt.state === 'started' ? 'queued' : receipt.state, keep: new Set() };
  }

  /** A submission that may or may not have reached Codex (the CLI did not finish, or the hub stopped while it ran). */
  codexQueueUncertain(s, q) {
    this.log(`${s.id}: delivery through its codex queue is uncertain (${q.error}); not sent again`);
    this.alert({ level: 'warn', sessionId: s.id, runId: q.items.find((it) => it.runId)?.runId || null, title: `Delivery to "${s.name || s.project || s.sessionId.slice(0, 8)}" is uncertain: \`codex queue\` did not finish`, detail: `${q.error[0].toUpperCase()}${q.error.slice(1)}. Codex may hold the message; the hub does not send it again. It counts as delivered only if that thread starts a turn with it. If it never does, retry the step or send the message again.`, key: `codex-queue-uncertain:${s.id}:${q.at}` });
  }

  /** The receipt's state on its messages (the archive keeps transport and delivery; these fields come from the receipt). */
  markCodexQueued(s, q) {
    for (const it of q.items) this.noteMessage(it.id, { transport: 'codex-queue', queueState: q.state, submittedAt: q.at, ...(q.queueId ? { queueId: q.queueId } : {}) }, s);
  }

  /** Receipt fields of archived messages (they survive a restart only in the session's receipts): message id → fields. */
  codexQueueFields(sessionId = null) {
    const out = new Map();
    for (const s of sessionId ? [this.sessions[sessionId]].filter(Boolean) : Object.values(this.sessions)) {
      for (const q of s.codexQueued || []) for (const it of q.items) out.set(it.id, { transport: 'codex-queue', queueState: q.state, submittedAt: q.at, ...(q.queueId ? { queueId: q.queueId } : {}) });
    }
    return out;
  }

  /**
   * Who put a prompt into a session's transcript, from what the hub recorded (never from a prefix in the text):
   * Match the nearest hook by text and time so retyping an old instruction cannot hide a later turn.
   * Keep receipts for long prompts too. Their in-memory message text can be clipped.
   */
  promptProvenance(s) {
    if (!s.codexQueued?.length && !s.messages?.some(m => m.meta?.launchPrompt || m.meta?.queueEcho)) return null;
    const known = new Map();
    const add = (hash, ts, info) => {
      if (!known.has(hash)) known.set(hash, []);
      known.get(hash).push({ ts, info });
    };
    const delivery = stale => ({ label: stale ? 'Late queued delivery' : 'Queued delivery', lateQueued: !!stale });
    for (const q of s.codexQueued || []) if (q.state === 'started' && q.hash) add(q.hash, q.startedAt, delivery(q.late));
    for (const m of s.messages || []) {
      if (m.kind !== 'user' || m.fullChars) continue;
      const echo = m.meta?.queueEcho;
      add(promptHash(String(m.text || '').trim()), m.ts, m.meta?.launchPrompt ? { label: 'Startup prompt' } : echo ? delivery(echo.stale) : null);
    }
    return (text, ts) => {
      const hits = known.get(promptHash(text.trim()));
      if (!hits?.length || !ts) return null;
      const closest = hits.reduce((a, b) => Math.abs(b.ts - ts) < Math.abs(a.ts - ts) ? b : a);
      return Math.abs(closest.ts - ts) <= BIND_GRACE_MS ? closest.info : null;
    };
  }

  /** Decorate archive messages with their Codex queue receipt (a list, or a page { items }). */
  decorateCodexQueue(rows, sessionId = null) {
    const list = Array.isArray(rows) ? rows : rows?.items;
    if (!list?.length) return rows;
    const fields = this.codexQueueFields(sessionId);
    if (fields.size) for (const m of list) { const f = fields.get(m.id); if (f) Object.assign(m, f, { transport: m.transport || f.transport }); }
    return rows;
  }

  /**
   * Text this thread's Codex queue holds (or may hold) that no turn has started with: any, or one owed to a run
   * (an item superseded by a newer step, or of a run that ended, owes that run nothing).
   */
  codexQueuePending(s, runId = null) {
    return (s.codexQueued || []).some((q) => q.state !== 'started' && (!runId || q.items.some((it) => it.runId === runId && !it.superseded && !it.ended)));
  }

  /**
   * A pending receipt that carries run messages: the turn Codex starts from it may be taken for a step's answer, so
   * newer messages are not mixed into a SessionStart or another prompt meanwhile (agent deliveries are settled by
   * their acknowledgement, not by a Stop, and are not held back).
   */
  codexQueueHoldsBack(s) {
    return (s.codexQueued || []).some((q) => q.state !== 'started' && q.items.some((it) => it.runId));
  }

  /**
   * Codex holds a message from another session that no turn has started with and that is still owed: a newer one
   * from a session must not overtake it at a prompt or a Stop, or a follow-up would arrive before its request. Not
   * for an uncertain receipt (Codex may never run it, and what follows must not wait for good), and not once the
   * queued one was read with the inbox or withdrawn.
   */
  codexQueueHoldsLinks(s) {
    return (s.codexQueued || []).some((q) => (q.state === 'queued' || q.state === 'submitting') && !q.passed && q.items.some((it) => it.linkDeliveryId && this.owed(it)));
  }

  /**
   * When a turn started with this receipt's text, as one of its peer deliveries recorded it, or null. That record is
   * written at once; the receipt is saved a moment later.
   */
  queueTurnRecorded(q) {
    for (const it of q.items) {
      if (it.linkDeliveryId) { const d = this.db.linkDelivery(it.linkDeliveryId); if (d?.deliveredAt && d.transport === 'codex-queue' && d.deliveredAt >= q.at) return d.deliveredAt; }
      if (it.deliveryId) { const at = this.db.delivery(it.deliveryId)?.attempts?.findLast((a) => a.transport === 'codex-queue' && a.at >= q.at)?.at; if (at) return at; }
    }
    return null;
  }

  /**
   * A hub that stopped right after a turn started with queued text restarts with that receipt still pending, and
   * Codex will not start that turn again: the thread's queue would stay taken and every later message wait for a
   * prompt. Where a delivery says the turn started, the receipt is settled as that turn left it.
   */
  recoverStartedQueue() {
    let n = 0;
    for (const s of Object.values(this.sessions)) for (const q of s.codexQueued || []) {
      if (q.state === 'started') continue;
      let at = null;
      try { at = this.queueTurnRecorded(q); } catch (err) { this.log(`${s.id}: its Codex queue receipt could not be checked: ${err.message}`); }
      if (!at) continue;
      const was = q.state;
      q.state = 'started'; q.startedAt = at; delete q.error;
      for (const it of q.items) {
        this.noteMessage(it.id, { deliveredAt: at }, s);
        if (it.deliveryId && !this.db.delivery(it.deliveryId)?.attempts?.some((a) => a.transport === 'codex-queue' && a.at >= q.at)) this.agents.injected(it.deliveryId, 'codex-queue');
        if (it.linkDeliveryId) this.links.injected(it.linkDeliveryId, 'codex-queue', at);
      }
      this.markCodexQueued(s, q);
      this.trimCodexQueued(s);
      if (was === 'uncertain') this.resolveAlerts((a) => a.key === `codex-queue-uncertain:${s.id}:${q.at}`, { by: 'codex-queue-started' });
      this.log(`${s.id}: a turn had started with text submitted to its codex queue before the hub stopped (receipt was ${was}); settled as delivered`);
      n += 1;
    }
    if (n) this.save();
    return n;
  }

  /** Settled receipts are kept (the last 8) so their messages still show when they were submitted after a restart. */
  trimCodexQueued(s) {
    const started = (s.codexQueued || []).filter((q) => q.state === 'started');
    if (started.length > 8) { const drop = new Set(started.slice(0, started.length - 8)); s.codexQueued = s.codexQueued.filter((q) => !drop.has(q)); }
    if (!s.codexQueued?.length) delete s.codexQueued;
  }

  /**
   * A turn started with `prompt`: if it is exactly text the hub submitted to the Codex queue, those messages are
   * delivered now (the handoff a following Stop answers). Any other prompt leaves the receipts pending.
   */
  consumeCodexQueue(s, prompt) {
    if (!s.codexQueued?.length || typeof prompt !== 'string') return null;
    const h = promptHash(prompt.trim());
    const q = s.codexQueued.find((x) => x.state !== 'started' && x.hash === h);
    if (!q) return null;
    const t = now(); const was = q.state;
    q.state = 'started'; q.startedAt = t;
    for (const it of q.items) {
      this.noteMessage(it.id, { deliveredAt: t }, s);
      if (!it.ended && !it.superseded) this.expectCompletionReply(s, it, prompt);
      this.handedOver(it, 'codex-queue');
    }
    this.markCodexQueued(s, q);
    this.noteHandoff(s);
    // This turn answers only the runs its text still owes (not one that ended, not a superseded step): see queuedTurnAnswers.
    s.queuedTurn = { n: s.handoff.n, live: [...new Set(q.items.filter((it) => it.runId && !it.ended && !it.superseded).map((it) => it.runId))], stale: q.items.every((it) => it.ended || it.superseded), forRuns: q.items.some((it) => it.runId) };
    q.late = s.queuedTurn.stale;
    this.trimCodexQueued(s);
    for (const runId of new Set(q.items.filter((it) => it.runId && !it.ended).map((it) => it.runId))) {
      const run = this.runs[runId];
      if (run) { this.flows.history(run, { event: 'codex-queue-started', role: this.flows.roleOf(run, s.id), sessionId: s.id, note: `a turn started with the message submitted to its Codex queue ${Math.round((t - q.at) / 1000)} s earlier; it is delivered now` }); this.flows.touch(run); }
    }
    if (was === 'uncertain') this.resolveAlerts((a) => a.key === `codex-queue-uncertain:${s.id}:${q.at}`, { by: 'codex-queue-started' });
    this.log(`${s.id}: a turn started with text submitted to its codex queue ${Math.round((t - q.at) / 1000)} s earlier (${was}); delivered${s.queuedTurn.stale ? ' (no run is owed it any more: its reply is not routed)' : ''}`);
    return q;
  }

  /**
   * Does the session's current turn, started from a Codex queue entry, answer run `runId`? null when the turn did not
   * start from one (or a later instruction was handed over in it, e.g. as its Stop's continuation).
   */
  queuedTurnAnswers(s, runId) {
    const q = s.queuedTurn;
    if (!q || q.n !== (s.handoff?.n || 0)) return null;
    return q.live.includes(runId);
  }

  /**
   * The current turn started from a Codex queue entry the bound run is not owed (an ended run's, a superseded step):
   * { live } or null. What it says answers that entry, so its reply and progress stay in the session, outside the
   * bound run's archive (the flow does not route them either). A manual note's entry is no run's: never late.
   */
  lateQueuedTurn(s) {
    const qt = s.queuedTurn && s.queuedTurn.n === (s.handoff?.n || 0) ? s.queuedTurn : null;
    const bound = s.runId && ['running', 'starting', 'paused'].includes(this.runs[s.runId]?.status) ? s.runId : null;
    return qt && (qt.stale || (bound && qt.forRuns && !qt.live.includes(bound))) ? { live: qt.live } : null;
  }

  // ------------------------------------------------------------------ delivery
  async deliver(sessionId, { kind = 'partner', text, meta = {}, messageId = null }) {
    const s = this.sessions[sessionId];
    if (!s) throw new Error(`unknown session ${sessionId}`);
    const stepLike = (t) => t === 'step' || t === 'final' || t === 'kickoff';
    if (meta.runId && stepLike(meta.type) && s.outbox.length) {
      // A newer step instruction from the run supersedes an older queued one (never a manual note).
      const dropped = s.outbox.filter((it) => it.runId === meta.runId && stepLike(it.type));
      s.outbox = s.outbox.filter((it) => !(it.runId === meta.runId && stepLike(it.type)));
      for (const it of dropped) this.noteMessage(it.id, { transport: 'superseded' }, s);
      if (dropped.length) this.log(`${sessionId}: dropped ${dropped.length} superseded run message(s)`);
    }
    if (meta.runId && stepLike(meta.type)) for (const q of s.codexQueued || []) {
      if (q.state === 'started') continue;
      const old = q.items.filter((it) => it.runId === meta.runId && stepLike(it.type) && !it.superseded);
      for (const it of old) it.superseded = true; // still with Codex: it runs first when the thread next starts, and this message goes with it
      if (old.length) { this.save(); this.log(`${sessionId}: a step message ${q.state === 'submitting' ? 'being submitted' : 'submitted'} to its codex queue was superseded but cannot be recalled`); }
    }
    // A second try of a delivery whose archived message exists (its outbox entry was lost before a save) reuses that
    // message, so the conversation shows it once.
    const prior = messageId != null ? this.db.messageRow(messageId) : null;
    // A message from another session is no part of a run the recipient is bound to: it stays out of that run's archive.
    const m = prior && prior.session_id === s.id ? { id: prior.id } : this.addMessage(s, { kind, text, meta, direction: 'in' }, meta.linkDeliveryId ? { runId: null } : {});
    if (meta.deliveryId) this.agents.noteDeliveryMessage(meta.deliveryId, m.id); // a peer delivery: the archived message is its text's single source
    const link = !!meta.linkDeliveryId; // from another session under an assignment (docs/api.md: Session collaboration)
    if (link) this.links.noteMessage(meta.linkDeliveryId, m.id);
    const deliveredText = this.deliveryText(s, [{ id: m.id, text: asText(text), ...(link ? { linkDeliveryId: meta.linkDeliveryId } : {}) }]);
    const done = (transport) => { const f = { transport, deliveredAt: now() }; this.noteMessage(m.id, f, s); this.expectCompletionReply(s, { id: m.id, ...meta }, deliveredText); this.noteHandoff(s); this.handedOver(meta, transport); this.save(); this.emit('session', s); this.log(`→ ${sessionId} via ${transport}: ${preview(text, 80)}`); return transport; };
    const queued = (transport) => { this.noteMessage(m.id, { transport }, s); return transport; };
    const notYet = this.awaitingReady(s); // a launched session's READY turn: queue for its Stop, never wake or push

    const item = { id: m.id, text, runId: meta.runId, type: meta.type || kind, ...(meta.deliveryId ? { deliveryId: meta.deliveryId } : {}), ...(link ? { linkDeliveryId: meta.linkDeliveryId } : {}) };
    if (s.muted) {
      s.outbox.push({ ...item, transport: 'outbox-muted' });
      this.save(); this.emit('session', s);
      this.log(`→ ${sessionId} queued (muted); delivered when unmuted`);
      return queued('muted');
    }
    if (link) {
      // It waits in the outbox like any queued message while this session works for a flow (it would take one of the
      // flow's turns) or its identity is in doubt, and is handed over at the first turn boundary after that. During the
      // session's own SessionStart or prompt it goes with that hook. No alert, and nothing is ever resumed for it.
      const held = this.linkHold(s);
      const wait = held ? `held-${held}` : this.arriving.has(sessionId) ? 'outbox-next-prompt' : null;
      if (wait) {
        s.outbox.push({ ...item, transport: wait });
        this.save(); this.emit('session', s);
        this.log(`→ ${sessionId} queued (${held ? `held: ${held}` : 'goes with the hook being answered'}): session delivery ${meta.linkDeliveryId}`);
        return queued(wait);
      }
    }

    const hold = this.holds.get(sessionId);
    if (hold) {
      if (hold.dead()) { this.log(`${sessionId}: its held Stop hook is gone (client left); not using it`); hold.resolve(undefined); }
      else {
        const out = { decision: 'block', reason: this.withReplyCapability(s, link, deliveredText) };
        if (!link) { hold.resolve(out); return done('stop-hook'); }
        const mark = this.handoffs.mark('hook', { transport: 'stop-hook' });
        const copy = { ...item, transport: 'outbox-at-stop' };
        s.outbox.push(copy);
        this.handoffs.take(s, [copy], mark);
        this.expectCompletionReply(s, copy, deliveredText); this.noteHandoff(s); this.save(); this.emit('session', s);
        hold.resolve(this.handoffs.carry(out, s, mark, { continues: true }));
        this.log(`→ ${sessionId} via stop-hook: ${preview(text, 80)}`);
        return this.routeOf(s, item.id, mark);
      }
    }

    if (!meta.passive && !notYet) {
      const mb = this.listener(s);
      // A session delivery goes through the outbox: it joins what already waits there, the open poll gets it all in
      // order, and it stays there until the turn it causes begins.
      if (link && mb && s.status === 'idle' && !this.stopping.has(sessionId)) return this.sendInOrder(s, item);
      if (mb && s.status === 'idle' && !this.stopping.has(sessionId)) { mb.resolve({ id: m.id, text: deliveredText }); this.setStatus(s, 'working'); return done('mailbox'); }
    }

    if (s.status === 'working' || s.status === 'waiting' || this.stopping.has(sessionId) || notYet) {
      s.outbox.push({ ...item, transport: 'outbox-at-stop' });
      this.save(); this.emit('session', s);
      this.log(`→ ${sessionId} queued (session is ${s.status}); injected when its turn ends`);
      return queued('outbox-at-stop');
    }

    // One native queue entry at a time: while one has not started a turn, newer messages wait in the outbox and go
    // with that turn's prompt (the hub cannot recall or reorder what Codex already holds).
    let triedQueue = false;
    if (!meta.passive && s.status !== 'ended' && s.agent === 'codex' && !this.codexQueuePending(s)) {
      if (link && this.deliverable(s).some((it) => it.linkDeliveryId)) return this.sendInOrder(s, item); // older ones wait: one submission carries them and this one
      triedQueue = true;
      const r = await this.submitCodexQueue(s, [item], deliveredText);
      if (r.state !== 'failed') {
        this.log(`→ ${sessionId} ${r.state === 'uncertain' ? 'may have reached' : 'submitted to'} the codex queue: ${preview(text, 80)} (delivered once that thread starts a turn with it)`);
        return 'codex-queue';
      }
      if (!r.keep.has(item.id)) { this.commitSoon(); return queued(r.why.get(item.id)); } // superseded, cancelled or settled while the CLI ran
      this.noteMessage(m.id, { queueState: undefined, submittedAt: undefined }, s);
    }

    // A native push already submitted before acknowledgement cannot be recalled.
    // If it fails after the delivery was settled, do not create a new queued copy.
    if ((meta.deliveryId || link) && !this.owed(item)) { if (triedQueue) this.commitSoon(); return queued('settled-before-outbox'); }
    // While the CLI ran, newer messages were queued: this one goes back before them.
    const newer = triedQueue ? s.outbox.findIndex((it) => it.id > item.id) : -1;
    s.outbox.splice(newer < 0 ? s.outbox.length : newer, 0, { ...item, transport: 'outbox-next-prompt' });
    if (triedQueue) this.commitSoon(); else this.save(); // the receipt the CLI failed on is replaced by this outbox entry in one write
    this.emit('session', s);
    if (!link && !meta.passive && s.status === 'ended') { // a session delivery waits for its conversation to come back: it starts no process
      const resumed = await this.flows.resumeLaunched(s);
      if (resumed) { this.emit('session', s); this.log(`→ ${sessionId} via ${resumed}: ${preview(text, 80)}`); return resumed; }
    }
    this.log(`→ ${sessionId} queued; injected at its next prompt${meta.passive ? '' : ' (or picked up by a mailbox poll)'}`);
    if (meta.runId && !meta.passive) {
      const inactive = s.status === 'ended';
      const name = s.name || s.project || s.sessionId.slice(0, 8);
      const waiting = s.agent === 'codex' && this.codexQueuePending(s);
      const title = waiting ? `Run ${meta.runId} is waiting behind an earlier Codex message for "${name}"`
        : `${s.agent} "${name}" ${inactive ? 'is inactive' : 'cannot be reached'} — run ${meta.runId} waits for its next prompt`;
      const detail = waiting
        ? `${this.reopenHint(s)} Codex may still hold an earlier message. The hub keeps the new instruction in its outbox until a turn can receive it.`
        : inactive ? this.inactiveHint(s)
        : s.agent === 'codex' ? `Codex did not accept the queue request. ${this.reopenHint(s)} The instruction arrives at the next prompt.`
        : 'No mailbox poller answered. Type anything in that session, or install the hooks user-level so idle sessions can be woken.';
      this.alert({ level: 'warn', sessionId, runId: meta.runId, title, detail, key: `unreachable:${sessionId}:${m.id}` });
    }
    return queued('outbox-next-prompt');
  }

  /** A session delivery goes out behind the older ones that still wait in the outbox. → its route */
  async sendInOrder(s, item) {
    s.outbox.push({ ...item, transport: 'outbox-next-prompt' });
    this.save();
    const sent = await this.flushOutbox(s);
    const it = s.outbox.find((x) => x.id === item.id);
    if (it?.taken) return this.routeOf(s, item.id, it.taken);
    if (it) this.noteMessage(item.id, { transport: it.transport }, s);
    return it ? it.transport : sent || 'settled-before-outbox';
  }

  /** The route of a session delivery that a listener or a held hook just took: that one, unless it is known by now that nobody read it. */
  async routeOf(s, id, mark) {
    await this.handoffs.settled(mark, WAKE_CONFIRM_MS);
    const it = s.outbox.find((x) => x.id === id);
    return it ? it.taken?.transport || it.transport : mark.transport;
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

  /** The process that started or prompted this conversation last. `procSeen`: the hub saw it running, so it can tell when it is gone (not one in a container). */
  noteProcess(s, pid) {
    if (!pid) return;
    s.proc = pid;
    if (alive(pid)) s.procSeen = pid; else delete s.procSeen;
  }

  // ------------------------------------------------------------------ hooks
  async handleHook(agent, input, req, res) {
    const ev = input.hook_event_name;
    if (!safeId(input.session_id) || typeof ev !== 'string' || ev.length > 64) return { error: 'invalid hook input' };
    const key = ev.toLowerCase(); // some hook senders spell events in camelCase (sessionEnd): dispatch on any casing, keep `ev` as sent
    const rejected = this.agents.checkHook(agent, input);
    if (rejected) return rejected; // includes SessionEnd: no stale attempt may alter the current session or release its hold
    for (const k of ['prompt', 'last_assistant_message', 'message']) if (input[k] != null && typeof input[k] !== 'string') input[k] = asText(input[k]);
    // A native child's hook names its root session: record it under that session's children, never as the session's own event.
    const child = hookChild(agent, input);
    if (child) return this.handleChildHook(agent, input, ev, key, child);
    // An app may restart a conversation under the same id and the old process report its end late. The conversation is
    // open in the process that started or prompted it last: the end of another one ends nothing (the session's proof
    // generation follows the same rule, agent-bootstrap.mjs).
    if (key === 'sessionend') {
      const known = this.sessions[`${agent}:${input.session_id}`]; const pid = hookPid(agent, input);
      if (known?.proc && pid && pid !== known.proc && known.status !== 'ended') { this.log(`${known.id}: SessionEnd of process ${pid} ignored: the conversation runs in process ${known.proc}`); return {}; }
    }
    const s = this.upsert(agent, input);
    // A callback of a turn that already ended (after its Stop, failure, interrupt or the session's end) is recorded, but
    // never revives it, and is no proof of a launch, a registration or a live process.
    const late = this.lateToolEvent(s, input, key);
    if (!late) this.noteBackgroundStart(s);
    const externalObserved = !late && this.agents.observeExternalSession(s, input);
    // A new prompt, a (re)start, an interrupt or the session's end proves that an older held Stop hook is gone.
    if (this.holds.has(s.id) && ['userpromptsubmit', 'sessionstart', 'interrupt', 'sessionend'].includes(key)) { this.log(`${s.id}: ${ev} arrived while a Stop hook was held; releasing the stale hold`); this.releaseHold(s.id, null); }
    // Hooks installed both user- and project-level fire twice for the same event: keep the first.
    const dedupKey = hookDedupKey(key, input);
    const prev = this.recent.get(s.id);
    if (prev && prev.key === dedupKey && now() - prev.at < DEDUP_MS && key !== 'notification') {
      s.duplicates = (s.duplicates || 0) + 1;
      s.duplicatesByEvent ||= {};
      const n = bump(s.duplicatesByEvent, key);
      if (!prev.warnedAt || now() - prev.warnedAt > 60_000) { prev.warnedAt = now(); this.log(`${s.id}: duplicate ${ev} ignored (${n} ${ev}; ${s.duplicates} total across events; check overlapping installed and launch-injected hooks)`); }
      // The same start from another process is still one event, but that process got nothing of the first answer:
      // it is told who it is and what it takes part in. The same process twice (hooks installed twice) gets nothing.
      const pid = hookPid(agent, input);
      if (key === 'sessionstart' && pid && prev.pid && pid !== prev.pid) {
        this.noteProcess(s, pid); // the later process is the one that stays: the end of the first must not close the conversation
        this.handoffs.started(s, pid); this.flushSoon(s);
        const again = this.bootstrap.context(s);
        if (again) return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: again } };
      }
      return {};
    }
    this.recent.set(s.id, { key: dedupKey, at: now(), warnedAt: prev?.warnedAt || 0, pid: hookPid(agent, input) });
    if (key === 'sessionstart' || key === 'userpromptsubmit') this.noteProcess(s, hookPid(agent, input));
    // A new human turn, interruption or session restart must not inherit an old completion.
    // Codex queue may report the delivered instruction itself as UserPromptSubmit.
    if (s.completionReply && ((['sessionstart', 'interrupt', 'sessionend', 'stopfailure'].includes(key) && input.source !== 'compact')
      || (key === 'userpromptsubmit' && (s.completionReply.promptHash
        ? promptHash(input.prompt || '') !== s.completionReply.promptHash
        : input.prompt !== this.db.message(s.completionReply.messageId)?.text)))) delete s.completionReply;
    s.lastEventAt = now(); s.lastEvent = ev; s.hookSeen = true; s.statusSource = 'hook';
    if (s.status === 'ended' && key !== 'sessionend' && !late) { s.endedAt = null; s.endReason = null; } // any later event revives it
    // The first hook of a session the hub launched for a flow role binds it (and starts the run once every role is in).
    if (!s.launch && key !== 'sessionend' && !late) {
      try { await this.flows.claimLaunch(s, input); } catch (err) { this.log(`launch claim for ${s.id}: ${err.message}`); }
    }
    // The first hook of an attempt the hub started for an agent registers it (docs/api.md: Agents); one of a superseded attempt is ignored.
    if (!externalObserved && !late) { try { this.agents.onHook(s, input); } catch (err) { this.log(`agent registration for ${s.id}: ${err.message}`); } }
    if (!late) this.bootstrap.observe(s, input);

    // Read before the hook message so commentary precedes its tool call/final reply.
    if (!s.helper && ['pretooluse', 'posttooluse', 'stop', 'interrupt', 'sessionend'].includes(key)) this.captureTranscript(s.id, s.runId, { maxPasses: 1 });
    switch (key) {
      case 'sessionstart': {
        s.endedAt = null; s.endReason = null; s.source = input.source; delete s.hookEnded;
        if (input.source !== 'compact') {
          delete s.turnClosed; // a (re)started process: what it does next is its own
          const pid = hookPid(agent, input);
          this.handoffs.started(s, pid);
          const mb = this.mailboxes.get(s.id); if (mb?.pid && pid && mb.pid !== pid) mb.resolve({ gone: true }); // the listener of the process this one replaces
        }
        if (input.session_title && s.nameSource !== 'user') { s.name = input.session_title; s.nameSource = 'hook'; }
        // A compaction inside a turn: the agent keeps working through it. One outside a turn (/compact, or Claude's own while idle) starts none.
        const inTurn = input.source === 'compact' && s.status === 'working';
        if (!inTurn) this.setStatus(s, 'idle');
        this.addMessage(s, { kind: 'event', text: `session start (${input.source || 'startup'})` });
        const ctx = [];
        const bootstrap = this.bootstrap.context(s);
        if (bootstrap) ctx.push(bootstrap);
        const run = this.flows.runOf(s.id);
        if (run) ctx.push(`[agenthub] This session takes part in flow run ${run.id} ("${run.flow.name}") as ${String(this.flows.roleOf(run, s.id) || 'a role').toUpperCase()}. Instructions from the hub arrive prefixed with [agent-hub]; your final message of each turn is relayed according to the flow.`);
        // The boards are advertised once, here, to sessions that can hold a handle; never with the per-turn ticket.
        if (this.boardsEnabled && (bootstrap || run || this.agents.sessionAgents.has(s.id))) ctx.push(`[agenthub] ${BOARD_SENTENCE}`);
        if (input.source !== 'compact') delete s.queuedTurn;
        // While Codex holds (or may hold) a queued entry, that entry runs first: newer messages wait for its turn's Stop.
        await this.collectLinked(s, 'sessionstart'); // what other sessions sent while it was away is in the outbox now
        // A start begins no turn, and an opened conversation is no proof of delivery. For Claude, what other sessions sent
        // stays in the outbox: the mailbox poll that comes with the start wakes the conversation with it, and without a
        // poll it goes with the next prompt (until then the session reads "Needs a turn"). A compaction inside a turn is
        // read by that turn: there it goes now. Codex has no poll: its start carries it.
        const forPoll = s.agent === 'claude' && !inTurn;
        const linked = !forPoll && this.deliverable(s).some((it) => it.linkDeliveryId);
        const mark = this.handoffs.mark('hook');
        const pending = this.awaitingReady(s) || this.codexQueueHoldsBack(s) ? null : this.takeOutbox(s, null, forPoll ? s.outbox.filter((it) => !it.linkDeliveryId) : s.outbox, null, mark);
        if (pending) ctx.push(this.withReplyCapability(s, linked && !(bootstrap && this.replyReady(s)), pending)); // the hook context above carries a proof, but not what to do when the tools are missing
        if (forPoll) this.flushSoon(s); // a poll that is already open
        this.save();
        return ctx.length ? this.handoffs.carry({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx.join('\n\n') } }, s, mark) : {};
      }
      case 'userpromptsubmit': {
        this.handoffs.turnBegan(s, input.prompt || '', hookPid(agent, input));
        s.turns += 1; s.turnId = input.turn_id || null; s.attention = null; s.turnStartedAt = now(); delete s.hookEnded; delete s.turnPermission;
        this.setStatus(s, 'working');
        delete s.queuedTurn;
        const started = this.consumeCodexQueue(s, input.prompt);
        // Codex starts a queued entry when the running turn ends. A turn ended and another prompt came next: the entry
        // is not next in line (its start was lost with the hub down, or it was removed in the app), so it holds no
        // newer message back any more (codexQueueHoldsLinks).
        if (!started) for (const q of s.codexQueued || []) if (q.state !== 'started' && q.turnEnded) q.passed = true;
        // A prompt that is exactly text the hub handed to the Codex queue echoes those (archived) messages: nobody typed
        // it. It is kept in the session, outside every run's archive; `stale` when no run is owed it any more.
        const echo = started ? { ids: started.items.map((it) => it.id), runIds: [...new Set(started.items.map((it) => it.runId).filter(Boolean))], stale: !!s.queuedTurn?.stale } : null;
        const meta = this.awaitingReady(s) ? { launchPrompt: true, runId: s.launch.runId, role: s.launch.role } : echo ? { queueEcho: echo } : null;
        this.addMessage(s, { kind: 'user', text: input.prompt || '', ...(meta ? { meta } : {}) }, echo ? { runId: null } : {});
        if (HELPER_PROMPT.test(input.prompt || '')) {
          // The ChatGPT app forks a short helper thread per turn ("suggest a next message"); it is not a conversation.
          s.appHelper = true; // recorded even when already a helper (e.g. from its rollout header): a catalog promotion never lifts it
          if (this.markHelper(s, 'app helper', { name: 'app helper (suggested next message)' })) this.emit('state', {}); // the UI already saw its SessionStart: make it reload the filtered list
        }
        // While Codex holds (or may hold) a queued entry, and in a turn started from one no run is owed any more, newer
        // messages are not mixed in: they wait for this turn's Stop (its continuation) or the turn after it.
        const holdBack = this.awaitingReady(s) || started?.items.every((it) => it.ended || it.superseded) || this.codexQueueHoldsBack(s);
        if (!holdBack) await this.collectLinked(s, 'userpromptsubmit');
        const bootstrap = this.bootstrap.context(s);
        const linked = this.deliverable(s).some((it) => it.linkDeliveryId);
        const mark = this.handoffs.mark('hook');
        const pending = holdBack ? null : this.takeOutbox(s, null, s.outbox, null, mark);
        if (holdBack && !this.awaitingReady(s) && s.outbox?.length) this.log(`${s.id}: ${s.outbox.length} queued message(s) wait for this turn's Stop (${started ? 'it runs a Codex queue entry no run is owed any more' : 'an earlier message is still in its Codex queue'})`);
        const ctx = [bootstrap, this.withReplyCapability(s, linked && !(bootstrap && this.replyReady(s)), pending)].filter(Boolean);
        return ctx.length ? this.handoffs.carry({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: ctx.join('\n\n') } }, s, mark) : {};
      }
      case 'pretooluse':
      case 'posttooluse': {
        const toolId = typeof input.tool_use_id === 'string' ? input.tool_use_id.slice(0, 200) : null;
        if (!late) s.attention = null;
        if (toolId && !late) s.openTools = [...(s.openTools || []).filter((t) => t.id !== toolId), ...(key === 'pretooluse' ? [{ id: toolId, name: String(input.tool_name || '').slice(0, 120) }] : [])].slice(-32);
        if (key === 'posttooluse') {
          s.toolCalls += 1;
          // The window shows a one-line summary; the archive keeps the hook's full tool input and response.
          const archiveMeta = {};
          if (input.tool_input != null) archiveMeta.input = asText(input.tool_input);
          if (input.tool_response != null) archiveMeta.response = asText(input.tool_response);
          const lateQueued = this.lateQueuedTurn(s);
          this.addMessage(s, {
            kind: 'tool', text: `${input.tool_name}: ${summarizeToolInput(input.tool_name, input.tool_input)}`,
            meta: { tool: input.tool_name, id: input.tool_use_id, ...(late ? { late: true } : {}), ...(lateQueued ? { lateQueued } : {}) },
          }, { ...(lateQueued ? { runId: null } : {}), archiveMeta: Object.keys(archiveMeta).length ? archiveMeta : null });
        }
        if (late) this.log(`${s.id}: ${ev} of a turn that already ended (${s.status}); recorded, status kept`);
        else this.setStatus(s, 'working');
        return {};
      }
      case 'stop': {
        this.handoffs.turnEnded(s, hookPid(agent, input));
        const text = input.last_assistant_message || '';
        const completion = s.completionReply;
        for (const q of s.codexQueued || []) if (q.state !== 'started') q.turnEnded = true; // see `passed` at UserPromptSubmit
        delete s.completionReply; // one delivered instruction, at most one final reply
        const completionMeta = completion && !this.flows.runOf(s.id) && this.runs[completion.runId]?.status === 'done'
          ? { runId: completion.runId, completionPromptId: completion.messageId } : {};
        s.attention = null;
        // A launched session's first turn only answers the READY prompt: it never advances the flow.
        const readyTurn = this.awaitingReady(s);
        if (s.launch && !s.launch.ready) { s.launch.ready = true; s.launch.readyAt = now(); const lr = this.runs[s.launch.runId]; const L = lr?.launch?.[s.launch.role]; if (L) L.readyAt = s.launch.readyAt; }
        const lateQueued = this.lateQueuedTurn(s);
        const msg = this.addMessage(s, { kind: 'assistant', text, meta: { stopHookActive: !!input.stop_hook_active, turnId: input.turn_id, ...completionMeta, ...(readyTurn ? { launchReady: true } : {}), ...(lateQueued ? { lateQueued } : {}) } }, lateQueued ? { runId: null } : {});
        this.endTurn(s, input);
        this.setStatus(s, 'idle');
        this.brain.onTurn(s);
        for (const ms of [0, 2000]) setTimeout(() => { try { this.observeModel(s); } catch { /* unreadable transcript */ } }, ms).unref();
        if (s.mainRoot) this.scheduleRepoRefresh(s.mainRoot);
        this.captureStop(s, msg, text);
        this.stopping.add(s.id);
        // What the flow needs to know about this turn: its archived message and the provider turn it ends (a completion through the API names the same turn).
        const stopMeta = { messageId: msg.id, turn: { seq: s.turns || 0, id: input.turn_id || s.turnId || null } };
        try {
          let decision = null;
          let relay = null;
          const run = this.flows.runOf(s.id);
          const held = run ? this.flows.holdsFor(run, s.id) : false;
          if (s.muted) this.log(`${s.id} is muted; its turn is not relayed`);
          else if (readyTurn) {
            this.log(`${s.id} finished its READY turn${run?.status === 'starting' ? ' (run still starting)' : ''}; not routed`);
            // Its startup prompt carried the enrollment: a READY without a verified probe is reported (denied, failed, never called).
            if (run) { try { this.flows.reportConnectGap(run, s.launch?.role || this.flows.roleOf(run, s.id), s, { phase: 'ready' }); } catch (err) { this.log(`connect check for ${s.id}: ${err.message}`); } this.flows.touch(run); }
          }
          else if (run?.status === 'running' && !held) {
            // No hold: answer the hook now; checks and routing go on in the background so the agent is not frozen.
            const routed = this.flows.onStop(s, text, stopMeta).catch((err) => { this.log(`flow error on ${s.id}: ${err.message}`); return null; });
            await Promise.race([routed, new Promise((r) => setTimeout(r, 50))]); // the synchronous part (busy-target guard) has run by then
          } else if (run?.status === 'running') {
            try { relay = await this.flows.onStop(s, text, stopMeta); } catch (err) { this.log(`flow error on ${s.id}: ${err.message}`); }
          }
          await this.collectLinked(s, 'stop');
          const linked = this.deliverable(s).some((it) => it.linkDeliveryId);
          const mark = this.handoffs.mark('hook');
          const pending = this.takeOutbox(s, null, s.outbox, null, mark);
          if (pending) decision = this.handoffs.carry({ decision: 'block', reason: this.withReplyCapability(s, linked, pending) }, s, mark, { continues: true }); // a Stop has no hook context to carry the proof
          else if (!s.muted && (relay?.hold || this.flows.idleHold(this.flows.runOf(s.id), s.id) || this.agents.idleHold(s))) {
            // Held: the partner's answer (or, for a launched one-shot CLI, its next step; for an agent with an open task, its peer's delivery) arrives through this hook.
            this.setStatus(s, 'waiting');
            this.log(`holding ${s.id} until its partner answers`);
            const got = await this.waitForHold(s.id, req, res);
            if (got === undefined) { this.log(`${s.id} dropped its held Stop hook (Esc, hook timeout or a new turn)`); if (s.status === 'waiting') this.setStatus(s, 'idle'); this.endManagedPoll(s); return null; }
            if (got) decision = got; else { this.log(`hold on ${s.id} expired without a message`); if (s.status === 'waiting') this.setStatus(s, 'idle'); }
          }
          if (decision && s.status !== 'ended') this.setStatus(s, 'working');
          else this.endManagedPoll(s);
          this.save();
          return decision || {};
        } finally { this.stopping.delete(s.id); }
      }
      case 'interrupt': {
        this.addMessage(s, { kind: 'event', text: 'turn interrupted' });
        this.endTurn(s, input);
        this.setStatus(s, 'idle');
        this.flushOutbox(s).catch((err) => this.log(`flush ${s.id}: ${err.message}`));
        return {};
      }
      case 'stopfailure': {
        // Claude ended the turn on an API error instead of a Stop (docs/api.md: Hooks).
        this.handoffs.turnEnded(s, hookPid(agent, input));
        this.turnFailed(s, { error: input.error || input.error_type || 'api_error', details: input.error_details || input.error_message || input.message || '', source: 'hook', turnId: input.turn_id || null });
        return {};
      }
      case 'sessionend': {
        s.endedAt = now(); s.endReason = input.reason || 'other'; s.hookEnded = true;
        this.addMessage(s, { kind: 'event', text: `session end (${s.endReason})` });
        this.setStatus(s, 'ended');
        this.releaseHold(s.id, null, { gone: true });
        this.handoffs.ended(s, 'the conversation was closed');
        const run = this.flows.runOf(s.id);
        if (run) this.scheduleCapture(s.id, run.id, [0, 2000]);
        if (run && s.endReason !== 'clear' && s.endReason !== 'resume') this.alert({ level: 'warn', sessionId: s.id, runId: run.id, title: `${s.agent} session in run ${run.id} ended`, detail: `role ${this.flows.roleOf(run, s.id)}; the run cannot continue until it is resumed or rebound`, key: `ended:${s.id}:${run.id}` });
        this.save();
        return {};
      }
      case 'notification': {
        const t = input.notification_type || 'notification';
        this.addMessage(s, { kind: 'event', text: `${t}: ${input.message || ''}` });
        if (['permission_prompt', 'elicitation_dialog'].includes(t)) { // idle_prompt only means "idle for a minute": not an alert
          s.attention = { type: t, message: unsecret(input.message || ''), ts: now() };
          if (t === 'permission_prompt') s.turnPermission = 'permission_prompt';
          this.emit('session', s);
          if (t === 'permission_prompt') this.alert({ level: 'warn', sessionId: s.id, title: `${s.agent} "${s.name || s.project || s.sessionId.slice(0, 8)}" needs a permission`, detail: input.message || '', key: `perm:${s.id}:${s.toolCalls}` });
        }
        return {};
      }
      case 'precompact': case 'postcompact': case 'taskcreated': case 'taskcompleted': {
        this.addMessage(s, { kind: 'event', text: `${ev}${input.agent_type ? ` (${input.agent_type})` : ''}${input.task_subject ? `: ${input.task_subject}` : ''}` });
        return {};
      }
      default:
        this.addMessage(s, { kind: 'event', text: ev });
        return {};
    }
  }

  /**
   * `claude --bg` exits once Claude's background dispatcher took the session; the session itself reports through its
   * hooks. The dispatch is pending until the Claude session it started registers: the one whose id starts with the job
   * id the launcher printed. Only when the launcher exited without printing one does the first new Claude session in
   * that folder count instead. Sessions that existed before the dispatch never count. Past
   * AGENTHUB_BG_START_TIMEOUT_MS (90 s) a pending dispatch is reported as not started.
   */
  watchBackgroundStart({ cwd, pid, logFile }) {
    this.bgDispatches ||= new Set();
    const d = { cwd: realDir(cwd), at: now(), pid, logFile, job: null, exited: false };
    const ms = Number(process.env.AGENTHUB_BG_START_TIMEOUT_MS) || 90_000;
    d.readJob = () => { if (d.job) return; try { d.job = /backgrounded\s*·\s*([0-9a-f]{6,})/i.exec(fs.readFileSync(logFile, 'utf8'))?.[1]?.toLowerCase() || null; } catch { /* no log yet */ } };
    d.cancel = () => { clearTimeout(d.timer); this.bgDispatches.delete(d); };
    // The launcher exited 0: its output is complete, so the job id is known now or never; a session may have registered first.
    d.launcherExited = () => {
      d.exited = true; d.readJob();
      for (const x of Object.values(this.sessions)) if (this.matchBackgroundStart(d, x)) return;
    };
    d.timer = setTimeout(() => {
      d.cancel();
      let tail = ''; try { tail = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-3).join('\n').slice(0, 600); } catch { /* no log */ }
      this.log(`background claude dispatched by pid ${pid} in ${cwd}${d.job ? ` (job ${d.job})` : ''}: no session registered within ${Math.round(ms / 1000)} s`);
      this.alert({ level: 'warn', title: `Background Claude session did not start within ${Math.round(ms / 1000)} s`, detail: `\`claude --bg\` in ${cwd} handed the session to Claude's background dispatcher${d.job ? ` as job ${d.job}` : ''}, but no session ${d.job ? 'with that id' : 'in that folder'} registered through its hooks. ${tail ? `Launcher output: ${tail}` : `See ${logFile}.`} Check \`claude ps\` or its logs.`, key: `spawn-bg-start:${pid}` });
    }, ms);
    d.timer.unref?.();
    this.bgDispatches.add(d);
    return d;
  }

  /** Whether Claude session `s` is the one dispatch `d` started (which then stops waiting). */
  matchBackgroundStart(d, s) {
    if (s.agent !== 'claude' || (s.createdAt || 0) < d.at || this.bgStarted?.has(s.sessionId)) return false;
    d.readJob();
    const byJob = !!d.job && s.sessionId.toLowerCase().startsWith(d.job);
    const byFolder = !d.job && d.exited && !!s.cwd && realDir(s.cwd) === d.cwd; // no id printed: the folder is all there is
    if (!byJob && !byFolder) return false;
    d.cancel();
    (this.bgStarted ||= new Set()).add(s.sessionId);
    if (this.bgStarted.size > 200) this.bgStarted.delete(this.bgStarted.values().next().value);
    this.log(`background claude session ${s.id} started (dispatched by pid ${d.pid}, matched by ${byJob ? 'job id' : 'folder'})`);
    return true;
  }

  /** A Claude session's hook: the background dispatch that started it, if one is pending. */
  noteBackgroundStart(s) {
    if (!this.bgDispatches?.size || s.agent !== 'claude') return;
    for (const d of [...this.bgDispatches]) if (this.matchBackgroundStart(d, s)) return;
  }

  /**
   * Handled hook events by client event id: a retried event gets its first answer. Clients retry within seconds, so
   * entries are kept 2 minutes (at most 5,000, oldest dropped first).
   */
  rememberHookEvent(id, result, digest = null) {
    const t = now();
    this.hookEvents.set(id, { at: t, digest, result: Promise.resolve(result).catch((err) => ({ error: err.message })) });
    if (this.hookEvents.size > 5_000 || t - (this.hookEventsSweptAt || 0) > 30_000) {
      this.hookEventsSweptAt = t;
      for (const [k, v] of this.hookEvents) { if (t - v.at > 2 * 60_000 || this.hookEvents.size > 5_000) this.hookEvents.delete(k); else break; }
    }
  }

  /** A hook client reports events it could not hand over (the hub stayed unreachable through its retries). */
  noteHookDrops(agent, list) {
    if (!Array.isArray(list) || !list.length) return;
    const items = list.slice(0, 200).filter((d) => d && typeof d === 'object');
    if (!items.length) return;
    const d = this.hookDrops ||= { count: 0, byEvent: {}, last: null };
    for (const x of items) {
      d.count += 1; bump(d.byEvent, String(x.event || '?').slice(0, 64));
      const s = this.handoffs.unanswered(`${x.agent}:${x.session}`, x.id); if (s) this.flushSoon(s);
    }
    const last = items[items.length - 1];
    d.last = { agent, event: String(last.event || '?').slice(0, 64), at: Number(last.at) || now(), code: String(last.code || '').slice(0, 40), reportedAt: now() };
    this.log(`${agent} hook client reports ${items.length} hook event(s) it could not deliver (${d.count} since the hub started; last ${d.last.event}: ${d.last.code})`);
    this.alert({ level: 'warn', title: `${d.count} hook event(s) did not reach the hub`, detail: `Hook clients gave up on ${items.length} event(s) after their retries (last: ${agent} ${d.last.event}, ${d.last.code}). Session state may have missed them; a later event of the same session usually corrects it.`, key: `hook-drops:${new Date().toISOString().slice(0, 10)}` });
    this.emit('state', {});
  }

  /** A managed one-shot CLI's turn ended with no continuation (it exits): nothing more comes through its mailbox poller. */
  managedTurnOver(s) { return !!s.turnClosed && s.status !== 'working' && !this.holds.has(s.id) && !this.stopping.has(s.id) && !this.deliverable(s)?.length; } // a held session delivery keeps no poller alive

  endManagedPoll(s) {
    const mb = this.mailboxes.get(s.id);
    if (mb?.managed) mb.resolve({ final: true });
  }

  /**
   * A turn ended (Stop, failure or interrupt): remember what a late callback of it looks like (its turn id, the
   * tools still open), and what the turn left undone for the flow (a tool that never returned, an approval met).
   */
  endTurn(s, input = {}) {
    const open = s.openTools || [];
    s.endedTurnId = input.turn_id || s.turnId || null;
    s.endedTools = open.map((t) => t.id).slice(-32);
    s.lastTurnFacts = { at: now(), unfinishedTools: open.map((t) => t.name).filter(Boolean).slice(-8), permission: s.turnPermission || null };
    s.openTools = [];
    s.turnClosed = true;
  }

  /**
   * A tool callback of a turn that already ended. Tool hooks are async (PostToolUse) and may arrive after the turn's
   * Stop, failure or interrupt, or after the session's end. Once a turn closed, its session's tool callbacks are late
   * until another turn runs: a prompt, a continuation or wake-up the hub handed over (status working), a (re)start,
   * a callback naming another turn id, or a PreToolUse for a new call (it runs before its tool, inside a live turn).
   */
  lateToolEvent(s, input, key) {
    if (key !== 'pretooluse' && key !== 'posttooluse') return false;
    if (s.hookEnded) return true; // after SessionEnd only a new start or prompt revives the session
    if (s.status === 'working') return false;
    const id = typeof input.tool_use_id === 'string' ? input.tool_use_id : null;
    if (id && (s.endedTools || []).includes(id)) return true;
    if (input.turn_id && s.endedTurnId) return input.turn_id === s.endedTurnId;
    if (key === 'pretooluse') return false;
    return !!s.turnClosed;
  }

  /**
   * The provider ended a turn with an error (Claude StopFailure, an API error in a transcript, a role process that
   * failed). An error is never an answer: nothing is routed, the run waits at its step, and the session is idle and
   * needs attention. Reported once per turn.
   */
  turnFailed(s, { error, details = '', source, turnId = null }) {
    const err = preview(unsecret(error) || 'error', 120); // a provider error may quote what the session was handed
    const turnKey = `${s.turns || 0}:${s.handoff?.n || 0}`; // a turn, or its continuation after a handoff
    if (s.lastFailure?.turnKey === turnKey) return false; // reported once (by its hook, its transcript or its process)
    const more = preview(unsecret(details), 500);
    s.lastFailure = { error: err, details: more || null, at: now(), turn: s.turns || 0, turnKey, turnId, source };
    delete s.completionReply;
    this.endTurn(s, { turn_id: turnId });
    this.addMessage(s, { kind: 'event', text: `turn failed: ${err}${more ? ` (${more})` : ''}`, meta: { failure: { error: err, source } } });
    s.attention = { type: 'turn_failed', message: `${err}${more ? `: ${more}` : ''}`, ts: now() };
    if (s.status !== 'ended') this.setStatus(s, 'idle');
    const run = this.flows.runOf(s.id);
    const at = run ? run.expecting?.stepId || run.step : null;
    if (run) { this.flows.history(run, { event: 'turn-failed', role: this.flows.roleOf(run, s.id), sessionId: s.id, step: at, note: `the provider ended the turn with an error (${err}); nothing was routed` }); this.flows.touch(run); }
    this.alert({ level: 'warn', sessionId: s.id, runId: run?.id || null, title: `${s.agent} "${s.name || s.project || s.sessionId.slice(0, 8)}" turn failed: ${err}`, detail: `${more || 'The provider ended the turn with an error.'}${run ? ` Run ${run.id} waits at step "${at}"; nothing was routed. Retry that step once the error clears, or send the session a message.` : ''}`, key: `turn-failed:${s.id}:${s.turns || 0}` });
    this.save(); this.emit('session', s);
    return true;
  }

  /**
   * A hook sent by or about a native child (docs/api.md: Native children). It updates one bounded,
   * metadata-only record under the session it names, adds a lifecycle line to that session's window
   * and keeps the runtime process counted as alive. It never changes the session's transcript, model,
   * folder, status, outbox, held Stop, flow step, launch, agent attempt or enrollment, and its answer
   * carries no context or decision. Duplicates are recognised per child.
   */
  handleChildHook(agent, input, ev, key, child) {
    const s = this.sessions[`${agent}:${input.session_id}`] || this.upsert(agent, { session_id: input.session_id }, { quiet: true });
    const scope = `${s.id}\u0000${child.id || ''}`;
    const dedupKey = hookDedupKey(key, input);
    // Kept only for the duplicate window: children come and go.
    for (const [k, v] of this.recentChildren) if (now() - v.at >= DEDUP_MS) this.recentChildren.delete(k);
    const prev = this.recentChildren.get(scope);
    if (prev && prev.key === dedupKey) {
      s.duplicates = (s.duplicates || 0) + 1;
      s.duplicatesByEvent ||= {};
      bump(s.duplicatesByEvent, key);
      return {};
    }
    this.recentChildren.set(scope, { key: dedupKey, at: now() });
    const known = !!s.children && Object.hasOwn(s.children, child.id || 'unidentified');
    const c = noteChild(s, child, input, now());
    s.lastEventAt = now();
    if (!known) this.log(`${s.id}: native child ${c.id}${c.agentType ? ` (${c.agentType})` : ''} first seen through ${ev}${child.conflict ? '; its transcript names a third thread and is not used' : ''}`);
    if (child.lifecycle) this.addMessage(s, { kind: 'event', text: `${ev}${input.agent_type ? ` (${input.agent_type})` : ''}`, meta: { childId: c.id } });
    this.usage.childSeen(s.id);
    this.save(); this.emit('session', s);
    return {};
  }

  /** A run that has waited a long time for one session probably means that session is stuck or needs a human. */
  checkStalls() {
    this.reconcileAttentionAlerts();
    for (const run of Object.values(this.runs)) {
      const progress = stallActivity(run, this.sessions);
      if (run.status !== 'running' || !run.expecting?.since || now() - progress < HOLD_ALERT_MS) continue;
      const sid = run.expecting.sessionId; const s = this.sessions[sid];
      this.alert({ level: 'warn', sessionId: sid, runId: run.id, title: `Run ${run.id} has no recorded activity for ${Math.round((now() - progress) / 60000)} min from ${s?.agent || ''} "${s?.name || s?.project || sid}" at step "${run.step}"`, detail: `that session is ${s?.status || 'unknown'}${s?.muted ? ' and muted' : ''}; the partner is ${this.holds.has(Object.values(run.bindings).find((x) => x !== sid)) ? 'held' : 'idle'}`, key: `stall:${run.id}:${run.expecting.since}:${progress}` });
    }
  }

  // ------------------------------------------------------------------ registry sync (Claude live sessions)
  /**
   * Codex keeps no live registry, so its threads are discovered from ~/.codex: every unarchived user
   * thread in its thread catalog (any age, with or without a local rollout) and recently modified
   * rollouts. They appear like Claude's registry sessions (idle while recently active, ended when
   * not) and become live the moment one of their hooks fires. A forgotten session is not brought
   * back by discovery (only by its own hooks). Pushing into one works whenever a Codex process still
   * has the thread loaded (ChatGPT app, TUI); otherwise the message waits for its next prompt.
   */
  syncCodexThreads() {
    if (!(CODEX_DISCOVER_DAYS > 0)) return;
    let changed = false; let found = 0;
    let threads = [];
    try { threads = readCodexThreads({ days: CODEX_DISCOVER_DAYS }); } catch (err) { this.log(`codex discovery: ${err.message}`); return; }
    let forgotten = new Set(); try { forgotten = this.db.forgottenSessionIds(); } catch { /* keep discovering */ }
    for (const t of threads) {
      const id = `codex:${t.id}`;
      let s = this.sessions[id];
      if (!s) {
        if (forgotten.has(id) || !t.create) continue;
        s = this.upsert('codex', { session_id: t.id, cwd: t.cwd }, { fromRegistry: true, quiet: true }); // the transcript path is set below, after the catalog's classification
        s.discovered = true; s.createdAt = t.startedAt || t.lastActivityAt; s.startedAt = s.createdAt; s.lastEventAt = t.lastActivityAt;
        if (now() - t.lastActivityAt > STALE_MS) { s.status = 'ended'; s.endedAt = t.lastActivityAt; s.endReason = 'inactive'; }
        this.addMessage(s, { kind: 'event', text: `discovered in ~/.codex (${t.originator || 'unknown origin'}); ${t.file ? 'transcript available' : 'no local transcript'}, no hook event yet` });
        found += 1; changed = true;
      }
      if (t.originator && !s.originator) { s.originator = t.originator; s.cliVersion = t.cliVersion; changed = true; }
      if (t.file && t.file !== s.transcriptPath && (!s.transcriptPath || foreignTranscript('codex', s.sessionId, s.transcriptPath))) { s.transcriptPath = t.file; changed = true; }
      if (!s.cwd && t.cwd) { s.cwd = t.cwd; this.enrich(s); changed = true; }
      // Codex's catalog calls it a user thread: that outranks its rollout header (a fork names its parent; a chat promoted from a
      // spawned thread keeps its thread_spawn header), now and at later header reads, and lifts a sub-agent mark recorded from
      // that header earlier. An app helper (recognised by its prompt) stays one.
      // Follows the catalog's explicit classification; a row that does not say (no thread_source) leaves the last one standing.
      if (t.catalogClass === 'user' && !s.catalogUser) { s.catalogUser = true; changed = true; }
      if (t.catalogClass === 'helper' && s.catalogUser) { delete s.catalogUser; changed = true; }
      if (s.catalogUser && s.helper && !s.appHelper && /sub-agent$/.test(s.helperKind || '')) {
        delete s.helper; delete s.helperKind;
        this.log(`${s.id} is a user thread in the Codex catalog; listed again`);
        changed = true;
      }
      // The last catalog classification stands while no catalog row says otherwise (an unreadable catalog leaves only the header).
      if (t.subagent && !s.catalogUser && this.markHelper(s, t.subagentKind ? `${t.subagentKind} sub-agent` : 'sub-agent', { parent: t.parentThreadId })) changed = true;
      // Archived in Codex: hidden from the lists (record and history kept) unless it is live through its hooks or holds a role;
      // shown again only when a readable catalog says it is not archived (no catalog data: unchanged).
      const hide = t.archived === true ? !(s.hookSeen && s.status !== 'ended') && !this.flows.runOf(s.id) : t.archived === false ? false : !!s.codexArchived;
      if (hide !== !!s.codexArchived) {
        if (hide) s.codexArchived = true; else delete s.codexArchived;
        this.log(`${s.id} ${hide ? 'archived in Codex; hidden from the session lists' : 'no longer archived in Codex'}`);
        changed = true;
      }
      if (t.archived) continue;
      if (t.catalogName && (t.catalogName !== s.catalogName || t.catalogNameAt > (s.catalogNameAt || 0))) { s.catalogName = t.catalogName; s.catalogNameAt = t.catalogNameAt; changed = true; }
      if (this.applyCodexIndexName(s, ...this.codexTitle(s, t.indexName ? { name: t.indexName, updatedAt: t.indexNameAt } : null))) changed = true;
      if (!s.name && t.title && !s.helper) { s.name = t.title; changed = true; } // unsourced: any Codex title replaces it
      // The catalog's model fills in until a hook or the transcript reports one.
      if (t.model && (!s.model || s.modelSource === 'catalog') && t.model !== s.model) { s.model = t.model; s.modelSource = 'catalog'; s.modelObservedAt = now(); changed = true; }
      if (!s.helper && s.transcriptPath && (!s.model || s.modelSeenAt !== t.lastActivityAt)) { s.modelSeenAt = t.lastActivityAt; try { if (this.observeModel(s)) changed = true; } catch { /* unreadable */ } }
      // Activity without hooks (hooks not trusted yet, or an older thread resumed): keep it from going stale.
      if (!s.hookSeen && t.lastActivityAt > (s.lastEventAt || 0)) {
        s.lastEventAt = t.lastActivityAt;
        if (s.status === 'ended' && (s.endReason === 'inactive' || /^stale/.test(s.endReason || '')) && now() - t.lastActivityAt <= STALE_MS) { s.status = 'idle'; s.endedAt = null; s.endReason = null; }
        changed = true;
      }
    }
    if (found) this.log(`discovered ${found} codex thread(s) from ~/.codex (thread catalog, rollouts of the last ${CODEX_DISCOVER_DAYS} days)`);
    if (changed) { this.save(); this.emit('state', {}); }
  }

  syncRegistry() {
    let changed = false;
    const seen = new Set();
    const running = readClaudeRegistry();
    for (const r of running) {
      const id = `claude:${r.sessionId}`; seen.add(id);
      // Open in two processes at once: the one that started or prompted it last speaks for it.
      const proc = this.sessions[id]?.proc;
      if (proc && r.pid !== proc && running.some((x) => x.sessionId === r.sessionId && x.pid === proc)) continue;
      let s = this.sessions[id];
      if (!s) { s = this.upsert('claude', { session_id: r.sessionId, cwd: r.cwd }, { fromRegistry: true }); changed = true; }
      const before = JSON.stringify([s.status, s.name, s.pid, s.registryStatus, s.cwd]);
      // Desktop applies change_directory after Stop, so its new folder can reach the registry
      // without another hook. Don't let an older registry entry undo a newer hook's directory.
      if (typeof r.cwd === 'string' && r.cwd && r.cwd !== s.cwd &&
          (!s.hookSeen || !s.cwd || (Number.isFinite(r.updatedAt) && r.updatedAt >= s.lastEventAt))) {
        s.cwd = r.cwd;
        this.enrich(s);
      }
      // A process can be here before its first hook, or without one. Where the list names its window, that is judged as in a hook.
      const inside = r.pid === s.pid ? r.pid === s.nestedPid : this.startedInside(s, r.hostSessionId, r.pid);
      if (!inside && r.hostSessionId && r.hostSessionId === s.desktop?.hostSessionId) s.appPid = r.pid;
      s.pid = r.pid; s.sock = r.sock;
      if (inside) s.entrypoint = 'cli';
      else { s.entrypoint = r.entrypoint || s.entrypoint; s.hostSessionId = r.hostSessionId || s.hostSessionId; } // the interface seen last; a desktop home needs the session's own hook (noteInterface)
      s.registryStatus = r.status; s.alive = true;
      if (r.name && s.nameSource !== 'user') s.name = r.name;
      if (s.status === 'ended') { s.status = 'idle'; s.endedAt = null; s.endReason = null; }
      // Hooks are authoritative once seen: every turn start fires UserPromptSubmit. The registry only
      // (a) drives sessions without hooks and (b) rescues a session stuck in "working" (e.g. Esc, no Stop).
      // The registry reports "busy" while async hooks (the mailbox poller) run, so it must never flip idle→working.
      if (!s.hookSeen) s.status = r.status === 'busy' ? 'working' : 'idle';
      else if (s.status === 'working' && r.status === 'idle' && now() - s.lastEventAt > 15000 && !this.holds.has(id) && !this.stopping.has(id)) { s.status = 'idle'; this.flushOutbox(s).catch(() => {}); }
      if (before !== JSON.stringify([s.status, s.name, s.pid, s.registryStatus, s.cwd])) changed = true;
    }
    for (const s of Object.values(this.sessions)) {
      // One that came and went between two passes was never listed: its own hook showed the process.
      const gone = s.agent === 'claude' && !seen.has(s.id) && (s.alive || (s.status !== 'ended' && s.procSeen === s.proc && !!s.proc && !alive(s.proc)));
      if (gone) {
        s.alive = false;
        if (s.status !== 'ended') { s.status = 'ended'; s.endedAt = now(); s.endReason = 'process gone'; this.releaseHold(s.id, null); changed = true; }
        this.handoffs.ended(s, 'its process is gone');
      }
    }
    const index = readCodexIndex();
    for (const s of Object.values(this.sessions)) {
      if (s.agent === 'codex' && this.applyCodexIndexName(s, ...this.codexTitle(s, index.get(s.sessionId)))) changed = true;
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
  /** Assignments between sessions for the state view: the open ones and those released in the last 24 hours, without delivery text. */
  collaborations() {
    const since = now() - 24 * 3600_000;
    return this.links.status(null, {}).items.filter((a) => a.state !== 'released' || (a.releasedAt || 0) >= since).map(({ deliveries, ...a }) => a).sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  }

  stateView() {
    const sessions = Object.values(this.sessions).filter((s) => !s.helper && !s.codexArchived).map((s) => this.publicSession(s)).sort((a, b) => (b.lastEventAt || 0) - (a.lastEventAt || 0));
    return {
      hub: { features: { boards: this.boardsEnabled }, usage: this.usage.session('hub'), version: VERSION, startedAt: this.startedAt, home: HOME, archivePending: this.archiveQueue.length, holds: [...this.holds.keys()], mailboxes: [...this.mailboxes.keys()], liveStreams: this.sse.size, hooks: { dropped: this.hookDrops || { count: 0, byEvent: {}, last: null }, retriesAnswered: this.hookRetries || 0 }, hookClient: path.join(HOME, 'hooks', 'hook-client.mjs'), llm: this.llm.status(), mcp: { configured: this.mcp.configured(), fingerprint: this.mcp.credential.fingerprint(), file: this.mcp.credential.file } },
      sessions,
      runs: Object.values(this.runs).map((r) => this.flows.publicRun(r)).sort((a, b) => b.createdAt - a.createdAt),
      agents: this.agents.list().map((a) => this.agents.publicAgent(a)).sort((a, b) => b.createdAt - a.createdAt),
      collaborations: this.collaborations(),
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
const json = async (req, limit) => JSON.parse((await readBody(req, limit)) || '{}');
const HOOK_BODY_LIMIT = 64 * 1024 * 1024; // a hook carries the full tool input/response, which the archive keeps

/**
 * Who is asking: `owner` (the hub token, or any loopback caller when the hub runs without one, as before) or
 * `client` (the MCP bridge's credential, docs/api.md: MCP), which reaches only the role-scoped API and acts for a
 * role through a session handle. The client credential is checked first: a bridge is never an owner by location.
 */
function authKind(req, url) {
  const h = req.headers.authorization || '';
  const bearer = /^Bearer\s+(.+)$/i.test(h) ? h.replace(/^Bearer\s+/i, '').trim() : (url.searchParams.get('token') || '');
  if (bearer && hub.mcp.credential.matches(bearer)) return 'client';
  if (!TOKEN) return 'owner';
  return bearer === TOKEN ? 'owner' : null;
}
const CLIENT_PATHS = /^\/(healthz|api\/mcp\/(connect|agent-enroll|probe|whoami|instructions)|api\/board(\/[\w-]+(\/(rate|claim|retract))?)?|api\/artifacts(\/[\w-]+(\/findings(\/[^/]+)?)?)?|api\/runs\/[\w-]+\/(context|artifacts|review-(files|source|diff)|executions(\/[\w-]+(\/complete)?)?)|api\/agents\/(spawn|peers|deliveries|inbox|me|ag[\w-]*(\/cancel)?|tasks\/[\w-]+\/complete|deliveries\/[\w-]+\/acknowledge)|api\/collab\/(find|inbox|assignments(\/[\w-]+(\/(messages|release))?)?|deliveries\/[\w-]+\/acknowledge))$/; // owner enrollment/list/stop stay separate from hook-proven self-enrollment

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
    if (p === '/healthz') return send(res, 200, { ok: true, version: VERSION, features: { boards: hub.boardsEnabled } });
    const auth = authKind(req, url);
    if (!auth) return send(res, 401, { error: 'unauthorized' });
    if (auth === 'client' && !CLIENT_PATHS.test(p)) return send(res, 403, { error: 'this credential reaches only the role-scoped MCP API', code: 'client_scope' });
    // A session handle names the role acting: required of a client beyond connect/whoami, honoured from an owner too.
    const handleHeader = req.headers['x-agenthub-session'];
    const principal = handleHeader ? hub.mcp.resolve(String(handleHeader)) : null;
    // Session collaboration also takes the proof a session's own hook context carries (X-AgentHub-Proof): its routes name the missing identity themselves.
    if (auth === 'client' && !principal && !p.startsWith('/api/collab/') && !/^\/(healthz|api\/mcp\/(connect|agent-enroll|whoami))$/.test(p)) return send(res, 401, { error: 'a session handle is required (X-AgentHub-Session header): connect first', code: 'handle_required' });
    const ownRun = (runId) => { if (principal && principal.runId !== runId) throw Object.assign(new Error(`this session handle belongs to run ${principal.runId}`), { status: 403, body: { code: 'wrong_run' } }); };
    const hasBody = Number(req.headers['content-length'] || 0) > 0 || !!req.headers['transfer-encoding'];
    if (req.method !== 'GET' && hasBody && !/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'send JSON with Content-Type: application/json' });

    // ---- hooks
    if ((m = p.match(/^\/hook\/(claude|codex)$/)) && req.method === 'POST') {
      const input = await json(req, HOOK_BODY_LIMIT);
      if (!input || typeof input !== 'object' || Array.isArray(input)) return send(res, 400, { error: 'hook input must be a JSON object' });
      const dropped = input.hub_dropped; delete input.hub_dropped;
      // A client retries a transient connection error with the same event id: an event already handled (or still being
      // handled) is answered with that result and never handled twice. The id is bound to the provider, the session and
      // the whole event: the same id with another payload is refused, never answered from the cache.
      const clientEvent = typeof input.hub_event_id === 'string' && /^[\w-]{8,64}$/.test(input.hub_event_id) ? input.hub_event_id : null;
      delete input.hub_event_id;
      const eventId = clientEvent ? `${m[1]}\0${String(input.session_id)}\0${clientEvent}` : null;
      const digest = eventId ? crypto.createHash('sha256').update(canonical(input)).digest('hex') : null;
      const prior = eventId ? hub.hookEvents.get(eventId) : null;
      if (prior && prior.digest !== digest) {
        hub.log(`${m[1]} ${input.hook_event_name || 'hook'} refused: event id ${clientEvent.slice(0, 8)} was already used for another event of that session`);
        return send(res, 409, { error: 'this hook event id was already used for a different event', code: 'event_id_reused' });
      }
      if (!prior && dropped !== undefined) hub.noteHookDrops(m[1], dropped); // reported once per event, not per retry
      if (prior) {
        hub.hookRetries = (hub.hookRetries || 0) + 1;
        const out = await prior.result;
        hub.log(`${m[1]} ${input.hook_event_name || 'hook'} retried (event ${clientEvent.slice(0, 8)}): answered with its first result`);
        if (out === null) return send(res, 200, {}); // its first connection left while held: the hold is gone; never routed twice
        return out?.error ? send(res, 400, out) : send(res, 200, await hub.handoffs.answering(res, out, clientEvent));
      }
      if (clientEvent) hub.handoffs.unanswered(`${m[1]}:${input.session_id}`, clientEvent); // asked again after a restart
      const handled = hub.handleHook(m[1], input, req, res);
      if (eventId) hub.rememberHookEvent(eventId, handled, digest);
      const out = await handled;
      if (out === null) return;
      if (out?.error) { hub.log(`rejected ${m[1]} hook (${input.hook_event_name || 'no event'} from ${String(input.session_id || '?').slice(0, 8)}): ${out.error}`); return send(res, 400, out); }
      return send(res, 200, await hub.handoffs.answering(res, out, clientEvent));
    }

    // ---- mailbox long-poll
    if ((m = p.match(/^\/mailbox\/([^/]+)$/)) && req.method === 'GET') {
      const sid = decodeURIComponent(m[1]); const s = safeId(sid) ? hub.sessions[sid] : null;
      if (!s) return send(res, 404, { error: 'unknown session' });
      // `pid`: the process this listener was started in (hooks/mailbox.mjs). It outlives that process, and one that was
      // replaced. The listener of a new process may be here before its start hook: it asks again. A process the hub
      // cannot see (a container) is not judged.
      const asked = Number(url.searchParams.get('pid'));
      const pid = Number.isSafeInteger(asked) && asked > 1 && (alive(asked) || asked === s.procSeen) ? asked : null;
      const over = hub.listenerOver(s, pid);
      if (over === 'gone') return send(res, 410, { error: 'the process of this listener is gone', final: true });
      if (s.status === 'ended') return send(res, 410, { error: 'session ended' });
      if (over) return send(res, 410, { error: over === 'unheard' ? 'this process has not reported yet' : 'another process has this conversation now' });
      const by = url.searchParams.get('listener'); const listener = /^[\w-]{8,64}$/.test(by || '') ? by : null; // this listener, in all its polls
      hub.handoffs.listenerAgain(s, listener);
      // Only an idle session that is not mid-Stop may be woken by a poll; otherwise the outbox waits for its turn end.
      // Never during a launched session's READY turn: its first instruction goes with that turn's Stop.
      const wakeable = s.status === 'idle' && !hub.stopping.has(sid) && !s.muted && !hub.awaitingReady(s);
      const pending = wakeable ? hub.takeForListener(s, { pid, listener }) : null;
      if (pending) { hub.log(`→ ${sid} via mailbox (a poll picked up the outbox)`); await hub.handoffs.toListener(res, s, pending.mark); return send(res, 200, { text: pending.text }); }
      // A hub-launched one-shot CLI (`claude -p`, managed hooks) exits once a Stop returns without a continuation:
      // its poller ends now instead of keeping the exiting CLI waiting for it.
      const managed = url.searchParams.get('managed') === '1';
      if (managed && hub.managedTurnOver(s)) return send(res, 410, { error: 'turn over; this one-shot CLI exits', final: true });
      const wait = Math.min(Number(url.searchParams.get('wait') || 25000), MAILBOX_MAX_MS);
      const got = await new Promise((resolve) => {
        const entry = { managed, pid, listener, resolve: (v) => { clearTimeout(entry.timer); if (hub.mailboxes.get(sid) === entry) hub.mailboxes.delete(sid); resolve(v); } };
        entry.timer = setTimeout(() => entry.resolve(null), wait);
        req.on('close', () => entry.resolve(undefined));
        const stale = hub.mailboxes.get(sid); if (stale) stale.resolve({ replaced: true });
        hub.mailboxes.set(sid, entry); hub.emit('session', s);
        // The outbox was read before this poll stood for its conversation: what waited only for that proof goes to it now.
        if (wakeable) hub.flushOutbox(s).catch((err) => hub.log(`flush ${s.id}: ${err.message}`));
      });
      hub.emit('session', s);
      if (got === undefined) return;
      if (got?.replaced) return send(res, 409, { error: 'replaced by a newer poller' }); // the old poller exits
      if (got?.gone) return send(res, 410, { error: 'session ended' });
      if (got?.final) return send(res, 410, { error: 'turn over; this one-shot CLI exits', final: true });
      if (!got) { res.writeHead(204); return res.end(); }
      const { mark, ...answer } = got;
      if (mark) await hub.handoffs.toListener(res, s, mark);
      return send(res, 200, answer);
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
      if (req.method === 'GET') return send(res, 200, { ...hub.publicSession(s), messages: s.messages, outbox: s.outbox, archive: { total: hub.db.sessionMessageCount(s.id) }, runDetail: s.runId && hub.runs[s.runId] ? hub.flows.publicRun(hub.runs[s.runId]) : null });
      if (req.method === 'DELETE') {
        // Forget hides the session; its archived messages and cached transcript stay (run history keeps working).
        const run = hub.flows.runOf(s.id); if (run) hub.flows.stop(run.id, 'session forgotten');
        hub.releaseHold(s.id); hub.flush(); hub.db.forgetSession(s.id); delete hub.sessions[s.id];
        if (s.desktop?.hostSessionId && hub.hostIndex.get(s.desktop.hostSessionId)?.sessionId === s.id) hub.hostIndex.delete(s.desktop.hostSessionId); // a forgotten conversation holds no window
        hub.log(`${s.id} forgotten (archive kept)`); hub.emit('state', {});
        return send(res, 200, { ok: true });
      }
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/messages$/)) && req.method === 'GET') {
      const s = sessionById(res, m[1]); if (!s) return;
      return send(res, 200, hub.decorateCodexQueue(hub.db.messages({ sessionId: s.id, before: url.searchParams.get('before'), after: url.searchParams.get('after'), limit: url.searchParams.get('limit') }), s.id));
    }
    if ((m = p.match(/^\/api\/messages\/(\d+)$/)) && req.method === 'GET') {
      const msg = hub.db.message(m[1]);
      if (msg) { const sum = hub.db.summary('message', msg.id); if (sum) msg.summary = sum; hub.decorateCodexQueue([msg], msg.sessionId); }
      return msg ? send(res, 200, msg) : send(res, 404, { error: 'unknown message' });
    }
    if ((m = p.match(/^\/api\/messages\/(\d+)\/summary$/)) && req.method === 'POST') {
      const r = hub.summaries.request(Number(m[1]));
      return r.error ? send(res, r.status, { error: r.error }) : send(res, 200, r);
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/transcript$/)) && req.method === 'GET') {
      const s = sessionById(res, m[1]); if (!s) return;
      // The provider's own file, read as it is: shown like every record, without the session secrets in its tool calls.
      const origin = hub.promptProvenance(s);
      const view = readTranscript(s, { limit: Number(url.searchParams.get('limit') || 300), provenance: origin && ((text, ts) => origin(unsecret(text), ts)) });
      return send(res, 200, { ...view, entries: view.entries.map((e) => (typeof e.text === 'string' ? { ...e, text: unsecret(e.text) } : e)) });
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
      if (!s.muted) { await hub.collectLinked(s, 'unmuted'); flushed = await hub.flushOutbox(s); }
      hub.save(); hub.emit('session', s);
      return send(res, 200, { ok: true, muted: s.muted, flushed });
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/topic$/)) && req.method === 'POST') {
      const s = sessionById(res, m[1]); if (!s) return;
      const body = await json(req);
      if (body.refresh) {
        if (!hub.llm.enabled) return send(res, 409, { error: `llm disabled: ${hub.llm.reason}` });
        s.topicState = null;
        const queued = hub.brain.queueTopic(s, { force: true });
        return send(res, 200, { queued, topic: s.topic || null, topicState: s.topicState || null });
      }
      const label = typeof body.label === 'string' ? body.label.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
      // A new revision: a generation queued or running before this edit is discarded when it lands.
      s.topicRev = (s.topicRev || 0) + 1;
      s.topic = label ? { label, source: 'user', ts: now() } : null; s.topicState = null;
      hub.save(); hub.emit('session', s);
      return send(res, 200, { topic: s.topic });
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/summarize$/)) && req.method === 'POST') {
      const s = sessionById(res, m[1]); if (!s) return;
      if (!hub.llm.enabled) return send(res, 409, { error: `llm disabled: ${hub.llm.reason}` });
      const summary = await hub.brain.summarize(s, { force: true });
      return send(res, 200, { summary });
    }

    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/usage$/)) && req.method === 'GET') {
      const sid = decodeURIComponent(m[1]); const s = hub.sessions[sid];
      if (!s && !hub.usage.rows(sid).length) return send(res, 404, { error: 'unknown session' });
      if (s) { hub.usage.collect(s); hub.usage.collectChildren(s); }
      return send(res, 200, hub.usage.session(sid));
    }
    if ((m = p.match(/^\/api\/sessions\/([^/]+)\/usage\/workers$/)) && req.method === 'GET') {
      const sid = decodeURIComponent(m[1]); const s = hub.sessions[sid];
      if (!s || s.helper) return send(res, 404, { error: 'unknown session' });
      hub.usage.collect(s); hub.usage.collectChildren(s);
      return send(res, 200, hub.usage.workerTree(sid));
    }
    // ---- session comparisons (owner only: the client credential never reaches these paths). Read-only toward sessions.
    if (p === '/api/session-comparisons' || p.startsWith('/api/session-comparisons/')) {
      const r = await hub.sessionComparisons.http(req.method, p, () => json(req));
      if (r) return send(res, r.status, r.body);
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/usage$/)) && req.method === 'GET') {
      const run = hub.flows.run(m[1]); if (!run) return send(res, 404, { error: 'unknown run' });
      for (const sid of Object.values(run.bindings)) if (hub.sessions[sid]) { hub.usage.collect(hub.sessions[sid]); hub.usage.collectChildren(hub.sessions[sid]); }
      return send(res, 200, hub.usage.run(run));
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/comparison\/(choose|retry)$/)) && req.method === 'POST') {
      const run = hub.flows.run(m[1]); if (!run) return send(res, 404, { error: 'unknown run' });
      await hub.flows.comparisons[m[2]](run, await json(req));
      return send(res, 200, hub.flows.publicRun(run));
    }
    // ---- flows / runs
    if (p === '/api/flows' && req.method === 'GET') return send(res, 200, hub.flows.list());
    if ((m = p.match(/^\/api\/flows\/([\w-]+)$/))) {
      if (req.method === 'GET') { const f = hub.flows.get(m[1]); return f ? send(res, 200, f) : send(res, 404, { error: 'unknown flow' }); }
      if (req.method === 'PUT') { const body = await json(req); body.id = m[1]; return send(res, 200, hub.flows.save(body)); }
      if (req.method === 'DELETE') { hub.flows.remove(m[1]); return send(res, 200, { ok: true }); }
    }
    if (p === '/api/runs' && req.method === 'GET') return send(res, 200, Object.values(hub.runs).map((r) => hub.flows.publicRun(r)).sort((a, b) => b.createdAt - a.createdAt));
    if (p === '/api/runs' && req.method === 'POST') { const run = await hub.flows.start(await json(req)); hub.taskSummaries.onStarted(run); hub.runTitles.onStarted(run); return send(res, 200, hub.flows.publicRun(run)); }
    if (p === '/api/launch/providers' && req.method === 'GET') return send(res, 200, launchProviders({ home: os.homedir() }));
    if (p === '/api/launch/models' && req.method === 'GET') {
      // Models sessions here reported, newest first: historical hints, not a list of what the provider offers now.
      const seen = { claude: new Map(), codex: new Map() };
      for (const s of Object.values(hub.sessions)) {
        if (s.helper || !s.model || !s.modelSource || !seen[s.agent]) continue;
        const at = s.modelObservedAt || s.lastEventAt || 0;
        if (at >= (seen[s.agent].get(s.model) || 0)) seen[s.agent].set(s.model, at);
      }
      const list = (m) => [...m].sort((a, b) => b[1] - a[1]).map(([id, at]) => ({ id, lastSeen: at || null }));
      return send(res, 200, await modelCatalog({ home: os.homedir(), claudeBin: which('claude'), codexBin: which('codex'), seen: { claude: list(seen.claude), codex: list(seen.codex) } }));
    }
    if (p === '/api/runs/plan-workspace' && req.method === 'POST') {
      const body = await json(req);
      let flow = hub.flows.get(body.flowId);
      if (flow?.comparison) flow = expandComparison(flow, body.workers);
      if (flow?.collaboration) flow = expandCollaboration(flow, body.workers);
      if (!flow) return send(res, 404, { error: 'unknown flow' });
      const roles = Array.isArray(body.roles) ? body.roles.filter((r) => typeof r === 'string' && Object.hasOwn(flow.roles, r)) : Object.keys(flow.roles);
      return send(res, 200, (await hub.flows.planWorkspace(flow, body.workspace, roles)) || { mode: 'folder', errors: [], trees: [] });
    }
    if (p === '/api/topics/generate' && req.method === 'POST') {
      if (!hub.llm.enabled) return send(res, 409, { error: `llm disabled: ${hub.llm.reason}` });
      const body = await json(req);
      const limit = Math.max(1, Math.min(100, Number(body.limit) || 25));
      const ids = Array.isArray(body.ids) ? new Set(body.ids) : null;
      const open = Object.values(hub.sessions).filter((s) => !s.helper && !s.topic?.label && (!ids || ids.has(s.id)) && (body.retry || s.topicState?.status !== 'error'))
        .sort((a, b) => (b.lastEventAt || 0) - (a.lastEventAt || 0));
      let queued = 0;
      for (const s of open) {
        if (queued >= limit) break;
        if (body.retry && s.topicState?.status !== 'pending') s.topicState = null;
        if (hub.brain.queueTopic(s)) queued += 1;
      }
      return send(res, 200, { queued, remaining: Math.max(0, open.filter((s) => s.topicState?.status !== 'pending').length) });
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)$/)) && req.method === 'GET') { const r = hub.flows.run(m[1]); return r ? send(res, 200, { ...hub.flows.publicRun(r), flow: r.flow, bindingHistory: hub.db.runSessions(r.id), archive: { messages: hub.db.messages({ runId: r.id, limit: 1 }).total } }) : send(res, 404, { error: 'unknown run' }); }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/task-summary$/)) && req.method === 'POST') {
      const body = await json(req);
      const r = hub.taskSummaries.request(m[1], { retry: !!body.retry });
      return r.error ? send(res, r.status || 400, { error: r.error }) : send(res, 200, r);
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/title$/)) && req.method === 'POST') {
      const body = await json(req);
      const r = hub.runTitles.rename(m[1], { title: body.title, rev: body.rev });
      return r.error ? send(res, r.status || 400, { error: r.error, ...(r.title ? { title: r.title } : {}) }) : send(res, 200, r);
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/title\/generate$/)) && req.method === 'POST') {
      const r = hub.runTitles.generate(m[1]);
      return r.error ? send(res, r.status || 400, { error: r.error }) : send(res, 200, r);
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/summaries$/)) && req.method === 'GET') {
      if (!hub.db.runRow(m[1])) return send(res, 404, { error: 'unknown run' });
      return send(res, 200, hub.db.summariesSince(m[1], { since: url.searchParams.get('since'), sinceId: url.searchParams.get('sinceId'), limit: url.searchParams.get('limit') }));
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/transcript\/(\d+)$/)) && req.method === 'GET') {
      const e = hub.db.transcriptEntry(m[2]);
      return e && e.runId === m[1] ? send(res, 200, e) : send(res, 404, { error: 'unknown transcript entry' });
    }
    // ---- the code a review talks about: an excerpt of a file in a role's working tree, and the tree's diff (both stay inside that tree)
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/(code|diff)$/)) && req.method === 'GET') {
      const run = hub.flows.run(m[1]); if (!run) return send(res, 404, { error: 'unknown run' });
      const result = await reviewContext(hub, run, m[2], url.searchParams);
      return send(res, result.status, result.body);
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/(messages|transcript)$/)) && req.method === 'GET') {
      // The run archive survives forgetting its sessions and deleting the run from the list (soft delete).
      const id = m[1]; const row = hub.db.runRow(id);
      if (!row) return send(res, 404, { error: 'unknown run' });
      const q = (k) => url.searchParams.get(k);
      const page = m[2] === 'messages'
        ? hub.decorateCodexQueue(hub.db.messages({ runId: id, before: q('before'), after: q('after'), limit: q('limit'), decorate: (rows) => hub.summaries.decorator(rows) }))
        : hub.db.transcript({ runId: id, before: q('before'), after: q('after'), limit: q('limit'), includeMatched: q('includeMatched') === '1' });
      const sessions = {};
      for (const it of page.items) if (!sessions[it.sessionId]) { const s = hub.sessions[it.sessionId]; sessions[it.sessionId] = s ? { agent: s.agent, name: s.name, status: s.status, forgotten: false } : { agent: it.sessionId.split(':')[0], name: null, status: null, forgotten: true }; }
      return send(res, 200, { ...page, sessions, run: { id, status: row.status, deleted: !!row.deleted_at } });
    }
    // ---- MCP role identity (docs/api.md: MCP)
    if (p === '/api/mcp/whoami' && req.method === 'GET') return send(res, 200, { auth, client: auth === 'client', hub: { version: VERSION }, protocol: MCP_PROTOCOL, operations: hub.mcp.operations, principal: !principal ? null : principal.agentId ? { agentId: principal.agentId, attemptId: principal.attemptId, role: principal.agent.role, sessionId: principal.sessionId } : { runId: principal.runId, role: principal.role, sessionId: principal.sessionId } });
    if (p === '/api/mcp/connect' && req.method === 'POST') { const body = await json(req); const r = hub.mcp.connect({ token: body.token, requestId: body.requestId, capabilities: body.capabilities }); return send(res, 200, { ...r.receipt, replayed: r.replayed }); }
    if (p === '/api/mcp/agent-enroll' && req.method === 'POST') { const body = await json(req); const r = hub.bootstrap.enroll(body); return send(res, 200, { ...r.receipt, replayed: r.replayed }); }
    if (p === '/api/mcp/probe' && req.method === 'POST') {
      const body = await json(req);
      const who = principal || (typeof body.handle === 'string' ? hub.mcp.resolve(body.handle) : null);
      if (!who) return send(res, 401, { error: 'a session handle is required (X-AgentHub-Session header, or handle in the body)', code: 'handle_required' });
      return send(res, 200, await hub.mcp.probe(who, body.payload));
    }
    if (p === '/api/mcp/instructions' && req.method === 'GET') {
      if (!principal) return send(res, 401, { error: 'a session handle is required', code: 'handle_required' });
      const ids = url.searchParams.get('messageIds') || '';
      const number = (key, fallback) => { const v = url.searchParams.get(key); return v === null ? fallback : /^\d+$/.test(v) ? Number(v) : NaN; };
      const messageIds = /^\d+(,\d+)*$/.test(ids) ? ids.split(',').map(Number) : null;
      return send(res, 200, readInstructionPage(hub.db, principal, { messageIds, offset: number('offset', 0), limit: number('limit', 12000) }));
    }
    if (p === '/api/mcp/status' && req.method === 'GET') return send(res, 200, hub.mcp.status());
    // ---- agents: cross-runtime delegation (docs/api.md: Agents). Owner routes refuse the client credential; the tool routes act for an agent handle.
    if (p.startsWith('/api/agents')) {
      const ownerOnly = () => { if (auth === 'client') throw apiFail(403, 'client_scope', 'this credential acts for an agent through its handle; enrolling, listing and stopping agents is the owner\'s'); };
      const agentPrincipal = () => {
        if (!principal) throw apiFail(401, 'handle_required', 'an agent handle is required (X-AgentHub-Session header): connect with your enrollment token first');
        if (!principal.agentId) throw apiFail(403, 'not_agent', 'this handle stands for a flow role, not an agent');
        return principal;
      };
      if (p === '/api/agents' && req.method === 'GET') { ownerOnly(); return send(res, 200, { items: hub.agents.list().map((a) => hub.agents.publicAgent(a)).sort((a, b) => b.createdAt - a.createdAt) }); }
      if (p === '/api/agents/enroll' && req.method === 'POST') { ownerOnly(); const body = await json(req); return send(res, 200, await hub.agents.enroll({ sessionId: body.sessionId })); }
      if (p === '/api/agents/spawn' && req.method === 'POST') { const who = agentPrincipal(); const body = await json(req); return send(res, 200, await hub.agents.spawn(who, body)); }
      if (p === '/api/agents/deliveries' && req.method === 'POST') { const who = agentPrincipal(); const body = await json(req); return send(res, 200, await hub.agents.send(who, body)); }
      if (p === '/api/agents/inbox' && req.method === 'GET') { const who = agentPrincipal(); return send(res, 200, hub.agents.receive(who, { after: url.searchParams.get('after') })); }
      if (p === '/api/agents/peers' && req.method === 'GET') { const who = agentPrincipal(); return send(res, 200, hub.agents.peers(who)); }
      if ((m = p.match(/^\/api\/agents\/([\w-]+)\/cancel$/)) && req.method === 'POST') { const who = agentPrincipal(); const body = await json(req); return send(res, 200, await hub.agents.cancel(who, m[1], body)); }
      if ((m = p.match(/^\/api\/agents\/tasks\/([\w-]+)\/complete$/)) && req.method === 'POST') { const who = agentPrincipal(); const body = await json(req); return send(res, 200, await hub.agents.complete(who, m[1], body)); }
      if ((m = p.match(/^\/api\/agents\/deliveries\/([\w-]+)\/acknowledge$/)) && req.method === 'POST') { const who = agentPrincipal(); const body = await json(req); return send(res, 200, hub.agents.acknowledge(who, m[1], body)); }
      if ((m = p.match(/^\/api\/agents\/([\w-]+)\/stop$/)) && req.method === 'POST') { ownerOnly(); const body = await json(req); return send(res, 200, await hub.agents.stop(m[1], typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : 'stopped by the owner')); }
      if ((m = p.match(/^\/api\/agents\/([\w-]+)\/deliveries$/)) && req.method === 'GET') { ownerOnly(); return send(res, 200, hub.agents.deliveries(m[1])); }
      if ((m = p.match(/^\/api\/agents\/([\w-]+)$/)) && req.method === 'GET') { const who = principal?.agentId ? principal : auth === 'client' ? agentPrincipal() : null; return send(res, 200, hub.agents.status(who, m[1])); }
    }
    // ---- session collaboration (docs/api.md: Session collaboration): two existing conversations work together under a
    // temporary assignment. A caller is a session, named by its handle or by the proof its own hook context carries;
    // the owner without one may list, read and release. Nothing here starts, stops or resumes a process.
    if (p.startsWith('/api/collab/')) {
      const proofHeader = req.headers['x-agenthub-proof'];
      const proof = proofHeader ? String(proofHeader) : null;
      let who;
      const caller = () => {
        if (who === undefined) who = principal || proof ? hub.bootstrap.caller({ principal, proof }) : null;
        if (!who) throw apiFail(401, 'identity_required', 'name the calling session: its session handle (X-AgentHub-Session) or the proof from its AgentHub hook context (X-AgentHub-Proof)');
        return who;
      };
      const callerOrOwner = () => (principal || proof || auth === 'client' ? caller() : null);
      if (p === '/api/collab/find' && req.method === 'POST') { const body = await json(req); return send(res, 200, await hub.discovery.find(callerOrOwner(), body)); }
      if (p === '/api/collab/assignments' && req.method === 'POST') { const c = caller(); const body = await json(req); return send(res, 200, await hub.links.assign(c, body)); }
      if (p === '/api/collab/assignments' && req.method === 'GET') {
        const c = callerOrOwner();
        const q = (k) => url.searchParams.get(k) || undefined;
        if (c && q('sessionId')) throw apiFail(403, 'client_scope', 'listing another session\'s assignments is the owner\'s');
        return send(res, 200, await hub.links.status(c, { assignmentId: q('assignmentId'), state: q('state'), sessionId: q('sessionId') }));
      }
      if (p === '/api/collab/inbox' && req.method === 'GET') { const c = caller(); return send(res, 200, await hub.links.receive(c, { assignmentId: url.searchParams.get('assignmentId') || undefined, after: url.searchParams.get('after') || undefined })); }
      if ((m = p.match(/^\/api\/collab\/assignments\/([\w-]+)$/)) && req.method === 'GET') return send(res, 200, await hub.links.get(callerOrOwner(), m[1]));
      if ((m = p.match(/^\/api\/collab\/assignments\/([\w-]+)\/messages$/)) && req.method === 'POST') { const c = caller(); const body = await json(req); return send(res, 200, await hub.links.send(c, { ...body, assignmentId: m[1] })); }
      if ((m = p.match(/^\/api\/collab\/assignments\/([\w-]+)\/release$/)) && req.method === 'POST') { const c = callerOrOwner(); const body = await json(req); return send(res, 200, await hub.links.release(c, { ...body, assignmentId: m[1] })); }
      if ((m = p.match(/^\/api\/collab\/deliveries\/([\w-]+)\/acknowledge$/)) && req.method === 'POST') { const c = caller(); const body = await json(req); return send(res, 200, await hub.links.acknowledge(c, m[1], body)); }
    }
    // ---- boards (docs/api.md: Boards): the owner without a handle, or any live handle; private scopes need participation. Pull-only: nothing here emits.
    if (p === '/api/board' || p.startsWith('/api/board/')) {
      if (!hub.boardsEnabled) throw apiFail(403, 'boards_disabled', 'Boards are disabled on this hub');
      if (p === '/api/board/checkouts' && req.method === 'GET') { if (auth === 'client') throw apiFail(403, 'client_scope', 'checkout inventory is owner-only'); return send(res, 200, await hub.board.freshness.checkouts()); }
      if ((m = p.match(/^\/api\/board\/([\w-]+)$/)) && req.method === 'DELETE') { if (auth === 'client') throw apiFail(403, 'client_scope', 'deleting board history is owner-only'); return send(res, 200, hub.board.remove(m[1])); }
      if ((m = p.match(/^\/api\/board\/([\w-]+)\/claim$/)) && req.method === 'POST') { const body = await json(req); return send(res, 200, await hub.board.claim(principal, m[1], body)); }
      if ((m = p.match(/^\/api\/board\/([\w-]+)\/rate$/)) && req.method === 'POST') { const body = await json(req); return send(res, 200, await hub.board.rate(principal, m[1], body)); }
      if (p === '/api/board' && req.method === 'POST') { const body = await json(req); return send(res, 200, await hub.board.post(principal, body)); }
      if (p === '/api/board' && req.method === 'GET') return send(res, 200, await hub.board.list(principal, Object.fromEntries(url.searchParams)));
      if ((m = p.match(/^\/api\/board\/([\w-]+)$/)) && req.method === 'GET') return send(res, 200, await hub.board.get(principal, m[1], Object.fromEntries(url.searchParams)));
      if ((m = p.match(/^\/api\/board\/([\w-]+)\/retract$/)) && req.method === 'POST') { const body = await json(req); return send(res, 200, hub.board.retract(principal, m[1], body)); }
    }
    // Git source belongs to the recorded execution; role handles can read only their own run.
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/review-(files|source|diff)$/)) && req.method === 'GET') {
      ownRun(m[1]);
      const run = hub.flows.run(m[1]); if (!run) return send(res, 404, { error: 'unknown run' });
      const result = await gitReviewContext(hub, run, m[2], url.searchParams);
      return send(res, result.status, result.body);
    }
    // ---- the owner's review draft (docs/api.md: Review workspace): read by key, saved with the revision it was based on
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/review-draft$/)) && (req.method === 'GET' || req.method === 'PUT')) {
      const row = hub.db.runRow(m[1]);
      if (!row || row.deleted_at) return send(res, 404, { error: 'unknown run' }); // a deleted run takes no more drafts (its stored ones stay in state.db)
      if (req.method === 'GET') return send(res, 200, hub.reviewDrafts.get(m[1], url.searchParams.get('key')));
      const DRAFT_BODY_MAX = 4 * 1024 * 1024;
      // A body the header already says is too large is refused with a 413 the client can read: the request is drained, not cut (a cut socket reads as a network error, not an answer).
      if (Number(req.headers['content-length'] || 0) > DRAFT_BODY_MAX) { req.resume(); return send(res, 413, { error: `the draft is larger than the hub accepts (${DRAFT_BODY_MAX} bytes of JSON)`, code: 'too_large', limit: DRAFT_BODY_MAX }); }
      let body;
      try { body = await json(req, DRAFT_BODY_MAX); } catch (err) { if (/body too large/.test(err.message)) return send(res, 413, { error: `the draft is larger than the hub accepts (${DRAFT_BODY_MAX} bytes of JSON)`, code: 'too_large', limit: DRAFT_BODY_MAX }); throw err; }
      return send(res, 200, hub.reviewDrafts.save(m[1], body));
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/enroll$/)) && req.method === 'POST') { const body = await json(req); return send(res, 200, hub.flows.publicRun(await hub.flows.reissueEnrollment(m[1], body.role))); }
    // ---- artifact revisions and step executions (docs/api.md: Artifact revision, Step execution)
    if (p === '/api/artifacts' && req.method === 'POST') { const rev = hub.flows.publishArtifact(await json(req), principal); return send(res, 201, { artifact: rev }); }
    if ((m = p.match(/^\/api\/artifacts\/([\w-]+)$/)) && req.method === 'GET') {
      const rev = hub.artifacts.get(m[1], { content: url.searchParams.get('content') !== '0' });
      if (!rev) return send(res, 404, { error: 'unknown artifact', code: 'unknown_artifact' });
      ownRun(rev.runId);
      if (url.searchParams.get('download') === '1') return send(res, 200, JSON.stringify(rev.content, null, 2), { 'content-type': 'application/json', 'content-disposition': `attachment; filename="${rev.kind}-${rev.id}.json"` });
      return send(res, 200, rev);
    }
    if ((m = p.match(/^\/api\/artifacts\/([\w-]+)\/findings$/)) && req.method === 'GET') {
      const meta = hub.artifacts.get(m[1]);
      if (!meta) return send(res, 404, { error: 'unknown artifact', code: 'unknown_artifact' });
      ownRun(meta.runId);
      return send(res, 200, hub.artifacts.findings(m[1], { after: url.searchParams.get('after'), limit: url.searchParams.get('limit') }));
    }
    if ((m = p.match(/^\/api\/artifacts\/([\w-]+)\/findings\/([^/]+)$/)) && req.method === 'GET') {
      const meta = hub.artifacts.get(m[1]);
      if (!meta) return send(res, 404, { error: 'unknown artifact', code: 'unknown_artifact' });
      ownRun(meta.runId);
      const f = hub.artifacts.finding(m[1], decodeURIComponent(m[2]));
      return f ? send(res, 200, f) : send(res, 404, { error: `no item ${decodeURIComponent(m[2])} in ${m[1]}`, code: 'unknown_item' });
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/artifacts$/)) && req.method === 'GET') {
      if (!hub.db.runRow(m[1])) return send(res, 404, { error: 'unknown run' });
      ownRun(m[1]);
      return send(res, 200, { items: hub.artifacts.list(m[1]) });
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/executions$/)) && req.method === 'GET') {
      if (!hub.db.runRow(m[1])) return send(res, 404, { error: 'unknown run' });
      ownRun(m[1]);
      return send(res, 200, { items: hub.db.executions(m[1]) });
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/executions\/([\w-]+)$/)) && req.method === 'GET') {
      if (!hub.db.runRow(m[1])) return send(res, 404, { error: 'unknown run' });
      ownRun(m[1]);
      const xid = m[2] === 'current' ? (hub.runs[m[1]]?.execution?.id || m[2]) : m[2];
      return send(res, 200, hub.flows.execution(m[1], xid));
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/executions\/([\w-]+)\/complete$/)) && req.method === 'POST') {
      if (!hub.runs[m[1]]) return send(res, 404, { error: 'unknown run' });
      return send(res, 200, await hub.flows.completeByApi(m[1], m[2], await json(req), principal));
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/context$/)) && req.method === 'GET') {
      if (!hub.runs[m[1]]) return send(res, 404, { error: 'unknown run' });
      return send(res, 200, hub.flows.runContext(m[1], url.searchParams.get('role'), principal));
    }
    if ((m = p.match(/^\/api\/runs\/([\w-]+)\/(stop|advance|swap|retry-checks|waive-check|message|gate|delete)$/)) && req.method === 'POST') {
      const [, id, action] = m; const body = await json(req);
      if (!hub.runs[id]) return send(res, 404, { error: 'unknown run' });
      if (action === 'stop') return send(res, 200, hub.flows.publicRun(hub.flows.stop(id)));
      if (action === 'advance') return send(res, 200, hub.flows.publicRun(await hub.flows.advance(id, body.stepId)));
      if (action === 'swap') return send(res, 200, hub.flows.publicRun(hub.flows.swap(id, body.a, body.b)));
      if (action === 'retry-checks') return send(res, 200, await hub.flows.retryChecks(id, { step: body.step ?? body.stepId ?? null, checkId: body.checkId ?? null }));
      if (action === 'waive-check') return send(res, 200, hub.flows.waiveCheck(id, { attempt: body.attempt, reason: body.reason }));
      if (action === 'message') return send(res, 200, await hub.flows.message(id, body.role, body.text));
      if (action === 'gate') return send(res, 200, hub.flows.publicRun(await hub.flows.resolveGate(id, body)));
      hub.flows.stop(id, 'deleted'); hub.flush(); hub.db.deleteRun(id); delete hub.runs[id]; hub.emit('state', {}); return send(res, 200, { ok: true });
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
      // Reject unsupported settings before creating a branch and worktree for the launch.
      if (body.agent !== 'claude' && body.agent !== 'codex') return send(res, 400, { error: 'agent must be claude or codex' });
      const model = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null;
      if (model && !/^[\w.:/@[\]-]{1,120}$/.test(model)) return send(res, 400, { error: 'model name has unexpected characters' });
      const effort = body.effort == null || body.effort === '' ? null : checkEffort(body.agent, model, body.effort, { home: os.homedir() });
      let cwd = typeof body.cwd === 'string' ? body.cwd.replace(/^~(?=\/|$)/, os.homedir()) : '';
      if (body.worktree?.root) {
        const root = await knownRoot(body.worktree.root);
        if (!root) return send(res, 400, { error: 'worktree.root must be a repo the hub already watches' });
        const r = await createWorktree(root, { branch: body.worktree.branch, base: body.worktree.base }); cwd = r.path; hub.log(`worktree ${r.created ? 'created' : 'added'} for spawn: ${r.path}`); hub.refreshRepo(root).catch(() => {});
      }
      if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) return send(res, 400, { error: `cwd is not a directory: ${cwd}` });
      if (path.resolve(cwd) === os.homedir() || path.resolve(cwd) === '/') return send(res, 400, { error: 'refusing to start an agent in the home or root directory' });
      // This checkout's hook client first (like launched roles): it forwards AGENTHUB_REQUESTED_MODEL; an older installed copy may not.
      const hookClient = [path.join(ROOT, 'hooks', 'hook-client.mjs'), path.join(HOME, 'hooks', 'hook-client.mjs')].find((f) => fs.existsSync(f)) || null;
      const mailboxScript = hookClient ? path.join(path.dirname(hookClient), 'mailbox.mjs') : null;
      if (body.agent === 'claude' && body.background !== false && !claudeTrusts(cwd)) return send(res, 400, { error: `Claude Code will not start a background session in ${cwd}: that folder's trust prompt was never accepted. Run claude there once and accept it, or pass background:false for a one-shot session.` });
      let info = null; let dispatch = null; let failedEarly = false; let bgExited = false;
      const bg = body.agent === 'claude' && body.background !== false;
      const onExit = ({ code, signal, ms, logFile }) => {
        if (code === 0 && (info?.oneShot || ms > 20_000)) return; // a one-shot that finished, or a long-lived session that ended normally
        // `claude --bg` hands the session to Claude's background dispatcher and exits 0 at once: a handoff, not a failure.
        // Whether the session starts is told by its hooks (watchBackgroundStart).
        if (code === 0 && bg) { bgExited = true; dispatch?.launcherExited(); return; }
        failedEarly = true; dispatch?.cancel();
        let tail = ''; try { tail = fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(-3).join('\n').slice(0, 600); } catch { /* no log */ }
        hub.log(`spawned ${body.agent} (pid ${info?.pid}) exited with ${code ?? signal} after ${(ms / 1000).toFixed(1)} s: ${tail.split('\n')[0] || 'no output'}`);
        hub.alert({ level: 'warn', title: `Spawned ${body.agent} session exited after ${(ms / 1000).toFixed(0)} s (${code ?? signal})`, detail: tail || `no output; see ${logFile}`, key: `spawn-exit:${info?.pid}` });
      };
      info = await spawnSession({ agent: body.agent, cwd, prompt: String(body.prompt), model, effort, background: body.background, logDir: path.join(HOME, 'spawned'), hookClient, mailboxScript: mailboxScript && fs.existsSync(mailboxScript) ? mailboxScript : null, hubUrl: `http://${HOST}:${PORT}`, onExit });
      const r = info;
      if (bg && !failedEarly) { dispatch = hub.watchBackgroundStart({ cwd, pid: r.pid, logFile: r.logFile }); if (bgExited) dispatch.launcherExited(); }
      hub.log(`spawn uses inline hooks: ${r.hooksInline}`);
      hub.log(`spawned ${body.agent} (pid ${r.pid}) in ${cwd}: ${r.command.slice(0, 160)}`);
      return send(res, 200, { ...r, cwd, model, effort });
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
    if (!res.headersSent) send(res, status, { error: status === 400 ? `bad request: ${err.message}` : err.message, ...(err.body && typeof err.body === 'object' ? err.body : {}), ...(err.problems ? { problems: err.problems } : {}), ...(err.code && !err.body ? { code: err.code } : {}) });
    else res.destroy();
  }
});

// A bad request or a lost child process must never take the hub down with every session's state in flight.
process.on('unhandledRejection', (err) => { hub.log(`unhandled rejection: ${err?.stack || err}`); try { hub.flush(); } catch { /* best effort */ } });
process.on('uncaughtException', (err) => { hub.log(`uncaught exception: ${err?.stack || err}`); try { hub.flush(); } catch { /* best effort */ } });

server.listen(PORT, HOST, async () => {
  hub.log(`agenthub ${VERSION} listening on http://${HOST}:${PORT} (state in ${path.join(HOME, 'state.db')})`);
  hub.reportStartup();
  setInterval(() => { hub.usage.tick(); for (const r of Object.values(hub.runs)) if (r.flow.comparison) hub.flows.comparisons.reconcile(r); else if (r.flow.collaboration) hub.flows.collaborations.reconcile(r); else if (r.flow.specialists) hub.flows.specialists.reconcile(r); }, 3000).unref();
  hub.syncCodexThreads(); // first: it records catalog names, which the registry pass then keeps
  setInterval(() => hub.syncCodexThreads(), 30_000).unref();
  hub.syncRegistry();
  setInterval(() => hub.syncRegistry(), 5000).unref();
  hub.observeModels({ limit: 200 }); // sessions known before this start: their models without a new turn
  setInterval(() => hub.observeModels({ limit: 20 }), 5000).unref();
  setInterval(() => hub.captureActiveTranscripts(), 2000).unref();
  setInterval(() => hub.checkStalls(), 60_000).unref();
  setInterval(() => hub.brain.refreshActive().catch((err) => hub.log(`brain: refresh failed: ${err.message}`)), 15_000).unref();
  if (MIGRATION_NOTE) hub.log(MIGRATION_NOTE);
  hub.llm.init().then(() => {
    hub.usage.refreshPrices();
    hub.emit('state', { reason: 'llm' });
    if (hub.llm.enabled) hub.brain.markDirty();
  });
  hub.flows.resumeExecutions().catch((err) => hub.log(`resuming step executions failed: ${err.message}`)); // turns accepted before a restart whose effects did not finish
  hub.mcp.sweep(); setInterval(() => hub.mcp.sweep(), 10 * 60_000).unref(); // expired preflight probes are deleted; nothing else is kept of them
  // Agents (docs/api.md: Agents): attempts that died with the hub, stale reservations, and agents whose pending deliveries have nobody alive to receive them.
  hub.agents.reconcile('startup').catch((err) => hub.log(`agents: startup reconcile failed: ${err.message}`));
  setInterval(() => hub.agents.reconcile('interval').catch((err) => hub.log(`agents: reconcile failed: ${err.message}`)), AGENT_RECONCILE_MS).unref();
  // Session collaboration: pending deliveries are settled against the archive, the outboxes and the Codex receipts before anything is sent again.
  const settleLinks = (reason) => Promise.resolve().then(() => hub.links.reconcile(reason)).catch((err) => hub.log(`session links: reconcile (${reason}) failed: ${err.message}`));
  settleLinks('startup');
  setInterval(() => settleLinks('interval'), AGENT_RECONCILE_MS).unref();
  hub.refreshRepos().catch(() => {});
  setInterval(() => { hub.refreshRepos().catch(() => {}); if (hub.boardsEnabled) hub.board.checkDrift().catch(e => hub.log(`board check: ${e.message}`)); }, REPO_REFRESH_MS).unref();
});

let stopRequested = false;
const stopNow = () => {
  hub.flush();
  if (hub.archiveQueue.length) hub.log(`stopping with ${hub.archiveQueue.length} message(s) that could not be written to the archive: ${hub.archiveError}`);
  hub.db.close(); process.exit(0);
};
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => {
  if (stopRequested || !hub.codexInFlight?.size) return stopNow(); // a second signal does not wait
  stopRequested = true;
  // A `codex queue` command still running: let it answer (at most 1.5 s), so its receipt is settled rather than uncertain.
  hub.log(`stopping: waiting for ${hub.codexInFlight.size} codex queue command(s) to answer`);
  await Promise.race([Promise.allSettled([...hub.codexInFlight]), new Promise((r) => setTimeout(r, 1500))]);
  await new Promise((r) => setImmediate(r)); // their callers restore or record what they delivered
  stopNow();
});
