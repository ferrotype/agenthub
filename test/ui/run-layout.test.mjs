import { startCodeHub as startHub } from '../code-fixture.mjs';
// Browser regression for the compact run layout, driven with playwright-core against the mock API
// (its own port, --still) and against real hubs (isolated homes, a deterministic test LLM).
// Skipped (not failed) when playwright-core or its cached Chromium is unavailable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort, sleep, } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const available = !!(chromium && fs.existsSync(chromium.executablePath()));
const skipNote = available ? false : 'playwright-core or its Chromium build is not available';

let mock, mockBase, browser;
const errors = [];

before(async () => {
  if (!available) return;
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: ['ignore', 'pipe', 'pipe'] });
  mockBase = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${mockBase}/healthz`)).ok) break; } catch { /* not yet */ } await sleep(100); }
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await Promise.race([browser?.close(), sleep(5000)]).catch(() => {});
  mock?.kill('SIGKILL');
});

async function withPage(base, route, fn, { width = 1440, height = 900, colorScheme = 'dark', hasTouch = false } = {}) {
  errors.length = 0;
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme, hasTouch });
  const page = await ctx.newPage();
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  await page.goto(`${base}/${route}`);
  await page.waitForSelector('main#view');
  try { await fn(page); } finally { await ctx.close().catch(() => {}); }
  assert.deepEqual(errors, [], 'no console/page errors');
}

const mockRun = async (id) => (await fetch(`${mockBase}/api/runs/${id}`)).json();
const overflowX = (page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
/** Text of the run page above its tab list (header, strip, alerts, task line). */
const aboveTabs = (page) => page.evaluate(() => {
  const d = document.querySelector('.run-detail'); const out = [];
  for (const el of d.children) { if (el.classList.contains('run-tabs')) break; out.push(el.innerText); }
  return out.join('\n');
});
/** Go to a run and wait until its page (not the previous run's) is shown. */
async function openRun(page, id) {
  await page.goto(`${mockBase}/#/runs/${id}`);
  await page.locator('.run-detail .detail-id .mono', { hasText: new RegExp(`^${id}$`) }).waitFor();
}
const selectedTab = (page) => page.locator('.run-tabs [role=tab][aria-selected=true]').getAttribute('data-v');

test('global run action replaces duplicate flow/run headers and preserves the selected flow', { skip: skipNote }, async () => withPage(mockBase, '#/flows/implement-review', async (page) => {
  await page.locator('.flow-detail .detail-title').waitFor();
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.locator('[data-act=open-start-run]').count(), 1);
    assert.equal(await page.locator('#view .view-head').count(), 0);
    const start = page.getByRole('button', { name: 'Start this flow', exact: true }); // on the Flows page the action names what it starts
    assert.equal(await start.getAttribute('data-flow'), 'implement-review');
    const box = await start.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width, `run action stays in view at ${width}px`);
    assert.ok(await overflowX(page) <= 1);
  }
  await page.getByRole('button', { name: 'Start this flow', exact: true }).click();
  await page.locator('.flowpick.is-solo').waitFor();
  assert.match(await page.locator('.flowpick.is-solo').innerText(), /Implement.*review/);
  await page.keyboard.press('Escape');
  await openRun(page, 'r2');
  assert.equal(await page.locator('[data-act=open-start-run]').count(), 1);
  assert.equal(await page.locator('[data-act=open-start-run]').getAttribute('aria-label'), 'Start a run');
  assert.equal(await page.locator('#view .view-head').count(), 0);
  await page.locator('#runs-list-toggle').click();
  await page.locator('#runs-list:not([hidden])').waitFor();
  await page.goto(`${mockBase}/#/overview`);
  await page.locator('.topbar [data-act=open-start-run]').waitFor();
}));

test('run tabs apply rapid keyboard sequences before DOM focus catches up', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  await page.locator('#runtab-messages').click();
  await page.waitForFunction(() => document.querySelector('#runtab-messages')?.getAttribute('aria-selected') === 'true');
  for (const [keys, expected] of [
    [['Home', 'ArrowRight'], 'messages'],
    [['End', 'ArrowRight'], 'flow'],
    [['Home', 'ArrowRight', 'ArrowRight', 'ArrowLeft'], 'messages'],
  ]) {
    await page.locator('.run-tabs [aria-selected=true]').focus();
    // Hold rendering so real key events exercise selection while focus is stale.
    await page.evaluate(() => {
      window.tabFrames = []; window.tabRAF = window.requestAnimationFrame;
      window.requestAnimationFrame = callback => window.tabFrames.push(callback);
    });
    for (const key of keys) await page.keyboard.press(key);
    await page.waitForFunction(() => window.tabFrames.length > 0);
    await page.evaluate(() => new Promise(resolve => {
      window.requestAnimationFrame = window.tabRAF;
      for (const callback of window.tabFrames) requestAnimationFrame(callback);
      requestAnimationFrame(() => requestAnimationFrame(resolve));
      delete window.tabFrames; delete window.tabRAF;
    }));
    assert.equal(await selectedTab(page), expected, keys.join(' → '));
    const focus = await page.locator(`#runtab-${expected}`).evaluate(el => ({
      active: document.activeElement === el, keyboard: el.matches(':focus-visible'),
      width: getComputedStyle(el).outlineWidth, offset: getComputedStyle(el).outlineOffset,
    }));
    assert.deepEqual(focus, { active: true, keyboard: true, width: '2px', offset: '-3px' });
  }
}));

test('navigation: badges fit 1, 12 and 99+ in both rail modes; all eight tabs keep an unclipped keyboard ring', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  await page.locator('.run-detail .detail-title').waitFor();
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 900 });
    // Let the media-query change handler close the narrow overlay before choosing a rail mode.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const collapsed of [false, true]) {
      await page.evaluate(async (mini) => { const { st, invalidate } = await import('/ui/lib/store.js'); st.ui.rail.collapsed = mini; st.ui.rail.peek = !mini; invalidate(); }, collapsed);
      await page.waitForFunction((mini) => document.querySelector('.app').classList.contains('rail-mini') === mini, collapsed);
      for (const count of [1, 12, 120]) {
        await page.evaluate(async (n) => { const { st, invalidate } = await import('/ui/lib/store.js'); st.unread = { fixture: n }; invalidate(); }, count);
        const nav = page.locator('.nav-item[href="#/conversations"]');
        await page.waitForFunction((text) => document.querySelector('.nav-badge-unread')?.textContent === text, count > 99 ? '99+' : String(count));
        await nav.focus(); await page.keyboard.press('Shift');
        const fit = await nav.evaluate((el) => {
          const badge = el.querySelector('.nav-badge'), kbd = el.querySelector('.nav-kbd');
          const b = badge.getBoundingClientRect(), n = el.getBoundingClientRect(), k = kbd.getBoundingClientRect();
          const range = document.createRange(); range.selectNodeContents(badge); const text = range.getBoundingClientRect();
          return { textFits: text.left >= b.left && text.right <= b.right && text.top >= b.top && text.bottom <= b.bottom,
            contained: b.left >= n.left && b.right <= n.right, noOverlap: !k.width || k.right <= b.left,
            hintAbsolute: getComputedStyle(kbd).position === 'absolute' };
        });
        assert.deepEqual(fit, { textFits: true, contained: true, noOverlap: true, hintAbsolute: true }, `${width}px, mini=${collapsed}, badge=${count}`);
      }
      // The phone's expanded rail is an overlay; close it before exercising the run behind it.
      if (width === 390 && !collapsed) continue;
      assert.equal(await page.locator('.run-tabs [role=tab] > svg').count(), 8);
      await page.locator('#runtab-messages').focus(); await page.keyboard.press('Home');
      // Wait for each render to inspect its focus ring; rapid key sequences are covered below.
      await page.waitForFunction(() => document.activeElement?.id === 'runtab-flow' && document.activeElement.getAttribute('aria-selected') === 'true');
      for (const id of ['messages', 'task', 'checks', 'history', 'usage', 'params', 'roles', 'flow']) {
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction((v) => document.activeElement?.id === `runtab-${v}` && document.activeElement.getAttribute('aria-selected') === 'true', id);
        const ring = await page.locator(`#runtab-${id}`).evaluate((el) => {
          const s = getComputedStyle(el), b = el.getBoundingClientRect(), clip = el.parentElement.getBoundingClientRect();
          return { keyboard: el.matches(':focus-visible'), width: s.outlineWidth, offset: s.outlineOffset,
            contained: b.left >= clip.left - 1 && b.right <= clip.right + 1 && b.top >= clip.top - 1 && b.bottom <= clip.bottom + 1 };
        });
        assert.deepEqual(ring, { keyboard: true, width: '2px', offset: '-3px', contained: true }, `${width}px ${id}`);
      }
      assert.ok(await overflowX(page) <= 1, `no page overflow at ${width}px`);
    }
  }
}));

