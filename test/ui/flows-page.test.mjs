// The Flows page on the mock: the list (your flows first, a filter), the map (failure routes on a
// shared rail, stations as buttons), every step with its prompt and routes, the texts that used to be
// wrong, the one-column layout on a narrow window, and the JSON editor (line numbers, problems that
// take you to their line, prompts as plain text, no silent loss of edits).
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

async function open(route, { width = 1440, height = 900, colorScheme = 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme, reducedMotion: 'reduce' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${base}/${route}`);
  await page.waitForSelector('main#view');
  return { page, errors, close: () => ctx.close() };
}
const overflows = (page) => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
const flat = (t) => t.replace(/\s+/g, ' ').trim();
const texts = async (loc) => (await loc.allInnerTexts()).map(flat);
/** The step whose title has the keyboard focus. */
const focusedStep = (page) => page.evaluate(() => document.activeElement?.closest('.step')?.id || null);
/** True when a step's title lies inside the scrolled view, where it can be seen. */
const titleInView = (page, id) => page.evaluate((stepId) => {
  const t = document.querySelector(`#${stepId} .step-title`).getBoundingClientRect();
  const v = document.getElementById('view').getBoundingClientRect();
  return t.top >= v.top && t.bottom <= v.bottom;
}, id);
const putFlow = (flow) => fetch(`${base}/api/flows/${flow.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(flow) });
/** Replace the editor's text the way typing does. */
const setJson = (page, fn) => page.evaluate((src) => {
  const ta = document.getElementById('flow-json');
  ta.value = new Function('text', `return (${src})(text)`)(ta.value);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}, fn.toString());
const selection = (page) => page.evaluate(() => { const ta = document.getElementById('flow-json'); return ta.value.slice(ta.selectionStart, ta.selectionEnd); });
/** The first two route labels of the map that cover each other, or null. */
const labelClash = (page) => page.locator('.flow-map .dg-elabel').evaluateAll((els) => {
  const boxes = els.map((el) => el.getBoundingClientRect());
  for (let a = 0; a < boxes.length; a++) for (let b = a + 1; b < boxes.length; b++) {
    const x = Math.min(boxes[a].right, boxes[b].right) - Math.max(boxes[a].left, boxes[b].left);
    const y = Math.min(boxes[a].bottom, boxes[b].bottom) - Math.max(boxes[a].top, boxes[b].top);
    if (x > 2 && y > 2) return `${els[a].textContent} / ${els[b].textContent}`;
  }
  return null;
});
// Eight steps where three kinds of rule lead to the same ends, a check sends three steps to a repair step, and two ends fail.
const ROUTES = { field: { path: 'verdict', map: { approve: 'finish', changes_requested: 'fix', blocked: 'exhausted' } }, verdict: [{ pattern: '^\\s*(\\*\\*)?\\s*(APPROVED|LGTM)\\b', to: 'finish' }, { pattern: 'CHANGES\\s+REQUESTED', to: 'fix' }], default: 'fix', checks: { any_fail: 'review-format' } };
const REPAIR = { checks: { any_fail: 'fix-tests' }, default: 'review' };
const MANY_ROUTES = {
  id: 'many-routes', name: 'Many routes', roles: { implementer: { label: 'Implementer' }, reviewer: { label: 'Reviewer' } }, params: { maxRounds: { type: 'number', default: 5 } }, checks: {},
  steps: [
    { id: 'implement', role: 'implementer', label: 'Implement', route: REPAIR },
    { id: 'review', role: 'reviewer', label: 'Review', maxVisits: '{{params.maxRounds}}', onExhausted: 'exhausted', route: { ...ROUTES, llm: { question: 'Approved or changes?', options: { finish: 'approved', fix: 'changes' } } } },
    { id: 'review-format', role: 'reviewer', label: 'Fix review format', maxVisits: 3, onExhausted: 'exhausted', route: ROUTES },
    { id: 'fix', role: 'implementer', label: 'Fix', route: REPAIR },
    { id: 'fix-tests', role: 'implementer', label: 'Fix tests', maxVisits: 3, onExhausted: 'tests-failed', route: REPAIR },
    { id: 'finish', role: 'implementer', label: 'Approved', terminal: true, outcome: 'approved' },
    { id: 'exhausted', role: 'implementer', label: 'Needs a human', terminal: true, outcome: 'failed' },
    { id: 'tests-failed', role: 'implementer', label: 'Tests need help', terminal: true, outcome: 'failed' },
  ],
};

test('Flows list: your flows first, a filter, and the top-bar action starts the flow on screen', { skip }, async () => {
  const { page, errors, close } = await open('#/flows');
  try {
    await page.locator('.flow-detail .detail-title').waitFor();
    assert.equal(await page.locator('.topbar-title').innerText(), 'Flows');
    assert.deepEqual((await page.locator('.flist-title').allTextContents()).map(flat), ['Yours1', 'Built-in5']);
    assert.deepEqual(await texts(page.locator('.flist-group').first().locator('.fitem-name')), ['Docs pass']);
    // Nothing was picked: the first of your own flows is shown, and the run action says what it starts.
    assert.equal(await page.locator('.fitem[aria-current=page] .fitem-name').innerText(), 'Docs pass');
    assert.equal(await page.locator('.flow-detail .detail-title').innerText(), 'Docs pass');
    const start = page.getByRole('button', { name: 'Start this flow', exact: true });
    assert.equal(await start.getAttribute('data-flow'), 'docs-pass');
    assert.equal(await start.getAttribute('title'), 'Start a run of Docs pass');
    assert.equal(await page.locator('[data-act=open-start-run]').count(), 1, 'one run action, in the top bar');
    // Your own flow can be edited, deleted and copied; a built-in only copied.
    assert.deepEqual(await texts(page.locator('.flow-detail .detail-actions .btn')), ['Duplicate', 'Edit', 'Delete']);

    const filter = page.getByRole('searchbox', { name: 'Filter flows' });
    await filter.fill('review');
    await page.locator('.flist-title', { hasText: 'Built-in' }).locator('.count', { hasText: '2' }).waitFor();
    assert.deepEqual(await texts(page.locator('.fitem-name')), ['Implement → review loop', 'Plan → implement → review']);
    assert.equal(await page.locator('.flist-title', { hasText: 'Yours' }).count(), 0, 'an empty group is not listed while filtering');
    await filter.fill('zzz');
    await page.locator('.flist-none', { hasText: 'No flow matches “zzz”.' }).waitFor();
    await filter.fill('');
    await page.locator('.fitem-name', { hasText: 'Relay' }).waitFor();
    await page.locator('.flow-detail .detail-title').click(); // leave the field
    await page.keyboard.press('/');
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Filter flows');

    await page.locator('.fitem', { hasText: 'Ping-pong' }).click();
    await page.waitForURL(/#\/flows\/ping-pong$/);
    await page.locator('.flow-detail .detail-title', { hasText: 'Ping-pong' }).waitFor();
    assert.deepEqual(await texts(page.locator('.flow-detail .detail-actions .btn')), ['Duplicate']);
    await page.getByRole('button', { name: 'Start this flow', exact: true }).click();
    assert.match(await page.locator('.flowpick.is-solo').innerText(), /Ping-pong/);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a flow shows every step: its role, its prompt on request, and its routes in the order the hub tries them', { skip }, async () => {
  const { page, errors, close } = await open('#/flows/plan-implement-review');
  try {
    await page.locator('.steplist').waitFor();
    assert.equal(await page.locator('.steplist > .step').count(), 9);
    const review = page.locator('#step-plan-review');
    assert.equal(flat(await review.locator('.step-head').innerText()), '2 Review plan Reviewer plan-review');
    assert.deepEqual(await texts(review.locator('.step-routes .rt')), [
      '↓ on to Your plan review when the run pauses for your review',
      '↓ on to Implement when verdict = approve',
      '↑ back to Plan when verdict = changes requested, or otherwise',
      '↓ on to Plan blocked when verdict = blocked, or after 3 rounds',
      '↻ Repeats this step when a check fails',
    ]);
    const facts = flat(await review.locator('.step-facts').innerText());
    assert.match(facts, /Checks Review format/);
    assert.match(facts, /Limit 3 rounds \(Max plan review rounds\)/);
    assert.match(facts, /Your review an optional pause, set by “Pause for your review”/);
    assert.match(facts, /Git reviews the commit handed over/);
    // The prompt is one line until asked for.
    const prompt = review.locator('details.step-prompt');
    assert.equal(await prompt.evaluate((d) => d.open), false);
    assert.match(await prompt.locator('.sp-peek').innerText(), /^\[agent-hub\] You are the REVIEWER in flow run \{\{run\.id\}\}/);

    // A station on the map opens that step, with its prompt as written and the placeholders marked.
    await page.locator('.flow-map .dg-step[data-step="plan-review"]').click();
    assert.equal(await prompt.evaluate((d) => d.open), true);
    assert.equal(await focusedStep(page), 'step-plan-review');
    assert.equal(await review.locator('.prompt-text .ph').first().innerText(), '{{run.id}}');
    assert.match(await review.locator('.prompt-text').first().innerText(), /The planner \(\{\{roles\.planner\.agent\}\}\) proposes:\n\n\{\{artifacts\.plan\}\}/);
    assert.match(flat(await review.locator('.sp-sub').innerText()), /On a retry: format, up to 3 times/);
    // By keyboard: a station is a button.
    await page.locator('.flow-map .dg-step[data-step="implement"]').focus();
    await page.keyboard.press('Enter');
    assert.equal(await focusedStep(page), 'step-implement');
    assert.equal(await page.locator('#step-implement details.step-prompt').evaluate((d) => d.open), true);
    // Opened, this step (a prompt and three retry prompts) is taller than the view: its title is in sight, not the middle of its prompts.
    assert.ok(await page.locator('#step-implement').evaluate((li) => li.offsetHeight > document.getElementById('view').clientHeight), 'the opened step is taller than the view');
    assert.equal(await titleInView(page, 'step-implement'), true, 'the title of the step that was picked is in sight');
    // A route's target goes to that step.
    await page.locator('#step-plan .rt-to', { hasText: 'Review plan' }).click();
    assert.equal(await focusedStep(page), 'step-plan-review');
    assert.equal(await titleInView(page, 'step-plan-review'), true);

    // Steps without a prompt say why; ends say how the run ends.
    assert.equal(flat(await page.locator('#step-plan-review-human .step-head').innerText()), '3 Your plan review You plan-review-human');
    assert.equal(await page.locator('#step-plan-review-human .step-note').innerText(), 'You review here. No prompt is sent.');
    assert.equal(await page.locator('#step-finish .chip').innerText(), 'ends the run · approved');
    assert.equal(await page.locator('#step-stuck .chip').innerText(), 'ends the run · failed');
    assert.equal(await page.locator('#step-stuck details.step-prompt .sp-label').innerText(), 'Final message');

    const all = page.getByRole('button', { name: 'Show all prompts' });
    await all.click();
    await page.getByRole('button', { name: 'Hide all prompts' }).waitFor();
    assert.equal(await page.locator('details.step-prompt[open]').count(), 7, 'every step that has a prompt');
    await page.getByRole('button', { name: 'Hide all prompts' }).click();
    await all.waitFor();
    assert.equal(await page.locator('details.step-prompt[open]').count(), 0);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('the map stays readable on a flow with many routes: failure routes share a rail and nothing shrinks below reading size', { skip }, async () => {
  const { page, errors, close } = await open('#/flows/plan-implement-review');
  try {
    const svg = page.locator('.flow-map svg.dg');
    await svg.waitFor();
    // Six steps can end in one of the two failed ends: six risers on two rails, not six nested arcs.
    assert.equal(await page.locator('.flow-map .dg-rail').count(), 6);
    const ys = await page.locator('.flow-map .dg-rlabel').evaluateAll((els) => [...new Set(els.map((el) => el.getAttribute('y')))]);
    assert.equal(ys.length, 2, 'one rail per failed end');
    const scale = await svg.evaluate((el) => el.getBoundingClientRect().width / el.viewBox.baseVal.width);
    assert.ok(scale >= 0.899, `drawn at ${scale.toFixed(2)} of its size`);
    const px = await page.locator('.flow-map .dg-elabel').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    assert.ok(px * scale >= 9.8, `route labels are ${(px * scale).toFixed(1)}px`);
    // Wider than its panel: the panel scrolls, the page does not.
    assert.ok(await page.locator('.flow-map .dg-wrap').evaluate((el) => el.scrollWidth > el.clientWidth));
    assert.equal(await overflows(page), false);
    // No two route labels cover each other.
    assert.equal(await labelClash(page), null);
    // Nor on a flow whose arcs cross more (an earlier built-in): a label that moves off its arc's apex keeps clear of the others.
    assert.equal((await putFlow(MANY_ROUTES)).status, 200);
    await page.goto(`${base}/#/flows/many-routes`);
    await page.locator('.flow-detail .detail-title', { hasText: 'Many routes' }).waitFor();
    assert.equal(await page.locator('.flow-map .dg-rail').count(), 3);
    assert.equal(await labelClash(page), null);
    assert.equal((await fetch(`${base}/api/flows/many-routes`, { method: 'DELETE' })).status, 200);

    // A small flow fits as it is, and its one failure route still reads.
    await page.goto(`${base}/#/flows/implement-review`);
    await page.locator('.flow-detail .detail-title', { hasText: 'Implement → review loop' }).waitFor();
    assert.equal(await page.locator('.flow-map .dg-rail').count(), 1);
    assert.equal(await page.locator('.flow-map .dg-rlabel').innerHTML().then((h) => h.replace(/<title>.*<\/title>/, '')), 'after 5 visits');
    assert.equal(await page.locator('.flow-map .dg-wrap').evaluate((el) => el.scrollWidth > el.clientWidth), false);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('flow facts are stated as they are: the hold default, the folder of your flows, and the same parameter labels as the run form', { skip }, async () => {
  const flow = { id: 'no-hold-set', name: 'No hold set', roles: { a: { label: 'A' } }, params: { testCommand: { type: 'text', label: 'Shell check after each turn (auto-detected when empty)', default: '' }, mode: { type: 'select', label: 'Mode', options: [{ value: 'fast', label: 'fast — skip the slow checks' }, 'full'], default: 'fast' } }, steps: [{ id: 'one', role: 'a', label: 'One', prompt: 'Go.', next: 'end' }, { id: 'end', role: 'a', label: 'End', terminal: true }], checks: {} };
  assert.equal((await putFlow(flow)).status, 200);
  const { page, errors, close } = await open('#/flows/no-hold-set');
  try {
    await page.locator('.flow-detail .detail-title', { hasText: 'No hold set' }).waitFor();
    // A flow that does not set "hold" does not hold (the hub's default), and the page used to say "yes".
    assert.match(flat(await page.locator('.flow-detail').innerText()), /Holds turns open between steps by default: no/);
    const row = page.locator('.param-table tbody tr').first();
    assert.equal(flat(await row.locator('td').first().innerText()), 'Test command testCommand Shell check after each turn (auto-detected when empty)');
    assert.equal(flat(await page.locator('.param-table tbody tr').nth(1).locator('td').nth(1).innerText()), 'select fast · full');
    await page.locator('.detail-actions').getByRole('button', { name: 'Delete', exact: true }).click();
    assert.match(await page.locator('.dlg .dlg-text').innerText(), /removed from ~\/\.agenthub\/flows\./);
    await page.getByRole('button', { name: 'Delete flow' }).click();
    await page.waitForURL(/#\/flows$/);
    await page.goto(`${base}/#/flows/implement-review`);
    await page.locator('.flow-detail .detail-title', { hasText: 'Implement → review loop' }).waitFor();
    assert.match(flat(await page.locator('.flow-detail').innerText()), /Holds turns open between steps by default: yes/);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('a narrow window shows the list or one flow, not both squeezed side by side', { skip }, async () => {
  const { page, errors, close } = await open('#/flows', { width: 390, height: 844 });
  try {
    await page.locator('.fitem-name', { hasText: 'Docs pass' }).waitFor();
    assert.equal(await page.locator('.flow-detail').isVisible(), false);
    assert.equal(await page.locator('.fitem[aria-current=page]').evaluate((el) => getComputedStyle(el).borderTopColor), 'rgba(0, 0, 0, 0)', 'nothing looks picked yet');
    assert.equal(await page.locator('.topbar [data-act=open-start-run]').getAttribute('aria-label'), 'Start a run', 'no flow is on screen');
    const widths = await page.evaluate(() => [document.querySelector('.flows-list .search-field input').getBoundingClientRect().width, document.querySelector('.flows-list').getBoundingClientRect().width]);
    assert.ok(widths[0] >= widths[1] - 1, `the filter spans the list (${widths.join(' of ')})`);
    assert.equal(await overflows(page), false);
    await page.locator('.fitem', { hasText: 'Plan → implement → review' }).click();
    await page.waitForURL(/#\/flows\/plan-implement-review$/);
    await page.locator('.flow-detail .detail-title').waitFor();
    assert.equal(await page.locator('.flows-list').isVisible(), false);
    const boxes = await page.evaluate(() => [document.querySelector('.flow-detail').getBoundingClientRect().width, document.querySelector('.flows-view .split').getBoundingClientRect().width]);
    assert.ok(boxes[0] >= boxes[1] - 1, `the flow has the whole width (${boxes.join(' of ')})`);
    assert.equal(await page.locator('.topbar [data-act=open-start-run]').getAttribute('aria-label'), 'Start this flow');
    assert.equal(await overflows(page), false);
    await page.setViewportSize({ width: 760, height: 900 });
    assert.equal(await overflows(page), false);
    await page.getByRole('link', { name: 'All flows' }).click();
    await page.waitForURL(/#\/flows$/);
    await page.locator('.flows-list').waitFor(); // the list is back once the route has rendered
    assert.equal(await page.locator('.flow-detail').isVisible(), false);
    // A wide window shows both again.
    await page.setViewportSize({ width: 1200, height: 900 });
    assert.equal(await page.locator('.flows-list').isVisible(), true);
    assert.equal(await page.locator('.flow-detail').isVisible(), true);
    assert.equal(await page.getByRole('link', { name: 'All flows' }).isVisible(), false);
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('flow editor: line numbers, problems that go to their line, an outline, and prompts edited as plain text', { skip }, async () => {
  const { page, errors, close } = await open('#/flows/docs-pass');
  try {
    await page.locator('.detail-actions').getByRole('button', { name: 'Edit', exact: true }).click();
    const ta = page.locator('#flow-json');
    await ta.waitFor();
    const lines = (await ta.inputValue()).split('\n').length;
    assert.deepEqual(await page.locator('#flow-json-lines .ln').allInnerTexts(), Array.from({ length: lines }, (_, i) => String(i + 1)));
    assert.match(await page.locator('.editor-side').innerText(), /Valid flow/);
    // The numbers sit beside their lines, also after scrolling.
    const aligned = () => page.evaluate(() => {
      const t = document.getElementById('flow-json'); const g = document.getElementById('flow-json-lines');
      const lh = parseFloat(getComputedStyle(t).lineHeight);
      return g.scrollTop === t.scrollTop && parseFloat(getComputedStyle(g).lineHeight) === lh && getComputedStyle(g).paddingTop === getComputedStyle(t).paddingTop;
    });
    assert.equal(await aligned(), true);
    await ta.evaluate((el) => { el.scrollTop = 400; });
    await page.waitForFunction(() => document.getElementById('flow-json-lines').scrollTop === document.getElementById('flow-json').scrollTop && document.getElementById('flow-json').scrollTop > 0);

    // Two problems and a warning: each names its line and takes you there.
    await setJson(page, (text) => { const o = JSON.parse(text); o.steps[2].role = 'nobody'; o.steps[1].route.default = 'nowhere'; delete o.name; return JSON.stringify(o, null, 2); });
    const bad = page.locator('.ed-errors .ed-item');
    await bad.nth(1).waitFor();
    assert.equal(await page.locator('.ed-bad').innerText(), '2 problems to fix');
    assert.equal(await page.getByRole('button', { name: 'Save flow' }).isDisabled(), true);
    const text = await ta.inputValue();
    const lineOf = (needle) => text.slice(0, text.indexOf(needle)).split('\n').length;
    assert.match(flat(await bad.nth(1).innerText()), new RegExp(`goes to unknown step "nowhere"\\. line ${lineOf('"default": "nowhere"')}$`));
    await bad.nth(1).click();
    assert.equal(await selection(page), '"default": "nowhere"');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'flow-json');
    assert.equal(await page.locator('#flow-json-lines .ln-bad').count(), 2);
    assert.equal(await page.locator('#flow-json-lines .ln-bad').first().innerText(), String(lineOf('"default": "nowhere"')));
    const visible = await ta.evaluate((el) => { const lh = parseFloat(getComputedStyle(el).lineHeight); const top = (el.value.slice(0, el.selectionStart).split('\n').length - 1) * lh; return top >= el.scrollTop && top <= el.scrollTop + el.clientHeight - lh; });
    assert.equal(visible, true, 'the selected line is in view');
    assert.equal(await aligned(), true);
    await page.locator('.ed-warnings .ed-item').click(); // "name" is missing: nothing nearer than the top of the flow
    assert.match(await selection(page), /^\{\n {2}"id": "docs-pass",$/);

    // Text that is not JSON: where it breaks, by line and column, and one click away.
    await setJson(page, (text) => text.replace('"steps": [', '"steps": [,'));
    await page.locator('.ed-errors .ed-item', { hasText: 'Not valid JSON (line' }).waitFor();
    const broken = await ta.inputValue();
    const at = broken.indexOf('[,') + 1;
    const before = broken.slice(0, at);
    assert.match(await page.locator('.ed-errors .ed-item').innerText(), new RegExp(`^Not valid JSON \\(line ${before.split('\n').length}, column ${at - before.lastIndexOf('\n')}\\)`));
    await page.locator('.ed-errors .ed-item').click();
    assert.equal(await ta.evaluate((el) => el.selectionStart), at);
    assert.equal(await page.locator('.ed-outline').count(), 0, 'no outline of text that does not parse');
    await setJson(page, (text) => { const o = JSON.parse(text.replace('[,', '[')); o.steps[2].role = 'writer'; o.steps[1].route.default = 'revise'; o.name = 'Docs pass'; return JSON.stringify(o, null, 2); });
    await page.locator('.ed-good').waitFor();

    // The outline: each step, its role and routes; a click goes to the step in the JSON.
    assert.deepEqual(await texts(page.locator('.ed-steps .ed-step')), ['1 Draft Writer', '2 Edit Editor', '3 Revise Writer', '4 Publish Writer']);
    assert.deepEqual(await texts(page.locator('.ed-steps > li').nth(1).locator('.rt')), ['↓ on to Publish when LGTM', '↓ on to Revise otherwise']);
    await page.locator('.ed-steps .ed-step').nth(2).click();
    assert.match(await selection(page), /^\{\n\s+"id": "revise",$/);

    // A prompt as plain text: no escapes to type, and Apply writes it back in place.
    await page.getByRole('button', { name: 'Edit prompt' }).click();
    const prose = page.locator('#flow-prompt');
    await prose.waitFor();
    assert.equal(await prose.inputValue(), 'Update the docs in {{params.paths}}. Tone: {{params.tone}}.');
    assert.match(await page.locator('.ed-prompt-head').innerText(), /Prompt of “Draft”/);
    assert.match(await page.locator('.ed-vars').innerText(), /\{\{params\.paths\}\}\n\{\{params\.tone\}\}\n\{\{message\}\}/);
    await prose.fill('Update the docs in {{params.paths}}.\n\nSay "done" when you are.');
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
    await ta.waitFor();
    assert.ok((await ta.inputValue()).includes('"prompt": "Update the docs in {{params.paths}}.\\n\\nSay \\"done\\" when you are.",'), 'escaped in the JSON');
    assert.equal(JSON.parse(await ta.inputValue()).steps[0].prompt, 'Update the docs in {{params.paths}}.\n\nSay "done" when you are.');
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'flow-json');
    // Back to the JSON leaves it as it was.
    await page.getByRole('button', { name: 'Edit prompt' }).click();
    await prose.fill('thrown away');
    await page.getByRole('button', { name: 'Back to the JSON' }).click();
    assert.ok(!(await ta.inputValue()).includes('thrown away'));

    await page.getByRole('button', { name: 'Save flow' }).click();
    await page.locator('.toast', { hasText: 'Docs pass saved.' }).waitFor();
    await page.locator('#step-draft .step-prompt summary').click();
    assert.equal(await page.locator('#step-draft .prompt-text').innerText(), 'Update the docs in {{params.paths}}.\n\nSay "done" when you are.');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('closing a dialog never throws typed work away without asking', { skip }, async () => {
  const { page, errors, close } = await open('#/flows/docs-pass');
  try {
    const dlg = page.locator('.dlg');
    // Nothing typed: Escape and a click outside close at once.
    await page.locator('.detail-actions').getByRole('button', { name: 'Duplicate', exact: true }).click();
    await dlg.waitFor();
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
    await page.locator('.detail-actions').getByRole('button', { name: 'Duplicate', exact: true }).click();
    await dlg.waitFor();
    await page.mouse.click(8, 450);
    await dlg.waitFor({ state: 'detached' });

    // Something typed: a click outside does nothing; Escape asks, Escape again goes back to the text.
    await page.locator('.detail-actions').getByRole('button', { name: 'Duplicate', exact: true }).click();
    await page.locator('#flow-json').waitFor();
    await setJson(page, (text) => text.replace('Docs pass (copy)', 'Docs pass, mine'));
    await page.mouse.click(8, 450);
    await sleep(150);
    assert.equal(await dlg.count(), 1);
    assert.equal(await page.locator('.dlg-discard').count(), 0);
    await page.locator('#flow-json').focus();
    await page.keyboard.press('Escape');
    await page.locator('.dlg-discard', { hasText: 'Discard your changes to this flow?' }).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), 'Keep editing');
    assert.equal(await page.getByRole('button', { name: 'Save flow' }).count(), 0, 'one question at a time');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: 'Save flow' }).waitFor();
    await page.waitForFunction(() => document.activeElement?.id === 'flow-json');
    assert.ok((await page.locator('#flow-json').inputValue()).includes('Docs pass, mine'));
    // Cancel and the close button ask too; Discard closes.
    await page.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Keep editing' }).click();
    await page.getByRole('button', { name: 'Close dialog' }).click();
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await dlg.waitFor({ state: 'detached' });
    assert.equal(await page.locator('.fitem-name', { hasText: 'Docs pass, mine' }).count(), 0);

    // The run form and the spawn dialog keep what you typed the same way.
    await page.getByRole('button', { name: 'Start this flow', exact: true }).click();
    await page.locator('.dlg-wizard').waitFor();
    await page.keyboard.press('Escape');
    await dlg.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Start this flow', exact: true }).click();
    await page.locator('#rp-paths').fill('docs/guide/*.md');
    await page.keyboard.press('Escape');
    await page.locator('.dlg-discard', { hasText: 'Discard this run setup?' }).waitFor();
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await dlg.waitFor({ state: 'detached' });
    await page.getByRole('button', { name: 'Spawn agent' }).click();
    await page.locator('#sp-prompt').fill('Look at the failing test.');
    await page.mouse.click(8, 450);
    await page.keyboard.press('Escape');
    await page.locator('.dlg-discard', { hasText: 'Discard this prompt?' }).waitFor();
    await page.getByRole('button', { name: 'Keep editing' }).click();
    assert.equal(await page.locator('#sp-prompt').inputValue(), 'Look at the failing test.');
    assert.deepEqual(errors, []);
  } finally { await close(); }
});
