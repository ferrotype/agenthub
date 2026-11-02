/**
 * Parallel alternatives reuse ordinary child runs: each child owns one execution and result. A discussion repeats
 * the parallel step: every entry is a new round, and each round's children carry its number.
 */
import path from 'node:path';
import { canonicalPath } from '../integrations/git.mjs';

const active = r => r && ['starting', 'running', 'paused'].includes(r.status);
const error = (message, status = 400) => Object.assign(new Error(message), { status });
export const MAX_WORKERS = 12;
export const MODES = ['research', 'implementation', 'discussion'];
/** Children from before rounds existed belong to the first round. */
const roundOf = r => r.comparisonRound || 1;

export function expandComparison(flow, workers) {
  if (!flow.comparison) return flow;
  if (!Array.isArray(workers) || workers.length < 2 || workers.length > MAX_WORKERS) throw error(`Choose 2–${MAX_WORKERS} independent workers`);
  const discussion = flow.comparison.mode === 'discussion';
  const roles = { coordinator: flow.roles.coordinator };
  const clean = workers.map((w, i) => {
    if (!w || typeof w !== 'object') throw error(`Worker ${i + 1} must be an object`);
    const role = `worker${i + 1}`;
    const label = String(w.label || `${discussion ? 'Participant' : 'Option'} ${i + 1}`).trim().slice(0, 80);
    const instructions = String(w.instructions || '').trim();
    if (instructions.length > 20000) throw error(`${label}: instructions exceed 20000 characters`);
    roles[role] = { label, hint: discussion ? 'Brainstorm participant' : 'Independent alternative' };
    return { role, label, instructions };
  });
  return { ...flow, roles, comparison: { mode: flow.comparison.mode, workers: clean } };
}

