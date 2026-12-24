/**
 * Best-effort transcript readers for both agents' on-disk session logs.
 * Hooks only carry the user prompt and the final assistant message per turn; the transcript
 * has everything in between (intermediate text, tool calls, results).
 *
 *  Claude Code: ~/.claude/projects/<slug>/<session_id>.jsonl   (one JSON object per line,
 *               `type: "user" | "assistant"`, Anthropic message content blocks)
 *  Codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl    (`type: "response_item" |
 *               "event_msg" | "session_meta"`, payload per type) — explicitly not a stable format.
 *
 * readTranscript() reads the tail of the live file for the UI drawer. ingestTranscript() copies
 * the entries of a flow-bound session into the hub's own database (see docs/api.md → Run archive):
 * incremental by byte cursor, deduplicated by line hash, restarted from the top when the file is
 * truncated or replaced, with provenance (session, agent, run, role, timestamps, file, offset).
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

const MAX_TEXT = 4000;
const clip = (s, n = MAX_TEXT) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}… [${s.length - n} more chars]` : s);
// Per-kind display limits for the live drawer only; the run cache keeps every entry in full.
const VIEW_CAPS = { text: MAX_TEXT, tool_use: 1200, tool_result: 1200, thinking: 800, event: 600, meta: MAX_TEXT, context: 2000 };
export const INGEST_CHUNK_BYTES = 8 * 1024 * 1024; // bytes read per pass; a pass that ends mid-file continues on the next one
export const MAX_LINE_BYTES = 256 * 1024 * 1024;   // a single JSONL line above this is not cached (an entry records the skip)
const HEAD_BYTES = 4096;

function readLines(file, maxBytes = 8 * 1024 * 1024) {
  const stat = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  try {
    const start = Math.max(0, stat.size - maxBytes);
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    if (start > 0) lines.shift(); // drop a partial first line
    return lines.filter((l) => l.trim());
  } finally { fs.closeSync(fd); }
}

const str = (v) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));

/**
 * Text a client adds to the conversation in the user's place: Codex's `<environment_context>`, `<user_instructions>`,
 * `# AGENTS.md instructions for …` and similar blocks, Claude Code's command and hook wrappers. A message that is only
 * such blocks is context (`kind: 'context'`, labelled), never something a person typed. → label or null.
 */
const AGENTS_MD = /^\s*# AGENTS\.md instructions for /;
const OPEN_TAG = /<(permissions instructions|[a-z][\w-]{0,60})(?:\s[^>\n]{0,1024})?>/iy;
/** The first tag when `text` is only `<tag>…</tag>` blocks (each closed at its first closing tag), else null. Linear. */
function wrapperTag(text) {
  let first = null;
  let i = text.search(/\S/);
  if (i < 0) return null;
  while (i < text.length) {
    OPEN_TAG.lastIndex = i;
    const m = OPEN_TAG.exec(text);
    // People also paste complete HTML and XML documents. Only fold recognized client wrappers.
    if (!m || !Object.hasOwn(CONTEXT_LABELS, m[1].toLowerCase())) return null;
    const close = text.indexOf(`</${m[1]}>`, OPEN_TAG.lastIndex);
    if (close < 0) return null;
    first ??= m[1];
    i = close + m[1].length + 3;
    while (i < text.length && /\s/.test(text[i])) i += 1;
  }
  return first;
}
const CONTEXT_LABELS = {
  hook_prompt: 'Hook input', environment_context: 'Environment context', user_instructions: 'User instructions', 'permissions instructions': 'Permissions',
  skills_instructions: 'Skills', model_instructions: 'Model instructions', 'in-app-browser-context': 'In-app browser',
  'task-notification': 'Agent notification', 'system-reminder': 'System reminder', 'user-prompt-submit-hook': 'Hook context',
  // Claude's command-name, command-message and command-args describe slash commands a person entered.
  'local-command-stdout': 'Command output', 'local-command-stderr': 'Command error', 'local-command-caveat': 'Command context',
  'agent-message': 'Agent message', 'side-sessions-event': 'Side-session event', 'artifact-view-context': 'Artifact view',
  ide_opened_file: 'Opened file', ide_selection: 'Editor selection',
};
function contextLabel(text) {
  if (AGENTS_MD.test(text)) return 'AGENTS.md instructions';
  const tag = wrapperTag(text);
  return tag ? CONTEXT_LABELS[tag.toLowerCase()] : null;
}
// Codex message roles other than user/assistant (developer, system) carry instructions to the model: context.
const CODEX_ROLE_LABELS = { developer: 'Developer instructions', system: 'System instructions' };

