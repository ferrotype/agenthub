// How a message between two sessions gets there exactly once: every way through the hub's ladder, a Codex queue that
// takes, refuses or loses it, a release in the middle, and a crash at each point between the commit and the handoff.
// The hub is the stand-in of session-links.fixture.mjs; session-links-restart.test.mjs runs the real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CALLER, TARGET, as, linksFixture } from './session-links.fixture.mjs';

const CODEX = 'codex:reviewer';
const shown = (f, id) => f.links.publicDelivery(f.row(id));
const waiting = (f, r) => f.links.get(null, r.assignmentId).waiting;

test('a message takes the way that is open, waits when none is, and is handed over once', async (t) => {
  for (const [name, close, transport, key, open] of [
    ['a turn is running', (h) => { h.sessions[TARGET].status = 'working'; }, 'outbox-at-stop', 'busy', async (h) => h.stop(TARGET)],
    ['nothing listens', () => {}, 'outbox-next-prompt', 'turn', (h) => h.prompt(TARGET)],
    ['it is muted', (h) => { h.sessions[TARGET].muted = true; }, 'muted', 'muted', (h) => { h.sessions[TARGET].muted = false; return h.prompt(TARGET); }],
    ['it is closed', (h) => { h.sessions[TARGET].status = 'ended'; }, 'outbox-next-prompt', 'reopen', (h) => h.prompt(TARGET)],
  ]) await t.test(name, async (t) => {
    const f = linksFixture(t);
    close(f.hub);
    const r = await f.assign();
    assert.deepEqual([r.state, r.transport, r.reach.key, r.next], ['queued', transport, key, r.reach.next]);
    assert.ok(r.next, 'the receipt says what has to happen');
    await f.links.reconcile(); await f.links.wake(TARGET, 'stop');
    assert.deepEqual([f.hub.calls.length, f.seen], [1, []], 'what the hub holds is not sent again');
    assert.deepEqual(await open(f.hub), [r.deliveryId]);
    await f.links.reconcile(); await f.hub.prompt(TARGET); f.hub.stop(TARGET);
    assert.deepEqual([f.times(r.deliveryId), f.state(r.deliveryId), f.hub.calls.length], [1, 'delivered', 1]);
  });
});

test('while its recipient works for a flow a message waits, and is handed over when the run has ended', async (t) => {
  const f = linksFixture(t);
  f.hub.mailboxes.add(TARGET);
  const r = await f.assign();
  f.hub.stop(TARGET); f.hub.runs.set(TARGET, 'run-1');
  const m = await f.send(CALLER, r);
  assert.deepEqual([m.state, m.transport, m.reach.key], ['queued', 'held-flow', 'flow']);
  assert.deepEqual([f.hub.stop(TARGET), await f.hub.prompt(TARGET), f.times(m.deliveryId)], [[], [], 0], 'it takes none of the flow\'s turns');
  assert.deepEqual(f.links.receive(as(TARGET)).items.map((x) => x.id), [r.deliveryId, m.deliveryId], 'it can still ask for it');
  f.hub.runs.clear();
  assert.deepEqual(await f.hub.prompt(TARGET), [], 'and does not get it twice');
});

// ------------------------------------------------------------------ Codex
test('a Codex queue entry is submitted, not delivered: the turn that starts with it delivers it', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  const r = await f.assign({ target: { id: CODEX } });
  assert.deepEqual([r.state, r.transport, r.reach.key, r.uncertain], ['submitted', 'codex-queue', 'queue', undefined]);
  assert.deepEqual([f.row(r.deliveryId).deliveredAt, waiting(f, r).on], [null, CODEX]);
  const m = await f.send(CALLER, r);
  assert.deepEqual([m.state, m.transport], ['queued', 'outbox-next-prompt'], 'one entry at a time');
  await f.links.reconcile(); await f.links.wake(CODEX, 'stop');
  assert.equal(f.hub.calls.length, 2);
  assert.deepEqual(await f.hub.prompt(CODEX, f.links.render(f.row(r.deliveryId))), [m.deliveryId], 'the turn brings the second one along');
  assert.deepEqual([shown(f, r.deliveryId).state, shown(f, r.deliveryId).transport, f.times(r.deliveryId), f.times(m.deliveryId), waiting(f, r)], ['delivered', 'codex-queue', 1, 1, null]);
  assert.ok(shown(f, r.deliveryId).submittedAt <= shown(f, r.deliveryId).deliveredAt);
});

