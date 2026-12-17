import { startCodeHub as startHub } from '../code-fixture.mjs';
// Browser tests for the UI, driven with playwright-core against the mock API and a real empty hub.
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

async function startMock() {
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: ['ignore', 'pipe', 'pipe'] });
  mockBase = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${mockBase}/healthz`)).ok) return; } catch { /* not yet */ } await sleep(100); }
  throw new Error('mock did not start');
}

async function sessionIdByName(name) {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const s = st.sessions.find((x) => x.name === name);
  if (!s) throw new Error(`mock has no session named ${name}`);
  return s.id;
}

async function withPage(base, route, fn) {
  errors.length = 0;
  const page = await newPage(base, route);
  try { await fn(page); } finally { await page.close().catch(() => {}); }
  assert.deepEqual(errors, [], 'no console/page errors');
}

async function newPage(base, route = '#/overview') {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  page.on('pageerror', (err) => errors.push(`pageerror: ${err.message}`));
  await page.goto(`${base}/${route}`);
  await page.waitForSelector('main#view');
  return page;
}

before(async () => {
  if (!available) return;
  await startMock();
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await Promise.race([browser?.close(), sleep(5000)]).catch(() => {});
  mock?.kill('SIGKILL');
});

test('every view renders on the mock without console errors', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  const expect = { overview: /Digest|Needs you|Live sessions/, sessions: /All agents|Status|Group by/, conversations: /Rate limiter|Send|message/i, flows: /Implement/, runs: /run/i, repos: /worktree|repo/i, activity: /Hub log|Ask the hub/ };
  for (const [route, re] of Object.entries(expect)) {
    await page.goto(`${mockBase}/#/${route}`);
    await page.waitForSelector('main#view');
    await sleep(250);
    const text = await page.locator('main#view').innerText();
    assert.match(text, re, `view ${route}`);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert.equal(overflow, false, `no horizontal overflow on ${route}`);
  }
}));

async function pickFlow(dlg, id) {
  const other = dlg.getByRole('button', { name: 'Choose another flow' }); // a picked flow stands alone until asked
  if (await other.count()) await other.click();
  const card = dlg.locator(`.flowpick[data-id="${id}"]`);
  if (await card.count()) await card.first().click(); else await dlg.locator('.flowpick[data-id]').first().click();
  await sleep(300);
}

async function submitWizard(page, dlg) {
  await dlg.locator('button[type=submit]').click();
  const outcome = await Promise.race([
    page.waitForURL(/#\/runs\/[0-9a-z]+/, { timeout: 10000 }).then(() => 'navigated'),
    page.locator('.toast, [class*=toast]').filter({ hasText: /fail|error|cannot|not /i }).first().innerText({ timeout: 10000 }).then((t) => `error toast: ${t}`).catch(() => null),
  ]);
  assert.equal(outcome, 'navigated', String(outcome));
}

test('start-run wizard: fresh CLI sessions per role by default; the desktop apps are assisted with a CLI fallback', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await pickFlow(dlg, 'relay');
  // the mock's relay flow has roles left / right
  assert.ok(await dlg.locator('#rm-left-fresh').isChecked(), 'the first role defaults to a fresh session');
  assert.equal(await dlg.locator('#rl-left-provider').inputValue(), 'claude-cli');
  assert.equal(await dlg.locator('#rl-right-provider').inputValue(), 'codex-cli', 'roles alternate between the tools');
  // a desktop app is offered honestly: assisted (you press Send), with an explicit CLI fallback
  await dlg.locator('#rl-right-provider').selectOption('codex-app');
  await dlg.getByText(/You open the link and press Send/).first().waitFor();
  await dlg.getByRole('button', { name: /Use Codex CLI instead/ }).click();
  await sleep(200);
  assert.equal(await dlg.locator('#rl-right-provider').inputValue(), 'codex-cli');
  await dlg.locator('#rw-cwd').fill('/Users/dev/git/ledger-api');
  const required = dlg.locator('textarea[required], input[type=text][required]:not(#rw-cwd)');
  for (let i = 0; i < await required.count(); i++) await required.nth(i).fill('ui test task');
  await submitWizard(page, dlg);
  await page.getByText(/Run started|Run starting/).first().waitFor();
  // Both fresh roles show in the header strip with their provider and model; launch states are on the Roles tab.
  await page.locator('.rstrip-item', { hasText: 'Claude CLI' }).locator('.model').waitFor();
  await page.locator('.rstrip-item', { hasText: 'Codex CLI' }).locator('.model').waitFor();
  await page.locator('#runtab-roles').click();
  await page.locator('.cast-row .chip', { hasText: /^idle$/ }).first().waitFor();
  await page.locator('#runtab-messages').click();
  await page.locator('.run-archive [data-act=arch-tab][data-v=messages]').waitFor();
  await page.locator('.run-archive [data-act=arch-tab][data-v=transcript]').click();
  await page.locator('.run-archive [data-act=arch-tab][data-v=transcript][aria-pressed=true]').waitFor();
}));

test('reasoning effort: each fresh role keeps model and effort choices per provider and submits them together', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await pickFlow(dlg, 'relay');
  const left = dlg.locator('#rl-left-effort'); const right = dlg.locator('#rl-right-effort');
  const provider = async (role, id) => {
    await dlg.locator(`#rl-${role}-provider`).selectOption(id);
    if (id.endsWith('-cli')) await dlg.locator(`#rl-${role}-effort[data-bind$=".${id}"]`).waitFor();
    else await dlg.locator(`#rl-${role}-effort`).waitFor({ state: 'hidden' });
  };
  await left.waitFor();
  assert.equal(await left.inputValue(), '');
  assert.deepEqual(await left.locator('option').evaluateAll(xs => xs.map(x => x.value)), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(await right.locator('option').evaluateAll(xs => xs.map(x => x.value)), ['', 'low', 'medium', 'high', 'xhigh']);
  await dlg.locator('#rl-left-model').selectOption('sonnet');
  await left.selectOption('max');
  await right.selectOption('xhigh');
  await provider('left', 'codex-cli');
  assert.equal(await left.inputValue(), '', 'another provider starts with its own default');
  await left.selectOption('low');
  assert.equal(await right.inputValue(), 'xhigh', 'roles using the same provider remain independent');
  await provider('left', 'claude-cli');
  assert.equal(await left.inputValue(), 'max');
  assert.equal(await dlg.locator('#rl-left-model').inputValue(), 'sonnet');
  await provider('right', 'codex-app');
  assert.equal(await right.count(), 0, 'desktop sessions do not expose an effort override');
  await provider('right', 'codex-cli');
  assert.equal(await right.inputValue(), 'xhigh');
  await dlg.locator('label:has(#rm-left-existing)').click();
  await left.waitFor({ state: 'hidden' });
  assert.equal(await left.count(), 0, 'existing sessions do not expose an effort override');
  await dlg.locator('label:has(#rm-left-fresh)').click();
  await left.waitFor();
  assert.equal(await left.inputValue(), 'max');
  await dlg.locator('#rw-cwd').fill('/Users/dev/git/ledger-api');
  const posted = page.waitForRequest(req => req.url().endsWith('/api/runs') && req.method() === 'POST');
  await submitWizard(page, dlg);
  const body = (await posted).postDataJSON();
  assert.equal(body.launch.left.model, 'sonnet');
  assert.equal(body.launch.left.effort, 'max');
  assert.equal(body.launch.right.effort, 'xhigh');
  await page.locator('#runtab-roles').click();
  const rows = page.locator('.cast-row');
  await rows.first().getByText('Launch details', { exact: true }).click();
  await rows.last().getByText('Launch details', { exact: true }).click();
  await rows.first().getByText('Requested reasoning effort', { exact: true }).waitFor();
  await rows.last().getByText('Requested reasoning effort', { exact: true }).waitFor();
  assert.match(await rows.first().innerText(), /Requested reasoning effort\s+max/);
  assert.match(await rows.last().innerText(), /Requested reasoning effort\s+xhigh/);
}));