/**
 * One parsed transcript line → entries (full text, no clipping). Roles stay native (Codex `developer`/`system` too);
 * instructions and client wrappers are `kind: 'context'` with a `label`, and a Codex reply keeps its `phase`
 * (commentary: progress during a turn; final_answer: the turn's answer). Claude text before a tool call is marked
 * `phase: 'commentary'` as well.
 */
export function lineEntries(agent, d) {
  const out = [];
  if (!d || typeof d !== 'object') return out;
  if (agent === 'claude') {
    if (d.type !== 'user' && d.type !== 'assistant') return out;
    if (d.isSidechain) return out;
    const msg = d.message || {};
    const content = Array.isArray(msg.content) ? msg.content : (typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []);
    // Claude records a failed API request as an assistant message flagged isApiErrorMessage (its text is the error).
    if (d.type === 'assistant' && d.isApiErrorMessage === true) {
      const text = content.map((c) => c?.text || '').join('\n').trim() || 'API error';
      out.push({ ts: d.timestamp, role: 'system', kind: 'event', text, failure: { error: typeof d.error === 'string' ? d.error : 'api_error', details: text } });
      return out;
    }
    const progress = d.type === 'assistant' && msg.stop_reason === 'tool_use' ? { phase: 'commentary' } : {};
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && block.text?.trim()) {
        const label = d.type === 'user' ? (d.isMeta === true ? 'Claude Code context' : contextLabel(block.text)) : null;
        out.push(label ? { ts: d.timestamp, role: 'user', kind: 'context', label, text: block.text } : { ts: d.timestamp, role: d.type, kind: 'text', text: block.text, ...progress });
      }
      else if (block.type === 'tool_use') out.push({ ts: d.timestamp, role: 'assistant', kind: 'tool_use', tool: block.name, callId: block.id || undefined, text: JSON.stringify(block.input) ?? '' });
      else if (block.type === 'tool_result') {
        const t = Array.isArray(block.content) ? block.content.map((c) => c?.text || '').join('\n') : String(block.content ?? '');
        out.push({ ts: d.timestamp, role: 'tool', kind: 'tool_result', callId: block.tool_use_id || undefined, text: t, isError: !!block.is_error });
      } else if (block.type === 'thinking' && block.thinking?.trim()) out.push({ ts: d.timestamp, role: 'assistant', kind: 'thinking', text: block.thinking });
    }
    return out;
  }
  const p = d.payload || {};
  if (d.type === 'session_meta') {
    out.push({ ts: d.timestamp, role: 'system', kind: 'meta', text: `session ${p.id || p.session_id} cwd=${p.cwd} source=${typeof p.source === 'string' ? p.source : p.originator || ''}` });
  } else if (d.type === 'response_item') {
    if (p.type === 'message') {
      const text = (Array.isArray(p.content) ? p.content : []).map((c) => c?.text || c?.input_text || c?.output_text || '').join('\n');
      const role = typeof p.role === 'string' && p.role ? p.role : 'assistant';
      const phase = typeof p.phase === 'string' && p.phase ? { phase: p.phase } : {};
      if (!text.trim()) return out;
      if (role === 'assistant') out.push({ ts: d.timestamp, role, kind: 'text', text, ...phase });
      else if (role === 'user') { const label = contextLabel(text); out.push(label ? { ts: d.timestamp, role, kind: 'context', label, text } : { ts: d.timestamp, role, kind: 'text', text }); }
      else out.push({ ts: d.timestamp, role, kind: 'context', label: Object.hasOwn(CODEX_ROLE_LABELS, role) ? CODEX_ROLE_LABELS[role] : `${role} message`, text });
    } else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
      out.push({ ts: d.timestamp, role: 'assistant', kind: 'tool_use', tool: p.name || p.type, callId: p.call_id || undefined, text: typeof p.arguments === 'string' ? p.arguments : str(p.arguments ?? p.input ?? p.action ?? {}) });
    } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output') {
      out.push({ ts: d.timestamp, role: 'tool', kind: 'tool_result', callId: p.call_id || undefined, text: typeof p.output === 'string' ? p.output : str(p.output ?? '') });
    } else if (p.type === 'reasoning') {
      const s = (Array.isArray(p.summary) ? p.summary : []).map((x) => x?.text || '').join('\n');
      if (s.trim()) out.push({ ts: d.timestamp, role: 'assistant', kind: 'thinking', text: s });
    }
  } else if (d.type === 'event_msg') {
    if (p.type === 'user_message' && p.message) { const text = str(p.message); const label = contextLabel(text); out.push(label ? { ts: d.timestamp, role: 'user', kind: 'context', label, text } : { ts: d.timestamp, role: 'user', kind: 'text', text }); }
    else if (p.type === 'agent_message' && p.message) out.push({ ts: d.timestamp, role: 'assistant', kind: 'text', text: str(p.message), ...(typeof p.phase === 'string' && p.phase ? { phase: p.phase } : {}) });
    else if (p.type === 'task_complete') out.push({ ts: d.timestamp, role: 'system', kind: 'event', text: `turn complete${p.last_agent_message ? `: ${str(p.last_agent_message)}` : ''}` });
    else if (p.type === 'turn_aborted') out.push({ ts: d.timestamp, role: 'system', kind: 'event', text: 'turn aborted' });
    else if (p.type === 'error' && (p.message || p.error)) {
      // A turn that failed on a provider or request error (Codex writes no Stop for it).
      const text = str(p.message || p.error);
      out.push({ ts: d.timestamp, role: 'system', kind: 'event', text: `error: ${text}`, failure: { error: typeof p.codex_error_info === 'string' ? p.codex_error_info : 'error', details: text } });
    }
  }
  return out;
}