test('Messages: flow provenance, final replies outside folded tools, compact summary states and exact originals', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  await page.locator('.archlist').waitFor();
  const originals = await page.evaluate(async () => {
    const { st, invalidate, runById } = await import('/ui/lib/store.js');
    const run = runById('r1'), sid = run.bindings.implementer, from = run.bindings.reviewer;
    const base = { sessionId: sid, role: 'implementer', ts: Date.now(), source: 'hook' };
    const handoff = 'Flow handoff original. ' + 'Preserve the detailed handoff. '.repeat(60);
    const completion = 'Completion instruction\n\nReady for handoff.\n\nArchive retained.';
    const items = [
      { ...base, id: 90001, kind: 'user', text: '[agent-hub] is a prefix I am quoting.' },
      { ...base, id: 90005, kind: 'user', text: 'Reply READY', meta: { launchPrompt: true, runId: 'r1', role: 'implementer' } },
      { ...base, id: 90002, kind: 'partner', source: 'hub', text: 'Flow kickoff original', meta: { runId: 'r1', type: 'step', step: 'implement' } },
      { ...base, id: 90003, kind: 'partner', source: 'hub', text: handoff, meta: { runId: 'r1', type: 'step', step: 'fix', from }, deliveredAt: Date.now(), transport: 'outbox-at-stop' },
      { ...base, id: 90004, kind: 'hub', source: 'hub', text: 'Manual original', meta: { runId: 'r1', type: 'manual' }, transport: 'cancelled' },
      ...Array.from({ length: 60 }, (_, i) => ({ ...base, id: 90100 + i, kind: 'tool', text: 'Bash: npm test', meta: { tool: 'Bash' } })),
      { ...base, id: 90200, kind: 'assistant', text: 'EXACT ORIGINAL ' + 'Full original content. '.repeat(60), summary: { status: 'done', text: 'Concise final reply summary.', model: 'test/provenance' } },
      { ...base, id: 90201, kind: 'partner', source: 'hub', text: completion, meta: { runId: 'r1', type: 'final', step: 'finish' }, transport: 'superseded' },
      ...['pending', 'deferred', 'error', 'unavailable'].map((status, i) => ({ ...base, id: 90300 + i, kind: 'user', text: `Prompt ${status}`, summary: { status, error: 'Technical error detail belongs in help, never in a repeated paragraph.' } })),
    ];
    st.runArchive.r1.messages = { items, hasMore: false, loaded: true, total: items.length, sessions: {} };
    st.ui.conv.showTools = false; st.ui.conv.showEvents = false; invalidate();
    return { handoff, completion };
  });
  const item = (id) => page.locator(`#archive-messages-${id}`);
  await item(90001).waitFor();
  assert.equal(await item(90001).locator('.arch-kind').innerText(), 'Prompt');
  assert.doesNotMatch(await item(90001).innerText(), /Human prompt|Flow prompt|Startup prompt/);
  assert.equal(await item(90005).locator('.arch-kind').innerText(), 'Startup prompt');
  assert.match(await item(90002).innerText(), /Flow prompt[\s\S]*Implementer[\s\S]*Queued/);
  assert.match(await item(90003).innerText(), /Flow handoff[\s\S]*Reviewer → Implementer[\s\S]*Delivered/);
  assert.match(await item(90004).innerText(), /Coordinator message[\s\S]*Cancelled/);
  assert.match(await item(90201).innerText(), /Flow completion[\s\S]*Superseded/);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const [id, original] of [[90003, originals.handoff], [90201, originals.completion]]) {
      const card = item(id), body = card.locator('.hist-msg'), toggle = card.getByRole('button', { name: 'Show original', exact: true });
      assert.equal(await card.locator('.hubsum').count(), 0, 'flow originals are previewed without synthesizing a summary');
      assert.equal(await body.evaluate((el) => getComputedStyle(el).webkitLineClamp), '2');
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      await toggle.focus(); await page.keyboard.press('Enter');
      await card.locator('[data-act="arch-toggle"][aria-expanded="true"]').waitFor();
      assert.equal((await body.innerText()).trim(), original.trim(), 'keyboard expansion preserves the exact original');
      assert.equal(await body.evaluate((el) => el.scrollHeight <= el.clientHeight + 1), true, 'expanded original is not clamped');
      await page.keyboard.press('Enter');
      await card.locator('[data-act="arch-toggle"][aria-expanded="false"]').waitFor();
      assert.equal(await body.evaluate((el) => getComputedStyle(el).webkitLineClamp), '2');
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await page.locator('.archlist .tgroup').count(), 1);
  assert.match(await page.locator('.archlist .tgroup-btn').innerText(), /60 tool calls/);
  assert.equal(await page.locator('.archlist .tgroup .arch-assistant').count(), 0);
  assert.match(await item(90200).innerText(), /Final reply/);
  assert.doesNotMatch(await item(90200).innerText(), /Hub summary|AI summary|test\/provenance|Original message/);
  assert.equal(await item(90200).locator('.hubsum').evaluate((el) => getComputedStyle(el).borderLeftWidth), '0px');
  assert.equal(await item(90200).locator('.hist-msg').evaluate((el) => getComputedStyle(el).webkitLineClamp), '2');
  await page.getByRole('button', { name: 'Latest reply', exact: true }).click();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'archive-messages-90200');
  await item(90200).getByRole('button', { name: 'About message summary provenance' }).click();
  await item(90200).locator('#help-summary-90200').waitFor({ state: 'visible' });
  assert.match(await item(90200).innerText(), /Summary by the hub's model \(test\/provenance\)/);
  await item(90200).getByRole('button', { name: 'Show original', exact: true }).click();
  assert.equal((await item(90200).locator('.hist-msg').innerText()).trim(), ('EXACT ORIGINAL ' + 'Full original content. '.repeat(60)).trim());
  assert.doesNotMatch(await item(90302).innerText(), /Technical error detail/);
  await item(90302).getByRole('button', { name: 'About summary status' }).focus(); await page.keyboard.press('Enter');
  await item(90302).locator('#help-summary-90302').waitFor({ state: 'visible' });
  assert.match(await item(90302).innerText(), /Technical error detail/);
  assert.equal(await item(90302).getByRole('button', { name: 'Retry', exact: true }).count(), 1);
  assert.equal(await item(90301).getByRole('button', { name: 'Ask again', exact: true }).count(), 1);
  await item(90003).getByRole('button', { name: 'About message provenance' }).click();
  await item(90003).locator('#help-message-90003').waitFor({ state: 'visible' });
  assert.match(await item(90003).innerText(), /Source: hub.*Run: r1.*Type: step.*Transport: outbox-at-stop.*Delivered/);
  if (process.env.AGENTHUB_ARCHIVE_EVIDENCE) {
    await item(90200).getByRole('button', { name: 'About message summary provenance' }).click();
    await item(90200).locator('#help-summary-90200').waitFor({ state: 'hidden' });
    await item(90200).getByRole('button', { name: 'Hide original', exact: true }).click();
    await item(90200).locator('[data-act="arch-toggle"][aria-expanded="false"]').waitFor();
    await page.getByRole('button', { name: 'Latest reply', exact: true }).click();
    await page.screenshot({ path: path.join(process.env.AGENTHUB_ARCHIVE_EVIDENCE, 'messages.png') });
    await page.setViewportSize({ width: 390, height: 900 });
    await page.locator('#runtab-messages').focus(); await page.keyboard.press('ArrowRight');
    await page.waitForFunction(() => document.activeElement?.id === 'runtab-task');
    await page.screenshot({ path: path.join(process.env.AGENTHUB_ARCHIVE_EVIDENCE, 'narrow-task-focus.png') });
  }
}));

// ------------------------------------------------------------------ header and default visibility
test('run header: compact, the observed model and state of every role visible, no paths or diagnostics above the tabs', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  await page.locator('.run-detail .detail-title', { hasText: 'Per-key token-bucket rate limiting' }).waitFor();
  assert.match(await page.locator('.run-detail .detail-flow').innerText(), /^Implement → review loop$/, 'the flow name stays beside the title');
  assert.equal(await selectedTab(page), 'messages', 'Messages is the default tab');
  assert.deepEqual(await page.locator('.run-tabs [role=tab]').evaluateAll((l) => l.map((t) => [t.dataset.v, t.tabIndex])), [['flow', -1], ['messages', 0], ['task', -1], ['checks', -1], ['history', -1], ['usage', -1], ['params', -1], ['roles', -1]], 'eight tabs, roving tabindex');
  const strip = page.locator('.rstrip-item');
  assert.equal(await strip.count(), 2);
  const impl = await strip.filter({ hasText: 'Implementer' }).innerText();
  assert.match(impl, /Claude/); assert.match(impl, /claude-opus-5-5/); assert.match(impl, /waiting for partner/);
  const rev = await strip.filter({ hasText: 'Reviewer' }).innerText();
  assert.match(rev, /Codex/); assert.match(rev, /gpt-6\.1-sol/); assert.match(rev, /its turn/);
  const top = await aboveTabs(page);
  assert.doesNotMatch(top, /\/Users\/|pid \d|--resume|codex resume|\.log\b|Held between steps|Workspace/, 'no paths, process, resume or role diagnostics above the tabs');
  assert.equal(await page.locator('.run-detail .dg, .run-detail .strip, .run-detail .cast-list').count(), 0, 'no diagram or role cards on the default tab');
  // The task: the hub's AI summary, labelled, with a link to the whole prompt.
  const line = page.locator('.run-task');
  assert.match(await line.locator('.chip').innerText(), /^AI summary$/);
  assert.match(await line.innerText(), /Add per-API-key token-bucket rate limiting/);
  // A failed check is surfaced and leads to its details.
  await page.locator('.run-alerts .ralert', { hasText: 'Tests pass' }).getByRole('button', { name: 'Check details' }).click();
  await page.locator('#runtab-checks[aria-selected=true]').waitFor();
  await page.locator('.cres-detail', { hasText: 'refills after window' }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('cres-btn') && document.activeElement.getAttribute('aria-expanded')), 'true', 'focus lands on the expanded check');
  assert.match(await page.locator('#runtab-checks .count-hot').innerText(), /1/, 'the Checks tab flags the failed check');
}));

