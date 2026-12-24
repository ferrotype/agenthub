/**
 * Assignments between two sessions for the standalone UI mock. Nothing is persisted. What the hub publishes about one is
 * made by its own server/core/session-links.mjs and server/core/reach.mjs, so the UI is checked against the fields and
 * the words the hub really sends.
 */
import { describe, titleOf } from '../../server/core/reach.mjs';
import { SessionLinks } from '../../server/core/session-links.mjs';

const DAY = 86400_000;
const PENDING = ['queued', 'submitted'];

/**
 * One assignment as lists and events carry it (no text); `text` adds the exchange. The hub's own code makes it from
 * these rows (`caller`, `target`, `from` and `to` are session ids), so the two cannot drift apart. `reach` is hub.reach.
 */
export function publish(a, deliveries, { sessions, reach, text = false }) {
  const stored = deliveries.map((d, seq) => ({ ...d, seq, fromId: d.from, toId: d.to }));
  const db = { linkDeliveries: () => stored, linkDeliveryMetas: () => stored.map(({ text: _, ...d }) => d), storedSession: () => null };
  const hub = { db, sessions, reach, bootstrap: { replyChannel: () => a.replyChannel } };
  const links = Object.assign(Object.create(SessionLinks.prototype), { hub, uncertain: (d) => !!d.uncertain });
  return links.publicAssignment({ ...a, callerId: a.caller, targetId: a.target }, { detail: text });
}

