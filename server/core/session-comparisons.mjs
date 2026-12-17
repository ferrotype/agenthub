/**
 * Read-only comparisons of existing sessions (docs/api.md: Session comparisons).
 *
 * The owner picks 2–6 sessions the hub already knows (Claude or Codex; working, idle, ended, or bound to a run) and
 * confirms, for each, the prompt that started the task and the reply that first handed it back. The report is built
 * from what the hub has already recorded: the message archive, stored usage rows and the session list. It sends
 * nothing, runs no model, binds, launches or enrolls nothing, acknowledges nothing and leaves unread state alone; it
 * reads only `hub.db`, `hub.sessions`, `hub.runs` and `hub.usage`, and writes only its own two tables.
 *
 * This is separate from parallel alternatives (server/flows/comparisons.mjs), which assign work to sessions.
 */
import crypto from 'node:crypto';

export const MIN_SESSIONS = 2;
export const MAX_SESSIONS = 6;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const TITLE_MAX = 120;
const PREVIEW = 240;
const MATCH_CHARS = 4000; // prompts are matched on their first characters
const OUTPUT_MAX = 20_000;
const PROMPTS_MAX = 200;
const REPLIES_MAX = 50;
const DIRECT = 'Direct session usage; subagents excluded';

const fail = (status, message, body) => Object.assign(new Error(message), { status, ...(body ? { body } : {}) });
const squash = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
const norm = (t) => squash(t).toLowerCase();
const preview = (t) => { const s = squash(t); return s.length > PREVIEW ? `${s.slice(0, PREVIEW - 1)}…` : s; };
const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
const shortId = (id) => String(id || '').replace(/^\w+:/, '').slice(0, 8);
/** The same title the Sessions table shows: the session's name, else its project and short id. */
const titleOf = (s, id) => s?.name || `${s?.project || 'Session'} ${shortId(s?.sessionId || id)}`.trim();
const msgId = (v) => (v === null ? null : Number.isSafeInteger(v) && v > 0 ? v : undefined);

export class SessionComparisons {
  constructor(hub) {
    this.hub = hub;
    const q = (sql) => hub.db.db.prepare(sql);
    this.q = {
      list: q('SELECT * FROM session_comparisons ORDER BY updated_at DESC, rowid DESC'),
      get: q('SELECT * FROM session_comparisons WHERE id = ?'),
      members: q('SELECT * FROM session_comparison_members WHERE comparison_id = ? ORDER BY position'),
      insert: q('INSERT INTO session_comparisons (id, title, rev, created_at, updated_at) VALUES (?, ?, 1, ?, ?)'),
      insertMember: q(`INSERT INTO session_comparison_members (comparison_id, position, session_id, agent, selected_title, selected_at)
        VALUES (?, ?, ?, ?, ?, ?)`),
      bump: q('UPDATE session_comparisons SET rev = rev + 1, title = ?, updated_at = ? WHERE id = ? AND rev = ?'),
      setMarks: q(`UPDATE session_comparison_members SET start_message_id = ?, start_ts = ?, start_confirmed_at = ?,
        handoff_message_id = ?, handoff_ts = ?, handoff_confirmed_at = ? WHERE comparison_id = ? AND session_id = ?`),
      deleteMembers: q('DELETE FROM session_comparison_members WHERE comparison_id = ?'),
      delete: q('DELETE FROM session_comparisons WHERE id = ?'),
      // Message IDs reflect insertion. A queued flow assignment can be delivered later.
      sessionRow: q('SELECT id, agent, forgotten_at AS forgottenAt, data FROM sessions WHERE id = ?'),
      // Prompts keep enough text to be matched; a reply only its preview (the handoff's text is read on its own).
      turns: q(`SELECT id, ts, kind, direction, delivered_at, meta,
        substr(text, 1, CASE kind WHEN 'assistant' THEN ${PREVIEW * 2} ELSE ${MATCH_CHARS} END) AS head FROM messages
        WHERE session_id = ? AND (kind IN ('user', 'assistant') OR (kind IN ('partner', 'hub') AND direction = 'in' AND delivered_at IS NOT NULL)) ORDER BY id`),
      message: q('SELECT id, session_id AS sessionId, ts, kind, direction, delivered_at, meta, text, text_chars AS chars FROM messages WHERE id = ?'),
      // Historical deliveries lack an exact boundary. Exclude ambiguous same-millisecond replies.
      beforeDelivery: q("SELECT max(id) AS id FROM messages WHERE session_id = ? AND ts <= ? AND kind IN ('user', 'assistant', 'tool')"),
      tools: q("SELECT count(*) AS n FROM messages WHERE session_id = ? AND kind = 'tool' AND id > ? AND id < ?"),
      bindings: q('SELECT run_id AS runId, role, bound_at AS boundAt, unbound_at AS unboundAt FROM run_sessions WHERE session_id = ? ORDER BY bound_at'),
    };
  }