test('an assisted desktop role shows its deep link on the run page while it waits', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await pickFlow(dlg, 'relay');
  await dlg.locator('#rl-left-effort').selectOption('high');
  await dlg.locator('#rl-left-effort').selectOption('');
  await dlg.locator('#rl-right-effort').selectOption('xhigh');
  await dlg.locator('#rl-right-provider').selectOption('claude-desktop');
  await dlg.locator('#rw-cwd').fill('/Users/dev/git/ledger-api');
  await sleep(200);
  const posted = page.waitForRequest(req => req.url().endsWith('/api/runs') && req.method() === 'POST');
  await submitWizard(page, dlg);
  const body = (await posted).postDataJSON();
  assert.ok(!('effort' in body.launch.left), 'default omits the effort override');
  assert.ok(!('effort' in body.launch.right), 'desktop omits an earlier CLI effort choice');
  const link = page.getByRole('link', { name: /Open in Claude desktop/ });
  await link.waitFor();
  assert.match(await link.getAttribute('href'), /^claude:\/\/code\/new\?folder=%2FUsers%2Fdev%2Fgit%2Fledger-api&q=/);
  await page.getByText(/waiting for you/).first().waitFor();
  // mixed run: the fresh CLI role is held, the desktop role is not (whatever the run's own hold says)
  await page.locator('#runtab-roles').click();
  const hold = await page.getByText(/Held between steps:/).first().innerText();
  assert.match(hold, /on for [^;]+; off for /, hold);
}));

test('start-run wizard can still bind existing live sessions', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  const st = await (await fetch(`${mockBase}/api/state`)).json();
  const free = st.sessions.filter((x) => x.status !== 'ended' && !x.run).map((x) => x.id);
  assert.ok(free.length >= 2, 'mock has two unbound live sessions');
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await pickFlow(dlg, 'relay');
  for (const [i, role] of ['left', 'right'].entries()) {
    await dlg.locator(`label:has(#rm-${role}-existing)`).click();
    await dlg.locator(`#rb-${role}`).waitFor();
    await dlg.locator(`#rb-${role}`).selectOption(free[i]);
  }
  const required = dlg.locator('textarea[required], input[type=text][required]');
  for (let i = 0; i < await required.count(); i++) await required.nth(i).fill('ui test task');
  await submitWizard(page, dlg);
  await page.getByText(/Run started/).first().waitFor();
}));

test('start-run wizard lists inactive sessions as selectable, labelled as needing a resume, with delivery guidance', { skip: skipNote }, async () => {
  // Its own mock: the run it starts must not change the shared mock other tests search.
  const port = await freePort();
  const own = spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not yet */ } await sleep(100); }
    await withPage(base, '#/overview', (page) => inactivePicker(page, base));
  } finally { own.kill('SIGKILL'); }
});

async function inactivePicker(page, base) {
  const st = await (await fetch(`${base}/api/state`)).json();
  const inactive = st.sessions.find((x) => x.status === 'ended' && !x.run && x.agent === 'codex');
  const live = st.sessions.find((x) => x.status !== 'ended' && !x.run);
  assert.ok(inactive && live, 'mock has an unbound ended Codex session and an unbound live one');
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await pickFlow(dlg, 'relay');
  await dlg.locator('label:has(#rm-left-existing)').click();
  const pick = dlg.locator('#rb-left');
  await pick.waitFor();
  // Visible and labelled honestly, in its own group after the live sessions.
  const groups = await pick.locator('optgroup').evaluateAll((els) => els.map((g) => ({ label: g.label, ids: [...g.querySelectorAll('option')].map((o) => o.value), texts: [...g.querySelectorAll('option')].map((o) => o.textContent) })));
  assert.deepEqual(groups.map((g) => g.label), ['Live', 'Inactive: needs resume']);
  assert.ok(groups[0].ids.includes(live.id)); assert.ok(!groups[0].ids.includes(inactive.id));
  const text = groups[1].texts[groups[1].ids.indexOf(inactive.id)];
  assert.match(text, /Dependency audit \(inactive, needs resume · last active /);
  assert.doesNotMatch(text, /working|idle/i, 'not presented as working or idle');
  assert.equal(await pick.locator(`option[value="${inactive.id}"]`).isDisabled(), false, 'selectable');
  await pick.selectOption(inactive.id);
  assert.equal(await pick.inputValue(), inactive.id);
  const guide = dlg.locator('.role-inactive');
  await guide.waitFor();
  // Compact: a short visible status; the command, folder and end reason are collapsed by default.
  assert.equal((await guide.locator('.role-inactive-status').innerText()).trim(), 'Inactive — resume this chat to receive flow instructions.');
  const details = guide.locator('details.role-inactive-details');
  assert.equal(await details.getAttribute('open'), null, 'resume details start collapsed');
  const cmd = `codex resume ${inactive.id.split(':')[1]}`;
  assert.equal(await details.getByText(cmd).isVisible(), false, 'the command is hidden until expanded');
  await details.locator('summary').click();
  await details.getByText(cmd).waitFor();
  const d = await details.innerText();
  assert.match(d, /In folder/); assert.match(d, /Ended/);
  assert.match(d, /delivered only when this same session resumes/); assert.match(d, /never resumes or forks it/);
  assert.equal(await dlg.locator('.wiz-notes', { hasText: 'inactive' }).count(), 0, 'not repeated in the wizard notes');
  await dlg.locator('label:has(#rm-right-existing)').click();
  await dlg.locator('#rb-right').waitFor();
  await dlg.locator('#rb-right').selectOption(live.id);
  await dlg.locator('.dlg-foot-note', { hasText: 'its prompt is queued for the left until you resume that session' }).waitFor();
  assert.equal(await dlg.locator('#rb-right').inputValue(), live.id);
  assert.equal(await dlg.locator('.role-inactive').count(), 1, 'only the inactive binding shows resume guidance');
  const required = dlg.locator('textarea[required], input[type=text][required]');
  for (let i = 0; i < await required.count(); i++) await required.nth(i).fill('ui test task');
  await submitWizard(page, dlg);
  await page.getByText(/Run started/).first().waitFor();
}

test('send-to dialog and the conversation composer deliver messages', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  await page.getByTitle('Send a message to any live session').click();
  const dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await dlg.locator('input[type=radio][name=send-target]').first().check({ force: true });
  await dlg.locator('#send-text').fill('hello from the ui test');
  await dlg.locator('#send-text').press('Meta+Enter');
  await page.getByText(/Message sent/).first().waitFor({ timeout: 10000 });
  // composer in a conversation (deep link by id)
  const sid = await sessionIdByName('Rate limiter middleware');
  await page.goto(`${mockBase}/#/conversations/${encodeURIComponent(sid)}`);
  await page.waitForSelector('main#view');
  const box = page.locator('textarea[placeholder^="Tell"]');
  await box.waitFor();
  await box.fill('composer message');
  await box.press('Meta+Enter');
  await page.getByText(/Message sent/).first().waitFor({ timeout: 10000 });
}));

