/** Durable provider usage, collected incrementally without starting or resuming any session. */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { publishedUsageRates } from './usage-prices.mjs';
import { transcriptOwner, claudeChildFiles, childOf, validId as validChildId } from './native-children.mjs';
import { SpawnLinks, sessionWorkerTree } from './worker-tree.mjs';
const hash = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const num = v => Number.isFinite(v) && v >= 0 ? v : 0;
const keys = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning'];
const nativeKeys = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const legacyNativeKeys = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']; // the reader before request records
const directScope = { scope: 'direct-session', scopeLabel: 'Direct session usage; excludes subagents' };
const childScope = { scope: 'native-children', scopeLabel: 'Native subagents and workflow workers found on this machine' };
const treeScope = { scope: 'session-tree', scopeLabel: 'Direct session usage plus its native subagents' };
const empty = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });
const REPLAY_BYTES = 256 * 1024 * 1024; // the most of one file replayed to reconcile rows recorded before native children were told apart
const CHILD_FILES_PER_PASS = 16;
const CLAUDE_RESCAN_MS = 5 * 60_000;
const READER = 2; // cursors written since request records are counted; a Codex cursor without it was read as cumulative rows only
const CHUNK = 8 * 1024 * 1024;
const usageKey = (u, fields) => fields.map(k => num(u?.[k])).join(',');
const sizeOf = r => keys.reduce((n, k) => n + num(r[k]), 0);
const agentOf = sid => (sid.includes(':') ? sid.slice(0, sid.indexOf(':')) : null);
const nativeOf = (s, sid) => s?.sessionId || sid.slice(sid.indexOf(':') + 1);
const usageLine = (agent, d) => agent === 'claude' ? d.type === 'assistant' && !!d.message?.usage : d.type === 'event_msg' && d.payload?.type === 'token_count';
/** A cursor whose file may hold usage the reader did not count. */
const cursorPartial = c => !!(c.partial || c.preNative || c.upgrade || c.pos < c.size || (c.inheritedCounts && !c.ownRecords));
/** One row per request, also where worker files repeat it: the final streamed usage (the largest) of each. */
function perRequest(rows) {
  const out = new Map();
  for (const r of rows) {
    const prev = out.get(r.key);
    if (!prev || sizeOf(r) > sizeOf(prev) || (sizeOf(r) === sizeOf(prev) && (r.ts || 0) > (prev.ts || 0))) out.set(r.key, r);
  }
  return [...out.values()];
}
const recordKey = (d, p) => p.response_id ? `codex-response:${p.response_id}` : hash(['codex-record', typeof p.thread_id === 'string' && p.thread_id ? p.thread_id : null, p.turn_id, d.timestamp, p.usage]);
const recordOwned = (p, state) => { const owner = typeof p.thread_id === 'string' && p.thread_id ? p.thread_id : null; return owner ? !state.nativeId || owner === state.nativeId : !state.inherited; };

/**
 * Codex 0.178+ writes one `token_usage_record` per model response: the owning `thread_id`, the
 * provider `response_id`, the request's own `usage` and the thread's running total. It identifies
 * each request exactly, also inside a child rollout that repeats its parent's history.
 */
function codexRecord(d, p, state) {
  if (!recordOwned(p, state)) return null; // another thread's request says nothing about this thread's counts
  const u = p.usage;
  if (!u || typeof u !== 'object') { state.partial = true; return null; }
  const first = !state.ownRecords;
  state.ownRecords = true;
  // A file whose records begin mid-way: the cumulative sample read just before may have reported this very
  // request. Only exact usage identifies it; running totals are not compared (they drift and reset independently).
  if (first && state.lastSingle && state.lastSingle === usageKey(u, nativeKeys)) return null;
  if (!num(u.input_tokens) && !num(u.output_tokens)) return null;
  const ts = Date.parse(d.timestamp);
  const cacheRead = num(u.cached_input_tokens); const cacheWrite = num(u.cache_write_input_tokens);
  return { key: recordKey(d, p), ts: Number.isFinite(ts) ? ts : null, model: p.model || state.model || null,
    input: Math.max(0, num(u.input_tokens) - cacheRead - cacheWrite), cacheRead, cacheWrite, output: num(u.output_tokens), reasoning: num(u.reasoning_output_tokens),
    raw: u, requestUsage: u, requestId: p.response_id || null, record: true, source: 'codex transcript' };
}

/**
 * state is checkpointed with the cursor, including Codex's cumulative baseline. `state.nativeId` is
 * the thread whose usage this file is read for; `state.sidechain` reads a Claude subagent file;
 * `state.legacy` reproduces the reader used before request records (replay only, never recorded).
 */
