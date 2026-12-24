/** Hook-proven identity. The installed MCP connection is shared by conversations, so only a secret
 * delivered to this conversation by its hook establishes who is calling. There are two kinds:
 *   ticket  enrolls the session as a coordinator. Used once, and offered only while the session has no handle.
 *   proof   names the session in collaboration calls, and gets a coordinator that lost its handle a new one
 *           for the same agent. Good for many calls. It never enrolls a session.
 * Signing keys, generations and replay receipts live in private SQLite metadata;
 * none are properties of a public session or ordinary archived hub messages. */
import crypto from 'node:crypto';
import { fail, knownCapabilities } from './identity.mjs';
import { newLaunchId } from '../transport/launch.mjs';
import { processStartedAt } from '../transport/adapters.mjs';

export const TICKET_PREFIX = 'agenthub-bootstrap:';
export const PROOF_PREFIX = 'agenthub-proof:';
export const BOOTSTRAP_TTL_MS = 10 * 60_000;
// The ticket rides on every prompt of every eligible session, so it is packed: newline-separated fields instead of
// JSON, the first characters of the generation (enough to tell a replaced one from the current one) and a truncated HMAC.
const TICKET_VERSION = '2';
const GENERATION_CHARS = 12;
const SIGNATURE_CHARS = 22; // 132 bits, base64url
const KEY = 'agent-bootstrap.signing-key';
const stateKey = id => `agent-bootstrap.session:${id}`;
const receiptKey = id => `agent-bootstrap.receipt:${id}`;
// A proof rides on every prompt too. It names its session by the generation alone, which is random and stored, so it is
// half as long as a ticket: that generation (12 characters), when it was issued (base 36), and the truncated HMAC of both.
const PROOF = /^agenthub-proof:(([\w-]{12})([0-9a-z]{1,11}))\.([\w-]{22})$/;
const proofKey = id => `session-proof.session:${id}`; // { generation, pid, startedAt (of that process), ended, fencedAt }
const channelKey = id => `session-proof.channel:${id}`; // { at, credential }: this session's last proven way back
const NEWEST = 'the proof in the newest [agenthub] line of this conversation';
const COLLABORATION_BRIDGE = '0.14.0'; // the first bridge with the agenthub_session_* tools, and whose enroll takes a proof
/** Of what `agenthub mcp install` set up last: did it connect this session's app, and is its bridge from before the collaboration tools? */
const connects = (have, s) => have.clients.some(c => (s.agent === 'codex' ? c === 'codex' : c.startsWith('claude-')));
/** What its user does to give an open conversation the tools as they are installed now. A Claude conversation has a
 * connection of its own and renews it in place. A Codex app holds one for all its threads, and an app that AgentHub was
 * never set up for reads its new entry only when it starts. `where`: "this" conversation, or "that" one for another's eyes. */
const restart = where => `restart the app ${where} conversation runs in`;
const reconnect = (s, where) => (s.agent === 'claude' ? `open /mcp in ${where} conversation when it is idle and choose Reconnect for agenthub` : restart(where));
const reinstall = (s, have, where) => `run "agenthub mcp install --client ${s.agent === 'codex' ? 'codex' : 'claude-code'}", then ${have && connects(have, s) ? reconnect(s, where) : restart(where)}`;
const outdated = have => !!have.bridge && have.bridge.localeCompare(COLLABORATION_BRIDGE, 'en', { numeric: true }) < 0;
const rnd = n => crypto.randomBytes(n).toString('hex');
const pidOf = (s, input) => {
  const pid = Number(input?.hub_env?.[s.agent === 'claude' ? 'CLAUDE_PID' : 'PPID']);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
};