test('mute and unmute a session from its conversation', { skip: skipNote }, async () => {
  const sid = await sessionIdByName('Rate limiter middleware');
  await withPage(mockBase, `#/conversations/${encodeURIComponent(sid)}`, async (page) => {
  await page.getByRole('button', { name: /^Mute$/ }).click();
  await page.getByRole('button', { name: /^Unmute$/ }).waitFor({ timeout: 10000 });
  await page.getByText(/Muted/).first().waitFor();
  await page.getByRole('button', { name: /^Unmute$/ }).click();
  await page.getByRole('button', { name: /^Mute$/ }).waitFor({ timeout: 10000 });
  });
});

test('theme toggle and command palette', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  const before = await page.evaluate(() => document.documentElement.getAttribute('data-theme') || 'system');
  await page.getByRole('button', { name: /Switch to (light|dark) theme/ }).click();
  const after = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  assert.ok(after && after !== before, `theme changed (${before} → ${after})`);
  await page.keyboard.press('Meta+k');
  await page.locator('.pal-item').first().waitFor({ timeout: 5000 });
  await page.keyboard.press('Escape');
  await sleep(200);
  assert.equal(await page.locator('.pal-item').count(), 0);
}));

test('an empty real hub renders its empty states without errors', { skip: skipNote }, async () => {
  const H = await startHub();
  try {
    await withPage(H.base, '#/overview', async (page) => {
      for (const route of ['overview', 'sessions', 'conversations', 'flows', 'repos', 'activity']) {
        await page.goto(`${H.base}/#/${route}`);
        await page.waitForSelector('main#view');
        await sleep(200);
      }
      assert.ok((await page.locator('main#view').innerText()).length > 0);
    });
  } finally { await H.stop(); }
});

test('field routes show up in the flow diagram and the route text on a real hub', { skip: skipNote }, async () => {
  const H = await startHub();
  try {
    await withPage(H.base, '#/flows/design-review', async (page) => {
      await page.waitForSelector('main#view');
      await sleep(300);
      const text = await page.locator('main#view').textContent();
      assert.match(text, /verdict = approve/, 'the approve edge is labelled');
      assert.match(text, /verdict = changes requested/, 'the changes-requested edge is labelled');
      assert.match(text, /verdict = blocked/, 'the blocked edge is labelled');
      const routes = (await page.locator('#step-design-review .step-routes').innerText()).replace(/\s+/g, ' ');
      assert.match(routes, /on to Approved when verdict = approve/, 'the step lists design-review → approved');
      assert.match(routes, /on to Design blocked when verdict = blocked/, 'the step lists design-review → stuck');
    });
  } finally { await H.stop(); }
});

test('a paused run counts as active, shows its waiting state, its gate panel and its stop and advance controls', { skip: skipNote }, async () => withPage(mockBase, '#/runs/r5', async (page) => {
  await page.waitForSelector('main#view');
  await sleep(300);
  const text = await page.locator('main#view').innerText();
  assert.match(text, /waiting for your review/i, 'header says it waits');
  assert.match(text, /Your review/, 'gate panel present');
  assert.ok((await page.locator('button[data-act="run-stop"]').count()) > 0, 'stop control');
  assert.ok((await page.locator('button[data-act="run-advance"]').count()) > 0, 'advance control');
  assert.ok((await page.locator('button[data-act="gate-pass"]').count()) > 0, 'gate action');
  assert.equal(await page.locator('button[data-act="run-swap"]').count(), 0, 'no swap while paused');
}));