  // ---------------------------------------------------------------- store
  list() {
    return this.q.list.all().map((c) => {
      const members = this.q.members.all(c.id);
      return {
        id: c.id, title: c.title, rev: c.rev, createdAt: c.created_at, updatedAt: c.updated_at,
        sessions: members.map((m) => { const s = this.session(m.session_id); return { sessionId: m.session_id, agent: m.agent, title: s.title || m.selected_title, available: s.available }; }),
        starts: members.filter((m) => m.start_message_id != null).length,
        handoffs: members.filter((m) => m.handoff_message_id != null).length,
      };
    });
  }

  create(body = {}) {
    const ids = body.sessionIds;
    if (!Array.isArray(ids) || ids.length < MIN_SESSIONS || ids.length > MAX_SESSIONS) throw fail(400, `Choose ${MIN_SESSIONS}–${MAX_SESSIONS} sessions to compare`);
    if (ids.some((id) => typeof id !== 'string' || !ID_RE.test(id))) throw fail(400, 'sessionIds must be session ids');
    if (new Set(ids).size !== ids.length) throw fail(400, 'Each session can appear once in a comparison');
    const found = ids.map((id) => this.session(id));
    const missing = found.filter((s) => s.available === 'missing').map((s) => s.sessionId);
    if (missing.length) throw fail(400, `Unknown session${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`);
    const title = this.cleanTitle(body.title, true) || `${ids.length} sessions compared`;
    const id = crypto.randomBytes(6).toString('hex');
    const at = Date.now();
    this.hub.db.tx(() => {
      this.q.insert.run(id, title, at, at);
      found.forEach((s, i) => this.q.insertMember.run(id, i, s.sessionId, s.agent, s.title, at));
    });
    return this.report(id);
  }

  /**
   * Confirm or clear starts and handoffs, or rename the comparison. `rev` must be the revision the caller read:
   * a stale one is refused (409) so two tabs never overwrite each other unknowingly. For each member listed,
   * `startMessageId` / `handoffMessageId` set a confirmed marker, `null` clears it, and leaving one out keeps it.
   */
  update(id, body = {}) {
    const c = this.row(id);
    if (!Number.isSafeInteger(body.rev)) throw fail(400, 'rev is required: the revision you are changing');
    if (body.rev !== c.rev) throw fail(409, 'This comparison changed since you loaded it; reload and try again', { code: 'stale_revision', rev: c.rev });
    const title = body.title === undefined ? c.title : this.cleanTitle(body.title, false);
    const changes = body.members === undefined ? [] : body.members;
    if (!Array.isArray(changes)) throw fail(400, 'members must be a list');
    const members = new Map(this.q.members.all(id).map((m) => [m.session_id, m]));
    const at = Date.now();
    const next = [];
    for (const change of changes) {
      if (!change || typeof change !== 'object') throw fail(400, 'Each member change must be an object');
      const m = members.get(change.sessionId);
      if (!m) throw fail(400, `${change.sessionId} is not in this comparison`);
      let start = { id: m.start_message_id, ts: m.start_ts, at: m.start_confirmed_at };
      let handoff = { id: m.handoff_message_id, ts: m.handoff_ts, at: m.handoff_confirmed_at };
      if (change.startMessageId !== undefined) {
        const v = msgId(change.startMessageId);
        if (v === undefined) throw fail(400, 'startMessageId must be a message id or null');
        if (v === null) { start = { id: null, ts: null, at: null }; handoff = { id: null, ts: null, at: null }; }
        else if (v !== start.id) {
          const msg = this.message(v, m.session_id, 'user', 'The start must be a prompt this session received');
          start = { id: msg.id, ts: msg.ts, at };
          if (handoff.id != null && handoff.id <= msg.position) handoff = { id: null, ts: null, at: null }; // it no longer follows the start
        }
      }
      if (change.handoffMessageId !== undefined) {
        const v = msgId(change.handoffMessageId);
        if (v === undefined) throw fail(400, 'handoffMessageId must be a message id or null');
        if (v === null) handoff = { id: null, ts: null, at: null };
        else if (v !== handoff.id) {
          if (start.id == null) throw fail(400, `Confirm the start of ${m.session_id} before its handoff`);
          const msg = this.message(v, m.session_id, 'assistant', 'The handoff must be a reply from this session');
          const prompt = this.message(start.id, m.session_id, 'user', 'Choose a recorded start first');
          if (msg.id <= prompt.position) throw fail(400, 'The handoff must come after the start');
          handoff = { id: msg.id, ts: msg.ts, at };
        }
      }
      next.push([start.id, start.ts, start.at, handoff.id, handoff.ts, handoff.at, id, m.session_id]);
    }
    this.hub.db.tx(() => {
      if (this.q.bump.run(title, at, id, c.rev).changes !== 1) throw fail(409, 'This comparison changed since you loaded it; reload and try again', { code: 'stale_revision' });
      for (const args of next) this.q.setMarks.run(...args);
    });
    return this.report(id);
  }

