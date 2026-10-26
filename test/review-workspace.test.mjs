// Exercise the review surface through a real disposable hub, including its gate audit and checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { startHub, makeRepo, sleep } from './helpers.mjs';

const finding = (id, file) => ({ id, severity: 'major', kind: 'bug', file, lines: [2, 3], step: null, title: `Finding ${id}`, detail: `Detail ${id}`, suggestion: `Fix ${id}` });
const review = (items, summary = 'Review summary') => ({ schema: 'review.v1', subject: 'code', verdict: 'changes_requested', summary, items, notes: null });
const block = (value) => '```json\n' + JSON.stringify(value) + '\n```';

test('desktop workspace gate is visible and resumes through its button after a canonical folder correction', async () => {
  const H = await startHub(); let browser;
  try {
    const repo = makeRepo(path.join(H.tmp, 'requested-tree'));
    const flow = { id: 'workspace-ui', name: 'Workspace gate', roles: { implementer: {} }, params: {}, checks: {}, steps: [
      { id: 'work', role: 'implementer', prompt: 'Implement here', next: 'done' },
      { id: 'done', role: 'implementer', terminal: true },
    ] };
    await H.api(`/api/flows/${flow.id}`, flow, 'PUT');
    const run = (await H.api('/api/runs', { flowId: flow.id, launch: { implementer: { provider: 'codex-app', cwd: repo } } })).body;
    await H.hook('codex', 'gate-ui', 'UserPromptSubmit', { prompt: new URL(run.launch.implementer.url).searchParams.get('prompt') });
    await H.hook('codex', 'gate-ui', 'Stop', { last_assistant_message: 'READY', turn_id: 'ready' });
    browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${H.base}/#/runs/${run.id}`);
    await page.getByRole('heading', { name: 'Check desktop folders', exact: true }).waitFor();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `workspace gate fits ${width}px`);
      if (process.env.AGENTHUB_REVIEW_EVIDENCE) await page.screenshot({ path: path.join(process.env.AGENTHUB_REVIEW_EVIDENCE, `workspace-gate-${width}.png`), fullPage: true });
    }
    const retry = page.getByRole('button', { name: 'Retry workspace check', exact: true });
    await retry.click();
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'paused');
    const alias = path.join(H.tmp, 'alias'); fs.symlinkSync(repo, alias);
    await H.hook('codex', 'gate-ui', 'UserPromptSubmit', { prompt: 'Correct workspace', cwd: alias });
    await page.getByText('Folder differs', { exact: true }).waitFor({ state: 'hidden' });
    await retry.click();
    await retry.waitFor({ state: 'hidden' });
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'running');
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});