export function usageEvent(agent, d, state) {
  const p = d.payload || {};
  if (d.type === 'session_meta') {
    const inherited = !!(state.nativeId && p.id && state.nativeId !== p.id);
    if (state.inherited && !inherited) { state.fork = true; state.total = null; }
    state.inherited = inherited;
    state.fork ||= !!(p.forked_from_id || p.forked_from || p.parent_thread_id); return null; }
  if (agent === 'codex' && d.type === 'token_usage_record' && !state.legacy) return codexRecord(d, p, state);
  if (state.inherited) {
    // Inherited history, or this thread's own cumulative samples after it: records (when present) cover the latter.
    if (state.legacy) state.partial = true; else if (usageLine(agent, d)) state.inheritedCounts = true;
    return null;
  }
  if (agent === 'claude' && state.nativeId && d.sessionId && state.nativeId !== d.sessionId) { state.partial = true; return null; }
  if (d.type === 'turn_context') { state.model = p.model || null; state.turn = p.turn_id || null; return null; }
  const ts = Date.parse(d.timestamp);
  if (agent === 'claude') {
    const m = d.message;
    // A session's own transcript skips sidechains; a subagent file (state.sidechain) holds nothing else.
    if (d.type !== 'assistant' || !m?.usage || !!d.isSidechain !== !!state.sidechain) return null;
    const u = m.usage;
    return { key: m.id || d.requestId || d.uuid || hash([d.timestamp, m.model, u]), ts: Number.isFinite(ts) ? ts : null, model: m.model || null,
      input: num(u.input_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens), cacheWrite1h: num(u.cache_creation?.ephemeral_1h_input_tokens), output: num(u.output_tokens), reasoning: 0,
      raw: u, source: 'claude transcript' };
  }
  if (d.type !== 'event_msg' || p.type !== 'token_count' || !p.info?.total_token_usage) return null;
  const total = p.info.total_token_usage;
  const previous = state.total;
  state.total = total;
  if (state.ownRecords && !state.legacy) return null; // request records counted these
  // A fork's first cumulative sample includes inherited history. Exclude it and disclose the missing baseline interval.
  if (state.fork && !previous) { state.partial = true; return null; }
  const fields = state.legacy ? legacyNativeKeys : nativeKeys;
  let u = {};
  let reset = false;
  for (const k of fields) {
    u[k] = num(total[k]) - num(previous?.[k]);
    if (u[k] < 0) reset = true;
  }
  if (reset) { state.partial = true; u = p.info.last_token_usage; if (!u) return null; }
  if (!u.input_tokens && !u.output_tokens) return null;
  const last = p.info.last_token_usage;
  const singleRequest = last && Number.isFinite(last.input_tokens) && Number.isFinite(last.output_tokens) && fields.every(k => num(last[k]) === num(u[k]));
  const cacheRead = num(u.cached_input_tokens); const cacheWrite = state.legacy ? 0 : num(u.cache_write_input_tokens);
  if (!state.legacy) state.lastSingle = singleRequest ? usageKey(last, nativeKeys) : null;
  return { key: hash([d.timestamp, state.turn, total]), ts: Number.isFinite(ts) ? ts : null, model: state.model || null,
    input: Math.max(0, num(u.input_tokens) - cacheRead - cacheWrite), cacheRead, cacheWrite,
    output: num(u.output_tokens), reasoning: num(u.reasoning_output_tokens), raw: total, requestUsage: singleRequest ? last : null, source: 'codex transcript' };
}

/**
 * The event keys the reader used before native children were told apart charged to `nativeId`
 * from `file`, up to `cursor.pos` (read only; nothing is written). `records` says the file also has
 * request records, so its owner's exact usage can be collected from it separately.
 */
export function replayLegacyKeys(agent, file, nativeId, cursor, { maxBytes = REPLAY_BYTES, recordsOf = null } = {}) {
  const until = cursor?.pos || 0;
  const keys = new Set();
  if (!until) return { ok: true, keys, records: false };
  if (until > maxBytes) return { ok: false, reason: 'too large to replay', keys };
  let fd;
  try {
    const stat = fs.statSync(file);
    if (stat.size < until || (cursor.ino && cursor.ino !== String(stat.ino))) return { ok: false, reason: 'file changed since it was read', keys };
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(Math.min(512, stat.size)); fs.readSync(fd, head, 0, head.length, 0);
    if (cursor.headHash && hash(head.subarray(0, Math.min(cursor.headLen || head.length, head.length)).toString('base64')) !== cursor.headHash) return { ok: false, reason: 'file replaced since it was read', keys };
    const state = { nativeId, legacy: true };
    let records = false;
    eachLine(fd, until, d => {
      if (d.type === 'token_usage_record' && (!recordsOf || d.payload?.thread_id === recordsOf)) records = true;
      const ev = usageEvent(agent, d, state);
      if (ev) keys.add(ev.key);
    });
    return { ok: true, keys, records };
  } catch (err) { return { ok: false, reason: err.message, keys }; }
  finally { if (fd != null) fs.closeSync(fd); }
}

/** Each complete JSON line of bytes [0, until) of an open file. */
function eachLine(fd, until, fn) {
  let pos = 0; let carry = Buffer.alloc(0);
  while (pos < until) {
    const chunk = Buffer.alloc(Math.min(CHUNK, until - pos));
    const got = fs.readSync(fd, chunk, 0, chunk.length, pos);
    if (got <= 0) break;
    pos += got;
    const buf = Buffer.concat([carry, chunk.subarray(0, got)]);
    let start = 0;
    for (let nl = buf.indexOf(10); nl >= 0; nl = buf.indexOf(10, start)) {
      const line = buf.toString('utf8', start, nl); start = nl + 1;
      if (!line.trim()) continue;
      let d; try { d = JSON.parse(line); } catch { continue; }
      fn(d);
    }
    carry = buf.subarray(start);
  }
}

/** True when bytes [0, size) of an open file contain `needle` (a cheap test before parsing a whole file). */
function mentions(fd, size, needle) {
  const pat = Buffer.from(needle); const buf = Buffer.alloc(Math.min(CHUNK, size) + pat.length);
  for (let pos = 0; pos < size; pos += CHUNK) {
    const got = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
    if (buf.subarray(0, got).includes(pat)) return true;
  }
  return false;
}