test('Checks tab: a result recorded with the old repository provenance shows only what it verified, where and how long', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r2', async (page) => {
  await page.locator('#runtab-checks').click();
  const round = page.locator('.checkround').last();
  await round.locator('.checkround-btn').click();
  await round.locator('.cres-pass .cres-btn', { hasText: 'Tests pass' }).click();
  const line = round.locator('.cres-ctx');
  await line.waitFor();
  assert.match(await line.innerText(), /^Ran in the working tree in ledger-api · \S/);
  assert.doesNotMatch(await round.innerText(), /a1b2c3d4|commit|changed file|changed while it ran/, 'stored provenance is ignored');
}));

test('tabs: Left/Right/Home/End with roving tabindex, aria-selected and the panel follow; links from the header select and focus a tab', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  await page.locator('#runtab-messages').focus();
  const step = async (key, want) => {
    await page.keyboard.press(key);
    await page.locator(`#runtab-${want}[aria-selected=true][tabindex="0"]`).waitFor();
    await page.waitForFunction((w) => document.activeElement?.id === `runtab-${w}`, want);
    assert.equal(await page.locator('#run-tabpanel').getAttribute('aria-labelledby'), `runtab-${want}`);
    assert.equal(await page.locator('.run-tabs [role=tab][tabindex="0"]').count(), 1);
  };
  await step('ArrowRight', 'task');
  await step('ArrowRight', 'checks');
  await step('ArrowRight', 'history');
  await step('End', 'roles');
  await step('ArrowRight', 'flow'); // wraps
  await step('ArrowLeft', 'roles');
  await step('Home', 'flow');
  await page.locator('.run-task').getByRole('button', { name: 'Read the task' }).click();
  await page.waitForFunction(() => document.activeElement?.id === 'runtab-task');
  assert.equal(await selectedTab(page), 'task');
}, { width: 1024 }));

// ------------------------------------------------------------------ roles tab
test('roles tab: full cards, launch details collapsed per role, opened by keyboard, kept across live updates and navigation; honest failed / missing roles', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  await page.locator('#runtab-roles').click();
  const card = (name) => page.locator('.cast-row', { hasText: name });
  await card('Reviewer').waitFor();
  assert.match(await page.locator('.run-roles').innerText(), /Held between steps/);
  for (const name of ['Implementer', 'Reviewer']) {
    assert.equal(await card(name).locator('.disc-btn').getAttribute('aria-expanded'), 'false', `${name}: details start collapsed`);
    assert.match(await card(name).locator('.cast-model').innerText(), name === 'Reviewer' ? /gpt-6\.1-sol/ : /claude-opus-5-5/);
  }
  assert.doesNotMatch(await page.locator('.run-roles').innerText(), /--resume|codex resume|\/Users\//, 'diagnostics are collapsed');
  // Keyboard: Enter opens one role's details only.
  await card('Reviewer').locator('.disc-btn').focus();
  await page.keyboard.press('Enter');
  const panelId = await card('Reviewer').locator('.disc-btn').getAttribute('aria-controls');
  await page.locator(`#${panelId}:not([hidden])`).waitFor();
  assert.match(await page.locator(`#${panelId}`).innerText(), /codex resume 019a3f2e/, 'a terminal conversation names the command that continues it');
  assert.equal(await card('Implementer').locator('.disc-btn').getAttribute('aria-expanded'), 'false', 'per role, not one global toggle');
  await page.keyboard.press(' ');
  await page.locator(`#${panelId}[hidden]`).waitFor({ state: 'attached' });
  await page.keyboard.press(' ');
  await page.locator(`#${panelId}:not([hidden])`).waitFor();
  // A live run update (SSE) re-renders the run: the open details stay open.
  const before = (await mockRun('r1')).history.length;
  await fetch(`${mockBase}/api/runs/r1/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'implementer', text: 'live update' }) });
  await page.locator('#runtab-history .count', { hasText: String(before + 1) }).waitFor();
  assert.equal(await card('Reviewer').locator('.disc-btn').getAttribute('aria-expanded'), 'true', 'kept across a live update');
  // Navigation away and back keeps it too.
  await openRun(page, 'r2');
  await openRun(page, 'r1'); await card('Reviewer').waitFor();
  assert.equal(await card('Reviewer').locator('.disc-btn').getAttribute('aria-expanded'), 'true', 'kept across navigation');
  // r3: a role that could not start shows its error without opening anything; a long model and paths never overflow.
  await openRun(page, 'r3'); await card('Builder').waitFor();
  assert.match(await card('Builder').innerText(), /failed[\s\S]*command not found/);
  assert.match(await card('Builder').locator('.cast-model').innerText(), /gpt-6\.1-sol-extended-context-preview-2026-10[\s\S]*requested/);
  await page.locator('.banner').getByRole('button', { name: 'Builder launch details' }).click();
  await page.waitForFunction(() => document.activeElement?.classList.contains('disc-btn') && document.activeElement.getAttribute('aria-expanded') === 'true');
  assert.match(await card('Builder').locator('.launch-info').innerText(), /run-r3-builder-with-a-long-log-file-name\.log/);
  assert.equal(await overflowX(page), 0);
  // r4: the reviewer's session is gone: an honest state, no link to it.
  await openRun(page, 'r4'); await page.locator('.rstrip-item', { hasText: 'Reviewer' }).waitFor();
  const missing = page.locator('.rstrip-item', { hasText: 'Reviewer' });
  assert.match(await missing.innerText(), /session missing/);
  assert.match(await missing.innerText(), /unknown/, 'no model claimed for a missing session');
  assert.equal(await missing.locator('a').count(), 0);
}));

test('a desktop role waiting for Send: the Open action and its state show above the tabs', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const free = st.sessions.filter((x) => x.status !== 'ended' && !x.run).map((x) => x.id);
  const run = await (await fetch(`${mockBase}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flowId: 'relay', bindings: { left: free[0] }, launch: { right: { provider: 'claude-desktop', cwd: '/Users/dev/git/ledger-api' } } }) })).json();
  await openRun(page, run.id);
  const alert = page.locator('.run-alerts .ralert', { hasText: 'Right' });
  await alert.getByRole('link', { name: 'Open in Claude desktop' }).waitFor();
  assert.match(await alert.innerText(), /Confirm the folder, then press Send/);
  const strip = page.locator('.rstrip-item', { hasText: 'Right' });
  assert.match(await strip.innerText(), /Claude desktop[\s\S]*model chosen in the app[\s\S]*waiting for you/);
  await fetch(`${mockBase}/api/runs/${run.id}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}));

// ------------------------------------------------------------------ runs list
test('runs list: Hide runs is its own saved toggle; the run takes the width; filter, search and selection survive', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r2', async (page) => {
  await page.locator('.runs-tools [data-v=finished]').click();
  await page.locator('.runs-tools input[type=search]').fill('storefront');
  await page.locator('.runlist > li[data-key="r2"]').waitFor();
  const railBefore = await page.locator('.app').getAttribute('class');
  const w0 = (await page.locator('.run-detail').boundingBox()).width;
  const toggle = page.locator('#runs-list-toggle');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await toggle.getAttribute('aria-controls'), 'runs-list');
  await toggle.click();
  await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.match(await toggle.innerText(), /Show runs/);
  const w1 = (await page.locator('.run-detail').boundingBox()).width;
  assert.ok(w1 > w0 + 200, `the run takes the list's width (${w0} → ${w1})`);
  assert.equal(await page.locator('.app').getAttribute('class'), railBefore, 'the sidebar is not touched');
  // Reopening keeps the filter, the search and the selection.
  await toggle.click();
  await page.locator('#runs-list:not([hidden])').waitFor();
  assert.equal(await page.locator('.runs-tools [data-v=finished]').getAttribute('aria-pressed'), 'true', 'filter kept');
  assert.equal(await page.locator('.runs-tools input[type=search]').inputValue(), 'storefront', 'search kept');
  assert.equal(await page.locator('.runlist a[aria-current=page]').getAttribute('href'), '#/runs/r2', 'selection kept');
  // The choice is saved: hidden after a reload, while the sidebar keeps its own setting.
  await toggle.click(); await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
  await page.reload(); await page.locator('.run-detail .detail-title').waitFor();
  await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
  assert.equal(await page.locator('#runs-list-toggle').getAttribute('aria-expanded'), 'false');
  await page.locator('.rail-toggle').click();
  await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
  await page.locator('.rail-toggle').click();
}));

