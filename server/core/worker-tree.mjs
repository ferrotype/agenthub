/**
 * The tree of one session's native workers (Codex spawned threads, Claude Code subagents and workflow
 * workers), each with its own usage and its subtree's. Read only: it uses the usage rows the reader
 * already stored, small metadata files, and, within a byte budget, the transcripts that spawned the
 * workers. It starts, resumes or writes nothing.
 *
 * Numbers. Every request is attributed to exactly one node: to the session when its own transcript
 * has it, otherwise to the worker whose copy is final (the largest streamed sample, as the session's
 * `combined` total picks it). When a worker has the final sample of a parent request, a separate
 * adjustment adds the difference without counting another request. A node's combined figure is its
 * direct figure plus its children's combined figures. Expanding a row never changes a total.
 * Copies held by other workers are reported as `repeated`.
 *
 * Parents. A worker is nested only under the parent its evidence names: a Claude worker's
 * `.meta.json` (`parentAgentId`, else a first-level worker whose `toolUseId` the spawning transcript
 * can confirm), its workflow run folder, a Codex rollout header's parent thread, Codex discovery or a
 * hook. Anything else goes under "Parent unknown", inside the session: counted in the session's
 * combined total and in no worker's. A link that would close a cycle is dropped the same way.
 *
 * Privacy. Identity, state, times and figures only. No prompt, tool input, tool result or reasoning
 * is returned; a Claude worker's label is the short description its parent gave the Agent call, and
 * a Codex worker's its nickname or role from the rollout header, clipped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { validId } from './native-children.mjs';

export const ROOT = '';                  // parent of a first-level worker
export const UNKNOWN = 'unknown';        // node id of the "Parent unknown" group
export const MAX_NODES = 1000;           // workers shown one by one; any more are summed in one row
export const LINK_BUDGET = 32 * 1024 * 1024; // bytes of spawning transcripts read per tree, across files
const LINK_CHUNK = 8 * 1024 * 1024;
const LINK_FILES = 64;                   // spawning transcripts whose scan position is kept
const LINKS_PER_FILE = 5000;
const META_BYTES = 64 * 1024;
const HEADER_BYTES = 64 * 1024;
const WORKFLOW_BYTES = 2 * 1024 * 1024;
const CACHE = 4000;
const parts = ['input', 'cacheRead', 'cacheWrite', 'output', 'reasoning'];
const num = (v) => (Number.isFinite(v) && v >= 0 ? v : 0);
const sizeOf = (r) => parts.reduce((n, k) => n + num(r[k]), 0);
const clip = (v, n) => (typeof v === 'string' && v.trim() ? v.replace(/\s+/g, ' ').trim().slice(0, n) : null);
const time = (v) => { const t = typeof v === 'number' ? v : Date.parse(v); return Number.isFinite(t) && t > 0 ? t : null; };
const latest = (...xs) => xs.reduce((m, x) => (x != null && (m == null || x > m) ? x : m), null);
const earliest = (...xs) => xs.reduce((m, x) => (x != null && (m == null || x < m) ? x : m), null);

/** The first `max` bytes of a regular file (never a link). → { text, st, whole } or null. */
function head(file, max) {
  let st; try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(Math.min(max, st.size));
    const got = fs.readSync(fd, b, 0, b.length, 0);
    return { text: b.toString('utf8', 0, got), st, whole: got >= st.size };
  } catch { return null; } finally { if (fd != null) fs.closeSync(fd); }
}

const cache = new Map(); // file -> { sig, value }
function cached(kind, file, max, parse) {
  let st; try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  const sig = `${kind}:${st.ino}:${st.size}:${st.mtimeMs}`;
  const hit = cache.get(file);
  if (hit?.sig === sig) return hit.value;
  let value;
  if (st.size > max) value = { tooLarge: true };
  else { const h = head(file, max); value = h?.whole ? parse(h.text) : { unreadable: true }; }
  if (cache.size >= CACHE) cache.clear();
  cache.set(file, { sig, value });
  return value;
}
const usable = (m) => !!m && !m.tooLarge && !m.unreadable;

/**
 * A Claude worker's own metadata, `agent-<id>.meta.json` beside its transcript: what the runtime
 * recorded when it spawned the worker. null when there is none; `{ unreadable }` or `{ tooLarge }`.
 */