/**
 * Which of `nativeId`'s request records in a Codex file are already charged by `stored`, the
 * cumulative rows the reader before request records left on record. Running totals are not
 * compared: a thread's record totals and its token_count totals drift and reset independently.
 *  - A row of one request (its `requestUsage`, or the old reader's replay reproducing its key) is
 *    matched to one record with exactly the same usage, each row and each record once.
 *  - Records left over that fall in the time span of a row that matched nothing (several requests
 *    in one row, or a request without its record) are taken as charged: exactly when they add up to
 *    that row, otherwise the result is `partial`.
 *  - Any other record was never charged.
 * Read only. → { ok, covered: Set<record key>, partial, records }
 */
export function legacyCoverage(file, nativeId, stored, { maxBytes = REPLAY_BYTES } = {}) {
  const covered = new Set(); let partial = false;
  let fd;
  try {
    const size = fs.statSync(file).size;
    if (size > maxBytes) return { ok: false, reason: 'too large to replay', covered, partial: true, records: 0 };
    fd = fs.openSync(file, 'r');
    const records = new Map(); const replayed = new Map();
    const state = { nativeId, legacy: true };
    eachLine(fd, size, d => {
      const p = d.payload || {};
      if (d.type === 'token_usage_record') {
        if (recordOwned(p, state) && p.usage && typeof p.usage === 'object') {
          // A repeated response must not consume the stored match of another, equally sized request.
          const key = recordKey(d, p); const ts = Date.parse(d.timestamp);
          if (!records.has(key)) records.set(key, { key, u: p.usage, ts: Number.isFinite(ts) ? ts : null });
        }
        return;
      }
      const ev = usageEvent('codex', d, state);
      if (ev?.requestUsage) replayed.set(ev.key, ev.requestUsage);
    });
    // A request's usage, with or without the cache-write count older token counts lack.
    const exact = u => Number.isFinite(u?.cache_write_input_tokens) ? `5:${usageKey(u, nativeKeys)}` : `4:${usageKey(u, legacyNativeKeys)}`;
    const rows = stored.map(r => ({ row: r, request: r.requestUsage || replayed.get(r.key) || null, used: false })).sort((a, b) => (a.row.ts ?? 0) - (b.row.ts ?? 0));
    const single = new Map(); // usage -> { rows of one request with it, oldest first; next unused }
    for (const x of rows) if (x.request) { const k = exact(x.request); if (!single.has(k)) single.set(k, { rows: [], next: 0 }); single.get(k).rows.push(x); }
    const take = k => { const q = single.get(k); return q && q.next < q.rows.length ? q.rows[q.next++] : null; };
    const left = [];
    for (const r of records.values()) {
      const x = take(`5:${usageKey(r.u, nativeKeys)}`) || take(`4:${usageKey(r.u, legacyNativeKeys)}`);
      if (x) { x.used = true; covered.add(r.key); } else left.push(r);
    }
    const timed = left.filter(r => r.ts != null).sort((a, b) => a.ts - b.ts);
    // Several cumulative rows can have the same timestamp. SQLite orders those ties by
    // event key. Match the entire millisecond before advancing the record cursor, so a
    // charged single request cannot hide the interval of another row in the same group.
    let from = 0;
    for (let i = 0; i < rows.length;) {
      const ts = rows[i].row.ts;
      const group = [];
      do {
        const { row, used } = rows[i++];
        if (!used && sizeOf(row)) group.push(row);
      } while (i < rows.length && rows[i].row.ts === ts);
      if (ts == null) { if (group.length) partial = true; continue; }
      const start = from;
      while (from < timed.length && timed[from].ts <= ts) from++;
      if (!group.length) continue;
      const span = timed.slice(start, from);
      const sum = k => span.reduce((n, r) => n + num(r.u[k]), 0);
      const saved = k => group.reduce((n, r) => n + num(r[k]), 0);
      if (!span.length || sum('input_tokens') !== saved('input') + saved('cacheRead') + saved('cacheWrite')
          || sum('cached_input_tokens') !== saved('cacheRead') || sum('output_tokens') !== saved('output')
          || sum('reasoning_output_tokens') !== saved('reasoning')) partial = true;
      for (const r of span) covered.add(r.key);
    }
    // A record without a time cannot be placed: charged when any row is unaccounted for.
    if (left.some(r => r.ts == null) && rows.some(x => !x.used && sizeOf(x.row) > 0)) { partial = true; for (const r of left) if (r.ts == null) covered.add(r.key); }
    return { ok: true, covered, partial, records: records.size };
  } catch (err) { return { ok: false, reason: err.message, covered, partial: true, records: 0 }; }
  finally { if (fd != null) fs.closeSync(fd); }
}

export function estimateCost(event, rates) {
  // Claude interruptions and API errors can emit synthetic messages with no usage.
  if (keys.every(k => num(event[k]) === 0)) return 0;
  if (rates?.tiers?.length) {
    const input = event.input + event.cacheRead + event.cacheWrite;
    for (const tier of [...rates.tiers].sort((a,b) => a.inputTokensAbove - b.inputTokensAbove)) {
      if (input <= tier.inputTokensAbove) break;
      // Below the first threshold every request in a delta qualifies for base rates.
      // Above it, the delta alone cannot tell which requests qualify for higher rates.
      if (event.source === 'codex transcript' && !event.requestUsage) return null;
      rates = { ...rates, ...tier };
    }
  }
  if (!rates || !['input', 'output', 'cacheRead', 'cacheWrite'].every(k => event[k] === 0 || Number.isFinite(rates[k]) && rates[k] >= 0)) return null;
  const longWrite = Math.min(event.cacheWrite, num(event.cacheWrite1h));
  if (longWrite && !Number.isFinite(rates.input)) return null;
  const base = ['input', 'output', 'cacheRead', 'cacheWrite'].reduce((n, k) => n + event[k] * (rates[k] || 0) / 1e6, 0);
  // Same long-lived cache adjustment used by the model catalog's cost calculator.
  return base + (longWrite ? longWrite * (rates.input * 2 - rates.cacheWrite) / 1e6 : 0);
}

