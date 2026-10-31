/**
 * Hub summaries of a run's task: a short summary of the run's task parameter (the long prompt a
 * person gave the run), written by the hub's own LLM (the one that writes the digest). The
 * original parameter is never changed; the result is kept on the run (`run.taskSummary`, persisted
 * with the run's data in SQLite), keyed to the run and the exact task field and text.
 *
 *  - which field: selectTask() (ui/lib/task.js), shared with the UI; a task shorter than
 *    SUMMARY_MIN_CHARS is shown as it is and never sent to the model
 *  - when: a new run is queued as it starts; any other run only when a client asks
 *    (POST /api/runs/:id/task-summary, sent when someone opens the run), so archives are never
 *    summarized in bulk and listing or reading a run (GET) never starts a model call
 *  - bounded: one job per run (deduplicated by run and source key), MAX_QUEUE waiting, one call at
 *    a time; a stored summary or error is reused, and only an explicit retry asks again
 *  - never on a hook or request path: enqueue() records the job, the call runs on a later tick
 *  - stale results: a job writes only if the run still exists, its task still has the same source
 *    key, and no newer job for the run replaced it. "pending" lives in memory only, so a restart
 *    simply forgets an unfinished job: the run reads "not summarized" and the next open asks again
 *  - ordering: every state carries `epoch` (when this hub process started) and `rev` (a counter that
 *    only grows within it), so a client that gets the same change by SSE and by a slower HTTP reply
 *    keeps the newer one, and a restarted hub's states (even "not summarized") replace older ones
 */
import crypto from 'node:crypto';
import { selectTask } from '../../ui/lib/task.js';
import { SUMMARY_MIN_CHARS } from './summaries.mjs';

const MAX_QUEUE = 50;
const CONCURRENCY = 1;
const HEAD_CHARS = 16_000;
const TAIL_CHARS = 4_000;

export class TaskSummaries {
  constructor(hub, llm, { minChars = SUMMARY_MIN_CHARS } = {}) {
    this.hub = hub; this.llm = llm; this.minChars = minChars;
    this.queue = []; this.jobs = new Map(); // runId -> { key, gen } queued or running
    this.running = 0; this.gen = 0; this.lastRev = 0;
    this.keys = new Map(); // runId -> { text, field, key }: the hash is computed once per task text
  }

  /** The run's task and its source key (run id + field + exact text), or null when it has none to summarize. */
  source(run) {
    const t = selectTask(run?.params);
    if (!t || t.empty) return null;
    const memo = this.keys.get(run.id);
    if (memo && memo.text === t.text && memo.field === t.key) return { field: t.key, text: t.text, key: memo.key };
    const key = crypto.createHash('sha256').update(`${run.id}\0${t.key}\0${t.text}`).digest('hex').slice(0, 24);
    this.keys.set(run.id, { text: t.text, field: t.key, key });
    return { field: t.key, text: t.text, key };
  }

  nextRev() { this.lastRev = Math.max(Date.now(), this.lastRev + 1); return this.lastRev; }

  /** What clients see as run.taskSummary. Never starts work. */
  stateFor(run) {
    const src = this.source(run);
    if (!src) return null;
    const base = { field: src.field, sourceChars: src.text.length, epoch: this.hub.startedAt || 0 };
    if (src.text.trim().length < this.minChars) return { ...base, status: 'short' };
    const job = this.jobs.get(run.id);
    if (job?.key === src.key) return { ...base, status: 'pending', rev: job.rev };
    const stored = run.taskSummary;
    if (stored && stored.key === src.key && (stored.status === 'done' || stored.status === 'error')) {
      const { key, ...rest } = stored;
      return { ...base, ...rest };
    }
    const rev = stored?.rev || 0; // a stale stored result's rev: "none" after it is still newer than nothing
    if (!this.llm.enabled) return { ...base, status: 'unavailable', error: `the hub's LLM is off (${this.llm.reason})`, rev };
    return { ...base, status: 'none', rev };
  }

  /** A run just started: queue its task (if it has a long one). */
  onStarted(run) { if (this.llm.enabled) this.request(run.id); }