test('what a sender is told about a message Codex already took: nothing keeps it back but a closed thread', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  const has = "Codex has it: it starts with that thread's next turn.";
  assert.equal((await f.assign({ target: { id: CODEX } })).next, has);
  const s = f.hub.sessions[CODEX];
  for (const [change, key] of [[() => { s.muted = true; }, 'muted'], [() => { s.muted = false; f.hub.runs.set(CODEX, 'run-1'); }, 'flow'], [() => { f.hub.runs.clear(); s.status = 'working'; }, 'busy']]) {
    change();
    const again = await f.assign({ target: { id: CODEX } });
    assert.deepEqual([again.replayed, again.state, again.reach.key, again.next], [true, 'submitted', key, has]);
  }
  Object.assign(s, { status: 'ended', muted: true });
  assert.match((await f.assign({ target: { id: CODEX } })).next, /^(Open|Resume) "The reviewer" [^]*Codex has it: it starts with that thread's next turn\.$/);
  assert.doesNotMatch((await f.assign({ target: { id: CODEX } })).next, /Unmute/);
  const w = waiting(f, { assignmentId: f.links.status(null, {}).items[0].id });
  assert.deepEqual([w.kind, w.state, w.uncertain], ['request', 'submitted', false]);
});

test('a caller inside a flow run is told that answers wait for its end, and reads them before that by asking', async (t) => {
  const f = linksFixture(t);
  f.hub.mailboxes.add(TARGET); f.hub.runs.set(CALLER, 'run-1');
  const r = await f.assign();
  const how = `Answers wait while you take part in a flow run: read them with agenthub_agent_receive (assignmentId "${r.assignmentId}").`;
  assert.deepEqual([r.state, r.next], ['delivered', how]);
  const answer = await f.send(TARGET, r, { kind: 'result', replyTo: r.deliveryId });
  assert.deepEqual([answer.state, answer.transport, f.hub.stop(CALLER)], ['queued', 'held-flow', []], 'it is not mixed into the run');
  assert.deepEqual(f.links.receive(as(CALLER), { assignmentId: r.assignmentId }).items.map((it) => it.id), [answer.deliveryId]);
  const ask = await f.send(CALLER, r, { kind: 'question' });
  assert.ok(ask.next.endsWith(how) && !(await f.send(CALLER, r, { kind: 'update' })).next.includes(how), 'only where an answer can come');
  f.hub.runs.delete(CALLER);
  assert.deepEqual([await f.hub.prompt(CALLER), f.state(answer.deliveryId)], [[], 'delivered'], 'what was read does not come a second time');
  assert.equal((await f.assign()).next, null, 'and the hint goes with the run');
});

test('a submission Codex never confirmed stays visible as uncertain and is not sent again; the turn that starts with it settles it', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  f.hub.codexQueue = async () => 'uncertain';
  const r = await f.assign({ target: { id: CODEX } });
  assert.deepEqual([r.state, r.uncertain, r.transport], ['submitted', true, 'codex-queue']);
  assert.match(r.next, /does not send it again/);
  assert.equal(waiting(f, r).uncertain, true);
  f.hub.commit(); f.crash();
  await f.links.reconcile('startup'); await f.links.wake(CODEX, 'sessionstart');
  assert.deepEqual([f.hub.calls, shown(f, r.deliveryId).uncertain], [[], true]);
  await f.hub.prompt(CODEX, f.links.render(f.row(r.deliveryId)));
  assert.deepEqual([shown(f, r.deliveryId).state, shown(f, r.deliveryId).uncertain, f.times(r.deliveryId)], ['delivered', undefined, 1]);
});

