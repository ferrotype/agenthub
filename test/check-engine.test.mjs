// The flow engine's check races and legacy inference, in process with a fake hub (deliveries can be held).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlowEngine } from '../server/flows.mjs';
import { openFailures, applyChecks, checkKey } from '../server/checks.mjs';
import { retrySummary } from '../ui/lib/retry.js';
import { flow } from './check-helpers.mjs';

function setupEngine({ db = null } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-engine-'));
  const hub = {
    runs: {}, sessions: {}, logs: [], alerts: [], delivered: [], released: [], hold: null, db,
    log(t) { hub.logs.push(t); }, alert(a) { hub.alerts.push(a); return a; }, resolveAlerts() { return 0; }, save() {}, emit() {},
    releaseHold(sid) { hub.released.push(sid); }, dropRunMessages() {}, captureRunTranscripts() {},
    async deliver(sid, msg) { hub.delivered.push({ sid, msg }); if (hub.hold) await hub.hold; return 'outbox'; },
  };
  for (const id of ['claude:i', 'codex:r']) hub.sessions[id] = { id, agent: id.split(':')[0], cwd: tmp, status: 'idle', outbox: [] };
  const eng = new FlowEngine(hub, { enabled: false }, { userDir: path.join(tmp, 'flows') });
  return { tmp, hub, eng, done: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}
const sessionOf = (hub, sid) => hub.sessions[sid];
const until = async (pred, ms = 5000) => { const t0 = Date.now(); while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 20)); return pred(); };