const coverageOf = (rows, partial) => !rows.length ? 'unavailable' : partial ? 'partial' : 'complete';
const joinCoverage = (...c) => c.every(x => x === 'unavailable') ? 'unavailable' : c.some(x => x !== 'complete') ? 'partial' : 'complete';

export class Usage {
  constructor(hub, { rates = () => null } = {}) {
    this.hub = hub; this.rates = (agent, model) => rates(agent, model) ?? publishedUsageRates(agent, model);
    this.offset = 0; this.liveOffset = 0; this.cache = new Map(); this.runCache = new Map();
    this.parentOf = new Map();      // a native worker's usage key -> its session (for cache invalidation)
    this.replays = new Map();       // `${sid}\0${file}` -> legacy rows that file contributed to sid, as of a cursor position
    this.claudeScans = new Map();   // Claude session id -> its subagent files as last listed
    this.childOffsets = new Map();  // session id -> rotation through its native workers
    this.legacyChildren = new Map(); // session id -> Codex child files it read itself before children were told apart
    this.covers = new Map();        // `${key}\0${file}` -> legacyCoverage() of a file being re-read with request records
    this.links = new SpawnLinks();  // Claude transcripts scanned for the Agent calls that spawned workers (worker-tree.mjs)
    const db = hub.db.db;
    this.getCursor = db.prepare('SELECT data FROM usage_cursors WHERE session_id = ? AND file = ?');
    this.putCursor = db.prepare('INSERT INTO usage_cursors VALUES (?, ?, ?) ON CONFLICT(session_id,file) DO UPDATE SET data=excluded.data');
    this.put = db.prepare("INSERT INTO usage_events (session_id,event_key,ts,model,run_id,role,data) VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id,event_key) DO UPDATE SET data=excluded.data WHERE json_extract(excluded.data, '$.source') = 'claude transcript'");
    this.memberships = db.prepare('SELECT run_id AS runId, role, bound_at AS start, unbound_at AS end FROM run_sessions WHERE session_id = ? ORDER BY bound_at DESC');
    this.cursorsOf = db.prepare('SELECT file, data FROM usage_cursors WHERE session_id = ?');
    this.childRange = db.prepare('SELECT session_id AS sessionId, data FROM usage_events WHERE session_id >= ? AND session_id < ?');
    this.childCursorRange = db.prepare('SELECT session_id AS sessionId, data FROM usage_cursors WHERE session_id >= ? AND session_id < ?');
    this.replayBytes = REPLAY_BYTES;
  }
  refreshPrices() { this.cache.clear(); this.runCache.clear(); }
  /** A native child of `sid` changed its usage: its session totals are stale. */
  childChanged(sid) { this.cache.delete(sid); this.runCache.clear(); }
  /** A native child of `sid` sent a hook: list its worker files again even if the parent's transcript did not grow. */
  childSeen(sid) { this.claudeScans.delete(sid); this.childChanged(sid); }
  attribution(sid, ts) {
    if (ts == null) return null;
    const found = this.memberships.all(sid).filter(m => ts >= m.start && (m.end == null || ts < m.end));
    // The comparison parent's membership includes its children. Store the most specific membership once.
    return found.sort((a, b) => Number(!!this.hub.runs[b.runId]?.parentRunId) - Number(!!this.hub.runs[a.runId]?.parentRunId))[0] || null;
  }
  record(sid, agent, ev) {
    const a = this.attribution(sid, ev.ts);
    const rates = this.rates(agent, ev.model);
    const cost = estimateCost(ev, rates);
    this.put.run(sid, ev.key, ev.ts, ev.model, a?.runId || null, a?.role || null, JSON.stringify({ ...ev, cost, rates: cost == null ? null : rates, attribution: a ? 'time-window' : null }));
    this.cache.delete(sid); this.runCache.clear();
    const parent = this.parentOf.get(sid); if (parent) this.cache.delete(parent);
  }
  /**
   * Read new usage from one transcript into `key`. By default the session's own transcript; a native
   * worker passes its own key, file and owner (`owner` is the thread the file must belong to, `root`
   * the session it must descend from).
   */
  collect(s, { key = s.id, file = s.transcriptPath, owner = nativeOf(s, s.id), root = null, sidechain = false } = {}) {
    if (!file) return;
    // A Codex rollout names its thread in its first line: never read another thread's file as this one's.
    if (s.agent === 'codex') { const o = transcriptOwner('codex', file); if (o && (o.id !== owner || (root && !childOf('codex', o, root)))) return; }
    let fd;
    try {
      const stat = fs.statSync(file);
      const before = JSON.parse(this.getCursor.get(key, file)?.data || '{}');
      let c = before;
      const ino = String(stat.ino);
      fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(Math.min(512, stat.size)); fs.readSync(fd, head, 0, head.length, 0);
      const headHash = hash(head.subarray(0, Math.min(c.headLen || head.length, head.length)).toString('base64'));
      const reset = c.ino !== ino || stat.size < (c.pos || 0) || (c.headHash && c.headHash !== headHash);
      // A Codex file read before request records were counted may hold records its cumulative rows
      // already charged. Re-read it once from the start, charging only the records no stored row covers
      // (legacyCoverage); again after any rotation, since those rows stay on record with their saved prices.
      let legacy = s.agent === 'codex' && (!!before.legacyRows || (before.pos > 0 && !before.reader));
      if (legacy && !before.legacyRows && !reset && !mentions(fd, stat.size, '"token_usage_record"')) legacy = false;
      if (reset) c = { pos: 0, partial: !!c.pos, fork: !!c.pos };
      else if (legacy && !before.reader) c = { pos: 0 };
      if (legacy && !c.pos) Object.assign(c, { legacyRows: true, upgrade: true, upgradeUntil: stat.size });
      c.reader = READER;
      if (c.pos === stat.size && c.updatedAt) { if (!before.reader) this.putCursor.run(key, file, JSON.stringify(c)); return; }
      const coverId = `${key}\0${file}`;
      let cover = null;
      if (c.upgrade) {
        cover = this.covers.get(coverId);
        if (!cover) {
          const excluded = this.reconcile(key).excluded; // rows taken from another thread's file match none of this one's requests
          const stored = this.rows(key).filter(r => r.source === 'codex transcript' && !r.record && !excluded.has(r.key));
          cover = legacyCoverage(file, owner, stored, { maxBytes: this.replayBytes });
          // Too large to replay: records up to the last stored row's time are taken as charged.
          cover.chargedUntil = stored.reduce((t, r) => Math.max(t, r.ts || 0), 0);
          this.covers.set(coverId, cover);
        }
        if (cover.partial) c.preNative = true;
      }
      c.nativeId = owner;
      if (sidechain) c.sidechain = true;
      const pos = c.pos || 0;
      const b = Buffer.alloc(Math.min(8 * 1024 * 1024, stat.size - pos));
      fs.readSync(fd, b, 0, b.length, pos);
      let end = b.lastIndexOf(10);
      if (end < 0 && b.length && pos + b.length < stat.size) { c.skipping = true; c.partial = true; end = b.length - 1; }
      if (end < 0 && c.updatedAt) { if (!before.reader && c === before) this.putCursor.run(key, file, JSON.stringify(c)); return; }
      const lines = end < 0 ? [] : b.subarray(0, end + 1).toString('utf8').split('\n');
      if (c.skipping && b.includes(10)) { lines.shift(); c.skipping = false; }
      this.hub.db.tx(() => {
        if (!c.skipping) for (const line of lines) {
          if (!line.trim()) continue;
          let d; try { d = JSON.parse(line); } catch { c.partial = true; continue; }
          const ev = usageEvent(s.agent, d, c);
          if (ev && cover && d.type === 'token_usage_record' && (cover.ok ? cover.covered.has(ev.key) : ev.ts == null || ev.ts <= cover.chargedUntil)) continue;
          if (ev) { if (ev.ts == null) c.partial = true; this.record(key, s.agent, ev); }
        }
        c.pos = pos + end + 1; c.ino = ino; c.size = stat.size; c.updatedAt = Date.now();
        if (c.upgrade && c.pos >= c.upgradeUntil) { delete c.upgrade; delete c.upgradeUntil; this.covers.delete(coverId); }
        c.headLen = Math.min(512, stat.size); c.headHash = hash(head.toString('base64'));
        this.putCursor.run(key, file, JSON.stringify(c));
      });
      this.cache.delete(key); this.runCache.clear();
      const parent = this.parentOf.get(key); if (parent) this.cache.delete(parent);
      return true;
    } catch (err) { this.lastError = err.message; }
    finally { if (fd != null) fs.closeSync(fd); }
  }

