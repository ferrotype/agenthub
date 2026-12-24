// For the session-links tests: a database on disk and a stand-in for the hub around it. Its ladder follows hub.deliver
// (held for a flow or a mute, mailbox, Codex queue with its receipt, outbox) with every step under the test's control,
// and a crash loses what the hub had not saved yet. No process, no provider, no live hub.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Db } from '../../server/core/db.mjs';
import { fail } from '../../server/core/identity.mjs';
import { describe } from '../../server/core/reach.mjs';
import { SessionLinks } from '../../server/core/session-links.mjs';

class StandIn {
  constructor(f, sessions) {
    this.f = f; this.db = f.db; this.sessions = sessions;
    this.messageUpdates = new Map(); this.arriving = new Set(); this.mailboxes = new Set(); this.runs = new Map(); // session id -> run id
    this.seq = this.db.db.prepare('SELECT coalesce(max(id), 0) AS n FROM messages').get().n;
    this.calls = []; this.events = []; this.logs = [];
    this.codexQueue = async () => 'queued'; // what `codex queue` reports: queued | uncertain | failed
    this.channel = { state: 'ready', note: null };
    this.bootstrap = { replyChannel: () => this.channel };
    this.discovery = {
      resolveTarget: (caller, { id, name }) => {
        const all = Object.values(this.sessions);
        const found = all.filter((s) => (id ? s.id === id || s.sessionId.startsWith(id) : s.name === name));
        if (!found.length) throw fail(404, 'unknown_session', 'no such session');
        if (found.length > 1) throw fail(409, 'ambiguous_target', 'several match', { candidates: found.map((s) => ({ id: s.id })) });
        if (found[0].id === caller.sessionId) throw fail(400, 'self_target', 'that is you');
        return found[0];
      },
    };
    this.links = new SessionLinks(this);
  }

  log(text) { this.logs.push(text); }
  emit(type, payload) { this.events.push([type, structuredClone(payload)]); }
  save() { /* debounced in the hub: only commit() survives a crash */ }
  commit() { this.f.saved = structuredClone(this.sessions); }
  noteMessage(id, fields) { this.messageUpdates.set(id, { ...this.messageUpdates.get(id), ...fields }); }
  /** What the archive says about a message, written or not. */
  message(id) { return { ...this.db.message(id), ...this.messageUpdates.get(id) }; }

  reach(s) { return describe(s, { mailbox: this.mailboxes.has(s?.id), run: this.runs.has(s?.id) ? { id: this.runs.get(s.id), role: null } : null }); }
  async routeCheck(from, to, { assign = false, cwd = null, code = null } = {}) {
    const s = this.sessions[to];
    if (!s) return { ok: false, status: 404, code: 'unknown_session', reason: `no session ${to}` };
    if (this.beforeRoute) await this.beforeRoute();
    if (!assign) return { ok: true };
    if (this.runs.has(to)) return { ok: false, status: 409, code: 'flow_conflict', reason: 'in a run', runId: this.runs.get(to) };
    if (cwd && !code && cwd !== s.cwd) return { ok: false, status: 409, code: 'folder_mismatch', reason: 'another folder', requested: cwd, reported: s.cwd };
    return { ok: true };
  }

