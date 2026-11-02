/**
 * Current check status of a run (docs/api.md: Check state).
 *
 * The run history keeps every check attempt as it was recorded (immutable, capped at 500 entries).
 * `run.checkState` is the rollup derived from it and persisted with the run, so the cap can neither
 * resurrect nor lose a failure: one item per check identity (check id + where it ran: the resolved
 * working directory and command of a shell check, the directory of a git-clean check, the role whose
 * message a regex / llm / schema check read). Per identity at most one failure is open; a later
 * PASS of the same identity resolves it, a later FAIL supersedes it, and a SKIPPED result changes
 * nothing. An interrupted attempt opens a waivable unknown result, not a failure. An optional schema
 * check that found no block is `accepted`, see verdictOf.
 * A waiver resolves exactly the attempt it names. The engine runs a run's check rounds one at a time;
 * results are also ordered by their sequence number and by the age of their evidence (`basis`), so a
 * re-run of an older message never overrides the judgement of a newer one (`stale`).
 *
 * Pure: no I/O. The flow engine resolves contexts; the UI and the mock read the same shape.
 */

const CLOSED_PER_ITEM = 50;

export function emptyCheckState() { return { v: 1, seq: 0, items: {} }; }

/**
 * shell: cwd + command; git-clean: cwd; message checks: the role. An unambiguous tuple (no delimiter can
 * make two contexts collide). A context that could not be recovered (`unverified`, legacy inference) is an
 * identity of its own: no later result matches it, only a waiver resolves it.
 */
export function checkKey(id, type, context = {}) {
  if (context.unverified) return JSON.stringify([id, type || 'check', 'unverified', String(context.unverified)]);
  if (type === 'shell') return JSON.stringify([id, 'shell', context.cwd || '', context.command || '']);
  if (type === 'git-clean') return JSON.stringify([id, 'git-clean', context.cwd || '']);
  return JSON.stringify([id, type || 'check', context.role || '']);
}

/**
 * pass | fail | skipped | unknown (interrupted), and `accepted`: a lenient schema check (`strict: false`) that found no block in the
 * message. It judged that message acceptable (a plain-text answer), so it resolves an earlier format failure of
 * the same role, recorded as its own resolution (`by: "accepted"`), never as a pass. Other skips are inconclusive.
 */
export const verdictOf = (c) => (c?.interrupted ? 'unknown' : c?.skipped ? (c.lenient && c.type === 'schema' ? 'accepted' : 'skipped') : c?.pass === true ? 'pass' : c?.pass === false ? 'fail' : 'skipped');

/** Deterministic id for a result recorded before attempts had ids (history entry time + index). */
export const legacyAttemptId = (entry, i) => `L${entry.ts}.${i}`;
export const attemptIdOf = (entry, c, i) => c?.attempt || legacyAttemptId(entry, i);

/**
 * Apply one recorded `checks` history entry ({ ts, step, sessionId, checks }). Every result carries
 * `key` and `seq` (legacy inference fills them in). Returns the changes:
 * [{ type: 'opened' | 'resolved', item, failure, resolution? } | { type: 'stale', item, attempt }].
 */