  /** Codex threads spawned under `threadId`, at any depth, known as helper sessions (not Guardian or other reviewers). */
  codexDescendants(threadId) {
    const all = Object.values(this.hub.sessions || {});
    // Rebuilt at most once a second, and as soon as a session is added (a worker found later reaches its parent's totals: childSig).
    if (!this.codexIndex || Date.now() - this.codexIndex.at > 1000 || this.codexIndex.n !== all.length) {
      const map = new Map();
      for (const x of all) {
        if (x.agent !== 'codex' || !x.helper || !x.parentThreadId || !/^thread_spawn/.test(x.helperKind || '')) continue;
        if (!map.has(x.parentThreadId)) map.set(x.parentThreadId, []);
        map.get(x.parentThreadId).push(x);
      }
      this.codexIndex = { at: Date.now(), n: all.length, map };
    }
    const out = []; const seen = new Set([threadId]); const queue = [threadId];
    while (queue.length && out.length < 500) {
      for (const x of this.codexIndex.map.get(queue.shift()) || []) if (!seen.has(x.sessionId)) { seen.add(x.sessionId); out.push(x); queue.push(x.sessionId); }
    }
    return out;
  }

  /** Native workers of a session with a local transcript: [{ key, id, file, owner, root, sidechain }]. */
  childSources(s, { scan = false } = {}) {
    if (!s || s.helper || !s.id) return [];
    const out = new Map();
    const add = (src) => { if (src.file && !out.has(src.key)) { out.set(src.key, src); this.parentOf.set(src.key, s.id); } };
    if (s.agent === 'codex') {
      for (const x of this.codexDescendants(s.sessionId)) add({ key: x.id, id: x.sessionId, file: x.transcriptPath, owner: x.sessionId });
      // Hook-named files are read only when their header places them under this session.
      for (const c of Object.values(s.children || {})) if (c.id !== 'unidentified') add({ key: `codex:${c.id}`, id: c.id, file: c.transcriptPath, owner: c.id, root: s.sessionId });
      for (const f of this.legacyChildren.get(s.id) || []) add({ key: `codex:${f.id}`, id: f.id, file: f.file, owner: f.id, root: s.sessionId });
    } else if (s.agent === 'claude' && s.transcriptPath) {
      let listed = this.claudeScans.get(s.id);
      if (scan) {
        let size = null; try { size = fs.statSync(s.transcriptPath).size; } catch { /* gone */ }
        if (!listed || listed.size !== size || Date.now() - listed.at > CLAUDE_RESCAN_MS) {
          listed = { at: Date.now(), size, ...claudeChildFiles(s.transcriptPath, s.sessionId) };
          this.claudeScans.set(s.id, listed);
        }
      }
      for (const f of listed?.files || []) add({ key: `${s.id}/${f.rel}`, id: f.rel.slice(f.rel.lastIndexOf('/') + 1).replace(/^agent-/, ''), file: f.file, owner: s.sessionId, sidechain: true });
    }
    return [...out.values()];
  }

