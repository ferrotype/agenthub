/**
 * Native children: sub-agents a provider runs inside one session (Codex spawned threads, Claude
 * Code subagents and workflow workers). Their hooks name the root session, so the hub tells them
 * apart before a child's transcript, model, lifecycle or usage can reach the parent. Children are
 * observed only: they get no enrollment, role, delivery or flow authority, and only metadata is
 * kept (no child text, thinking or instructions).
 *
 * Evidence, from the runtimes' own hook inputs and transcripts:
 *  - Codex: SubagentStart/SubagentStop and a child's own tool, prompt and compact hooks carry the
 *    root `session_id` plus `agent_id` (the child thread). SubagentStart names the child's rollout
 *    as `transcript_path`, SubagentStop as `agent_transcript_path`. Stop, SessionStart, SessionEnd
 *    and Interrupt carry no `agent_id`, so a rollout whose first `session_meta` belongs to another
 *    thread is the only evidence for those.
 *  - Claude Code: hooks fired inside a subagent carry `agent_id`/`agent_type`; subagent and workflow
 *    transcripts live under `<project>/<session>/subagents/[workflows/<run>/]agent-<id>.jsonl`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { readRolloutMeta } from '../transport/adapters.mjs';

export const MAX_CHILDREN = 64;          // child records kept per session (oldest finished ones go first)
export const MAX_CHILD_FILES = 400;      // Claude subagent files considered per session
const SCAN_DEPTH = 4;                    // subagents/workflows/<run>/agent-*.jsonl is three levels deep
const LIFECYCLE = { subagentstart: 'start', subagentstop: 'stop' };
const text = (v, n = 200) => (typeof v === 'string' && v.trim() ? v.slice(0, n) : null);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
/** A native id usable as a record key and path component (no `__proto__`, `..` or separators). */
export const validId = v => typeof v === 'string' && ID_RE.test(v);

/**
 * The thread a transcript belongs to, from the file itself, or null when that is unknown (no such
 * file yet, unreadable header, or a path that says nothing). → { id, root, parentId, kind, child }
 */
export function transcriptOwner(agent, file) {
  if (typeof file !== 'string' || !file) return null;
  if (agent === 'codex') {
    const m = readRolloutMeta(file);
    if (!m?.id) return null;
    return { id: m.id, root: m.sessionId || null, parentId: m.parentThreadId || null, kind: m.subagentKind || null, child: !!m.subagent };
  }
  // A Claude main transcript is <session>.jsonl; only a subagents/ path is evidence of a child.
  const parts = path.normalize(file).split(path.sep);
  const at = parts.lastIndexOf('subagents');
  if (at < 1) return null;
  const m = /^agent-(.+)\.jsonl$/.exec(parts.at(-1) || '');
  return { id: m && validId(m[1]) ? m[1] : null, root: parts[at - 1], parentId: parts[at - 1], kind: parts.slice(at + 1, -1).includes('workflows') ? 'workflow' : 'subagent', child: true };
}

/** True when a transcript is known to belong to a thread other than `nativeId` (unknown is not foreign). */
export function foreignTranscript(agent, nativeId, file) {
  const o = transcriptOwner(agent, file);
  if (!o) return false;
  return agent === 'codex' ? o.id !== nativeId : o.child;
}

/**
 * True when a child transcript's own header (Codex) or location (Claude) places it under session
 * `sid`. A Codex rollout names its root session and parent thread; a Claude subagent file lives in
 * `<folder of the session's transcript>/<sid>/subagents/`.
 */
export function childOf(agent, o, sid, file, mainTranscript) {
  if (!o?.child) return false;
  if (agent === 'codex') return o.root ? o.root === sid : o.parentId === sid;
  if (o.root !== sid) return false;
  if (typeof mainTranscript !== 'string' || !mainTranscript || transcriptOwner('claude', mainTranscript)) return true;
  const dir = path.join(path.dirname(path.resolve(mainTranscript)), sid, 'subagents') + path.sep;
  return path.resolve(file).startsWith(dir);
}

/**
 * A hook sent by or about a native child of the session it names; null for the session's own event.
 * → { id, lifecycle: 'start'|'stop'|null, transcriptPath, parentId, kind, conflict }
 * `id` is the child's native id (null when a lifecycle event omits it). `transcriptPath` is set only
 * when the file is the child's own (verified by its header or path, or not readable yet); a file
 * that names another thread or root, or lies outside the session's folder, is conflicting evidence
 * and stays unattributed.
 */
export function hookChild(agent, input) {
  const sid = input.session_id;
  const name = String(input.hook_event_name || '').toLowerCase();
  const lifecycle = Object.hasOwn(LIFECYCLE, name) ? LIFECYCLE[name] : null;
  // Any agent_id other than the session's marks a child; one unusable as a key leaves it unidentified.
  const named = !!text(input.agent_id) && input.agent_id !== sid;
  const agentId = named && validId(input.agent_id) ? input.agent_id : null;
  const own = transcriptOwner(agent, input.transcript_path);
  // Only a sub-agent's file is evidence of a child. Any other thread's file is unknown evidence: the
  // event stays the session's own, but that file is not adopted (foreignTranscript, below).
  const foreign = !!own?.child && (agent === 'codex' ? own.id !== sid : true);
  if (!lifecycle && !named && !foreign) return null;
  const id = agentId || (foreign && validId(own.id) ? own.id : null);
  let transcriptPath = null; let parentId = null; let kind = null; let conflict = false;
  for (const file of [input.agent_transcript_path, input.transcript_path]) {
    if (typeof file !== 'string' || !file) continue;
    const o = transcriptOwner(agent, file);
    if (!o) {
      // A Codex rollout not readable yet: the child's file unless this is SubagentStop's transcript_path
      // (the parent's). Usage collection checks its header again before reading it.
      if (agent === 'codex' && (file === input.agent_transcript_path || lifecycle !== 'stop')) transcriptPath ||= file;
      continue;
    }
    if (agent === 'codex' ? o.id === sid : !o.child) continue; // the parent's own transcript
    if ((id && o.id && o.id !== id) || !childOf(agent, o, sid, file, input.transcript_path)) { conflict = true; continue; }
    transcriptPath = file; parentId = o.parentId; kind = o.kind;
    break;
  }
  return { id, lifecycle, transcriptPath, parentId: parentId && parentId !== sid ? parentId : null, kind, conflict };
}