export function applyChecks(state, entry, { retry = false } = {}) {
  const changes = [];
  for (const [i, c] of (entry.checks || []).entries()) {
    if (!c || !c.key) continue;
    const attempt = attemptIdOf(entry, c, i);
    const seq = Number(c.seq) || 0;
    const basis = Number(c.basis) || 0; // when the evidence was produced: the message a message check read, the start of a command check
    const v = verdictOf(c);
    let item = state.items[c.key];
    if (!item) item = state.items[c.key] = { key: c.key, id: c.id, label: c.label || c.id, type: c.type || null, context: c.context || {}, seq: 0, basis: 0, last: null, open: null, closed: [] };
    // An older attempt finishing late, or a re-run of an older message than the one already judged: recorded, no effect.
    if ((seq && seq < item.seq) || (basis && basis < (item.basis || 0))) { item.stale = (item.stale || 0) + 1; changes.push({ type: 'stale', item, attempt }); continue; }
    item.seq = Math.max(item.seq, seq);
    if (basis) item.basis = Math.max(item.basis || 0, basis);
    item.label = c.label || item.label;
    item.last = { attempt, step: entry.step, ts: entry.ts, verdict: v, retry: !!retry };
    if ((v === 'pass' || v === 'accepted') && item.open) {
      const resolution = { by: v, attempt, step: entry.step, ts: entry.ts, retry: !!retry };
      const failure = close(item, resolution);
      changes.push({ type: 'resolved', item, failure, resolution });
    } else if (v === 'fail' || v === 'unknown') {
      if (item.open) {
        const resolution = { by: 'superseded', attempt, step: entry.step, ts: entry.ts };
        changes.push({ type: 'resolved', item, failure: close(item, resolution), resolution });
      }
      item.open = { attempt, step: entry.step, ts: entry.ts, sessionId: entry.sessionId || null, round: c.round ?? null, detail: String(c.detail || '').slice(0, 1500), retry: !!retry, ...(v === 'unknown' ? { interrupted: true, verdict: 'unknown' } : {}), ...(basis ? { basis } : {}) };
      changes.push({ type: 'opened', item, failure: item.open });
    }
  }
  if (state.seq < maxSeq(entry)) state.seq = maxSeq(entry);
  return changes;
}

function maxSeq(entry) { return Math.max(0, ...(entry.checks || []).map((c) => Number(c?.seq) || 0)); }

function close(item, resolution) {
  const failure = { ...item.open, resolution };
  item.open = null;
  item.closed.push(failure);
  if (item.closed.length > CLOSED_PER_ITEM) item.closed.splice(0, item.closed.length - CLOSED_PER_ITEM);
  return failure;
}

/**
 * What applying one result did, for whoever asked for it (a retry): resolved (by pass or accepted), stale (older
 * evidence, ignored), failed, skipped, passed (nothing was open for it), or unmatched (it passed, but a failure of
 * the same check at that step is still open under another identity, e.g. an unverified legacy context).
 */
export function effectOf(state, changes, c, step) {
  const r = changes.find((x) => x.type === 'resolved' && x.resolution?.attempt === c.attempt && x.resolution.by !== 'superseded');
  if (r) return { effect: 'resolved', by: r.resolution.by, failedAttempt: r.failure.attempt };
  if (changes.some((x) => x.type === 'stale' && x.attempt === c.attempt)) return { effect: 'stale' };
  const v = verdictOf(c);
  if (v === 'unknown') return { effect: 'unknown' };
  if (v === 'fail') return { effect: 'failed' };
  if (v === 'skipped') return { effect: 'skipped' };
  const still = openFailures(state).some((f) => f.id === c.id && f.step === step);
  return { effect: still ? 'unmatched' : 'passed', ...(v === 'accepted' ? { by: 'accepted' } : {}) };
}

/** Resolve the open failure whose attempt is `attempt` with a reason; null when it is not open (resolved, superseded or unknown). */
export function waiveCheck(state, attempt, reason, ts = Date.now()) {
  for (const item of Object.values(state.items)) {
    if (item.open?.attempt !== attempt) continue;
    const resolution = { by: 'waiver', reason, ts, step: item.open.step, attempt: null };
    return { type: 'resolved', item, failure: close(item, resolution), resolution };
  }
  return null;
}

/** Open failures, oldest first: [{ key, id, label, type, context, ...failure }]. */
export function openFailures(state) {
  return Object.values(state?.items || {}).filter((it) => it.open).map((it) => ({ key: it.key, id: it.id, label: it.label, type: it.type, context: it.context, ...it.open })).sort((a, b) => a.ts - b.ts);
}

/** What became of one attempt: { state: 'open' | 'resolved' | 'passed' | 'skipped' | 'unknown', resolution? }. */
export function attemptStatus(state, attempt) {
  for (const item of Object.values(state?.items || {})) {
    if (item.open?.attempt === attempt) return { state: 'open', item };
    const f = item.closed.find((x) => x.attempt === attempt);
    if (f) return { state: 'resolved', item, resolution: f.resolution };
  }
  return { state: 'unknown' };
}