  /**
   * Ask for the task summary of one run. Without `retry` a stored summary or error is returned as
   * it is; with it, a new one is generated. Returns { summary } or { error, status }.
   */
  request(runId, { retry = false } = {}) {
    const run = this.hub.runs[runId];
    if (!run) return { error: 'unknown run', status: 404 };
    const src = this.source(run);
    if (!src) return { error: 'this run has no task to summarize', status: 409 };
    const state = this.stateFor(run);
    if (state.status === 'short') return { error: 'the task is short; it is shown in full', status: 409 };
    if (state.status === 'pending') return { summary: state };
    if ((state.status === 'done' || state.status === 'error') && !retry) return { summary: state };
    // Generating needs the LLM: with it off, a cached summary or error stays exactly as it is.
    if (!this.llm.enabled) return { error: `llm disabled: ${this.llm.reason}`, status: 409 };
    if (this.queue.length >= MAX_QUEUE) return { summary: { ...state, status: 'deferred', error: 'the hub has too many task summaries queued; ask again later' } };
    const job = { runId, key: src.key, gen: ++this.gen };
    this.jobs.set(runId, { key: src.key, gen: job.gen, rev: this.nextRev() });
    this.queue.push(job);
    setImmediate(() => this.pump());
    this.hub.flows.touch(run);
    return { summary: this.stateFor(run) };
  }

  pump() {
    while (this.running < CONCURRENCY && this.queue.length) {
      const job = this.queue.shift();
      this.running += 1;
      this.run(job)
        .catch((err) => this.hub.log(`task summary of run ${job.runId} failed: ${err.message}`))
        .finally(() => {
          this.running -= 1;
          if (this.jobs.get(job.runId)?.gen === job.gen) this.jobs.delete(job.runId);
          const run = this.hub.runs[job.runId];
          if (run) this.hub.flows.touch(run);
          this.pump();
        });
    }
  }

  /** Is this job still the one that may write the run's summary? */
  current(job) {
    const run = this.hub.runs[job.runId];
    return run && this.jobs.get(job.runId)?.gen === job.gen && this.source(run)?.key === job.key ? run : null;
  }

  async run(job) {
    let run = this.current(job);
    if (!run) return;
    const src = this.source(run);
    const text = src.text;
    const body = text.length > HEAD_CHARS + TAIL_CHARS ? `${text.slice(0, HEAD_CHARS)}\n[… ${text.length - HEAD_CHARS - TAIL_CHARS} characters omitted …]\n${text.slice(-TAIL_CHARS)}` : text;
    const attempts = (run.taskSummary?.key === job.key ? run.taskSummary.attempts || 0 : 0) + 1;
    const model = this.llm.modelSpec;
    if (!this.llm.enabled) return; // switched off since it was queued: nothing is written
    let result;
    try {
      const out = await this.llm.ask(`Summarize the task a person gave a multi-agent coding run (parameter "${src.field}"). Write 2 to 4 plain sentences, at most 90 words: the goal, the main requirements or constraints, and what counts as done. No preamble, no markdown headings, do not invent details.\n\nTask:\n"""${body}"""`, { reasoning: 'low' });
      const summary = String(out || '').replace(/^\s*(summary|task summary)\s*:\s*/i, '').trim().slice(0, 1200);
      if (!summary) throw new Error('the model returned an empty summary');
      result = { status: 'done', text: summary };
    } catch (err) {
      result = { status: 'error', error: String(err.message || err).slice(0, 300) };
    }
    run = this.current(job);
    if (!run) { this.hub.log(`task summary of run ${job.runId}: result dropped (the run or its task changed, or a newer request replaced it)`); return; }
    const prev = run.taskSummary?.key === job.key && run.taskSummary.status === 'done' ? run.taskSummary : null;
    if (result.status === 'error' && prev) {
      // A failed regeneration keeps the summary it was asked to replace, and says it failed.
      const { regenError, regenAt, ...kept } = prev;
      run.taskSummary = { ...kept, attempts, regenError: result.error, regenAt: Date.now(), rev: this.nextRev() };
    } else {
      run.taskSummary = { ...result, key: job.key, field: src.field, model, sourceChars: text.length, attempts, ts: Date.now(), rev: this.nextRev() };
    }
    this.hub.save();
  }
}
