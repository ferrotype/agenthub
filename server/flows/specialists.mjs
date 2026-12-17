/**
 * Parallel specialist review (docs/specialist-review.md).
 *
 * One implementer commits and tests a change in Implement. Read-only reviewers then check that same tested commit at
 * the same time, each with one question, each in a child run of its own (the mechanism parallel alternatives use).
 * Every reviewer gets the same Git handoff. Their reviews are gathered by reviewer, with the source of every finding
 * and no automatic merging, into one decision for the owner per round.
 *
 * A review that is missing, timed out, failed, invalid, blocked or about another commit never counts as approval: the
 * round stays blocked in every `humanReview` mode until that reviewer is retried. A retry asks only the affected
 * reviewer again; every valid review of the round is kept. A reviewer that names another commit is asked once,
 * automatically, to review the assigned commit. The owner's decision is keyed by run, pause (`since`), round, commit and
 * draft revision, so a second submission or a stale tab cannot act twice: one decision, one handoff per round.
 */
import { validate, consistency, loadSchemas } from './schema.mjs';
import { render } from './engine.mjs';

const active = (r) => !!r && ['starting', 'running', 'paused'].includes(r.status);
const error = (status, code, message, body = {}) => Object.assign(new Error(message), { status, code, body: { code, ...body } });
const conflict = (code, message, body) => error(409, code, message, body);
const short = (sha) => String(sha || '').slice(0, 12);
const ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
let REVIEW_SCHEMA = null;
const reviewSchema = () => (REVIEW_SCHEMA ||= loadSchemas().get('review.v1'));

export const MAX_REVIEWERS = 6;
/** Format corrections a reviewer gets inside its own child run before its result counts as invalid. */
export const FORMAT_REPAIRS = 2;
/** Automatic requests to review the assigned commit after a review named another one (per reviewer and round). */
export const COMMIT_CORRECTIONS = 1;
const REQUIRED_STEPS = ['implement', 'reviews', 'review-human', 'finish', 'exhausted'];

/** Reviewer results that complete a round. Every other status blocks approval. */
export const STATUS = {
  pending: 'Reviewing',
  valid: 'Complete',
  blocked: 'Blocked',
  invalid: 'Invalid review',
  'wrong-commit': 'Wrong commit',
  'timed-out': 'Timed out',
  failed: 'Failed',
  missing: 'Not started',
};

/** Validation of a flow's `specialists` capability (validateFlow adds these errors). */
export function specialistErrors(flow) {
  const s = flow?.specialists;
  if (s === undefined) return [];
  const errors = [];
  if (!s || typeof s !== 'object' || Array.isArray(s)) return ['specialists must be an object { reviewers }'];
  if (flow.comparison || flow.collaboration) errors.push('specialists cannot be combined with comparison or collaboration');
  if (flow.git?.mode !== 'implementation') errors.push('specialists need git { mode: "implementation", role } for the implementer');
  const reviewers = Array.isArray(s.reviewers) ? s.reviewers : [];
  if (reviewers.length < 1 || reviewers.length > MAX_REVIEWERS) errors.push(`specialists need 1–${MAX_REVIEWERS} reviewers`);
  const seen = new Set();
  for (const [i, r] of reviewers.entries()) {
    if (!r || typeof r !== 'object') { errors.push(`specialists.reviewers[${i}] must be an object`); continue; }
    if (typeof r.role !== 'string' || !flow.roles?.[r.role]) errors.push(`specialists.reviewers[${i}]: unknown role ${r.role}`);
    else if (r.role === flow.git?.role) errors.push(`specialists.reviewers[${i}]: the implementer cannot review its own commit`);
    if (seen.has(r.role)) errors.push(`specialists.reviewers[${i}]: ${r.role} is listed twice`); seen.add(r.role);
    if (typeof r.question !== 'string' || !r.question.trim()) errors.push(`specialists.reviewers[${i}]: question required`);
    if (r.prefix !== undefined && !(typeof r.prefix === 'string' && /^[A-Za-z0-9_-]{1,12}$/.test(r.prefix))) errors.push(`specialists.reviewers[${i}]: prefix must be 1–12 letters, digits, dashes or underscores`);
  }
  for (const id of REQUIRED_STEPS) if (!flow.steps?.some((st) => st.id === id)) errors.push(`specialists need the ${id} step`);
  const reviews = flow.steps?.find((st) => st.id === 'reviews');
  if (reviews && !reviews.parallel) errors.push('the reviews step needs parallel: true');
  if (!flow.steps?.find((st) => st.id === 'review-human')?.human) errors.push('the review-human step must be a human stage');
  return errors;
}