  // ---- the ladder
  /** The conversation is given these messages: the only place where something counts as seen. */
  hand(s, items, transport) {
    for (const it of items) { this.f.seen.push([s.id, it.linkDeliveryId]); this.noteMessage(it.id, { deliveredAt: Date.now(), transport }); }
    for (const it of items) this.links.injected(it.linkDeliveryId, transport);
    return transport;
  }
  async deliver(sessionId, { kind, text, meta, messageId = null }) {
    this.calls.push(meta.linkDeliveryId);
    if (this.failing) throw new Error(this.failing);
    const s = this.sessions[sessionId];
    if (!s) throw new Error(`unknown session ${sessionId}`);
    const id = messageId ?? ++this.seq;
    if (!messageId) { try { this.db.insertMessage({ id, sessionId, kind, text, meta, direction: 'in' }); } catch { /* the hub keeps it in memory and tries again */ } }
    this.links.noteMessage(meta.linkDeliveryId, id);
    const item = { id, text, linkDeliveryId: meta.linkDeliveryId };
    const wait = (transport, told = transport) => { s.outbox.push({ ...item, transport }); this.noteMessage(id, { transport: told }); return told; };
    if (s.muted) return wait('outbox-muted', 'muted');
    if (this.runs.has(sessionId)) return wait('held-flow');
    if (this.arriving.has(sessionId)) return wait('outbox-next-prompt');
    if (this.mailboxes.delete(sessionId)) { s.status = 'working'; return this.hand(s, [item], 'mailbox'); }
    if (s.status === 'working') return wait('outbox-at-stop');
    if (s.agent === 'codex' && s.status !== 'ended' && !(s.codexQueued || []).some((q) => q.state !== 'started')) {
      const receipt = { state: 'submitting', text, items: [{ id, linkDeliveryId: item.linkDeliveryId }] };
      s.codexQueued = [...(s.codexQueued || []), receipt];
      this.commit(); // the hub saves the receipt before Codex can hold the text
      const outcome = await this.codexQueue();
      if (outcome !== 'failed') {
        if (receipt.state === 'submitting') { receipt.state = outcome; this.links.submitted(item.linkDeliveryId, outcome === 'uncertain' ? 'codex-queue-uncertain' : 'codex-queue'); }
        return 'codex-queue';
      }
      s.codexQueued = s.codexQueued.filter((q) => q !== receipt);
      if (!this.links.deliveryPending(item.linkDeliveryId)) return 'settled-before-outbox';
    }
    return wait('outbox-next-prompt');
  }
  take(s, transport) {
    if (s.muted || this.runs.has(s.id)) return [];
    const items = s.outbox.filter((it) => this.links.deliveryPending(it.linkDeliveryId));
    s.outbox = [];
    this.hand(s, items, transport || items[0]?.transport);
    return items.map((it) => it.linkDeliveryId);
  }

  // ---- what a conversation does
  /** A turn starts with `text`. → the deliveries its hook hands over */
  async prompt(id, text = 'next') {
    const s = this.sessions[id]; s.status = 'idle';
    const q = (s.codexQueued || []).find((x) => x.state !== 'started' && x.text === text);
    if (q) { q.state = 'started'; this.hand(s, q.items, 'codex-queue'); }
    this.arriving.add(id); await this.links.wake(id, 'userpromptsubmit'); this.arriving.delete(id);
    const got = this.take(s);
    s.status = 'working';
    return got;
  }
  /** Its turn ends. → the deliveries that continue it */
  stop(id) { const s = this.sessions[id]; const got = this.take(s); s.status = got.length ? 'working' : 'idle'; return got; }
}

export const CALLER = 'codex:caller';
export const TARGET = 'claude:target';
export const as = (sessionId) => ({ sessionId, via: 'proof' });

/** `ids`: the sessions the hub knows. The caller is working (it is the one that calls); everybody else is idle. */
export function linksFixture(t, ids = [CALLER, TARGET]) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-session-links-')));
  const file = path.join(root, 'state.db');
  const f = { root, seen: [], saved: null };
  const open = (sessions) => { f.db = new Db(file); f.hub = new StandIn(f, sessions); f.links = f.hub.links; };
  f.session = (id, extra = {}) => { const [agent, sessionId] = id.split(':'); return { id, agent, sessionId, name: `The ${sessionId}`, project: 'fixture', cwd: root, status: 'idle', muted: false, outbox: [], messages: [], ...extra }; };
  open(Object.fromEntries(ids.map((id) => [id, f.session(id, id === ids[0] ? { status: 'working' } : {})])));
  f.hub.commit();
  /** The hub dies: what it had not saved is gone, the database stays. A submission it was making is in doubt. */
  f.crash = () => {
    f.db.close();
    const sessions = structuredClone(f.saved);
    for (const s of Object.values(sessions)) for (const q of s.codexQueued || []) if (q.state === 'submitting') q.state = 'uncertain';
    open(sessions);
  };
  f.assign = (input = {}, from = CALLER) => f.links.assign(as(from), { target: { id: TARGET }, role: 'review', task: 'Look at the totals.', requestId: 'assign-1', ...input });
  let n = 0;
  f.send = (from, a, input = {}) => f.links.send(as(from), { assignmentId: a.assignmentId, requestId: `send-${++n}`, kind: 'update', text: `Message ${n}.`, ...input });
  f.row = (id) => f.db.linkDelivery(id);
  f.state = (id) => f.links.stateOf(f.row(id));
  f.times = (deliveryId) => f.seen.filter(([, id]) => id === deliveryId).length;
  f.rows = () => ({ assignments: f.db.db.prepare('SELECT count(*) AS n FROM session_assignments').get().n, deliveries: f.db.db.prepare('SELECT count(*) AS n FROM session_deliveries').get().n });
  t.after(() => { f.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return f;
}