  /** Deletes the comparison's own rows only: its sessions, their messages and usage, and any run stay as they are. */
  remove(id) {
    this.row(id);
    let members = 0;
    this.hub.db.tx(() => { members = this.q.deleteMembers.run(id).changes; this.q.delete.run(id); });
    return { ok: true, id, deleted: { comparisons: 1, members } };
  }

  /** The owner-only HTTP routes (docs/api.md: Session comparisons); null when `p` is not one of them. */
  async http(method, p, readBody) {
    if (p === '/api/session-comparisons') {
      if (method === 'GET') return { status: 200, body: { items: this.list() } };
      if (method === 'POST') return { status: 201, body: this.create(await readBody()) };
      return null;
    }
    const m = p.match(/^\/api\/session-comparisons\/([\w-]+)$/);
    if (!m) return null;
    if (method === 'GET') return { status: 200, body: this.report(m[1]) };
    if (method === 'PUT') return { status: 200, body: this.update(m[1], await readBody()) };
    if (method === 'DELETE') return { status: 200, body: this.remove(m[1]) };
    return null;
  }

  // ---------------------------------------------------------------- report
  report(id) {
    const c = this.row(id);
    const now = Date.now();
    const members = this.q.members.all(id).map((m) => this.gather(m));
    const common = commonPrompt(members);
    const out = members.map((m) => this.finish(m, common, now));
    return {
      id: c.id, title: c.title, rev: c.rev, createdAt: c.created_at, updatedAt: c.updated_at, asOf: now,
      readOnly: 'Comparing reads what the hub already recorded. It sends nothing to these sessions, runs no model, binds or launches nothing, and leaves their unread state alone.',
      commonPrompt: common ? { text: preview(common.text), sessions: common.members.size } : null,
      members: out,
      flags: flags(out),
    };
  }

  // Both the picker and marker validation use the same archived provenance. Never infer a
  // launch handshake from a bare "READY" in a user-authored conversation.
  turn(row, sid) {
    if (!row) return null;
    const meta = parse(row.meta) || {};
    if (meta.launchPrompt || meta.launchReady || meta.queueEcho || meta.lateQueued) return null;
    if (row.kind === 'partner' || row.kind === 'hub') {
      if (row.direction !== 'in' || row.delivered_at == null || meta.type !== 'step') return null;
      const after = msgId(meta.deliveredAfterId) ?? this.q.beforeDelivery.get(sid, row.delivered_at).id;
      // Place the assignment between the last pre-delivery record and the next archive entry.
      return { ...row, kind: 'user', flow: true, ts: row.delivered_at, position: Math.max(row.id, after) + 0.5 };
    }
    if (row.kind === 'user' && sid.startsWith('claude:')) {
      const text = row.head ?? row.text;
      if (/^\s*<task-notification>\s*<summary>Stop hook feedback<\/summary>\s*<\/task-notification>\s*<system-reminder>/.test(text)
        && /Stop hook blocking error from command "Stop":/.test(text)) return null;
    }
    return { ...row, position: row.id };
  }

