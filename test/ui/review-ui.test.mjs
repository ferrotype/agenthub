import { startCodeHub as startHub } from '../code-fixture.mjs';
// The review workspace (docs/api.md: Review workspace) in a real Chromium against real hubs: the reviewed revision
// by default and the live workspace as an explicit alternative, the file rail (tree, list, filter, resize), unified
// and split diffs, whitespace folding, expandable context, lazy per-file patches, finding anchors and filters,
// viewed marks, keyboard shortcuts, narrow layouts, drafts kept on the hub across reloads, tabs and a hub restart
// (with conflicts instead of overwrites), and finished reviews reopened on their Git commit after the code moved on.
// Skipped (not failed) when playwright-core or its cached Chromium is unavailable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { makeRepo, sleep } from '../helpers.mjs';

let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const available = !!(chromium && fs.existsSync(chromium.executablePath()));
const skipNote = available ? false : 'playwright-core or its Chromium build is not available';
let browser;
before(async () => { if (available) browser = await chromium.launch({ headless: true }); });
after(async () => { await Promise.race([browser?.close(), sleep(5000)]).catch(() => {}); });

/** Remove a hub's temp home; a child the hub spawned (gh writing its state file) can still be finishing when the hub has stopped, so this retries. */
const rmrf = (p) => { for (let i = 0; ; i += 1) { try { fs.rmSync(p, { recursive: true, force: true }); return; } catch (err) { if (i >= 10) throw err; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); } } };
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'pipe' }).toString().trim();
const write = (dir, rel, content) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), content); };
const runOf = (st, id) => st.runs.find((x) => x.id === id);
const pendingCount = (st, sid) => st.sessions.find((x) => x.id === sid)?.pendingCount || 0;
const block = (v) => '```json\n' + JSON.stringify(v) + '\n```';
const item = (id, severity, file, lines, extra = {}) => ({ id, severity, kind: 'bug', file, lines, step: null, title: `Finding ${id}`, detail: `Detail of ${id} here.`, suggestion: null, ...extra });
const review = (items, { verdict = 'changes_requested', summary = 'Review summary here.' } = {}) => ({ schema: 'review.v1', subject: 'code', verdict, summary, items, notes: null });
const ITEMS = [item('r1', 'major', 'src/app.js', [12, 13]), item('r2', 'minor', 'src/app.js', [40]), item('r3', 'blocker', 'src/util/helpers.js', [2]), item('r4', 'nit', 'nope.js', [1]), { ...item('r5', 'nit', null, null), kind: 'question' }];

/**
 * A page on the hub; console/page errors fail the test. The one exception is the browser's own line about a refused
 * request that the workspace expects as an answer, on the endpoints that give them: a live read of a workspace that is
 * gone or binary (404, 415, 409 mismatch), a Git commit read past a file's end or of a left-out file (416, 422), a stale
 * draft save (409). Any other failed resource (a missing endpoint, say) still fails the test.
 */
const EXPECTED_REFUSAL = { status: /Failed to load resource: the server responded with a status of (404|409|415|416|422) /, url: /\/api\/runs\/[^/]+\/(diff|code|review-draft|review-source|review-diff|review-files)(\?|$)/ };
async function withPage(base, route, fn, { width = 1500, height = 1000, before = null } = {}) {
  const errors = [];
  const ctx = await browser.newContext({ viewport: { width, height } });
  const page = await ctx.newPage();
  page.on('console', (msg) => { if (msg.type() !== 'error') return; const url = msg.location()?.url || ''; if (EXPECTED_REFUSAL.status.test(msg.text()) && EXPECTED_REFUSAL.url.test(url)) return; errors.push(`console: ${msg.text()} (${url})`); });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  try { if (before) await before(page); await page.goto(`${base}/${route}`); await page.waitForSelector('main#view'); await fn(page, ctx); } catch (err) { console.error('Review UI failure:', errors, (await page.locator('body').innerText()).slice(0, 5000)); throw err; } finally { await ctx.close().catch(() => {}); }
  assert.deepEqual(errors, [], 'no console/page errors');
}

/** A repository with every kind of change, an implementer turn and a reviewer's structured review, paused for the owner. */
async function pausedReview(H, name, { items = ITEMS, humanReview = 'all', maxRounds = 3, lines = 60 } = {}) {
  const repo = makeRepo(path.join(H.tmp, name));
  write(repo, 'src/app.js', Array.from({ length: lines }, (_, i) => `const line${i + 1} = ${i + 1}; // app`).join('\n') + '\n');
  write(repo, 'docs/old.md', '# old\n'); write(repo, 'gone.txt', 'bye\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
  const I = `claude:${name}-i`, R = `codex:${name}-r`;
  await H.hook('claude', `${name}-i`, 'SessionStart', { cwd: repo }); await H.hook('codex', `${name}-r`, 'SessionStart');
  const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: I, reviewer: R }, params: { task: 'T', maxRounds, humanReview } })).body;
  assert.ok(run.id, JSON.stringify(run));
  await H.hook('claude', `${name}-i`, 'UserPromptSubmit', { prompt: 'go', cwd: repo });
  const src = fs.readFileSync(path.join(repo, 'src/app.js'), 'utf8').split('\n');
  src[2] = '    const line3 = 3; // app'; src[11] = 'const line12 = "changed"; // app'; src[12] = '  const line13 = 13; // app';
  write(repo, 'src/app.js', src.join('\n')); write(repo, 'src/util/helpers.js', 'export const a = 1;\nexport const b = 2;\n'); write(repo, 'src/deep/nested/leaf.js', 'export const leaf = 1;\n');
  git(repo, 'mv', 'docs/old.md', 'docs/new.md'); git(repo, 'rm', '-q', 'gone.txt'); fs.writeFileSync(path.join(repo, 'bin.dat'), Buffer.from([0, 1, 2])); write(repo, '.env', 'S=1\n'); write(repo, 'README.md', '# t\nmore\n');
  git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'Implement fixture');
  await H.hook('claude', `${name}-i`, 'Stop', { last_assistant_message: 'Implemented', cwd: repo });
  await H.until((s) => runOf(s, run.id)?.step === 'review' && pendingCount(s, R) > 0, 20000);
  await H.hook('codex', `${name}-r`, 'UserPromptSubmit', { prompt: 'review' }); await H.hook('codex', `${name}-r`, 'Stop', { last_assistant_message: block(review(items)) });
  const st = await H.until((s) => runOf(s, run.id)?.status === 'paused', 20000);
  assert.equal(runOf(st, run.id)?.status, 'paused', 'paused for the owner');
  const R0 = (await H.api(`/api/runs/${run.id}`)).body;
  return { run: R0, repo, I, R, name, gitCommit: R0.gate?.git?.commit };
}
const draftOf = (H, run) => H.api(`/api/runs/${run.id}/review-draft?key=${encodeURIComponent(`gate:${run.gate.since}`)}`);
/** The hub's copy of the draft once `pred` holds (saves are debounced): the stored draft is the fact, not the status text. */
const waitDraft = async (H, run, pred, ms = 15000) => { const t0 = Date.now(); let b; while (Date.now() - t0 < ms) { b = (await draftOf(H, run)).body; if (pred(b)) return b; await sleep(100); } assert.ok(pred(b), `draft reached the expected state: ${JSON.stringify(b)}`); return b; };
const card = (page, id) => page.locator(`.gate[data-ws="gate"] .gate-item[data-key="${id}"]`); // the pause's card (an opened review has cards of its own)
const fileSection = (page, p) => page.locator(`.rv-file[data-path="${p}"]`);

