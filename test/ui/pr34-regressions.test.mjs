import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkFlow } from '../../ui/lib/flowcheck.js';
import { flowEdges, flowDiagram, pipelineStrip } from '../../ui/views/diagram.js';
import { reviewTarget } from '../../ui/lib/review-target.js';
import { startCodeHub } from '../code-fixture.mjs';
import { freePort, sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

test('the editor accepts shipped human review stages without role or routing copies', () => {
  for (const name of fs.readdirSync(path.join(ROOT, 'flows')).filter(n => n.endsWith('.json'))) {
    const flow = JSON.parse(fs.readFileSync(path.join(ROOT, 'flows', name)));
    assert.deepEqual(checkFlow(flow).errors, [], name);
    for (const stage of flow.steps.filter(s => s.human)) {
      assert.ok(!checkFlow(flow).warnings.some(w => w.includes(`("${stage.id}")`) && /no "next" or "route"/.test(w)), name);
      const source = flow.steps.find(s => s.gate?.step === stage.id);
      assert.ok(source, `${name}: stage has a source review`);
      const { steps, edges } = flowEdges(flow);
      const targets = edges.filter(e => e.from === steps.indexOf(stage)).map(e => steps[e.to].id);
      for (const to of Object.values(source.route.field?.map || {})) assert.ok(targets.includes(to), `${stage.id} can continue to ${to}`);
    }
  }
  const flow = { id: 'bad-stage', name: 'Bad stage', roles: { reviewer: {} }, steps: [{ id: 'review', role: 'reviewer', gate: { step: 'missing' }, terminal: true }] };
  assert.match(checkFlow(flow).errors.join('\n'), /gate.step.*unknown step/);
  flow.steps[0].gate.step = 'review';
  assert.match(checkFlow(flow).errors.join('\n'), /must name a human/);
});

test('flow diagrams distinguish retry attempts from review rounds and use round budgets', () => {
  const flow = { name: 'Retries', roles: { worker: {} }, params: {}, steps: [
    { id: 'work', role: 'worker', retry: { tests: { max: 3 } }, maxVisits: 2, onExhausted: 'done', next: 'done' },
    { id: 'done', role: 'worker', terminal: true },
  ] };
  const run = { step: 'work', status: 'running', visits: { work: 3 }, rounds: { work: 1 } };
  const diagram = String(flowDiagram(flow, { run })), strip = String(pipelineStrip(flow, run));
  for (const view of [diagram, strip]) { assert.match(view, /round 1 · attempt 3/); assert.match(view, /r1 · a3/); assert.doesNotMatch(view, /3 visits/); }
  assert.ok(flowEdges(flow, run).edges.some(e => e.labels.includes('after 2 rounds')));
  delete flow.steps[0].retry;
  assert.match(String(flowDiagram(flow, { run })), /3 visits/);
  assert.ok(flowEdges(flow, run).edges.some(e => e.labels.includes('after 2 visits')));
});

test('a review source needs an execution and commit, including explicitly labeled legacy refs', () => {
  assert.equal(reviewTarget('r1', { git: { commit: 'a' } }), null);
  assert.equal(reviewTarget('r1', { executionId: 'x1', git: {} }), null);
  assert.equal(reviewTarget('r1', { executionId: 'x1', git: { commit: 'a' } }), 'r1/x1');
  assert.equal(reviewTarget('r1', { executionId: 'x2', legacyGit: { commit: 'b' } }), 'r1/x2');
});

test('code fixtures keep Git out of hub HOME and reject invalid runs without creating repositories', { timeout: 30000 }, async () => {
  const H = await startCodeHub();
  try {
    assert.equal(git(H.repo, 'rev-parse', '--show-toplevel'), fs.realpathSync(H.repo));
    for (const folder of [H.tmp, H.fakeHome]) assert.equal(fs.existsSync(path.join(folder, '.git')), false);
    const nonrepo = path.join(H.tmp, 'invalid-run-folder'); fs.mkdirSync(nonrepo);
    await H.hook('claude', 'invalid-i', 'SessionStart', { cwd: nonrepo });
    await H.hook('codex', 'invalid-r', 'SessionStart');
    const response = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:invalid-i' }, params: { cwd: nonrepo, task: 'T' } });
    assert.equal(response.status, 400); assert.equal(fs.existsSync(path.join(nonrepo, '.git')), false);
    await H.hook('claude', 'fixture-i', 'SessionStart');
    const start = await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:fixture-i', reviewer: 'codex:invalid-r' }, params: { task: 'T', testCommand: '' } });
    assert.equal(start.status, 200, JSON.stringify(start.body));
    await H.hook('claude', 'fixture-i', 'UserPromptSubmit', { prompt: 'go' });
    fs.writeFileSync(path.join(H.repo, 'implemented.txt'), 'Real committed implementation\n'); git(H.repo, 'add', 'implemented.txt'); git(H.repo, 'commit', '-qm', 'Implement fixture task');
    const commit = git(H.repo, 'rev-parse', 'HEAD');
    await H.hook('claude', 'fixture-i', 'Stop', { last_assistant_message: 'Implemented with a real commit' });
    await H.until(s => s.runs.find(r => r.id === start.body.id)?.step === 'review');
    const run = (await H.api(`/api/runs/${start.body.id}`)).body;
    assert.equal(run.git?.commit, commit); assert.equal(run.execution.git.commit, commit);
    const files = await H.api(`/api/runs/${run.id}/review-files?execution=${run.execution.id}`);
    assert.equal(files.status, 200); assert.deepEqual(files.body.files.map(f => f.path), ['implemented.txt']);
  } finally { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});

let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { /* optional browser tooling */ }
const available = chromium && fs.existsSync(chromium.executablePath());

test('mock Git readers, source labels, test announcements and interrupted results agree with the UI', { skip: available ? false : 'Chromium unavailable', timeout: 60000 }, async () => {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'ui/mock/server.mjs'), '--port', String(port), '--still'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let browser, log = ''; child.stderr.on('data', c => { log += c; });
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* starting */ } await sleep(50); }
    const get = async url => { const r = await fetch(base + url); return { status: r.status, body: await r.json() }; };
    assert.equal((await get('/api/runs/r5/snapshots')).status, 404);
    const files = await get('/api/runs/r5/review-files?execution=xmockgate'); assert.equal(files.status, 200); assert.equal(files.body.files.length, 1);
    const rel = encodeURIComponent(files.body.files[0].path);
    const diff = await get(`/api/runs/r5/review-diff?execution=xmockgate&path=${rel}&from=1&limit=2`); assert.equal(diff.body.lines.length, 2); assert.equal(diff.body.hasMore, true);
    const src = await get(`/api/runs/r5/review-source?execution=xmockgate&path=${rel}&from=412&to=412&context=0`); assert.deepEqual(src.body.lines, [{ n: 412, text: '  bucket.check(event);' }]);
    const flow = (await get('/api/flows/spec-build-verify')).body; assert.equal(flow.steps.some(s => s.id === 'repair'), false); assert.ok(flow.steps.find(s => s.id === 'build').retry.tests);
    browser = await chromium.launch({ headless: true }); const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } }); const errors = [];
    page.on('pageerror', e => errors.push(e.message)); page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await page.goto(`${base}/#/runs/r5`); await page.locator('.rv-ident').waitFor();
    await page.locator('.rv-file .rv-row.rv-add').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Reviewed revision', exact: true }).isEnabled(), true);
    assert.match(await page.locator('.rv-file').innerText(), /bucket.check/);
    // A plan with committed files uses the same workspace, and the two commit claims remain distinct.
    await page.evaluate(async () => {
      const { st, invalidate } = await import('/ui/lib/store.js'); const run = st.runDetails.r5.data;
      run.gate.review.subject = 'plan'; run.gate.review.reviewedCommit = 'c'.repeat(40);
      run.checkActivity = { step: 'review', command: 'npm test', startedAt: Date.now(), cwd: '/mock' }; invalidate();
    });
    await page.locator('.detail-desc .run-testing').waitFor();
    assert.equal(await page.locator('.rv.rv-none').count(), 0); assert.match(await page.locator('.gate').innerText(), /Commit handed to reviewer[\s\S]*aaaaaaaaaaaa[\s\S]*Reviewer reported commit[\s\S]*cccccccccccc/);
    assert.equal(await page.locator('.detail-desc').getAttribute('role'), 'status'); assert.equal(await page.locator('.detail-desc').getAttribute('aria-atomic'), 'true');
    assert.equal(await page.locator('.run-testing[role=status]').count(), 0); assert.equal(await page.locator('.detail-desc time[data-check-start]').getAttribute('aria-hidden'), 'true');
    await page.evaluate(async () => {
      const { st, invalidate } = await import('/ui/lib/store.js'); const run = st.runDetails.r5.data; run.checkActivity = null;
      const check = { id: 'tests', type: 'shell', verifies: 'workspace', label: 'Tests pass', interrupted: true, pass: null, skipped: false, attempt: 'interrupted', detail: 'Hub restarted while the tests ran', context: { cwd: '/mock', command: 'npm test' } };
      run.checkState = { items: { tests: { key: 'tests', id: check.id, label: check.label, type: check.type, context: check.context, open: { ...check, step: 'review', ts: Date.now() } } } };
      run.history.push({ event: 'checks', step: 'review', ts: Date.now(), checks: [check] }); st.ui.runs.tab = 'checks'; invalidate();
    });
    await page.locator('.cres-unknown').waitFor();
    assert.match(await page.locator('.chk-now').innerText(), /interrupted · result unknown · unresolved/); assert.doesNotMatch(await page.locator('.chk-now').innerText(), /failed|failure/);
    assert.match(await page.locator('.checkround').first().innerText(), /interrupted, outcome unknown, unresolved/);
    await page.getByLabel('Reason to waive this unknown result').fill('Tests verified separately');
    await page.locator('.chkopen-actions button[data-act=run-waive]:enabled').waitFor();
    await page.evaluate(async () => { const { st, invalidate } = await import('/ui/lib/store.js'); st.runDetails.r5.data.gate.kind = 'check-interrupted'; invalidate(); });
    await page.getByRole('button', { name: 'Continue after retry or waiver', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Continue after retry or waiver', exact: true }).isDisabled(), true);
    assert.match(await page.locator('.gate').innerText(), /Retry it or waive the unknown result/);
    await page.evaluate(async () => { const { st, invalidate } = await import('/ui/lib/store.js'); st.runDetails.r5.data.checkState.items.tests.open = null; invalidate(); });
    await page.locator('button[data-act=gate-continue]:enabled').waitFor();
    await page.goto(`${base}/#/runs/r2`); await page.locator('#runtab-flow').click();
    await page.getByRole('button', { name: 'round 1 (legacy commit context)', exact: true }).click();
    await page.locator('.rv-source-note').waitFor();
    assert.match(await page.locator('.rv-source-note').innerText(), /may have included uncommitted changes/);
    assert.equal(await page.getByRole('button', { name: 'Recorded commit context', exact: true }).isEnabled(), true);
    assert.match(await page.locator('.rv-open .sec-meta').innerText(), /recorded commit context/);
    await page.locator('.rv-open').getByRole('button', { name: 'Close', exact: true }).click();
    await page.evaluate(async () => { const { st, invalidate } = await import('/ui/lib/store.js'); delete st.runDetails.r2.data.artifacts.reviews.at(-1).executionId; invalidate(); });
    await page.getByRole('button', { name: 'Open review (historical source unavailable)', exact: true }).click();
    await page.locator('.rv-nosnap').waitFor();
    assert.equal(await page.getByRole('button', { name: 'Reviewed revision', exact: true }).isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await new Promise(resolve => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill('SIGTERM'); }); }
  assert.equal(log, '');
});