  /** One member's identity and recorded turns. */
  gather(m) {
    const session = this.session(m.session_id, m);
    const turns = this.q.turns.all(m.session_id).map((row) => this.turn(row, m.session_id)).filter(Boolean).sort((a, b) => a.position - b.position);
    return { m, session, turns, prompts: turns.filter((t) => t.kind === 'user') };
  }

  finish({ m, session, turns, prompts }, common, now) {
    // The start: the confirmed one, else the first prompt matching the common one.
    let start = null;
    if (m.start_message_id != null) {
      const t = turns.find((x) => x.id === m.start_message_id);
      start = { messageId: m.start_message_id, ts: m.start_ts, state: 'confirmed', confirmedAt: m.start_confirmed_at, preview: t ? preview(t.head) : null, recorded: !!t };
    } else if (common) {
      const t = prompts.find((x) => norm(x.head) === common.key);
      if (t) start = { messageId: t.id, ts: t.ts, state: 'suggested', preview: preview(t.head), recorded: true };
    }
    const startTurn = start ? turns.find((x) => x.id === start.messageId) : null;
    const position = startTurn?.position ?? start?.messageId;
    const replies = start ? turns.filter((x) => x.kind === 'assistant' && x.id > position) : [];
    // The first handoff: the confirmed reply, else the first reply after the start (suggested; the window stays open until confirmed).
    let handoff = null;
    if (m.handoff_message_id != null) {
      const msg = this.q.message.get(m.handoff_message_id);
      const ok = msg && msg.sessionId === m.session_id;
      handoff = { messageId: m.handoff_message_id, ts: m.handoff_ts, state: 'confirmed', confirmedAt: m.handoff_confirmed_at, recorded: !!ok, ...output(ok ? msg : null) };
    } else if (start?.state === 'confirmed' && replies[0]) {
      handoff = { messageId: replies[0].id, ts: replies[0].ts, state: 'suggested', recorded: true, ...output(this.q.message.get(replies[0].id)) };
    }
    const confirmed = handoff?.state === 'confirmed';
    const windowEnd = confirmed ? handoff.ts : null;
    // An open window runs to now, or to the session's end when it ended without a confirmed handoff.
    const ended = !confirmed && session.status === 'ended' ? session.endedAt || session.lastEventAt || null : null;
    const window = !start ? { state: 'none', open: true }
      : { state: confirmed ? 'confirmed' : 'in-progress', start: start.ts, end: windowEnd, open: !confirmed, startState: start.state,
        wallMs: Math.max(0, (confirmed ? windowEnd : ended || now) - start.ts), ...(ended ? { endedWithoutHandoff: true } : {}) };
    if (handoff?.state === 'suggested') handoff.wallMs = Math.max(0, handoff.ts - start.ts);
    const endId = confirmed ? handoff.messageId : Infinity;
    const activity = !start ? null : {
      prompts: prompts.filter((x) => x.position >= position && x.position < endId).length,
      replies: replies.filter((x) => x.id <= endId).length,
      toolCalls: this.q.tools.get(m.session_id, position, Number.isFinite(endId) ? endId : Number.MAX_SAFE_INTEGER).n,
      laterPrompts: confirmed ? prompts.filter((x) => x.position > handoff.messageId).length : 0,
    };
    const usage = this.usage(m.session_id, start, windowEnd);
    // The lists to choose from always hold the chosen markers, however far back or along they are.
    const shownPrompts = prompts.slice(-PROMPTS_MAX);
    if (startTurn && !shownPrompts.includes(startTurn)) shownPrompts.unshift(startTurn);
    const shownReplies = replies.slice(0, REPLIES_MAX);
    const handoffTurn = handoff && replies.find((x) => x.id === handoff.messageId);
    if (handoffTurn && !shownReplies.includes(handoffTurn)) shownReplies.push(handoffTurn);
    return {
      sessionId: m.session_id, position: m.position, agent: m.agent, shortId: shortId(m.session_id),
      session: { ...session, selectedTitle: m.selected_title, selectedAt: m.selected_at, renamed: !!(session.title && m.selected_title && session.title !== m.selected_title) },
      prompts: shownPrompts.map((x) => ({ id: x.id, ts: x.ts, preview: preview(x.head), ...(x.flow ? { flow: true } : {}) })),
      promptsTotal: prompts.length,
      replies: shownReplies.map((x) => ({ id: x.id, ts: x.ts, preview: preview(x.head) })),
      start: start ? { ...start, startMatchesCommon: !!common && !!startTurn && norm(startTurn.head) === common.key } : null,
      handoff, window, activity, usage: usage.window, setup: usage.setup,
    };
  }

