// Browser acceptance for pull-only board browsing, contextual status, owner actions and stored history.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort, sleep, startHub, makeRepo } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { /* optional browser tooling */ }
const available = chromium && fs.existsSync(chromium.executablePath());
const options = { skip: available ? false : 'playwright-core or cached Chromium unavailable', timeout: 60000 };
let browser;
before(async () => { if (available) browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });

async function mockFixture(fn) {
  const port = await freePort(), base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(ROOT, 'ui/mock/server.mjs'), '--port', String(port), '--still'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let log = ''; child.stderr.on('data', (c) => { log += c; });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) { try { ready = (await fetch(`${base}/healthz`)).ok; } catch { /* starting */ } if (ready) break; await sleep(50); }
    assert.ok(ready, log);
    await withPage(base, fn);
    assert.equal(log, '', 'no mock errors');
  } finally { await new Promise((resolve) => { if (child.exitCode !== null) return resolve(); child.once('exit', resolve); child.kill('SIGTERM'); }); }
}
/** `allowErrors`: console errors a test provokes on purpose, such as the browser's log line for an expected refusal. */
async function withPage(base, fn, { allowErrors = [], direct = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
  if (direct) await ctx.addInitScript(() => { delete window.SharedWorker; });
  const page = await ctx.newPage(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error' && !allowErrors.some((re) => re.test(m.text()))) errors.push(m.text()); });
  try { await page.goto(`${base}/#/board`); await page.getByRole('button', { name: 'Apply filters' }).waitFor(); await page.waitForFunction(() => Number(document.querySelector('.board-list')?.dataset.revision) > 0); await fn(page, base); assert.deepEqual(errors, [], 'no page or console errors'); }
  catch (err) { err.message += `\nBrowser errors: ${errors.join('; ')}`; throw err; }
  finally { await ctx.close(); }
}
const cards = (page) => page.locator('.board-card');
const titles = async (page) => cards(page).locator('h3').allTextContents();
async function apply(page) {
  const previous = await page.locator('.board-list').getAttribute('data-revision');
  const response = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/board' && r.request().method() === 'GET');
  await page.getByRole('button', { name: 'Apply filters' }).click(); await response;
  await page.waitForFunction((previous) => document.querySelector('.board-list')?.dataset.revision !== previous, previous);
}
async function openPost(page, title) { await cards(page).getByRole('link', { name: title, exact: true }).click(); await page.getByRole('complementary', { name: 'Board post' }).getByRole('heading', { name: title, exact: true }).waitFor(); }

test('board filters preserve contextual statuses, replacement history and private scopes; reads stay pull-only', options, async () => mockFixture(async (page, base) => {
  assert.ok((await titles(page)).includes('Path changed on main, feature still matches'));
  await page.keyboard.press('Meta+k');
  const palette = page.getByRole('dialog', { name: 'Jump to' }); await palette.waitFor();
  assert.equal(await palette.locator('.pal-title').getByText('Boards', { exact: true }).count(), 1);
  assert.match(await palette.locator('.pal-foot').innerText(), /1–8 views/);
  await page.keyboard.press('Escape');
  assert.ok(!(await titles(page)).includes('Old retry rounding rule'));
  assert.ok(!(await titles(page)).includes('Unused advice expires'));
  assert.match(await cards(page).first().innerText(), /Unknown/);
  const checkout = page.getByLabel('Checkout', { exact: true });
  const main = await checkout.locator('option').evaluateAll((opts) => opts.find((o) => o.textContent.endsWith('(main)'))?.value);
  await checkout.selectOption(main); await apply(page);
  assert.ok(!(await titles(page)).includes('Path changed on main, feature still matches'), 'contextual drift hides only in main');
  await page.getByLabel('Freshness', { exact: true }).selectOption('drifted'); await apply(page);
  assert.deepEqual(await titles(page), ['Path changed on main, feature still matches']);
  await openPost(page, 'Path changed on main, feature still matches');
  const detail = page.getByRole('complementary', { name: 'Board post' });
  assert.match(await detail.innerText(), /Git context[\s\S]*Changed in this checkout[\s\S]*src\/limiter\/bucket.ts/);
  const feature = await checkout.locator('option').evaluateAll((opts) => opts.find((o) => o.textContent.includes('(feat/rate-limit)'))?.value);
  await checkout.selectOption(feature); await page.getByLabel('Freshness', { exact: true }).selectOption(''); await apply(page);
  assert.ok((await titles(page)).includes('Path changed on main, feature still matches'));
  await page.getByLabel('Include superseded').check(); await apply(page);
  await openPost(page, 'Old retry rounding rule');
  assert.match(await detail.locator('.board-history').innerText(), /Replaced by/);
  assert.ok(await detail.getByRole('button', { name: 'Delete post', exact: true }).isDisabled(), 'history cannot be deleted');
  await detail.locator('.board-history a').click();
  await detail.getByRole('heading', { name: 'Round Retry-After up to whole seconds', exact: true }).waitFor();
  assert.match(await detail.locator('.board-body').innerText(), /<script>/);
  assert.equal(await page.evaluate(() => window.boardInjected), undefined, 'board content renders as escaped data');
  assert.match(await detail.locator('.board-notice').innerText(), /carry no user authority/);
  await page.getByLabel('Post kind').selectOption('gotcha'); await apply(page);
  assert.deepEqual(await titles(page), ['Old retry rounding rule']);
  await page.getByLabel('Include faded and retracted').check(); await apply(page);
  assert.ok((await titles(page)).includes('Unused advice expires'));
  await page.getByLabel('Post kind').selectOption(''); await page.getByLabel('Board scope').selectOption('run:r1'); await apply(page);
  assert.deepEqual(await titles(page), ['Test the burst boundary']);
  await page.getByLabel('Board scope').selectOption('tree:ag-board-demo'); await apply(page);
  assert.deepEqual(await titles(page), ['Document the interface']);
  await openPost(page, 'Document the interface');
  assert.match(await detail.innerText(), /Claimed by[\s\S]*ag-worker-demo/);
  await detail.getByRole('button', { name: 'Release claim' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Release claim', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[role="dialog"]'));
  assert.match(await detail.innerText(), /Task state[\s\S]*open/);
  await page.getByLabel('Board scope').selectOption('shared'); await apply(page);
  await page.getByRole('link', { name: 'Close post' }).click();
  // A server-side write does not update this board through SSE or the generic render timer.
  const boardReads = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname.startsWith('/api/board')) boardReads.push(r.url()); });
  await fetch(`${base}/api/board`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: 'pull-only', kind: 'learning', title: 'Appears only after refresh', body: 'No push notification.' }) });
  // A live `state` event makes the page reload /api/state; it must not reload the board.
  const stateReload = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/state');
  await fetch(`${base}/api/alerts/a1/ack`, { method: 'POST' });
  await stateReload; await sleep(300);
  assert.deepEqual(boardReads, [], 'neither the write nor a live event fetches the board');
  assert.ok(!(await titles(page)).includes('Appears only after refresh'));
  await page.getByRole('button', { name: 'Refresh board' }).click();
  await cards(page).getByRole('link', { name: 'Appears only after refresh', exact: true }).waitFor();
  for (const width of [390, 860, 1400]) { await page.setViewportSize({ width, height: 900 }); assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1), false, `no overflow at ${width}`); }
}));

