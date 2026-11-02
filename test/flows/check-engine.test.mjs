// The flow engine's check races and legacy inference, in process with a fake hub (deliveries can be held).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FlowEngine, formatChecks } from '../../server/flows/engine.mjs';
import { openFailures, applyChecks, checkKey } from '../../server/flows/checks.mjs';
import { retrySummary } from '../../ui/lib/retry.js';
import { flow } from '../check-helpers.mjs';
import { makeRepo } from '../helpers.mjs';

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

test('stopping a check terminates its command and never starts later commands in the round', async () => {
  const E = setupEngine();
  try {
    E.eng.save(flow('cancel-checks', ['slow', 'later'], {
      slow: { type: 'shell', command: 'sleep 30', timeoutSec: 40 },
      later: { type: 'shell', command: 'touch should-not-run' },
    }));
    const run = await E.eng.start({ flowId: 'cancel-checks', bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    const turn = E.eng.onStop(E.hub.sessions['claude:i'], 'Implementation finished');
    assert.ok(await until(() => run.checkActivity?.id === 'slow'));
    E.eng.stop(run.id);
    await turn;
    assert.equal(run.status, 'stopped'); assert.equal(run.checkActivity, null);
    assert.equal(fs.existsSync(path.join(E.tmp, 'should-not-run')), false);
    assert.equal(E.eng.checkControllers.size, 0);
    const check = run.history.find(h => h.event === 'checks').checks[0];
    assert.equal(check.pass, null); assert.equal(check.skipped, true); assert.equal(check.cancelled, true);
    assert.match(formatChecks([check]), /CANCELLED/);
    assert.equal(openFailures(run.checkState).length, 0);
    assert.equal(E.hub.alerts.some(a => a.check), false, 'cancellation never raises a failed-check alert');
  } finally { E.done(); }
});

test('workspace correction preserves a findings or format handoff and spends its retry budget only once', async () => {
  const E = setupEngine();
  try {
    const requested = path.join(E.tmp, 'requested'), other = path.join(E.tmp, 'other');
    fs.mkdirSync(requested); fs.mkdirSync(other);
    const f = flow('workspace-repair-context', [], {});
    f.steps[0].retry = { findings: { prompt: 'FINDINGS {{message}} from {{run.fromRound}}' }, format: { prompt: 'FORMAT {{message}}' } };
    f.steps[0].onExhausted = 'giveup'; E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    run.launch = { implementer: { state: 'registered', assisted: true, cwd: requested, sessionId: 'claude:i' } };
    run.lastMessage = 'review feedback'; run.rounds.review = 2;
    for (const reason of ['findings', 'format']) {
      E.hub.sessions['claude:i'].cwd = other;
      await E.eng.enter(run, 'implement', { retryReason: reason, executionKind: 'repair', executionParent: 'previous', fromSession: 'codex:r', fromStep: 'review', message: run.lastMessage });
      assert.equal(run.gate.extra.retryReason, reason);
      E.hub.sessions['claude:i'].cwd = requested;
      await E.eng.resolveGate(run.id, { action: 'continue' });
      assert.equal(run.retries.implement[reason], 1);
      assert.equal(E.eng.currentExecution(run).effects.retryReason, reason);
      assert.equal(E.eng.currentExecution(run).parentId, 'previous');
      assert.equal(E.hub.delivered.at(-1).msg.text, reason === 'findings' ? 'FINDINGS review feedback from 2' : 'FORMAT review feedback');
      const visits = run.visits.implement, rounds = run.rounds.implement;
      E.hub.sessions['claude:i'].cwd = other;
      E.eng.pauseWorkspace(run, E.eng.stepOf(run, 'implement'), { fromSession: 'claude:i', fromStep: 'implement', workspaceRole: 'implementer', repeatWorkspaceVisit: true });
      E.hub.sessions['claude:i'].cwd = requested;
      await E.eng.resolveGate(run.id, { action: 'continue' });
      assert.equal(run.visits.implement, visits); assert.equal(run.rounds.implement, rounds);
      assert.equal(run.retries.implement[reason], 1);
      assert.equal(E.eng.currentExecution(run).effects.feedback.fromStep, 'review');
      assert.match(E.hub.delivered.at(-1).msg.text, new RegExp(reason.toUpperCase()));
    }
  } finally { E.done(); }
});

test('advance to a human stage rejects before releasing holds or changing an active review gate', async () => {
  const E = setupEngine();
  try {
    const f = flow('human-advance', [], {}); f.steps.push({ id: 'owner', human: true, terminal: true }); E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    for (const paused of [false, true]) {
      if (paused) { run.status = 'paused'; run.gate = { step: 'review', review: { verdict: 'approve' }, since: 1 }; }
      const before = JSON.stringify(run), generation = E.eng.genOf(run), released = E.hub.released.length;
      await assert.rejects(E.eng.advance(run.id, 'owner'), e => e.status === 400 && /Human stages/.test(e.message));
      assert.equal(JSON.stringify(run), before); assert.equal(E.eng.genOf(run), generation); assert.equal(E.hub.released.length, released);
    }
  } finally { E.done(); }
});

test('an existing implementer with an empty task still receives the Git contract without a repeated task prompt', async () => {
  const E = setupEngine();
  try {
    makeRepo(E.tmp);
    execFileSync('git', ['switch', '-c', 'feature'], { cwd: E.tmp, stdio: 'pipe' });
    const f = flow('empty-task-git', [], {});
    f.git = { role: 'implementer', mode: 'implementation' };
    f.params.branch = { type: 'text', default: 'feature' }; f.params.base = { type: 'text', default: 'main' };
    f.steps[0].git = 'commit'; f.steps[0].skipPromptIfEmpty = 'params.task'; f.steps[0].prompt = 'REPEATED TASK: {{params.task}}';
    E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    assert.equal(run.status, 'running');
    const instruction = E.hub.delivered.at(-1).msg.text;
    assert.doesNotMatch(instruction, /REPEATED TASK/);
    assert.match(instruction, /Branch: feature/); assert.match(instruction, /commit all changes belonging to the task/); assert.match(instruction, /git-handoff/);
  } finally { E.done(); }
});

test('automatic command checks stay on the handoff commit while manual retries use current HEAD and message checks keep their original commit', async () => {
  const E = setupEngine();
  try {
    makeRepo(E.tmp);
    const git = (...args) => execFileSync('git', args, { cwd: E.tmp, encoding: 'utf8', stdio: 'pipe' }).trim();
    const original = git('rev-parse', 'HEAD');
    const f = flow('retry-current-commit', ['tests', 'clean', 'message'], {
      tests: { type: 'shell', command: 'test -f README.md' },
      clean: { type: 'git-clean' },
      message: { type: 'regex', pattern: 'Implemented' },
    }); E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    const handoff = { cwd: E.tmp, commit: original };
    run.stepMessages.implement = { sessionId: 'claude:i', role: 'implementer', cwd: E.tmp, message: 'Implemented', ts: Date.now(), git: handoff };
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'Later work');
    const current = git('rev-parse', 'HEAD');
    const checks = await E.eng.runChecks(run, f.steps[0], 'Implemented', E.hub.sessions['claude:i'], { git: handoff });
    for (const c of checks.slice(0, 2)) { assert.equal(c.commitMismatch, true); assert.equal(c.pass, null); assert.equal(c.commit, undefined); }
    const result = await E.eng.retryChecks(run.id, { step: 'implement' });
    assert.equal(result.checks[0].pass, true);
    for (const c of result.checks.slice(0, 2)) { assert.equal(c.skipped, false); assert.equal(c.commit, current); }
    assert.equal(result.checks[2].pass, true); assert.equal(result.checks[2].commit, original);
    assert.equal(run.stepMessages.implement.git.commit, original);
  } finally { E.done(); }
});

test('built-in document defaults resolve once per run for API and form submissions, preserving custom paths', async () => {
  const E = setupEngine();
  try {
    makeRepo(E.tmp);
    for (const [flowId, role, field, dir] of [['design-review', 'architect', 'designFile', 'designs'], ['plan-implement-review', 'planner', 'planFile', 'plans']]) {
      const definition = E.eng.get(flowId), seen = new Set();
      const bindings = { [role]: 'claude:i', reviewer: 'codex:r', ...(role === 'planner' ? { implementer: 'claude:i' } : {}) };
      const custom = 'docs/proposals/my-task.md';
      for (const value of [undefined, definition.params[field].default, '', custom]) {
        const run = await E.eng.start({ flowId, bindings, params: { task: 'Write a document', [field]: value } });
        const file = value === custom ? custom : `docs/${dir}/${run.id}.md`;
        assert.equal(run.params[field], file); assert.ok(!seen.has(file)); seen.add(file);
        assert.ok(E.hub.delivered.at(-1).msg.text.includes(file));
        E.eng.stop(run.id);
        assert.equal(run.params[field], file);
      }
      assert.equal(E.eng.get(flowId).params[field].default, `docs/${dir}/{{run.id}}.md`, 'flow definition keeps the reusable default');
    }
  } finally { E.done(); }
});

test('an interrupted check can be waived and continued without a retry or an invented pass', async () => {
  const E = setupEngine();
  try {
    const f = flow('waived-interruption', ['tests'], { tests: { type: 'shell', command: 'false' } }); E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    const step = E.eng.stepOf(run, 'implement');
    const context = { cwd: E.tmp, command: 'false' }, key = checkKey('tests', 'shell', context);
    const check = { id: 'tests', label: 'Tests', type: 'shell', pass: null, skipped: false, interrupted: true, attempt: 'a1', seq: 1, context, key };
    E.eng.recordChecks(run, step, [check]);
    run.status = 'paused'; run.expecting = null;
    run.gate = { kind: 'check-interrupted', step: 'implement', sessionId: 'claude:i', since: Date.now(), message: 'implemented', checks: [check] };
    await assert.rejects(E.eng.resolveGate(run.id, { action: 'continue' }), e => e.status === 409 && /Retry or waive/.test(e.message));
    E.eng.waiveCheck(run.id, { attempt: 'a1', reason: 'Verified in a separate test job' });
    await E.eng.resolveGate(run.id, { action: 'continue' });
    assert.equal(run.step, 'review'); assert.equal(run.status, 'running');
    assert.equal(run.lastChecks[0].waived, true); assert.equal(run.lastChecks[0].pass, null); assert.equal(run.lastChecks[0].skipped, true);
    assert.equal(openFailures(run.checkState).length, 0);
  } finally { E.done(); }
});

test('Continue honors the latest interrupted retry waiver without accepting a newer unwaived attempt', async () => {
  for (const anotherRetry of [false, true]) {
    const E = setupEngine();
    try {
      const f = flow('waived-retry-interruption', ['tests'], { tests: { type: 'shell', command: 'false' } }); E.eng.save(f);
      const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
      const step = E.eng.stepOf(run, 'implement'), context = { cwd: E.tmp, command: 'false' }, key = checkKey('tests', 'shell', context);
      const check = { id: 'tests', type: 'shell', pass: null, skipped: false, interrupted: true, attempt: 'a1', seq: 1, context, key };
      E.eng.recordChecks(run, step, [check]);
      run.status = 'paused'; run.expecting = null;
      run.gate = { kind: 'check-interrupted', step: 'implement', sessionId: 'claude:i', since: Date.now(), message: 'implemented', checks: [check] };
      E.eng.recordChecks(run, step, [{ ...check, attempt: 'a2', seq: 2 }], { retry: true });
      await assert.rejects(E.eng.resolveGate(run.id, { action: 'continue' }), e => e.status === 409);
      E.eng.waiveCheck(run.id, { attempt: 'a2', reason: 'Verified separately' });
      assert.equal(openFailures(run.checkState).length, 0);
      if (anotherRetry) {
        E.eng.recordChecks(run, step, [{ ...check, attempt: 'a3', seq: 3 }], { retry: true });
        await assert.rejects(E.eng.resolveGate(run.id, { action: 'continue' }), e => e.status === 409);
        E.eng.waiveCheck(run.id, { attempt: 'a3', reason: 'Verified the later attempt too' });
      }
      await E.eng.resolveGate(run.id, { action: 'continue' });
      assert.equal(run.step, 'review'); assert.equal(run.status, 'running');
      assert.equal(run.lastChecks[0].attempt, anotherRetry ? 'a3' : 'a2');
      assert.equal(run.lastChecks[0].waived, true); assert.equal(run.lastChecks[0].pass, null); assert.equal(run.lastChecks[0].interrupted, false);
      assert.equal(openFailures(run.checkState).length, 0);
    } finally { E.done(); }
  }
});

test('startup corrects a persisted legacy interrupted failure rollup to unknown', async () => {
  const E = setupEngine();
  try {
    const f = flow('legacy-interruption', [], {}); E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    const context = { cwd: E.tmp, command: 'npm test' }, key = checkKey('tests', 'shell', context);
    const check = { id: 'tests', type: 'shell', pass: false, attempt: 'a1', seq: 1, context, key };
    applyChecks(run.checkState, { ts: 1, step: 'implement', checks: [check] });
    run.history.push({ ts: 1, step: 'implement', event: 'checks', checks: [{ ...check, interrupted: true }] });
    E.eng.reconcileChecks();
    assert.equal(run.checkState.items[key].last.verdict, 'unknown');
    assert.equal(openFailures(run.checkState)[0].interrupted, true);
    E.eng.reconcileChecks(); assert.equal(openFailures(run.checkState).length, 1, 'normalization is idempotent');
  } finally { E.done(); }
});

test('lenient verdict checks and routing agree on boundary lines and structured review verdicts', async () => {
  const E = setupEngine();
  try {
    const f = flow('verdict-boundaries', [], { format: { type: 'schema', schema: 'review.v1', strict: false, fallbackPattern: '^(APPROVED|CHANGES REQUESTED)\\b' } });
    f.steps[1].checks = ['format']; f.steps[1].route.checks = { any_fail: 'giveup' }; E.eng.save(f);
    const cases = [
      ['APPROVED\nDetails.', 'finish'], ['Details.\nAPPROVED', 'finish'],
      ['Details.\n' + 'Evidence.\n'.repeat(200) + 'APPROVED', 'finish'],
      ['Details.\nAPPROVED\nMore details.', 'giveup'], ['CHANGES REQUESTED\nDetails.', 'fix'],
      ['Details.\nCHANGES REQUESTED', 'fix'],
      ['```json\n' + JSON.stringify({ schema: 'review.v1', subject: 'code', verdict: 'approve', summary: 'Approved.', items: [], notes: null }) + '\n```', 'finish'],
    ];
    for (const [message, target] of cases) {
      const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
      await E.eng.onStop(E.hub.sessions['claude:i'], 'implemented');
      await E.eng.onStop(E.hub.sessions['codex:r'], message);
      assert.equal(run.step, target, message.slice(0, 100));
      if (run.status === 'running') E.eng.stop(run.id);
    }
  } finally { E.done(); }
});

test('a malformed returned review repairs its format instead of pausing on the earlier valid review', async () => {
  const E = setupEngine();
  try {
    const f = flow('returned-format', [], { format: { type: 'schema', schema: 'review.v1' } });
    Object.assign(f.steps[1], { checks: ['format'], gate: true, retry: { format: { max: 2, prompt: 'Repair format' } }, onExhausted: 'giveup' });
    f.steps[1].route.field = { path: 'verdict', map: { approve: 'finish', changes_requested: 'fix' } }; E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    await E.eng.onStop(E.hub.sessions['claude:i'], 'implemented');
    await E.eng.onStop(E.hub.sessions['codex:r'], '```json\n' + JSON.stringify({ schema: 'review.v1', subject: 'code', verdict: 'approve', summary: 'Approved.', items: [], notes: null }) + '\n```');
    assert.equal(run.status, 'paused');
    await E.eng.resolveGate(run.id, { action: 'return' });
    await E.eng.onStop(E.hub.sessions['codex:r'], 'APPROVED\n```json\n{\n```');
    assert.equal(run.status, 'running'); assert.equal(run.gate, null); assert.equal(run.step, 'review');
    assert.equal(run.execution.retryReason, 'format'); assert.equal(E.hub.delivered.at(-1).msg.text, 'Repair format');
  } finally { E.done(); }
});

test('workspace retry refreshes the folder before deciding and updates a remaining mismatch', async () => {
  const E = setupEngine();
  try {
    const requested = path.join(E.tmp, 'requested'), scratch = path.join(E.tmp, 'scratch'), other = path.join(E.tmp, 'other');
    for (const dir of [requested, scratch, other]) fs.mkdirSync(dir);
    const f = flow('workspace-retry-refresh', [], {}); E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    run.launch = { implementer: { state: 'registered', assisted: true, cwd: requested, sessionId: 'claude:i' } };
    E.hub.sessions['claude:i'].cwd = scratch;
    E.eng.pauseWorkspace(run, E.eng.stepOf(run, 'implement'));
    let current = other, refreshes = 0;
    E.hub.syncRegistry = () => { refreshes++; E.hub.sessions['claude:i'].cwd = current; };
    const delivered = E.hub.delivered.length;
    await assert.rejects(E.eng.resolveGate(run.id, { action: 'continue' }), err => err.status === 409 && err.message.includes(other));
    assert.equal(refreshes, 1); assert.equal(run.status, 'paused');
    assert.equal(run.gate.mismatches[0].reported, other, 'the pause displays the fresh mismatch');
    assert.equal(E.hub.delivered.length, delivered, 'a mismatched folder never releases work');
    current = requested;
    await E.eng.resolveGate(run.id, { action: 'continue' });
    assert.equal(refreshes, 2); assert.equal(run.status, 'running'); assert.equal(run.gate, null);
    assert.equal(E.hub.delivered.length, delivered + 1);
  } finally { E.done(); }
});

test('workspace drift during a check round skips unrun commands and pauses without a failed verdict', async () => {
  const E = setupEngine();
  try {
    const requested = path.join(E.tmp, 'requested'), other = path.join(E.tmp, 'other');
    fs.mkdirSync(requested); fs.mkdirSync(other);
    E.hub.sessions['claude:i'].cwd = requested;
    const f = flow('workspace-mid-check', ['barrier', 'shell', 'clean'], {
      barrier: { type: 'llm', prompt: 'Wait for workspace drift' },
      shell: { type: 'shell', command: 'touch should-not-run' }, clean: { type: 'git-clean' },
    });
    f.steps[0].route = { checks: { any_fail: 'giveup', all_pass: 'review' } };
    E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    run.launch = { implementer: { state: 'registered', assisted: true, cwd: requested, sessionId: 'claude:i' } };
    let release;
    E.eng.brain.check = () => new Promise((r) => { release = r; });
    const turn = E.eng.onStop(E.hub.sessions['claude:i'], 'Implementation done');
    assert.ok(await until(() => release));
    E.hub.sessions['claude:i'].cwd = other; release({ pass: true }); await turn;
    assert.equal(run.status, 'paused'); assert.equal(run.gate.kind, 'workspace'); assert.equal(run.step, 'implement');
    const results = run.history.filter(h => h.event === 'checks').at(-1).checks;
    assert.equal(results[0].pass, true);
    for (const c of results.slice(1)) { assert.equal(c.skipped, true); assert.equal(c.pass, null); assert.match(c.detail, /workspace mismatch/i); }
    assert.equal(fs.existsSync(path.join(requested, 'should-not-run')), false);
    assert.equal(openFailures(run.checkState).length, 0);
    assert.equal(E.hub.alerts.some(a => a.check), false);
    assert.equal(run.history.some(h => h.event === 'routed'), false, 'a skipped workspace check is not an any_fail or all_pass verdict');
  } finally { E.done(); }
});

test('another role drifting preserves a valid review and a compact gate resumes its complete handoff', async () => {
  const E = setupEngine();
  try {
    const requested = path.join(E.tmp, 'requested'), other = path.join(E.tmp, 'other');
    fs.mkdirSync(requested); fs.mkdirSync(other);
    E.hub.sessions['claude:i'].cwd = requested;
    const f = flow('workspace-other-role', [], { reviewer: { type: 'shell', command: 'true' } });
    f.steps[1].checks = ['reviewer'];
    f.steps[2].prompt = 'Review round {{run.fromRound}}: {{message}}';
    E.eng.save(f);
    const run = await E.eng.start({ flowId: f.id, bindings: { implementer: 'claude:i', reviewer: 'codex:r' } });
    run.launch = { implementer: { state: 'registered', assisted: true, cwd: requested, sessionId: 'claude:i' } };
    await E.eng.onStop(E.hub.sessions['claude:i'], 'Implementation done');
    assert.equal(run.step, 'review');
    E.hub.sessions['claude:i'].cwd = other;
    const review = ('CHANGES REQUESTED\n' + 'Full review evidence. '.repeat(3000)).trim();
    await E.eng.onStop(E.hub.sessions['codex:r'], review);
    assert.equal(run.lastMessage, review);
    assert.equal(run.stepMessages.review.message, review);
    assert.equal(run.lastChecks[0].pass, true, 'reviewer checks run in its own valid workspace');
    assert.equal(run.status, 'paused'); assert.equal(run.step, 'fix');
    assert.ok(JSON.stringify(run.gate).length < 1500, 'the gate does not duplicate the full review');
    assert.equal(run.gate.extra.fromSession, 'codex:r'); assert.equal(run.gate.extra.fromStep, 'review');
    E.hub.sessions['claude:i'].cwd = requested;
    await E.eng.resolveGate(run.id, { action: 'continue', since: run.gate.since });
    const delivery = E.hub.delivered.at(-1);
    assert.equal(delivery.sid, 'claude:i'); assert.equal(delivery.msg.text, `Review round 1: ${review}`);
    assert.equal(delivery.msg.meta.from, 'codex:r');
    assert.equal(run.visits.fix, 1);
  } finally { E.done(); }
});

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