  /** Stored usage of one session inside [start, end] (end open: up to now) and before the start (setup). */
  usage(sid, start, end) {
    const u = this.hub.usage;
    const scope = { scope: 'direct-session', scopeLabel: DIRECT };
    const exclusions = [];
    const none = (note) => ({ window: { ...scope, coverage: 'unavailable', notes: [note, ...exclusions] }, setup: null });
    if (!start) return none('Choose a start to measure usage.');
    let rows; let life; let excluded;
    try {
      rows = u.rows(sid);
      excluded = (typeof u.reconcile === 'function' ? u.reconcile(sid)?.excluded : null) || new Set();
      life = u.session(sid);
    } catch (err) { return none(`Usage could not be read: ${err.message}`); }
    if (life?.children) {
      scope.workersExcluded = true;
      exclusions.push('See the worker tree for lifetime totals including workers and shared request adjustments.');
    }
    rows = rows.filter((r) => !excluded.has(r.key));
    if (!rows.length) return none('No usage recorded for this session yet (no readable transcript).');
    const placed = rows.filter((r) => Number.isFinite(r.ts));
    const inside = placed.filter((r) => r.ts >= start.ts && (end == null || r.ts <= end));
    const before = placed.filter((r) => r.ts < start.ts);
    const notes = [];
    if (life?.coverage === 'partial') notes.push('Part of this session’s transcript was not counted (inherited history, unreadable lines, or not read to the end), so the figures may be low.');
    if (rows.length > placed.length) notes.push(`${rows.length - placed.length} usage record${rows.length - placed.length === 1 ? ' has' : 's have'} no time and could not be placed in the window.`);
    if (end != null && (life?.updatedAt || 0) < end) notes.push('Usage has not been read up to the handoff yet.');
    const partial = notes.length > 0;
    const t = u.totals(inside);
    // A missing price leaves the tokens complete and the cost a lower bound: said, but not counted as partial coverage.
    if (t.unpricedEvents) notes.push(`No price for ${t.unpricedEvents} record${t.unpricedEvents === 1 ? '' : 's'}${t.unpricedModels?.length ? ` (${t.unpricedModels.join(', ')})` : ''}; the cost shown is a lower bound.`);
    const coverage = end == null ? 'in-progress' : partial ? 'partial' : 'complete';
    if (end == null) notes.unshift('No handoff confirmed yet: these figures run from the start to now.');
    const pick = (x) => ({ input: x.input, cacheRead: x.cacheRead, cacheWrite: x.cacheWrite, output: x.output, reasoning: x.reasoning, total: x.total, events: x.events, estimatedCost: x.estimatedCost, pricedCost: x.pricedCost, unpricedEvents: x.unpricedEvents, models: Object.keys(x.models || {}) });
    return {
      window: { ...pick(t), ...scope, coverage, notes: [...notes, ...exclusions], costLabel: 'Estimated API cost; not your subscription bill', updatedAt: life?.updatedAt || null },
      setup: before.length ? { ...pick(u.totals(before)), scopeLabel: 'Before the start (setup)' } : null,
    };
  }

  // ---------------------------------------------------------------- helpers
  row(id) {
    const c = typeof id === 'string' ? this.q.get.get(id) : null;
    if (!c) throw fail(404, 'unknown comparison');
    return c;
  }

  cleanTitle(v, optional) {
    if (v == null || v === '') { if (optional) return null; throw fail(400, 'title must not be empty'); }
    if (typeof v !== 'string') throw fail(400, 'title must be text');
    const t = squash(v);
    if (!t) { if (optional) return null; throw fail(400, 'title must not be empty'); }
    return t.slice(0, TITLE_MAX);
  }

  message(id, sid, kind, wrong) {
    const msg = this.turn(this.q.message.get(id), sid);
    if (!msg || msg.sessionId !== sid || msg.kind !== kind) throw fail(400, `${wrong} (message ${id})`);
    return msg;
  }