/**
 * Codex writes each chat message twice — as a `response_item` message and as an `event_msg`
 * user_message/agent_message — one right after the other. Only that pair is collapsed: a text entry
 * equal to the previous text entry but from the other record type. Tool calls and results are
 * never collapsed (two calls may well return the same output).
 */
// Text keys keep their persisted form (an ingest cursor stores the last one); context keys are told apart.
const twinKey = (e) => (e.kind === 'text' || e.kind === 'context' ? `${e.role}|${e.kind === 'context' ? 'context|' : ''}${crypto.createHash('sha1').update(e.text).digest('hex')}` : null);
const isTwin = (prev, rec, e) => { const k = twinKey(e); return !!(k && prev && prev.key === k && prev.rec !== rec); };

/** Use a recorded hub delivery for attribution. A prefix in the prompt is insufficient. */
function attributed(e, provenance) {
  const origin = provenance && e.role === 'user' && e.kind === 'text' ? provenance(e.text, Date.parse(e.ts)) : null;
  if (!origin) return e;
  const { label, lateQueued } = typeof origin === 'string' ? { label: origin } : origin;
  return { ...e, from: 'hub', label, ...(lateQueued ? { lateQueued: true } : {}) };
}

function viewEntries(agent, lines, provenance = null) {
  const out = [];
  let prev = null;
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    for (const e of lineEntries(agent, d)) {
      if (agent === 'codex') { if (isTwin(prev, d.type, e)) continue; prev = twinKey(e) ? { key: twinKey(e), rec: d.type } : null; }
      out.push({ ...attributed(e, provenance), text: clip(e.text, VIEW_CAPS[e.kind] || MAX_TEXT) });
    }
  }
  return out;
}