test('runs list: each run expands to its agents (disclosure beside the link), kept per run across live updates, navigation and reload', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  assert.equal(await page.locator('.runlist a button, .runlist a [role=button]').count(), 0, 'no button inside a link');
  const disc = (id) => page.locator(`.runlist > li[data-key="${id}"] > .ritem-row > .ritem-disc`);
  const kids = (id) => page.locator(`.runlist > li[data-key="${id}"] .rkid`);
  assert.equal(await disc('r1').getAttribute('aria-expanded'), 'false');
  await disc('r1').focus(); await page.keyboard.press('Enter');
  await kids('r1').first().waitFor();
  assert.equal(await disc('r1').getAttribute('aria-expanded'), 'true');
  const ctl = await disc('r1').getAttribute('aria-controls');
  assert.equal(await page.locator(`#${ctl} .rkid`).count(), 2);
  const rev = await kids('r1').filter({ hasText: 'Reviewer' }).innerText();
  assert.match(rev, /Codex[\s\S]*Rate limiter review/); assert.match(rev, /gpt-6\.1-sol/); assert.match(rev, /working/);
  assert.match(await kids('r1').filter({ hasText: 'Reviewer' }).locator('a').getAttribute('href'), /^#\/conversations\/codex%3A019a3f2e/, 'a registered agent links to its session');
  await page.keyboard.press(' ');
  await page.locator(`#${ctl}[hidden]`).waitFor({ state: 'attached' });
  await page.keyboard.press(' ');
  await kids('r1').first().waitFor();
  // Honest children: a missing session (no link) and a role that never started.
  await disc('r4').click(); await kids('r4').first().waitFor();
  const gone = kids('r4').filter({ hasText: 'Reviewer' });
  assert.match(await gone.innerText(), /session missing/); assert.equal(await gone.locator('a').count(), 0);
  await disc('r3').click(); await kids('r3').first().waitFor();
  const failed = kids('r3').filter({ hasText: 'Builder' });
  assert.match(await failed.innerText(), /failed[\s\S]*Codex CLI/); assert.equal(await failed.locator('a').count(), 0);
  assert.equal(await disc('r2').getAttribute('aria-expanded'), 'false', 'per run');
  // Live update, navigation, reload: still expanded.
  const before = (await mockRun('r1')).history.length;
  await fetch(`${mockBase}/api/runs/r1/message`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: 'reviewer', text: 'live update' }) });
  await page.locator('#runtab-history .count', { hasText: String(before + 1) }).waitFor();
  assert.equal(await disc('r1').getAttribute('aria-expanded'), 'true');
  await page.locator('.runlist > li[data-key="r2"] a.ritem').click(); await page.waitForURL(/#\/runs\/r2$/);
  assert.equal(await disc('r1').getAttribute('aria-expanded'), 'true');
  await page.reload(); await kids('r1').first().waitFor();
  assert.equal(await disc('r3').getAttribute('aria-expanded'), 'true');
  assert.equal(await disc('r2').getAttribute('aria-expanded'), 'false');
  // The flow definition page lists the same items inline.
  await page.goto(`${mockBase}/#/flows/implement-review`);
  const inline = page.locator('.runlist-inline > li[data-key="r1"]');
  await inline.waitFor();
  assert.equal(await inline.locator('.ritem-disc').getAttribute('aria-expanded'), 'true');
  assert.equal(await inline.locator('.rkid').count(), 2);
}));

// ------------------------------------------------------------------ task and parameters
test('task tab: AI summary with provenance, the whole original prompt (formatted and exact plain text); parameters exclude only the task', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  const original = (await mockRun('r1')).params.task;
  await page.locator('#runtab-task').click();
  const sum = page.locator('.task-sum');
  await sum.waitFor();
  assert.match(await sum.innerText(), /Task summary[\s\S]*AI[\s\S]*Written by the hub's LLM \(openai-codex\/gpt-5\.4-mini\) from the task parameter \(575 characters\)/);
  const md = page.locator('.task-md');
  await md.locator('h2, h3, h4', { hasText: 'Requirements' }).waitFor();
  assert.equal(await md.locator('li').count(), 3);
  assert.match(await md.locator('pre').innerText(), /export function rateLimit\(opts: \{ rate: number; burst: number \}\): Middleware;/);
  await page.getByRole('button', { name: 'Plain text' }).click();
  assert.equal(await page.locator('.task-plain').evaluate((el) => el.textContent), original, 'the original text, unchanged');
  // Parameters: short labels; the task is not repeated; the full wording and key behind an accessible toggle.
  await page.locator('#runtab-params').click();
  await page.locator('.params-kv').waitFor();
  const labels = await page.locator('.params-kv dt .param-l').allInnerTexts();
  assert.deepEqual(labels, ['Test command', 'Max rounds', 'Post review']);
  assert.doesNotMatch(await page.locator('.run-params').innerText(), /token-bucket/);
  const help = page.locator('.params-kv .kv-row', { hasText: 'Max rounds' }).locator('.help-btn');
  assert.equal(await help.getAttribute('aria-expanded'), 'false');
  await help.focus(); await page.keyboard.press('Enter');
  const text = page.locator(`#${await help.getAttribute('aria-controls')}`);
  await text.waitFor();
  assert.match(await text.innerText(), /Max review rounds[\s\S]*maxRounds/);
  // The run's params are untouched by the view.
  assert.equal((await mockRun('r1')).params.task, original);
  // false, 0 and the empty task: r2 posts no review, r3 has 0 rounds, r4 has an empty task and a long test command.
  await openRun(page, 'r2'); await page.locator('#runtab-params').click(); await page.locator('.params-kv').waitFor();
  assert.match(await page.locator('.params-kv .kv-row', { hasText: 'Post review' }).innerText(), /\bno\b/);
  await openRun(page, 'r3'); await page.locator('#runtab-params').click(); await page.locator('.params-kv').waitFor();
  assert.match(await page.locator('.params-kv .kv-row', { hasText: 'Max rounds' }).innerText(), /\b0\b/);
  assert.equal(await page.locator('.params-kv .kv-row', { hasText: 'Feature' }).count(), 0, 'feature is r3\'s task');
  await openRun(page, 'r4'); await page.locator('#runtab-task').click();
  await page.locator('.empty-title', { hasText: 'The task was left empty.' }).waitFor();
  assert.equal(await page.locator('.run-task').count(), 0, 'no task line: a test command is not a task');
  assert.equal(await page.locator('.runlist > li[data-key="r4"] .ritem-task').count(), 0);
  await page.locator('#runtab-params').click();
  assert.match(await page.locator('.params-kv .kv-row', { hasText: 'Test command' }).innerText(), /settlement worker polls after migrations/);
}));

test('task summary on demand: opening a run with a long task asks once; pending, then the AI summary; a clipped excerpt is labelled Preview', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const free = st.sessions.filter((x) => x.status !== 'ended' && !x.run).map((x) => x.id);
  const task = `Migrate the settlement worker to the new queue.\n\n${'Keep idempotency keys stable across retries. '.repeat(12)}\n\n- step one\n- step two`;
  const run = await (await fetch(`${mockBase}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flowId: 'implement-review', bindings: { implementer: free[0], reviewer: free[1] }, params: { task, testCommand: '', maxRounds: 2 } }) })).json();
  assert.equal(run.taskSummary.status, 'none');
  let posts = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith(`/api/runs/${run.id}/task-summary`)) posts += 1; });
  await openRun(page, run.id);
  await page.locator('.run-task .chip', { hasText: /^(Preview|AI summary)$/ }).waitFor();
  await page.locator('.run-task .chip', { hasText: 'AI summary' }).waitFor();
  assert.match(await page.locator('.run-task').innerText(), /Mock summary: Migrate the settlement worker/);
  await page.locator('#runtab-task').click();
  await page.locator('.task-sum', { hasText: 'Mock summary' }).waitFor();
  assert.equal(posts, 1, 'asked once');
  await fetch(`${mockBase}/api/runs/${run.id}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}));

test('start-run form: short parameter labels with the full wording kept as visible help', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await dlg.locator('.flowpick[data-id="implement-review"]').click();
  await dlg.locator('#rp-testCommand').waitFor();
  assert.equal((await dlg.locator('label[for=rp-testCommand]').innerText()).trim(), 'Test command');
  assert.match(await dlg.locator('.field', { has: page.locator('#rp-testCommand') }).locator('.field-hint').innerText(), /Test command \(shell check\)/);
  assert.match(await dlg.locator('.field', { has: page.locator('#rp-postToGithub') }).innerText(), /Post review[\s\S]*Post each review on the GitHub PR/);
  await page.keyboard.press('Escape');
}));

// ------------------------------------------------------------------ responsive and themes
for (const width of [620, 390]) {
  test(`narrow window (${width}px): one column, the list collapsed until opened, nothing overflows`, { skip: skipNote }, async () => withPage(mockBase, '#/runs/r3', async (page) => {
    await page.locator('.run-detail .detail-title').waitFor();
    await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
    const view = await page.locator('#view').boundingBox();
    const detail = await page.locator('.run-detail').boundingBox();
    assert.ok(detail.width > view.width - 60, `the run uses the full width (${detail.width} of ${view.width})`);
    for (const tab of ['messages', 'roles', 'task', 'params', 'history', 'flow']) {
      await page.locator(`#runtab-${tab}`).click();
      await page.locator(`#runtab-${tab}[aria-selected=true]`).waitFor();
      if (tab === 'roles') for (const b of await page.locator('.disc-btn[aria-expanded=false]').all()) await b.click();
      assert.equal(await overflowX(page), 0, `no horizontal overflow on ${tab}`);
    }
    // Open the list: it stacks above the run; picking a run folds it again and focus returns to the toggle.
    await page.locator('#runs-list-toggle').click();
    await page.locator('#runs-list:not([hidden])').waitFor();
    assert.equal(await overflowX(page), 0);
    await page.locator('.runlist > li[data-key="r1"] a.ritem').click();
    await page.waitForURL(/#\/runs\/r1$/);
    await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
    await page.waitForFunction(() => document.activeElement?.id === 'runs-list-toggle');
    assert.equal(await overflowX(page), 0);
    // Touch: a tap opens a parameter's full help (no hover needed).
    await page.locator('#runtab-params').click();
    const help = page.locator('.params-kv .kv-row', { hasText: 'Post review' }).locator('.help-btn');
    await help.tap();
    await page.locator(`#${await help.getAttribute('aria-controls')}:not([hidden])`).waitFor();
    assert.match(await page.locator(`#${await help.getAttribute('aria-controls')}`).innerText(), /Post each review on the GitHub PR[\s\S]*postToGithub/);
  }, { width, hasTouch: true }));
}

test('1024px, both themes: the model is readable in full, the list collapses to release width, no overflow', { skip: skipNote }, async () => {
  for (const colorScheme of ['dark', 'light']) {
    await withPage(mockBase, '#/runs/r3', async (page) => {
      const model = page.locator('.rstrip-item', { hasText: 'Builder' }).locator('.model .mono');
      await model.waitFor();
      assert.equal(await model.innerText(), 'gpt-6.1-sol-extended-context-preview-2026-10');
      assert.ok(await model.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), 'not clipped');
      const name = page.locator('.rstrip-item', { hasText: 'Architect' }).locator('.rstrip-name');
      assert.equal(await name.getAttribute('title'), `Dependency audit · ${(await mockRun('r3')).bindings.architect}`, 'a truncated session name keeps its full name');
      const w0 = (await page.locator('.run-detail').boundingBox()).width;
      await page.locator('#runs-list-toggle').click();
      await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
      assert.ok((await page.locator('.run-detail').boundingBox()).width > w0 + 150);
      assert.equal(await overflowX(page), 0);
      const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
      assert.equal(bg, colorScheme === 'dark' ? 'rgb(17, 22, 29)' : 'rgb(238, 241, 245)', `${colorScheme} theme applied`);
    }, { width: 1024, colorScheme });
  }
});

