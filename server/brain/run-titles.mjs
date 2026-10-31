/**
 * Run titles: a short, task-specific name for every run (`run.title`, persisted with the run's data
 * in SQLite), written by the hub's own LLM (the one that writes the digest) and editable by the
 * owner at any time. The flow name and the run id stay separate metadata: naming a run renames
 * nothing else (not its flow, sessions, branches or worktrees).
 *
 *  - from the start: a run begins with a deterministic fallback (fallbackTitle in ui/lib/task.js:
 *    the first line of its task, else the flow name and the run id), written with the run before
 *    POST /api/runs answers, so a title is never missing and never "pending"
 *  - generated once: a new run with a task is queued as it starts (short tasks too; a task summary
 *    has a minimum length, a title does not). Nothing is generated on reads, on open, at startup or
 *    by a migration: a run recorded before titles existed shows a non-persisted fallback (rev 0)
 *    until the owner names it or asks (POST /api/runs/:id/title/generate)
 *  - bounded: one model call at a time, MAX_QUEUE waiting, at most MAX_ATTEMPTS calls per job; a
 *    failed or unusable generation keeps the current text and records the error on `title.generation`
 *  - manual wins: a rename carries the `rev` the client saw; a different current rev is a 409 with
 *    the current title, so two owners never silently lose a save. A generation writes only while the
 *    title still has the rev and input it was queued for and the source is not manual, so a rename
 *    during a generation is never overwritten, and later summaries, retries and restarts never
 *    touch a manual title. Generated titles are stable: nothing regenerates them as the run goes on
 *  - same bounded background pattern as task summaries (server/brain/task-summaries.mjs) with its own
 *    queue: a title job and a summary job of one run do not wait for each other; the LLM gateway
 *    bounds the calls in flight and counts this purpose ("title") separately
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { selectTask, fallbackTitle, normalizeTitle, clipWords, TITLE_MAX } from '../../ui/lib/task.js';

const MAX_QUEUE = 50;
const CONCURRENCY = 1;
const MAX_ATTEMPTS = 2;
const TASK_CHARS = 6_000;

const fail = (status, error) => ({ status, error });

/** The title a run starts with (flows.start writes it with the run). */
export function initialTitle(run, flowName, ts = Date.now()) {
  return { text: fallbackTitle({ task: selectTask(run.params)?.text, flowName, id: run.id }), source: 'fallback', rev: 1, updatedAt: ts };
}

/**
 * The model's answer as a title: its first non-empty line without a "Title:" prefix, wrapping quotes
 * or a trailing period, clipped at a word boundary to TITLE_MAX. Null when nothing usable is left.
 */
export function cleanTitle(out) {
  let s = String(out ?? '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  s = s.replace(/^\s*(run\s+)?title\s*:\s*/i, '').replace(/^[\s"'`“”‘’*_#]+|[\s"'`“”‘’*_.]+$/g, '').trim();
  const { text, error } = normalizeTitle(clipWords(s, TITLE_MAX));
  return error ? null : text;
}

export class RunTitles {
  constructor(hub, llm, { maxAttempts = MAX_ATTEMPTS } = {}) {
    this.hub = hub; this.llm = llm; this.maxAttempts = maxAttempts;
    this.queue = []; this.jobs = new Map(); // runId -> { runId, key, rev, gen }: queued or running
    this.running = 0; this.gen = 0;
  }

  /**
   * What the model is given, with a key for it. The key covers the run, the flow name and the task
   * (field and exact text); the repository name is a hint in the prompt only, since a bound session
   * learns its repository a moment after its first hook and that must not make a result look stale.
   * Null without a task.
   */
  input(run) {
    const t = selectTask(run?.params);
    if (!t || t.empty) return null;
    const flowName = run.flow?.name || run.flowId || '';
    const key = crypto.createHash('sha256').update(`${run.id}\0${flowName}\0${t.key}\0${t.text}`).digest('hex').slice(0, 24);
    return { flowName, repo: this.repoName(run), field: t.key, text: t.text, key };
  }

  /** The repository a run works in, when known: its worktree plan, a bound session's project, a launch folder. */
  repoName(run) {
    if (run.workspace?.repoName) return run.workspace.repoName;
    for (const sid of Object.values(run.bindings || {})) { const s = this.hub.sessions?.[sid]; if (s?.project) return s.project; }
    for (const L of Object.values(run.launch || {})) if (L?.cwd) return path.basename(L.cwd);
    return '';
  }

  /** The persisted title, or the fallback (rev 0, never written) of a run recorded before titles existed. */
  stored(run) {
    const t = run.title;
    if (t && typeof t === 'object' && typeof t.text === 'string' && t.text) return t;
    return { text: fallbackTitle({ task: selectTask(run.params)?.text, flowName: run.flow?.name || run.flowId, id: run.id }), source: 'fallback', rev: 0, updatedAt: null };
  }

  /** What clients see as run.title. Never starts work; a queued or running generation shows as `generation.status: "pending"`. */
  stateFor(run) {
    const t = this.stored(run);
    const job = this.jobs.get(run.id);
    return job ? { ...t, generation: { status: 'pending', attempts: t.generation?.attempts || 0 } } : t;
  }

  /** A run just started: name it in the background (when the LLM is on and the run has a task). */
  onStarted(run) { if (this.llm.enabled) this.enqueue(run); }

  /** POST /api/runs/:id/title/generate: ask for a generated title now. Returns { title } or { error, status }. */
  generate(runId) {
    const run = this.hub.runs[runId];
    if (!run) return fail(404, 'unknown run');
    if (this.stored(run).source === 'manual') return fail(409, 'this run was named by hand; edit the title instead');
    if (!this.input(run)) return fail(409, 'this run has no task to name it from');
    if (!this.llm.enabled) return fail(409, `llm disabled: ${this.llm.reason}`);
    if (this.enqueue(run) === 'full') return fail(503, 'the hub has too many titles queued; ask again later');
    return { title: this.stateFor(run) };
  }