/** The live drawer's entries. `provenance(text, ts)` → attribution for a prompt the hub sent (hub.promptProvenance). */
export function readTranscript(session, { limit = 300, maxBytes, provenance = null } = {}) {
  const file = session.transcriptPath;
  if (!file || !fs.existsSync(file)) return { entries: [], error: 'transcript not found' };
  try {
    const entries = viewEntries(session.agent === 'claude' ? 'claude' : 'codex', readLines(file, maxBytes), provenance);
    return { entries: entries.slice(-limit), total: entries.length, file };
  } catch (err) {
    return { entries: [], error: err.message };
  }
}

// ---------------------------------------------------------------- incremental cache
function headHash(fd, len) {
  if (!len) return null;
  const buf = Buffer.alloc(len);
  const got = fs.readSync(fd, buf, 0, len, 0);
  return crypto.createHash('sha1').update(buf.subarray(0, got)).digest('hex');
}

/** Byte offset of the next newline at or after `from` (scanning in chunks), or -1 before EOF. */
function findNewline(fd, from, size) {
  const buf = Buffer.alloc(1024 * 1024);
  for (let at = from; at < size;) {
    const got = fs.readSync(fd, buf, 0, Math.min(buf.length, size - at), at);
    if (got <= 0) break;
    const i = buf.subarray(0, got).indexOf(0x0a);
    if (i >= 0) return at + i;
    at += got;
  }
  return -1;
}

/**
 * Complete lines appended since `cursor` ({ pos, size, ino, headLen, headHash } or null), at most
 * about INGEST_CHUNK_BYTES per call (`more` says the file has more). A line longer than a chunk
 * is read whole (up to MAX_LINE_BYTES; a longer one is returned as { skipped: bytes } so the cursor
 * moves past it instead of stalling). A file that shrank, changed inode, or whose first bytes
 * changed was replaced: read it from the top again (dedup keeps already-cached lines out). A
 * trailing line without its newline is left for the next call — the writer may still be flushing it.
 */
export function readAppended(file, cursor, { chunkBytes = INGEST_CHUNK_BYTES, maxLineBytes = MAX_LINE_BYTES } = {}) {
  const st = fs.statSync(file);
  const ino = String(st.ino);
  const fd = fs.openSync(file, 'r');
  try {
    let pos = cursor?.pos || 0;
    let rotated = false;
    if (cursor) {
      const sameHead = !cursor.head_len || (st.size >= cursor.head_len && headHash(fd, cursor.head_len) === cursor.head_hash);
      if (cursor.ino !== ino || st.size < cursor.pos || !sameHead) { pos = 0; rotated = true; }
    }
    const headLen = Math.min(HEAD_BYTES, st.size);
    const head = headHash(fd, headLen);
    const lines = [];
    if (st.size > pos) {
      const len = Math.min(st.size - pos, chunkBytes);
      const buf = Buffer.alloc(len);
      const got = fs.readSync(fd, buf, 0, len, pos);
      let start = 0;
      for (;;) {
        const nl = buf.indexOf(0x0a, start);
        if (nl < 0 || nl >= got) break;
        const text = buf.toString('utf8', start, nl);
        if (text.trim()) lines.push({ pos: pos + start, text });
        start = nl + 1;
      }
      if (start === 0 && got === len && pos + len < st.size) {
        // One line is longer than the chunk: find its end and take it whole, or step over it.
        const nl = findNewline(fd, pos + len, st.size);
        if (nl >= 0) {
          const bytes = nl - pos;
          if (bytes <= maxLineBytes) {
            const big = Buffer.alloc(bytes);
            fs.readSync(fd, big, 0, bytes, pos);
            lines.push({ pos, text: big.toString('utf8') });
          } else lines.push({ pos, skipped: bytes });
          start = bytes + 1;
        }
      }
      pos += start;
    }
    return { lines, pos, size: st.size, ino, headLen, headHash: head, rotated, more: pos < st.size && lines.length > 0 };
  } finally { fs.closeSync(fd); }
}

export const BIND_GRACE_MS = 2000; // clock skew between the CLI's timestamps and the hub's binding times