// ------------------------------------------------------------------ real hub
const LONG_TASK = 'Rework the settlement retry policy.\n\n## Constraints\n\n- Retries back off exponentially, capped at 5 minutes.\n- Keep idempotency keys stable.\n\n```js\nretry({ max: 5, base: 200 });\n```\n\n' + 'The worker must never double-post a ledger entry. '.repeat(8);

function fakeLlm(dir) {
  const file = path.join(dir, 'fake-llm.json');
  const log = path.join(dir, 'fake-llm.log');
  fs.writeFileSync(file, JSON.stringify({ log, rules: [{ match: '^Summarize the task', reply: 'Rework settlement retries: capped exponential backoff, stable idempotency keys, never double-post.' }], default: 'ok' }));
  const calls = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((c) => /^Summarize the task/.test(c.prompt)); } catch { return []; } };
  return { file, calls };
}

test('real hub: an archived run is summarized only when opened (after a restart that enabled the LLM), shown with provenance; the original text is exact', { skip: skipNote, timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-layout-'));
  const llm = fakeLlm(dir);
  let H = await startHub(); // no LLM: runs started now get no summary
  const home = H.tmp;
  let ids;
  try {
    await H.hook('claude', 'li', 'SessionStart', { source: 'startup' });
    await H.hook('codex', 'lr', 'SessionStart', { source: 'startup' });
    const a = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:li', reviewer: 'codex:lr' }, params: { task: LONG_TASK, testCommand: 'npm test -- --grep "a long shell command that is not a task"', maxRounds: 1, postToGithub: false } })).body;
    assert.equal(a.taskSummary.status, 'unavailable');
    await H.api(`/api/runs/${a.id}/stop`, {});
    await H.hook('claude', 'li2', 'SessionStart', { source: 'startup' });
    await H.hook('codex', 'lr2', 'SessionStart', { source: 'startup' });
    const b = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:li2', reviewer: 'codex:lr2' }, params: { task: `${LONG_TASK} (second)`, testCommand: '', maxRounds: 1 } })).body;
    await H.api(`/api/runs/${b.id}/stop`, {});
    ids = [a.id, b.id];
  } finally { await H.stop(); }
  H = await startHub({ home, env: { AGENTHUB_TEST_LLM: llm.file } });
  try {
    const st = (await H.api('/api/state')).body;
    for (const id of ids) assert.equal(st.runs.find((r) => r.id === id).taskSummary.status, 'none', 'nothing generated at startup or by listing');
    await sleep(300);
    assert.equal(llm.calls().length, 0);
    await withPage(H.base, `#/runs/${ids[0]}`, async (page) => {
      await page.locator('.run-task .chip', { hasText: 'AI summary' }).waitFor({ timeout: 15000 });
      assert.match(await page.locator('.rstrip-item', { hasText: 'Implementer' }).innerText(), /Claude/);
      await page.locator('#runtab-task').click();
      assert.match(await page.locator('.task-sum').innerText(), /Rework settlement retries[\s\S]*Written by the hub's LLM \(test\/fake-llm\) from the task parameter/);
      await page.getByRole('button', { name: 'Plain text' }).click();
      assert.equal(await page.locator('.task-plain').evaluate((el) => el.textContent), LONG_TASK);
      await page.locator('#runtab-params').click();
      await page.locator('.params-kv').waitFor();
      assert.deepEqual(await page.locator('.params-kv dt .param-l').allInnerTexts(), ['Test command', 'Max rounds', 'Post review', 'Pause for your review', 'Branch', 'Base ref']);
      assert.match(await page.locator('.params-kv .kv-row', { hasText: 'Max rounds' }).innerText(), /\b1\b/);
      assert.match(await page.locator('.params-kv .kv-row', { hasText: 'Post review' }).innerText(), /\bno\b/);
    });
    assert.equal(llm.calls().length, 1, 'only the opened run');
    const after2 = (await H.api('/api/state')).body;
    assert.equal(after2.runs.find((r) => r.id === ids[1]).taskSummary.status, 'none', 'the other archived run waits until opened');
    assert.equal(llm.calls()[0].prompt.includes(LONG_TASK), true, 'the model saw the original task');
    assert.equal((await H.api(`/api/runs/${ids[0]}`)).body.params.task, LONG_TASK, 'params unchanged');
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ review round 1 regressions
test('task summary: a run detail GET answered late (with an older "pending") never replaces the newer "done" from the live stream', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const free = st.sessions.filter((x) => x.status !== 'ended' && !x.run).map((x) => x.id);
  const task = `Late reply check.\n\n${'The detail request is held until after the summary is done. '.repeat(8)}`;
  const run = await (await fetch(`${mockBase}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flowId: 'implement-review', bindings: { implementer: free[0], reviewer: free[1] }, params: { task } }) })).json();
  // Hold the page's GET of this run; answer it only after the live "done" arrived, with the state the
  // hub had while the summary was pending (same epoch, an older rev).
  let release; const held = new Promise((r) => { release = r; });
  let heldBody = null;
  let first = true;
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    if (route.request().method() !== 'GET' || !first) return route.continue();
    first = false;
    await held;
    await route.fulfill({ json: heldBody });
  });
  await openRun(page, run.id);
  await page.locator('.run-task .chip', { hasText: 'AI summary' }).waitFor();
  const now = await mockRun(run.id);
  assert.equal(now.taskSummary.status, 'done');
  const { text, model, ts, attempts, ...rest } = now.taskSummary;
  // A field no SSE event or other reply carries marks the held reply. The page's own store module
  // (same URL, so the same instance the app uses) records the moment loadRun stores that reply, and
  // what the reply's taskSummary is once loadRun has reconciled it and finished.
  const marker = `held-${run.id}-${Math.random().toString(36).slice(2)}`;
  heldBody = { ...now, heldReplyMarker: marker, taskSummary: { ...rest, status: 'pending', rev: now.taskSummary.rev - 1 } };
  await page.evaluate(async ({ id, marker }) => {
    const { st } = await import('/ui/lib/store.js');
    const cur = st.runDetails[id];
    if (!cur?.loading) throw new Error('the detail GET is not in flight');
    window.__heldEntry = cur;
    let data = cur.data;
    Object.defineProperty(cur, 'data', { configurable: true, enumerable: true, get: () => data, set: (v) => { data = v; if (v?.heldReplyMarker === marker) window.__heldReply = v; } });
  }, { id: run.id, marker });
  release();
  const after = await page.waitForFunction(() => (window.__heldReply && !window.__heldEntry.loading ? { status: window.__heldReply.taskSummary?.status, rev: window.__heldReply.taskSummary?.rev } : null));
  assert.deepEqual(await after.jsonValue(), { status: 'done', rev: now.taskSummary.rev }, 'the late reply was consumed and kept the newer "done"');
  assert.equal(await page.locator('.run-task .chip', { hasText: 'AI summary' }).count(), 1, 'the late reply did not bring "pending" back');
  await page.locator('#runtab-task').click();
  await page.locator('.task-sum', { hasText: 'Mock summary: Late reply check.' }).waitFor();
  assert.equal(await page.locator('.run-task .chip', { hasText: 'AI summary' }).count(), 1, 'still done, not pending again');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await fetch(`${mockBase}/api/runs/${run.id}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}));

test('real hub: after a restart interrupted a pending summary, the page accepts the new hub\'s "not summarized", asks again and shows the result', { skip: skipNote, timeout: 90000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-layout-'));
  const llm = fakeLlm(dir);
  const cfg = JSON.parse(fs.readFileSync(llm.file, 'utf8'));
  fs.writeFileSync(llm.file, JSON.stringify({ ...cfg, rules: [{ match: '^Summarize the task', reply: 'Never delivered.', delayMs: 60000 }] }));
  let H = await startHub({ env: { AGENTHUB_TEST_LLM: llm.file } });
  const { tmp: home, port } = H;
  try {
    await H.hook('claude', 'ri', 'SessionStart', { source: 'startup' });
    await H.hook('codex', 'rr', 'SessionStart', { source: 'startup' });
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:ri', reviewer: 'codex:rr' }, params: { task: LONG_TASK } })).body;
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      await page.locator('#runtab-task').click();
      await page.locator('.hubsum-state', { hasText: 'Summarizing the task' }).waitFor();
      await H.stop();
      fs.writeFileSync(llm.file, JSON.stringify({ ...cfg, rules: [{ match: '^Summarize the task', reply: 'Summary after the restart.' }] }));
      H = await startHub({ home, port, env: { AGENTHUB_TEST_LLM: llm.file } });
      await page.locator('.task-sum', { hasText: 'Summary after the restart.' }).waitFor({ timeout: 40000 });
    });
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
});

test('swapped roles: provider, model, launch details, resume command and hold follow the session, not the role slot', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const codex = st.sessions.find((x) => x.status !== 'ended' && !x.run && x.agent === 'codex');
  assert.ok(codex, 'the mock has a free Codex session');
  const post = (p, body) => fetch(`${mockBase}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  // left: a fresh Claude CLI launched by the run (held); right: an existing Codex session (the run does not hold).
  const run = await post('/api/runs', { flowId: 'relay', hold: false, bindings: { right: codex.id }, launch: { left: { provider: 'claude-cli', cwd: '/Users/dev/git/ledger-api', model: 'claude-sonnet-5-5' } } });
  const fresh = run.bindings.left;
  await openRun(page, run.id);
  const strip = (role) => page.locator('.rstrip-item', { has: page.locator('.rstrip-role', { hasText: new RegExp(`^${role}$`) }) });
  await strip('Left').locator('.rstrip-prov', { hasText: 'Claude CLI' }).waitFor();
  await post(`/api/runs/${run.id}/swap`, { a: 'left', b: 'right' });
  await strip('Left').locator('.rstrip-prov', { hasText: /^Codex$/ }).waitFor();
  assert.match(await strip('Left').innerText(), new RegExp(codex.model.replace(/\./g, '\\.')));
  assert.match(await strip('Right').innerText(), /Claude CLI[\s\S]*claude-sonnet-5-5/);
  await page.locator('#runtab-roles').click();
  const card = (role) => page.locator('.cast-row', { has: page.locator('.cast-role-l', { hasText: new RegExp(`^${role}$`) }) });
  for (const role of ['Left', 'Right']) await card(role).locator('.disc-btn').click();
  await card('Right').locator('.launch-info:not([hidden])').waitFor();
  const left = await card('Left').innerText();
  assert.doesNotMatch(left, /Claude CLI|pid |\.agenthub\/spawned|claude --resume|held between steps/, 'the existing Codex session shows no launch of the Claude CLI and is not held');
  assert.match(left, new RegExp(`codex resume ${codex.id.split(':')[1]}`));
  const right = await card('Right').innerText();
  assert.match(right, /Claude CLI[\s\S]*held between steps/);
  assert.match(right, /pid \d+[\s\S]*run-[\w]+-left\.log/);
  assert.match(right, new RegExp(`claude --resume ${fresh.split(':')[1]}`));
  assert.match(await page.locator('.run-roles').innerText(), /Held between steps: on for right; off for left/);
  await page.locator('.runlist > li[data-key="' + run.id + '"] .ritem-disc').click();
  assert.match(await page.locator(`.runlist > li[data-key="${run.id}"] .rkid`, { has: page.locator('.rkid-role', { hasText: /^Left$/ }) }).innerText(), /Codex/);
  // Stopping: the run's own process is the one bound to "right" now.
  await page.getByRole('button', { name: 'Stop run' }).click();
  const dlg = await page.locator('[role=dialog]').innerText();
  assert.match(dlg, /End \(started by this run\):\s*Right/);
  assert.match(dlg, /Stay available[^]*Left/);
  await page.keyboard.press('Escape');
  await post(`/api/runs/${run.id}/stop`, {});
  // Where a conversation lives decides, not the role or the provider: a Claude Desktop one gets no terminal command in
  // either slot, and the terminal one beside it keeps its own.
  const desk = st.sessions.find((x) => x.status === 'idle' && !x.run && x.app.kind === 'desktop');
  assert.ok(desk, 'the mock has a free Desktop conversation');
  const mixed = await post('/api/runs', { flowId: 'relay', hold: false, bindings: { left: desk.id, right: codex.id } });
  await openRun(page, mixed.id);
  await page.locator('#runtab-roles').click();
  for (const role of ['Left', 'Right']) await card(role).locator('.disc-btn').click();
  for (const [desktop, terminal] of [['Left', 'Right'], ['Right', 'Left']]) {
    // The page redraws shortly after a click or a swap, so one card may still be closed when the other is ready: each
    // has to show its own conversation before either is read.
    for (const [role, s] of [[desktop, desk], [terminal, codex]]) await card(role).locator('.launch-info:not([hidden])', { hasText: s.id }).waitFor();
    assert.doesNotMatch(await card(desktop).innerText(), /--resume|codex resume/);
    assert.match(await card(terminal).innerText(), new RegExp(`codex resume ${codex.id.split(':')[1]}`));
    await post(`/api/runs/${mixed.id}/swap`, { a: 'left', b: 'right' });
  }
  await post(`/api/runs/${mixed.id}/stop`, {});
}));

test('roleHeld shows the hub\'s hold policy: the run\'s hold or the hold of the launch behind the current session', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const got = await page.evaluate(async () => {
    const { roleHeld } = await import('/ui/views/runs.js');
    const reg = (sessionId, extra) => ({ state: 'registered', sessionId, ...extra });
    const desk = (sessionId) => reg(sessionId, { provider: 'codex-app', assisted: true, hold: false });
    const cli = (sessionId, hold) => reg(sessionId, { provider: 'claude-cli', hold });
    const cases = {
      runHoldDesktop: [{ hold: true, bindings: { a: 'codex:d1' }, launch: { a: desk('codex:d1') } }, 'a'],
      runHoldLaunchOff: [{ hold: true, bindings: { a: 'claude:c1' }, launch: { a: cli('claude:c1', false) } }, 'a'],
      runHoldBound: [{ hold: true, bindings: { a: 'claude:b1' } }, 'a'],
      launchHoldRunOff: [{ hold: false, bindings: { a: 'claude:c1' }, launch: { a: cli('claude:c1', true) } }, 'a'],
      launchHoldStarting: [{ hold: false, bindings: {}, launch: { a: { state: 'launching', provider: 'claude-cli', hold: true } } }, 'a'],
      nothingHeld: [{ hold: false, bindings: { a: 'codex:d1', b: 'claude:b1' }, launch: { a: desk('codex:d1') } }, 'b'],
      desktopRunOff: [{ hold: false, bindings: { a: 'codex:d1' }, launch: { a: desk('codex:d1') } }, 'a'],
      // Swapped: the held CLI launch started in "a" now runs the session bound to "b".
      swappedToLaunch: [{ hold: false, bindings: { a: 'codex:x1', b: 'claude:c1' }, launch: { a: cli('claude:c1', true) } }, 'b'],
      swappedAwayFromLaunch: [{ hold: false, bindings: { a: 'codex:x1', b: 'claude:c1' }, launch: { a: cli('claude:c1', true) } }, 'a'],
      swappedRunHold: [{ hold: true, bindings: { a: 'codex:d1', b: 'claude:c1' }, launch: { a: cli('claude:c1', false), b: desk('codex:d1') } }, 'a'],
    };
    return Object.fromEntries(Object.entries(cases).map(([k, [run, role]]) => [k, roleHeld(run, role)]));
  });
  assert.deepEqual(got, {
    runHoldDesktop: true, runHoldLaunchOff: true, runHoldBound: true, launchHoldRunOff: true, launchHoldStarting: true,
    nothingHeld: false, desktopRunOff: false, swappedToLaunch: true, swappedAwayFromLaunch: false, swappedRunHold: true,
  });
}));

test('real hub: a registered desktop role swapped with a bound CLI session keeps its desktop identity (no CLI resume) and is held by the run\'s hold', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  try {
    await H.hook('claude', 'cli1', 'SessionStart', { source: 'startup', model: 'claude-cli-model' });
    const run = (await H.api('/api/runs', { flowId: 'relay', hold: true, bindings: { a: 'claude:cli1' }, launch: { b: { provider: 'codex-app', cwd: H.tmp } }, params: { maxMessages: 10 } })).body;
    assert.ok(run.launch?.b?.url, JSON.stringify(run).slice(0, 300));
    const prompt = decodeURIComponent(run.launch.b.url.split('&prompt=')[1]);
    await H.hook('codex', 'desk2', 'SessionStart', { source: 'startup', model: 'gpt-desk-model' });
    await H.hook('codex', 'desk2', 'UserPromptSubmit', { prompt, model: 'gpt-desk-model' });
    await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'running');
    assert.equal((await H.api(`/api/runs/${run.id}/swap`, { a: 'a', b: 'b' })).status, 200);
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      const strip = (role) => page.locator('.rstrip-item', { has: page.locator('.rstrip-role', { hasText: new RegExp(`^${role}$`) }) });
      const a = strip('Session A');
      await a.locator('.model', { hasText: 'gpt-desk-model' }).waitFor();
      assert.match(await a.innerText(), /Codex app[\s\S]*chosen in the app/);
      assert.match(await strip('Session B').innerText(), /Claude[\s\S]*claude-cli-model/);
      await page.locator('#runtab-roles').click();
      const card = (role) => page.locator('.cast-row', { has: page.locator('.cast-role-l', { hasText: new RegExp(`^${role}$`) }) });
      for (const role of ['Session A', 'Session B']) await card(role).locator('.disc-btn').click();
      await card('Session B').locator('.launch-info:not([hidden])').waitFor();
      const ca = await card('Session A').innerText();
      assert.match(ca, /assisted: you press Send/);
      assert.doesNotMatch(ca, /codex resume|claude --resume/, 'a desktop thread has no CLI resume');
      assert.match(ca, /held between steps/, 'the run holds every session, a desktop thread too (FlowEngine.holdsFor)');
      const cb = await card('Session B').innerText();
      assert.match(cb, /claude --resume cli1[\s\S]*/);
      assert.match(cb, /held between steps/, 'the bound session follows the run\'s hold');
      assert.doesNotMatch(cb, /Codex app|assisted/);
      assert.match(await page.locator('.run-roles').innerText(), /Held between steps: on for every role/);
    });
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
});

test('narrowing the window with focus in the runs list moves focus to the list toggle, not the page', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  const search = page.locator('.runs-tools input[type=search]');
  await search.focus();
  await page.setViewportSize({ width: 620, height: 900 });
  await page.locator('#runs-list[hidden]').waitFor({ state: 'attached' });
  await page.waitForFunction(() => document.activeElement?.id === 'runs-list-toggle');
  // Wider again: the list is back (the wide setting was never changed) and focus stays put.
  await page.setViewportSize({ width: 1024, height: 900 });
  await page.locator('#runs-list:not([hidden])').waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'runs-list-toggle');
}, { width: 1024 }));

// ------------------------------------------------------------------ run titles
test('run title: the header, list, overview strip, conversation link and jump search show it; flow name and id stay as metadata', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r1', async (page) => {
  const r1 = await mockRun('r1');
  assert.equal(r1.title.text, 'Per-key token-bucket rate limiting');
  await page.locator('.run-detail .detail-title', { hasText: r1.title.text }).waitFor();
  const head = page.locator('.run-detail .detail-id');
  assert.match(await head.locator('.detail-flow').innerText(), /^Implement → review loop$/);
  assert.match(await head.locator('.mono').innerText(), /^r1$/);
  assert.equal(await page.locator('.run-detail .detail-title').getAttribute('title'), r1.title.text, 'the whole title is the tooltip');
  const item = page.locator('.runlist > li[data-key="r1"]');
  assert.equal(await item.locator('.ritem-name').innerText(), r1.title.text);
  assert.match(await item.locator('.ritem-flow').innerText(), /^Implement → review loop$/);
  // r3 has no stored title: its fallback is the first line of its task (computed the same way by a hub and the mock).
  const r3 = await mockRun('r3');
  assert.equal(r3.title.source, 'fallback'); assert.equal(r3.title.rev, 0);
  assert.equal(await page.locator('.runlist > li[data-key="r3"] .ritem-name').innerText(), r3.title.text);
  // The overview strip and the implementer's conversation link.
  await page.goto(`${mockBase}/#/overview`);
  await page.locator('.runstrip[data-key="r1"] .runstrip-name', { hasText: r1.title.text }).waitFor();
  assert.match(await page.locator('.runstrip[data-key="r1"] .runstrip-flow').innerText(), /^Implement → review loop$/);
  await page.goto(`${mockBase}/#/conversations/${encodeURIComponent(r1.bindings.implementer)}`);
  await page.locator('.runctx-text', { hasText: r1.title.text }).waitFor();
  // Jump search finds the run by its title, and still by its flow name and id.
  await page.keyboard.press('Meta+k');
  await page.locator('[data-palette-input]').fill('token-bucket');
  await page.locator('.pal-item .pal-title', { hasText: r1.title.text }).first().waitFor();
  await page.locator('[data-palette-input]').fill('review loop r1');
  await page.locator('.pal-item .pal-title', { hasText: r1.title.text }).first().waitFor();
  await page.keyboard.press('Escape');
}));

test('run title: Edit title saves with Enter (header, list and history follow), Escape cancels, an empty title is refused inline with the draft kept, a stale save conflicts and the next one replaces; a finished run keeps its outcome', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r2', async (page) => {
  const before = await mockRun('r2');
  assert.equal(before.title.source, 'manual');
  await page.locator('.run-detail .detail-title', { hasText: before.title.text }).waitFor();
  await page.getByRole('button', { name: 'Edit title' }).click();
  const input = page.locator('#run-title-input');
  await input.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'run-title-input', 'the editor takes focus');
  assert.equal(await input.inputValue(), before.title.text);
  await input.fill('  Checkout   autocomplete, round two  ');
  await page.keyboard.press('Enter');
  await page.locator('.run-detail .detail-title', { hasText: 'Checkout autocomplete, round two' }).waitFor();
  assert.equal(await page.locator('#run-title-input').count(), 0, 'the editor closes');
  assert.equal(await page.locator('.runlist > li[data-key="r2"] .ritem-name').innerText(), 'Checkout autocomplete, round two');
  const saved = await mockRun('r2');
  assert.deepEqual({ text: saved.title.text, source: saved.title.source, rev: saved.title.rev, status: saved.status, outcome: saved.outcome }, { text: 'Checkout autocomplete, round two', source: 'manual', rev: before.title.rev + 1, status: 'done', outcome: 'approved' });
  await page.locator('#runtab-history').click();
  await page.locator('.hist', { hasText: /Renamed[\s\S]*Title set to “Checkout autocomplete, round two” by the owner/ }).waitFor();
  // Empty: refused inline; the editor, its focus and the draft stay.
  await page.getByRole('button', { name: 'Edit title' }).click();
  await input.waitFor(); await input.fill('   ');
  await page.keyboard.press('Enter');
  await page.locator('.title-edit .title-help.err-text', { hasText: /cannot be empty/ }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'run-title-input');
  assert.equal((await mockRun('r2')).title.text, 'Checkout autocomplete, round two', 'nothing saved');
  // Escape: cancels, the title is unchanged, focus returns to the Edit action.
  await input.fill('A draft nobody saves');
  await page.keyboard.press('Escape');
  await page.locator('.run-detail .detail-title', { hasText: 'Checkout autocomplete, round two' }).waitFor();
  assert.equal(await page.locator('#run-title-input').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Edit title');
  // Stale: another owner renamed it meanwhile. The save conflicts and shows the current title; the next save replaces it.
  await page.getByRole('button', { name: 'Edit title' }).click();
  await input.waitFor();
  const cur = (await mockRun('r2')).title;
  const other = await (await fetch(`${mockBase}/api/runs/r2/title`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Renamed elsewhere', rev: cur.rev }) })).json();
  assert.equal(other.title.rev, cur.rev + 1);
  await input.fill('My version');
  await page.keyboard.press('Enter');
  await page.locator('.title-edit .title-help.err-text', { hasText: /changed meanwhile \(now “Renamed elsewhere”\)/ }).waitFor();
  assert.equal(await input.inputValue(), 'My version', 'the draft is kept');
  // The 409 is the expected answer here: Chrome logs it as a failed resource, which is not a page error.
  const conflict = errors.findIndex((e) => /status of 409/.test(e));
  assert.ok(conflict >= 0, 'the stale save was refused by the mock');
  errors.splice(conflict, 1);
  await page.keyboard.press('Enter');
  await page.locator('.run-detail .detail-title', { hasText: 'My version' }).waitFor();
  assert.equal((await mockRun('r2')).title.rev, cur.rev + 2);
}));

test('run title: a new run starts with a fallback title; the generated one arrives live in the header and the list', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const free = st.sessions.filter((x) => x.status !== 'ended' && !x.run).map((x) => x.id);
  const task = 'Migrate the settlement worker to the new queue.\n\nKeep idempotency keys stable across retries.';
  const run = await (await fetch(`${mockBase}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flowId: 'implement-review', bindings: { implementer: free[0], reviewer: free[1] }, params: { task, testCommand: '', maxRounds: 2 } }) })).json();
  assert.deepEqual({ text: run.title.text, source: run.title.source, rev: run.title.rev }, { text: 'Migrate the settlement worker to the new queue.', source: 'fallback', rev: 1 });
  await openRun(page, run.id);
  await page.locator('.run-detail .detail-title', { hasText: 'Mock title: Migrate the settlement worker to' }).waitFor();
  assert.equal(await page.locator(`.runlist > li[data-key="${run.id}"] .ritem-name`).innerText(), 'Mock title: Migrate the settlement worker to');
  assert.equal((await mockRun(run.id)).title.rev, 2);
  await fetch(`${mockBase}/api/runs/${run.id}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
}));

const postJson = (p, body) => fetch(`${mockBase}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
/** A fresh mock run whose generated title has landed (rev 2), so nothing else moves its revision during a test. */
async function namedMockRun(task) {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const free = st.sessions.filter((x) => x.status !== 'ended' && !x.run).map((x) => x.id);
  const run = await postJson('/api/runs', { flowId: 'implement-review', bindings: { implementer: free[0], reviewer: free[1] }, params: { task, testCommand: '', maxRounds: 1 } });
  assert.ok(run.id, `the mock started a run: ${JSON.stringify(run)}`);
  let cur = run;
  for (let i = 0; i < 60 && cur.title?.source !== 'generated'; i++) { await sleep(100); cur = await mockRun(run.id); }
  assert.equal(cur.title.source, 'generated'); assert.equal(cur.title.rev, 2);
  return cur;
}
/** The title revision the page's own store holds for a run once its detail is not loading (the predicate must be synchronous: waitForFunction does not await a promise). */
async function storedTitleRev(page, id) {
  await page.evaluate(async () => { window.__st = (await import('/ui/lib/store.js')).st; });
  const h = await page.waitForFunction((runId) => { const cur = window.__st.runDetails[runId]; return cur?.data && !cur.loading ? (Number(cur.data.title?.rev) || 0) : null; }, id);
  return h.jsonValue();
}

test('run title: a detail GET answered late never brings an older title back, and an older save answer never replaces a newer rename', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const run = await namedMockRun('Late reply ordering check for titles.');
  try {
  // 1. The first detail GET (revision 2) is held while a rename lands by SSE and the page refetches on its own.
  let release; const held = new Promise((r) => { release = r; });
  let first = true;
  await page.route(`**/api/runs/${run.id}`, async (route) => {
    if (route.request().method() !== 'GET' || !first) return route.continue();
    first = false;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await openRun(page, run.id);
  const renamed = await postJson(`/api/runs/${run.id}/title`, { title: 'Renamed while loading', rev: 2 });
  assert.equal(renamed.title.rev, 3);
  await page.locator('.run-detail .detail-title', { hasText: 'Renamed while loading' }).waitFor();
  release();
  assert.equal(await storedTitleRev(page, run.id), 3, 'the late revision-2 reply was consumed without lowering the title');
  await page.locator('.run-detail .detail-title', { hasText: 'Renamed while loading' }).waitFor();
  assert.equal(await page.locator(`.runlist > li[data-key="${run.id}"] .ritem-name`).innerText(), 'Renamed while loading');
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  // 2. A save whose answer (revision 4) arrives after a newer rename (revision 5) closes the editor but changes nothing.
  let release2; const held2 = new Promise((r) => { release2 = r; });
  await page.route(`**/api/runs/${run.id}/title`, async (route) => { const response = await route.fetch(); await held2; await route.fulfill({ response }); });
  await page.getByRole('button', { name: 'Edit title' }).click();
  const input = page.locator('#run-title-input'); await input.waitFor();
  await input.fill('First save'); await page.keyboard.press('Enter');
  for (let i = 0; i < 50 && (await mockRun(run.id)).title.text !== 'First save'; i++) await sleep(100);
  assert.equal((await mockRun(run.id)).title.rev, 4, 'the mock applied the held save');
  const second = await postJson(`/api/runs/${run.id}/title`, { title: 'Second save', rev: 4 });
  assert.equal(second.title.rev, 5);
  await page.locator(`.runlist > li[data-key="${run.id}"] .ritem-name`, { hasText: 'Second save' }).waitFor();
  release2();
  await page.locator('#run-title-input').waitFor({ state: 'detached' });
  await page.locator('.run-detail .detail-title', { hasText: 'Second save' }).waitFor();
  assert.equal(await page.locator(`.runlist > li[data-key="${run.id}"] .ritem-name`).innerText(), 'Second save');
  assert.equal(await storedTitleRev(page, run.id), 5);
  } finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await postJson(`/api/runs/${run.id}/stop`, {}); }
}));

test('run title: a save still in flight does not close an editor reopened meanwhile; the new draft stays and saves on the revision just written', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const run = await namedMockRun('Slow save versus a reopened editor.');
  try {
  let release; const held = new Promise((r) => { release = r; });
  let once = true;
  await page.route(`**/api/runs/${run.id}/title`, async (route) => {
    if (!once) return route.continue();
    once = false;
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await openRun(page, run.id);
  await page.locator('.run-detail .detail-title', { hasText: run.title.text }).waitFor();
  await page.getByRole('button', { name: 'Edit title' }).click();
  const input = page.locator('#run-title-input'); await input.waitFor();
  await input.fill('Slow save'); await page.keyboard.press('Enter');
  for (let i = 0; i < 50 && (await mockRun(run.id)).title.text !== 'Slow save'; i++) await sleep(100);
  assert.equal((await mockRun(run.id)).title.rev, 3, 'the mock applied the save whose answer is held');
  await page.getByRole('button', { name: 'Cancel' }).click();
  await page.locator('#run-title-input').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Edit title' }).click();
  await input.waitFor();
  await input.fill('Draft typed meanwhile');
  release();
  // The list already shows the held save (the mock's live event), so wait for the answer itself: Save is busy until it lands.
  await page.locator('.title-edit button[type=submit]:not([disabled])').waitFor();
  assert.equal(await page.locator(`.runlist > li[data-key="${run.id}"] .ritem-name`).innerText(), 'Slow save');
  assert.equal(await page.locator('#run-title-input').count(), 1, 'the reopened editor is still open');
  assert.equal(await input.inputValue(), 'Draft typed meanwhile', 'with its draft');
  await page.keyboard.press('Enter');
  await page.locator('.run-detail .detail-title', { hasText: 'Draft typed meanwhile' }).waitFor();
  assert.equal((await mockRun(run.id)).title.rev, 4, 'saved on the revision the first save produced: no conflict');
  } finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await postJson(`/api/runs/${run.id}/stop`, {}); }
}));

test('run title: a save that fails late (another owner renamed first) leaves a reopened editor on its own revision, so that editor\'s save still reports the conflict', { skip: skipNote }, async () => withPage(mockBase, '#/runs', async (page) => {
  const run = await namedMockRun('Late conflict versus a reopened editor.');
  const refused = async () => { for (let i = 0; i < 40 && !errors.some((e) => /status of 409/.test(e)); i++) await sleep(50); const i = errors.findIndex((e) => /status of 409/.test(e)); assert.ok(i >= 0, 'a save was refused with 409'); errors.splice(i, 1); };
  try {
    let release; const held = new Promise((r) => { release = r; });
    let once = true;
    // The first save's request itself is held, so another owner's rename reaches the mock first and that save gets a 409.
    await page.route(`**/api/runs/${run.id}/title`, async (route) => { if (!once) return route.continue(); once = false; await held; const response = await route.fetch(); await route.fulfill({ response }); });
    await openRun(page, run.id);
    await page.locator('.run-detail .detail-title', { hasText: run.title.text }).waitFor();
    await page.getByRole('button', { name: 'Edit title' }).click();
    const input = page.locator('#run-title-input'); await input.waitFor();
    await input.fill('Held save'); await page.keyboard.press('Enter');
    await page.locator('.title-edit button[type=submit][disabled]').waitFor();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('#run-title-input').waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Edit title' }).click();
    await input.waitFor(); await input.fill('Reopened draft');
    const other = await postJson(`/api/runs/${run.id}/title`, { title: 'Other owner', rev: 2 });
    assert.equal(other.title.rev, 3);
    await page.locator(`.runlist > li[data-key="${run.id}"] .ritem-name`, { hasText: 'Other owner' }).waitFor();
    release();
    await page.locator('.title-edit button[type=submit]:not([disabled])').waitFor();
    await refused();
    // The reopened editor is untouched: open, its draft, the revision it opened with, no message about a save it did not make.
    assert.equal(await input.inputValue(), 'Reopened draft');
    assert.equal(await page.locator('.title-edit .err-text').count(), 0);
    assert.equal(await page.evaluate(async (id) => { const { st } = await import('/ui/lib/store.js'); return st.ui.runs.titleEdit[id]?.rev; }, run.id), 2);
    assert.equal((await mockRun(run.id)).title.text, 'Other owner');
    // So its own save conflicts, shows the other owner's title, and only the next save replaces it.
    await page.keyboard.press('Enter');
    await page.locator('.title-edit .title-help.err-text', { hasText: /changed meanwhile \(now “Other owner”\)/ }).waitFor();
    await refused();
    assert.equal((await mockRun(run.id)).title.text, 'Other owner', 'nothing overwritten without notice');
    await page.keyboard.press('Enter');
    await page.locator('.run-detail .detail-title', { hasText: 'Reopened draft' }).waitFor();
    assert.equal((await mockRun(run.id)).title.rev, 4);
  } finally { await page.unrouteAll({ behavior: 'ignoreErrors' }); await postJson(`/api/runs/${run.id}/stop`, {}); }
}));

test('run title: an older live run event after a newer rename leaves every cache on the newer title, the conversation run link included', { skip: skipNote }, async () => {
  const run = await namedMockRun('Older event after a newer rename.');
  const sid = run.bindings.implementer;
  try {
    await withPage(mockBase, `#/conversations/${encodeURIComponent(sid)}`, async (page) => {
      await page.locator('.runctx-text', { hasText: run.title.text }).waitFor();
      const older = await mockRun(run.id); // revision 2, as the hub's stream would have carried it
      const renamed = await postJson(`/api/runs/${run.id}/title`, { title: 'Newer rename', rev: 2 });
      assert.equal(renamed.title.rev, 3);
      await page.locator('.runctx-text', { hasText: 'Newer rename' }).waitFor();
      // The stream delivers the revision-2 event late, through the same path both stream modes use.
      await page.evaluate(async (ev) => { const { applyLiveEvent } = await import('/ui/lib/ops.js'); applyLiveEvent('run', ev); }, older);
      await sleep(250);
      assert.match(await page.locator('.runctx-text').innerText(), /Newer rename/);
      const revs = await page.evaluate(async ({ sessionId, id }) => { const { st } = await import('/ui/lib/store.js'); return { conversation: st.details[sessionId]?.data?.runFull?.title?.rev ?? null, list: st.runs.find((r) => r.id === id)?.title?.rev ?? null }; }, { sessionId: sid, id: run.id });
      assert.deepEqual(revs, { conversation: 3, list: 3 });
    });
  } finally { await postJson(`/api/runs/${run.id}/stop`, {}); }
});