/** A reviewer's role prefix on the findings it contributes (`correctness.F1`). */
const prefixOf = (r) => r.prefix || r.role.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12) || 'r';

/**
 * One reviewer's result for the assigned commit, from its latest child run of the round. Only `valid` completes it.
 * `timedOutAt` marks a child the parent stopped at its time limit; `startError` a child that could not be started.
 */
export function classify(child, commit, { timedOutAt = null, startError = null } = {}) {
  if (!child) return startError ? { status: 'failed', detail: `The review could not be started: ${startError}` } : { status: 'missing', detail: 'No review was started for this round.' };
  const base = { runId: child.id, sessionId: child.bindings?.reviewer || null, attempt: child.specialist?.attempt || 1, startedAt: child.createdAt, endedAt: child.endedAt || null };
  if (active(child)) return { ...base, status: 'pending', deliveredAt: child.specialist?.deliveredAt || null, detail: null };
  if (timedOutAt) return { ...base, status: 'timed-out', detail: `No review arrived within the time limit; the review was stopped ${new Date(timedOutAt).toISOString()}.` };
  if (child.status !== 'done' || child.outcome === 'failed' || child.outcome === 'stopped') {
    if (child.step === 'invalid') return { ...base, status: 'invalid', detail: `No valid review.v1 block after ${FORMAT_REPAIRS} format correction(s).` };
    const why = child.history?.findLast?.((h) => ['failed', 'stopped', 'launch-failed'].includes(h.event))?.note;
    return { ...base, status: 'failed', detail: why ? String(why).split('\n')[0].slice(0, 300) : `The review ended ${child.status}.` };
  }
  const entry = (child.artifacts?.reviews || []).findLast((e) => e.step === 'review' && e.value);
  if (!entry) return { ...base, status: 'invalid', detail: 'The reviewer ended without a structured review.' };
  const v = entry.value;
  const out = { ...base, artifactId: entry.revisionId || null, verdict: v.verdict, summary: String(v.summary || '').slice(0, 2000), items: Array.isArray(v.items) ? v.items.length : 0, reviewedCommit: v.reviewedCommit || null, review: v };
  const reported = String(v.reviewedCommit || '').toLowerCase();
  if (!reported) return { ...out, status: 'wrong-commit', detail: `The review does not say which commit it reviewed (reviewedCommit); the assigned commit is ${short(commit)}.` };
  if (reported.length < 7 || !String(commit).toLowerCase().startsWith(reported)) return { ...out, status: 'wrong-commit', detail: `The review is of ${short(reported)}; the assigned commit is ${short(commit)}.` };
  if (v.verdict === 'blocked') return { ...out, status: 'blocked', detail: `The reviewer could not complete the review: ${String(v.summary || '').slice(0, 300)}` };
  return { ...out, status: 'valid', detail: null };
}

/**
 * Gather a round's results into one review for the owner, grouped by reviewer in configuration order. Nothing is
 * merged or deduplicated: every finding keeps its reviewer, its original id and the revision it came from (`sources`).
 * Findings of a review of another commit are left out: they are evidence about different code.
 */
export function consolidate(results, { round, commit }) {
  const items = []; const sources = {}; const used = new Set();
  for (const r of results) {
    if (!r.review || r.status === 'wrong-commit') continue;
    const prefix = r.prefix || r.role;
    for (const [i, it] of (Array.isArray(r.review.items) ? r.review.items : []).entries()) {
      let id = `${prefix}.${it.id}`;
      if (!ID_RE.test(id) || used.has(id)) { let n = i + 1; do { id = `${prefix}.${n++}`; } while (used.has(id)); }
      used.add(id);
      items.push({ ...it, id });
      sources[id] = { role: r.role, label: r.label, itemId: it.id, runId: r.runId || null, artifactId: r.artifactId || null, sessionId: r.sessionId || null, reviewedCommit: r.reviewedCommit || null, verdict: r.verdict || null };
    }
  }
  const complete = results.length > 0 && results.every((r) => r.status === 'valid');
  const objections = results.some((r) => r.review && r.status !== 'wrong-commit' && r.verdict !== 'approve');
  const verdict = !complete ? (items.length ? 'changes_requested' : 'blocked') : items.length || objections ? 'changes_requested' : 'approve';
  const lines = results.map((r) => `${r.label}: ${r.status === 'valid' || r.status === 'blocked' ? `${String(r.verdict || '').replace('_', ' ')}, ${r.items || 0} finding(s)` : (STATUS[r.status] || r.status).toLowerCase()}`);
  const summary = `Round ${round} of commit ${short(commit)}. ${lines.join('; ')}.`;
  return { complete, sources, review: { schema: 'review.v1', subject: 'code', verdict, summary, items, notes: null, reviewedCommit: commit } };
}