/**
 * Which run/role an entry belongs to: the binding interval [boundAt, unboundAt) of this session
 * that contains its timestamp (entries without one use the capture time), else the nearest
 * interval within BIND_GRACE_MS, else none (the session was not in a run then: not cached).
 */
export function attributor(bindings, now = Date.now()) {
  return (ts) => {
    const t = ts ?? now;
    let best = null; let bestD = Infinity;
    for (const b of bindings) {
      const end = b.unboundAt ?? Infinity;
      if (t >= b.boundAt && t < end) return b;
      const d = t < b.boundAt ? b.boundAt - t : t - end;
      if (d <= BIND_GRACE_MS && d < bestD) { best = b; bestD = d; }
    }
    return best;
  };
}

/**
 * Copy new transcript entries of one session into the database. The cursor is per session and
 * file, so every pass serves every run the session was in: each entry is attributed by its
 * timestamp to the run/role binding interval it falls in (run_sessions, including swaps and
 * unbinds), never to whichever run happened to trigger the pass. Returns { added, byRun, rotated }
 * or { error }. With onProgress, new assistant progress text is also cached outside runs and copied
 * by that callback inside the same transaction; callers publish it only after commit.
 */
export function ingestTranscript(db, session, { maxPasses = 64, chunkBytes = INGEST_CHUNK_BYTES, maxLineBytes = MAX_LINE_BYTES, onProgress = null, onFailure = null, provenance = null, redact = null } = {}) {
  const file = session.transcriptPath;
  if (!file) return { added: 0, error: 'no transcript path yet' };
  if (!fs.existsSync(file)) return { added: 0, error: 'transcript not found' };
  const agent = session.agent === 'claude' ? 'claude' : 'codex';
  const owner = attributor(db.sessionBindings(session.id));
  const byRun = {};
  let added = 0; let rotated = false; let more = false;
  const put = (b, e, progress = false) => {
    // `redact`: what the caller keeps out of every record. A provider's transcript holds tool arguments and hook
    // context in full, session secrets included.
    const text = redact ? redact(e.text) : e.text;
    const entry = { sessionId: session.id, agent, runId: b?.runId || null, runRole: b?.role || null, source: 'transcript', file, ...e, ...(text !== e.text ? { text, chars: text.length } : {}) };
    if (!db.insertTranscriptEntry(entry)) return;
    added += 1;
    if (b) byRun[b.runId] = (byRun[b.runId] || 0) + 1;
    // The message copy and cursor commit together. A failed copy is retried; neither a
    // repeated capture nor a hub restart can publish the same progress entry twice.
    if (progress) onProgress(entry);
  };
  // One transaction per chunk: a large backlog is copied in bounded steps, each with its cursor.
  for (let pass = 0; pass < maxPasses; pass += 1) {
    more = db.tx(() => {
      const cursor = db.cursor(session.id, file);
      const r = readAppended(file, cursor, { chunkBytes, maxLineBytes });
      if (r.rotated) rotated = true;
      // The previous text entry (record type + key) survives between passes in the cursor, so a twin split across passes is still collapsed.
      // A stale native queue entry can be followed by the new run's Stop continuation in the same Codex turn.
      // Remember the boundary even when the file is flushed in several chunks or the hub restarts.
      let lateQueue = !r.rotated && !!cursor?.late_queue;
      let prev = null;
      if (!r.rotated && cursor?.last_sig) { const i = cursor.last_sig.indexOf('\u0000'); if (i > 0) prev = { rec: cursor.last_sig.slice(0, i), key: cursor.last_sig.slice(i + 1) }; }
      for (const line of r.lines) {
        if (line.skipped) {
          const b = owner(null);
          if (b) put(b, { pos: line.pos, dedupKey: `skip:${line.pos}:${line.skipped}`, ts: null, entryRole: 'system', kind: 'event', text: `[agenthub: a ${line.skipped}-byte transcript line at offset ${line.pos} is larger than ${maxLineBytes} bytes and was not cached; it is only in ${file}]`, chars: 0 });
          continue;
        }
        let d; try { d = JSON.parse(line.text); } catch { continue; }
        const hash = crypto.createHash('sha1').update(line.text).digest('hex');
        if (d.type === 'session_meta' || (d.type === 'event_msg' && d.payload?.type === 'task_started')) lateQueue = false;
        const entries = lineEntries(agent, d);
        for (let i = 0; i < entries.length; i += 1) {
          const e = entries[i];
          const ts = Date.parse(e.ts || '') || null;
          if (e.failure && onFailure) onFailure({ ...e.failure, ts }); // each line is read once (the cursor moves past it); the hub decides whether it ends the current turn
          if (agent === 'codex') { if (isTwin(prev, d.type, e)) continue; prev = twinKey(e) ? { key: twinKey(e), rec: d.type } : null; }
          const b = owner(ts);
          // Use each provider's explicit progress marker. Unmarked legacy messages
          // stay in Transcript; Stop remains the authority for final replies/routing.
          const markedProgress = agent === 'claude' ? d.message?.stop_reason === 'tool_use'
            : d.payload?.phase === 'commentary' && (d.type === 'event_msg' || d.payload?.role === 'assistant');
          const progress = !!onProgress && e.role === 'assistant' && e.kind === 'text'
            && markedProgress && ts != null && ts >= (session.createdAt || 0);
          const { phase, from, label, lateQueued } = attributed(e, provenance);
          if (agent === 'codex' && e.role === 'user') {
            if (e.kind === 'text') lateQueue = !!lateQueued;
            else if (e.kind === 'context' && e.text.trimStart().startsWith('<hook_prompt')) lateQueue = false;
          }
          if (!b && !progress) continue;
          put(lateQueue ? null : b, {
            pos: line.pos, dedupKey: `${hash}:${i}`, ts, entryRole: e.role, kind: e.kind, phase, from, label, lateQueued: lateQueue,
            tool: e.tool, callId: e.callId, text: e.text, chars: e.text.length, isError: e.isError,
          }, progress);
        }
      }
      db.setCursor({ sessionId: session.id, file, pos: r.pos, size: r.size, ino: r.ino, headLen: r.headLen, headHash: r.headHash, lateQueue, lastSig: prev ? `${prev.rec}\u0000${prev.key}` : null });
      if (added) db.matchStopEntries(session.id);
      return r.more;
    });
    if (!more) break;
  }
  return { added, byRun, rotated, more };
}

