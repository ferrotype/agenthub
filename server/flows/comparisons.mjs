/** Parallel alternatives reuse ordinary child runs: each child owns one execution and result. */
import path from 'node:path';
import { canonicalPath } from '../integrations/git.mjs';

const active = r => r && ['starting', 'running', 'paused'].includes(r.status);
const error = (message, status = 400) => Object.assign(new Error(message), { status });
export const MAX_WORKERS = 12;

export function expandComparison(flow, workers) {
  if (!flow.comparison) return flow;
  if (!Array.isArray(workers) || workers.length < 2 || workers.length > MAX_WORKERS) throw error(`Choose 2–${MAX_WORKERS} independent workers`);
  const roles = { coordinator: flow.roles.coordinator };
  const clean = workers.map((w, i) => {
    if (!w || typeof w !== 'object') throw error(`Worker ${i + 1} must be an object`);
    const role = `worker${i + 1}`;
    const label = String(w.label || `Option ${i + 1}`).trim().slice(0, 80);
    const instructions = String(w.instructions || '').trim();
    if (instructions.length > 20000) throw error(`${label}: instructions exceed 20000 characters`);
    roles[role] = { label, hint: 'Independent alternative' };
    return { role, label, instructions };
  });
  return { ...flow, roles, comparison: { mode: flow.comparison.mode, workers: clean } };
}