export function claudeWorkerMeta(file) {
  if (typeof file !== 'string' || !file.endsWith('.jsonl')) return null;
  return cached('claude-meta', `${file.slice(0, -'.jsonl'.length)}.meta.json`, META_BYTES, (text) => {
    let d; try { d = JSON.parse(text); } catch { return { unreadable: true }; }
    if (!d || typeof d !== 'object' || Array.isArray(d)) return { unreadable: true };
    return {
      agentType: clip(d.agentType, 80), label: clip(d.description, 80), model: clip(d.model, 80),
      depth: Number.isInteger(d.spawnDepth) && d.spawnDepth >= 0 ? d.spawnDepth : null,
      toolUseId: validId(d.toolUseId) ? d.toolUseId : null,
      parentAgentId: validId(d.parentAgentId) ? d.parentAgentId : null,
      finished: d.finished === true, stoppedByUser: d.stoppedByUser === true,
    };
  });
}

/** A Claude workflow run's record, `<session>/workflows/<run>.json`: name, status, timing, worker count. */
export function claudeWorkflowMeta(sessionFolder, runId) {
  if (typeof sessionFolder !== 'string' || !validId(runId)) return null;
  return cached('claude-workflow', path.join(sessionFolder, 'workflows', `${runId}.json`), WORKFLOW_BYTES, (text) => {
    let d; try { d = JSON.parse(text); } catch { return { unreadable: true }; }
    if (!d || typeof d !== 'object' || Array.isArray(d)) return { unreadable: true };
    const startedAt = time(d.startTime) || time(d.timestamp);
    return {
      name: clip(d.workflowName, 80), status: clip(d.status, 40), startedAt,
      endedAt: startedAt && Number.isFinite(d.durationMs) && d.durationMs >= 0 ? startedAt + d.durationMs : null,
      agentCount: Number.isInteger(d.agentCount) && d.agentCount >= 0 ? d.agentCount : null, model: clip(d.defaultModel, 80),
    };
  });
}

/** A Codex rollout header (its first line): the thread, its root session, its parent and how it was spawned. */
export function codexSpawnMeta(file) {
  if (typeof file !== 'string' || !file) return null;
  let st; try { st = fs.lstatSync(file); } catch { return null; }
  if (!st.isFile()) return null;
  const sig = `codex-head:${st.ino}`;
  const hit = cache.get(`${file}\0head`);
  if (hit?.sig === sig) return hit.value;
  const h = head(file, HEADER_BYTES);
  let value = null;
  const line = h?.text.split('\n')[0];
  if (line && (h.text.includes('\n') || h.whole)) {
    try {
      const d = JSON.parse(line); const p = d.payload || {};
      if (d.type === 'session_meta' && validId(p.id)) {
        const spawn = p.source?.subagent?.thread_spawn;
        const parent = [p.parent_thread_id, spawn?.parent_thread_id].find(validId) || null;
        value = {
          id: p.id, root: validId(p.session_id) ? p.session_id : null, parentId: parent, spawned: !!spawn,
          depth: Number.isInteger(spawn?.depth) ? spawn.depth : null,
          nickname: clip(spawn?.agent_nickname, 80), role: clip(spawn?.agent_role, 80), path: clip(spawn?.agent_path, 160),
          startedAt: time(p.timestamp) || time(d.timestamp),
        };
      }
    } catch { /* not a rollout header */ }
  }
  if (cache.size >= CACHE) cache.clear();
  cache.set(`${file}\0head`, { sig, value });
  return value;
}

/**
 * Which Claude workers a transcript spawned, read incrementally: each Agent call's result names the
 * worker (`toolUseResult.agentId`) and answers the call (`tool_use_id`). Only those ids and the
 * result's status are kept. `budget.left` caps the bytes read by one tree across all files; a file
 * not read to the end yet answers `done: false`.
 */