/** The Stop hook's final message as a cache entry, in full: present even when the transcript never flushes it. */
export function recordStopEntry(db, session, { messageId, text, runId = null, role = null, redact = null }) {
  if (!text) return false;
  if (redact) text = redact(text); // the same rule as the transcript's copy, or the two would not match
  const added = db.insertTranscriptEntry({ sessionId: session.id, agent: session.agent, runId, runRole: role, source: 'stop-hook', file: null, pos: null, dedupKey: `stop:${messageId}`, ts: Date.now(), entryRole: 'assistant', kind: 'text', text, chars: text.length });
  if (added) db.matchStopEntries(session.id);
  return added;
}

/**
 * The calls of `tools` (a name pattern) in a session's transcript at or after `sinceTs`, with their results:
 * [{ tool, callId, result, isError, answered }]. Reads the last `maxBytes` of the file; [] when unreadable.
 */
export function turnToolCalls(agent, file, sinceTs, tools, { maxBytes = 4 * 1024 * 1024 } = {}) {
  let lines; try { lines = readLines(file, maxBytes); } catch { return []; }
  const calls = new Map();
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    for (const e of lineEntries(agent === 'claude' ? 'claude' : 'codex', d)) {
      const ts = Date.parse(e.ts || '') || 0;
      if (ts && sinceTs && ts < sinceTs) continue;
      if (e.kind === 'tool_use' && tools.test(String(e.tool || ''))) calls.set(e.callId || `${calls.size}`, { tool: e.tool, callId: e.callId || null, result: null, isError: false, answered: false });
      else if (e.kind === 'tool_result' && e.callId && calls.has(e.callId)) Object.assign(calls.get(e.callId), { result: String(e.text || '').slice(0, 600), isError: !!e.isError, answered: true });
    }
  }
  return [...calls.values()];
}