  /** Read new usage of a few of a session's native workers (rotating). → true when something changed. */
  collectChildren(s, { maxFiles = CHILD_FILES_PER_PASS } = {}) {
    const sources = this.childSources(s, { scan: true });
    if (!sources.length) return false;
    const from = this.childOffsets.get(s.id) || 0; const n = Math.min(maxFiles, sources.length);
    let updated = false;
    for (let i = 0; i < n; i++) {
      const src = sources[(from + i) % sources.length];
      if (this.collect({ id: src.key, agent: s.agent, sessionId: src.owner }, { key: src.key, file: src.file, owner: src.owner, root: src.root || null, sidechain: !!src.sidechain })) updated = true;
    }
    this.childOffsets.set(s.id, (from + n) % sources.length);
    if (updated) this.childChanged(s.id);
    return updated;
  }

  tick(limit = 8) {
    const sessions = Object.values(this.hub.sessions).filter(s => s.transcriptPath && !s.helper);
    const activeRuns = Object.values(this.hub.runs).filter(r => ['running','starting','paused'].includes(r.status));
    const live = new Set(activeRuns.flatMap(r => Object.values(r.bindings)));
    const active = sessions.filter(s => live.has(s.id));
    const foreground = Array.from({length:Math.min(Math.floor(limit / 2), active.length)}, (_,i) => active[(this.liveOffset+i)%active.length]);
    const rest = Array.from({length:Math.min(limit - foreground.length, sessions.length)}, (_,i) => sessions[(this.offset+i)%sessions.length]);
    const updated = new Set();
    for (const s of new Set([...foreground,...rest])) {
      let changed = !!this.collect(s);
      try { if (this.collectChildren(s)) changed = true; } catch (err) { this.lastError = err.message; }
      if (changed) { updated.add(s.id); this.hub.emit?.('session',s); }
    }
    if (updated.size) for (const r of activeRuns) if (Object.values(r.bindings).some(sid => updated.has(sid))) this.hub.flows?.touch(r);
    this.liveOffset = active.length ? (this.liveOffset+foreground.length)%active.length : 0;
    this.offset = sessions.length ? (this.offset+rest.length)%sessions.length : 0;
  }
  rows(sid) { return this.hub.db.db.prepare('SELECT model, run_id AS runId, role, data FROM usage_events WHERE session_id = ?').all(sid).map(r => ({ ...JSON.parse(r.data), runId: r.runId, role: r.role })); }
  totals(rows) {
    const t = { ...empty(), total: 0, estimatedCost: null, pricedCost: 0, unpricedEvents: 0, recoveredEvents: 0, events: rows.length, models: {}, rateSources: {} };
    for (const r of rows) {
      for (const k of keys) t[k] += num(r[k]);
      const name = r.model || 'unknown';
      const m = t.models[name] ||= { ...empty(), events: 0, estimatedCost: 0, unpricedEvents: 0 };
      for (const k of keys) m[k] += num(r[k]);
      m.events++;
      const zero = keys.every(k => num(r[k]) === 0);
      let cost = zero ? 0 : r.cost;
      let source = zero ? null : r.source === 'hub request' ? 'provider-reported' : r.rates?.source || (cost != null ? 'saved estimate' : null);
      if (cost == null && r.model) {
        // Previously unpriced events retain their token counts. Price them on read so
        // an updated catalog also fixes finished sessions without replaying transcripts.
        const agent = r.source === 'codex transcript' ? 'codex' : r.source === 'claude transcript' ? 'claude' : null;
        const rates = agent ? this.rates(agent, r.model) : null;
        if (agent) cost = estimateCost(r, rates);
        if (cost != null) { t.recoveredEvents++; source = rates?.source || 'read-time rates'; }
      }
      if (cost == null) { t.unpricedEvents++; m.unpricedEvents++; m.estimatedCost = null; }
      else {
        t.pricedCost += cost; if (m.estimatedCost != null) m.estimatedCost += cost;
        if (source) t.rateSources[source] = (t.rateSources[source] || 0) + 1;
      }
    }
    t.total = t.input + t.cacheRead + t.cacheWrite + t.output;
    if (t.events && !t.unpricedEvents) t.estimatedCost = t.pricedCost;
    t.unpricedModels = Object.keys(t.models).filter(m => t.models[m].unpricedEvents);
    return t;
  }