test('a submission whose receipt is gone is uncertain, never sent again, and ends with a release', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  const r = await f.assign({ target: { id: CODEX } });
  f.hub.sessions[CODEX] = f.session(CODEX); // the hub knows the session, and nothing of what it gave Codex
  await f.links.reconcile(); await f.links.wake(CODEX, 'sessionstart');
  assert.deepEqual([f.hub.calls.length, shown(f, r.deliveryId).state, shown(f, r.deliveryId).uncertain], [1, 'submitted', true]);
  const rel = f.links.release(as(CALLER), { assignmentId: r.assignmentId, requestId: 'rel' });
  await f.links.reconcile();
  assert.deepEqual([rel.withdrawn, rel.inCodexQueue, rel.unconfirmed, f.state(r.deliveryId)], [0, 0, 1, 'submitted'], 'nobody can say that it was taken back, or that Codex has it');
});

test('a submitted message may be answered before its turn is recognised: that settles it', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  const r = await f.assign({ target: { id: CODEX } });
  const done = await f.send(CODEX, r, { kind: 'result' });
  assert.deepEqual([done.replyTo, f.state(r.deliveryId), f.row(r.deliveryId).transport, f.hub.message(f.row(r.deliveryId).messageId).transport], [r.deliveryId, 'answered', 'reply', 'reply']);
  assert.deepEqual([waiting(f, r)?.deliveryId, f.links.deliveryPending(r.deliveryId)], [done.deliveryId, false]);
});

test('a reply that comes while `codex queue` still runs is taken: Codex may have started the turn already', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  let finish; f.hub.codexQueue = () => new Promise((resolve) => { finish = resolve; });
  const assigning = f.assign({ target: { id: CODEX } });
  while (!finish) await new Promise(setImmediate);
  const { id: assignmentId, waiting: { deliveryId } } = f.links.status(null, {}).items[0];
  await f.send(CODEX, { assignmentId }, { kind: 'update', replyTo: deliveryId });
  finish('queued'); await assigning;
  assert.deepEqual([f.state(deliveryId), f.row(deliveryId).transport, f.hub.calls.filter((id) => id === deliveryId).length], ['acknowledged', 'reply', 1]);
});

test('a release while `codex queue` runs: what Codex took stays with it, what it refused is withdrawn', async (t) => {
  for (const [outcome, state, uncertain] of [['queued', 'submitted', undefined], ['uncertain', 'submitted', true], ['failed', 'withdrawn', undefined]]) await t.test(outcome, async (t) => {
    const f = linksFixture(t, [CALLER, CODEX]);
    let finish; f.hub.codexQueue = () => new Promise((resolve) => { finish = resolve; });
    const assigning = f.assign({ target: { id: CODEX } });
    while (!finish) await new Promise(setImmediate);
    const [a] = f.links.status(null, {}).items;
    const later = await f.send(CALLER, { assignmentId: a.id });
    const rel = f.links.release(as(CALLER), { assignmentId: a.id, requestId: 'rel' });
    assert.deepEqual([rel.withdrawn, rel.inCodexQueue, rel.unconfirmed, f.state(later.deliveryId)], [1, 0, 1, 'withdrawn'], 'Codex has not answered yet');
    finish(outcome);
    const r = await assigning;
    assert.deepEqual([r.state, r.uncertain], [state, uncertain]);
    const answered = f.links.release(as(CALLER), { assignmentId: a.id, requestId: 'rel' });
    assert.deepEqual([answered.withdrawn, answered.inCodexQueue, answered.unconfirmed], { queued: [1, 1, 0], uncertain: [1, 0, 1], failed: [2, 0, 0] }[outcome], 'the same release counts by what Codex said');
    await f.links.reconcile(); await f.links.wake(CODEX, 'stop');
    const text = f.links.render(f.row(r.deliveryId));
    assert.deepEqual([await f.hub.prompt(CODEX, outcome === 'failed' ? 'next' : text), f.hub.calls.length], [[], 2]);
    assert.deepEqual([f.times(r.deliveryId), f.state(r.deliveryId)], outcome === 'failed' ? [0, 'withdrawn'] : [1, 'delivered'], 'the record says what really happened');
    // The receipt counts what was taken back, also what Codex refused only after the release.
    const again = f.links.release(as(CALLER), { assignmentId: a.id, requestId: 'rel' });
    assert.deepEqual([again.replayed, again.withdrawn, again.inCodexQueue, again.unconfirmed, again.withdrawnDeliveries.map((d) => d.id)], outcome === 'failed' ? [true, 2, 0, 0, [r.deliveryId, later.deliveryId]] : [true, 1, 0, 0, [later.deliveryId]], 'a repeated release reports what really was withdrawn');
  });
});

