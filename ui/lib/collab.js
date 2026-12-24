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
  return { ...a, state: a.state === 'released' ? 'released' : 'open', last: a.last?.id ? a.last : null, waiting: a.waiting?.on ? a.waiting : null, owed: a.owed?.by ? a.owed : null, result: a.result?.deliveryId ? a.result : null, deliveries: arr(a.deliveries).filter((d) => d?.id) };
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
 * { on, reach, uncertain, yours, count, kind, result }, about the oldest one. `yours`: it ends only when the person does
 * something. `result`: one of them is a result.
 * The session's own reach comes first: it moves with the session, the assignment's copy only with the assignment.
 */
export function waitOf(a, sessionOf) {
  if (a.state === 'released' || !a.waiting) return null;
  const { on, kind, state, uncertain = false } = a.waiting;
  const s = sessionOf(on);
  let reach = reachOf(s?.reach ? s : a.waiting);
  // A mute, a flow or a doubt holds back what the hub still has, not what Codex took already.
  if (state === 'submitted' && !uncertain && !['reopen', 'busy'].includes(reach.key)) reach = { ...reach, key: 'queue', label: DELIVERY.submitted.label, next: 'Codex has it: it starts with that thread\'s next turn.' };
  return { on, reach, uncertain, yours: uncertain || needsYou(reach, s?.activity), count: Math.max(1, Number(a.pending) || 0), kind, result: !!a.result && isPending(a.result) };
}

/** All that is on its way is one update. It asks for nothing, so it is never what an exchange waits for. */
const onlyUpdate = (a) => a.waiting?.kind === 'update' && !(Number(a.pending) > 1);

const SIDES = { working: 'working', 'needs-input': 'input', idle: 'idle', ended: 'closed' };
/**
 * What a conversation was handed and has not responded to, or null: { by, kind, wants, state, side, reach, yours }.
 * The hub names one message per assignment, an open question or blocker before a request (session-links.mjs openOf).
 * side: working · input (it waits for its person) · idle (its turn ended) · closed. The listed session comes first
 * here too: one that closes afterwards changes no assignment.
 */
export function owedOf(a, sessionOf) {
  // While its own question is still on its way, nothing more is expected of it.
  if (a.state === 'released' || !a.owed || (a.waiting && a.waiting.on !== a.owed.by && !onlyUpdate(a))) return null;
  const s = sessionOf(a.owed.by);
  const side = SIDES[s?.activity] || a.owed.side;
  return { ...a.owed, side, reach: reachOf(s?.reach ? s : a.owed), yours: side === 'input' || side === 'closed' };
}

/**
 * Where an assignment stands: { key, label, tone, title, wait, owed }. A later message does not hide an open question,
 * an open request or a result: what only the person can move comes first, then what is still owed, then the result.
 * tone: attn (only the person can move it) · warn (waits) · state · done · muted.
 */
export function statusOf(a, sessionOf) {
  const wait = waitOf(a, sessionOf), owed = owedOf(a, sessionOf);
  const out = (key, label, tone, state = null) => ({ key, label, tone, title: DELIVERY[state]?.title || null, wait, owed });
  if (a.state === 'released') return out('released', 'Released', 'muted');
  const held = wait && !(onlyUpdate(a) && (owed ? owed.by !== wait.on : a.result)) ? wait : null;
  // "Reachable now" beside a message that has not gone yet would read as if it had.
  const waiting = held && out('waiting', held.uncertain ? 'Handoff uncertain' : held.reach.key === 'now' ? 'Queued' : held.reach.label || 'Queued', held.yours ? 'attn' : 'warn');
  if (held?.yours) return waiting;
  if (owed?.yours) return out('stopped', owed.side === 'input' ? 'Waiting for your input' : owed.reach.label || 'Closed', 'attn');
  if (owed?.wants === 'reply') return out(owed.kind, `${kindLabel(owed.kind)} needs an answer`, 'warn', owed.state);
  if (held) return waiting;
  if (owed?.side === 'idle') return out('idle', 'Turn ended without a result', 'warn', owed.state);
  if (owed && a.last?.kind === 'update' && a.last.from === owed.by) return out('progress', 'Progress reported, no result yet', 'state', owed.state);
  if (owed) return owed.state === 'acknowledged' ? out('acknowledged', 'Acknowledged, no result yet', 'state', owed.state) : out('delivered', 'Delivered, awaiting acknowledgement', 'state', owed.state);
  if (a.result) return out('result', a.result.state === 'acknowledged' ? 'Result received' : 'Result delivered', 'done', a.result.state);
  return out('open', 'Open', 'state');
}

/** The target has no way to answer: a request may arrive, but this is not a two-way assignment. */
export const noReplies = (a) => a.state === 'open' && a.replyChannel?.state === 'unavailable';

export function tally(list, sessionOf) {
  const open = list.filter((a) => a.state === 'open');
  return { open: open.length, released: list.length - open.length, yours: open.filter((a) => noReplies(a) || statusOf(a, sessionOf).tone === 'attn').length };
}

/**
 * What an assignment names besides its task, as [label, value] rows. The hub compared the two folders when it sent the
 * row (links, letter case, one checkout). A conversation that moved since is compared by its path alone.
 */
export function factsOf(a, target) {
  const c = obj(a.code), folder = obj(a.folder);
  const bare = (p) => String(p || '').replace(/\/+$/, '');
  const asked = bare(a.cwd), seen = bare(folder.reported);
  const reported = bare(target?.cwd) || seen;
  const differs = !!asked && !!reported && (reported === seen ? !!folder.differs : reported !== asked && !reported.startsWith(`${asked}/`));
  return [['Repository', c.repo], ['Branch', c.branch], ['Base', c.base], ['Commit', c.commit], [differs ? 'Requested folder' : 'Folder', asked], ['App reports', differs ? reported : null]].filter(([, v]) => v);
}