  /**
   * Rows a Codex session's own cursors took from files owned by other threads before native children
   * were told apart (a child's hook could hand its parent the child's rollout). They are identified by
   * replaying the old reader over the same bytes; a file that cannot be replayed leaves the totals
   * partial instead of guessed. Read only.
   */
  reconcile(sid, s = this.hub.sessions?.[sid], cursors = this.cursorsOf.all(sid)) {
    const out = { own: [], excluded: new Set(), moved: new Set(), movedFrom: new Map(), files: 0, unreconciled: 0, unreconciledChildren: new Set() };
    const agent = s?.agent || agentOf(sid); const native = nativeOf(s, sid);
    const children = [];
    for (const row of cursors) {
      const c = JSON.parse(row.data);
      const o = agent === 'codex' ? transcriptOwner('codex', row.file) : null;
      if (!o || o.id === native) { out.own.push(c); continue; }
      if (!c.pos) continue;
      out.files++;
      const childOf = o.root === native || o.parentId === native;
      if (childOf && validChildId(o.id)) children.push({ id: o.id, file: row.file });
      const id = `${sid}\0${row.file}`;
      let r = this.replays.get(id);
      if (!r || r.pos !== c.pos || r.headHash !== c.headHash) { r = { pos: c.pos, headHash: c.headHash, ...replayLegacyKeys('codex', row.file, native, c, { maxBytes: this.replayBytes, recordsOf: o.id }) }; this.replays.set(id, r); }
      if (!r.ok) { out.unreconciled++; if (childOf) out.unreconciledChildren.add(`codex:${o.id}`); continue; }
      // With request records the child's own usage is read exactly from the same file; without them these rows are the only copy.
      for (const k of r.keys) { out.excluded.add(k); if (childOf && !r.records) { out.moved.add(k); out.movedFrom.set(k, `codex:${o.id}`); } }
    }
    if (children.length) this.legacyChildren.set(sid, children); else this.legacyChildren.delete(sid);
    return out;
  }

  /** What a session's children totals were computed from: a worker found later (by discovery or a new listing) makes them stale. */
  childSig(s) {
    if (!s || s.helper) return '';
    return `${this.claudeScans.get(s.id)?.at || ''}\n${this.childSources(s).map(x => `${x.key}\0${x.file}`).join('\n')}`;
  }

  /** Direct, native-children and combined totals of one session. Each request is counted once, under the thread that made it. */
  session(sid) {
    const s = this.hub.sessions?.[sid];
    const sig = sid === 'hub' ? '' : this.childSig(s);
    const hit = this.cache.get(sid);
    if (hit && hit.sig === sig) return hit.out;
    const all = this.rows(sid);
    const rec = this.reconcile(sid, s);
    const rows = rec.excluded.size ? all.filter(r => !rec.excluded.has(r.key)) : all;
    const ownPartial = rec.own.some(cursorPartial) || rec.unreconciled > 0;
    const updatedAt = Math.max(0, ...rec.own.map(c => c.updatedAt || 0), ...rows.map(r => r.ts || 0)) || null;
    const out = { ...this.totals(rows), ...(sid === 'hub' ? {scope:'hub',scopeLabel:'Shared Hub requests'} : directScope), coverage: coverageOf(rows, ownPartial), updatedAt, source: sid === 'hub' ? 'hub requests' : 'provider transcripts', costLabel: 'Estimated API cost; not your subscription bill' };
    if (rec.files) out.attribution = { foreignFiles: rec.files, reconciledEvents: all.length - rows.length, unreconciledFiles: rec.unreconciled, note: 'Rows read from a native child\'s transcript before children were told apart are excluded here and counted with the children when they can be identified.' };
    if (sid !== 'hub') {
      const kids = this.children(sid, s, rec, all, rows);
      if (kids) {
        out.children = kids;
        // A worker can carry the final sample of a request the parent only saw in progress.
        // Preserve the direct transcript and the historical largest-copy rule for combined usage.
        const combined = perRequest([...rows, ...kids.copies]);
        delete kids.copies;
        out.combined = { ...this.totals(combined), ...treeScope, coverage: joinCoverage(out.coverage, kids.coverage) };
        const originals = new Map(rows.map(row => [row.key, row]));
        const final = combined.filter(row => {
          const first = originals.get(row.key);
          return first && first !== row && (first.model !== row.model || first.cost !== row.cost || keys.some(k => num(first[k]) !== num(row[k])));
        });
        if (final.length) {
          const a = this.totals(final.map(row => originals.get(row.key)));
          const b = this.totals(final);
          const pricedCost = b.pricedCost - a.pricedCost;
          out.reconciliation = { requests: final.length, events: 0, total: b.total - a.total, pricedCost,
            estimatedCost: a.estimatedCost == null || b.estimatedCost == null ? null : pricedCost };
        }
      }
    }
    this.cache.set(sid, { sig, out }); return out;
  }