// ------------------------------------------------------------------ settled by its id alone
/** Wherever this message waits, its id alone settles nothing, and nothing about it changes. */
async function refusedByItsId(f, from, a, deliveryId) {
  const all = () => [f.row(deliveryId), f.links.get(null, a.assignmentId), f.links.counts(from), f.hub.sessions[from].outbox, f.seen];
  const before = structuredClone(all());
  for (const kind of ['question', 'result']) await assert.rejects(f.send(from, a, { kind, replyTo: deliveryId, requestId: 'early' }), { status: 409, code: 'not_delivered' });
  assert.throws(() => f.links.acknowledge(as(from), deliveryId), { status: 409, code: 'not_delivered' });
  assert.deepEqual(all(), before, 'the message still waits, unread');
}

test('a message that waits is neither answered nor acknowledged by its id, wherever it waits; it arrives once and can be answered then', async (t) => {
  for (const [name, close, open] of [
    ['for the end of a turn', (h) => { h.sessions[TARGET].status = 'working'; }, (h) => h.stop(TARGET)],
    ['for the next prompt', () => {}, (h) => h.prompt(TARGET)],
    ['for an unmute', (h) => { h.sessions[TARGET].muted = true; }, (h) => { h.sessions[TARGET].muted = false; return h.prompt(TARGET); }],
    ['for the end of a flow run', (h) => { h.runs.set(TARGET, 'run-1'); }, (h) => { h.runs.delete(TARGET); return h.prompt(TARGET); }],
    ['for its chat to be reopened', (h) => { h.sessions[TARGET].status = 'ended'; }, (h) => h.prompt(TARGET)],
  ]) await t.test(name, async (t) => {
    const f = linksFixture(t);
    const a = await f.assign(); await f.hub.prompt(TARGET); f.hub.stop(TARGET);
    close(f.hub);
    const m = await f.send(CALLER, a, { kind: 'follow-up' });
    assert.equal(m.state, 'queued');
    await refusedByItsId(f, TARGET, a, m.deliveryId);
    assert.deepEqual(await open(f.hub), [m.deliveryId]);
    assert.equal((await f.send(TARGET, a, { kind: 'result', replyTo: m.deliveryId, requestId: 'early' })).replayed, false, 'the refusals left the request id free');
    assert.deepEqual([f.state(m.deliveryId), f.times(m.deliveryId)], ['answered', 1]);
  });
});

test('of two messages for a Codex thread, the one Codex holds can be answered and the one behind it cannot', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  const a = await f.assign({ target: { id: CODEX } });
  const behind = await f.send(CALLER, a, { kind: 'follow-up' });
  assert.deepEqual([f.state(a.deliveryId), behind.state], ['submitted', 'queued']);
  await refusedByItsId(f, CODEX, a, behind.deliveryId);
  // Codex may have started the turn while the hub was down, and it brings the text in any case.
  await f.send(CODEX, a, { kind: 'question', replyTo: a.deliveryId });
  await refusedByItsId(f, CODEX, a, behind.deliveryId);
  assert.deepEqual(await f.hub.prompt(CODEX, f.links.render(f.row(a.deliveryId))), [behind.deliveryId]);
  assert.deepEqual([f.state(a.deliveryId), f.state(behind.deliveryId), f.times(behind.deliveryId)], ['acknowledged', 'delivered', 1]);
});