  /** Queue a generation for the run's current title revision and input; a job already queued for them is joined. */
  enqueue(run) {
    const input = this.input(run);
    if (!input) return 'no-input';
    const cur = this.stored(run);
    if (cur.source === 'manual') return 'manual';
    const job = this.jobs.get(run.id);
    if (job && job.key === input.key && job.rev === cur.rev) return 'queued';
    if (this.queue.length >= MAX_QUEUE) return 'full';
    const next = { runId: run.id, key: input.key, rev: cur.rev, gen: ++this.gen };
    this.jobs.set(run.id, next);
    this.queue.push(next);
    setImmediate(() => this.pump());
    return 'queued';
  }

  pump() {
    while (this.running < CONCURRENCY && this.queue.length) {
      const job = this.queue.shift();
      this.running += 1;
      this.run(job)
        .catch((err) => this.hub.log(`title of run ${job.runId} failed: ${err.message}`))
        .finally(() => {
          this.running -= 1;
          if (this.jobs.get(job.runId)?.gen === job.gen) this.jobs.delete(job.runId);
          const run = this.hub.runs[job.runId];
          if (run) this.hub.flows.touch(run);
          this.pump();
        });
    }
  }

  /** The run this job may still write to: it exists, this is its latest job, its title has the rev and input the job was queued for, and nobody named it by hand. */
  current(job) {
    const run = this.hub.runs[job.runId];
    if (!run || this.jobs.get(job.runId)?.gen !== job.gen) return null;
    const cur = this.stored(run);
    return cur.source !== 'manual' && cur.rev === job.rev && this.input(run)?.key === job.key ? run : null;
  }

  prompt({ flowName, repo, field, text }) {
    const task = text.length > TASK_CHARS ? `${text.slice(0, TASK_CHARS)}\n[… ${text.length - TASK_CHARS} characters omitted …]` : text;
    return `Name a multi-agent coding run from the task a person gave it. Answer with the title only: 3 to 8 words, specific to this task, imperative mood like a commit subject or a ticket title, plain text, no quotes, no trailing period, not the flow or tool name, under 80 characters.\n\nFlow: ${flowName || 'unknown'}\n${repo ? `Repository: ${repo}\n` : ''}Task (parameter "${field}"):\n"""${task}"""`;
  }

  async run(job) {
    let run = this.current(job);
    if (!run) return;
    const input = this.input(run);
    const prompt = this.prompt(input);
    const model = this.llm.modelSpec;
    let attempts = 0; let text = null; let error = null;
    while (attempts < this.maxAttempts && !text) {
      if (!this.llm.enabled) return; // switched off since it was queued: nothing is written
      attempts += 1;
      try {
        text = cleanTitle(await this.llm.ask(prompt, { reasoning: 'low', purpose: 'title' }));
        if (!text) throw new Error('the model returned no usable title');
        error = null;
      } catch (err) { error = String(err.message || err).slice(0, 300); }
    }
    run = this.current(job);
    if (!run) { this.hub.log(`title of run ${job.runId}: result dropped (the run or its task changed, it was renamed, or a newer request replaced it)`); return; }
    const prev = this.stored(run);
    const generation = { status: text ? 'done' : 'error', attempts: (prev.generation?.attempts || 0) + attempts, model, inputKey: job.key, ts: Date.now(), ...(error ? { error } : {}) };
    run.title = text ? { text, source: 'generated', rev: prev.rev + 1, updatedAt: Date.now(), generation } : { ...prev, generation };
    this.hub.save();
  }

  /**
   * POST /api/runs/:id/title: the owner names the run. `rev` is the title revision the client was
   * editing; a different current one is a 409 that carries the current title. Any run status.
   * Returns { title } once the write is committed, or { error, status, title? } (503 when it is not).
   */
  rename(runId, { title, rev } = {}) {
    const run = this.hub.runs[runId];
    if (!run) return fail(404, 'unknown run');
    if (!Number.isInteger(rev) || rev < 0) return fail(400, 'rev (the title revision being edited) is required');
    const { text, error } = normalizeTitle(title);
    if (error) return fail(400, error);
    const cur = this.stored(run);
    if (cur.rev !== rev) return { ...fail(409, `the title changed meanwhile (now “${cur.text}”); save again to replace it`), title: this.stateFor(run) };
    const before = { title: run.title, history: Array.isArray(run.history) ? [...run.history] : null };
    run.title = { text, source: 'manual', rev: cur.rev + 1, updatedAt: Date.now(), ...(cur.generation ? { generation: cur.generation } : {}) };
    this.hub.flows.history(run, { event: 'renamed', note: `Title set to “${text}” by the owner${cur.text !== text ? ` (was “${cur.text}”)` : ''}` });
    // Committed before the reply, or not at all: the debounced flush retries failed writes quietly, which
    // is no basis for a success answer. A failed commit puts the run and its history back as they were.
    try { this.hub.db.tx(() => this.hub.db.saveRun(run)); } catch (err) {
      run.title = before.title;
      if (before.history) run.history.splice(0, run.history.length, ...before.history);
      this.hub.log(`run ${run.id}: title not saved: ${err.message}`);
      return fail(503, `the title could not be saved: ${err.message}`);
    }
    this.jobs.delete(run.id); // a queued or running generation finds the rev changed and drops its result
    this.hub.flows.touch(run);
    return { title: this.stateFor(run) };
  }
}