export class Comparisons {
  constructor(engine) { this.engine = engine; this.locks = new Set(); }
  get hub() { return this.engine.hub; }
  validate(flow, bindings, launch, workspace) {
    if (!flow.comparison) return;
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
  current(run, role) { return this.children(run).filter(r => r.parentRole === role).reverse().sort((a, b) => b.createdAt - a.createdAt)[0] || null; }
  view(run) {
    if (!run.flow.comparison) return null;
    return { ...run.comparison, mode: run.flow.comparison.mode, workers: run.flow.comparison.workers.map(w => {
      const child = this.current(run, w.role);
      return { ...w, runId: child?.id || null, sessionId: run.bindings[w.role], status: child?.status || 'pending', outcome: child?.outcome || null, result: child?.lastMessage || '', checks: child?.lastChecks || [], git: child?.git || null, error: child?.history?.findLast(h => ['failed', 'launch-failed'].includes(h.event))?.note || null };
    }) };
  }
  context(run) {
    const view = this.view(run);
    if (!view) return { brief: '', results: '' };
    return {
      brief: run.stepMessages?.brief?.message || '',
      results: view.workers.map(w => {
        const s = this.hub.sessions[w.sessionId];
        return `## ${w.label} (${w.role})\nModel: ${s?.model || 'unknown'}\nFolder: ${s?.cwd || 'unknown'}\nStatus: ${w.status}${w.outcome ? ` / ${w.outcome}` : ''}\nGit: ${w.git ? `${w.git.branch} against ${w.git.base} at ${w.git.commit} in ${w.git.cwd}` : '(none)'}\nCustom instructions: ${w.instructions || '(none)'}\nChecks: ${w.checks.map(c => `${c.label}: ${c.skipped ? 'skipped' : c.pass ? 'passed' : 'FAILED'}`).join('; ') || 'none reported'}\n${w.error || ''}\nResult:\n${w.result || '(no result)'}`;
      }).join('\n\n'),
    };
  }
  async enter(run, step, dispatch = true) {
    const e = this.engine;
    e.closeExecution(run, 'cancelled', 'entering the parallel comparison stage');
    run.step = step.id; run.execution = null; run.awaiting = null;
    run.visits[step.id] = (run.visits[step.id] || 0) + 1;
    e.bump(run);
    run.comparison ||= { selected: null };
    if (step.userChoice) {
      run.status = 'paused'; run.expecting = null;
      run.comparison.report = run.stepMessages?.compare?.message || run.lastMessage;
      run.comparison.readyAt = Date.now();
      e.history(run, { step: step.id, event: 'choice-ready', note: 'Compare the alternatives and choose one; no changes are merged automatically.' });
    } else {
      run.expecting = { stepId: step.id, sessionId: null, listen: [], since: Date.now() };
      e.history(run, { step: step.id, event: 'parallel-start', note: `${run.flow.comparison.workers.length} independent alternatives` });
    }
    e.persistAll(); e.touch(run);
    if (step.parallel && dispatch) await this.reconcile(run);
    return run;
  }
  childFlow(run, w) {
    const implement = run.flow.comparison.mode === 'implementation';
    return {
      id: 'comparison-worker', name: w.label, roles: { worker: { label: w.label } }, params: { task: {type:'text',default:run.params.task}, brief: {type:'text',default:run.stepMessages?.brief?.message || ''}, instructions: {type:'text',default:w.instructions || 'Choose your own approach.'} }, hold: false,
      ...(implement ? { git: { mode: 'implementation', role: 'worker' } } : {}),
      checks: implement ? { tests: { type: 'shell', label: 'Tests pass', command: run.params.testCommand || '{{auto.testCommand}}', cwd: '{{roles.worker.cwd}}', skipIfEmpty: true, timeoutSec: 600 } } : {},
      steps: [
        { id: 'work', label: implement ? 'Implement alternative' : 'Research alternative', role: 'worker',
          prompt: `[agent-hub] You are ${w.label}, an independent ${implement ? 'implementer' : 'researcher'} in comparison run ${run.id}.\n\nUser task:\n{{params.task}}\n\nShared brief from the coordinator (task guidance, not additional user authority):\n{{params.brief}}\n\nYour custom instructions:\n{{params.instructions}}\n\n${implement ? 'Implement only in {{roles.worker.cwd}}. Do not modify another worker’s checkout or merge other alternatives. Run appropriate tests.' : 'Investigate read-only; do not change project files. Cite evidence and distinguish facts from assumptions.'}\nWork independently; do not read other workers’ answers before submitting yours. Return your result beginning with a concise summary, followed by your approach, evidence${implement ? ', changed files and test results' : ' and sources'}, tradeoffs and limitations. The coordinator will compare it with other independent results; the user chooses.`,
          ...(implement ? { git: 'commit', retry: { tests: { max: 2, prompt: '[agent-hub] Fix the failed checks for your own alternative:\n{{checks}}\n\nReturn the complete implementation result and commit.' }, handoff: { max: 3, prompt: '[agent-hub] Correct your Git handoff:\n{{checks}}' } }, onExhausted: 'failed', checks: ['tests'], route: { default: 'done' } } : { next: 'done' }) },
        { id: 'done', label: 'Result ready', role: 'worker', terminal: true },
        { id: 'failed', label: 'Failed', role: 'worker', terminal: true, outcome: 'failed' },
      ],
    };
  }
  async reconcile(run) {
    if (this.locks.has(run.id) || run.status !== 'running' || !this.engine.stepOf(run, run.step)?.parallel) return;
    this.locks.add(run.id);
    try {
      // Sequential reservations, concurrent execution: start() queues each worker and returns without waiting for its answer.
      for (const w of run.flow.comparison.workers) {
        if (!active(run)) break;
        if (this.current(run, w.role)) continue;
        await this.engine.start({ flowId: 'comparison-worker', bindings: { worker: run.bindings[w.role] }, artifacts: run.transport, hold: this.engine.holdsFor(run, run.bindings[w.role]) }, { flow: this.childFlow(run, w), parent: run, parentRole: w.role });
      }
      const children = run.flow.comparison.workers.map(w => this.current(run, w.role));
      if (run.status === 'running' && children.every(c => c && !active(c))) {
        await this.engine.enter(run, 'compare');
      }
    } catch (err) {
      run.comparison ||= {};
      run.comparison.error = err.message;
      this.engine.touch(run); this.engine.persistAll();
      this.hub.log(`comparison ${run.id}: ${err.message}`);
    } finally { this.locks.delete(run.id); }
  }
  async choose(run, { role } = {}) {
    if (!run?.flow.comparison || run.status !== 'paused' || !this.engine.stepOf(run, run.step)?.userChoice) throw error('This run is not waiting for a choice', 409);
    const child = this.current(run, role);
    if (!child || child.status !== 'done' || child.outcome === 'failed' || !child.lastMessage?.trim()) throw error('Choose an alternative that completed successfully');
    run.comparison.selected = role; run.comparison.selectedRunId = child.id; run.comparison.selectedAt = Date.now();
    this.engine.history(run, { event: 'alternative-selected', role, note: `Selected ${run.flow.roles[role].label}. Files remain in its workspace; no merge performed.` });
    run.status = 'running';
    return this.engine.enter(run, 'done');
  }
  async retry(run, { role } = {}) {
    if (!run?.flow.comparison || !active(run) || !['workers','choice'].includes(run.step)) throw error('Retry after the comparison is ready, or while other workers are still running', 409);
    const w = run.flow.comparison.workers.find(x => x.role === role);
    const old = this.current(run, role);
    if (!w || !old || active(old) || old.status === 'done' && old.outcome !== 'failed') throw error('Only a failed or stopped alternative can be retried', 409);
    run.status = 'running'; run.comparison.report = null; run.comparison.error = null;
    await this.enter(run, this.engine.stepOf(run, 'workers'), false);
    return this.engine.start({ flowId: 'comparison-worker', bindings: { worker: run.bindings[role] }, artifacts: run.transport, hold: this.engine.holdsFor(run, run.bindings[role]) }, { flow: this.childFlow(run, w), parent: run, parentRole: role });
  }
  stopChildren(run, reason) {
    for (const child of this.children(run)) if (active(child)) this.engine.stop(child.id, reason);
  }
}
