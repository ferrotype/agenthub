/**
 * Collaborations: assignments between two existing conversations, as the UI shows them. Pure.
 *
 * Every state comes from something the hub recorded. Nothing here concludes from a session's activity that a
 * message was read or answered, and why a message waits is the hub's own wording (reach.js).
 */
import { arr, obj, humanize, sessionTitle, shortId, agentLabel, stamp, toMs, transportLabel, wentOut } from './format.js';
import { appOf, reachOf, needsYou } from './reach.js';

const KINDS = { request: 'Request', question: 'Question', update: 'Update', blocker: 'Blocker', 'follow-up': 'Follow-up', result: 'Result' };
export const kindLabel = (k) => KINDS[k] || humanize(k) || 'Message';

// ------------------------------------------------------------------ one message
/** How far a message got. Kept apart on purpose: a queue is not delivery, and delivery is not an answer. */
export const DELIVERY = {
  queued: { label: 'Queued', chip: 'queued', title: 'The hub keeps it until this conversation can take it' },
  submitted: { label: 'In the Codex queue', chip: 'queued', title: 'No turn has started with it yet, and the hub cannot take it back' },
  uncertain: { label: 'Handoff uncertain', chip: 'queued', title: 'The hub cannot tell whether it arrived, so it does not send it again' },
  delivered: { label: 'Delivered', chip: 'transport', title: 'Handed to the conversation, which has not acknowledged it yet' },
  acknowledged: { label: 'Acknowledged', chip: 'transport', title: 'The conversation confirmed that it read this message' },
  answered: { label: 'Answered', chip: 'done', title: 'A result answered it' },
  withdrawn: { label: 'Withdrawn', chip: 'muted', title: 'Taken back before it was handed over' },
};
const recorded = (d) => (Object.hasOwn(DELIVERY, String(d?.state)) ? d.state : 'queued');
const isPending = (d) => ['queued', 'submitted'].includes(recorded(d));
export const deliveryState = (d) => (d?.uncertain && isPending(d) ? 'uncertain' : recorded(d));

/** Every step a message has taken, with its time: "Delivered 10:01:09 via mailbox wake-up", "Delivered 10:04:40 at its next Stop". */
export function trailOf(d, late = !!d.late) {
  if (late) return [`Sent ${stamp(d.acceptedAt).replace(/^Today /, '')}`]; // after the release: it was never on its way
  const how = d.transport ? wentOut(d.transport) || `via ${transportLabel(d.transport)}` : '';
  return [['Queued', d.acceptedAt], ['Submitted', d.submittedAt], ['Delivered', d.deliveredAt, how], ['Acknowledged', d.acknowledgedAt], ['Answered', d.answeredAt], ['Withdrawn', d.withdrawnAt]]
    .filter(([, at]) => toMs(at)).map(([label, at, by]) => [label, stamp(at).replace(/^Today /, ''), by].filter(Boolean).join(' '));
}

/** A message sent after its assignment was released: kept in the history, handed to nobody. */
export const isLate = (d, a) => !!d.late || (!!toMs(a.releasedAt) && (toMs(d.acceptedAt) || 0) > toMs(a.releasedAt));

// ------------------------------------------------------------------ assignments
/** An assignment as the hub sent it, or null for something that is not one. */
export function normalizeAssignment(raw) {
  const a = obj(raw);
  if (!a.id || !a.caller?.id || !a.target?.id) return null;
  return { ...a, state: a.state === 'released' ? 'released' : 'open', last: a.last?.id ? a.last : null, waiting: a.waiting?.on ? a.waiting : null, deliveries: arr(a.deliveries).filter((d) => d?.id) };
}

/** The later of two copies of one assignment: a slow answer never replaces what a live event already brought. */
export const laterOf = (a, b) => (b && (toMs(b.updatedAt) || 0) > (toMs(a.updatedAt) || 0) ? b : a);

export const assignmentsOf = (list, sid) => list.filter((a) => a.caller.id === sid || a.target.id === sid);

/** Open ones first, newest first, then released ones, latest first. Status does not move a row. */
export function ordered(list) {
  const at = (a) => toMs(a.state === 'released' ? a.releasedAt || a.updatedAt : a.createdAt) || 0;
  return [...list].sort((a, b) => (a.state === 'released') - (b.state === 'released') || at(b) - at(a) || String(a.id).localeCompare(String(b.id)));
}