test('workspace at a pause: reviewed revision, rail, filters, split and whitespace, context, anchors, viewed, keyboard, live mode, narrow layout; the draft outlives a reload', { skip: skipNote, timeout: 180000 }, async () => {
  const H = await startHub();
  try {
    const { run, repo, gitCommit } = await pausedReview(H, 'ws');
    assert.ok(gitCommit, 'the pause carries a Git commit');
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      const rv = page.locator('.rv'); await rv.waitFor();
      assert.equal(await page.getByRole('button', { name: 'Reviewed revision' }).getAttribute('aria-pressed'), 'true', 'the reviewed revision is the default');
      await page.locator('.rv-ident summary').waitFor();
      assert.match(await page.locator('.rv-ident summary').innerText(), /Git branch · fixture\/run-\d+ → main · [0-9a-f]{8} · 8 files/);
      // the rail: a tree with folded single-child chains, a flat list, a fuzzy filter
      await page.locator('.rv-item').first().waitFor();
      assert.equal(await page.locator('.rv-item').count(), 8);
      assert.deepEqual(await page.locator('.rv-dir-btn span').allInnerTexts(), ['docs', 'src', 'deep/nested', 'util'], 'single-child folder chains fold into one label');
      assert.deepEqual([...new Set(await page.locator('.rv-item .rv-status').allInnerTexts())].sort(), ['A', 'D', 'M', 'R'], 'status letters: added, deleted, modified, renamed');
      await page.getByRole('button', { name: 'List', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.rv-dir-btn').length === 0);
      assert.ok((await page.locator('.rv-item-name').allInnerTexts()).includes('src/util/helpers.js'), 'the flat list shows whole paths');
      await page.locator('.rv-filter').fill('help');
      await page.waitForFunction(() => document.querySelectorAll('.rv-item').length === 1);
      assert.equal(await page.locator('.rv-file').count(), 1, 'the pane follows the filter');
      await page.locator('.rv-filter').fill(''); await page.waitForFunction(() => document.querySelectorAll('.rv-item').length === 8);
      await page.getByRole('button', { name: 'Tree', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.rv-dir-btn').length === 4);
      // every kind of change says what it is; the per-file patches load independently of the rail.
      await fileSection(page, '.env').getByText('S=1', { exact: true }).waitFor();
      await fileSection(page, 'gone.txt').locator('.rv-row.rv-del').waitFor();
      await fileSection(page, 'src/util/helpers.js').locator('.rv-row.rv-add').last().waitFor();
      assert.match(await fileSection(page, '.env').innerText(), /S=1/);
      assert.match(await fileSection(page, 'bin.dat').innerText(), /Binary file/);
      assert.match(await fileSection(page, 'docs/new.md').innerText(), /from\s+docs\/old\.md[\s\S]*Renamed without changes/);
      assert.equal(await fileSection(page, 'gone.txt').locator('.rv-row.rv-del').count(), 1);
      assert.equal(await fileSection(page, 'src/util/helpers.js').locator('.rv-row.rv-add').count(), 2);
      // findings: the first is selected and pinned; next/previous walk them, revealing context no hunk shows
      assert.equal(await page.locator('.rv-findings-pos').innerText(), '1 of 5');
      await page.locator(`#rva-${run.id}-gate-r1`).waitFor();
      assert.equal(await fileSection(page, 'src/app.js').locator('.rv-row.is-anchor').count(), 2, 'the reviewed lines 12–13 (the new side) are marked, not the removed ones');
      assert.equal(await page.locator(`#rva-${run.id}-gate-r1`).count(), 1, 'one pin per finding');
      const pinned = page.locator(`#rva-${run.id}-gate-r1`).locator('xpath=ancestor::tr[1]');
      assert.ok(await pinned.evaluate((tr) => tr.classList.contains('rv-add')), 'the pin sits on the added line'); assert.match(await pinned.innerText(), /line12 = "changed"/);
      const next = page.getByRole('button', { name: 'Next finding (])' }); const prev = page.getByRole('button', { name: 'Previous finding ([)' });
      await next.click();
      await page.locator(`#rva-${run.id}-gate-r2`).waitFor();
      assert.equal(await page.locator('.rv-findings-pos').innerText(), '2 of 5');
      assert.ok((await fileSection(page, 'src/app.js').locator('.rv-expanded').allInnerTexts()).some((t) => /line40 = 40/.test(t)), 'line 40 was revealed from the Git commit');
      assert.ok(await card(page, 'r2').evaluate((el) => el.classList.contains('is-selected')));
      await next.click(); await page.locator(`#rva-${run.id}-gate-r3.is-on`).waitFor();
      assert.equal(await page.locator('.rv-file.is-current').getAttribute('data-path'), 'src/util/helpers.js');
      await next.click(); await page.locator('.rv-notice').waitFor();
      assert.match(await page.locator('.rv-notice').innerText(), /nope\.js is not among the changed files of this Git change/);
      await next.click(); await page.locator('.rv-notice', { hasText: 'no file location' }).waitFor();
      await prev.click(); await page.locator('.rv-notice', { hasText: 'nope.js' }).waitFor();
      // severity and status filters
      await page.locator('.rv-sev-filter .chip', { hasText: 'nit' }).click();
      await card(page, 'r4').waitFor({ state: 'detached' }); assert.equal(await card(page, 'r5').count(), 0); assert.equal(await page.locator('.rv-findings-pos').innerText(), '3 of 5');
      await page.locator('.rv-sev-filter .chip', { hasText: 'nit' }).click(); await card(page, 'r4').waitFor();
      await card(page, 'r1').getByRole('button', { name: 'Drop', exact: true }).click();
      await card(page, 'r1').getByRole('button', { name: 'Keep', exact: true }).waitFor();
      await page.getByLabel('Status filter').selectOption('dropped');
      await page.waitForFunction(() => [...document.querySelectorAll('.gate-item')].map((e) => e.dataset.key).join() === 'r1');
      await page.getByLabel('Status filter').selectOption('all');
      await page.waitForFunction(() => document.querySelectorAll('.gate-item').length === 5);
      // split and whitespace
      await page.getByRole('button', { name: 'Split', exact: true }).click(); await page.locator('.rv-split').first().waitFor();
      assert.ok(await fileSection(page, 'src/app.js').locator('.rv-code.rv-left.rv-del').count() >= 2);
      assert.ok(await fileSection(page, 'src/app.js').locator('.rv-split .rv-pin').count() >= 2, 'the pins sit on the split rows too');
      await page.getByRole('button', { name: 'Unified', exact: true }).click(); await page.locator('.rv-unified').first().waitFor();
      assert.equal(await fileSection(page, 'src/app.js').locator('.rv-row.is-ws').count(), 4, 'two whitespace-only pairs (lines 3 and 13)');
      await page.getByLabel('Fold whitespace').check();
      await page.waitForFunction(() => document.querySelectorAll('.rv-row.is-folded').length === 2);
      await page.getByLabel('Fold whitespace').uncheck();
      // expandable context between hunks
      await fileSection(page, 'src/app.js').getByRole('button', { name: /Expand 2 unchanged lines/ }).click();
      await page.waitForFunction(() => [...document.querySelectorAll('.rv-file[data-path="src/app.js"] .rv-expanded')].some((r) => /line7 = 7/.test(r.innerText)));
      // viewed marks and the identity's details
      await fileSection(page, 'src/app.js').locator('.rv-viewed input').check();
      await page.locator('.rv-viewed-count', { hasText: '1 of 8 viewed' }).waitFor(); assert.equal(await page.locator('.rv-item.is-viewed').count(), 1);
      await page.locator('.rv-ident summary').click();
      assert.match(await page.locator('.rv-ident dl').innerText(), /Checkout[\s\S]*Commit[\s\S]*Base commit[\s\S]*Diff base/);
      await page.locator('.rv-ident summary').click();
      // the draft reaches the hub and comes back after a reload
      await page.getByLabel('Summary', { exact: true }).fill('Owner summary');
      await card(page, 'r3').getByRole('button', { name: 'Edit', exact: true }).click();
      await card(page, 'r3').getByLabel('Title', { exact: true }).fill('Owner title for r3');
      await card(page, 'r3').getByRole('button', { name: 'Done editing' }).click();
      const stored = await waitDraft(H, run, (b) => b.data?.summary === 'Owner summary' && b.data.items?.find((it) => it.id === 'r3')?.title === 'Owner title for r3' && b.data.items?.find((it) => it.id === 'r1')?.dropped === true && !!b.data.viewed?.['src/app.js']);
      assert.ok(stored.rev >= 1);
      await page.locator('.rv-draft', { hasText: 'Draft saved' }).waitFor({ timeout: 10000 });
      // The draft and the file list are two reads. The list runs Git, so on a busy machine it comes well after the draft: here it always does.
      let release; const held = new Promise((r) => { release = r; });
      const fileList = (u) => /\/review-files$/.test(u.pathname);
      await page.route(fileList, async (route) => { await held; await route.continue(); });
      await page.reload(); await page.locator('.rv').waitFor();
      await page.waitForFunction(() => document.querySelector('textarea[aria-label="Summary"]')?.value === 'Owner summary', null, { timeout: 10000 });
      assert.match(await card(page, 'r3').innerText(), /Owner title for r3/); assert.match(await card(page, 'r1').innerText(), /Dropped/);
      assert.match(await page.locator('.rv').innerText(), /Loading the Git commit/);
      assert.doesNotMatch(await page.locator('.rv').innerText(), /of 0 viewed|No changed files|0 files/, 'an unread list is neither counted nor called empty');
      release();
      assert.equal(await page.locator('.rv-viewed-count').innerText(), '1 of 8 viewed'); // the count appears with the list
      await page.unroute(fileList);
      // keyboard: files, layout, the shortcut list, the filter, the grip
      await page.locator('.rv-files').click({ position: { x: 4, y: 4 } });
      const before = await page.locator('.rv-file.is-current').getAttribute('data-path').catch(() => null);
      await page.keyboard.press('k'); await page.waitForFunction((b) => document.querySelector('.rv-file.is-current')?.dataset.path !== b, before); // the last file was current: k steps back
      assert.equal(await page.evaluate(() => document.activeElement?.className), 'rv-fold', 'focus follows to the file');
      await page.keyboard.press('v'); await page.locator('.rv-viewed-count', { hasText: '2 of 8 viewed' }).waitFor(); // the current file, from its fold button
      const pos0 = await page.locator('.rv-findings-pos').innerText();
      await page.keyboard.press(']'); await page.waitForFunction((p) => document.querySelector('.rv-findings-pos')?.innerText !== p, pos0); // from inside the workspace, ] walks the findings
      assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('gate-item')), 'focus moves to the finding\'s card');
      await page.keyboard.press('u'); await page.locator('.rv-split').first().waitFor(); await page.keyboard.press('u'); await page.locator('.rv-unified').first().waitFor();
      await page.keyboard.press('?'); await page.locator('.rv-keys').waitFor({ state: 'visible' }); assert.match(await page.locator('.rv-keys').innerText(), /next \/ previous hunk/);
      await page.keyboard.press('/'); assert.ok(await page.evaluate(() => document.activeElement?.classList.contains('rv-filter')));
      await page.keyboard.press('Escape'); assert.ok(!(await page.evaluate(() => document.activeElement?.classList.contains('rv-filter'))));
      await page.locator('.rv-grip').focus(); const w0 = Number(await page.locator('.rv-grip').getAttribute('aria-valuenow'));
      await page.keyboard.press('ArrowRight'); await page.waitForFunction((w) => Number(document.querySelector('.rv-grip')?.getAttribute('aria-valuenow')) === w + 16, w0);
      await page.getByRole('button', { name: 'Hide files' }).click(); await page.locator('.rv-rail').waitFor({ state: 'detached' });
      await page.getByRole('button', { name: 'Show files' }).click(); await page.locator('.rv-rail').waitFor();
      // the live workspace is explicit, labelled, refreshed by hand; the reviewed revision does not move
      await page.getByRole('button', { name: 'Live workspace' }).click();
      await page.locator('.rv-ident-live summary').waitFor();
      assert.match(await page.locator('.rv-ident-live summary').innerText(), /Live workspace · ws · fixture\/run-\d+ · read .* · not the reviewed code/);
      fs.appendFileSync(path.join(repo, 'README.md'), 'live edit\n');
      await page.getByRole('button', { name: 'Refresh' }).click();
      await page.waitForFunction(() => /live edit/.test(document.querySelector('.rv-file[data-path="README.md"]')?.innerText || ''));
      await page.getByRole('button', { name: 'Reviewed revision' }).click(); await page.locator('.rv-ident:not(.rv-ident-live)').waitFor();
      assert.doesNotMatch(await fileSection(page, 'README.md').innerText(), /live edit/);
      // narrow: stacked, no horizontal scroll, no grip
      await page.setViewportSize({ width: 390, height: 900 });
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'no horizontal overflow at 390');
      assert.equal(await page.locator('.rv-grip').isVisible(), false);
      await page.setViewportSize({ width: 1500, height: 1000 });
      // the decision carries the draft, which stays on the hub as history
      await page.locator('[data-act=gate-pass]').click();
      await page.locator('.gate-items').waitFor({ state: 'detached' });
    });
    const after = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(after.step, 'implement'); assert.equal(after.artifacts.reviews.at(-1).value.summary, 'Owner summary'); assert.equal(after.artifacts.reviews.at(-1).edits.removed, 1);
    assert.ok((await draftOf(H, run)).body.rev >= 1, 'the draft is kept');
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('two tabs on one review: a stale save is a conflict to resolve, never an overwrite', { skip: skipNote, timeout: 120000 }, async () => {
  const H = await startHub();
  try {
    const { run } = await pausedReview(H, 'two');
    await withPage(H.base, `#/runs/${run.id}`, async (A, ctxA) => {
      await A.locator('.rv').waitFor();
      const B = await ctxA.browser().newPage({ viewport: { width: 1400, height: 900 } });
      const errorsB = []; B.on('pageerror', (e) => errorsB.push(e.message));
      try {
        await B.goto(`${H.base}/#/runs/${run.id}`); await B.locator('.rv').waitFor();
        await A.getByLabel('Summary', { exact: true }).fill('From A');
        await waitDraft(H, run, (b) => b.rev === 1 && b.data?.summary === 'From A');
        // B, still at revision 0, adds a finding of its own: its save is stale, so it is a conflict, and nothing can be decided meanwhile
        await B.getByRole('button', { name: 'Add an item' }).click();
        const added = B.locator('.gate-item').last(); await added.getByLabel('Title', { exact: true }).fill('B added this');
        await added.getByRole('button', { name: 'Done editing' }).click();
        await B.locator('.rv-conflict').waitFor({ timeout: 10000 });
        assert.match(await B.locator('.rv-conflict').innerText(), /edited elsewhere[\s\S]*revision 1/);
        assert.equal((await draftOf(H, run)).body.data.summary, 'From A', 'the stale save did not land');
        assert.equal(await B.locator('[data-act=gate-pass]').isDisabled(), true, 'no decision while the conflict stands');
        assert.equal((await H.api(`/api/runs/${run.id}`)).body.status, 'paused');
        await B.getByRole('button', { name: 'Use theirs' }).click();
        await B.waitForFunction(() => document.querySelector('textarea[aria-label="Summary"]')?.value === 'From A');
        assert.equal(await B.locator('.gate-item', { hasText: 'B added this' }).count(), 0, 'the item the stored draft never had is gone');
        assert.equal(await B.locator('.gate-item').count(), 5);
        // B now works on the stored copy and may save over it; A, behind again, gets the conflict in turn
        await B.getByLabel('Summary', { exact: true }).fill('From B');
        await waitDraft(H, run, (b) => b.rev === 2 && b.data?.summary === 'From B');
        await A.getByLabel('Note to the next role (optional)').fill('A note');
        await A.locator('.rv-conflict').waitFor({ timeout: 10000 });
        await A.getByRole('button', { name: 'Keep mine' }).click();
        const s = await waitDraft(H, run, (b) => b.rev === 3); assert.equal(s.data.summary, 'From A', 'Keep mine saved A\'s copy over B\'s'); assert.equal(s.data.note, 'A note');
        await B.getByLabel('Note to the next role (optional)').fill('B again');
        await B.locator('.rv-conflict').waitFor({ timeout: 10000 });
        await B.getByRole('button', { name: 'Use theirs' }).click();
        await B.waitForFunction(() => document.querySelector('textarea[aria-label="Summary"]')?.value === 'From A' && document.querySelector('textarea[aria-label="Note to the next role (optional)"]')?.value === 'A note');
        assert.equal(await B.locator('.rv-conflict').count(), 0);
        await B.getByLabel('Note to the next role (optional)').fill('B, second try');
        const s2 = await waitDraft(H, run, (b) => b.rev === 4); assert.equal(s2.data.summary, 'From A'); assert.equal(s2.data.note, 'B, second try');
      } finally { await B.close().catch(() => {}); }
      assert.deepEqual(errorsB, []);
    });
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('a hub restart does not erase what the owner typed; a new pause starts a fresh draft', { skip: skipNote, timeout: 120000 }, async () => {
  let H = await startHub();
  const home = H.tmp; const port = H.port;
  try {
    const { run, R, name } = await pausedReview(H, 'rs');
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('.rv').waitFor();
      await page.getByLabel('Note to the next role (optional)').fill('Keep this note');
      await waitDraft(H, run, (b) => b.data?.note === 'Keep this note');
      await H.stop();
      H = await startHub({ home, port });
      await sleep(2500); // the page's live stream reconnects on its own
      assert.equal(await page.getByLabel('Note to the next role (optional)').inputValue(), 'Keep this note', 'the edit survived the reconnect');
      await page.getByLabel('Note to the next role (optional)').fill('Keep this note, and more');
      await waitDraft(H, run, (b) => b.data?.note === 'Keep this note, and more');
      // returned to the reviewer: the next pause is another revision with its own, empty draft
      await page.locator('[data-act=gate-return]').click();
      await page.locator('.gate-items').waitFor({ state: 'detached' });
      await H.hook('codex', `${name}-r`, 'UserPromptSubmit', { prompt: 'again' }); await H.hook('codex', `${name}-r`, 'Stop', { last_assistant_message: block(review([item('r9', 'minor', 'src/app.js', [12])], { summary: 'Second review summary.' })) });
      await page.locator('.gate-items').waitFor({ timeout: 20000 });
      await page.waitForFunction(() => document.querySelector('textarea[aria-label="Summary"]')?.value === 'Second review summary.');
      assert.equal(await page.getByLabel('Note to the next role (optional)').inputValue(), '', 'a fresh draft for the new pause');
      assert.equal(await card(page, 'r9').count(), 1);
      await page.locator('.rv-draft', { hasText: 'Nothing changed yet' }).waitFor({ timeout: 10000 });
      // the first round's review, opened from the artifacts beside the new pause, is a workspace of its own
      await page.locator('#runtab-flow').click();
      await page.getByRole('button', { name: 'round 1' }).click();
      await page.locator('.rv[data-ws="open"]').waitFor();
      assert.equal(await page.locator('.rv[data-ws="gate"]').count(), 1);
      await page.locator('.rv[data-ws="open"] .rv-file[data-path="src/app.js"] .rv-viewed input').check();
      await page.locator('.rv[data-ws="open"] .rv-viewed-count', { hasText: '1 of 8 viewed' }).waitFor();
      assert.equal(await page.locator('.rv[data-ws="gate"] .rv-viewed-count').innerText(), '0 of 8 viewed', 'the pause\'s own workspace is untouched');
      await page.locator('.rv[data-ws="open"]').getByRole('button', { name: 'Live workspace' }).click();
      await page.locator('.rv[data-ws="open"] .rv-ident-live').waitFor();
      assert.equal(await page.locator('.rv[data-ws="gate"]').getByRole('button', { name: 'Reviewed revision' }).getAttribute('aria-pressed'), 'true');
      assert.equal(await page.locator('.rv-draft').count(), 1, 'the opened review has no draft status: nothing to decide there');
    });
  } finally { await H.stop(); rmrf(home); }
});

test('a finished review reopens read-only on its Git commit after later commits and the folder\'s removal; a review without a Git commit says historical source unavailable', { skip: skipNote, timeout: 150000 }, async () => {
  const H = await startHub();
  try {
    const { run, repo } = await pausedReview(H, 'fin', { humanReview: 'all', items: [item('r1', 'major', 'src/app.js', [12])] });
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'approve', since: run.gate.since })).status, 200);
    await H.until((s) => runOf(s, run.id)?.status === 'done');
    // the code moves on, then the folder is gone
    write(repo, 'src/app.js', 'rewritten after the review\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'later');
    // a legacy-style review: a flow whose review step declares no evidence records no Git commit
    const flow = { id: 'no-evidence-review', name: 'No evidence', roles: { implementer: { label: 'Implementer' }, reviewer: { label: 'Reviewer' } }, params: {}, checks: { schema: { type: 'schema', schema: 'review.v1', strict: false } },
      steps: [{ id: 'work', role: 'implementer', prompt: 'work', next: 'review' }, { id: 'review', role: 'reviewer', prompt: 'review', checks: ['schema'], route: { field: { path: 'verdict', map: { approve: 'done', changes_requested: 'work' } }, default: 'work' }, maxVisits: 2, onExhausted: 'done' }, { id: 'done', role: 'implementer', terminal: true }] };
    assert.equal((await H.api(`/api/flows/${flow.id}`, flow, 'PUT')).status, 200);
    const legacyRepo = makeRepo(path.join(H.tmp, 'legacy'));
    await H.hook('claude', 'lg-i', 'SessionStart', { cwd: legacyRepo }); await H.hook('codex', 'lg-r', 'SessionStart');
    const run2 = (await H.api('/api/runs', { flowId: flow.id, bindings: { implementer: 'claude:lg-i', reviewer: 'codex:lg-r' } })).body;
    await H.hook('claude', 'lg-i', 'UserPromptSubmit', { prompt: 'go', cwd: legacyRepo }); write(legacyRepo, 'x.txt', 'x\n'); git(legacyRepo, 'add', 'x.txt'); git(legacyRepo, 'commit', '-qm', 'Implement legacy fixture'); await H.hook('claude', 'lg-i', 'Stop', { last_assistant_message: 'done', cwd: legacyRepo });
    await H.until((s) => runOf(s, run2.id)?.step === 'review' && pendingCount(s, 'codex:lg-r') > 0);
    await H.hook('codex', 'lg-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'lg-r', 'Stop', { last_assistant_message: block(review([item('q1', 'minor', 'x.txt', [1])], { verdict: 'approve' })) });
    await H.until((s) => runOf(s, run2.id)?.status === 'done');
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('#runtab-flow').click();
      await page.getByRole('button', { name: 'Open review', exact: true }).click();
      const open = page.locator('.rv-open'); await open.waitFor();
      assert.ok(await page.locator('.rv.is-readonly').count());
      assert.match(await open.locator('.sec-meta').innerText(), /reviewed revision [a-z0-9]+\/[a-z0-9]+/);
      await fileSection(page, 'src/app.js').locator('.rv-row').first().waitFor();
      assert.match(await fileSection(page, 'src/app.js').innerText(), /line12 = "changed"/); assert.doesNotMatch(await fileSection(page, 'src/app.js').innerText(), /rewritten after/);
      await open.getByRole('button', { name: 'Inspect' }).click(); await page.locator(`#rva-${run.id}-open-r1.is-on`).waitFor();
      assert.equal(await open.locator('.gate-item button', { hasText: /^(Drop|Edit)$/ }).count(), 0, 'read-only: no decisions');
      // viewed marks persist under the review's own key, the one made while the first save was still in flight included (Close flushes it)
      let holdFirst = true; let heldHit = false; let release; const held = new Promise((r) => { release = r; });
      const draftPut = (u) => /\/review-draft$/.test(u.pathname);
      await page.route(draftPut, async (route) => { if (route.request().method() === 'PUT' && holdFirst) { holdFirst = false; heldHit = true; await held; } await route.continue(); });
      await fileSection(page, 'src/app.js').locator('.rv-viewed input').check();
      for (let i = 0; i < 100 && !heldHit; i += 1) await sleep(50); assert.ok(heldHit, 'the first save went out');
      await fileSection(page, 'docs/new.md').locator('.rv-viewed input').check();
      await open.getByRole('button', { name: 'Close', exact: true }).click(); await page.locator('.rv-open').waitFor({ state: 'detached' });
      release();
      const reviewKey = `review:${(await H.api(`/api/runs/${run.id}`)).body.artifacts.reviews.at(-1).revisionId}`;
      let storedViewed; for (let i = 0; i < 100; i += 1) { storedViewed = (await H.api(`/api/runs/${run.id}/review-draft?key=${encodeURIComponent(reviewKey)}`)).body.data?.viewed; if (storedViewed?.['src/app.js'] && storedViewed?.['docs/new.md']) break; await sleep(100); }
      assert.deepEqual(Object.keys(storedViewed || {}).sort(), ['docs/new.md', 'src/app.js'], 'both marks reached the hub');
      await page.unroute(draftPut);
      await page.getByRole('button', { name: 'Open review', exact: true }).click(); await open.waitFor();
      await open.locator('.rv-viewed-count', { hasText: '2 of 8 viewed' }).waitFor();
      fs.rmSync(repo, { recursive: true, force: true });
      await page.getByRole('button', { name: 'Live workspace' }).click();
      await page.locator('.rv .err-text').waitFor();
      assert.match(await page.locator('.rv .err-text').innerText(), /gone|not a directory/);
      await open.getByRole('button', { name: 'Close', exact: true }).click(); await page.locator('.rv-open').waitFor({ state: 'detached' });
    });
    await withPage(H.base, `#/runs/${run2.id}`, async (page) => {
      await page.locator('#runtab-flow').click();
      await page.getByRole('button', { name: 'Open review (historical source unavailable)' }).click();
      await page.locator('.rv-open').waitFor();
      assert.match(await page.locator('.rv-nosnap').innerText(), /Historical source unavailable/);
      assert.equal(await page.getByRole('button', { name: 'Reviewed revision' }).isDisabled(), true);
      assert.equal(await page.locator('.rv-ident-live').count(), 0, 'no automatic fallback to current files');
      await page.getByRole('button', { name: 'Live workspace' }).click();
      await page.locator('.rv-ident-live summary').waitFor();
      assert.match(await page.locator('.rv-ident-live summary').innerText(), /Live workspace · legacy/);
    });
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('a large change: sections past the first ten start folded, patches load as they come into view, a long patch is read by page', { skip: skipNote, timeout: 150000 }, async () => {
  const H = await startHub();
  try {
    const repo = makeRepo(path.join(H.tmp, 'big'));
    for (let i = 0; i < 60; i += 1) write(repo, `pkg${i % 6}/f${String(i).padStart(2, '0')}.js`, `export const v${i} = ${i};\n`);
    write(repo, 'long.js', Array.from({ length: 1200 }, (_, i) => `const n${i} = ${i};`).join('\n') + '\n');
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
    await H.hook('claude', 'bg-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'bg-r', 'SessionStart');
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:bg-i', reviewer: 'codex:bg-r' }, params: { task: 'T', maxRounds: 2, humanReview: 'all' } })).body;
    await H.hook('claude', 'bg-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo });
    for (let i = 0; i < 60; i += 1) write(repo, `pkg${i % 6}/f${String(i).padStart(2, '0')}.js`, `export const v${i} = ${i + 1};\n`);
    write(repo, 'long.js', Array.from({ length: 1200 }, (_, i) => `const n${i} = ${i + 1};`).join('\n') + '\n');
    git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'Implement large fixture');
    await H.hook('claude', 'bg-i', 'Stop', { last_assistant_message: 'Implemented', cwd: repo });
    await H.until((s) => runOf(s, run.id)?.step === 'review' && pendingCount(s, 'codex:bg-r') > 0, 30000);
    await H.hook('codex', 'bg-r', 'UserPromptSubmit', { prompt: 'review' }); await H.hook('codex', 'bg-r', 'Stop', { last_assistant_message: block(review([item('r1', 'major', 'long.js', [1150])])) });
    await H.until((s) => runOf(s, run.id)?.status === 'paused', 30000);
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('.rv').waitFor(); await page.locator('.rv-item').first().waitFor();
      assert.equal(await page.locator('.rv-item').count(), 61); assert.equal(await page.locator('.rv-file').count(), 61);
      assert.ok(await page.locator('.rv-file.is-folded').count() >= 50, 'files past the first ten start folded');
      assert.ok(await page.locator('.rv-file-body').count() <= 11);
      await page.getByRole('button', { name: 'Expand all' }).click();
      await page.waitForFunction(() => document.querySelectorAll('.rv-file.is-folded').length === 0);
      assert.ok(await page.locator('.rv-note', { hasText: 'loads as this file comes into view' }).count() > 0, 'patches below the fold are not fetched yet');
      await page.locator('.rv-files').evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForFunction(() => { const last = [...document.querySelectorAll('.rv-file')].at(-1); return last && last.querySelectorAll('.rv-row').length > 0; }, null, { timeout: 15000 });
      // the long file's patch comes by page
      await page.locator('.rv-filter').fill('long');
      await page.waitForFunction(() => document.querySelectorAll('.rv-file').length === 1);
      const long = fileSection(page, 'long.js'); await long.locator('.rv-more').waitFor();
      assert.match(await long.locator('.rv-more').innerText(), /800 of \d+ patch lines shown/);
      const rows0 = await long.locator('.rv-row').count();
      await long.getByRole('button', { name: /Load the next/ }).click();
      await page.waitForFunction((n) => document.querySelectorAll('.rv-file[data-path="long.js"] .rv-row').length > n, rows0);
      assert.match(await long.locator('.rv-more').innerText(), /1600 of \d+ patch lines shown/);
      await page.locator('.rv-filter').fill('');
      // the finding deep in the long file is reached through the pages
      await card(page, 'r1').getByRole('button', { name: 'Inspect' }).click();
      await page.locator(`#rva-${run.id}-gate-r1`).waitFor({ timeout: 20000 });
    });
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('a plan review has no code workspace but keeps its draft: two tabs still get a conflict to resolve', { skip: skipNote, timeout: 120000 }, async () => {
  const H = await startHub();
  try {
    const flow = { id: 'plan-only-review', name: 'Plan review', roles: { planner: { label: 'Planner' }, reviewer: { label: 'Reviewer' } }, params: {}, checks: { schema: { type: 'schema', schema: 'review.v1', strict: false } },
      steps: [{ id: 'plan', role: 'planner', prompt: 'plan', next: 'review' }, { id: 'review', role: 'reviewer', prompt: 'review', checks: ['schema'], gate: true, route: { field: { path: 'verdict', map: { approve: 'done', changes_requested: 'plan' } }, default: 'plan' }, maxVisits: 3, onExhausted: 'done' }, { id: 'done', role: 'planner', terminal: true }] };
    assert.equal((await H.api(`/api/flows/${flow.id}`, flow, 'PUT')).status, 200);
    await H.hook('claude', 'pl-p', 'SessionStart'); await H.hook('codex', 'pl-r', 'SessionStart');
    const run0 = (await H.api('/api/runs', { flowId: flow.id, bindings: { planner: 'claude:pl-p', reviewer: 'codex:pl-r' } })).body;
    await H.hook('claude', 'pl-p', 'UserPromptSubmit', { prompt: 'p' }); await H.hook('claude', 'pl-p', 'Stop', { last_assistant_message: 'a plan' });
    await H.until((s) => runOf(s, run0.id)?.step === 'review' && pendingCount(s, 'codex:pl-r') > 0);
    await H.hook('codex', 'pl-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'pl-r', 'Stop', { last_assistant_message: block({ ...review([{ ...item('p1', 'major', null, null), step: 's1' }]), subject: 'plan' }) });
    await H.until((s) => runOf(s, run0.id)?.status === 'paused');
    const run = (await H.api(`/api/runs/${run0.id}`)).body;
    await withPage(H.base, `#/runs/${run.id}`, async (A, ctxA) => {
      const none = A.locator('.rv.rv-none'); await none.waitFor();
      assert.match(await none.innerText(), /plan review, not a code review/); assert.equal(await A.locator('.rv-files').count(), 0);
      const B = await ctxA.browser().newPage({ viewport: { width: 1400, height: 900 } });
      try {
        await B.goto(`${H.base}/#/runs/${run.id}`); await B.locator('.rv.rv-none').waitFor();
        await A.getByLabel('Summary', { exact: true }).fill('A plan summary');
        await waitDraft(H, run, (b) => b.rev === 1);
        await B.getByLabel('Summary', { exact: true }).fill('B plan summary');
        await B.locator('.rv.rv-none .rv-conflict').waitFor({ timeout: 10000 });
        assert.equal(await B.locator('[data-act=gate-pass]').isDisabled(), true);
        await B.getByRole('button', { name: 'Use theirs' }).click();
        await B.waitForFunction(() => document.querySelector('textarea[aria-label="Summary"]')?.value === 'A plan summary');
        await B.locator('[data-act=gate-pass]').click();
        await B.locator('.gate-items').waitFor({ state: 'detached' });
      } finally { await B.close().catch(() => {}); }
    });
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.artifacts.reviews.at(-1).value.summary, 'A plan summary');
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('the decision waits for the stored draft: Pass is held while it loads, what another tab saved goes out, and a summary typed just before is flushed first', { skip: skipNote, timeout: 120000 }, async () => {
  const H = await startHub();
  try {
    const { run } = await pausedReview(H, 'slow');
    // another tab saved amendments earlier: r1 dropped, an owner summary
    const key = `gate:${run.gate.since}`;
    const data = { v: 1, summary: 'Saved elsewhere', note: '', items: run.gate.review.items.map((it) => ({ ...it, lines: Array.isArray(it.lines) ? it.lines.join('-') : '', dropped: it.id === 'r1' })), viewed: {}, selected: null, file: null, at: Date.now() };
    assert.equal((await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 0, data, client: 'other-tab' }, 'PUT')).status, 200);
    let release; const held = new Promise((r) => { release = r; });
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('.gate-items').waitFor();
      assert.equal(await page.locator('[data-act=gate-pass]').isDisabled(), true, 'no decision before the stored draft is here');
      assert.match(await page.locator('.rv-draft').innerText(), /Loading the saved draft/);
      assert.equal(await page.getByLabel('Summary', { exact: true }).inputValue(), 'Review summary here.', 'the reviewer\'s text until the stored copy arrives');
      release();
      await page.waitForFunction(() => document.querySelector('textarea[aria-label="Summary"]')?.value === 'Saved elsewhere');
      await page.waitForFunction(() => !document.querySelector('[data-act=gate-pass]')?.disabled);
      assert.match(await card(page, 'r1').innerText(), /Dropped/);
      // typed and decided at once: the pending save lands first, and the decision carries it
      await page.getByLabel('Summary', { exact: true }).fill('Typed just before deciding');
      await page.locator('[data-act=gate-pass]').click();
      await page.locator('.gate-items').waitFor({ state: 'detached' });
    }, { before: async (page) => { await page.route((u) => /\/review-draft\?/.test(u.href), async (route) => { if (route.request().method() === 'GET') await held; await route.continue(); }); } });
    const after = (await H.api(`/api/runs/${run.id}`)).body;
    const last = after.artifacts.reviews.at(-1);
    assert.equal(last.value.summary, 'Typed just before deciding'); assert.equal(last.edits.removed, 1, 'the amendment saved elsewhere (r1 dropped) went out with the decision');
    const stored = (await draftOf(H, run)).body; assert.equal(stored.data.summary, 'Typed just before deciding'); assert.ok(stored.rev >= 2, 'the typed summary was saved before the decision');
  } finally { await H.stop(); rmrf(H.tmp); }
});

test('a finished review opened beside a pause never borrows the pause\'s Git commit; the same Git commit in both workspaces keeps its own anchors', { skip: skipNote, timeout: 150000 }, async () => {
  const H = await startHub();
  try {
    // two review steps: the first declares no evidence (no Git commit), the second does
    const route = { field: { path: 'verdict', map: { approve: 'done', changes_requested: 'work2' } }, default: 'work2' };
    const flow = { id: 'two-reviews', name: 'Two reviews', git: { mode: 'implementation', role: 'implementer' }, roles: { implementer: { label: 'Implementer' }, reviewer: { label: 'Reviewer' } }, params: { branch: { type: 'text' }, base: { type: 'text' } }, checks: { schema: { type: 'schema', schema: 'review.v1', strict: false } },
      steps: [{ id: 'work', role: 'implementer', prompt: 'work', next: 'review1' }, { id: 'review1', role: 'reviewer', prompt: 'review', checks: ['schema'], gate: true, route },
        { id: 'work2', role: 'implementer', git: 'commit', prompt: 'work again', next: 'review2' }, { id: 'review2', role: 'reviewer', prompt: 'review', checks: ['schema'], gate: true, git: 'review', route, maxVisits: 3, onExhausted: 'done' },
        { id: 'done', role: 'implementer', terminal: true }] };
    assert.equal((await H.api(`/api/flows/${flow.id}`, flow, 'PUT')).status, 200);
    const repo = makeRepo(path.join(H.tmp, 'two')); write(repo, 'a.js', 'const a = 1;\nconst b = 2;\n'); git(repo, 'add', '-A'); git(repo, 'commit', '-qm', 'base');
    await H.hook('claude', 'tr-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'tr-r', 'SessionStart');
    const run0 = (await H.api('/api/runs', { flowId: flow.id, bindings: { implementer: 'claude:tr-i', reviewer: 'codex:tr-r' } })).body;
    await H.hook('claude', 'tr-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); write(repo, 'a.js', 'const a = 10;\nconst b = 2;\n'); git(repo, 'add', 'a.js'); git(repo, 'commit', '-qm', 'Implement first change'); await H.hook('claude', 'tr-i', 'Stop', { last_assistant_message: 'first', cwd: repo });
    await H.until((s) => runOf(s, run0.id)?.step === 'review1' && pendingCount(s, 'codex:tr-r') > 0, 20000);
    await H.hook('codex', 'tr-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'tr-r', 'Stop', { last_assistant_message: block(review([item('f1', 'major', 'a.js', [1])])) });
    await H.until((s) => runOf(s, run0.id)?.status === 'paused', 20000);
    let run = (await H.api(`/api/runs/${run0.id}`)).body;
    assert.ok(!run.gate?.git?.commit, 'the first review step declares no evidence: no Git commit');
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'pass', since: run.gate.since })).status, 200);
    await H.until((s) => runOf(s, run0.id)?.step === 'work2', 20000);
    await H.hook('claude', 'tr-i', 'UserPromptSubmit', { prompt: 'again', cwd: repo }); write(repo, 'a.js', 'const a = 10;\nconst b = 20;\n'); git(repo, 'add', 'a.js'); git(repo, 'commit', '-qm', 'Implement two changes'); await H.hook('claude', 'tr-i', 'Stop', { last_assistant_message: 'second', cwd: repo });
    await H.until((s) => runOf(s, run0.id)?.step === 'review2' && pendingCount(s, 'codex:tr-r') > 0, 20000);
    await H.hook('codex', 'tr-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'tr-r', 'Stop', { last_assistant_message: block(review([item('g1', 'minor', 'a.js', [2])])) });
    await H.until((s) => runOf(s, run0.id)?.status === 'paused' && runOf(s, run0.id)?.step === 'review2', 20000);
    run = (await H.api(`/api/runs/${run0.id}`)).body;
    assert.match(run.gate?.git?.commit || '', /^[0-9a-f]{40}$/, 'the second review step has a Git commit');
    assert.ok(run.gate.executionId, 'the handoff belongs to an execution');
    const sid = `${run.id}/${run.gate.executionId}`;
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      const gate = page.locator('.rv[data-ws="gate"]'); await gate.waitFor();
      assert.equal(await gate.getByRole('button', { name: 'Reviewed revision' }).getAttribute('aria-pressed'), 'true');
      await page.locator('#runtab-flow').click();
      // round 1 had no Git commit: opened beside the pause it shows the live folder, never the pause's Git commit
      await page.getByRole('button', { name: 'round 1 (source unavailable)' }).click();
      const open = page.locator('.rv[data-ws="open"]'); await open.waitFor();
      assert.match(await page.locator('.rv-open .sec-meta').innerText(), /historical source unavailable/);
      assert.equal(await open.getByRole('button', { name: 'Reviewed revision' }).isDisabled(), true);
      assert.match(await open.locator('.rv-nosnap').innerText(), /Historical source unavailable/);
      assert.equal(await open.locator('.rv-ident-live').count(), 0, 'no implicit live fallback');
      assert.equal(await open.locator('.rv-ident:not(.rv-ident-live)').count(), 0, 'no reviewed revision borrowed from the pause');
      assert.equal(await gate.getByRole('button', { name: 'Reviewed revision' }).getAttribute('aria-pressed'), 'true', 'the pause keeps its Git commit');
      // the current review, opened from Artifacts, shows the pause's Git commit too: each workspace renders its own pins
      await page.getByRole('button', { name: 'Open review', exact: true }).click();
      await page.locator('.rv-open .sec-meta', { hasText: sid }).waitFor();
      await page.locator('.rv-open').getByRole('button', { name: 'Inspect' }).click();
      await page.locator(`#rva-${run.id}-open-g1.is-on`).waitFor();
      await card(page, 'g1').getByRole('button', { name: 'Inspect' }).click();
      await page.locator(`#rva-${run.id}-gate-g1.is-on`).waitFor();
      assert.equal(await page.locator(`#rva-${run.id}-open-g1`).count(), 1); assert.equal(await page.locator(`#rva-${run.id}-gate-g1`).count(), 1);
      assert.equal(await page.locator('[id^="rva-"]').count(), 2, 'one pin per workspace, no duplicate ids');
      assert.equal(await page.evaluate(() => new Set([...document.querySelectorAll('[id]')].map((e) => e.id)).size === document.querySelectorAll('[id]').length), true, 'every id on the page is unique');
    });
  } finally { await H.stop(); rmrf(H.tmp); }
});