/** The accepted findings as the implementer reads them: one section per reviewer, each finding with its source id. */
export function feedbackText(value, sources = {}) {
  const groups = new Map();
  for (const it of Array.isArray(value?.items) ? value.items : []) {
    const src = sources[it.id];
    const key = src ? src.label : 'Added by the owner';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ it, src });
  }
  const out = [];
  for (const [label, list] of groups) {
    out.push(`## ${label}`);
    for (const { it, src } of list) {
      const where = it.file ? `${it.file}${Array.isArray(it.lines) ? `:${it.lines.join('-')}` : ''}` : it.step ? `step ${it.step}` : '';
      out.push(`- [${it.severity}] ${it.id}: ${it.title}${where ? ` (${where})` : ''}${src ? ` — reviewer item ${src.itemId}` : ''}`);
      out.push(`  ${String(it.detail || '').split('\n').join('\n  ')}`);
      if (it.suggestion) out.push(`  Suggestion: ${it.suggestion}`);
    }
    out.push('');
  }
  return out.join('\n').trim();
}

/** A skipped configured check cannot silently authorize automatic approval. */
export function verification(checks, commit) {
  const check = checks?.find(c => c.id === 'tests');
  if (!check || (check.skipped && !check.context?.command && !check.workspaceMismatch && !check.commitMismatch)) {
    return { status: 'untested', detail: check?.detail || 'No tests configured' };
  }
  const passed = check.pass === true && !check.skipped && check.commit === commit;
  return { status: passed ? 'passed' : 'not-run', command: check.context?.command || '', detail: passed ? '' : check.detail || 'No passing result for this commit' };
}

export class Specialists {
  constructor(engine) { this.engine = engine; this.locks = new Set(); }
  get hub() { return this.engine.hub; }

  reviewers(run) {
    return (run.flow.specialists?.reviewers || []).map((r) => ({ ...r, label: run.flow.roles?.[r.role]?.label || r.role, prefix: prefixOf(r) }));
  }
  children(run) { return Object.values(this.engine.runs).filter((r) => r.parentRunId === run.id && r.specialist); }
  round(run) { return run.specialists?.round || 0; }
  /** A reviewer's latest child run of a round. */
  current(run, role, round = this.round(run)) {
    return this.children(run).filter((r) => r.parentRole === role && r.specialist.round === round).sort((a, b) => (a.specialist.attempt || 0) - (b.specialist.attempt || 0) || a.createdAt - b.createdAt).at(-1) || null;
  }
  timeoutMs(run) { const m = Number(run.params?.reviewTimeoutMin); return Number.isFinite(m) && m > 0 ? m * 60_000 : 0; }

  /** Before a run is created: one session per role, and handoffs in messages (this release has no MCP path for child reviews). */
  validate(flow, bindings, transport) {
    if (!flow.specialists) return;
    if (transport === 'mcp') throw error(400, 'specialists_mcp', 'Specialist review hands reviews over in messages; start it with artifacts "message"');
    const ids = Object.values(bindings || {}).filter(Boolean);
    if (new Set(ids).size !== ids.length) throw error(400, 'specialists_sessions', 'Specialist review needs a different session for the implementer and every reviewer');
  }

  /** Each result of the round, in reviewer order. */
  results(run, round = this.round(run)) {
    const S = run.specialists || {};
    return this.reviewers(run).map((r) => {
      const child = this.current(run, r.role, round);
      const start = S.startErrors?.[r.role];
      const res = classify(child, S.commit, { timedOutAt: child ? S.timedOut?.[child.id] : null, startError: start?.round === round ? start.error : null });
      return { role: r.role, label: r.label, prefix: r.prefix, question: r.question, ...res };
    });
  }