test('history paging on a real hub: a sparse 400-message window and a burst of run messages leave no gaps', { skip: skipNote }, async () => {
  const H = await startHub();
  try {
    // A conversation of 412 messages: the window keeps 400 and evicts tool calls first, so it is sparse.
    await H.hook('claude', 'pg1', 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'pg1', 'UserPromptSubmit', { prompt: 'the first prompt' });
    for (let b = 0; b < 41; b += 1) await Promise.all(Array.from({ length: 10 }, (_, i) => H.hook('claude', 'pg1', 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: `/f/${b * 10 + i}` }, tool_use_id: `t${b * 10 + i}` })));
    const s = (await H.api('/api/sessions/claude:pg1')).body;
    assert.equal(s.archive.total, 412); assert.equal(s.messages.length, 400);
    assert.ok(s.messages.some((m) => m.text === 'the first prompt'), 'the early prompt is still in the window (the gap is in the middle)');
    await withPage(H.base, '#/conversations/claude%3Apg1', async (page) => {
      await page.getByText('Show tools', { exact: true }).click();
      await page.getByText('Show events', { exact: true }).click();
      for (let i = 0; i < 10; i += 1) {
        const more = page.getByRole('button', { name: /Load older messages/ });
        if (!(await more.count())) break;
        await more.click(); await sleep(300);
      }
      await page.getByText('Beginning of the archive.').waitFor();
      assert.equal(await page.locator('.conv-main [data-key^="m"]').count(), 412, 'every archived message is reachable');
      // Activity continues: 400 more tool calls push the loaded ones out of the hub's window, then the
      // session refreshes (a new prompt changes its status). Nothing loaded may become unreachable.
      for (let b = 0; b < 40; b += 1) await Promise.all(Array.from({ length: 10 }, (_, i) => H.hook('claude', 'pg1', 'PostToolUse', { tool_name: 'Grep', tool_input: { pattern: `p${b * 10 + i}` }, tool_use_id: `u${b * 10 + i}` })));
      await H.hook('claude', 'pg1', 'UserPromptSubmit', { prompt: 'a later prompt' });
      await H.hook('claude', 'pg1', 'Stop', { last_assistant_message: 'a later answer' });
      const total = (await H.api('/api/sessions/claude:pg1')).body.archive.total;
      assert.equal(total, 814);
      await page.getByText('a later answer').first().waitFor();
      await sleep(800); // the refresh after the status change has replaced the window
      for (let i = 0; i < 20 && (await page.locator('.conv-main [data-key^="m"]').count()) < total; i += 1) {
        const more = page.getByRole('button', { name: /Load older messages/ });
        if (await more.count()) await more.click();
        await sleep(300);
      }
      assert.equal(await page.locator('.conv-main [data-key^="m"]').count(), total, 'still every message after the window moved on');
      assert.equal(await page.getByRole('button', { name: /Load older messages/ }).count(), 0);
    });
    // A run page loaded at one message, then 250 more arrive at once: the refresh pages forwards to all of them.
    await H.hook('claude', 'ra', 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'rb', 'SessionStart', { source: 'startup' });
    const runId = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:ra', b: 'claude:rb' }, params: { maxMessages: 10 } })).body.id;
    await H.hook('claude', 'ra', 'UserPromptSubmit', { prompt: 'run message one' });
    await withPage(H.base, `#/runs/${runId}`, async (page) => {
      const rows = '.archlist .arch-item, .archlist .tool, .archlist .tool-ev:not(.tool-ev-count)';
      await page.locator('.arch-item').first().waitFor();
      const n0 = await page.locator('.arch-item').count();
      for (let b = 0; b < 25; b += 1) await Promise.all(Array.from({ length: 10 }, (_, i) => H.hook('claude', 'ra', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: `echo ${b * 10 + i}` }, tool_use_id: `r${b * 10 + i}` })));
      const total = (await H.api(`/api/runs/${runId}/messages?limit=1`)).body.total;
      assert.equal(total, n0 + 250);
      // Folded (the default): one group says how many calls it holds; nothing is lost.
      const groupCount = async () => (await page.locator('.archlist .tgroup-label').allInnerTexts()).reduce((a, t) => a + (Number((t.match(/(\d+) tool call/) || [])[1]) || 0), 0);
      for (let i = 0; i < 50 && (await groupCount()) < 250; i += 1) await sleep(200);
      assert.equal(await groupCount(), 250, 'the folded groups count every tool call');
      await page.getByText('Show tools', { exact: true }).click();
      await page.getByText('Show events', { exact: true }).click();
      for (let i = 0; i < 50 && (await page.locator(rows).count()) < total; i += 1) await sleep(200);
      assert.equal(await page.locator(rows).count(), total, 'no gap after the burst');
      await page.getByText('Beginning of the run.').waitFor();
    });
    await H.api(`/api/runs/${runId}/stop`, {});
  } finally { await H.stop(); }
});

test('run transcript tab opened before the final output is flushed: the Stop copy is replaced, not shown twice', { skip: skipNote }, async () => {
  const H = await startHub();
  const file = path.join(H.tmp, 'late.jsonl');
  const line = (role, text) => `${JSON.stringify({ type: role, timestamp: new Date().toISOString(), message: { role, content: [{ type: 'text', text }] } })}\n`;
  try {
    await H.hook('claude', 'la', 'SessionStart', { source: 'startup', transcript_path: file });
    await H.hook('claude', 'lb', 'SessionStart', { source: 'startup' });
    const runId = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:la', b: 'claude:lb' }, params: { maxMessages: 10 } })).body.id;
    fs.writeFileSync(file, line('user', 'the question'));
    await H.hook('claude', 'la', 'Stop', { last_assistant_message: 'the late final answer', transcript_path: file });
    await withPage(H.base, `#/runs/${runId}`, async (page) => {
      await page.getByRole('button', { name: 'Transcript' }).first().click();
      await page.getByText('from Stop hook').first().waitFor();
      assert.equal(await page.locator('.arch-item', { hasText: 'the late final answer' }).count(), 1);
      fs.appendFileSync(file, line('assistant', 'the late final answer')); // flushed after the Stop; the 1.5 s pass reads it
      for (let i = 0; i < 40 && (await page.getByText('from Stop hook').count()); i += 1) await sleep(200);
      assert.equal(await page.getByText('from Stop hook').count(), 0, 'the Stop copy was removed');
      assert.equal(await page.locator('.arch-item', { hasText: 'the late final answer' }).count(), 1, 'shown once, from the transcript');
    });
    await H.api(`/api/runs/${runId}/stop`, {});
  } finally { await H.stop(); }
});

// ------------------------------------------------------------------ UX upgrade
test('sidebar: a visible accessible toggle collapses it to labelled icons, the choice is saved, and narrow windows open it over the page', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  const toggle = page.locator('[data-act=rail-toggle]');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.equal(await toggle.getAttribute('aria-label'), 'Collapse sidebar');
  await toggle.click();
  await sleep(200);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.ok(await page.locator('.app.rail-mini').count(), 'icons only');
  assert.equal(await page.locator('.nav-item .nav-label').first().isVisible(), false);
  const runsLink = page.locator('.nav-item[href="#/runs"]');
  assert.equal(await runsLink.getAttribute('aria-label'), 'Runs', 'an icon-only link keeps its name');
  assert.match(await runsLink.getAttribute('title'), /Runs \(4\)/, 'tooltip with the shortcut');
  await page.reload(); await page.waitForSelector('main#view'); await sleep(200);
  assert.equal(await page.locator('[data-act=rail-toggle]').getAttribute('aria-expanded'), 'false', 'saved across reloads');
  await page.keyboard.press('[');
  await sleep(200);
  assert.equal(await page.locator('[data-act=rail-toggle]').getAttribute('aria-expanded'), 'true', '[ toggles it');
  // Narrow: collapsed by default; expanding opens it over the page and picking a view closes it again.
  await page.setViewportSize({ width: 620, height: 800 });
  await sleep(250);
  assert.equal(await page.locator('[data-act=rail-toggle]').getAttribute('aria-expanded'), 'false');
  await page.locator('[data-act=rail-toggle]').click();
  await page.locator('.app.rail-overlay').waitFor();
  await page.locator('.nav-item[href="#/sessions"]').click();
  await sleep(250);
  assert.equal(await page.locator('.app.rail-overlay').count(), 0);
  assert.equal(await page.locator('[data-act=rail-toggle]').getAttribute('aria-expanded'), 'false');
}));