test('review workspace: source switching, durable drafts, keep/drop/edit/add, pass/return/approve and check gate', async () => {
  const H = await startHub(); let browser;
  const evidence = process.env.AGENTHUB_REVIEW_EVIDENCE;
  const record = (event) => { if (evidence) fs.appendFileSync(path.join(evidence, 'workspace-inventory.jsonl'), JSON.stringify(event) + '\n'); };
  record({ tmp: H.tmp, hubPid: H.child.pid, sessions: ['claude:ws-i', 'codex:ws-r'], cleanup: 'Test finally stops hub/browser and removes this tmp directory' });
  try {
    const repo = makeRepo(path.join(H.tmp, 'review-ui'));
    for (const file of ['a.js', 'b.js']) fs.writeFileSync(path.join(repo, file), `// ${file}\nconst source = '${file}';\n${'x'.repeat(250)}\n`);
    fs.appendFileSync(path.join(repo, 'README.md'), 'review diff\n');
    const hook = (agent, sid, event, extra = {}) => H.hook(agent, sid, event, { cwd: repo, ...extra });
    await hook('claude', 'ws-i', 'SessionStart'); await hook('codex', 'ws-r', 'SessionStart');
    browser = await chromium.launch({ headless: true });
    const cdp = await browser.newBrowserCDPSession(); record({ browserProcesses: (await cdp.send('SystemInfo.getProcessInfo')).processInfo.map((p) => ({ pid: p.id, type: p.type })) }); await cdp.detach();
    const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(H.base + '/#/flows');
    await page.evaluate(async () => { const { openStartRun } = await import('/ui/views/dialogs.js'); openStartRun('implement-review'); });
    const mode = page.locator('#rp-humanReview'); await mode.waitFor();
    assert.deepEqual(await mode.locator('option').evaluateAll((els) => els.map((el) => el.value)), ['off', 'findings', 'all']);
    await mode.selectOption('findings'); assert.equal(await mode.inputValue(), 'findings');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:ws-i', reviewer: 'codex:ws-r' }, params: { task: 'Review workspace UI dogfood', maxRounds: 5, humanReview: 'findings', testCommand: 'false' } })).body;
    record({ runId: run.id, flowId: run.flowId, tmp: H.tmp });
    const report = review([finding('r1', 'a.js'), finding('r2', 'b.js'), finding('missing-name', 'b.js'), { id: 'o5', severity: 'minor', kind: 'question', title: 'Finding o5', detail: 'Detail o5', file: null, lines: null, suggestion: null }]);
    await hook('claude', 'ws-i', 'UserPromptSubmit', { prompt: 'implement' });
    await hook('claude', 'ws-i', 'Stop', { last_assistant_message: 'Implemented' });
    await H.until((s) => s.runs.find((r) => r.id === run.id)?.step === 'review' && s.sessions.find((s) => s.id === 'codex:ws-r')?.pendingCount > 0);
    const pause = async (value) => {
      await hook('codex', 'ws-r', 'UserPromptSubmit', { prompt: 'review' });
      await hook('codex', 'ws-r', 'Stop', { last_assistant_message: block(value) });
      const state = await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'paused');
      const current = state.runs.find((r) => r.id === run.id);
      assert.equal(current?.gate?.review?.summary, value.summary, JSON.stringify(current));
    };
    await pause(report);
    await page.goto(`${H.base}/#/runs/${run.id}`);
    const card = (id) => page.locator(`.gate-item[data-key="${id}"]`);
    const source = page.locator('.review-source'), gate = page.locator('.gate').first();
    await source.locator('.review-code').waitFor();
    const composerHelp = page.locator('.composer-run').getByRole('button', { name: 'About run messages' });
    await composerHelp.focus(); await page.keyboard.press('Enter');
    const composerHint = page.locator(`#${await composerHelp.getAttribute('aria-controls')}`);
    await composerHint.waitFor({ state: 'visible' });
    assert.match(await composerHint.innerText(), /Delivered like a hub message; the run's routing is not changed/);
    await page.keyboard.press('Enter'); await composerHint.waitFor({ state: 'hidden' });
    assert.equal(await gate.locator('.gate-item input, .gate-item textarea').count(), 0, 'readable cards by default');
    assert.match(await card('r1').innerText(), /major[\s\S]*Finding r1[\s\S]*a.js:2-3[\s\S]*Detail r1[\s\S]*Fix r1/);
    assert.match(await source.innerText(), /a.js/);
    assert.equal(await source.locator('.code-line.is-hit').count(), 2);
    const provenance = source.locator('.review-provenance');
    assert.equal(await provenance.getAttribute('open'), null, 'exact workspace details start collapsed');
    assert.match(await provenance.locator('summary').innerText(), /Implementer.*review-ui.*main/);
    // The provenance names the directory the hub actually read: the real path of the session's folder.
    const realRepo = fs.realpathSync(repo);
    assert.ok(!(await source.innerText()).includes(realRepo), 'absolute scope is not printed by default');
    await provenance.locator('summary').focus(); await page.keyboard.press('Enter');
    assert.equal(await provenance.locator('dd').first().innerText(), realRepo);
    assert.match(await provenance.innerText(), /claude:ws-i/);
    await page.keyboard.press('Enter');
    await card('r1').getByRole('button', { name: 'Edit', exact: true }).click();
    await card('r1').getByLabel('Title', { exact: true }).fill('Owner corrected title');
    await gate.getByLabel('Summary', { exact: true }).fill('Owner summary');
    await gate.getByLabel('Note to the next role (optional)').fill('Owner priority');
    // Real SSE while an editor has focus must preserve the input and selection.
    await hook('claude', 'ws-i', 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'a.js' }, tool_response: 'done' });
    await sleep(200);
    assert.equal(await card('r1').getByLabel('Title', { exact: true }).inputValue(), 'Owner corrected title');
    await card('r1').getByRole('button', { name: 'Done editing' }).click();
    await card('r2').getByRole('button', { name: 'Drop', exact: true }).click();
    await card('r2').getByRole('button', { name: 'Keep', exact: true }).waitFor();
    assert.match(await card('r2').innerText(), /Dropped/);
    await card('r2').getByRole('button', { name: 'Keep', exact: true }).click();
    await card('r2').getByRole('button', { name: 'Drop', exact: true }).waitFor();
    await card('r2').getByRole('button', { name: 'Drop', exact: true }).click();
    await gate.locator('.gate-tools', { hasText: '3 kept · 1 dropped' }).waitFor();
    // Hold an old response across a selection change, then release it after the new source is visible.
    let release, seen; const seenPromise = new Promise((r) => { seen = r; });
    await page.route('**/code?*', async (route) => {
      if (new URL(route.request().url()).searchParams.get('path') !== 'a.js') return route.continue();
      const response = await route.fetch(); seen(); await new Promise((r) => { release = r; });
      await route.fulfill({ response }).catch(() => {});
    });
    await source.getByRole('button', { name: 'Refresh' }).click(); await seenPromise;
    await card('r2').getByRole('button', { name: 'Inspect' }).click();
    await source.locator('.review-file', { hasText: 'b.js' }).waitFor(); release();
    await sleep(100); assert.match(await source.locator('.review-code').innerText(), /b.js/);
    await page.unroute('**/code?*');
    await card('o5').getByRole('button', { name: 'Inspect' }).click();
    await source.getByText(/no file location/).waitFor(); assert.match(await source.innerText(), /no file location/); assert.equal(await source.locator('.review-code').count(), 0);
    await source.getByRole('button', { name: 'Diff', exact: true }).click();
    await source.locator('.review-diff').waitFor(); assert.match(await source.innerText(), /review diff/);
    await source.getByRole('button', { name: 'b.js', exact: true }).click();
    await source.locator('.review-file', { hasText: 'b.js' }).waitFor();
    await gate.getByRole('button', { name: 'Add an item' }).click();
    const added = gate.locator('.gate-item').last();
    await added.getByLabel('Title', { exact: true }).waitFor();
    assert.notEqual(await added.getAttribute('data-key'), 'o5', 'owner IDs never collide with reviewer IDs');
    await added.getByLabel('Title', { exact: true }).fill('Owner added finding');
    await added.getByLabel('Detail', { exact: true }).fill('Owner added detail');
    await added.getByRole('button', { name: 'Done editing' }).click();
    // Narrow source/diff and editors fit the page, including very long source lines.
    await card('r1').getByRole('button', { name: 'Inspect' }).click(); await source.locator('.review-code').waitFor();
    for (const width of [1600, 1024, 760, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (evidence && [1600, 390].includes(width)) {
        await page.evaluate(async () => { const { st, invalidate } = await import('/ui/lib/store.js'); st.ui.toasts = []; invalidate(); });
        await source.scrollIntoViewIfNeeded();
        await page.screenshot({ path: path.join(evidence, `review-${width}.png`), fullPage: true });
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `no overflow at ${width}: ${JSON.stringify(await page.locator('body *').evaluateAll((els) => els.filter((el) => el.getBoundingClientRect().right > innerWidth + 1).slice(0, 10).map((el) => [el.tagName, el.className])))}`);
    }
    await source.getByRole('button', { name: 'Diff', exact: true }).focus(); await page.keyboard.press('Enter');
    await source.getByText('No tracked changes in this file.', { exact: true }).waitFor();
    assert.deepEqual(await source.locator('.review-untracked button').allTextContents(), ['a.js']);
    await source.getByRole('button', { name: 'Whole workspace', exact: true }).click();
    await source.locator('.review-diff').waitFor();
    assert.equal(await source.getByRole('button', { name: 'Diff', exact: true }).getAttribute('aria-pressed'), 'true');
    await source.getByRole('button', { name: 'Source', exact: true }).click();
    await source.locator('.review-code').waitFor();
    // Invalid owner-edited file paths must not trap the user in a failed per-file diff.
    for (const badPath of ['/absolute.js', '../outside.js', '.']) {
      await card('r1').getByRole('button', { name: 'Edit', exact: true }).click();
      await card('r1').getByLabel('File', { exact: true }).fill(badPath);
      await card('r1').getByRole('button', { name: 'Done editing' }).click();
      await card('r1').getByRole('button', { name: 'Inspect' }).click();
      await source.getByRole('button', { name: 'Diff', exact: true }).click();
      await source.getByRole('alert').waitFor();
      await source.getByRole('button', { name: 'Whole workspace', exact: true }).click();
      await source.locator('.review-diff').waitFor();
      assert.match(await source.locator('.review-diff').innerText(), /review diff/);
    }
    await card('r1').getByRole('button', { name: 'Edit', exact: true }).click();
    await card('r1').getByLabel('File', { exact: true }).fill('a.js');
    await card('r1').getByRole('button', { name: 'Done editing' }).click();
    await card('r1').getByRole('button', { name: 'Inspect' }).click();
    await source.getByRole('button', { name: 'Source', exact: true }).click();
    await source.locator('.review-code').waitFor();
    // A session changing its workspace invalidates cached source without clearing the owner's draft.
    const alternate = makeRepo(path.join(H.tmp, 'alternate-tree'));
    fs.writeFileSync(path.join(alternate, 'a.js'), 'alternate workspace\nsecond tree\nthird line\n');
    await hook('claude', 'ws-i', 'PostToolUse', { cwd: alternate, tool_name: 'Read', tool_input: { file_path: 'a.js' }, tool_response: 'alternate' });
    await source.locator('.review-code', { hasText: 'alternate workspace' }).waitFor();
    assert.match(await source.locator('.review-location').innerText(), /alternate-tree/);
    assert.equal(await gate.getByLabel('Summary', { exact: true }).inputValue(), 'Owner summary');
    await hook('claude', 'ws-i', 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: 'a.js' }, tool_response: 'original tree' });
    await source.locator('.review-code', { hasText: "const source = 'a.js'" }).waitFor();
    await gate.locator('[data-act=gate-pass]').click();
    await page.locator('.gate-items').waitFor({ state: 'detached' });
    const passed = (await H.api(`/api/runs/${run.id}`)).body;
    const audit = passed.artifacts.reviews.at(-1);
    assert.equal(passed.step, 'fix'); assert.equal(audit.value.summary, 'Owner summary');
    assert.deepEqual(audit.edits, { removed: 1, added: 1, changed: 1 });
    assert.deepEqual(audit.original.items, report.items); assert.equal(audit.value.items[0].title, 'Owner corrected title');
    const unchanged = audit.value.items.find((it) => it.id === 'missing-name');
    const originalUnchanged = report.items.find((it) => it.id === 'missing-name');
    assert.deepEqual(unchanged, originalUnchanged, 'untouched finding keeps every value');
    assert.notDeepEqual(Object.keys(unchanged), Object.keys(originalUnchanged), 'browser serialization really exercises reordered fields');
    assert.deepEqual(audit.value.items.find((it) => it.id === 'o5'), report.items.find((it) => it.id === 'o5'), 'no-file nulls remain null');
    const delivery = await hook('claude', 'ws-i', 'UserPromptSubmit', { prompt: 'fix' });
    assert.match(JSON.stringify(delivery.body), /Owner added finding|Owner priority/);
    await hook('claude', 'ws-i', 'Stop', { last_assistant_message: 'Fixed' });
    await H.until((s) => s.runs.find((r) => r.id === run.id)?.step === 'review' && s.sessions.find((s) => s.id === 'codex:ws-r')?.pendingCount > 0);
    await pause({ ...review([finding('r3', 'a.js')], 'New pause'), subject: 'plan' });
    await card('r3').waitFor(); assert.equal(await gate.getByLabel('Summary', { exact: true }).inputValue(), 'New pause');
    assert.match(await source.innerText(), /not a code review/);
    assert.equal(await source.locator('.review-code').count(), 0, 'a plan finding with a filename is not presented as a code review');
    assert.equal(await gate.getByLabel('Note to the next role (optional)').inputValue(), '');
    await gate.getByLabel('Note to the next role (optional)').fill('Please clarify');
    await gate.locator('[data-act=gate-return]').click(); await page.locator('.gate-items').waitFor({ state: 'detached' });
    await pause(review([finding('r4', 'b.js')], 'Clarified'));
    await card('r4').waitFor(); await gate.locator('[data-act=gate-approve]').click();
    await page.locator('.gate-checks').waitFor();
    assert.equal(await page.locator('[data-act=gate-continue]').isDisabled(), true, 'approval cannot bypass failed checks');
    const checkGate = (await H.api(`/api/runs/${run.id}`)).body;
    for (const failure of Object.values(checkGate.checkState.items).filter((f) => f.open).map((f) => f.open)) {
      assert.equal((await H.api(`/api/runs/${run.id}/waive-check`, { attempt: failure.attempt, reason: 'UI test deliberate failing command' })).status, 200);
    }
    await page.waitForFunction(() => !document.querySelector('[data-act=gate-continue]')?.disabled);
    await page.locator('[data-act=gate-continue]').click();
    await page.locator('.gate-checks').waitFor({ state: 'detached' });
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'done');
    const designFlow = (await H.api('/api/flows')).body.find((f) => f.id === 'design-review');
    let contextRequests = 0;
    page.on('request', (req) => { if (/\/(code|diff)\?/.test(req.url())) contextRequests++; });
    await page.evaluate(async ({ flow, id }) => {
      const { reviewSource } = await import('/ui/views/review-source.js');
      // Render the real design flow's role contract using the production view, without starting agents.
      const run = { id, flow, bindings: {}, gate: { review: { subject: 'design' } } };
      const host = document.createElement('section'); host.id = 'design-probe';
      host.innerHTML = String(reviewSource(run, { items: [], since: 1, contextView: 'diff' })); document.body.append(host);
    }, { flow: designFlow, id: 'design-context-probe' });
    const designSource = page.locator('#design-probe .review-source');
    assert.match(await designSource.innerText(), /no implementer role.*Source excerpts and working-tree diffs are unavailable/);
    assert.equal(await designSource.locator('.review-location').count(), 0);
    assert.equal(await designSource.getByRole('button', { name: 'Diff', exact: true }).count(), 0);
    assert.equal(contextRequests, 0, 'a design-only run makes no implementer context request');
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); record({ tmp: H.tmp, stopped: true, removed: true }); }
});