  /** Implement handed over a tested commit: a new review round, every reviewer on that commit. */
  async enter(run, step, extra = {}) {
    const e = this.engine;
    const before = run.specialists || {};
    const round = (before.round || 0) + 1;
    const max = Number(render(String(step.maxVisits ?? ''), e.ctxFor(run, step, extra))) || 0;
    if (!run.git?.commit) return e.fail(run, 'Specialist review needs the tested commit from Implement; none was recorded.');
    if (max && round > max) {
      e.history(run, { step: step.id, event: 'routed', route: { to: step.onExhausted || 'exhausted', by: 'exhausted', reason: `${max} review round(s) used` } });
      return e.enter(run, step.onExhausted || 'exhausted', { ...extra, fromStep: step.id });
    }
    e.closeExecution(run, 'cancelled', 'entering the parallel specialist reviews');
    run.step = step.id; run.execution = null; run.awaiting = null;
    run.visits[step.id] = (run.visits[step.id] || 0) + 1;
    run.rounds ||= {}; run.rounds[step.id] = round;
    run.expecting = { stepId: step.id, sessionId: null, listen: [], since: Date.now() };
    e.bump(run);
    run.specialists = {
      round, commit: run.git.commit, git: structuredClone(run.git), startedAt: Date.now(),
      // The Implement execution that recorded this handoff: the review workspace reads the reviewed code through it.
      handoffExecution: [...(run.history || [])].reverse().find((h) => h.event === 'git-handoff' && h.git?.commit === run.git.commit)?.execution || null,
      report: String(extra.message || run.lastMessage || '').slice(0, 20_000), checksText: extra.checksText || '', checks: Array.isArray(run.lastChecks) ? run.lastChecks : [],
      corrections: {}, retries: {}, timedOut: {}, startErrors: {}, carry: null, error: null,
      previous: before.feedback || '', feedback: '', returned: false, decisions: before.decisions || [], lastSince: before.lastSince || 0,
    };
    const names = this.reviewers(run).map((r) => r.label).join(', ');
    e.history(run, { step: step.id, event: 'parallel-start', note: `review round ${round} of commit ${short(run.git.commit)}: ${names}` });
    e.persistAll(); e.touch(run);
    await this.reconcile(run);
    return run;
  }

  childFlow(run, r, { reason = 'first', note = '', attempt = 1 } = {}) {
    const S = run.specialists;
    const text = (value) => ({ type: 'text', default: String(value ?? '') });
    const prompt = `[agent-hub] You are the {{params.label}} in specialist review run ${run.id}, round {{params.round}}${attempt > 1 ? ` (attempt ${attempt})` : ''}. Other read-only specialists review the same commit independently and at the same time; you do not see their reviews.

Your question: {{params.question}}
{{#if params.evidence}}Evidence expected for each finding: {{params.evidence}}
{{/if}}
Task given to the implementer:
{{params.task}}

The implementer reported:
{{params.report}}

Automated checks in the implementer's checkout at {{params.commit}}. A skipped check is not a pass.
{{params.checks}}
{{#if params.previous}}
Findings the owner accepted in the previous round. Context only: check them again on this commit and never assume they were fixed.
{{params.previous}}
{{/if}}{{#if params.note}}
Why you are asked again:
{{params.note}}
{{/if}}
Stay within your question; other specialists cover the rest. Do not edit, stage, commit or push anything, and do not post the review anywhere. Return concrete findings with workspace-relative file paths and line numbers, plus the evidence your question asks for. Set subject to "code" and reviewedCommit to the full SHA of the commit you reviewed, {{params.commit}}. A review of any other commit is not accepted.

{{blueprint.review}}`;
    const format = `[agent-hub] Your review did not pass the format check:\n{{checks}}\n\nResend the complete review as one fenced json block (review.v1) with reviewedCommit set to {{params.commit}}, fixing exactly these points.\n\n{{blueprint.review}}`;
    return {
      id: 'specialist-reviewer', name: `${r.label} · round ${S.round}`, hold: false,
      roles: { reviewer: { label: r.label, hint: 'Read-only specialist reviewer' } },
      params: {
        task: text(run.params?.task), label: text(r.label), question: text(r.question), evidence: text(r.evidence),
        report: text(S.report || '(no report)'), checks: text(S.checksText || '(none recorded)'), previous: text(S.previous),
        note: text(note), round: text(S.round), commit: text(S.commit), reason: text(reason),
      },
      git: { mode: 'review', role: 'reviewer' },
      checks: { 'review-schema': { type: 'schema', label: 'Review format', schema: 'review.v1', strict: true } },
      steps: [
        { id: 'review', role: 'reviewer', label: r.label, prompt, git: 'review', checks: ['review-schema'], route: { checks: { any_fail: 'review' }, default: 'done' }, retry: { format: { max: FORMAT_REPAIRS, prompt: format } }, onExhausted: 'invalid' },
        { id: 'done', role: 'reviewer', label: 'Review ready', terminal: true },
        { id: 'invalid', role: 'reviewer', label: 'No valid review', terminal: true, outcome: 'failed' },
      ],
    };
  }