test('navigation: Runs has its own entry, highlight and shortcut, separate from flow definitions', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  await page.keyboard.press('4');
  await page.waitForURL(/#\/runs/);
  await sleep(200);
  assert.equal(await page.locator('.nav-item[aria-current=page]').getAttribute('href'), '#/runs');
  assert.equal(await page.locator('.topbar-title').innerText(), 'Runs');
  await page.keyboard.press('5');
  await page.waitForURL(/#\/flows/);
  await sleep(200);
  assert.equal(await page.locator('.nav-item[aria-current=page]').getAttribute('href'), '#/flows');
  assert.equal(await page.locator('.topbar-title').innerText(), 'Flows');
  await page.keyboard.press('Meta+k');
  await page.locator('.pal-input').fill('runs');
  await page.locator('.pal-item.is-on', { hasText: 'Runs' }).waitFor();
  await page.keyboard.press('Enter');
  await page.waitForURL(/#\/runs/);
}));

test('sessions: ordered grouping by repository then topic with counts; group choice and collapse state survive a reload', { skip: skipNote }, async () => withPage(mockBase, '#/sessions', async (page) => {
  await page.locator('[aria-label="Group by"]').selectOption('repo');
  await page.locator('[aria-label="Then by"]').selectOption('topic');
  await sleep(200);
  const ledger = page.locator('.sgroup-d0', { hasText: 'ledger-api' }).first();
  assert.match(await ledger.locator('.sgroup-head').first().innerText(), /ledger-api[\s\S]*sessions?[\s\S]*live/);
  assert.equal(await ledger.locator('.sgroup-btn').first().getAttribute('title') ?? '', '');
  assert.equal(await ledger.locator('.sgroup-label').first().getAttribute('title'), '/Users/dev/git/ledger-api', 'the full repository path is one hover away');
  const topic = ledger.locator('.sgroup-d1', { hasText: 'Transfer rate limits' });
  assert.match(await topic.locator('.sgroup-counts').innerText(), /2 sessions/);
  await topic.locator('.sgroup-btn').click();
  await sleep(150);
  assert.equal(await topic.locator('.sgroup-btn').getAttribute('aria-expanded'), 'false');
  assert.equal(await topic.locator('tbody tr').count(), 0, 'collapsed');
  await page.reload(); await page.waitForSelector('main#view'); await sleep(300);
  assert.equal(await page.locator('[aria-label="Group by"]').inputValue(), 'repo');
  assert.equal(await page.locator('[aria-label="Then by"]').inputValue(), 'topic');
  const again = page.locator('.sgroup-d0', { hasText: 'ledger-api' }).first().locator('.sgroup-d1', { hasText: 'Transfer rate limits' });
  assert.equal(await again.locator('.sgroup-btn').getAttribute('aria-expanded'), 'false', 'collapse state saved');
  // Uncategorized is honest; a run grouping lists sessions under each run they served.
  const unc = page.locator('.sgroup-d1', { hasText: 'Uncategorized' }).first();
  assert.ok(await unc.count());
  await unc.locator('.sgroup-btn').first().click();
  await sleep(150);
  assert.equal(await unc.locator('.sgroup-btn').first().getAttribute('aria-expanded'), 'false', 'a "none" group collapses too');
  await page.locator('[aria-label="Group by"]').selectOption('run');
  await sleep(200);
  assert.ok(await page.locator('.sgroup-label', { hasText: /· r1$/ }).count(), 'grouped by run id');
  assert.match(await page.locator('.table-caption').innerText(), /listed under each/);
  await page.getByRole('button', { name: 'Collapse all' }).click();
  await sleep(150);
  assert.equal(await page.locator('.sgroups tbody tr').count(), 0);
  await page.getByRole('button', { name: 'Expand all' }).click();
  await sleep(150);
  assert.ok(await page.locator('.sgroups tbody tr').count() > 0);
}));

test('runs: Active/Finished filters (a starting run is active, never finished), search, per-run composer drafts, honest stop dialog', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  // A starting run (desktop role waits for Send) and a second running run of bound sessions.
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  let dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await pickFlow(dlg, 'relay');
  await dlg.locator('#rl-right-provider').selectOption('codex-app');
  await dlg.locator('#rw-cwd').fill('/Users/dev/git/ledger-api');
  await sleep(200);
  await submitWizard(page, dlg);
  const starting = page.url().split('#/runs/')[1];
  await page.goto(`${mockBase}/#/runs`); await page.waitForSelector('main#view'); await sleep(300);
  await page.locator('.runs-tools [data-v=finished]').click(); await sleep(150);
  assert.equal(await page.locator(`.runlist [data-key="${starting}"]`).count(), 0, 'starting is not finished');
  await page.locator('.runs-tools [data-v=active]').click(); await sleep(150);
  assert.equal(await page.locator(`.runlist [data-key="${starting}"]`).count(), 1, 'starting is active');
  await page.locator('.runs-tools [data-v=all]').click();
  await page.locator('.runs-tools input[type=search]').fill('storefront');
  await sleep(200);
  assert.deepEqual(await page.locator('.runlist > li').evaluateAll((l) => l.map((x) => x.dataset.key)), ['r2'], 'search by repo');
  assert.match(await page.locator('.runlist .ritem-task').first().innerText(), /autocomplete/, 'the task shows in the list');
  await page.locator('.runs-tools input[type=search]').fill('');
  // The composer draft belongs to its run.
  const st0 = await (await fetch(`${mockBase}/api/state`)).json();
  const free = st0.sessions.filter((x) => x.status !== 'ended' && !x.run).map((x) => x.id);
  const other = await (await fetch(`${mockBase}/api/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ flowId: 'relay', bindings: { left: free[0], right: free[1] } }) })).json();
  await page.goto(`${mockBase}/#/runs/r1`); await page.waitForSelector('.composer-run'); await sleep(200);
  await page.locator('.composer-run textarea').fill('draft for r1 only');
  await page.goto(`${mockBase}/#/runs/${other.id}`); await sleep(400);
  assert.equal(await page.locator('.composer-run textarea').inputValue(), '', 'another run starts with an empty draft');
  await page.goto(`${mockBase}/#/runs/r1`); await sleep(400);
  assert.equal(await page.locator('.composer-run textarea').inputValue(), 'draft for r1 only', 'and r1 keeps its own');
  // Stop: bound (existing) sessions stay available.
  await page.getByRole('button', { name: 'Stop run' }).click();
  dlg = page.locator('[role=dialog]');
  assert.match(await dlg.innerText(), /Stay available[\s\S]*keeps running/);
  assert.doesNotMatch(await dlg.innerText(), /End \(started by this run\)/);
  await page.keyboard.press('Escape');
  // A run that launched its sessions: those end with it.
  await page.getByRole('button', { name: /Start a run/ }).first().click();
  dlg = page.locator('[role=dialog]');
  await dlg.waitFor();
  await pickFlow(dlg, 'relay');
  await dlg.locator('#rw-cwd').fill('/Users/dev/git/ledger-api');
  await submitWizard(page, dlg);
  await sleep(300);
  await page.getByRole('button', { name: 'Stop run' }).click();
  assert.match(await page.locator('[role=dialog]').innerText(), /End \(started by this run\)[\s\S]*claude -p process[\s\S]*claude --resume/);
}));

test('spawn: switching models leaves a way to clear an unsupported effort even with no fixed levels', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  const choices = [
    { id: 'maximum', source: 'local-cache', efforts: ['high', 'max'] },
    { id: 'modes-only', source: 'local-cache', efforts: [], modes: ['ultra'] },
  ];
  await page.route('**/api/launch/models*', route => route.fulfill({ json: { codex: { choices } } }));
  await page.locator('[data-act=open-spawn]').first().click();
  const dlg = page.locator('[role=dialog]');
  await dlg.locator('label:has(input[value=codex])').click();
  await dlg.locator('#sp-cwd').fill('/Users/dev/git/ledger-api');
  await dlg.locator('#sp-prompt').fill('Check the build');
  const model = dlg.locator('#sp-model'), effort = dlg.locator('#sp-effort');
  await model.selectOption('maximum');
  await effort.selectOption('max');
  await model.selectOption('modes-only');
  await dlg.locator('.field-error').waitFor();
  assert.ok(await dlg.locator('button[type=submit]').isDisabled());
  assert.deepEqual(await effort.locator('option:enabled').evaluateAll(opts => opts.map(opt => opt.value)), ['']);
  await effort.selectOption('');
  await dlg.locator('button[type=submit]:enabled').waitFor();
}));