test('a retry asked for while the approval\'s final prompt is being delivered is refused; the run ends with nothing unresolved', async () => {
  const E = setupEngine();
  try {
    fs.writeFileSync(path.join(E.tmp, 'pass.flag'), '');
    E.eng.save(flow('eng-r1', ['tests'], { tests: { type: 'shell', label: 'Tests', command: 'test -f pass.flag' } }));
    const run = await E.eng.start({ flowId: 'eng-r1', bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    await E.eng.onStop(sessionOf(E.hub, 'claude:i'), 'implemented');
    assert.equal(run.step, 'review'); assert.equal(openFailures(run.checkState).length, 0);
    let release; E.hub.hold = new Promise((r) => { release = r; });
    const approval = E.eng.onStop(sessionOf(E.hub, 'codex:r'), 'APPROVED');
    assert.ok(await until(() => E.hub.delivered.some((d) => d.msg.meta?.type === 'final')), 'the final prompt is being delivered');
    fs.rmSync(path.join(E.tmp, 'pass.flag'));
    await assert.rejects(E.eng.retryChecks(run.id, { step: 'implement' }), (e) => e.status === 409 && /ending/.test(e.message));
    release(); await approval;
    assert.equal(run.status, 'done'); assert.equal(run.outcome, 'approved');
    assert.equal(openFailures(run.checkState).length, 0, 'no failure was recorded behind the approval');
    // after the end a retry is an ordinary retry of a finished run: recorded, the run stays finished
    const after = await E.eng.retryChecks(run.id, { step: 'implement' });
    assert.equal(after.effects[0].effect, 'failed'); assert.equal(run.status, 'done');
  } finally { E.done(); }
});

test('a manual advance to a successful end is refused while a turn\'s checks still run; nothing is released', async () => {
  const E = setupEngine();
  try {
    E.eng.save(flow('eng-r2', ['tests'], { tests: { type: 'shell', label: 'Tests', command: 'sleep 1; false' } }));
    const run = await E.eng.start({ flowId: 'eng-r2', bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    const turn = E.eng.onStop(sessionOf(E.hub, 'claude:i'), 'implemented');
    assert.ok(await until(() => E.eng.checkLocks.has(run.id)));
    const released = E.hub.released.length;
    await assert.rejects(E.eng.advance(run.id, 'finish'), (e) => e.status === 409 && /still running/.test(e.message));
    assert.equal(E.hub.released.length, released, 'no hold released'); assert.equal(run.status, 'running');
    const giveup = await E.eng.advance(run.id, 'review').then(() => 'ok', (e) => e.status); // a non-final step stays allowed
    assert.equal(giveup, 'ok');
    await turn;
    assert.equal(openFailures(run.checkState).length, 1, 'the late failure is recorded');
    const blocked = await E.eng.advance(run.id, 'finish');
    assert.equal(blocked.status, 'paused'); assert.equal(blocked.gate.kind, 'checks');
  } finally { E.done(); }
});

test('message checks are re-run only on the whole turn: a block past the history clip still fails; a clipped copy is refused', async () => {
  const E = setupEngine();
  try {
    E.eng.save(flow('eng-r3', ['fmt'], { fmt: { type: 'schema', label: 'Format', schema: 'review.v1', strict: false } }));
    const run = await E.eng.start({ flowId: 'eng-r3', bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    const long = `${'x'.repeat(21_000)}\n\`\`\`json\n{"schema":"review.v1","verdict":"approve"\n\`\`\``;
    await E.eng.onStop(sessionOf(E.hub, 'claude:i'), long);
    assert.equal(openFailures(run.checkState).length, 1, 'the malformed block failed');
    const rt = await E.eng.retryChecks(run.id, { step: 'implement' });
    assert.equal(rt.effects[0].effect, 'failed', 'the retry judged the same, whole message');
    delete run.stepMessages; // an older run: only the clipped history copy is left
    await assert.rejects(E.eng.retryChecks(run.id, { step: 'implement' }), (e) => e.status === 409 && /clipped/.test(e.message));
    assert.equal(openFailures(run.checkState).length, 1);
  } finally { E.done(); }
});

test('legacy shell inference: role templates follow the bindings at the time (swaps), multi-line commands are verified or unverified', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-legacy2-'));
  const A = path.join(tmp, 'a'), B = path.join(tmp, 'b'); fs.mkdirSync(A); fs.mkdirSync(B);
  const t = 10_000;
  const rows = [
    { role: 'implementer', sessionId: 'claude:s', boundAt: 0, unboundAt: t + 5 }, { role: 'reviewer', sessionId: 'codex:t', boundAt: 0, unboundAt: t + 5 },
    { role: 'implementer', sessionId: 'codex:t', boundAt: t + 5, unboundAt: null }, { role: 'reviewer', sessionId: 'claude:s', boundAt: t + 5, unboundAt: null },
  ];
  const hub = { log() {}, alert() {}, resolveAlerts() { return 0; }, save() {}, emit() {}, runs: {}, sessions: {}, db: { runSessions: () => rows } };
  const eng = new FlowEngine(hub, null, { userDir: path.join(tmp, 'flows') });
  const f = flow('legacy2', ['tests'], { tests: { type: 'shell', label: 'Tests', command: 'true\nfalse', cwd: '{{roles.implementer.cwd}}' } });
  const base = { flowId: 'legacy2', flow: f, status: 'done', outcome: 'approved', params: {}, visits: {}, bindings: { implementer: 'codex:t', reviewer: 'claude:s' },
    launch: { implementer: { cwd: A, sessionId: 'claude:s' }, reviewer: { cwd: B, sessionId: 'codex:t' } } };
  try {
    const run = { ...base, id: 'S1', history: [
      { ts: t, step: 'implement', role: 'implementer', sessionId: 'claude:s', event: 'message', message: 'm' },
      { ts: t + 1, step: 'implement', sessionId: 'claude:s', event: 'checks', checks: [{ id: 'tests', label: 'Tests', pass: false, skipped: false, detail: '$ true\nfalse\nexit 1\n' }] },
      { ts: t + 6, event: 'swapped', note: 'implementer ⇄ reviewer' },
      { ts: t + 7, step: 'fix', role: 'implementer', sessionId: 'codex:t', event: 'message', message: 'm2' },
      { ts: t + 8, step: 'fix', sessionId: 'codex:t', event: 'checks', checks: [{ id: 'tests', label: 'Tests', pass: true, skipped: false, detail: '$ true\nfalse\nexit 0\n' }] },
    ] };
    const st = eng.checkState(run);
    const items = Object.values(st.items);
    assert.deepEqual(items.map((x) => x.context.cwd).sort(), [fs.realpathSync(A), fs.realpathSync(B)].sort(), 'before the swap the implementer worked in A, after it in B');
    const open = openFailures(st);
    assert.equal(open.length, 1, 'the pass in B does not resolve the failure in A'); assert.equal(open[0].context.cwd, fs.realpathSync(A));
    assert.equal(open[0].context.command, 'true\nfalse', 'the whole multi-line command, verified against the definition');
    // a multi-line command the definition cannot confirm is unverified: only running its first line could never resolve it
    const g = structuredClone(f); g.checks.tests.command = '{{params.cmd}}';
    const run2 = { ...base, id: 'S2', flow: g, history: [run.history[0], run.history[1]] };
    const f2 = openFailures(eng.checkState(run2))[0];
    assert.ok(f2.context.unverified, 'unverified'); assert.equal(f2.context.command, '');
    applyChecks(run2.checkState, { ts: t + 20, step: 'implement', checks: [{ id: 'tests', type: 'shell', pass: true, attempt: 'a1', seq: 99, context: { cwd: fs.realpathSync(A), command: 'true' }, key: checkKey('tests', 'shell', { cwd: fs.realpathSync(A), command: 'true' }) }] });
    assert.equal(openFailures(run2.checkState).length, 1, 'running only "true" resolves nothing');
    // no binding record and a swap in the history: the folder is not certain
    hub.db = null;
    const run3 = { ...base, id: 'S3', history: [...run.history.slice(0, 2), { ts: t + 6, event: 'swapped' }] };
    assert.ok(openFailures(eng.checkState(run3))[0].context.unverified);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a stop while the final prompt is being delivered stands: the run is not marked approved afterwards', async () => {
  const E = setupEngine();
  try {
    E.eng.save(flow('eng-stop', ['tests'], { tests: { type: 'shell', label: 'Tests', command: 'true' } }));
    const run = await E.eng.start({ flowId: 'eng-stop', bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    await E.eng.onStop(sessionOf(E.hub, 'claude:i'), 'implemented');
    let release; E.hub.hold = new Promise((r) => { release = r; });
    const approval = E.eng.onStop(sessionOf(E.hub, 'codex:r'), 'APPROVED');
    assert.ok(await until(() => E.hub.delivered.some((d) => d.msg.meta?.type === 'final')));
    E.eng.stop(run.id);
    release(); await approval;
    assert.equal(run.status, 'stopped'); assert.equal(run.outcome, 'stopped');
    assert.ok(!E.eng.ending.has(run.id));
  } finally { E.done(); }
});

test('a stop while a check-gate continuation delivers the final prompt stands', async () => {
  const E = setupEngine();
  try {
    E.eng.save(flow('eng-stop2', ['tests'], { tests: { type: 'shell', label: 'Tests', command: 'false' } }));
    const run = await E.eng.start({ flowId: 'eng-stop2', bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    await E.eng.onStop(sessionOf(E.hub, 'claude:i'), 'implemented');
    await E.eng.onStop(sessionOf(E.hub, 'codex:r'), 'APPROVED');
    assert.equal(run.status, 'paused'); assert.equal(run.gate.kind, 'checks');
    E.eng.waiveCheck(run.id, { attempt: openFailures(run.checkState)[0].attempt, reason: 'accepted for the test' });
    let release; E.hub.hold = new Promise((r) => { release = r; });
    const cont = E.eng.resolveGate(run.id, { action: 'continue' });
    assert.ok(await until(() => E.hub.delivered.some((d) => d.msg.meta?.type === 'final')));
    E.eng.stop(run.id);
    release(); await cont;
    assert.equal(run.status, 'stopped'); assert.equal(run.outcome, 'stopped', 'not changed back to approved');
  } finally { E.done(); }
});

test('legacy inference: a role that changed hands while its check ran gives no certain folder', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-legacy3-'));
  const A = path.join(tmp, 'a'), B = path.join(tmp, 'b'); fs.mkdirSync(A); fs.mkdirSync(B);
  const t = 10_000;
  const rows = [
    { role: 'implementer', sessionId: 'claude:s', boundAt: 0, unboundAt: t - 500 }, { role: 'implementer', sessionId: 'codex:t', boundAt: t - 500, unboundAt: null },
  ];
  const hub = { log() {}, alert() {}, resolveAlerts() { return 0; }, save() {}, emit() {}, runs: {}, sessions: {}, db: { runSessions: () => rows } };
  const eng = new FlowEngine(hub, null, { userDir: path.join(tmp, 'flows') });
  const f = flow('legacy3', ['tests'], { tests: { type: 'shell', label: 'Tests', command: 'npm test', cwd: '{{roles.implementer.cwd}}' } });
  const run = { id: 'S4', flowId: 'legacy3', flow: f, status: 'done', params: {}, visits: {}, bindings: { implementer: 'codex:t', reviewer: 'claude:s' },
    launch: { implementer: { cwd: A, sessionId: 'claude:s' }, reviewer: { cwd: B, sessionId: 'codex:t' } },
    history: [{ ts: t, step: 'implement', event: 'checks', checks: [{ id: 'tests', label: 'Tests', pass: false, skipped: false, ms: 2000, detail: '$ npm test\nexit 1\n' }] }] };
  try {
    const open = openFailures(eng.checkState(run));
    assert.ok(open[0].context.unverified, 'swapped 0.5 s before a 2 s check ended: not certain who ran it');
    // the same check entirely after the swap is attributed to the new holder's launch folder
    const run2 = { ...run, id: 'S5', checkState: undefined, history: [{ ...run.history[0], checks: [{ ...run.history[0].checks[0], ms: 100 }] }] };
    assert.equal(openFailures(eng.checkState(run2))[0].context.cwd, fs.realpathSync(B));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the retry notice follows what the hub applied', () => {
  assert.match(retrySummary({ effects: [{ effect: 'resolved', by: 'pass' }] }).text, /Passed: 1 failure resolved/);
  assert.match(retrySummary({ effects: [{ effect: 'resolved', by: 'accepted' }] }).text, /plain text, which this optional format check accepts/);
  const stale = retrySummary({ effects: [{ effect: 'stale' }] });
  assert.equal(stale.kind, 'error'); assert.match(stale.text, /older evidence changes nothing/);
  assert.match(retrySummary({ effects: [{ effect: 'unmatched' }] }).text, /stays unresolved/);
  assert.match(retrySummary({ effects: [{ effect: 'failed' }] }).text, /failed again/);
  assert.match(retrySummary({ effects: [{ effect: 'skipped' }] }).text, /nothing changed/);
  const acc = retrySummary({ effects: [{ effect: 'passed', by: 'accepted' }] });
  assert.match(acc.text, /^Accepted: the answer has no JSON block/); assert.doesNotMatch(acc.text, /Passed/);
  assert.match(retrySummary({ effects: [{ effect: 'passed' }] }).text, /^Passed; there was no unresolved failure/);
});
