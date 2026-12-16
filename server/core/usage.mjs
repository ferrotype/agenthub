/** Durable provider usage, collected incrementally without starting or resuming any session. */
import fs from 'node:fs';
import crypto from 'node:crypto';
import { publishedUsageRates } from './usage-prices.mjs';
const hash = x => crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const num = v => Number.isFinite(v) && v >= 0 ? v : 0;
const keys = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning'];
const nativeKeys = ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'];
const directScope = { scope: 'direct-session', scopeLabel: 'Direct session usage; excludes subagents' };
const empty = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 });

/** state is checkpointed with the cursor, including Codex's cumulative baseline. */
export function usageEvent(agent, d, state) {
  const p = d.payload || {};
  if (d.type === 'session_meta') {
    const inherited = !!(state.nativeId && p.id && state.nativeId !== p.id);
    if (state.inherited && !inherited) { state.fork = true; state.total = null; }
    state.inherited = inherited;
    state.fork ||= !!(p.forked_from_id || p.forked_from || p.parent_thread_id); return null; }
  if (state.inherited) { state.partial = true; return null; }
  if (agent === 'claude' && state.nativeId && d.sessionId && state.nativeId !== d.sessionId) { state.partial = true; return null; }
  if (d.type === 'turn_context') { state.model = p.model || null; state.turn = p.turn_id || null; return null; }
  const ts = Date.parse(d.timestamp);
  if (agent === 'claude') {
    const m = d.message;
    if (d.type !== 'assistant' || !m?.usage || d.isSidechain) return null;
    const u = m.usage;
    return { key: m.id || d.requestId || d.uuid || hash([d.timestamp, m.model, u]), ts: Number.isFinite(ts) ? ts : null, model: m.model || null,
      input: num(u.input_tokens), cacheRead: num(u.cache_read_input_tokens), cacheWrite: num(u.cache_creation_input_tokens), cacheWrite1h: num(u.cache_creation?.ephemeral_1h_input_tokens), output: num(u.output_tokens), reasoning: 0,
      raw: u, source: 'claude transcript' };
  }
  if (d.type !== 'event_msg' || p.type !== 'token_count' || !p.info?.total_token_usage) return null;
  const total = p.info.total_token_usage;
  const previous = state.total;
  state.total = total;
  // A fork's first cumulative sample includes inherited history. Exclude it and disclose the missing baseline interval.
  if (state.fork && !previous) { state.partial = true; return null; }
  let u = {};
  let reset = false;
  for (const k of nativeKeys) {
    u[k] = num(total[k]) - num(previous?.[k]);
    if (u[k] < 0) reset = true;
  }
  if (reset) { state.partial = true; u = p.info.last_token_usage; if (!u) return null; }
  if (!u.input_tokens && !u.output_tokens) return null;
  const last = p.info.last_token_usage;
  const singleRequest = last && Number.isFinite(last.input_tokens) && Number.isFinite(last.output_tokens) && nativeKeys.every(k => num(last[k]) === num(u[k]));
  return { key: hash([d.timestamp, state.turn, total]), ts: Number.isFinite(ts) ? ts : null, model: state.model || null,
    input: Math.max(0, num(u.input_tokens) - num(u.cached_input_tokens)), cacheRead: num(u.cached_input_tokens), cacheWrite: 0,
    output: num(u.output_tokens), reasoning: num(u.reasoning_output_tokens), raw: total, requestUsage: singleRequest ? last : null, source: 'codex transcript' };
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

export class Usage {
  constructor(hub, { rates = () => null } = {}) {
    this.hub = hub; this.rates = (agent, model) => rates(agent, model) ?? publishedUsageRates(agent, model);
    this.offset = 0; this.liveOffset = 0; this.cache = new Map(); this.runCache = new Map();
    const db = hub.db.db;
    this.getCursor = db.prepare('SELECT data FROM usage_cursors WHERE session_id = ? AND file = ?');
    this.putCursor = db.prepare('INSERT INTO usage_cursors VALUES (?, ?, ?) ON CONFLICT(session_id,file) DO UPDATE SET data=excluded.data');
    this.put = db.prepare("INSERT INTO usage_events (session_id,event_key,ts,model,run_id,role,data) VALUES (?,?,?,?,?,?,?) ON CONFLICT(session_id,event_key) DO UPDATE SET data=excluded.data WHERE json_extract(excluded.data, '$.source') = 'claude transcript'");
    this.memberships = db.prepare('SELECT run_id AS runId, role, bound_at AS start, unbound_at AS end FROM run_sessions WHERE session_id = ? ORDER BY bound_at DESC');
  }
  refreshPrices() { this.cache.clear(); this.runCache.clear(); }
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
  }
  collect(s) {
    const file = s.transcriptPath;
    if (!file) return;
    let fd;
    try {
      const stat = fs.statSync(file);
      let c = JSON.parse(this.getCursor.get(s.id, file)?.data || '{}');
      const ino = String(stat.ino);
      fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(Math.min(512, stat.size)); fs.readSync(fd, head, 0, head.length, 0);
      const headHash = hash(head.subarray(0, Math.min(c.headLen || head.length, head.length)).toString('base64'));
      if (c.ino !== ino || stat.size < (c.pos || 0) || c.headHash && c.headHash !== headHash) c = { pos: 0, partial: !!c.pos, fork: !!c.pos };
      if (c.pos === stat.size && c.updatedAt) return;
      c.nativeId = s.sessionId || s.id.slice(s.id.indexOf(':') + 1);
      const pos = c.pos || 0;
      const b = Buffer.alloc(Math.min(8 * 1024 * 1024, stat.size - pos));
      fs.readSync(fd, b, 0, b.length, pos);
      let end = b.lastIndexOf(10);
      if (end < 0 && b.length && pos + b.length < stat.size) { c.skipping = true; c.partial = true; end = b.length - 1; }
      if (end < 0 && c.updatedAt) return;
      const lines = end < 0 ? [] : b.subarray(0, end + 1).toString('utf8').split('\n');
      if (c.skipping && b.includes(10)) { lines.shift(); c.skipping = false; }
      this.hub.db.tx(() => {
        if (!c.skipping) for (const line of lines) {
          if (!line.trim()) continue;
          let d; try { d = JSON.parse(line); } catch { c.partial = true; continue; }
          const ev = usageEvent(s.agent, d, c);
          if (ev) { if (ev.ts == null) c.partial = true; this.record(s.id, s.agent, ev); }
        }
        c.pos = pos + end + 1; c.ino = ino; c.size = stat.size; c.updatedAt = Date.now();
        c.headLen = Math.min(512, stat.size); c.headHash = hash(head.toString('base64'));
        this.putCursor.run(s.id, file, JSON.stringify(c));
      });
      this.cache.delete(s.id); this.runCache.clear();
      return true;
    } catch (err) { this.lastError = err.message; }
    finally { if (fd != null) fs.closeSync(fd); }
  }
  tick(limit = 8) {
    const sessions = Object.values(this.hub.sessions).filter(s => s.transcriptPath && !s.helper);
    const activeRuns = Object.values(this.hub.runs).filter(r => ['running','starting','paused'].includes(r.status));
    const live = new Set(activeRuns.flatMap(r => Object.values(r.bindings)));
    const active = sessions.filter(s => live.has(s.id));
    const foreground = Array.from({length:Math.min(Math.floor(limit / 2), active.length)}, (_,i) => active[(this.liveOffset+i)%active.length]);
    const rest = Array.from({length:Math.min(limit - foreground.length, sessions.length)}, (_,i) => sessions[(this.offset+i)%sessions.length]);
    const updated = new Set();
    for (const s of new Set([...foreground,...rest])) if (this.collect(s)) { updated.add(s.id); this.hub.emit?.('session',s); }
    if (updated.size) for (const r of activeRuns) if (Object.values(r.bindings).some(sid => updated.has(sid))) this.hub.flows?.touch(r);
    this.liveOffset = active.length ? (this.liveOffset+foreground.length)%active.length : 0;
    this.offset = sessions.length ? (this.offset+rest.length)%sessions.length : 0;
  }
  rows(sid) { return this.hub.db.db.prepare('SELECT model, run_id AS runId, role, data FROM usage_events WHERE session_id = ?').all(sid).map(r => ({ ...JSON.parse(r.data), runId: r.runId, role: r.role })); }
  totals(rows) {
    const t = { ...empty(), total: 0, estimatedCost: null, pricedCost: 0, unpricedEvents: 0, events: rows.length, models: {} };
    for (const r of rows) {
      for (const k of keys) t[k] += num(r[k]);
      const name = r.model || 'unknown';
      const m = t.models[name] ||= { ...empty(), events: 0, estimatedCost: 0, unpricedEvents: 0 };
      for (const k of keys) m[k] += num(r[k]);
      m.events++;
      let cost = keys.every(k => num(r[k]) === 0) ? 0 : r.cost;
      if (cost == null && r.model) {
        // Previously unpriced events retain their token counts. Price them on read so
        // an updated catalog also fixes finished sessions without replaying transcripts.
        const agent = r.source === 'codex transcript' ? 'codex' : r.source === 'claude transcript' ? 'claude' : null;
        if (agent) cost = estimateCost(r, this.rates(agent, r.model));
      }
      if (cost == null) { t.unpricedEvents++; m.unpricedEvents++; m.estimatedCost = null; }
      else { t.pricedCost += cost; if (m.estimatedCost != null) m.estimatedCost += cost; }
    }
    t.total = t.input + t.cacheRead + t.cacheWrite + t.output;
    if (t.events && !t.unpricedEvents) t.estimatedCost = t.pricedCost;
    return t;
  }
  session(sid) {
    if (this.cache.has(sid)) return this.cache.get(sid);
    const rows = this.rows(sid);
    const cursors = this.hub.db.db.prepare('SELECT data FROM usage_cursors WHERE session_id = ?').all(sid).map(r => JSON.parse(r.data));
    const out = { ...this.totals(rows), ...(sid === 'hub' ? {scope:'hub',scopeLabel:'Shared Hub requests'} : directScope), coverage: !rows.length ? 'unavailable' : cursors.some(c => c.partial || c.pos < c.size) ? 'partial' : 'complete', updatedAt: Math.max(0, ...cursors.map(c => c.updatedAt || 0), ...rows.map(r => r.ts || 0)) || null, source: sid === 'hub' ? 'hub requests' : 'provider transcripts', costLabel: 'Estimated API cost; not your subscription bill' };
    this.cache.set(sid, out); return out;
  }
  run(run) {
    const cacheKey = JSON.stringify([run.id, run.status, run.history?.length, run.bindings]);
    if (this.runCache.has(cacheKey)) return this.runCache.get(cacheKey);
    const ids = new Set([run.id, ...Object.values(this.hub.runs).filter(r => r.parentRunId === run.id).map(r => r.id)]);
    // Read each event once, including roles whose session was subsequently swapped out.
    const rows = this.hub.db.db.prepare(`SELECT session_id AS sessionId, run_id AS runId, role, data FROM usage_events WHERE run_id IN (${[...ids].map(() => '?').join(',')})`).all(...ids).map(r => ({ ...JSON.parse(r.data), sessionId: r.sessionId, runId: r.runId, role: r.role }));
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