export class SpawnLinks {
  constructor({ maxFiles = LINK_FILES, chunk = LINK_CHUNK } = {}) { this.files = new Map(); this.maxFiles = maxFiles; this.chunk = chunk; }
  read(file, budget) {
    if (typeof file !== 'string' || !file) return null;
    let st; try { st = fs.lstatSync(file); } catch { return null; }
    if (!st.isFile()) return null;
    let c = this.files.get(file);
    if (!c || c.ino !== st.ino || st.size < c.pos) c = { ino: st.ino, pos: 0, skipping: false, byAgent: new Map(), byToolUse: new Map() };
    this.files.delete(file); this.files.set(file, c);
    while (this.files.size > this.maxFiles) this.files.delete(this.files.keys().next().value);
    let fd;
    try {
      while (c.pos < st.size) {
        const len = Math.min(this.chunk, st.size - c.pos);
        if (len > budget.left) break;
        fd ??= fs.openSync(file, 'r');
        const b = Buffer.alloc(len);
        const got = fs.readSync(fd, b, 0, len, c.pos);
        if (got <= 0) break;
        budget.left -= got;
        const end = b.lastIndexOf(10, got - 1);
        if (end < 0) {
          if (got < this.chunk) break; // the last line is still being written
          c.pos += got; c.skipping = true; continue; // a line longer than a chunk cannot be a small tool result line
        }
        let start = 0;
        if (c.skipping) { start = b.indexOf(10) + 1; c.skipping = false; }
        for (const line of b.toString('utf8', start, end).split('\n')) this.note(c, line);
        c.pos += end + 1;
      }
    } catch { /* unreadable now: what was read stays */ } finally { if (fd != null) fs.closeSync(fd); }
    return { byAgent: c.byAgent, byToolUse: c.byToolUse, done: c.pos >= st.size };
  }
  note(c, line) {
    if (!line.includes('"toolUseResult"') || !line.includes('"agentId"')) return;
    let d; try { d = JSON.parse(line); } catch { return; }
    const r = d?.toolUseResult;
    if (!r || typeof r !== 'object' || !validId(r.agentId)) return;
    const block = Array.isArray(d.message?.content) ? d.message.content.find((x) => x?.type === 'tool_result' && validId(x.tool_use_id)) : null;
    if (c.byAgent.size >= LINKS_PER_FILE && !c.byAgent.has(r.agentId)) return;
    const prev = c.byAgent.get(r.agentId);
    c.byAgent.set(r.agentId, { toolUseId: block?.tool_use_id || prev?.toolUseId || null, status: clip(r.status, 40) || prev?.status || null, ts: time(d.timestamp) || prev?.ts || null });
    if (block) c.byToolUse.set(block.tool_use_id, r.agentId);
  }
}

const FLAGS = {
  'parent-unknown': { warn: true, text: 'No evidence names its parent: it belongs to this session, but which worker spawned it is unknown.' },
  'parent-missing': { warn: true, text: 'Its evidence names a parent that is not among this session’s workers.' },
  'parent-ambiguous': { warn: true, text: 'Its evidence names a parent id that more than one worker file carries.' },
  cycle: { warn: true, text: 'Its parent link would close a loop, so it is shown under Parent unknown.' },
  'no-transcript': { warn: true, text: 'Named by a hook, but no transcript of its own was found: its usage is missing.' },
  'not-read': { warn: true, text: 'Its transcript has not been read yet: its usage is missing for now.' },
  'partial-read': { warn: true, text: 'Some of its transcript was not counted (not read to the end, unreadable lines, or inherited history).' },
  'transcript-gone': { warn: false, text: 'Its transcript is no longer on disk; the usage recorded from it is kept.' },
  unreconciled: { warn: true, text: 'Rows the session read from this worker’s file before workers were told apart could not be separated: its usage may be inside the session’s own total and is not added here.' },
  'legacy-rows': { warn: false, text: 'Includes usage first read through the session’s own cursor before workers were told apart.' },
  'link-missing': { warn: true, text: 'Its metadata names an Agent call that the spawning transcript does not contain.' },
  'link-pending': { warn: false, text: 'The spawning transcript is still being scanned to confirm its parent.' },
  'header-conflict': { warn: true, text: 'Its transcript header names another thread or root session; its parent is not taken from it.' },
  'workflow-missing': { warn: true, text: 'The workflow record names more workers than transcripts were found.' },
  unidentified: { warn: true, text: 'Hook events from a worker with no usable id: it cannot be matched to a transcript.' },
  overflow: { warn: true, text: 'More workers than can be listed one by one: the rest are summed here.' },
};
export const flag = (code, extra = null) => ({ code, warn: !!FLAGS[code]?.warn, text: extra ? `${FLAGS[code]?.text || code} ${extra}` : FLAGS[code]?.text || code });