test('one that `codex queue` refused, or that no hub has dispatched yet, has not arrived either', async (t) => {
  await t.test('refused by Codex', async (t) => {
    const f = linksFixture(t, [CALLER, CODEX]);
    f.hub.codexQueue = async () => 'failed';
    const a = await f.assign({ target: { id: CODEX } });
    await refusedByItsId(f, CODEX, a, a.deliveryId);
    assert.deepEqual([await f.hub.prompt(CODEX), f.state(a.deliveryId)], [[a.deliveryId], 'delivered']);
  });
  await t.test('committed right before a crash', async (t) => {
    const f = linksFixture(t);
    f.hub.failing = 'the hub is going down';
    const a = await f.assign();
    f.crash();
    await refusedByItsId(f, TARGET, a, a.deliveryId);
    await f.links.reconcile('startup');
    assert.deepEqual([await f.hub.prompt(TARGET), f.times(a.deliveryId), f.state(a.deliveryId)], [[a.deliveryId], 1, 'delivered']);
  });
});

test('after a release a late reply settles what had arrived, and never what was taken back unread', async (t) => {
  const f = linksFixture(t);
  const a = await f.assign(); await f.hub.prompt(TARGET);
  const unread = await f.send(CALLER, a, { kind: 'follow-up' });
  assert.equal(f.links.release(as(CALLER), { assignmentId: a.assignmentId, requestId: 'rel' }).withdrawn, 1);
  await assert.rejects(f.send(TARGET, a, { kind: 'result', replyTo: unread.deliveryId }), { status: 409, code: 'released' });
  assert.throws(() => f.links.acknowledge(as(TARGET), unread.deliveryId), { status: 409, code: 'withdrawn' });
  assert.deepEqual([f.state(unread.deliveryId), f.row(unread.deliveryId).acknowledgedAt], ['withdrawn', null]);
  const late = await f.send(TARGET, a, { kind: 'result', replyTo: a.deliveryId });
  assert.deepEqual([late.late, late.replyTo, f.state(a.deliveryId)], [true, a.deliveryId, 'acknowledged'], 'kept in the history: it acknowledges, and answers nothing');
  assert.deepEqual([f.hub.stop(CALLER), f.hub.stop(TARGET)], [[], []], 'nobody receives either of them');
});