  /** Start one reviewer's child run for the current round: on the round's commit, with the same handoff as every other reviewer. */
  async startChild(run, r, { reason = 'first', note = '' } = {}) {
    const e = this.engine; const S = run.specialists;
    const attempt = this.children(run).filter((c) => c.parentRole === r.role && c.specialist.round === S.round).length + 1;
    const sid = run.bindings[r.role];
    try {
      const child = await e.start(
        { flowId: 'specialist-reviewer', bindings: { reviewer: sid }, artifacts: run.transport, hold: e.holdsFor(run, sid) },
        { flow: this.childFlow(run, r, { reason, note, attempt }), parent: run, parentRole: r.role, specialist: { round: S.round, attempt, reason, commit: S.commit }, git: S.git, gitPlan: { ...run.gitPlan, mode: 'review', existing: true } },
      );
      if (S.startErrors) delete S.startErrors[r.role];
      return child;
    } catch (err) {
      S.startErrors ||= {}; S.startErrors[r.role] = { round: S.round, error: err.message, at: Date.now() };
      e.history(run, { step: run.step, event: 'reviewer-start-failed', role: r.role, note: `${r.label}: ${err.message}` });
      this.hub.log(`run ${run.id}: the ${r.role} review could not be started: ${err.message}`);
      return null;
    }
  }

  /** The 3-second tick and every child's end: start what is missing, stop what is overdue, gather a settled round. */
  async reconcile(run) {
    if (!run?.flow?.specialists || !run.specialists) return;
    const step = this.engine.stepOf(run, run.step);
    if (this.locks.has(run.id) || run.status !== 'running' || !step?.parallel) return;
    this.locks.add(run.id);
    const S = run.specialists;
    try {
      const round = S.round; const limit = this.timeoutMs(run);
      for (const r of this.reviewers(run)) {
        if (run.status !== 'running' || run.step !== step.id) break;
        const child = this.current(run, r.role, round);
        if (!child) { if (S.startErrors?.[r.role]?.round !== round) await this.startChild(run, r); continue; }
        const delivered = child.specialist.deliveredAt;
        if (limit && delivered && active(child) && !S.timedOut[child.id] && Date.now() - delivered > limit) {
          S.timedOut[child.id] = Date.now();
          this.engine.history(run, { step: step.id, event: 'reviewer-timed-out', role: r.role, note: `${r.label}: no review of ${short(S.commit)} within ${run.params.reviewTimeoutMin} min; stopped` });
          this.engine.stop(child.id, `no review within ${run.params.reviewTimeoutMin} min (timed out by the specialist review)`);
          this.engine.persistAll();
        }
      }
      const settled = this.reviewers(run).every((r) => { const c = this.current(run, r.role, round); return c ? !active(c) : S.startErrors?.[r.role]?.round === round; });
      if (run.status === 'running' && run.step === step.id && settled) await this.gather(run, step);
    } catch (err) {
      S.error = err.message;
      this.engine.persistAll(); this.engine.touch(run);
      this.hub.log(`specialist review ${run.id}: ${err.message}`);
    } finally { this.locks.delete(run.id); }
  }

  /** Every reviewer of the round has settled: correct a wrong commit once, then route or pause for the owner. */
  async gather(run, step) {
    const e = this.engine; const S = run.specialists;
    const results = this.results(run);
    const fix = results.filter((r) => r.status === 'wrong-commit' && (S.corrections[r.role] || 0) < COMMIT_CORRECTIONS);
    if (fix.length) {
      for (const r of fix) {
        S.corrections[r.role] = (S.corrections[r.role] || 0) + 1;
        e.history(run, { step: step.id, event: 'reviewer-corrected', role: r.role, note: `${r.label}: ${r.detail} Asked once to review ${short(S.commit)}.` });
        await this.startChild(run, this.reviewers(run).find((x) => x.role === r.role), { reason: 'correction', note: `${r.detail} Review commit ${S.commit} and send the complete review again; its reviewedCommit must be that SHA.` });
      }
      e.persistAll(); e.touch(run);
      return;
    }
    const { review, sources, complete } = consolidate(results, { round: S.round, commit: S.commit });
    const mode = String(run.params?.humanReview || 'findings');
    S.verification = verification(S.checks, S.commit);
    const clean = complete && review.verdict === 'approve' && !review.items.length;
    if (clean && S.verification.status === 'not-run') return this.pause(run, step, { review, sources, complete, results });
    if (clean && mode !== 'all') {
      const rev = this.publish(run, step, review, { action: 'approve', by: 'reviewers' });
      return this.proceed(run, step, 'finish', { value: review, rev, sources, note: '', by: 'reviewers', reason: 'every reviewer approved with no findings' });
    }
    if (complete && mode === 'off') {
      const rev = this.publish(run, step, review, { action: 'pass', by: 'reviewers' });
      return this.proceed(run, step, 'implement', { value: review, rev, sources, note: '', by: 'reviewers', reason: 'humanReview is off: every valid finding goes to the implementer' });
    }
    return this.pause(run, step, { review, sources, complete, results });
  }