test('owner rating, retraction and deletion dialogs show exact stored effects without deleting referenced content', options, async () => mockFixture(async (page, base) => {
  await openPost(page, 'Keep one clock read per bucket update');
  const detail = page.getByRole('complementary', { name: 'Board post' });
  await detail.getByRole('button', { name: 'Helpful', exact: true }).click();
  await detail.getByText('1 helpful · 0 inaccurate', { exact: true }).waitFor();
  await detail.getByRole('button', { name: 'Inaccurate', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Submit rating' }).click();
  await page.getByRole('dialog').getByText('Enter a reason of 1–300 characters.', { exact: true }).waitFor();
  await page.getByRole('dialog').getByLabel('Reason', { exact: true }).fill('The implementation uses a monotonic clock.');
  await page.getByRole('dialog').getByRole('button', { name: 'Submit rating' }).click();
  await detail.getByText('0 helpful · 1 inaccurate', { exact: true }).waitFor();
  assert.match(await detail.locator('.board-votes').innerText(), /monotonic clock/);
  await detail.getByRole('button', { name: 'Retract', exact: true }).click();
  await page.getByRole('dialog').getByLabel('Reason', { exact: true }).fill('Replaced by current implementation notes.');
  await page.getByRole('dialog').getByRole('button', { name: 'Retract post', exact: true }).click();
  await detail.locator('.board-history').getByText(/Retracted:/).waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'board-post-title'); // the Retract button is gone; focus stays in the post
  assert.ok(!(await titles(page)).includes('Keep one clock read per bucket update'));
  const stored = await (await fetch(`${base}/api/board/bp-demo-1`)).json();
  assert.ok(stored.retractedAt, 'retraction retains data');
  assert.equal(stored.votes.length, 1);
  await detail.getByRole('button', { name: 'Delete post', exact: true }).click();
  const dlg = page.getByRole('dialog');
  assert.match(await dlg.innerText(), /repository links, votes, confirmation history and cached Git checks/);
  assert.match(await dlg.innerText(), /post: 1[\s\S]*repos: 1[\s\S]*votes: 1/);
  assert.match(await dlg.innerText(), /Referenced artifacts and messages stay stored/);
  await dlg.getByRole('button', { name: 'Delete permanently', exact: true }).click();
  await page.getByText(/Deleted 1 post, 1 repos, 1 votes/).waitFor();
  assert.equal((await fetch(`${base}/api/board/bp-demo-1`)).status, 404);
}));

test('older pages stay reachable, returning to the tab refetches, superseded history includes expired rows and closed boards are read-only', options, async () => mockFixture(async (page, base) => {
  const reads = [];
  page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/api/board')) reads.push(`${r.method()} ${u.pathname}`); });
  for (let i = 1; i <= 25; i++) await fetch(`${base}/api/board`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: `paged-${i}`, kind: 'learning', title: `Paged note ${i}`, body: 'Older rows stay reachable.' }) });
  // Leaving the view and coming back refetches the applied board (nothing pushes board changes).
  const revision = await page.locator('.board-list').getAttribute('data-revision');
  await page.evaluate(() => { location.hash = '#/runs'; });
  await page.waitForFunction(() => !document.querySelector('.board-list'));
  await page.evaluate(() => { location.hash = '#/board'; });
  await page.waitForFunction((previous) => Number(document.querySelector('.board-list')?.dataset.revision) > Number(previous), revision);
  assert.equal(await cards(page).count(), 20);
  assert.ok((await titles(page)).includes('Paged note 25'));
  assert.ok(!(await titles(page)).includes('Paged note 1'));
  const older = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/board' && new URL(r.url()).searchParams.has('before'));
  await page.getByRole('button', { name: 'Load older posts' }).click(); await older;
  await page.getByRole('button', { name: 'Load older posts' }).waitFor({ state: 'detached' });
  assert.equal(await cards(page).count(), 28, '25 new rows and three visible seeded rows');
  assert.ok((await titles(page)).includes('Paged note 1'));
  assert.ok((await titles(page)).includes('Keep one clock read per bucket update'));
  // Opening posts neither reloads the list nor re-inspects every checkout; the open card is marked current.
  const before = reads.length;
  await openPost(page, 'Paged note 3');
  await openPost(page, 'Paged note 2');
  assert.deepEqual(reads.slice(before).map((r) => r.replace(/bp-demo-\d+/, ':id')), ['GET /api/board/:id', 'GET /api/board/:id']);
  assert.equal(await cards(page).getByRole('link', { name: 'Paged note 2', exact: true }).getAttribute('aria-current'), 'page');
  assert.equal(await cards(page).getByRole('link', { name: 'Paged note 3', exact: true }).getAttribute('aria-current'), null);
  // Explicit freshness filters still apply when correction history includes expired predecessors.
  await page.getByLabel('Freshness', { exact: true }).selectOption('superseded');
  const superseded = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/board' && new URL(r.url()).searchParams.get('freshness') === 'superseded');
  await apply(page);
  const query = new URL((await superseded).url()).searchParams;
  assert.equal(query.get('includeSuperseded'), '1');
  assert.equal(query.get('includeFaded'), '1');
  assert.deepEqual(await titles(page), ['Old retry rounding rule']);
  await fetch(`${base}/api/board/bp-demo-2/retract`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'Withdrawn predecessor' }) });
  await page.getByLabel('Freshness', { exact: true }).selectOption('');
  await page.getByLabel('Include superseded').check();
  assert.equal(await page.getByLabel('Include faded and retracted').isChecked(), false);
  await page.getByLabel('Post kind').selectOption('gotcha'); await apply(page);
  assert.deepEqual(await titles(page), ['Old retry rounding rule'], 'history alone includes withdrawn predecessors, not unrelated expired notes');
  assert.match(await cards(page).first().innerText(), /Retracted/);
  await page.getByLabel('Freshness', { exact: true }).selectOption('superseded'); await apply(page);
  assert.deepEqual(await titles(page), [], 'a withdrawn predecessor retains its retracted freshness');
  await page.getByLabel('Post kind').selectOption('');
  // A finished run's board is read-only: its tasks can no longer be claimed or released, while the owner can
  // still withdraw a post by retraction and delete one outside a replacement chain.
  await page.getByLabel('Freshness', { exact: true }).selectOption('');
  await page.getByLabel('Board scope').selectOption('run:r2'); await apply(page);
  assert.match(await page.locator('.board-view').innerText(), /Read-only board: run r2 is done/);
  await openPost(page, 'Follow up on the address form copy');
  const detail = page.getByRole('complementary', { name: 'Board post' });
  assert.match(await detail.innerText(), /This board is read-only \(run r2 is done\)/);
  assert.ok(!(await detail.getByRole('button', { name: 'Delete post', exact: true }).isDisabled()));
  const refused = await fetch(`${base}/api/board/${await detail.getAttribute('data-post-id')}/claim`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ release: true }) });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, 'board_closed');
  await detail.getByRole('button', { name: 'Retract', exact: true }).click();
  await page.getByRole('dialog').getByLabel('Reason', { exact: true }).fill('The run is over.');
  await page.getByRole('dialog').getByRole('button', { name: 'Retract post', exact: true }).click();
  await detail.locator('.board-history').getByText(/Retracted: The run is over\./).waitFor();
  assert.match(await detail.innerText(), /Task state[\s\S]*dropped/);
  // Following a link to a post on another board loads that board and moves focus to the post's title.
  const task = (await (await fetch(`${base}/api/board?scope=tree:ag-board-demo`)).json()).items[0];
  await page.route((u) => u.pathname === '/api/board', async (route) => { await sleep(300); await route.continue(); }); // a board slower than one render, like a hub running Git checks
  await page.evaluate((id) => { location.hash = `#/board/${id}`; }, task.id);
  await page.waitForFunction((title) => document.activeElement?.id === 'board-post-title' && document.activeElement.textContent === title && document.querySelector('.board-card h3')?.textContent === title, task.title);
  assert.equal(await page.getByLabel('Board scope').inputValue(), 'tree:ag-board-demo');
  assert.doesNotMatch(await page.locator('.board-view').innerText(), /Read-only board/);
}));