// ------------------------------------------------------------------ a crash at each point
test('after a crash each message is handed over once, wherever the hub was', async (t) => {
  await t.test('committed, never dispatched: the answer to the caller was lost as well', async (t) => {
    const f = linksFixture(t);
    f.hub.deliver = () => new Promise(() => {}); // the hub dies here
    f.assign();
    while (!f.links.sending.size) await new Promise(setImmediate);
    f.crash();
    const r = await f.assign(); // the caller asks again before anything was recovered
    assert.deepEqual([r.replayed, r.state, f.hub.calls], [true, 'queued', []]);
    await f.links.reconcile('startup');
    assert.deepEqual([await f.hub.prompt(TARGET), f.hub.calls], [[r.deliveryId], [r.deliveryId]]);
  });

  await t.test('queued, but the outbox was not saved: sent again as the message the archive already has', async (t) => {
    const f = linksFixture(t);
    const r = await f.assign();
    const { messageId } = f.row(r.deliveryId);
    f.crash();
    assert.deepEqual(f.hub.sessions[TARGET].outbox, []);
    await f.links.reconcile('startup'); await f.links.reconcile();
    assert.deepEqual([f.hub.calls, f.row(r.deliveryId).messageId], [[r.deliveryId], messageId]);
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM messages').get().n, 1, 'the conversation shows it once');
    assert.deepEqual(await f.hub.prompt(TARGET), [r.deliveryId]);
  });

  await t.test('queued and saved: the copy goes, nothing is sent', async (t) => {
    const f = linksFixture(t);
    const r = await f.assign();
    f.hub.commit(); f.crash();
    await f.links.reconcile('startup');
    assert.deepEqual([f.hub.calls, await f.hub.prompt(TARGET), f.times(r.deliveryId)], [[], [r.deliveryId], 1]);
  });

  await t.test('handed over, but the saved outbox still has it: the stale copy is dropped', async (t) => {
    const f = linksFixture(t);
    const r = await f.assign();
    f.hub.commit();
    assert.deepEqual(await f.hub.prompt(TARGET), [r.deliveryId]);
    f.crash();
    await f.links.reconcile('startup');
    const { messageId, deliveredAt, transport } = f.row(r.deliveryId); const m = f.hub.message(messageId);
    assert.deepEqual([f.hub.sessions[TARGET].outbox, m.deliveredAt, m.transport], [[], deliveredAt, transport], 'the conversation no longer shows it as waiting');
    assert.deepEqual([await f.hub.prompt(TARGET), f.times(r.deliveryId)], [[], 1]);
  });

  await t.test('withdrawn, but the saved outbox still has it: it is not handed over', async (t) => {
    const f = linksFixture(t);
    const r = await f.assign();
    f.hub.commit();
    f.links.release(as(CALLER), { assignmentId: r.assignmentId, requestId: 'rel' });
    f.crash();
    await f.links.reconcile('startup');
    assert.deepEqual([f.hub.sessions[TARGET].outbox, f.hub.message(f.row(r.deliveryId).messageId).transport], [[], 'withdrawn']);
    assert.deepEqual([await f.hub.prompt(TARGET), f.state(r.deliveryId)], [[], 'withdrawn']);
  });

  for (const lost of [false, true]) await t.test(`handed over at once, and ${lost ? 'its archived message was lost, the id went to another one: that one is left alone' : 'the archive never heard: it is told'}`, async (t) => {
    const f = linksFixture(t);
    f.hub.mailboxes.add(TARGET);
    const r = await f.assign();
    const { messageId, deliveredAt } = f.row(r.deliveryId);
    if (lost) { f.db.db.prepare('DELETE FROM messages').run(); f.db.insertMessage({ id: messageId, sessionId: TARGET, kind: 'user', text: 'unrelated', direction: 'in' }); }
    f.crash();
    await f.links.reconcile('startup');
    const m = f.hub.message(messageId);
    assert.deepEqual([f.hub.calls, m.deliveredAt ?? null, m.transport ?? null], [[], ...(lost ? [null, null] : [deliveredAt, 'mailbox'])]);
  });

  await t.test('handed over, and only the archive says so: taken from there', async (t) => {
    const f = linksFixture(t);
    const r = await f.assign();
    const { messageId } = f.row(r.deliveryId);
    f.db.db.prepare('UPDATE messages SET delivered_at = 77, transport = ? WHERE id = ?').run('stop-hook', messageId);
    f.crash();
    await f.links.reconcile('startup');
    assert.deepEqual([f.hub.calls, f.row(r.deliveryId).deliveredAt, f.row(r.deliveryId).transport], [[], 77, 'stop-hook']);
  });

  await t.test('its archived message was lost and the id went to another one: that one proves nothing', async (t) => {
    const f = linksFixture(t);
    const r = await f.assign();
    const { messageId } = f.row(r.deliveryId);
    f.db.db.prepare('DELETE FROM messages').run();
    f.db.insertMessage({ id: messageId, sessionId: TARGET, kind: 'user', text: 'unrelated', direction: 'in', deliveredAt: 5 });
    f.crash();
    await f.links.reconcile('startup');
    assert.deepEqual(f.hub.calls, [r.deliveryId]);
    assert.notEqual(f.row(r.deliveryId).messageId, messageId);
    f.links.release(as(CALLER), { assignmentId: r.assignmentId, requestId: 'rel' });
    assert.equal(f.db.message(messageId).transport, undefined);
  });

  await t.test('with `codex queue` running: Codex may have it, so it is not sent again', async (t) => {
    const f = linksFixture(t, [CALLER, CODEX]);
    f.hub.codexQueue = () => new Promise(() => {});
    f.assign({ target: { id: CODEX } });
    while (!f.hub.sessions[CODEX].codexQueued) await new Promise(setImmediate);
    f.crash();
    await f.links.reconcile('startup'); await f.links.reconcile(); await f.links.wake(CODEX, 'sessionstart');
    const [a] = f.links.status(null, {}).items;
    assert.deepEqual([f.hub.calls, a.last.state, a.last.uncertain, a.waiting.uncertain], [[], 'submitted', true, true]);
    const again = await f.send(CALLER, { assignmentId: a.id }, { text: 'Did you get my request?' });
    assert.equal(again.state, 'queued', 'a new message is the caller\'s decision');
  });
});