  /** What the hub knows of a session now: live, forgotten (archive kept) or missing. Never the messages or outbox. */
  session(sid, member = null) {
    const live = this.hub.sessions?.[sid];
    const row = live ? null : this.q.sessionRow.get(sid);
    const s = live || (row ? parse(row.data) || {} : null);
    if (!s) return { sessionId: sid, agent: member?.agent || sid.split(':')[0], available: 'missing', title: null };
    const run = live?.runId ? this.hub.runs?.[live.runId] : null;
    const bindings = this.q.bindings.all(sid);
    return {
      sessionId: sid, agent: s.agent || row?.agent || member?.agent, available: live ? 'live' : row?.forgottenAt ? 'forgotten' : 'stored',
      title: titleOf(s, sid), name: s.name || null, project: s.project || null, cwd: s.cwd || null, branch: s.branch || null,
      repoKey: s.mainRoot || s.repoRoot || null, model: s.model || s.requestedModel || null, status: live ? live.status : s.status || null,
      lastEventAt: s.lastEventAt || null, endedAt: s.endedAt || null, origin: s.origin || null,
      run: run ? { id: run.id, flowId: run.flowId, status: run.status } : null,
      runs: bindings.length,
    };
  }
}

/** The handoff's text as recorded (clipped for the report), with its full length. */
function output(msg) {
  if (!msg) return { text: null, chars: 0, clipped: false };
  const text = String(msg.text ?? '');
  return { text: text.length > OUTPUT_MAX ? text.slice(0, OUTPUT_MAX) : text, chars: msg.chars ?? text.length, clipped: text.length > OUTPUT_MAX };
}

/** The prompt most of the sessions received (at least two of them), earliest first on a tie. */
function commonPrompt(members) {
  const seen = new Map();
  members.forEach((x, i) => {
    for (const p of x.prompts) {
      const key = norm(p.head);
      if (!key) continue;
      let e = seen.get(key);
      if (!e) seen.set(key, (e = { key, text: p.head, ts: p.ts, members: new Set() }));
      e.members.add(i); e.ts = Math.min(e.ts, p.ts);
    }
  });
  let best = null;
  for (const e of seen.values()) if (e.members.size >= 2 && (!best || e.members.size > best.members.size || (e.members.size === best.members.size && e.ts < best.ts))) best = e;
  return best;
}

/** What makes the sessions harder to compare, stated before any figure is read as a ranking. */
function flags(members) {
  const out = [];
  const n = members.length;
  const starts = members.filter((x) => x.start?.state === 'confirmed').length;
  const handoffs = members.filter((x) => x.handoff?.state === 'confirmed').length;
  if (starts < n) out.push({ kind: 'unconfirmed', text: `${starts} of ${n} starts confirmed` });
  if (handoffs < n) out.push({ kind: 'in-progress', text: `${handoffs} of ${n} handoffs confirmed; the others are measured up to now, or to the session's end` });
  const prompts = new Set(members.filter((x) => x.start).map((x) => (x.start.startMatchesCommon ? 'common' : `own:${x.sessionId}`)));
  if (prompts.size > 1) out.push({ kind: 'prompt', text: 'The start prompts differ between sessions' });
  const repos = new Set(members.map((x) => x.session.repoKey || x.session.cwd || '?'));
  if (repos.size > 1) out.push({ kind: 'workspace', text: 'The sessions worked in different repositories or folders' });
  for (const x of members) {
    const name = x.session.title || x.sessionId;
    if (x.session.available === 'missing') out.push({ kind: 'missing', text: `${name}: the hub no longer has this session`, sessionId: x.sessionId });
    else if (x.session.available === 'forgotten') out.push({ kind: 'missing', text: `${name} was forgotten; its archived messages are still read`, sessionId: x.sessionId });
    if (x.usage.workersExcluded) out.push({ kind: 'usage', text: `${name} has worker activity excluded from the comparison`, sessionId: x.sessionId });
    if (x.session.run) out.push({ kind: 'run', text: `${name} is in run ${x.session.run.id}; comparing observes it and changes nothing in the run`, sessionId: x.sessionId });
  }
  for (const coverage of ['partial', 'unavailable']) {
    const names = members.filter((x) => x.start && x.usage.coverage === coverage).map((x) => x.session.title || x.sessionId);
    if (names.length) out.push({ kind: 'usage', text: `Usage ${coverage} for ${names.join(', ')}` });
  }
  return out;
}
