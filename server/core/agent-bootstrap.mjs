/** Hook-proven coordinator enrollment. The installed MCP connection is shared, so
 * only a ticket delivered to this conversation by its hook establishes identity.
 * Signing keys, generations and replay receipts live in private SQLite metadata;
 * none are properties of a public session or ordinary archived hub messages. */
import crypto from 'node:crypto';
import { fail } from './identity.mjs';
import { newLaunchId } from '../transport/launch.mjs';

export const TICKET_PREFIX = 'agenthub-bootstrap:';
export const BOOTSTRAP_TTL_MS = 10 * 60_000;
const KEY = 'agent-bootstrap.signing-key';
const stateKey = id => `agent-bootstrap.session:${id}`;
const receiptKey = id => `agent-bootstrap.receipt:${id}`;
const rnd = n => crypto.randomBytes(n).toString('hex');
const pidOf = (s, input) => {
  const pid = Number(input?.hub_env?.[s.agent === 'claude' ? 'CLAUDE_PID' : 'PPID']);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
};

export class AgentBootstrap {
  constructor(hub, { ttlMs = BOOTSTRAP_TTL_MS, clock = Date.now } = {}) {
    this.hub = hub; this.ttlMs = ttlMs; this.clock = clock;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('bootstrap ttlMs must be positive');
    this.db.tx(() => { if (!this.db.getMeta(KEY)) this.db.setMeta(KEY, rnd(32)); });
  }
  get db() { return this.hub.db; }
  persist(s = null) {
    const h = this.hub;
    this.db.persist({ sessions: s ? { ...h.sessions, [s.id]: s } : h.sessions, runs: h.runs, alerts: h.alerts, repos: h.extraRepos, digest: h.digest, msgSeq: h.msgSeq, messageUpdates: h.messageUpdates });
  }
  agent(s) { return s.agentId ? this.hub.agents.agent(s.agentId) : this.hub.agents.list().find(a => a.sessionId === s.id && this.hub.agents.live(a)); }
  eligible(s) {
    const a = this.agent(s);
    return ['claude', 'codex'].includes(s.agent) && s.hookSeen && !s.helper && !s.appHelper
      && !this.hub.flows.runOf(s.id) && !s.launch && (!a || a.role === 'coordinator');
  }
  /** Called only after stale-attempt fencing and duplicate-hook rejection. */
  observe(s, input) {
    const event = input.hook_event_name.toLowerCase();
    if (event === 'sessionend') { this.invalidate(s.id, 'session ended'); return; }
    if (!this.eligible(s)) return;
    const previous = this.db.getMeta(stateKey(s.id));
    const freshTurn = event === 'sessionstart' || event === 'userpromptsubmit';
    if ((!previous || previous.ended) && !freshTurn) return;
    const observedPid = pidOf(s, input);
    const a = this.agent(s);
    const attemptId = a && this.hub.agents.live(a) ? a.attemptId : null;
    if (!previous || previous.ended || event === 'sessionstart'
      || (observedPid && observedPid !== previous.pid) || previous.attemptId !== attemptId) {
      this.db.tx(() => this.db.setMeta(stateKey(s.id), { generation: rnd(16), pid: observedPid || previous?.pid || null, attemptId, observedAt: this.clock(), ended: false }));
    }
  }
  invalidate(sessionId, reason) {
    if (!sessionId) return;
    const previous = this.db.getMeta(stateKey(sessionId));
    if (previous) this.db.setMeta(stateKey(sessionId), { generation: rnd(16), pid: previous.pid, attemptId: previous.attemptId, observedAt: this.clock(), ended: true, reason });
  }
  sign(body) { return crypto.createHmac('sha256', this.db.getMeta(KEY)).update(body).digest('base64url'); }
  context(s) {
    if (!this.hub.mcp.configured() || !this.eligible(s) || s.status === 'ended') return null;
    const state = this.db.getMeta(stateKey(s.id));
    if (!state || state.ended) return null;
    const payload = { v: 1, id: rnd(16), sessionId: s.id, runtime: s.agent, generation: state.generation, pid: state.pid, expiresAt: this.clock() + this.ttlMs };
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const ticket = `${TICKET_PREFIX}${body}.${this.sign(body)}`;
    // The hook's session and the generation must survive a restart together.
    this.persist();
    return `[agenthub] If this session needs to delegate work to Codex or Claude Code workers, call agenthub_agent_enroll with ticket "${ticket}" and a requestId of your choice (reuse it on retry). It returns this session's coordinator handle directly; keep it and pass it to subsequent agenthub tools. This ticket expires at ${new Date(payload.expiresAt).toISOString()}. Enrollment is optional and starts no worker. Use only the ticket supplied to this session by its own hook; do not copy or forward it to another agent. If it expires, ask for a new user turn so the hook can supply a fresh ticket.`;
  }
  parse(ticket) {
    if (typeof ticket !== 'string' || ticket.length > 4096 || !ticket.startsWith(TICKET_PREFIX)) throw fail(400, 'bootstrap_ticket', 'a hook-provided enrollment ticket is required; ensure this session has the AgentHub hooks installed and submit a new user turn');
    const parts = ticket.slice(TICKET_PREFIX.length).split('.');
    if (parts.length !== 2 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) throw fail(400, 'bootstrap_ticket', 'invalid enrollment ticket');
    const expected = Buffer.from(this.sign(parts[0])); const actual = Buffer.from(parts[1]);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw fail(403, 'bootstrap_ticket', 'invalid enrollment ticket');
    let p; try { p = JSON.parse(Buffer.from(parts[0], 'base64url').toString()); } catch { throw fail(400, 'bootstrap_ticket', 'invalid enrollment ticket'); }
    if (p?.v !== 1 || typeof p.id !== 'string' || typeof p.sessionId !== 'string' || !Number.isFinite(p.expiresAt)) throw fail(400, 'bootstrap_ticket', 'invalid enrollment ticket');
    return p;
  }
  enroll({ ticket, requestId, capabilities, sessionId } = {}) {
    if (sessionId !== undefined) throw fail(400, 'bootstrap_ticket', 'sessionId is not accepted; identity comes only from this session\'s hook ticket');
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128) throw fail(400, 'request_id', 'requestId must be a nonempty string of at most 128 characters, reused on retry');
    if (!this.hub.mcp.configured()) throw fail(400, 'mcp_not_installed', 'install the AgentHub MCP connection before enrolling');
    const p = this.parse(ticket);
    const s = this.hub.sessions[p.sessionId];
    const state = this.db.getMeta(stateKey(p.sessionId));
    if (!state || state.ended || state.generation !== p.generation || state.pid !== p.pid) throw fail(409, 'bootstrap_generation', 'this ticket belongs to a session generation that ended or was replaced; use the latest hook ticket');
    if (!s || s.agent !== p.runtime || s.status === 'ended' || !this.eligible(s)) throw fail(403, 'bootstrap_ineligible', 'only a live ordinary hooked session may enroll itself as a coordinator; workers, helpers and flow roles cannot promote themselves');
    const A = this.hub.agents;
    let a = this.agent(s);
    if (a && !A.live(a)) a = null; // only a later start/user hook can reopen the invalidated generation
    if ((a?.attemptId || null) !== state.attemptId) throw fail(409, 'bootstrap_generation', 'this ticket belongs to a replaced or stopped agent attempt; use the latest hook ticket');
    const previous = this.db.getMeta(receiptKey(p.id));
    if (previous) {
      this.hub.mcp.resolve(previous.receipt.handle); // revocation and attempt fencing outrank replay
      if (previous.requestId !== requestId) throw fail(409, 'already_used', 'this ticket was already used by another enrollment request');
      return { receipt: previous.receipt, replayed: true };
    }
    if (this.clock() > p.expiresAt) throw fail(410, 'bootstrap_expired', 'this enrollment ticket expired; submit a new user turn to obtain a fresh hook ticket');
    const clientCapabilities = Array.isArray(capabilities) && capabilities.includes('instruction_read') ? ['instruction_read'] : [];
    const supports = candidate => clientCapabilities.every(capability => candidate?.clientCapabilities?.includes(capability));
    let receipt = state.receipt;
    if (receipt && !supports(receipt)) receipt = null;
    if (receipt) { try { this.hub.mcp.resolve(receipt.handle); } catch { receipt = null; } }
    if (!receipt && a) {
      // A coordinator enrolled by its owner, or a fresh hook generation, may
      // already have a current handle. Reconnect without revoking or duplicating it.
      for (const handle of this.db.sessionHandles(s.id)) {
        if (handle.agentId !== a.id || handle.attemptId !== a.attemptId) continue;
        const candidate = this.db.enrollment(handle.enrollmentId)?.receipt;
        if (!candidate?.handle || !supports(candidate)) continue;
        try { this.hub.mcp.resolve(candidate.handle); receipt = this.hub.mcp.agentReceipt(candidate, a); break; } catch { /* stale handle */ }
      }
    }
    const replayed = !!receipt;
    this.db.tx(() => {
      if (!receipt) {
        const at = this.clock();
        if (!a) {
          const id = `ag${rnd(4)}`;
          const attempt = { id: `at${rnd(5)}`, agentId: id, kind: 'external', launchId: newLaunchId(), pid: state.pid, state: 'registered', startedAt: s.startedAt || s.createdAt || at, registeredAt: at, reservedAt: at };
          a = { id, runtime: s.agent, role: 'coordinator', ownerId: 'owner', delegatedBy: null, sessionId: s.id, cwd: s.cwd || '', model: s.model || null, label: `agenthub:coordinator:${id}`, state: 'registered', createdAt: at, endedAt: null, attemptId: attempt.id, history: [], externalObservation: { attemptId: attempt.id, sessionId: s.id, pid: state.pid, at, event: 'enrolled', endedAt: null } };
          A.save(a); this.db.insertAttempt(attempt);
          A.history(a, { event: 'enrolled', note: `${s.id} (self-enrolled through hook ticket)` });
        } else a = { ...a, history: [...(a.history || [])] }; // rollback cannot mutate the live record
        const en = this.hub.mcp.issueAgent(a, { id: a.attemptId }, { generation: (a.enrollments || 0) + 1 });
        a.enrollments = (a.enrollments || 0) + 1;
        receipt = this.hub.mcp.connectAgent(this.db.enrollment(en.id), requestId, clientCapabilities, { agent: a }).receipt;
        A.save(a);
        this.persist({ ...s, agentId: a.id });
        this.db.onCommit(() => { A.agents.set(a.id, a); s.agentId = a.id; A.emit(a); });
      }
      this.db.setMeta(stateKey(s.id), { ...state, attemptId: a.attemptId, receipt });
      this.db.setMeta(receiptKey(p.id), { requestId, receipt });
    });
    return { receipt, replayed };
  }
}