for (const direct of [false, true]) test(`coordinator enrollment updates board scopes through ${direct ? 'direct' : 'shared'} SSE without fetching board contents`, options, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-board-agent-events-'));
  const credential = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.join(root, 'hub', 'mcp'), { recursive: true });
  fs.writeFileSync(path.join(root, 'hub', 'mcp', 'client.token'), credential, { mode: 0o600 });
  let H;
  try {
    H = await startHub({ home: root, env: { AGENTHUB_CODEX_DISCOVER_DAYS: '0' } });
    const sid = 'board-live-coordinator';
    fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'board-agent-events', root, processes: [H.child.pid], sessions: [`claude:${sid}`], liveHubUsed: false, cleanup: 'Stop fixture hub and remove this exact root.' }));
    const hook = await H.hook('claude', sid, 'SessionStart', { source: 'startup' });
    const ticket = String(hook.body.hookSpecificOutput?.additionalContext).match(/agenthub-bootstrap:[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/)?.[0];
    assert.ok(ticket);
    await withPage(H.base, async (page) => {
      await page.locator('.conn-live').waitFor();
      await sleep(500); // let the initial stream-open state resync finish
      const reads = [];
      page.on('request', (r) => { const p = new URL(r.url()).pathname; if (p === '/api/state' || p.startsWith('/api/board')) reads.push(p); });
      const response = await fetch(`${H.base}/api/mcp/agent-enroll`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify({ ticket, requestId: 'board-live-enroll', capabilities: ['instruction_read'] }) });
      assert.equal(response.status, 200);
      const { agent } = await response.json();
      const scope = page.getByLabel('Board scope');
      await scope.locator(`option[value="tree:${agent.id}"]`).waitFor({ state: 'attached' });
      // Replayed/updated metadata merges by id, retaining the coordinator role.
      await page.evaluate(async (id) => { const { applyLiveEvent } = await import('/ui/lib/ops.js'); applyLiveEvent('agent', { id, name: 'Renamed coordinator' }); applyLiveEvent('agent', { id, state: 'idle' }); }, agent.id);
      await page.waitForFunction((id) => document.querySelector(`option[value="tree:${id}"]`)?.textContent === 'Delegation: Renamed coordinator', agent.id);
      assert.equal(await scope.locator(`option[value="tree:${agent.id}"]`).count(), 1);
      assert.equal(await page.evaluate(async (id) => { const { st } = await import('/ui/lib/store.js'); return st.agents.filter(a => a.id === id).length; }, agent.id), 1);
      await sleep(300);
      assert.deepEqual(reads, [], 'agent metadata causes no state reload or board read');
    }, { direct });
  } finally { await H?.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('real hub board API supports owner browser actions and permanent deletion with disposable state', options, async () => {
  // Git reports canonical checkout roots (macOS /var is /private/var); the picker offers those.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-board-ui-')));
  const H = await startHub({ home });
  try {
    const repo = makeRepo(path.join(home, 'repository'));
    await H.hook('claude', 'board-ui-reader', 'SessionStart', { cwd: repo });
    const created = await H.api('/api/board', { requestId: 'real-browser-post', scope: 'shared', kind: 'learning', title: 'Browser-owned test note', body: 'Read-only knowledge. <img src=x onerror=alert(1)>', paths: ['README.md'], repos: [repo] });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const id = created.body.post.id;
    await withPage(H.base, async (page) => {
      // A draft control value must not change the context displayed by get, or used by a vote.
      await page.getByLabel('Checkout', { exact: true }).selectOption(repo);
      const initialGet = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/board/${id}`);
      await openPost(page, 'Browser-owned test note');
      assert.equal(new URL((await initialGet).url()).searchParams.has('checkout'), false);
      const detail = page.getByRole('complementary', { name: 'Board post' });
      assert.match(await detail.locator('.board-git').innerText(), /No matching checkout/);
      assert.match(await detail.innerText(), /No checkout selected: a helpful vote refreshes age without a Git confirmation/);
      await detail.getByRole('button', { name: 'Helpful', exact: true }).click();
      await detail.getByText('1 helpful · 0 inaccurate', { exact: true }).waitFor();
      let p = (await H.api(`/api/board/${id}`)).body;
      assert.equal(p.removalPreview.confirmations, 1, 'an unapplied checkout produces no Git confirmation');
      assert.match(await detail.locator('.board-git').innerText(), /No matching checkout/, 'refresh after voting preserves the applied context');
      const appliedGet = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/board/${id}` && new URL(r.url()).searchParams.get('checkout') === repo);
      await apply(page); await appliedGet;
      await detail.getByText(repo, { exact: true }).first().waitFor();
      const confirmedGet = page.waitForResponse((r) => new URL(r.url()).pathname === `/api/board/${id}`);
      await detail.getByRole('button', { name: 'Helpful', exact: true }).click();
      await confirmedGet;
      p = (await H.api(`/api/board/${id}`)).body;
      assert.equal(p.helpful, 1);
      assert.equal(p.removalPreview.confirmations, 2, 'Apply selects the checkout for the next helpful confirmation');
      assert.ok(p.votes.some((v) => v.verdict === 'helpful'));
      await detail.getByRole('button', { name: 'Retract', exact: true }).click();
      await page.getByRole('dialog').getByLabel('Reason', { exact: true }).fill('Superseded by the README.');
      await page.getByRole('dialog').getByRole('button', { name: 'Retract post', exact: true }).click();
      await detail.locator('.board-history').getByText(/Retracted: Superseded by the README\./).waitFor();
      assert.ok(!(await titles(page)).includes('Browser-owned test note'), 'a retracted post leaves the default listing');
      assert.ok((await H.api(`/api/board/${id}`)).body.retractedAt, 'retraction keeps the post');
      await detail.getByRole('button', { name: 'Delete post', exact: true }).click();
      assert.match(await page.getByRole('dialog').innerText(), /confirmations: 2/);
      await page.getByRole('dialog').getByRole('button', { name: 'Delete permanently', exact: true }).click();
      await page.getByText(/Deleted 1 post/).waitFor();
      assert.equal((await H.api(`/api/board/${id}`)).status, 404);
      // A correction made elsewhere after the post was opened: the hub refuses the deletion (409 post_linked);
      // the dialog says why and the post is reread, so its history shows and deletion is disabled.
      const stale = await H.api('/api/board', { requestId: 'real-browser-stale', scope: 'shared', kind: 'gotcha', title: 'Advice corrected elsewhere', body: 'Will be superseded.', paths: ['README.md'], repos: [repo] });
      await page.getByRole('button', { name: 'Refresh board' }).click();
      await openPost(page, 'Advice corrected elsewhere');
      const correction = await H.api('/api/board', { requestId: 'real-browser-correction', scope: 'shared', kind: 'gotcha', title: 'Corrected advice', body: 'The replacement.', supersedes: stale.body.post.id, paths: ['README.md'], repos: [repo] });
      assert.equal(correction.status, 200, JSON.stringify(correction.body));
      await detail.getByRole('button', { name: 'Delete post', exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name: 'Delete permanently', exact: true }).click();
      await page.getByRole('dialog').getByText(/linked correction history cannot be deleted/).waitFor();
      await detail.locator('.board-history').getByText(/Replaced by/).waitFor();
      await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click();
      assert.ok(await detail.getByRole('button', { name: 'Delete post', exact: true }).isDisabled());
      assert.equal((await H.api(`/api/board/${stale.body.post.id}`)).status, 200, 'linked history stays stored');
    }, { allowErrors: [/status of 409 \(Conflict\)/] });
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('disabled boards hide navigation and do not fetch board APIs even on a saved deep link', options, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-boards-disabled-ui-'));
  fs.writeFileSync(path.join(home, 'inventory.json'), JSON.stringify({ task: 'boards-disabled-ui', root: home, liveHubUsed: false, cleanup: 'Close browser context, stop fixture hub, remove this root.' }));
  const H = await startHub({ home, env: { AGENTHUB_BOARDS_ENABLED: 'false' } });
  const context = await browser.newContext();
  try {
    const page = await context.newPage(), requests = [], errors = [];
    page.on('request', r => { if (new URL(r.url()).pathname.startsWith('/api/board')) requests.push(r.url()); });
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(`${H.base}/#/board/saved-post`);
    await page.getByText('Boards are disabled on this hub.', { exact: true }).waitFor();
    assert.equal(await page.locator('#rail-nav a[href="#/board"]').count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Apply filters' }).count(), 0);
    await page.getByRole('link', { name: 'Overview', exact: true }).click();
    await page.keyboard.press('8');
    assert.match(page.url(), /#\/overview$/);
    await page.keyboard.press('Meta+k');
    const palette = page.getByRole('dialog', { name: 'Jump to' }); await palette.waitFor();
    assert.equal(await palette.locator('.pal-title').getByText('Boards', { exact: true }).count(), 0);
    assert.match(await palette.locator('.pal-foot').innerText(), /1–7 views/);
    await palette.getByRole('combobox').fill('Boards');
    await page.waitForFunction(() => !!document.querySelector('.palette .pal-tag, .palette .pal-empty'));
    assert.equal(await palette.locator('.pal-title').getByText('Boards', { exact: true }).count(), 0, 'search cannot reveal the disabled view');
    await page.keyboard.press('Escape');
    assert.deepEqual(requests, []); assert.deepEqual(errors, []);
  } finally { await context.close(); await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});
