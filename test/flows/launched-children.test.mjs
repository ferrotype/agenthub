// A session the hub launched for a parent run keeps that identity in the parent's child runs: its turns there are
// held, a child ending leaves the parent-owned hold in place, and its process ending after an API completion (or
// while the child's checks and routing run) does not fail the child. The engine is driven in process with a stub hub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowEngine } from '../../server/flows/engine.mjs';

const SID = 'claude:w1';
const PID = 2147483646; // never a live process

function fixture({ completion = null, checkActivity = null } = {}) {
  const workers = [{ role: 'worker1', label: 'Worker 1' }];
  const parent = {
    id: 'p1', flowId: 'parallel-implementation', status: 'running', step: 'workers', createdAt: 1, transport: 'message',
    bindings: { coordinator: 'claude:c', worker1: SID }, params: {}, history: [], visits: { workers: 1 }, rounds: {}, retries: {}, comparison: { workers },
    flow: { id: 'parallel-implementation', name: 'Parallel', roles: { coordinator: { label: 'Coordinator' }, worker1: { label: 'Worker 1' } }, comparison: { mode: 'implementation', workers },
      steps: [{ id: 'brief', role: 'coordinator', prompt: 'b', next: 'workers' }, { id: 'workers', role: 'coordinator', parallel: true, next: 'compare' }, { id: 'compare', role: 'coordinator', prompt: 'c', next: 'done' }, { id: 'done', terminal: true }] },
    launch: { worker1: { provider: 'claude-cli', agent: 'claude', cwd: os.tmpdir(), sessionId: SID, state: 'registered', hold: true, pid: PID } },
  };
  const child = {
    id: 'c1', parentRunId: 'p1', parentRole: 'worker1', comparisonRound: 1, flowId: 'comparison-worker', status: 'running', step: 'work', createdAt: 2, transport: 'message', hold: true,
    bindings: { worker: SID }, params: {}, history: [], visits: { work: 1 }, rounds: {}, retries: {}, checkActivity, expecting: { stepId: 'work', sessionId: SID, listen: [SID], since: 3 },
    flow: { id: 'comparison-worker', name: 'Worker 1', roles: { worker: { label: 'Worker 1' } }, steps: [{ id: 'work', role: 'worker', prompt: 'w', next: 'done' }, { id: 'done', terminal: true }] },
  };
  const released = [];
  const hub = { runs: { p1: parent, c1: child }, sessions: { [SID]: { id: SID, status: 'working' }, 'claude:c': { id: 'claude:c', status: 'idle' } }, log() {}, alert() {}, emit() {}, save() {}, releaseHold(sid) { released.push(sid); }, dropRunMessages() {}, db: null, mcp: null };
  const engine = new FlowEngine(hub, null, { userDir: fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-engine-')) });
  if (completion) { child.execution = { id: 'x1', state: 'completed' }; engine.executions.set('c1', { id: 'x1', runId: 'c1', step: 'work', role: 'worker', state: 'completed', completion }); }
  return { engine, parent, child, released };
}

test('a child run of a launched role shares the launch record: held in the child, and a child ending keeps the parent-owned hold', () => {
  const { engine, parent, child, released } = fixture();
  assert.equal(engine.launchOf(child, SID)?.pid, PID, 'the parent record is found from the child');
  assert.ok(engine.holdsFor(child, SID) && engine.launchHold(child, SID) && engine.idleHold(child, SID), 'the child holds the launched session');
  assert.ok(engine.heldByParent(child, SID));
  child.status = 'done'; child.outcome = 'done'; child.step = 'done'; child.expecting = null;
  engine.finish(child);
  assert.deepEqual(released, [], 'the session its active parent launched stays held after the child run ends');
  parent.status = 'done';
  engine.finish(child);
  assert.deepEqual(released, [SID], 'once the parent is over the hold is released');
});

test('a process ending after an API completion, or while the child\'s checks run, does not fail the child; an unfinished one still does', () => {
  const cases = [
    ['completed through the API', { completion: { by: 'api', at: 1, requestId: 'r1', sessionId: SID, role: 'worker', summary: 'done' } }, false],
    ['checks running', { checkActivity: { step: 'work', id: 'tests', label: 'Tests pass', type: 'shell', command: 'sleep 1', startedAt: 1, attempt: 'a1' } }, false],
    ['nothing completed', {}, true],
  ];
  for (const [name, opts, fails] of cases) {
    const { engine, parent, child } = fixture(opts);
    engine.onLaunchExit('p1', 'worker1', { code: 0, signal: null, ms: 1000, tail: '' });
    assert.equal(child.status === 'failed', fails, `${name}: ${JSON.stringify(child.history.map((h) => h.event + ':' + (h.note || '')))}`);
    assert.ok(parent.launch.worker1.exit, `${name}: the exit is recorded on the launch`);
    if (!fails) assert.ok(child.history.some((h) => h.event === 'process-exited' && /after completing its step/.test(h.note)), name);
    else assert.ok(child.history.some((h) => h.event === 'failed' && /exited before completing/.test(h.note)), name);
  }
});