/** One side of an assignment. The listed session wins over the hub's copy: it may have been renamed since. */
export function partyOf(party, sessionOf) {
  const session = sessionOf(party.id) || null;
  const agent = session?.agent || party.provider || String(party.id).split(':')[0];
  const short = shortId({ id: party.id });
  const app = appOf(session || party);
  return { id: party.id, session, agent, short, title: session ? sessionTitle(session) : party.name || `${agentLabel(agent)} ${short}`, app: app.kind === 'unknown' ? null : app.label };
}

/**
 * Why messages of an open assignment have not been handed over, or null when none waits:
 * { on, reach, uncertain, yours, count, kind }, about the oldest one. `yours`: it ends only when the person does something.
 * The session's own reach comes first: it moves with the session, the assignment's copy only with the assignment.
 */
export function waitOf(a, sessionOf) {
  if (a.state === 'released' || !a.waiting) return null;
  const { on, kind, state, uncertain = false } = a.waiting;
  const s = sessionOf(on);
  let reach = reachOf(s?.reach ? s : a.waiting);
  // A mute, a flow or a doubt holds back what the hub still has, not what Codex took already.
  if (state === 'submitted' && !uncertain && !['reopen', 'busy'].includes(reach.key)) reach = { ...reach, key: 'queue', label: DELIVERY.submitted.label, next: 'Codex has it: it starts with that thread\'s next turn.' };
  return { on, reach, uncertain, yours: uncertain || needsYou(reach, s?.activity), count: Math.max(1, Number(a.pending) || 0), kind };
}

/**
 * Where an assignment stands, read from its last message: { key, label, tone, wait, title }.
 * tone: attn (only the person can move it) · warn (waits) · state · done · muted.
 */
export function statusOf(a, sessionOf) {
  const out = (key, label, tone, { wait = null, title = null } = {}) => ({ key, label, tone, wait, title });
  if (a.state === 'released') return out('released', 'Released', 'muted');
  const wait = waitOf(a, sessionOf);
  if (wait) {
    // "Reachable now" beside a message that has not gone yet would read as if it had.
    const label = wait.uncertain ? 'Handoff uncertain' : wait.reach.key === 'now' ? 'Queued' : wait.reach.label || 'Queued';
    return out('waiting', label, wait.yours ? 'attn' : 'warn', { wait });
  }
  const d = a.last;
  if (!d) return out('open', 'Open', 'state');
  const state = deliveryState(d);
  const read = state === 'acknowledged';
  const why = { title: DELIVERY[state].title };
  if (state === 'answered') return out('answered', 'Answered', 'done', why);
  if (d.kind === 'result') return out('result', read ? 'Result received' : 'Result delivered', 'done', why);
  if (d.kind === 'question' || d.kind === 'blocker') return out(d.kind, `${kindLabel(d.kind)} needs an answer`, 'warn', why);
  if (d.kind === 'update') return out('update', read ? 'Update received' : 'Update delivered', 'state', why);
  return read ? out('acknowledged', 'Acknowledged, no result yet', 'state', why) : out('delivered', 'Delivered, awaiting acknowledgement', 'state', why);
}

/** The target has no way to answer: a request may arrive, but this is not a two-way assignment. */
export const noReplies = (a) => a.state === 'open' && a.replyChannel?.state === 'unavailable';

export function tally(list, sessionOf) {
  const open = list.filter((a) => a.state === 'open');
  return { open: open.length, released: list.length - open.length, yours: open.filter((a) => noReplies(a) || waitOf(a, sessionOf)?.yours).length };
}

/** What an assignment names besides its task, as [label, value] rows. */
export function factsOf(a, target) {
  const c = obj(a.code);
  const bare = (p) => String(p || '').replace(/\/+$/, '');
  const asked = bare(a.cwd);
  const reported = bare(target?.cwd);
  // Hooks report shell directory changes too: a folder below the requested one is still inside it.
  const differs = !!asked && !!reported && reported !== asked && !reported.startsWith(`${asked}/`);
  return [['Repository', c.repo], ['Branch', c.branch], ['Base', c.base], ['Commit', c.commit], [differs ? 'Requested folder' : 'Folder', asked], ['App reports', differs ? reported : null]].filter(([, v]) => v);
}