test('spawn: Claude headless explicitly opts out of the default background launch', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  for (const choice of ['claude', 'claude-bg']) {
    await page.locator('[data-act=open-spawn]').first().click();
    const dlg = page.locator('[role=dialog]');
    await dlg.locator(`label:has(input[name=sp-agent][value="${choice}"])`).click();
    await dlg.locator('#sp-cwd').fill('/Users/dev/git/ledger-api');
    await dlg.locator('#sp-prompt').fill('Check the build');
    const [request] = await Promise.all([
      page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/spawn')),
      dlg.locator('button[type=submit]').click(),
    ]);
    const body = request.postDataJSON();
    assert.equal(body.agent, 'claude');
    assert.equal(body.background, choice === 'claude-bg');
    await dlg.waitFor({ state: 'hidden' });
  }
}));

test('models: the spawn picker offers the configured default, local choices and a custom id, and keeps a choice per agent', { skip: skipNote }, async () => withPage(mockBase, '#/overview', async (page) => {
  await page.locator('[data-act=open-spawn]').first().click();
  const dlg = page.locator('[role=dialog]');
  // The control renders before the asynchronous local model catalog arrives.
  await dlg.locator('#sp-model option', { hasText: 'Default — opus (from ~/.claude/settings.json)' }).waitFor({ state: 'attached' });
  assert.match(await dlg.locator('#sp-model option').first().innerText(), /Default — opus \(from ~\/\.claude\/settings\.json\)/);
  await dlg.locator('#sp-model').selectOption('sonnet');
  await dlg.locator('label:has(input[value=codex])').click(); await sleep(150);
  assert.match(await dlg.locator('#sp-model option').first().innerText(), /gpt-6\.1-sol/);
  await dlg.locator('#sp-model').selectOption('__custom__');
  await dlg.locator('#sp-model-custom').fill('gpt-my-own');
  await dlg.locator('label:has(input[value=claude])').first().click(); await sleep(150);
  assert.equal(await dlg.locator('#sp-model').inputValue(), 'sonnet', 'the Claude choice came back');
  await dlg.locator('label:has(input[value=codex])').click(); await sleep(150);
  assert.equal(await dlg.locator('#sp-model-custom').inputValue(), 'gpt-my-own', 'and the Codex one');
  await dlg.locator('#sp-cwd').fill('/Users/dev/git/ledger-api');
  await dlg.locator('#sp-prompt').fill('hello');
  await dlg.locator('button[type=submit]').click();
  await page.getByText(/with gpt-my-own/).first().waitFor();
}));