  /**
   * Native-children totals of a session, or null when it has none on record. A worker not read yet
   * (or not to the end), one named by a hook without a readable file and a truncated listing leave
   * them partial. Keep duplicate parent requests in `copies` for combined totals only.
   */
  children(sid, s, rec, all, direct) {
    const agent = s?.agent || agentOf(sid);
    const workers = new Set(); const hooked = new Set();
    let rows = []; let partial = rec.unreconciled > 0;
    for (const c of Object.values(s?.children || {})) if (c.id !== 'unidentified') hooked.add(c.id); else partial = true;
    if (agent === 'claude') {
      // Claude workers are keyed under their session: `<session>/<path under subagents/>`.
      const lo = `${sid}/`; const hi = `${sid}0`;
      const workerOf = k => k.slice(k.lastIndexOf('/') + 1).replace(/^agent-/, '');
      for (const r of this.childRange.all(lo, hi)) rows.push(JSON.parse(r.data));
      const cursors = new Map(this.childCursorRange.all(lo, hi).map(r => [r.sessionId, JSON.parse(r.data)]));
      for (const [k, c] of cursors) { workers.add(workerOf(k)); if (cursorPartial(c)) partial = true; }
      const listed = this.claudeScans.get(sid);
      if (listed?.truncated) partial = true;
      for (const f of listed?.files || []) { const k = `${sid}/${f.rel}`; workers.add(workerOf(k)); if (!cursors.has(k)) partial = true; }
      for (const id of hooked) if (!workers.has(id)) { workers.add(id); partial = true; } // no file of its own found (yet)
    } else if (agent === 'codex' && s) {
      for (const id of hooked) workers.add(id);
      const sources = this.childSources(s);
      for (const src of sources) {
        if (rec.unreconciledChildren.has(src.key)) { partial = true; continue; } // its requests may already be in the direct total
        workers.add(src.id);
        rows.push(...this.rows(src.key));
        const cursors = this.cursorsOf.all(src.key).map(c => JSON.parse(c.data));
        if (!cursors.length || cursors.some(cursorPartial)) partial = true;
      }
      const readable = new Set(sources.map(x => x.id));
      for (const id of hooked) if (!readable.has(id)) partial = true;
    }
    if (rec.moved.size) { rows.push(...all.filter(r => rec.moved.has(r.key)).map(r => ({ ...r, attribution: 'legacy-parent-cursor' }))); partial = true; }
    if (!workers.size && !rows.length && !partial) return null;
    // Each request once: worker files can repeat each other's requests and the session's own.
    const own = new Set(direct.map(r => r.key));
    const copies = perRequest(rows);
    rows = copies.filter(r => !own.has(r.key));
    return { ...this.totals(rows), ...childScope, workers: workers.size, coverage: coverageOf(rows, partial), copies };
  }

  /** How completely a worker's file was read: 'unread' before its first read, else 'partial' or 'complete'. */
  workerCoverage(key) {
    const cursors = this.cursorsOf.all(key).map(c => JSON.parse(c.data));
    return !cursors.length ? 'unread' : cursors.some(cursorPartial) ? 'partial' : 'complete';
  }

  /** The session's native workers as a tree, each with its own and its subtree's usage (worker-tree.mjs). Read only. */
  workerTree(sid, opts) { return sessionWorkerTree(this, sid, opts); }

  run(run) {
    const cacheKey = JSON.stringify([run.id, run.status, run.history?.length, run.bindings]);
    if (this.runCache.has(cacheKey)) return this.runCache.get(cacheKey);
    const ids = new Set([run.id, ...Object.values(this.hub.runs).filter(r => r.parentRunId === run.id).map(r => r.id)]);
    // Read each event once, including roles whose session was subsequently swapped out.
    let rows = this.hub.db.db.prepare(`SELECT session_id AS sessionId, run_id AS runId, role, data FROM usage_events WHERE run_id IN (${[...ids].map(() => '?').join(',')})`).all(...ids).map(r => ({ ...JSON.parse(r.data), sessionId: r.sessionId, runId: r.runId, role: r.role }));
    // A role's rows taken from a native child's transcript are not the role's direct usage.
    const excluded = new Map([...new Set(rows.map(r => r.sessionId))].map(sid => [sid, this.reconcile(sid).excluded]));
    rows = rows.filter(r => !excluded.get(r.sessionId)?.has(r.key));
    const groups = new Map();
    const group = (role, sid) => {
      const key = JSON.stringify([role, sid]);
      if (!groups.has(key)) groups.set(key, { role, sid, rows: [] });
      return groups.get(key);
    };
    for (const [role, sid] of Object.entries(run.bindings)) group(role, sid);
    for (const row of rows) group(row.runId === run.id ? row.role : this.hub.runs[row.runId]?.parentRole || row.role, row.sessionId).rows.push(row);
    const sessions = [...groups.values()].map(({ role, sid, rows: own }) => ({ role, sessionId: sid, name: run.flow.roles[role]?.label || role, usage: { ...this.totals(own), ...directScope, coverage: own.length ? 'partial' : 'unavailable', attribution: 'time-window' }, lifetime: this.session(sid) }));
    const result = { ...this.totals(rows), ...directScope, sessions, coverage: rows.length ? 'partial' : 'unavailable', attribution: 'Time-window estimate; requests crossing run boundaries may be partial. Direct session lifetime remains separate; subagents are excluded.' };
    this.runCache.set(cacheKey, result); return result;
  }
  hubCall({ model, purpose, usage }) {
    const u = usage || {};
    const ev = { key: crypto.randomUUID(), ts: Date.now(), model, input: num(u.input), output: num(u.output), cacheRead: num(u.cacheRead), cacheWrite: num(u.cacheWrite), reasoning: 0, source: 'hub request', purpose, cost: Number.isFinite(u.cost?.total) ? u.cost.total : null };
    this.put.run('hub', ev.key, ev.ts, model, null, null, JSON.stringify(ev)); this.cache.delete('hub');
  }
}