export function createCollabMock({ sessions, runRefFor, now, ago, emit, emitSession, send, readJson, addSession, addMsg, log }) {
  const rows = new Map(); // assignment id -> { fields, deliveries }
  const releases = new Map(); // requestId -> its receipt

  /** What the hub publishes on every session: app, activity, reach, identity (server/core/reach.mjs) and its assignments. */
  const live = (s) => ({ held: s.held, mailbox: s.mailbox && s.status !== 'ended', run: runRefFor(s.id) });
  const facts = (s) => ({ ...describe(s, live(s)), collab: counts(s.id) });
  const waits = (d) => PENDING.includes(d.state);
  function counts(id) {
    const mine = [...rows.values()].filter(({ a }) => a.caller === id || a.target === id);
    const open = mine.filter(({ a }) => a.state === 'open');
    return { open: open.length, pending: open.flatMap((r) => r.deliveries).filter((d) => d.to === id && waits(d)).length, total: mine.length };
  }
  const view = ({ a, deliveries }, { text = false } = {}) => publish(a, deliveries, { sessions: Object.fromEntries(sessions), reach: (s) => describe(s, s && live(s)), text });
  const all = () => [...rows.values()].sort((x, y) => y.a.createdAt - x.a.createdAt);
  /** As /api/state: open ones, and those released in the last day. */
  const listed = () => all().filter(({ a }) => a.state === 'open' || now() - a.releasedAt < DAY).map((r) => view(r));

  function release(r, requestId, reason) {
    const { a, deliveries } = r;
    const at = now();
    const back = a.state === 'open' ? deliveries.filter((d) => d.state === 'queued' && !d.uncertain) : [];
    for (const d of back) {
      Object.assign(d, { state: 'withdrawn', withdrawnAt: at });
      for (const asked of deliveries) if (asked.answeredBy === d.id) Object.assign(asked, { state: asked.acknowledgedAt ? 'acknowledged' : 'delivered', answeredAt: null, answeredBy: null });
      const s = sessions.get(d.to);
      if (!s) continue;
      s.outbox = s.outbox.filter((it) => it.linkDeliveryId !== d.id);
      const m = s.messages.find((x) => x.id === d.messageId);
      if (m) m.transport = 'withdrawn';
      emitSession(s);
    }
    const away = a.state === 'open' ? deliveries.filter((d) => ['queued', 'submitted'].includes(d.state)) : []; // what it could not take back
    const inCodexQueue = away.filter((d) => d.state === 'submitted' && !d.uncertain).length;
    if (a.state === 'open') Object.assign(a, { state: 'released', releasedAt: at, releasedBy: null, releaseReason: reason || null, updatedAt: at });
    const receipt = { assignmentId: a.id, state: 'released', withdrawn: back.length, withdrawnDeliveries: back.map((d) => ({ id: d.id, kind: d.kind, from: d.from, to: d.to })), inCodexQueue, unconfirmed: away.length - inCodexQueue };
    releases.set(requestId, receipt);
    log(`assignment ${a.id} released by the owner (${back.length} withdrawn)`);
    emit('collab', { assignment: view(r) });
    return { ...receipt, replayed: false };
  }

  async function route(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/api/collab/assignments')) return false;
    if (p === '/api/collab/assignments' && req.method === 'GET') {
      const q = (k) => url.searchParams.get(k);
      const items = all().filter(({ a }) => (!q('assignmentId') || a.id === q('assignmentId')) && (!q('state') || a.state === q('state')) && (!q('sessionId') || [a.caller, a.target].includes(q('sessionId'))));
      send(res, 200, { items: items.map((r) => view(r)) });
      return true;
    }
    const m = p.match(/^\/api\/collab\/assignments\/([^/]+)(\/release)?$/);
    if (!m) return false;
    const r = rows.get(decodeURIComponent(m[1]));
    if (!r) send(res, 404, { error: 'unknown assignment', code: 'unknown_assignment' });
    else if (!m[2] && req.method === 'GET') send(res, 200, view(r, { text: true }));
    else if (m[2] && req.method === 'POST') {
      const { requestId, reason } = await readJson(req);
      if (!requestId) send(res, 400, { error: 'requestId is required', code: 'request_id' });
      else send(res, 200, releases.has(requestId) ? { ...releases.get(requestId), replayed: true } : release(r, String(requestId), reason));
    } else return false;
    return true;
  }

  // ------------------------------------------------------------------ examples
  /** The text as the hub hands it over: its own renderer, so the two cannot drift apart. */
  const rendered = (d, a) => SessionLinks.prototype.render.call({ db: { assignment: () => a } }, { ...d, fromId: d.from, fromTitle: titleOf(sessions.get(d.from)) });
  function assign(fields, list) {
    const a = { state: 'open', role: 'review', task: '', code: null, cwd: null, releasedAt: null, releasedBy: null, releaseReason: null, replyChannel: { state: 'ready', note: null }, ...fields };
    const r = { a, deliveries: [] };
    rows.set(a.id, r);
    for (const { archive = true, ...given } of list) {
      const d = { assignmentId: a.id, replyTo: null, state: 'queued', messageId: null, submittedAt: null, deliveredAt: null, transport: null, acknowledgedAt: null, answeredAt: null, answeredBy: null, withdrawnAt: null, ...given };
      r.deliveries.push(d);
      const to = sessions.get(d.to);
      if (!to || !archive) continue;
      const text = rendered(d, a);
      const m = addMsg(to, d.deliveredAt || d.acceptedAt, 'collab', text, { direction: 'in', transport: d.state === 'withdrawn' ? 'withdrawn' : d.transport, ...(d.deliveredAt ? { deliveredAt: d.deliveredAt } : {}),
        meta: { type: 'collab', assignmentId: a.id, linkDeliveryId: d.id, collabKind: d.kind, fromSessionId: d.from, replyTo: d.replyTo } });
      d.messageId = m.id;
      if (d.state === 'queued') to.outbox.push({ id: m.id, text, transport: d.transport, type: 'collab', linkDeliveryId: d.id });
    }
    a.createdAt = r.deliveries[0].acceptedAt;
    a.updatedAt = Math.max(...r.deliveries.flatMap((d) => [d.acceptedAt, d.submittedAt, d.deliveredAt, d.acknowledgedAt, d.answeredAt, d.withdrawnAt]).filter(Boolean), a.releasedAt || 0);
    return a;
  }

  /**
   * `checkout` (Codex) had its form reviewed by `copy` (Claude Desktop): blocker, follow-up, result. `copy` asked a
   * closed Claude Desktop conversation, `limits` asked `flaky`, which waits for a permission. Two were released:
   * one before its request went out, one more than a day ago, which /api/state no longer lists.
   */
  function seed({ checkout, copy, limits, flaky, audit, coordinator }) {
    const plan = addSession({ id: 'claude:4a5b6c7d-8e9f-4012-a3b4-c5d6e7f80912', name: 'Cart analytics plan', status: 'ended', statusAt: ago(25), cwd: copy.cwd, project: copy.project, repoRoot: copy.repoRoot, branch: 'main', worktree: { path: copy.cwd, isMain: true },
      // Its home is Claude Desktop; the terminal attempt seen last does not change that.
      entrypoint: 'cli', desktop: { entrypoint: 'claude-desktop', hostSessionId: 'local_3f0c71d2', at: ago(140), seenAt: ago(60) }, startedAt: ago(140), endedAt: ago(25), lastEventAt: ago(25), lastEvent: 'SessionEnd' });
    addMsg(plan, 140, 'event', 'session start (startup)');
    addMsg(plan, 139, 'user', 'Plan the analytics events for the cart: names, properties and when each one fires. No code yet.');
    addMsg(plan, 128, 'assistant', 'Plan written: 6 events (`cart_viewed`, `item_added`, `item_removed`, `quantity_changed`, `coupon_applied`, `checkout_started`), each with `cartId`, `currency` and `value`.');
    addMsg(plan, 25, 'event', 'session end (exit)');

    // Released more than a day ago: only GET /api/collab/assignments still has it.
    assign({ id: 'sa0d9c8b7a65', caller: copy.id, target: audit.id, role: 'audit', task: 'List the licences of the storefront dependencies.', cwd: copy.cwd, state: 'released', releasedAt: ago(1560), releasedBy: copy.id }, [
      { id: 'sd0d9c8b7a01', kind: 'request', from: copy.id, to: audit.id, state: 'answered', acceptedAt: ago(1620), submittedAt: ago(1620), deliveredAt: ago(1619), transport: 'codex-queue', acknowledgedAt: ago(1618), answeredAt: ago(1590), answeredBy: 'sd0d9c8b7a02', text: 'List the licences of the storefront dependencies.', archive: false },
      { id: 'sd0d9c8b7a02', kind: 'result', from: audit.id, to: copy.id, replyTo: 'sd0d9c8b7a01', state: 'acknowledged', acceptedAt: ago(1590), deliveredAt: ago(1590), transport: 'mailbox', acknowledgedAt: ago(1589), text: 'All MIT or Apache-2.0, except `geoip-lite` (LGPL-3.0).', archive: false },
    ]);
    assign({ id: 'sa7e6d5c4b3a', caller: coordinator.id, target: audit.id, role: 'audit', task: 'Check whether the undici advisory also affects the storefront.', cwd: audit.cwd, state: 'released', releasedAt: ago(20), releaseReason: 'The storefront does not use undici.' }, [
      { id: 'sd7e6d5c4b01', kind: 'request', from: coordinator.id, to: audit.id, state: 'withdrawn', acceptedAt: ago(45), withdrawnAt: ago(20), transport: 'outbox-next-prompt', text: 'Check whether the undici advisory also affects the storefront.' },
    ]);
    const review = 'Review the copy of the checkout form on `feat/checkout-v2`: labels, errors and the empty state. Say what blocks the merge.';
    assign({ id: 'sa4f2c91d07e', caller: checkout.id, target: copy.id, role: 'review', task: review, code: { repo: copy.repoRoot, branch: 'feat/checkout-v2', base: 'main', commit: '3be1f0a7c2d94e5b8a6f7081c2d3e4f5a6b7c8d9' }, cwd: copy.cwd }, [
      { id: 'sd4f2c91d001', kind: 'request', from: checkout.id, to: copy.id, state: 'answered', acceptedAt: ago(34), deliveredAt: ago(34), transport: 'mailbox', acknowledgedAt: ago(33), answeredAt: ago(16), answeredBy: 'sd4f2c91d004', text: review },
      { id: 'sd4f2c91d002', kind: 'blocker', from: copy.id, to: checkout.id, state: 'acknowledged', acceptedAt: ago(28), submittedAt: ago(28), deliveredAt: ago(27), transport: 'codex-queue', acknowledgedAt: ago(26), text: 'The error under the postcode field says "Invalid input". The style guide asks for what to fix. Which formats does the field accept?' },
      { id: 'sd4f2c91d003', kind: 'follow-up', from: checkout.id, to: copy.id, replyTo: 'sd4f2c91d002', state: 'acknowledged', acceptedAt: ago(26), deliveredAt: ago(22), transport: 'outbox-at-stop', acknowledgedAt: ago(21), text: 'Five digits, or five digits, a dash and four digits. Please propose the text.' },
      { id: 'sd4f2c91d004', kind: 'result', from: copy.id, to: checkout.id, replyTo: 'sd4f2c91d001', state: 'delivered', acceptedAt: ago(16), submittedAt: ago(16), deliveredAt: ago(16), transport: 'codex-queue', text: '**Two changes before the merge**\n\n1. Postcode error: "Enter 5 digits, like 94107, or add 4 more after a dash."\n2. Empty state: "No saved address yet" instead of "No data".\n\nThe labels are fine.' },
    ]);
    Object.assign(copy, { lastEventAt: ago(16) });
    Object.assign(checkout, { lastEventAt: ago(17) });
    assign({ id: 'sab26c5d4e3f', caller: copy.id, target: plan.id, role: 'plan', task: 'Add an event for the new empty-cart button to your plan and send me its name.', cwd: plan.cwd, replyChannel: { state: 'unverified', note: 'It has not used the AgentHub tools yet. If it does not find them, open /mcp in that conversation when it is idle and choose Reconnect for agenthub.' } }, [
      { id: 'sdb26c5d4e01', kind: 'request', from: copy.id, to: plan.id, acceptedAt: ago(13), transport: 'outbox-next-prompt', text: 'Add an event for the new empty-cart button to your plan and send me its name.' },
    ]);
    assign({ id: 'sa91c3e5a7b0', caller: limits.id, target: flaky.id, role: 'question', task: 'Which fixture owns the ledger-db container? The limiter tests need the same one.', cwd: flaky.cwd }, [
      { id: 'sd91c3e5a701', kind: 'request', from: limits.id, to: flaky.id, acceptedAt: ago(2), transport: 'outbox-at-stop', text: 'Which fixture owns the ledger-db container? The limiter tests need the same one.' },
    ]);
  }

  return { facts, listed, route, seed };
}