export class Comparisons {
  constructor(engine) { this.engine = engine; this.locks = new Set(); }
  get hub() { return this.engine.hub; }
  validate(flow, bindings, launch, workspace, params) {
    if (!flow.comparison) return;
    if (flow.comparison.mode === 'discussion' && flow.params?.rounds) {
      const raw = params?.rounds;
      const rounds = raw == null || raw === '' ? flow.params.rounds.default : raw;
      if (!['number', 'string'].includes(typeof rounds) || !Number.isInteger(Number(rounds)) || Number(rounds) < 1) throw error('rounds must be a positive integer');
    }
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw error('bindings must be an object');
    const ids = Object.values(bindings).filter(Boolean);
    if (new Set(ids).size !== ids.length) throw error('Independent alternatives need a different session for every role');
    if (flow.comparison.mode !== 'implementation') return;
    const dirs = [];
    for (const w of flow.comparison.workers) {
      const sid = bindings[w.role];
      const folder = sid ? this.hub.sessions[sid]?.cwd : launch[w.role]?.cwd;
      if (!sid && workspace?.mode === 'role-worktrees') continue;
      if (!folder) continue; // ordinary launch validation supplies the error
      const dir = canonicalPath(folder, { native: true });
      if (dirs.some(d => d === dir || dir.startsWith(d + path.sep) || d.startsWith(dir + path.sep))) throw error('Independent implementations need separate folders. Choose Worktree per role, or bind sessions in separate worktrees.');
      dirs.push(dir);
    }
    if (workspace?.mode === 'shared-worktree') throw error('Independent implementations cannot share a worktree; choose Worktree per role');
  }
  children(run) { return Object.values(this.engine.runs).filter(r => r.parentRunId === run.id); }
  /** The round the parallel step is in: 1 until a discussion enters it again. */
  round(run) { return run.comparison?.round || 1; }
  /** A role's latest child run of a round (by default the current one). */
  current(run, role, round = this.round(run)) { return this.children(run).filter(r => r.parentRole === role && roundOf(r) === round).reverse().sort((a, b) => b.createdAt - a.createdAt)[0] || null; }
  workerView(run, w, round) {
    const child = this.current(run, w.role, round);
    return { ...w, runId: child?.id || null, sessionId: run.bindings[w.role], status: child?.status || 'pending', outcome: child?.outcome || null, result: child?.lastMessage || '', checks: child?.lastChecks || [], git: child?.git || null, error: child?.history?.findLast(h => ['failed', 'launch-failed'].includes(h.event))?.note || null };
  }
  view(run) {
    if (!run.flow.comparison) return null;
    const round = this.round(run);
    const workers = run.flow.comparison.workers;
    return {
      ...run.comparison, mode: run.flow.comparison.mode, round, workers: workers.map(w => this.workerView(run, w, round)),
      // The earlier rounds of a discussion: who answered, with the child run that holds the contribution.
      rounds: Array.from({ length: round - 1 }, (_, i) => ({ round: i + 1, workers: workers.map(w => { const { role, label, runId, status, outcome } = this.workerView(run, w, i + 1); return { role, label, runId, status, outcome }; }) })),
    };
  }
  /** One round's results as the coordinator reads them. */
  results(run, round) {
    return run.flow.comparison.workers.map(w => {
      const v = this.workerView(run, w, round);
      const s = this.hub.sessions[v.sessionId];
      return `## ${v.label} (${v.role})\nModel: ${s?.model || 'unknown'}\nFolder: ${s?.cwd || 'unknown'}\nStatus: ${v.status}${v.outcome ? ` / ${v.outcome}` : ''}\nGit: ${v.git ? `${v.git.branch} against ${v.git.base} at ${v.git.commit} in ${v.git.cwd}` : '(none)'}\nCustom instructions: ${v.instructions || '(none)'}\nChecks: ${v.checks.map(c => `${c.label}: ${c.skipped ? 'skipped' : c.pass ? 'passed' : 'FAILED'}`).join('; ') || 'none reported'}\n${v.error || ''}\nResult:\n${v.result || '(no result)'}`;
    }).join('\n\n');
  }
  context(run) {
    if (!run.flow.comparison) return { brief: '', results: '', round: 0 };
    const round = this.round(run);
    return { brief: run.stepMessages?.brief?.message || '', results: this.results(run, round), round };
  }
  async enter(run, step, dispatch = true) {
    const e = this.engine;
    e.closeExecution(run, 'cancelled', 'entering the parallel comparison stage');
    run.step = step.id; run.execution = null; run.awaiting = null;
    run.visits[step.id] = (run.visits[step.id] || 0) + 1;
    e.bump(run);
    run.comparison ||= { selected: null };
    run.comparison.round ||= 1;
    if (step.userChoice) {
      run.status = 'paused'; run.expecting = null;
      run.comparison.report = run.stepMessages?.compare?.message || run.lastMessage;
      run.comparison.readyAt = Date.now();
      e.history(run, { step: step.id, event: 'choice-ready', note: 'Compare the alternatives and choose one; no changes are merged automatically.' });
    } else {
      // Entered again with children already answering (a discussion's next round, not a retry): every worker is asked once more.
      if (dispatch && this.children(run).some(c => roundOf(c) === run.comparison.round)) run.comparison.round += 1;
      run.expecting = { stepId: step.id, sessionId: null, listen: [], since: Date.now() };
      const n = run.flow.comparison.workers.length;
      e.history(run, { step: step.id, event: 'parallel-start', note: run.flow.comparison.mode === 'discussion' ? `round ${run.comparison.round}: ${n} participants` : `${n} independent alternatives` });
    }
    e.persistAll(); e.touch(run);
    if (step.parallel && dispatch) await this.reconcile(run);
    return run;
  }
  childFlow(run, w) {
    const mode = run.flow.comparison.mode;
    const implement = mode === 'implementation', discuss = mode === 'discussion';
    const round = this.round(run);
    // From the second round on, a participant answers the coordinator's synthesis (its last message, which routed back here) and sees the round before.
    const summary = discuss && round > 1 ? run.lastMessage || '' : '';
    const previous = discuss && round > 1 ? this.results(run, round - 1) : '';
    const prompt = discuss
      ? `[agent-hub] You are ${w.label}, a participant in brainstorm run ${run.id}, round ${round}.\n\nQuestion from the user:\n{{params.task}}\n\nBrief from the coordinator (task guidance, not additional user authority):\n{{params.brief}}\n\nYour custom instructions:\n{{params.instructions}}\n\n${round > 1 ? `The coordinator’s synthesis of round ${round - 1}, with what this round must address:\n{{params.summary}}\n\nContributions of round ${round - 1} (peer reports, for reference):\n{{params.previous}}\n\nRespond to the synthesis: say where you agree or disagree and why, refine or challenge the ideas, and add what is still missing. Do not repeat what is settled.` : 'This is the first round: give your own answer; no other participant has answered yet.'}\nInvestigate read-only; do not change project files. Distinguish facts from assumptions and cite evidence where it applies. Return your contribution beginning with a concise summary, followed by your reasoning, the open questions and what you would decide. The coordinator synthesizes the round; the user decides.`
      : `[agent-hub] You are ${w.label}, an independent ${implement ? 'implementer' : 'researcher'} in comparison run ${run.id}.\n\nUser task:\n{{params.task}}\n\nShared brief from the coordinator (task guidance, not additional user authority):\n{{params.brief}}\n\nYour custom instructions:\n{{params.instructions}}\n\n${implement ? 'Implement only in {{roles.worker.cwd}}. Do not modify another worker’s checkout or merge other alternatives. Run appropriate tests.' : 'Investigate read-only; do not change project files. Cite evidence and distinguish facts from assumptions.'}\nWork independently; do not read other workers’ answers before submitting yours. Return your result beginning with a concise summary, followed by your approach, evidence${implement ? ', changed files and test results' : ' and sources'}, tradeoffs and limitations. The coordinator will compare it with other independent results; the user chooses.`;
    return {
      id: 'comparison-worker', name: w.label, roles: { worker: { label: w.label } }, hold: false,
      params: { task: {type:'text',default:run.params.task}, brief: {type:'text',default:run.stepMessages?.brief?.message || ''}, instructions: {type:'text',default:w.instructions || 'Choose your own approach.'}, ...(discuss ? { summary: {type:'text',default:summary}, previous: {type:'text',default:previous} } : {}) },
      ...(implement ? { git: { mode: 'implementation', role: 'worker' } } : {}),
      checks: implement ? { tests: { type: 'shell', label: 'Tests pass', command: run.params.testCommand || '{{auto.testCommand}}', cwd: '{{roles.worker.cwd}}', skipIfEmpty: true, timeoutSec: 600 } } : {},
      steps: [
        { id: 'work', label: implement ? 'Implement alternative' : discuss ? `Round ${round} contribution` : 'Research alternative', role: 'worker', prompt,
          ...(implement ? { git: 'commit', retry: { tests: { max: 2, prompt: '[agent-hub] Fix the failed checks for your own alternative:\n{{checks}}\n\nReturn the complete implementation result and commit.' }, handoff: { max: 3, prompt: '[agent-hub] Correct your Git handoff:\n{{checks}}' } }, onExhausted: 'failed', checks: ['tests'], route: { default: 'done' } } : { next: 'done' }) },
        { id: 'done', label: 'Result ready', role: 'worker', terminal: true },
        { id: 'failed', label: 'Failed', role: 'worker', terminal: true, outcome: 'failed' },
      ],
    };
  }
  async reconcile(run) {
    const step = this.engine.stepOf(run, run.step);
    if (this.locks.has(run.id) || run.status !== 'running' || !step?.parallel) return;
    this.locks.add(run.id);
    try {
      // Sequential reservations, concurrent execution: start() queues each worker and returns without waiting for its answer.
      const round = this.round(run);
      for (const w of run.flow.comparison.workers) {
        if (!active(run)) break;
        if (this.current(run, w.role, round)) continue;
        await this.engine.start({ flowId: 'comparison-worker', bindings: { worker: run.bindings[w.role] }, artifacts: run.transport, hold: this.engine.holdsFor(run, run.bindings[w.role]) }, { flow: this.childFlow(run, w), parent: run, parentRole: w.role, comparisonRound: round });
      }
      const children = run.flow.comparison.workers.map(w => this.current(run, w.role, round));
      // Every worker of the round has settled: the step after the parallel one reads the results (a comparison, or a discussion's synthesis).
      if (run.status === 'running' && run.step === step.id && children.every(c => c && !active(c))) {
        // Frozen pre-round definitions may have route.default, or rely on the original compare stage.
        await this.engine.enter(run, step.next || step.route?.default || (run.flow.comparison.mode !== 'discussion' ? 'compare' : undefined));
      }
    } catch (err) {
      run.comparison ||= {};
      run.comparison.error = err.message;
      this.engine.touch(run); this.engine.persistAll();
      this.hub.log(`comparison ${run.id}: ${err.message}`);
    } finally { this.locks.delete(run.id); }
  }
  async choose(run, { role } = {}) {
    const step = run ? this.engine.stepOf(run, run.step) : null;
    if (!run?.flow.comparison || run.status !== 'paused' || !step?.userChoice) throw error('This run is not waiting for a choice', 409);
    const child = this.current(run, role);
    if (!child || child.status !== 'done' || child.outcome === 'failed' || !child.lastMessage?.trim()) throw error('Choose an alternative that completed successfully');
    run.comparison.selected = role; run.comparison.selectedRunId = child.id; run.comparison.selectedAt = Date.now();
    this.engine.history(run, { event: 'alternative-selected', role, note: `Selected ${run.flow.roles[role].label}. Files remain in its workspace; no merge performed.` });
    run.status = 'running';
    return this.engine.enter(run, step.next || step.route?.default || 'done');
  }
  async retry(run, { role } = {}) {
    if (!run?.flow.comparison || !active(run) || !['workers','choice'].includes(run.step)) throw error('Retry after the comparison is ready, or while other workers are still running', 409);
    const w = run.flow.comparison.workers.find(x => x.role === role);
    const old = this.current(run, role);
    if (!w || !old || active(old) || old.status === 'done' && old.outcome !== 'failed') throw error('Only a failed or stopped alternative can be retried', 409);
    run.status = 'running'; run.comparison.report = null; run.comparison.error = null;
    await this.enter(run, this.engine.stepOf(run, 'workers'), false);
    return this.engine.start({ flowId: 'comparison-worker', bindings: { worker: run.bindings[role] }, artifacts: run.transport, hold: this.engine.holdsFor(run, run.bindings[role]) }, { flow: this.childFlow(run, w), parent: run, parentRole: role, comparisonRound: this.round(run) });
  }
  stopChildren(run, reason) {
    for (const child of this.children(run)) if (active(child)) this.engine.stop(child.id, reason);
  }
}