  /** Store a consolidated or owner-decided review as a revision of the parent run (nothing without a database). */
  publish(run, step, value, audit) {
    if (!this.hub.artifacts || !this.hub.db) return null;
    try { return this.hub.artifacts.publish(run, { schema: 'review.v1', content: value, step: step.id, role: null, sessionId: null, source: audit.by === 'owner' ? 'owner' : 'hub', parentId: audit.parentId || null, audit: { ...audit, round: run.specialists.round, commit: run.specialists.commit } }); }
    catch (err) { this.hub.log(`run ${run.id}: the specialist review of round ${run.specialists.round} could not be stored: ${err.message}`); return null; }
  }

  pause(run, step, { review, sources, complete, results }) {
    const e = this.engine; const S = run.specialists;
    // A blocked round can have no review items. Preserve that evidence on the gate, not as an invalid review.v1.
    const rev = !complete && !review.items.length ? null : this.publish(run, step, review, { action: 'gathered', by: 'reviewers' });
    const since = Math.max(Date.now(), (S.lastSince || 0) + 1);
    S.lastSince = since;
    run.status = 'paused'; run.expecting = null;
    run.step = step.gate?.step || 'review-human';
    const reviewers = results.map(({ review: _value, ...r }) => r);
    run.gate = {
      kind: 'specialists', step: step.id, since, round: S.round, commit: S.commit, git: S.git, complete, reviewers, sources,
      artifactId: rev?.id || null, executionId: S.handoffExecution || null, sessionId: null, role: null,
      message: S.report, checks: S.checks, checksText: S.checksText, original: structuredClone(review), review: structuredClone(review),
    };
    e.bump(run);
    const open = reviewers.filter((r) => r.status !== 'valid');
    e.history(run, { step: step.id, event: 'paused', note: complete ? `waiting for the owner: ${review.items.length} finding(s) from ${reviewers.length} reviewer(s) on ${short(S.commit)}` : `blocked: ${open.map((r) => `${r.label} ${STATUS[r.status].toLowerCase()}`).join(', ')}; approval needs every review` });
    this.carryDraft(run);
    this.hub.alert({ level: complete ? 'info' : 'warn', runId: run.id, title: complete ? `Run ${run.id} waits for your review` : `Run ${run.id}: review round ${S.round} is incomplete`, detail: complete ? `${review.items.length} finding(s) from ${reviewers.length} reviewers. Keep, drop or edit them, then send one set to the implementer or approve.` : `${open.map((r) => `${r.label}: ${STATUS[r.status].toLowerCase()}`).join('; ')}. Retry the affected reviewer; approval stays blocked until every review is valid.`, key: `gate:${run.id}:${since}` });
    e.persistAll(); e.touch(run);
    return run;
  }

  /**
   * A pause that replaces one of the same round after a retry starts from the owner's saved decisions: items whose
   * source is unchanged and items the owner added keep their state; the retried reviewer's findings arrive fresh.
   */
  carryDraft(run) {
    const S = run.specialists; const g = run.gate; const from = S.carry;
    S.carry = null;
    if (!from || from.round !== S.round || !this.hub.reviewDrafts || !this.hub.db) return;
    try {
      const old = this.hub.reviewDrafts.get(run.id, `gate:${from.since}`);
      if (!old?.data || !Array.isArray(old.data.items)) return;
      const keep = old.data.items.filter((it) => { const was = from.sources?.[it.id]; const now = g.sources[it.id]; return was ? now && now.runId === was.runId : !now; });
      this.hub.reviewDrafts.save(run.id, { key: `gate:${g.since}`, rev: 0, data: { ...old.data, items: keep, artifactId: g.artifactId }, client: 'hub' });
    } catch (err) { this.hub.log(`run ${run.id}: the owner's draft could not be carried to the new pause: ${err.message}`); }
  }

