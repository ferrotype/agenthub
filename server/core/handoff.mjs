/**
 * Messages from another session on their way into a conversation (docs/api.md: Session collaboration).
 *
 * Giving text to a transport is not delivery. The client of a hook can be gone before its answer is written, and a
 * listener can belong to a process that ends without another turn. So such a message stays in its session's outbox,
 * in its place and marked `taken`, until it was read; only then it is delivered. When that does not happen the mark
 * goes, and the message waits again: it is neither lost nor handed over twice.
 *
 *   taken.by 'hook'     read once that hook's answer was written. Its client may first ask again with the same event id.
 *   taken.by 'mailbox'  read once a turn began with it: the CLI starts one with the text its listener exits with.
 *
 * The hub may stop at any point in between. So before a client gets a text it is on disk who gets it: the event whose
 * answer it goes out with (`taken.event`), or the listener (`taken.listener`). The next hub counts such an answer as
 * read, and what a listener took as taken. Whoever did not get its text asks again or reports it, and it waits again.
 *
 * Only session deliveries (`linkDeliveryId`) are handled here. The rows of the message service stay the truth
 * (session-links.mjs); a mark is only about the copy on its way.
 */
import { LINK_PREFIX } from './session-links.mjs';
import { alive } from '../transport/launch.mjs';

const HOOK_RETRY_MS = 5000; // hook-client.mjs asks again for up to four seconds after a broken connection
const now = () => Date.now();
/** Until a client that is gone by now has shown it: its closed connection is read before the next text is written. */
const hangUps = () => new Promise((resolve) => { setImmediate(() => setImmediate(resolve)); });
/** What the listener of process `pid` took. One installed before listeners said whose they are counts for whichever process reports. */
const ownListener = (it, pid) => it.taken?.by === 'mailbox' && (!pid || !it.taken.pid || it.taken.pid === pid);
/** Its text is being written into a hook's answer: that connection tells whether it was read, no later event does. */
const onItsWay = (it) => !!it.taken?.event;

export class Handoffs {
  constructor(hub) {
    this.hub = hub;
    this.answers = new WeakMap(); // a hook's answer -> what it hands over: { s, mark, continues }
    this.cut = new Map(); // event -> what its answer carried when the hub stopped
    this.waiters = new Map(); // mark -> who waits to hear whether it was read
  }

  /**
   * One handover. `transport` is its route where that differs from the one the message waited on. Set later: `event`, and
   * `since`, the time from which its session counts as working only because of it.
   */
  mark(by, { pid = null, listener = null, transport = null } = {}) { return { by, at: now(), ...(pid ? { pid } : {}), ...(listener ? { listener } : {}), ...(transport ? { transport } : {}) }; }

  /** These go out now, as one text. */
  take(s, items, mark) {
    for (const it of items) {
      it.taken = mark;
      if (mark.transport) this.route(s, it, mark.transport);
    }
  }

  /** These were read: delivered, once. → how many */
  read(s, which) {
    const items = (s.outbox || []).filter((it) => it.linkDeliveryId && which(it));
    if (!items.length) return 0;
    const at = now();
    s.outbox = s.outbox.filter((it) => !items.includes(it));
    for (const it of items) {
      const transport = it.taken ? it.taken.transport || it.transport || 'outbox' : s.agent === 'codex' ? 'codex-queue' : 'mailbox';
      this.hub.noteMessage(it.id, { deliveredAt: at, transport }, s);
      this.hub.handedOver(it, transport);
      this.over(it.taken, 'read');
    }
    this.hub.save(); this.hub.emit('session', s);
    return items.length;
  }

  /** Nobody read these: they wait again, where they stood. → how many */
  unread(s, which, why) {
    const items = (s.outbox || []).filter((it) => it.taken && which(it));
    if (!items.length) return 0;
    for (const it of items) {
      const mark = it.taken; delete it.taken;
      if (mark.by === 'mailbox') it.transport = 'outbox-next-prompt';
      this.route(s, it, it.transport || 'outbox-next-prompt');
      this.over(mark, 'lost');
      if (mark.since && s.status === 'working' && s.statusAt === mark.since) this.hub.setStatus(s, 'idle'); // the turn this text was to start or continue does not run
    }
    this.hub.log(`${s.id}: ${items.length} message(s) from another session were not read (${why}); they wait again`);
    this.hub.pruneSettledOutbox(s, items); // not one that was taken back meanwhile
    this.hub.save(); this.hub.emit('session', s);
    return items.length;
  }

  /** Where a message is now, on its archived copy and on its row. When the row cannot be written it waits all the same. */
  route(s, it, transport) {
    const { db, links } = this.hub;
    this.hub.noteMessage(it.id, { transport }, s);
    try { const d = db.linkDelivery(it.linkDeliveryId); if (d) links.record(d, now(), () => db.routeLinkDelivery(d.id, transport)); }
    catch (err) { this.hub.log(`${it.linkDeliveryId}: its route was not recorded: ${err.message}`); }
  }

  over(mark, how) {
    if (!mark || mark.over) return;
    mark.over = how; // no message carries this mark any more, so this is never saved
    this.waiters.get(mark)?.();
  }