const joinCoverage = (list) => { const c = list.filter(Boolean); return !c.length || c.every((x) => x === 'unavailable') ? 'unavailable' : c.some((x) => x !== 'complete') ? 'partial' : 'complete'; };
const summaryOf = (t, coverage) => {
  let model = null; let most = -1;
  for (const [name, m] of Object.entries(t.models || {})) if (name !== 'unknown' && m.events > most) { model = name; most = m.events; }
  return { total: t.total, input: t.input, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite, output: t.output, reasoning: t.reasoning, events: t.events,
    estimatedCost: t.estimatedCost, pricedCost: t.pricedCost, unpricedEvents: t.unpricedEvents, models: Object.keys(t.models || {}).length, model, coverage };
};
const byStart = (a, b) => (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || String(a.label || a.nativeId || a.id).localeCompare(String(b.label || b.nativeId || b.id));

/**
 * Build the tree. nodes: [{ id, parent, parentVia, rows, coverage, kind, ...identity }], where
 * `parent` is ROOT, another node's id, or anything else when unknown, and `coverage` how completely
 * the node's own file was read. Group nodes (a workflow run) carry no rows. rootRows: the session's
 * direct rows; root: its identity and `coverage`. totals: rows -> totals (Usage.totals).
 */
export function buildWorkerTree({ root, nodes, rootRows, totals, truncated = false, now = Date.now() }) {
  const byId = new Map();
  let list = nodes.filter((n) => n?.id && n.id !== UNKNOWN && n.id !== 'session');
  // Past MAX_NODES the latest-started workers are summed in one row, so every request still counts once.
  let overflow = null;
  const workers = list.filter((n) => n.kind !== 'workflow');
  if (workers.length > MAX_NODES) {
    const keep = new Set([...workers].sort(byStart).slice(0, MAX_NODES).map((n) => n.id));
    const rest = workers.filter((n) => !keep.has(n.id));
    overflow = { id: 'more', kind: 'more', parent: UNKNOWN, label: `${rest.length} more workers`, rows: rest.flatMap((n) => n.rows || []), coverage: joinCoverage(rest.map((n) => n.coverage)), flags: [flag('overflow')], count: rest.length };
    list = list.filter((n) => n.kind === 'workflow' || keep.has(n.id));
  }
  for (const n of [...list, ...(overflow ? [overflow] : [])]) if (!byId.has(n.id)) byId.set(n.id, { ...n, flags: [...(n.flags || [])], kids: [], own: [] });

  // Parents: a named parent that exists, else Parent unknown.
  const parentOf = new Map();
  for (const n of byId.values()) {
    const p = n.parent;
    if (p === ROOT) parentOf.set(n.id, ROOT);
    else if (p === UNKNOWN) parentOf.set(n.id, UNKNOWN);
    else if (typeof p === 'string' && p !== n.id && byId.has(p)) parentOf.set(n.id, p);
    else {
      parentOf.set(n.id, UNKNOWN);
      if (!n.flags.some((f) => f.code.startsWith('parent-'))) n.flags.push(flag(typeof p === 'string' && p ? 'parent-missing' : 'parent-unknown'));
    }
  }
  // A loop is broken at the first node found on it; the others then lead to Parent unknown.
  for (const n of byId.values()) {
    const seen = new Set();
    for (let p = parentOf.get(n.id); p !== ROOT && p !== UNKNOWN && !seen.has(p); p = parentOf.get(p)) {
      if (p === n.id) { parentOf.set(n.id, UNKNOWN); n.flags.push(flag('cycle')); n.parentVia = null; break; }
      seen.add(p);
    }
  }

  // Each request once: the session's own first, then the final (largest) copy among the workers.
  const own = new Set(rootRows.map((r) => r.key));
  const best = new Map();
  for (const n of byId.values()) {
    n.held = new Set(); n.repeatedOfSession = 0;
    for (const r of n.rows || []) {
      if (own.has(r.key)) { n.repeatedOfSession++; continue; }
      n.held.add(r.key);
      const prev = best.get(r.key);
      if (!prev || sizeOf(r) > sizeOf(prev.row) || (sizeOf(r) === sizeOf(prev.row) && (r.ts || 0) > (prev.row.ts || 0))) best.set(r.key, { n, row: r });
    }
  }
  for (const { n, row } of best.values()) n.own.push(row);

  const top = { ...root, id: 'session', kind: 'session', own: rootRows, kids: [], flags: [...(root.flags || [])] };
  const unknown = { id: UNKNOWN, kind: 'unknown-parent', label: 'Parent unknown', own: [], kids: [], flags: [] };
  for (const n of byId.values()) { const p = parentOf.get(n.id); (p === ROOT ? top : p === UNKNOWN ? unknown : byId.get(p)).kids.push(n); }
  if (unknown.kids.length) top.kids.push(unknown);

  const gaps = new Map(); // code -> { code, text, warn, count }
  let count = 0;
  const finish = (n, depth) => {
    const rows = [...n.own];
    const covs = [];
    const isGroup = n.kind === 'workflow' || n.kind === 'unknown-parent';
    const directCoverage = n.kind === 'session' ? root.coverage : isGroup ? null : n.rows?.length || n.own.length ? n.coverage : n.coverage || 'unavailable';
    covs.push(directCoverage);
    if (n.groupPartial) covs.push('partial');
    n.kids.sort((a, b) => Number(a.kind === 'unknown-parent') - Number(b.kind === 'unknown-parent') || byStart(a, b));
    const children = [];
    let workersBelow = 0;
    for (const k of n.kids) {
      const out = finish(k, depth + 1);
      rows.push(...out.rows); covs.push(out.node.combined.coverage);
      workersBelow += out.node.workers + (out.node.kind === 'worker' ? 1 : out.node.kind === 'more' ? out.node.count || 0 : 0);
      children.push(out.node);
    }
    if (n.kind === 'worker') count++; else if (n.kind === 'more') count += n.count || 0;
    for (const f of n.flags) { const g = gaps.get(f.code) || { code: f.code, warn: f.warn, text: FLAGS[f.code]?.text || f.text, count: 0 }; g.count++; gaps.set(f.code, g); }
    const direct = summaryOf(totals(n.own), isGroup ? (n.own.length ? 'complete' : null) : directCoverage);
    const combined = summaryOf(totals(rows), joinCoverage(covs));
    const startedAt = n.startedAt ?? null; const endedAt = n.endedAt ?? null;
    const lastActivityAt = latest(n.lastActivityAt ?? null, ...n.own.map((r) => r.ts ?? null));
    const elapsedMs = startedAt ? Math.max(0, (endedAt || (n.state === 'running' ? now : lastActivityAt) || startedAt) - startedAt) : null;
    const node = {
      id: n.id, kind: n.kind || 'worker', provider: n.provider || root.provider || null, nativeId: n.nativeId || null,
      label: n.label || null, agentType: n.agentType || null,
      model: direct.model || n.model || null, modelSource: direct.model ? 'requests' : n.model ? n.modelSource || 'metadata' : null,
      state: n.state || 'unknown', startedAt, endedAt, lastActivityAt, elapsedMs,
      parentVia: n.kind === 'session' || n.kind === 'unknown-parent' ? null : n.parentVia || null, depth,
      flags: n.flags, repeated: n.kind === 'session' ? 0 : Math.max(0, (n.held?.size || 0) - n.own.length), repeatedOfSession: n.repeatedOfSession || 0,
      direct, combined, workers: workersBelow, children,
      ...(n.workflow ? { workflow: n.workflow } : {}), ...(n.kind === 'more' ? { count: n.count } : {}),
    };
    return { node, rows };
  };
  const out = finish(top, 0).node;
  if (truncated) { out.flags.push(flag('overflow', 'The worker folder listing was cut short.')); out.combined.coverage = 'partial'; }
  return { root: out, workers: count, coverage: out.combined.coverage, gaps: [...gaps.values()] };
}

/** How completely one worker's file was read (Usage.workerCoverage) as a node's coverage and flag. */
function readCoverage(usage, key, exists) {
  const c = usage.workerCoverage(key);
  if (c === 'unread') return exists ? { coverage: 'partial', flags: [flag('not-read')] } : { coverage: 'unavailable', flags: [flag('no-transcript')] };
  return { coverage: c, flags: [...(c === 'partial' ? [flag('partial-read')] : []), ...(exists ? [] : [flag('transcript-gone')])] };
}
const exists = (file) => { try { return !!file && fs.lstatSync(file).isFile(); } catch { return false; } };
const mtime = (file) => { try { return fs.statSync(file).mtimeMs || null; } catch { return null; } };
const hookState = (h) => (h?.status === 'running' ? 'running' : h?.status === 'stopped' ? 'finished' : null);

/** Claude: worker files (listed now, or with usage on record), workflow runs and hook-only workers. */
function claudeNodes(usage, sid, s, budget) {
  const lo = `${sid}/`; const hi = `${sid}0`;
  const rowsBy = new Map();
  for (const r of usage.childRange.all(lo, hi)) { if (!rowsBy.has(r.sessionId)) rowsBy.set(r.sessionId, []); rowsBy.get(r.sessionId).push(JSON.parse(r.data)); }
  const cursorKeys = usage.childCursorRange.all(lo, hi).map((r) => r.sessionId);
  const listed = usage.claudeScans.get(sid);
  const folder = typeof s.transcriptPath === 'string' && validId(s.sessionId) ? path.join(path.dirname(s.transcriptPath), s.sessionId) : null;
  const rels = new Map();
  for (const f of listed?.files || []) rels.set(f.rel, { file: f.file, listed: true });
  for (const k of new Set([...rowsBy.keys(), ...cursorKeys])) {
    const rel = k.slice(lo.length);
    if (rels.has(rel)) continue;
    const safe = rel.split('/').every(validId);
    rels.set(rel, { file: folder && safe ? `${path.join(folder, 'subagents', ...rel.split('/'))}.jsonl` : null, listed: false });
  }
  const hooks = s.children || {};
  const workers = []; const fileOf = new Map(); const nodeOfAgent = new Map(); const runs = new Map();
  for (const [rel, { file, listed: wasListed }] of rels) {
    const key = `${sid}/${rel}`;
    const id = rel.slice(rel.lastIndexOf('/') + 1).replace(/^agent-/, '');
    const segs = rel.split('/');
    const run = segs[0] === 'workflows' && segs.length > 2 ? segs[1] : null;
    const onDisk = wasListed || exists(file);
    const meta = file ? claudeWorkerMeta(file) : null;
    const hook = Object.hasOwn(hooks, id) ? hooks[id] : null;
    const rows = rowsBy.get(key) || [];
    const read = readCoverage(usage, key, onDisk);
    const n = {
      id: `c:${rel}`, kind: 'worker', provider: 'claude', nativeId: id, rows, coverage: read.coverage, flags: read.flags,
      label: usable(meta) ? meta.label : null, agentType: (usable(meta) && meta.agentType) || hook?.agentType || null,
      model: hook?.model || (usable(meta) ? meta.model : null), modelSource: hook?.model ? 'hook' : 'metadata',
      state: usable(meta) && meta.stoppedByUser ? 'stopped' : usable(meta) && meta.finished ? 'finished' : hookState(hook),
      startedAt: earliest(hook?.startedAt ?? null, hook?.firstSeenAt ?? null, ...rows.map((r) => r.ts ?? null)),
      endedAt: hook?.status === 'stopped' ? hook.stoppedAt ?? null : null,
      lastActivityAt: latest(hook?.lastEventAt ?? null, onDisk ? mtime(file) : null),
      meta, run, file: onDisk ? file : null,
    };
    if (run) { if (!runs.has(run)) runs.set(run, 0); runs.set(run, runs.get(run) + 1); }
    workers.push(n);
    if (onDisk) fileOf.set(n.id, file);
    nodeOfAgent.set(id, nodeOfAgent.has(id) ? null : n.id); // null: two files carry the id
  }
  const main = typeof s.transcriptPath === 'string' ? s.transcriptPath : null;
  for (const n of workers) {
    const meta = usable(n.meta) ? n.meta : null;
    let spawner = null;
    if (meta?.parentAgentId) {
      const p = nodeOfAgent.get(meta.parentAgentId);
      if (p === null) n.flags.push(flag('parent-ambiguous'));
      n.parent = p || `c:?${meta.parentAgentId}`; n.parentVia = 'worker metadata';
      spawner = p ? fileOf.get(p) : null;
    } else if (n.run) {
      n.parent = `wf:${n.run}`; n.parentVia = 'workflow folder';
    } else if (meta?.depth > 1) {
      n.parent = null; // Nested worker with no reliable link. Never imply the session spawned it directly.
    } else if (meta?.depth === 1) {
      n.parent = ROOT; n.parentVia = 'worker metadata'; spawner = main;
    } else {
      // No metadata: the session's own Agent call naming the worker is the only evidence of a first-level parent.
      const links = main ? usage.links.read(main, budget) : null;
      if (links?.byAgent.has(n.nativeId)) { n.parent = ROOT; n.parentVia = 'spawning transcript'; n.link = links.byAgent.get(n.nativeId); }
      else { n.parent = null; if (links && !links.done) n.flags.push(flag('link-pending')); }
    }
    if (meta?.toolUseId && spawner) {
      const links = usage.links.read(spawner, budget);
      if (links?.byToolUse.has(meta.toolUseId)) { n.parentVia += ', confirmed by the spawning transcript'; n.link = links.byAgent.get(links.byToolUse.get(meta.toolUseId)); }
      else if (links?.done) n.flags.push(flag('link-missing'));
      else if (links) n.flags.push(flag('link-pending'));
    }
    if (!n.state) n.state = n.link?.status === 'completed' ? 'finished' : 'unknown';
    delete n.meta; delete n.file;
  }
  const groups = [...runs].map(([run, found]) => {
    const w = folder ? claudeWorkflowMeta(folder, run) : null;
    const m = usable(w) ? w : null;
    const missing = m?.agentCount != null && m.agentCount > found;
    return {
      id: `wf:${run}`, kind: 'workflow', provider: 'claude', nativeId: run, parent: ROOT, parentVia: 'workflow folder', rows: [],
      label: m?.name || null, model: m?.model || null, modelSource: 'workflow record',
      state: !m?.status ? 'unknown' : /^(running|started|in_progress)$/i.test(m.status) ? 'running' : /^(completed|done|finished|succeeded)$/i.test(m.status) ? 'finished' : m.status.toLowerCase(),
      startedAt: m?.startedAt ?? null, endedAt: m?.endedAt ?? null,
      workflow: { agentCount: m?.agentCount ?? null, found, record: m ? 'read' : w?.tooLarge ? 'too large' : w ? 'unreadable' : 'missing' },
      flags: missing ? [flag('workflow-missing', `${found} of ${m.agentCount} found.`)] : [], groupPartial: missing,
    };
  });
  // Workers a hook named that have no file of their own.
  const seen = new Set(workers.map((n) => n.nativeId));
  for (const h of Object.values(hooks)) {
    if (seen.has(h.id)) continue;
    const unidentified = h.id === 'unidentified';
    workers.push({
      id: unidentified ? 'c:?unidentified' : `c:hook:${h.id}`, kind: 'worker', provider: 'claude', nativeId: unidentified ? null : h.id, rows: [], coverage: 'unavailable',
      flags: [flag(unidentified ? 'unidentified' : 'no-transcript')], parent: null, label: unidentified ? 'Unidentified worker' : null,
      agentType: h.agentType || null, model: h.model || null, modelSource: 'hook', state: hookState(h) || 'unknown',
      startedAt: h.startedAt ?? h.firstSeenAt ?? null, endedAt: h.status === 'stopped' ? h.stoppedAt ?? null : null, lastActivityAt: h.lastEventAt ?? null,
    });
  }
  return { nodes: [...groups, ...workers], truncated: !!listed?.truncated };
}

/** Codex: spawned threads found by discovery, hooks or the session's own old cursors (Usage.childSources). */
function codexNodes(usage, s, rec, all) {
  const rootThread = s.sessionId;
  const helpers = new Map(usage.codexDescendants(rootThread).map((x) => [x.sessionId, x]));
  const hooks = s.children || {};
  const nodeId = (thread) => (thread === rootThread ? ROOT : `x:${thread}`);
  const moved = new Map(); // worker key -> rows moved off the session's own total
  for (const r of all) if (rec.moved.has(r.key)) { const k = rec.movedFrom?.get(r.key) || null; if (!moved.has(k)) moved.set(k, []); moved.get(k).push({ ...r, attribution: 'legacy-parent-cursor' }); }
  const nodes = []; const seen = new Set();
  for (const src of usage.childSources(s)) {
    const helper = helpers.get(src.id) || null;
    const hook = Object.hasOwn(hooks, src.id) ? hooks[src.id] : null;
    const header = codexSpawnMeta(src.file);
    const onDisk = exists(src.file);
    const unreconciled = rec.unreconciledChildren.has(src.key);
    const read = readCoverage(usage, src.key, onDisk);
    const flags = unreconciled ? [flag('unreconciled')] : read.flags;
    let rows = unreconciled ? [] : usage.rows(src.key);
    if (moved.has(src.key)) { rows = [...rows, ...moved.get(src.key)]; moved.delete(src.key); flags.push(flag('legacy-rows')); }
    const conflict = !!header && (header.id !== src.id || (header.root && header.root !== rootThread));
    if (conflict) flags.push(flag('header-conflict'));
    let parent = null; let parentVia = null;
    if (header && !conflict && header.parentId) { parent = nodeId(header.parentId); parentVia = 'rollout header'; }
    else if (helper?.parentThreadId) { parent = nodeId(helper.parentThreadId); parentVia = 'Codex discovery'; }
    else if (hook?.parentId) { parent = nodeId(hook.parentId); parentVia = 'hook'; }
    seen.add(src.id);
    nodes.push({
      id: `x:${src.id}`, kind: 'worker', provider: 'codex', nativeId: src.id, rows, coverage: unreconciled ? 'partial' : read.coverage, flags, parent, parentVia,
      label: (!conflict && (header?.nickname || header?.role || (header?.path ? header.path.split('/').filter(Boolean).pop() : null))) || null,
      agentType: (!conflict && header?.role) || hook?.agentType || helper?.helperKind || null,
      model: helper?.model || hook?.model || null, modelSource: helper?.model ? 'session' : 'hook',
      state: hookState(hook) || (helper?.status === 'working' ? 'running' : helper?.status === 'ended' ? 'finished' : helper?.status === 'idle' ? 'idle' : 'unknown'),
      startedAt: earliest(hook?.startedAt ?? null, (!conflict && header?.startedAt) || null, helper?.startedAt ?? null),
      endedAt: hook?.status === 'stopped' ? hook.stoppedAt ?? null : helper?.status === 'ended' ? helper.endedAt ?? null : null,
      lastActivityAt: latest(hook?.lastEventAt ?? null, helper?.lastEventAt ?? null),
    });
  }
  for (const h of Object.values(hooks)) {
    if (seen.has(h.id)) continue;
    const unidentified = h.id === 'unidentified';
    nodes.push({
      id: unidentified ? 'x:?unidentified' : `x:${h.id}`, kind: 'worker', provider: 'codex', nativeId: unidentified ? null : h.id, rows: [], coverage: 'unavailable',
      flags: [flag(unidentified ? 'unidentified' : 'no-transcript')], parent: !unidentified && h.parentId ? nodeId(h.parentId) : null, parentVia: h.parentId ? 'hook' : null,
      label: unidentified ? 'Unidentified worker' : null, agentType: h.agentType || null, model: h.model || null, modelSource: 'hook', state: hookState(h) || 'unknown',
      startedAt: h.startedAt ?? h.firstSeenAt ?? null, endedAt: h.status === 'stopped' ? h.stoppedAt ?? null : null, lastActivityAt: h.lastEventAt ?? null,
    });
  }
  // Moved rows whose worker is not listed any more: still this session's descendants.
  const left = [...moved.values()].flat();
  if (left.length) nodes.push({ id: 'x:?legacy', kind: 'worker', provider: 'codex', label: 'Recovered worker usage', rows: left, coverage: 'partial', flags: [flag('legacy-rows')], parent: null, state: 'unknown' });
  return { nodes, truncated: false };
}

const rootState = (s) => (s?.status === 'working' ? 'running' : s?.status === 'ended' ? 'finished' : s?.status || 'unknown');

/**
 * The worker tree of session `sid`, from what usage collection has recorded so far (the caller may
 * collect first). `linkBudget` bounds the spawning-transcript bytes read now; scans resume later.
 */
export function sessionWorkerTree(usage, sid, { linkBudget = LINK_BUDGET, now = Date.now() } = {}) {
  const s = usage.hub.sessions?.[sid];
  if (!s || s.helper) return null;
  const summary = usage.session(sid);
  const rec = usage.reconcile(sid, s);
  const all = usage.rows(sid);
  const direct = rec.excluded.size ? all.filter((r) => !rec.excluded.has(r.key)) : all;
  usage.childSources(s, { scan: true });
  const budget = { left: linkBudget };
  const found = s.agent === 'claude' ? claudeNodes(usage, sid, s, budget) : s.agent === 'codex' ? codexNodes(usage, s, rec, all) : { nodes: [], truncated: false };
  const root = {
    provider: s.agent, nativeId: s.sessionId || null, label: 'This session', model: s.model || null, modelSource: 'session',
    state: rootState(s), startedAt: s.startedAt ?? null, endedAt: s.status === 'ended' ? s.endedAt ?? null : null, lastActivityAt: s.lastEventAt ?? null,
    coverage: summary.coverage, flags: rec.unreconciled ? [flag('unreconciled', `${rec.unreconciled} file(s).`)] : [],
  };
  const tree = buildWorkerTree({ root, nodes: found.nodes, rootRows: direct, totals: (rows) => usage.totals(rows), truncated: found.truncated, now });
  if (summary.reconciliation) {
    // The correction explains the difference without inventing a worker or another request.
    const delta = summary.reconciliation;
    tree.root.children.unshift({ id: 'reconciliation', kind: 'adjustment', depth: 1, children: [], flags: [], workers: 0,
      label: 'Final usage from worker copies', direct: delta, combined: delta });
    tree.root.combined = summaryOf(summary.combined, tree.root.combined.coverage);
  }
  return {
    sessionId: sid, provider: s.agent, generatedAt: now, scope: 'session-tree',
    scopeLabel: 'Session lifetime: the session and every native worker found on this machine, each request counted once',
    costLabel: summary.costLabel, ...tree,
  };
}