// ------------------------------------------------------------------ failures and races while the hub runs
test('with the disk full a message still goes out once, and the record follows when it can be written', async (t) => {
  const f = linksFixture(t);
  f.hub.failing = 'not yet'; const r = await f.assign(); f.hub.failing = null;
  for (const [name, on] of [['a', 'INSERT ON messages'], ['b', 'UPDATE ON session_deliveries']]) f.db.db.exec(`CREATE TRIGGER refuse_${name} BEFORE ${on} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  f.hub.mailboxes.add(TARGET);
  await f.links.reconcile();
  assert.deepEqual([f.times(r.deliveryId), f.row(r.deliveryId).messageId, f.state(r.deliveryId)], [1, null, 'queued'], 'neither the archive nor the row knows');
  f.hub.stop(TARGET); f.hub.mailboxes.add(TARGET);
  await f.links.reconcile(); await f.links.wake(TARGET, 'stop');
  assert.equal(f.times(r.deliveryId), 1, 'an idle conversation is not woken again and again');
  f.db.db.exec('DROP TRIGGER refuse_a; DROP TRIGGER refuse_b');
  await f.links.reconcile();
  assert.deepEqual([f.state(r.deliveryId), f.row(r.deliveryId).transport, f.times(r.deliveryId)], ['delivered', 'mailbox', 1]);
});

test('a Codex turn that started with the message is recorded from its receipt', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  const r = await f.assign({ target: { id: CODEX } });
  f.hub.sessions[CODEX].codexQueued[0].state = 'started'; // and the hub stopped before it could say so
  f.hub.commit(); f.crash();
  await f.links.reconcile('startup');
  assert.deepEqual([shown(f, r.deliveryId).state, shown(f, r.deliveryId).transport, f.hub.calls], ['delivered', 'codex-queue', []]);
});

test('a handoff the database could not record is not repeated: it is recorded later, or read from a release', async (t) => {
  for (const settleBy of ['reconcile', 'release']) await t.test(settleBy, async (t) => {
    const f = linksFixture(t);
    const r = await f.assign();
    f.db.db.exec("CREATE TRIGGER refuse BEFORE UPDATE OF delivered_at ON session_deliveries BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    assert.deepEqual(await f.hub.prompt(TARGET), [r.deliveryId]);
    assert.deepEqual([f.state(r.deliveryId), f.links.deliveryPending(r.deliveryId)], ['queued', false]);
    await f.links.reconcile(); await f.hub.prompt(TARGET);
    assert.deepEqual([f.hub.calls.length, f.times(r.deliveryId)], [1, 1]);
    f.db.db.exec('DROP TRIGGER refuse');
    if (settleBy === 'release') assert.equal(f.links.release(as(CALLER), { assignmentId: r.assignmentId, requestId: 'rel' }).withdrawn, 0);
    else await f.links.reconcile();
    assert.deepEqual([f.state(r.deliveryId), f.row(r.deliveryId).transport, f.links.unwritten.size], ['delivered', 'outbox-next-prompt', 0]);
  });
});

test('a ladder that fails leaves the message queued, the caller with its receipt, and the next reconcile sends it', async (t) => {
  const f = linksFixture(t);
  f.hub.failing = 'the archive is locked';
  const r = await f.assign();
  assert.deepEqual([r.state, r.transport, r.replayed], ['queued', null, false]);
  assert.match(f.hub.logs.join('\n'), /stays queued: the archive is locked/);
  f.hub.failing = null;
  await f.links.reconcile();
  assert.deepEqual([await f.hub.prompt(TARGET), f.times(r.deliveryId)], [[r.deliveryId], 1]);
});

test('sends, wakes and reconciles that overlap hand each message over once, in the order it was written', async (t) => {
  const f = linksFixture(t, [CALLER, CODEX]);
  let finish; f.hub.codexQueue = () => new Promise((resolve) => { finish = resolve; });
  const assigning = f.assign({ target: { id: CODEX } });
  while (!finish) await new Promise(setImmediate);
  const a = { assignmentId: f.links.status(null, {}).items[0].id };
  f.hub.failing = 'not now';
  const [one, two] = [await f.send(CALLER, a), await f.send(CALLER, a)]; // committed, and on no way yet
  f.hub.failing = null; f.hub.calls.length = 0;
  // The thread starts a turn of its own while the CLI still runs: the hook must not wait for it.
  const got = f.hub.prompt(CODEX);
  const all = [f.links.wake(CODEX, 'stop'), f.links.reconcile(), f.links.reconcile(), f.send(CALLER, a)];
  assert.deepEqual((await got).slice(0, 2), [one.deliveryId, two.deliveryId]);
  const three = await all[3]; await Promise.all(all);
  assert.deepEqual(f.hub.calls, [one.deliveryId, two.deliveryId, three.deliveryId]);
  finish('queued');
  const r = await assigning;
  f.hub.stop(CODEX); await f.hub.prompt(CODEX, f.links.render(f.row(r.deliveryId))); f.hub.stop(CODEX);
  assert.deepEqual([r, one, two, three].map((x) => f.times(x.deliveryId)), [1, 1, 1, 1]);
  assert.equal(f.links.sending.size, 0);
});

test('while the hub is still working on a message, nothing sends it a second time', async (t) => {
  const f = linksFixture(t);
  const deliver = f.hub.deliver.bind(f.hub); let calls = 0;
  f.hub.deliver = async (...args) => { calls++; await new Promise(setImmediate); return deliver(...args); }; // nothing shows that it has it yet
  const assigning = f.assign();
  while (!calls) await new Promise(setImmediate);
  await Promise.all([f.links.wake(TARGET, 'stop'), f.links.reconcile(), f.hub.prompt(TARGET)]);
  const r = await assigning;
  assert.deepEqual([calls, f.hub.sessions[TARGET].outbox.length], [1, 1]);
  assert.deepEqual([f.hub.stop(TARGET), f.times(r.deliveryId)], [[r.deliveryId], 1]);
});

test('a session the hub forgot keeps its messages and gets them when its conversation reports again', async (t) => {
  const f = linksFixture(t);
  f.hub.sessions[TARGET].muted = true;
  const r = await f.assign();
  f.db.persist({ sessions: f.hub.sessions, runs: {}, alerts: [], repos: {}, digest: null, msgSeq: f.hub.seq });
  f.db.forgetSession(TARGET); delete f.hub.sessions[TARGET];
  await f.links.reconcile(); await f.links.wake(TARGET, 'x');
  assert.equal(f.hub.calls.length, 1, 'nobody is there to send it to');
  const a = f.links.get(null, r.assignmentId);
  assert.deepEqual([a.target.name, a.target.provider, a.replyChannel.state, a.waiting.on, a.waiting.reach.label], ['The target', 'claude', 'unavailable', TARGET, 'Not known to the hub']);
  await assert.rejects(f.send(CALLER, r), { code: 'unknown_session', status: 404 });
  f.hub.sessions[TARGET] = f.session(TARGET); // its next hook: the same id, an empty record
  assert.deepEqual([await f.hub.prompt(TARGET), f.times(r.deliveryId)], [[r.deliveryId], 1]);
});

test('what the hub reports about messages this module does not know changes nothing and never throws', async (t) => {
  const f = linksFixture(t);
  assert.equal(f.links.deliveryPending('sd0000000000'), false);
  f.links.noteMessage('sd0000000000', 1); f.links.submitted('sd0000000000', 'codex-queue'); f.links.injected('sd0000000000', 'mailbox');
  await f.links.wake('claude:nobody', 'stop'); await f.links.reconcile();
  const r = await f.assign();
  f.db.close(); // every write fails from here on
  f.links.noteMessage(r.deliveryId, 1); f.links.submitted(r.deliveryId, 'codex-queue'); f.links.injected(r.deliveryId, 'mailbox');
  await f.links.wake(TARGET, 'stop'); await f.links.reconcile();
  assert.ok(f.hub.logs.length >= 3);
  f.db.close = () => {};
});