  /** Until it is known whether what `mark` took was read, or for `ms`. */
  settled(mark, ms) {
    if (mark.over) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); this.waiters.delete(mark); resolve(); };
      const timer = setTimeout(done, ms);
      this.waiters.set(mark, done);
    });
  }

  // ------------------------------------------------------------------ the answer of a hook, the text for a listener
  /** `out` hands over what `mark` took. `continues`: the turn goes on because of it (a Stop's answer). */
  carry(out, s, mark, { continues = false } = {}) {
    if (s.outbox.some((it) => it.taken === mark)) this.answers.set(out, { s, mark, continues });
    return out;
  }

  /**
   * A hook's answer goes out now. → the answer to send: an empty one when what it carried waits again already, because a
   * late repetition of the same event must not hand it over a second time. `event`: its client asks again with this id.
   */
  async answering(res, out, event) {
    const a = out && typeof out === 'object' ? this.answers.get(out) : null;
    if (!a) return out;
    await hangUps();
    if (a.mark.over) return a.mark.over === 'lost' ? {} : out;
    clearTimeout(a.timer);
    a.res = res; // the latest connection of this event counts
    if (a.continues) a.mark.since ??= a.s.statusAt;
    const gone = () => {
      if (a.mark.over || a.res !== res) return;
      if (a.mark.event) { delete a.mark.event; this.hub.commitSoon(); }
      a.timer = setTimeout(() => this.nobodyRead(a, 'its hook left before the answer'), event ? HOOK_RETRY_MS : 0);
      a.timer.unref?.();
    };
    if (res.destroyed) gone();
    else {
      a.mark.event = event || true; this.hub.commitSoon(); // on disk before the client can have it (recover)
      res.once('finish', () => this.read(a.s, (it) => it.taken === a.mark));
      res.once('close', () => { if (!res.writableFinished) gone(); });
    }
    return out;
  }

  /** The text goes to a listener now. One that left before it had all of it wakes nobody. */
  async toListener(res, s, mark) {
    await hangUps();
    const gone = () => this.nobodyRead({ s, mark }, 'its listener left before it had the text');
    if (res.destroyed) gone();
    else res.once('close', () => { if (!res.writableFinished) gone(); });
  }

  nobodyRead({ s, mark }, why) {
    if (mark.over || !this.unread(s, (it) => it.taken === mark, why)) return;
    this.hub.flushOutbox(s).catch((err) => this.hub.log(`flush ${s.id}: ${err.message}`));
  }

  /** A listener ends once it has a text. One that polls again never got it. */
  listenerAgain(s, listener) { if (listener) this.unread(s, (it) => it.taken.listener === listener, 'its listener asks again'); }

  /**
   * This event was answered as the last hub stopped, and its hook never got that: it asks again, or reports that it gave
   * up. What the answer carried was not read after all, and waits again. → its session, or null
   */
  unanswered(id, event) {
    const last = this.cut.get(event); if (last?.s.id !== id) return null;
    this.cut.delete(event);
    for (const it of last.items) { delete it.taken; it.again = true; }
    last.s.outbox = [...last.items, ...last.s.outbox];
    this.hub.log(`${id}: ${last.items.length} message(s) from another session wait again: their hook did not get its answer before the restart`);
    this.hub.commitSoon(); this.hub.emit('session', last.s);
    return last.s;
  }

  // ------------------------------------------------------------------ what the conversation reports
  /**
   * A turn began. The CLI quotes what woke it in the prompt. After several wakes in a row it holds the next text back and
   * adds it to the next turn instead, unquoted: what this process's own listener took is in this turn either way.
   * What another process took, or a hook that got no answer, is not: it goes with this prompt.
   */
  turnBegan(s, prompt, pid) {
    this.read(s, (it) => prompt.includes(`${LINK_PREFIX} Delivery ${it.linkDeliveryId} (`) || ownListener(it, pid));
    this.unread(s, (it) => !onItsWay(it), 'another turn began without them');
  }

  /**
   * A turn ended. The conversation was idle when its listener took the text, so that turn began with it: only its prompt
   * hook was lost. What a hook of that turn had in hand never got there: it goes with this Stop.
   */
  turnEnded(s, pid) {
    this.read(s, (it) => ownListener(it, pid));
    this.unread(s, (it) => !onItsWay(it), 'that turn ended without them');
  }

  /** A process opened the conversation. Its own listener may have been faster than its start hook; what another one took is not read any more. */
  started(s, pid) { this.unread(s, (it) => !onItsWay(it) && !(pid && it.taken.pid === pid), 'the conversation was started again'); }

  /** The process that had the conversation is gone. */
  ended(s, why) { this.unread(s, (it) => !onItsWay(it), why); }

  /**
   * The hub starts. An answer that was on its way out when the last one stopped was read, unless its hook says otherwise
   * (`unanswered`); one that was not written yet was not. What a listener took stays taken while its process lives.
   */
  recover(sessions) {
    for (const s of Object.values(sessions)) {
      for (const it of (s.outbox || []).filter(onItsWay)) {
        const { event } = it.taken; const last = this.cut.get(event) || { s, items: [] };
        last.items.push(it); if (typeof event === 'string') this.cut.set(event, last);
      }
      this.read(s, onItsWay);
      this.unread(s, (it) => it.taken.by !== 'mailbox' || s.status === 'ended' || (!!it.taken.pid && !alive(it.taken.pid)), 'the hub was restarted');
    }
  }
}