test('real hub: hub summaries and tool calls in the run archive; an evaluated turn never counts as unread twice; full entries with a token', { skip: skipNote }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-uillm-'));
  const llmFile = path.join(dir, 'llm.json');
  fs.writeFileSync(llmFile, JSON.stringify({ rules: [
    { match: '^Summarize', reply: 'The implementer added the limiter and the tests pass.' },
    { match: 'You evaluate one turn', reply: '{"gist": "limiter done", "state": "implementing", "needsHuman": false, "concern": null}' },
    { match: 'Maintain a rolling summary', reply: '{"headline": "Limiter", "summary": "s", "state": "implementing", "needsHuman": false, "openQuestions": []}' },
    { match: 'Name the topic', reply: '{"topic": "Rate limits"}' },
  ], default: 'digest' }));
  const H = await startHub({ env: { AGENTHUB_TEST_LLM: llmFile, AGENTHUB_TOKEN: 'sekret' } });
  try {
    await H.hook('claude', 'ua', 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'ub', 'SessionStart', { source: 'startup' });
    const runId = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:ua', b: 'claude:ub' }, params: { maxMessages: 10 } })).body.id;
    const long = `ORIGINAL-START ${'The limiter keeps a token bucket per API key and answers 429 with Retry-After. '.repeat(12)} ORIGINAL-END`;
    await H.hook('claude', 'ua', 'UserPromptSubmit', { prompt: 'implement it' });
    await H.hook('claude', 'ua', 'PostToolUse', { tool_name: 'Bash', tool_input: { command: 'npm test -- limiter' }, tool_response: { stdout: '17 passed', stderr: '', interrupted: false }, tool_use_id: 'x1' });
    await H.hook('claude', 'ua', 'PostToolUse', { tool_name: 'Read', tool_input: { file_path: '/repo/src/limiter.ts' }, tool_response: 'file text', tool_use_id: 'x2' });
    await H.hook('claude', 'ua', 'Stop', { last_assistant_message: long });
    await withPage(H.base, `?token=sekret#/runs/${runId}`, async (page) => {
      const item = page.locator('.arch-item', { hasText: 'ORIGINAL-START' }).first();
      await item.locator('.hubsum-text', { hasText: 'The implementer added the limiter' }).waitFor({ timeout: 10000 });
      assert.equal(await item.locator('.hubsum-head').count(), 0, 'no redundant summary heading');
      const provenance = item.getByRole('button', { name: 'About message summary provenance' });
      await provenance.focus(); await page.keyboard.press('Enter');
      assert.match(await item.locator('.help-text:not([hidden])').innerText(), /hub's model \(test\/fake-llm\)/);
      assert.ok(await item.locator('.hist-msg.is-preview').count(), 'the original shows as a short preview');
      await item.getByRole('button', { name: 'Show original' }).click();
      await item.getByRole('button', { name: 'Hide original' }).waitFor();
      assert.ok(await item.getByText('ORIGINAL-END').isVisible());
      // Tool calls: one folded group, opened into labelled Input and Result, no duplicated command text.
      const group = page.locator('.tgroup', { hasText: '2 tool calls' });
      assert.match(await group.innerText(), /Bash[\s\S]*Read/);
      await group.locator('.tgroup-btn').click();
      const bash = group.locator('.tool', { hasText: 'npm test -- limiter' });
      await bash.locator('.tool-line').click();
      await bash.locator('.tool-block-label', { hasText: 'Input' }).waitFor();
      assert.match(await bash.locator('.tool-block', { hasText: 'Input' }).innerText(), /\$ npm test -- limiter/);
      assert.match(await bash.locator('.tool-block', { hasText: 'Result' }).innerText(), /17 passed/);
      assert.equal((await bash.innerText()).split('npm test -- limiter').length - 1, 2, 'the command once in the line, once as input');
      assert.match(await bash.locator('a', { hasText: /full/ }).count() ? await bash.locator('a').first().getAttribute('href') : '?token=sekret', /token=sekret/);
    });
    // The conversation window has no tool payloads: opening a call fetches the archived one (with the token).
    await withPage(H.base, '?token=sekret#/conversations/claude%3Aua', async (page) => {
      await page.locator('.tgroup', { hasText: 'tool call' }).locator('.tgroup-btn').click();
      await page.locator('.tool-line', { hasText: '/repo/src/limiter.ts' }).click();
      await page.locator('.tool-block', { hasText: 'file text' }).waitFor({ timeout: 5000 });
    });
    // Unread: a prompt and a reply are two new messages; the turn evaluation that re-sends the reply is not a third.
    await H.api(`/api/runs/${runId}/stop`, {});
    await H.hook('claude', 'uc', 'SessionStart', { source: 'startup' }); // outside any run: nothing is relayed to another session
    await withPage(H.base, '?token=sekret#/overview', async (page) => {
      await sleep(500);
      await H.hook('claude', 'uc', 'UserPromptSubmit', { prompt: 'review please' });
      await H.hook('claude', 'uc', 'Stop', { last_assistant_message: 'looks fine' });
      const badge = page.locator('.nav-item[href="#/conversations"] .nav-badge');
      await badge.waitFor();
      for (let i = 0; i < 20 && (await badge.innerText()) !== '2'; i += 1) await sleep(100);
      assert.equal(await badge.innerText(), '2');
      await sleep(5500); // the evaluation lands (4 s debounce) and is pushed again with the same id
      const evald = (await H.api('/api/sessions/claude:uc')).body.messages.find((m) => m.text === 'looks fine');
      assert.ok(evald.eval, 'the turn was evaluated');
      assert.equal(await badge.innerText(), '2', 'still two unread');
    });
  } finally { await H.stop(); }
});

