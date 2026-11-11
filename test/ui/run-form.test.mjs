// The run form on the mock: the flow, then the task, then workspace, roles and options; flow cards
// that fold to the picked one; a fresh first role needs a task; a note on numbers with no upper
// limit; and "Run again" on an ended run, which fills the form from that run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { freePort, sleep } from '../helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const available = !!(chromium && fs.existsSync(chromium.executablePath()));
const skip = available ? false : 'playwright-core or its Chromium build is not available';

let mock, base, browser;
before(async () => {
  if (!available) return;
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: 'ignore' });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not yet */ } await sleep(100); }
  browser = await chromium.launch({ headless: true });
});
after(async () => { await Promise.race([browser?.close(), sleep(5000)]).catch(() => {}); mock?.kill('SIGKILL'); });

async function open(route, { width = 1440, height = 900 } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${base}/${route}`);
  await page.waitForSelector('main#view');
  return { page, errors, close: () => ctx.close() };
}
const flat = (t) => t.replace(/\s+/g, ' ').trim();
const steps = async (dlg) => (await dlg.locator('.wiz-title').allInnerTexts()).map(flat);
const start = (dlg) => dlg.getByRole('button', { name: 'Start run', exact: true });
const footNote = async (dlg) => flat(await dlg.locator('.dlg-foot-note').innerText());
const api = async (p) => (await fetch(`${base}${p}`)).json();

test('the run form asks for the flow, then the task, then where and who, then the options', { skip }, async () => {
  const { page, errors, close } = await open('#/overview');
  try {
    await page.getByRole('button', { name: 'Start a run', exact: true }).first().click();
    const dlg = page.getByRole('dialog');
    // Every flow is a card (a button), yours first; nothing else is asked before one is picked.
    const cards = dlg.locator('.flowpicks .flowpick');
    assert.equal(await cards.first().evaluate((el) => el.tagName), 'BUTTON');
    assert.deepEqual((await cards.locator('.flowpick-name').allInnerTexts()).map(flat), ['Docs pass yours', 'Implement → review loop', 'Ping-pong', 'Plan → implement → review', 'Relay', 'Spec → build → verify']);
    assert.deepEqual(await steps(dlg), ['1 Flow']);
    assert.equal(await start(dlg).isDisabled(), true);
    assert.equal(await footNote(dlg), 'Pick a flow to go on.');
    await page.waitForFunction(() => document.activeElement?.dataset.id === 'docs-pass'); // the first card has the focus

    // Picking folds the cards to that flow and puts the cursor in the task.
    await dlg.locator('.flowpick[data-id="implement-review"]').click();
    await dlg.locator('.flowpick.is-solo').waitFor();
    assert.equal(await dlg.locator('.flowpicks').count(), 0);
    assert.deepEqual(await steps(dlg), ['1 Flow', '2 Task', '3 Workspace', '4 Roles', '5 Options']);
    await page.waitForFunction(() => document.activeElement?.id === 'rp-task');
    assert.equal(await dlg.locator('label[for=rp-task]').innerText(), 'Task');
    // The task is not among the options; the other parameters, hold and the artifact handoff are.
    const options = dlg.locator('.wiz-step', { has: page.locator('.wiz-title', { hasText: 'Options' }) });
    assert.deepEqual((await options.locator('.field-label, .check, .switch').allInnerTexts()).map(flat), ['Test command', 'Max rounds', 'Post review', "Hold each existing session's turn open while its partner works", 'How roles hand plans, reviews and designs over']);

    // A typed task survives a change of flow, and the same flow picked again keeps everything.
    await dlg.locator('#rp-task').fill('Tighten the empty-cart copy.');
    await dlg.locator('#rp-testCommand').fill('pnpm test cart');
    await dlg.getByRole('button', { name: 'Choose another flow' }).click();
    await dlg.locator('.flowpicks').waitFor();
    assert.equal(await dlg.locator('.flowpick[data-id="implement-review"]').getAttribute('aria-pressed'), 'true');
    await page.waitForFunction(() => document.activeElement?.dataset.id === 'implement-review');
    assert.deepEqual(await steps(dlg), ['1 Flow']);
    await dlg.locator('.flowpick[data-id="implement-review"]').click();
    await dlg.locator('#rp-task').waitFor();
    assert.equal(await dlg.locator('#rp-task').inputValue(), 'Tighten the empty-cart copy.');
    assert.equal(await dlg.locator('#rp-testCommand').inputValue(), 'pnpm test cart');
    await dlg.getByRole('button', { name: 'Choose another flow' }).click();
    await dlg.locator('.flowpick[data-id="spec-build-verify"]').click();
    await dlg.locator('#rp-feature').waitFor();
    assert.deepEqual(await steps(dlg), ['1 Flow', '2 Feature *', '3 Workspace', '4 Roles', '5 Options']);
    assert.equal(await dlg.locator('#rp-feature').inputValue(), 'Tighten the empty-cart copy.', 'the task moved to this flow\'s task field');

    // A flow without a task goes straight to the workspace, and the first role has the focus.
    await dlg.getByRole('button', { name: 'Choose another flow' }).click();
    await dlg.locator('.flowpick[data-id="relay"]').click();
    await page.waitForFunction(() => document.activeElement?.id === 'rl-left-provider');
    assert.deepEqual(await steps(dlg), ['1 Flow', '2 Workspace', '3 Roles', '4 Options']);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a fresh first role needs a task; a session already at work does not; a number with no limit gets a note', { skip }, async () => {
  const { page, errors, close } = await open('#/flows/implement-review');
  try {
    await page.getByRole('button', { name: 'Start this flow', exact: true }).click();
    const dlg = page.getByRole('dialog');
    await page.waitForFunction(() => document.activeElement?.id === 'rp-task'); // opened from a flow: straight to the task
    assert.equal(await footNote(dlg), 'Write the task: the implementer starts as a fresh session with nothing else to go on.');
    assert.equal(await start(dlg).isDisabled(), true);
    // The flow leaves its task optional for an implementer that is already working.
    const free = (await api('/api/state')).sessions.filter((s) => s.status !== 'ended' && !s.run).map((s) => s.id);
    await dlg.locator('label:has(#rm-implementer-existing)').click();
    await dlg.locator('#rb-implementer').selectOption(free[0]);
    await page.waitForFunction(() => !document.querySelector('[role=dialog] button[type=submit]')?.disabled);
    await dlg.locator('label:has(#rm-implementer-fresh)').click();
    await page.waitForFunction(() => document.querySelector('[role=dialog] button[type=submit]')?.disabled);
    await dlg.locator('#rp-task').fill('Add a retry budget to the mailbox poller.');
    await page.waitForFunction(() => !document.querySelector('[role=dialog] button[type=submit]')?.disabled);
    assert.equal(await footNote(dlg), 'Launches the fresh sessions, then starts at Implement.');

    assert.equal(await dlg.locator('.wiz-notes', { hasText: 'no upper limit' }).count(), 0);
    await dlg.locator('#rp-maxRounds').fill('999');
    await dlg.locator('.wiz-notes li', { hasText: '“Max rounds” is 999. This flow sets no upper limit for it, so the run can go on that long.' }).waitFor();
    assert.equal(await start(dlg).isDisabled(), false, 'a note, not an error');
    await dlg.locator('#rp-maxRounds').fill('8');
    await dlg.locator('.wiz-notes li', { hasText: 'no upper limit' }).waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('Run again fills the form from an ended run: its task and parameters, and how each role was started', { skip }, async () => {
  const { page, errors, close } = await open('#/runs/r2');
  try {
    const r2 = await api('/api/runs/r2');
    const again = page.locator('.run-detail').getByRole('button', { name: 'Run again', exact: true });
    await again.waitFor();
    await again.click();
    const dlg = page.getByRole('dialog');
    await dlg.locator('#rp-task').waitFor();
    assert.equal(await dlg.locator('.dlg-title').innerText(), 'Run again');
    assert.match(flat(await dlg.locator('.wiz-again').innerText()), /^Filled in from run r2: its parameters and how each role was started\./);
    assert.match(await dlg.locator('.flowpick.is-solo').innerText(), /Implement → review loop/);
    assert.equal(await dlg.locator('#rp-task').inputValue(), r2.params.task);
    assert.equal(await dlg.locator('#rp-testCommand').inputValue(), r2.params.testCommand);
    assert.equal(await dlg.locator('#rp-maxRounds').inputValue(), String(r2.params.maxRounds));
    // Both roles were sessions you had: the same ones are bound again.
    for (const role of ['implementer', 'reviewer']) {
      assert.equal(await dlg.locator(`#rm-${role}-existing`).isChecked(), true);
      assert.equal(await dlg.locator(`#rb-${role}`).inputValue(), r2.bindings[role]);
    }
    assert.equal(await dlg.locator('.switch input').isChecked(), r2.hold === true);
    assert.equal(await start(dlg).isDisabled(), false);
    // Nothing was typed since it opened: it closes without a question. A change is asked about.
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
    await again.click();
    await dlg.locator('#rp-task').waitFor();
    await dlg.locator('#rp-task').fill(`${r2.params.task} Second pass.`);
    await page.keyboard.press('Escape');
    await dlg.locator('.dlg-discard', { hasText: 'Discard this run setup?' }).waitFor();
    await dlg.getByRole('button', { name: 'Keep editing' }).click();
    await start(dlg).click();
    await page.waitForURL(/#\/runs\/(?!r2$)[0-9a-z]+$/);
    const made = await api(`/api/runs/${page.url().split('#/runs/')[1]}`);
    assert.equal(made.flowId, 'implement-review');
    assert.equal(made.params.task, `${r2.params.task} Second pass.`);
    assert.equal(made.params.testCommand, r2.params.testCommand);
    assert.deepEqual(made.bindings, r2.bindings);
    await fetch(`${base}/api/runs/${made.id}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

    // A run that launched a role: the same tool, model, sandbox and folder; the bound role keeps its session.
    const r3 = await api('/api/runs/r3');
    await page.goto(`${base}/#/runs/r3`);
    await page.locator('.run-detail .detail-id .mono', { hasText: /^r3$/ }).waitFor();
    await page.locator('.run-detail').getByRole('button', { name: 'Run again', exact: true }).click();
    await dlg.locator('#rp-feature').waitFor();
    assert.match(await dlg.locator('.flowpick.is-solo').innerText(), /Spec → build → verify/);
    assert.equal(await dlg.locator('#rp-feature').inputValue(), r3.params.feature);
    assert.equal(await dlg.locator('#rm-builder-fresh').isChecked(), true);
    assert.equal(await dlg.locator('#rl-builder-provider').inputValue(), 'codex-cli');
    assert.equal(await dlg.locator('#rl-builder-model').inputValue(), r3.launch.builder.model);
    assert.equal(await dlg.locator('#rl-builder-sandbox').inputValue(), 'workspace-write');
    assert.equal(await dlg.locator('#rw-cwd').inputValue(), r3.launch.builder.cwd);
    assert.equal(await dlg.locator('#rm-architect-existing').isChecked(), true);
    assert.equal(await dlg.locator('#rb-architect').inputValue(), r3.bindings.architect);
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });

    // Not offered while a run is active.
    await page.goto(`${base}/#/runs/r1`);
    await page.locator('.run-detail .detail-id .mono', { hasText: /^r1$/ }).waitFor();
    assert.equal(await page.locator('.run-detail').getByRole('button', { name: 'Run again', exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the run form fits a narrow window', { skip }, async () => {
  const { page, errors, close } = await open('#/flows/implement-review', { width: 390, height: 844 });
  try {
    await page.locator('.topbar [data-act=open-start-run]').click();
    const dlg = page.getByRole('dialog');
    await dlg.locator('#rp-task').waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1), false);
    const box = await dlg.locator('#rp-task').boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y + box.height < 844, 'the task is on the first screen');
    assert.equal(await dlg.evaluate((el) => el.scrollWidth > el.clientWidth + 1), false);
    await page.waitForFunction(() => document.activeElement?.id === 'rp-task');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