/**
 * Record one child event on its session (bounded, metadata only). Returns the child record.
 * Out-of-order signals: a Stop ends the child's current turn; a Start for a turn already stopped, or
 * (without turn ids) after the child stopped, is late and leaves it stopped. A tool or prompt event
 * never reopens a stopped child.
 */
export function noteChild(s, child, input, at) {
  s.children ||= {};
  const id = validId(child.id) ? child.id : 'unidentified';
  let c = Object.hasOwn(s.children, id) ? s.children[id] : null;
  if (!c) {
    c = s.children[id] = { id, agentType: null, model: null, kind: null, parentId: null, status: 'observed', firstSeenAt: at, startedAt: null, stoppedAt: null, lastEventAt: at, lastEvent: null, events: 0 };
    pruneChildren(s.children);
  }
  c.events += 1; c.lastEventAt = at; c.lastEvent = String(input.hook_event_name || '').slice(0, 64);
  const turn = text(input.turn_id, 120);
  // A worker can be reused. A delayed hook from a known closed turn cannot change
  // the status or model of the newer turn, including a duplicate SubagentStop.
  if (turn && c.turnId && c.turnId !== turn && c.stoppedTurns?.includes(turn)) {
    if (child.lifecycle === 'start') c.lateStarts = (c.lateStarts || 0) + 1;
    return c;
  }
  const type = text(input.agent_type, 80); if (type) c.agentType = type;
  const model = text(input.model, 120); if (model) c.model = model;
  if (child.kind) c.kind = child.kind;
  if (child.parentId) c.parentId = child.parentId;
  if (child.transcriptPath) {
    const verified = !!transcriptOwner(s.agent, child.transcriptPath);
    if (verified || !c.transcriptVerified) { c.transcriptPath = child.transcriptPath; c.transcriptVerified = verified; }
  }
  if (child.conflict) c.conflicts = (c.conflicts || 0) + 1;
  if (child.lifecycle === 'stop') {
    c.status = 'stopped'; c.stoppedAt = at;
    if (turn) c.stoppedTurns = [...(c.stoppedTurns || []).filter(t => t !== turn), turn].slice(-8);
    if (typeof input.last_assistant_message === 'string') c.lastMessageChars = input.last_assistant_message.length;
  } else if (child.lifecycle === 'start') {
    const late = turn ? (c.stoppedTurns || []).includes(turn) : c.status === 'stopped';
    if (late) c.lateStarts = (c.lateStarts || 0) + 1;
    else { c.status = 'running'; c.startedAt = at; c.stoppedAt = null; if (turn) c.turnId = turn; }
  }
  return c;
}

function pruneChildren(children) {
  const ids = Object.keys(children);
  if (ids.length <= MAX_CHILDREN) return;
  // Finished children first, oldest activity first; a running child is dropped only when every kept one is running.
  const order = ids.sort((a, b) => Number(children[a].status !== 'stopped') - Number(children[b].status !== 'stopped') || children[a].lastEventAt - children[b].lastEventAt);
  for (const id of order.slice(0, ids.length - MAX_CHILDREN)) delete children[id];
}

/**
 * Claude subagent and workflow transcripts of one session: [{ file, rel, kind }], at most
 * MAX_CHILD_FILES, read from the folder next to the session's own transcript. `truncated` says the
 * folder held more than was listed.
 */
export function claudeChildFiles(transcriptPath, sessionId) {
  const out = []; let truncated = false;
  if (typeof transcriptPath !== 'string' || !transcriptPath || !validId(sessionId)) return { files: out, truncated };
  const folder = path.join(path.dirname(transcriptPath), sessionId);
  const root = path.join(folder, 'subagents');
  // Real folders only: a symlinked session or subagents folder could lead anywhere. Below it, entry
  // types come from lstat, so symlinked files and folders are skipped as neither.
  for (const dir of [folder, root]) { try { if (!fs.lstatSync(dir).isDirectory()) return { files: out, truncated }; } catch { return { files: out, truncated }; } }
  const walk = (dir, depth) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= MAX_CHILD_FILES) { truncated = true; return; }
      const file = path.join(dir, e.name);
      if (e.isDirectory() && depth < SCAN_DEPTH) walk(file, depth + 1);
      else if (e.isFile() && /^agent-.+\.jsonl$/.test(e.name) && validId(e.name.slice(6, -6))) {
        const rel = path.relative(root, file).split(path.sep).join('/').replace(/\.jsonl$/, '');
        out.push({ file, rel, kind: rel.startsWith('workflows/') ? 'workflow' : 'subagent' });
      }
    }
  };
  walk(root, 1);
  return { files: out, truncated };
}