export class AgentBootstrap {
  constructor(hub, { ttlMs = BOOTSTRAP_TTL_MS, clock = Date.now, processStart = processStartedAt } = {}) {
    this.hub = hub; this.ttlMs = ttlMs; this.clock = clock; this.processStart = processStart;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new Error('bootstrap ttlMs must be positive');
    this.db.tx(() => { if (!this.db.getMeta(KEY)) this.db.setMeta(KEY, rnd(32)); });
  }
  get db() { return this.hub.db; }
  persist(s = null) {
    const h = this.hub;
    this.db.persist({ sessions: s ? { ...h.sessions, [s.id]: s } : h.sessions, runs: h.runs, alerts: h.alerts, repos: h.extraRepos, digest: h.digest, msgSeq: h.msgSeq, messageUpdates: h.messageUpdates });
  }
  agent(s) { return s.agentId ? this.hub.agents.agent(s.agentId) : this.hub.agents.list().find(a => a.sessionId === s.id && this.hub.agents.live(a)); }
  hasLiveHandle(s) {
    const a = this.agent(s);
    return a?.role === 'coordinator' && this.hub.agents.live(a)
      && this.db.sessionHandles(s.id).some(h => h.agentId === a.id && h.attemptId === a.attemptId);
  }
  eligible(s) {
    const a = this.agent(s);
    return ['claude', 'codex'].includes(s.agent) && s.hookSeen && !s.helper && !s.appHelper
      && !this.hub.flows.runOf(s.id) && !s.launch && (!a || a.role === 'coordinator');
  }
  /** Called only after stale-attempt fencing and duplicate-hook rejection. */
  observe(s, input) {
    const event = input.hook_event_name.toLowerCase();
    this.observeProof(s, event, input);
    if (event === 'sessionend') { this.closeTickets(s.id, 'session ended'); return; }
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
  closeTickets(sessionId, reason) {
    const previous = this.db.getMeta(stateKey(sessionId));
    if (previous) this.db.setMeta(stateKey(sessionId), { generation: rnd(16), pid: previous.pid, attemptId: previous.attemptId, observedAt: this.clock(), ended: true, reason });
  }
  /** The coordinator role was stopped, failed or reissued by the owner. The conversation itself goes on: its proofs
   * keep naming it, but one issued before this moment no longer gets it a coordinator handle. */
  invalidate(sessionId, reason) {
    if (!sessionId) return;
    this.closeTickets(sessionId, reason);
    const state = this.db.getMeta(proofKey(sessionId));
    if (state) this.db.setMeta(proofKey(sessionId), { ...state, fencedAt: this.clock() });
  }
  sign(body) { return crypto.createHmac('sha256', this.db.getMeta(KEY)).update(body).digest('base64url').slice(0, SIGNATURE_CHARS); }
  /** What a start or a prompt of this session carries: a fresh proof (or why the installed tools take none), and a ticket while one could be used.
   * Null for a session that gets no proof; the hub then adds one to a message that needs an answer (replyCapability). */
  context(s) {
    const proof = this.offersProof(s) ? this.issueProof(s) : null;
    if (!proof) return null;
    const ticket = this.issueTicket(s);
    // The hook's session and the generation must survive a restart together.
    this.persist();
    return [ticket && this.ticketLine(ticket), this.hasOldBridge(s) ? this.upgradeLine(s) : this.proofLine(s, proof)].filter(Boolean).join('\n');
  }
  issueTicket(s) {
    if (!this.eligible(s) || this.hasLiveHandle(s)) return null;
    const state = this.db.getMeta(stateKey(s.id));
    if (!state || state.ended) return null;
    const expiresAt = this.clock() + this.ttlMs;
    const body = Buffer.from([TICKET_VERSION, rnd(8), s.id, state.generation.slice(0, GENERATION_CHARS), state.pid ?? '', expiresAt.toString(36)].join('\n')).toString('base64url');
    return `${TICKET_PREFIX}${body}.${this.sign(body)}`;
  }
  ticketLine(ticket) {
    const life = this.ttlMs >= 60_000 ? `${Math.round(this.ttlMs / 60_000)} min` : `${Math.round(this.ttlMs / 1000)} s`;
    // One short sentence: agenthub_agent_enroll's own description covers the requestId, the handle it returns and expiry.
    return `[agenthub] Only if you need to delegate work to Codex or Claude Code workers: call agenthub_agent_enroll with ticket "${ticket}" (this session only, valid ${life}).`;
  }

  // ------------------------------------------------------------------ the session proof
  provable(s) { return ['claude', 'codex'].includes(s.agent) && s.hookSeen && !s.helper && !s.appHelper; }
  /** A session the hub started for a job (a live worker, a role of an active run) has its own handle and no use for a proof on every prompt. */
  offersProof(s) {
    const a = this.agent(s);
    return !(a?.role === 'worker' && this.hub.agents.live(a)) && !(s.launch && this.hub.flows.runOf(s.id));
  }
  /** A generation is one process on this conversation. A start or a prompt from another process begins a new one and
   * the session's end closes it. Compaction does neither. Tool and Stop hooks change nothing, and neither does the end
   * of another process: a process that was replaced cannot cut off the one that replaced it. */
  observeProof(s, event, input) {
    if (!this.provable(s)) return;
    const previous = this.db.getMeta(proofKey(s.id));
    const pid = pidOf(s, input);
    const moved = !!pid && pid !== previous?.pid;
    if (event === 'sessionend') { if (previous && !(moved && previous.pid)) this.db.setMeta(proofKey(s.id), { ...previous, ended: true }); return; }
    if (event !== 'sessionstart' && event !== 'userpromptsubmit') return;
    if (!previous || previous.ended || moved || (event === 'sessionstart' && input.source !== 'compact')) this.openGeneration(s, pid || previous?.pid);
  }
  openGeneration(s, pid) {
    const state = { ...this.db.getMeta(proofKey(s.id)), generation: crypto.randomBytes(9).toString('base64url'), pid: pid || null, startedAt: pid ? this.processStart(pid) : null, ended: false };
    this.db.tx(() => this.db.setMeta(proofKey(s.id), state));
    return state;
  }
  /** `reopen`: only for a message on its way into the session's own live hook or mailbox, which shows the session is there. */
  issueProof(s, { reopen = false } = {}) {
    if (!this.hub.mcp.configured() || !this.provable(s) || s.status === 'ended') return null;
    let state = this.db.getMeta(proofKey(s.id));
    if ((!state || state.ended) && reopen) state = this.openGeneration(s, s.pid);
    if (!state || state.ended) return null;
    const body = state.generation + this.clock().toString(36);
    return `${PROOF_PREFIX}${body}.${this.sign(PROOF_PREFIX + body)}`;
  }
  proofLine(s, proof) {
    const told = [];
    if (this.hasLiveHandle(s)) {
      told.push(`[agenthub] This session is coordinator ${this.agent(s).id}. If its handle is gone from your context, call agenthub_agent_enroll with proof "${proof}" for a new one with the same workers and messages. The agenthub_session_* tools take the same proof.`);
      // A bridge from before an update has an enroll that takes only a ticket.
      if (this.mayRunOldTools(s) || (this.justStarted(s) && this.replyChannel(s).state !== 'ready')) told.push(`If agenthub_agent_enroll takes no proof or there is no agenthub_session_find, tell the user to ${this.remedy(s)}.`);
    } else {
      told.push(`[agenthub] Only to work with another existing conversation: call the agenthub_session_* tools with proof "${proof}" (this session only; the newest one counts).`);
      if (this.mayRunOldTools(s)) told.push(`If you have no agenthub_session_find tool, tell the user to ${this.remedy(s)}.`);
    }
    const open = this.openAtStart(s);
    if (open) told.push(`It has ${open} open collaboration${open === 1 ? '' : 's'}: agenthub_agent_status lists them, agenthub_agent_receive the messages you have not acknowledged.`);
    return told.join(' ');
  }
  /** Instead of a proof the installed tools cannot use. Tickets, and a handle the conversation still knows, work through them as before. */
  upgradeLine(s) {
    const open = this.openAtStart(s);
    const cannot = this.hasLiveHandle(s)
      ? `This session is coordinator ${this.agent(s).id}. The installed AgentHub tools are too old to replace a lost handle or to work with another existing conversation.`
      : 'The installed AgentHub tools are too old to work with another existing conversation.';
    return `[agenthub] ${cannot} ${open ? `This one has ${open} open collaboration${open === 1 ? '' : 's'}:` : 'Only if you need that,'} tell the user to ${this.remedy(s)}.`;
  }
  /** Whether this conversation can still be on the tools from before the last install: it has not used the current ones,
   * and nothing shows that its process started after them. Asked on every prompt, so that an open chat learns it. */
  mayRunOldTools(s) {
    const have = this.hub.mcp.credential.installed();
    return !!have?.at && connects(have, s) && this.replyChannel(s).state !== 'ready' && !(this.db.getMeta(proofKey(s.id))?.startedAt > have.at);
  }
  remedy(s) { return this.replyChannel(s).state === 'unavailable' ? reinstall(s, this.hub.mcp.credential.installed(), 'this') : reconnect(s, 'this'); }
  /** A start or a compaction: the conversation may not remember what it was told before. */
  justStarted(s) { return s.lastEvent?.toLowerCase() === 'sessionstart'; }
  openAtStart(s) { return this.justStarted(s) ? this.hub.links?.counts(s.id).open || 0 : 0; }
  /** The line that goes with a message handed over: the proof to answer with, and what to do without the tool. The hub
   * leaves it out only where a hook context carries a proof to a session that has used the tools before. */
  replyCapability(s) {
    const proof = this.issueProof(s, { reopen: true });
    if (!proof) return null;
    const missing = this.replyChannel(s).state === 'ready' ? '' : ` If you have no agenthub_session_send tool, tell the user to ${this.remedy(s)}.`;
    return `[agenthub] To answer, pass proof "${proof}" to agenthub_session_send. agenthub_agent_receive and agenthub_agent_acknowledge take it too (this session only; the newest one counts).${missing}`;
  }
  /** Good for ten minutes, and after that for as long as the session has not started a newer turn: a long review keeps
   * the proof it was asked with, and a leftover from an earlier turn does not. */
  verifyProof(proof) {
    const [, body, generation, issued, signature] = PROOF.exec(typeof proof === 'string' ? proof : '') || [];
    if (!body || !crypto.timingSafeEqual(Buffer.from(this.sign(PROOF_PREFIX + body)), Buffer.from(signature))) throw fail(403, 'proof_invalid', `this is not a proof AgentHub issued; copy ${NEWEST} exactly`);
    const issuedAt = parseInt(issued, 36);
    const stateOf = s => this.db.getMeta(proofKey(s.id));
    // Whoever calls is at work right now: looking at the latest activity first finds it in a query or two.
    const s = Object.values(this.hub.sessions).sort((x, y) => (y.lastEventAt || 0) - (x.lastEventAt || 0)).find(x => stateOf(x)?.generation === generation);
    if (s?.status === 'ended') throw fail(410, 'session_ended', 'the conversation this proof belongs to has ended; its next prompt brings a new proof');
    // Only the current generation is on record, so a genuine proof that names no session is from an earlier one.
    if (!s || stateOf(s).ended) throw fail(409, 'proof_stale', `this session was restarted after the proof was issued; use ${NEWEST}`);
    if (this.clock() - issuedAt > this.ttlMs && issuedAt < (s.turnStartedAt || 0)) throw fail(409, 'proof_stale', `this proof belongs to an earlier turn and has expired; use ${NEWEST}`);
    return { s, issuedAt, fencedAt: stateOf(s).fencedAt || 0 };
  }
  /** Who makes a collaboration call: the conversation behind a session handle or a proof (docs/api.md: Session collaboration). */
  caller({ principal = null, proof = null } = {}) {
    if (!principal && !proof) throw fail(401, 'identity_required', `say which conversation is calling: pass ${NEWEST}, or its session handle`);
    const who = principal ? this.hub.mcp.revalidate(principal) : null;
    const proven = proof ? this.verifyProof(proof).s : null;
    if (who && proven && who.sessionId !== proven.id) throw fail(403, 'proof_invalid', 'the proof and the session handle belong to different conversations');
    const sessionId = who?.sessionId || proven.id;
    this.noteChannel(sessionId);
    if (who?.runId) return { sessionId, via: 'handle', runId: who.runId, role: who.role };
    const a = who ? who.agent : this.agent(proven);
    return { sessionId, via: who ? 'handle' : 'proof', ...(a && this.hub.agents.live(a) ? { agentId: a.id, role: a.role } : {}) };
  }
  /** This session reached the hub through a bridge that has the collaboration tools, with the credential installed now. */
  noteChannel(sessionId) {
    const credential = this.hub.mcp.credential.fingerprint();
    if (this.db.getMeta(channelKey(sessionId))?.credential !== credential) this.db.setMeta(channelKey(sessionId), { at: this.clock(), credential });
  }
  /** Whether this session can answer through the tools, and what has to reconnect when it cannot or never has. */
  replyChannel(s) {
    const { credential } = this.hub.mcp;
    const proven = this.db.getMeta(channelKey(s.id));
    if (proven && proven.credential === credential.fingerprint()) return { state: 'ready', note: null };
    const have = credential.installed();
    if (!credential.configured() || (have && (!connects(have, s) || outdated(have)))) return { state: 'unavailable', note: `It cannot answer: ${s.agent === 'codex' ? 'Codex' : 'Claude'} has no AgentHub MCP connection with the collaboration tools. To fix that, ${reinstall(s, have, 'that')}.` };
    if (proven) return { state: 'unverified', note: `The AgentHub MCP connection was reinstalled since it last answered: ${reconnect(s, 'that')}.` };
    return { state: 'unverified', note: `It has not used the AgentHub tools yet. If it does not find them, ${reconnect(s, 'that')}.` };
  }
  /** The installer gave this session's app a bridge that has no use for a proof. Not so once the session has used the
   * collaboration tools, nor for a connection set up by hand: nobody recorded its version. */
  hasOldBridge(s) {
    const have = this.hub.mcp.credential.installed();
    return !!have && connects(have, s) && outdated(have) && this.replyChannel(s).state !== 'ready';
  }

  // ------------------------------------------------------------------ enrollment
  parse(ticket) {
    if (typeof ticket !== 'string' || ticket.length > 4096 || !ticket.startsWith(TICKET_PREFIX)) throw fail(400, 'bootstrap_ticket', 'a hook-provided enrollment ticket is required; ensure this session has the AgentHub hooks installed and submit a new user turn');
    const parts = ticket.slice(TICKET_PREFIX.length).split('.');
    if (parts.length !== 2 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) throw fail(400, 'bootstrap_ticket', 'invalid enrollment ticket');
    const expected = Buffer.from(this.sign(parts[0])); const actual = Buffer.from(parts[1]);
    if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) throw fail(403, 'bootstrap_ticket', 'invalid enrollment ticket');
    const [version, id, sessionId, generation, pid, expires, ...rest] = Buffer.from(parts[0], 'base64url').toString().split('\n');
    const expiresAt = parseInt(expires, 36);
    if (version !== TICKET_VERSION || rest.length || !id || !sessionId || !generation || !/^\d*$/.test(pid ?? 'x') || !Number.isFinite(expiresAt)) throw fail(400, 'bootstrap_ticket', 'invalid enrollment ticket');
    return { id, sessionId, generation, pid: pid ? Number(pid) : null, expiresAt };
  }
  enroll({ ticket, proof, requestId, capabilities, sessionId } = {}) {
    if (sessionId !== undefined) throw fail(400, 'bootstrap_ticket', 'sessionId is not accepted; identity comes only from this session\'s hook ticket or proof');
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128) throw fail(400, 'request_id', 'requestId must be a nonempty string of at most 128 characters, reused on retry');
    if (!this.hub.mcp.configured()) throw fail(400, 'mcp_not_installed', 'install the AgentHub MCP connection before enrolling');
    const proven = proof ? this.verifyProof(proof) : null;
    if (proven && (!ticket || this.hasLiveHandle(proven.s))) return this.reconnect(proven, requestId, capabilities);
    const p = this.parse(ticket);
    const s = this.hub.sessions[p.sessionId];
    const state = this.db.getMeta(stateKey(p.sessionId));
    if (!state || state.ended || !state.generation.startsWith(p.generation) || (state.pid ?? null) !== p.pid) throw fail(409, 'bootstrap_generation', 'this ticket belongs to a session generation that ended or was replaced; use what the newest [agenthub] line of this conversation offers');
    if (!s || s.status === 'ended' || !this.eligible(s)) throw fail(403, 'bootstrap_ineligible', 'only a live ordinary hooked session may enroll itself as a coordinator; workers, helpers and flow roles cannot promote themselves');
    const A = this.hub.agents;
    let a = this.agent(s);
    if (a && !A.live(a)) a = null; // only a later start/user hook can reopen the invalidated generation
    if ((a?.attemptId || null) !== state.attemptId) throw fail(409, 'bootstrap_generation', 'this ticket belongs to a replaced or stopped agent attempt; use the latest hook ticket');
    const previous = this.db.getMeta(receiptKey(p.id));
    if (previous) {
      if (previous.receipt.sessionId !== p.sessionId) throw fail(403, 'bootstrap_ticket', 'invalid enrollment ticket'); // a receipt answers only the session it was issued to
      this.hub.mcp.resolve(previous.receipt.handle); // revocation and attempt fencing outrank replay
      if (previous.requestId !== requestId) throw fail(409, 'already_used', 'this ticket was already used by another enrollment request');
      return { receipt: this.hub.mcp.agentReceipt(previous.receipt, a), replayed: true };
    }
    if (this.clock() > p.expiresAt) throw fail(410, 'bootstrap_expired', 'this enrollment ticket expired; submit a new user turn to obtain a fresh hook ticket');
    // A different unused ticket must not recover an already connected session's
    // bearer handle. Only the original ticket/request receipt can replay it.
    if (this.hasLiveHandle(s)) throw fail(409, 'bootstrap_connected', `this coordinator already has a live handle; reuse it or retry the original enrollment request. If the handle was lost, call again with ${NEWEST} instead of a ticket`);
    const clientCapabilities = knownCapabilities(capabilities);
    let receipt;
    this.db.tx(() => {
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
      const { receipt: _legacyReceipt, ...generation } = state;
      this.db.setMeta(stateKey(s.id), { ...generation, attemptId: a.attemptId });
      this.db.setMeta(receiptKey(p.id), { requestId, receipt });
    });
    return { receipt, replayed: false };
  }

  /** A coordinator that lost its handle gets a new one for the same agent and attempt. Tasks, workers and pending
   * deliveries hang on that record and stay as they are; only this session's own old handle stops working. A proof from
   * before the current attempt, or from before the owner's last word on this enrollment, cannot do it. */
  reconnect({ s, issuedAt, fencedAt }, requestId, capabilities) {
    const A = this.hub.agents, a = this.agent(s);
    if (a?.role !== 'coordinator' || !A.live(a)) throw fail(403, 'not_coordinator', 'this session is not a coordinator, so it has nothing to reconnect to; enroll with the ticket in its newest [agenthub] line');
    if (issuedAt < Math.max(fencedAt, A.current(a)?.registeredAt || 0)) throw fail(409, 'proof_stale', `this proof is older than the coordinator's current enrollment; use the enrollment you were sent, or ${NEWEST} after the next prompt`);
    // The same request again gets the handle it already has, while that handle works.
    const current = this.db.sessionHandles(s.id).find(h => h.agentId === a.id && h.attemptId === a.attemptId);
    const issued = current && this.db.enrollment(current.enrollmentId);
    if (issued?.requestId === requestId && issued.receipt) return { receipt: { ...this.hub.mcp.agentReceipt(issued.receipt, a), ...this.hub.mcp.work(a), reconnected: true }, replayed: true };
    let receipt;
    this.db.tx(() => {
      const next = { ...a, enrollments: (a.enrollments || 0) + 1, history: [...(a.history || [])] }; // rollback cannot mutate the live record
      A.history(next, { event: 'reconnected', note: `${s.id} (session proof)` });
      this.db.revokeAttemptCredentials(a.attemptId, 'replaced when its session reconnected');
      const en = this.hub.mcp.issueAgent(next, { id: a.attemptId }, { generation: next.enrollments });
      receipt = this.hub.mcp.connectAgent(this.db.enrollment(en.id), requestId, knownCapabilities(capabilities), { agent: next }).receipt;
      this.db.onCommit(() => { Object.assign(a, next); A.emit(a); });
    });
    return { receipt: { ...receipt, reconnected: true }, replayed: false };
  }
}