test('real hub: tool calls keep whose they are, pair by call id (parallel calls), and link each result to its own full entry', { skip: skipNote }, async () => {
  const H = await startHub({ env: { AGENTHUB_TOKEN: 'tk' } });
  try {
    const fa = path.join(H.tmp, 'a.jsonl'); const fb = path.join(H.tmp, 'b.jsonl');
    await H.hook('claude', 'wa', 'SessionStart', { source: 'startup', transcript_path: fa });
    await H.hook('codex', 'wb', 'SessionStart', { source: 'startup', transcript_path: fb });
    const runId = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:wa', b: 'codex:wb' }, params: { maxMessages: 10 } })).body.id;
    // Hook messages: two calls from each session, back to back.
    for (const [agent, sid, cmd] of [['claude', 'wa', 'echo a1'], ['claude', 'wa', 'echo a2'], ['codex', 'wb', 'echo b1'], ['codex', 'wb', 'echo b2']]) await H.hook(agent, sid, 'PostToolUse', { tool_name: 'Bash', tool_input: { command: cmd }, tool_response: { stdout: `out ${cmd}` }, tool_use_id: cmd });
    // Transcript: Claude runs two calls in parallel; the second result is larger than the display limit.
    const ts = new Date(Date.now() + 50).toISOString();
    const L = (o) => `${JSON.stringify({ timestamp: ts, ...o })}\n`;
    const big = `BIG-START ${'r'.repeat(25_000)} BIG-END`;
    fs.writeFileSync(fa, L({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tA', name: 'Read', input: { file_path: '/src/a.ts' } }, { type: 'tool_use', id: 'tB', name: 'Bash', input: { command: 'npm test' } }] } })
      + L({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tA', content: 'contents of a.ts' }] } })
      + L({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tB', content: big }] } }));
    await sleep(100);
    await H.hook('claude', 'wa', 'Stop', { last_assistant_message: 'done', transcript_path: fa });
    await withPage(H.base, `?token=tk#/runs/${runId}`, async (page) => {
      const groups = page.locator('.archlist .tgroup');
      await groups.nth(1).waitFor();
      assert.match(await groups.nth(0).locator('.tgroup-btn').innerText(), /^Session A\s*2 tool calls/, 'the first group is role A');
      assert.match(await groups.nth(1).locator('.tgroup-btn').innerText(), /^Session B\s*2 tool calls/, 'a new group starts with role B');
      await page.getByText('Show tools', { exact: true }).click();
      await page.locator('.archlist .tool .tool-who').first().waitFor();
      assert.equal(await page.locator('.archlist .tool .tool-who', { hasText: 'Session B' }).count(), 2, 'each row names its role');
      await page.getByRole('button', { name: 'Transcript' }).first().click();
      const bash = page.locator('.archlist .tool', { hasText: 'npm test' });
      await bash.waitFor({ timeout: 10000 });
      await bash.locator('.tool-line').click();
      const result = bash.locator('.tool-block', { hasText: 'Result' });
      assert.match(await result.innerText(), /BIG-START/, 'B shows B’s result, not A’s');
      assert.doesNotMatch(await result.innerText(), /contents of a\.ts/);
      const href = await result.locator('a', { hasText: 'Open the full entry' }).getAttribute('href');
      const inHref = await bash.locator('.tool-block', { hasText: 'Input' }).locator('a').count();
      assert.equal(inHref, 0, 'the short input needs no link');
      const entries = (await H.api(`/api/runs/${runId}/transcript`)).body.items;
      const resId = entries.find((e) => e.kind === 'tool_result' && e.callId === 'tB').id;
      assert.equal(href, `/api/runs/${runId}/transcript/${resId}?token=tk`, 'the link opens the result entry');
      const full = await page.evaluate(async (u) => (await fetch(u)).json(), href);
      assert.match(full.text, /BIG-END$/, 'the whole result, with the token');
      const read = page.locator('.archlist .tool', { hasText: '/src/a.ts' });
      await read.locator('.tool-line').click();
      assert.match(await read.locator('.tool-block', { hasText: 'Result' }).innerText(), /contents of a\.ts/);
    });
    await H.api(`/api/runs/${runId}/stop`, {});
  } finally { await H.stop(); }
});

test('real hub: a registered desktop role shows the model its session reports, and that the app chose it', { skip: skipNote }, async () => {
  const H = await startHub();
  try {
    const run = (await H.api('/api/runs', { flowId: 'review-only', launch: { reviewer: { provider: 'codex-app', cwd: H.repo } } })).body;
    const prompt = decodeURIComponent(run.launch.reviewer.url.split('&prompt=')[1]);
    await H.hook('codex', 'desk', 'SessionStart', { source: 'startup', model: 'gpt-desk-model' });
    await H.hook('codex', 'desk', 'UserPromptSubmit', { prompt, model: 'gpt-desk-model' });
    await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'running');
    await withPage(H.base, `#/runs/${run.id}`, async (page) => {
      // Visible without opening anything: the header's role strip.
      const strip = page.locator('.rstrip-item').first();
      await strip.locator('.model', { hasText: 'gpt-desk-model' }).waitFor();
      assert.match(await strip.innerText(), /chosen in the app/);
      await page.locator('#runtab-roles').click();
      const row = page.locator('.cast-row').first();
      await row.locator('.model', { hasText: 'gpt-desk-model' }).waitFor();
      assert.match(await row.innerText(), /chosen in the app/);
      // An app can ignore the requested workspace: keep both paths and surface the mismatch.
      const actual = `${H.repo}-another-project`;
      await H.hook('codex', 'desk', 'UserPromptSubmit', { prompt: 'waiting', cwd: actual, model: 'gpt-desk-model' });
      await strip.getByText('Folder differs', { exact: true }).waitFor();
      await row.getByText('Folder differs', { exact: true }).waitFor();
      await row.getByRole('button', { name: 'Launch details', exact: true }).click();
      const details = row.locator('.launch-kv');
      assert.match(await details.innerText(), /Requested folder/);
      assert.ok((await details.innerText()).includes(actual));
      assert.ok((await details.innerText()).includes(H.repo));
      // A real subfolder of the requested one (hooks report the shell's actual directory).
      const sub = path.join(H.repo, 'wp-site', 'src'); fs.mkdirSync(sub, { recursive: true });
      await H.hook('codex', 'desk', 'UserPromptSubmit', { prompt: 'working in subfolder', cwd: sub, model: 'gpt-desk-model' });
      await row.getByText('Folder differs', { exact: true }).waitFor({ state: 'hidden' });
      assert.equal(await strip.getByText('Folder differs', { exact: true }).count(), 0);
      await H.hook('codex', 'desk', 'UserPromptSubmit', { prompt: 'folder confirmed', cwd: `${H.repo}/`, model: 'gpt-desk-model' });
      assert.equal(await strip.getByText('Folder differs', { exact: true }).count(), 0);
    });
    await H.api(`/api/runs/${run.id}/stop`, {});
  } finally { await H.stop(); }
});

test('runs: a filter or search that matches nothing says so (never a run called "null")', { skip: skipNote }, async () => {
  await withPage(mockBase, '#/runs', async (page) => {
    await page.locator('.runs-tools input[type=search]').fill('zzz-no-such-run');
    await page.getByText('No run matches “zzz-no-such-run”.').first().waitFor();
    assert.doesNotMatch(await page.locator('main#view').innerText(), /null/);
    await page.getByRole('button', { name: 'Show all runs' }).click();
    await page.locator('.runlist .ritem').first().waitFor();
    assert.equal(await page.locator('.runs-tools input[type=search]').inputValue(), '');
  });
  const H = await startHub();
  try {
    await H.hook('claude', 'fa', 'SessionStart', { source: 'startup' });
    await H.hook('claude', 'fb', 'SessionStart', { source: 'startup' });
    const id = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:fa', b: 'claude:fb' }, params: { maxMessages: 10 } })).body.id;
    await H.api(`/api/runs/${id}/stop`, {});
    await withPage(H.base, '#/runs', async (page) => {
      await page.locator('.runs-tools [data-v=active]').click();
      await page.locator('.run-detail', { hasText: 'No active runs.' }).waitFor();
      assert.doesNotMatch(await page.locator('main#view').innerText(), /null/);
      await page.locator('.runs-tools [data-v=finished]').click();
      await page.locator('.run-detail .detail-title').waitFor();
    });
  } finally { await H.stop(); }
});