  /** Leave the review stage for `to` (finish or implement) with the decided review as the transition's artifact. */
  async proceed(run, step, to, { value, rev, sources, note, by, reason, returned = false }) {
    const e = this.engine; const S = run.specialists;
    run.status = 'running'; run.gate = null; e.bump(run);
    run.lastArtifact = { kind: 'review', step: step.id, ...(rev ? { revisionId: rev.id } : {}), value };
    S.feedback = to === 'implement' && !returned ? feedbackText(value, sources) : '';
    S.returned = returned;
    e.history(run, { step: step.id, event: 'routed', route: { to, by, reason }, ...(rev ? { artifact: rev.id } : {}) });
    this.hub.log(`run ${run.id}: specialist review round ${S.round} → "${to}" (${reason})`);
    await e.enter(run, to, { message: S.report, checksText: S.checksText, fromStep: step.id, fromSession: null, ownerNote: note, ...(to === 'implement' ? { retryReason: 'findings' } : {}) });
    e.touch(run);
    return run;
  }

  /**
   * The owner's decision at a specialist pause (POST /api/runs/:id/gate with the pause's `since`).
   * pass: the kept findings, grouped by reviewer, go to the implementer in one message; at least one must be kept.
   * approve: only when every reviewer returned a valid review of the assigned commit.
   * return: back to the implementer with a note and no findings.
   * retry: ask the named reviewers (default: every incomplete one) again; valid reviews of the round are kept.
   * Everything is checked and the pause is consumed before the first await, so a repeated or concurrent submission of
   * the same pause is refused.
   */
  async resolve(run, body = {}) {
    const e = this.engine; const g = run.gate; const S = run.specialists;
    const { action = 'pass', review = null, note = '', since = null, round = null, commit = null, draftRev = null, roles = null } = body && typeof body === 'object' ? body : {};
    if (!['pass', 'approve', 'return', 'retry'].includes(action)) throw error(400, 'invalid_action', 'action must be pass, approve, return or retry');
    if (since == null || since !== g.since) throw conflict('stale_decision', 'This review decision is for an earlier pause; refresh before deciding', { since: g.since });
    if ((round != null && Number(round) !== g.round) || (commit != null && commit !== g.commit)) throw conflict('stale_decision', `This pause is round ${g.round} of commit ${short(g.commit)}; refresh before deciding`, { round: g.round, commit: g.commit });
    const stored = this.hub.db ? this.hub.reviewDrafts?.get(run.id, `gate:${g.since}`)?.rev || 0 : 0;
    if (stored > 0 && draftRev !== stored) throw conflict('draft_stale', `Only the current draft can be submitted: it is at revision ${stored}${draftRev == null ? '' : `, this decision was made on revision ${draftRev}`}. Load it, then decide.`, { rev: stored });
    e.notRetrying(run);
    const step = e.stepOf(run, g.step);
    const reviewers = this.reviewers(run);
    const noteText = String(note || '').trim().slice(0, 4000);
    const decision = { verification: S.verification, round: g.round, commit: g.commit, since: g.since, draftRev: stored, action, at: Date.now(), note: noteText || null };

    if (action === 'retry') {
      const allowed = g.reviewers.filter((r) => r.status !== 'valid').map((r) => r.role);
      const want = roles == null ? allowed : Array.isArray(roles) ? roles : null;
      if (!want || want.some((x) => typeof x !== 'string')) throw error(400, 'invalid_roles', 'roles must be a list of reviewer roles');
      if (!want.length) throw conflict('nothing_to_retry', 'Every review of this round is valid; there is nothing to retry');
      for (const role of want) {
        const r = g.reviewers.find((x) => x.role === role);
        if (!r) throw error(400, 'invalid_roles', `${role} is not a reviewer of this run`);
        if (r.status === 'valid') throw conflict('review_kept', `${r.label} returned a valid review of ${short(g.commit)}; it is kept and not asked again`);
      }
      if (this.locks.has(run.id)) throw conflict('busy', 'The reviews of this run are being updated; try again in a moment');
      S.decisions = [...(S.decisions || []), { ...decision, roles: want }];
      S.carry = { round: g.round, since: g.since, sources: g.sources };
      run.status = 'running'; run.gate = null; run.step = step.id;
      run.expecting = { stepId: step.id, sessionId: null, listen: [], since: Date.now() };
      e.bump(run);
      e.history(run, { step: step.id, event: 'reviewers-retried', note: `retry ${want.join(', ')} on ${short(g.commit)}${noteText ? `: ${noteText}` : ''}` });
      e.persistAll();
      // Held until every retried reviewer has its new run: the tick must not gather the old results in between.
      this.locks.add(run.id);
      try {
        for (const role of want) {
          S.retries[role] = (S.retries[role] || 0) + 1;
          S.corrections[role] = 0;
          if (S.startErrors) delete S.startErrors[role];
          const r = reviewers.find((x) => x.role === role);
          await this.startChild(run, r, { reason: 'retry', note: `The owner asked for this review again (the earlier result: ${STATUS[g.reviewers.find((x) => x.role === role).status].toLowerCase()}).${noteText ? `\nOwner note: ${noteText}` : ''}` });
        }
      } finally { this.locks.delete(run.id); }
      e.persistAll(); e.touch(run);
      await this.reconcile(run); // a reviewer that could not be started settles the round now
      return run;
    }

    if (action === 'return') {
      if (!noteText) throw error(400, 'note_required', 'Say what the implementer should do: returning without findings needs a note');
      S.decisions = [...(S.decisions || []), decision];
      const value = { ...g.original, items: [], verdict: 'changes_requested', notes: `Owner note: ${noteText}` };
      return this.proceed(run, step, 'implement', { value, rev: null, sources: {}, note: noteText, by: 'owner', reason: 'return: back to the implementer with the owner\'s note', returned: true });
    }

    const base = review && typeof review === 'object' && !Array.isArray(review) ? review : g.review;
    const value = { ...g.original, ...base, schema: 'review.v1', subject: 'code', reviewedCommit: g.commit, items: (Array.isArray(base.items) ? base.items : []).filter((it) => it && !it.dropped).map(({ dropped, ...it }) => it) };
    if (action === 'approve') {
      const open = g.reviewers.filter((r) => r.status !== 'valid');
      if (!g.complete || open.length) throw conflict('review_incomplete', `Approval needs a valid review of ${short(g.commit)} from every reviewer: ${open.map((r) => `${r.label} is ${STATUS[r.status].toLowerCase()}`).join(', ')}. Retry them, send the findings to the implementer, or return the work.`, { reviewers: open.map((r) => r.role) });
      value.verdict = 'approve';
    } else {
      if (!value.items.length) throw conflict('no_findings', 'Every finding was dropped: approve the commit, or return the work to the implementer with a note');
      value.verdict = 'changes_requested';
    }
    const errs = validate(reviewSchema(), value).concat(action === 'approve' ? [] : consistency('review', value));
    if (errs.length) throw error(400, 'invalid_review', `edited review is not valid: ${errs.map((x) => `${x.path} ${x.message}`).join('; ')}`);
    if (noteText) value.notes = `${value.notes ? `${value.notes}\n\n` : ''}Owner note: ${noteText}`;
    const before = new Map((g.original.items || []).map((it) => [it.id, it]));
    const kept = value.items.filter((it) => before.has(it.id)).map((it) => it.id);
    const items = {};
    for (const k of before.keys()) items[k] = kept.includes(k) ? (JSON.stringify(before.get(k)) === JSON.stringify(value.items.find((it) => it.id === k)) ? 'kept' : 'changed') : 'dropped';
    for (const it of value.items) if (!before.has(it.id)) items[it.id] = 'added';
    S.decisions = [...(S.decisions || []), { ...decision, kept: kept.length, dropped: [...before.keys()].length - kept.length, added: value.items.length - kept.length }];
    const rev = this.publish(run, step, value, { action, by: 'owner', note: noteText || null, items, parentId: g.artifactId });
    return this.proceed(run, step, action === 'approve' ? 'finish' : 'implement', { value, rev, sources: g.sources, note: noteText, by: 'owner', reason: action === 'approve' ? 'the owner approved the commit' : `the owner passed ${value.items.length} finding(s) on` });
  }

  /** What the run page shows: the round, its commit, each reviewer's state and the decisions so far. */
  view(run) {
    if (!run.flow.specialists) return null;
    const S = run.specialists || {};
    const reviewers = S.round ? this.results(run).map(({ review, ...r }) => r) : this.reviewers(run).map((r) => ({ role: r.role, label: r.label, question: r.question, status: 'missing', detail: null }));
    return { round: S.round || 0, commit: S.commit || null, verification: S.verification || verification(S.checks, S.commit), startedAt: S.startedAt || null, timeoutMin: Number(run.params?.reviewTimeoutMin) || 0, reviewers, decisions: S.decisions || [], error: S.error || null };
  }

  /** Template values for the implementer's prompts ({{specialists.feedback}} …). */
  context(run) {
    const S = run.specialists || {};
    return { round: S.round || 0, commit: S.commit || '', feedback: S.feedback || '', returned: S.returned ? 'yes' : '' };
  }

  stopChildren(run, reason) { for (const child of this.children(run)) if (active(child)) this.engine.stop(child.id, reason); }
}
