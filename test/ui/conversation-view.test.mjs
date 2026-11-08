// The Conversation view on the mock: each kind of entry is told apart, folded context opens by
// keyboard, long and clipped messages open, and token usage reads honestly (complete, partial,
// cost incomplete, none) in both themes and at narrow widths.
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

let mock, base, browser, sessions;
before(async () => {
  if (!available) return;
  const port = await freePort();
  mock = spawn(process.execPath, [path.join(ROOT, 'ui', 'mock', 'server.mjs'), '--port', String(port), '--still'], { stdio: 'ignore' });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/healthz`)).ok) break; } catch { /* not yet */ } await sleep(100); }
  sessions = (await (await fetch(`${base}/api/state`)).json()).sessions;
  browser = await chromium.launch({ headless: true });
});
after(async () => { await Promise.race([browser?.close(), sleep(5000)]).catch(() => {}); mock?.kill('SIGKILL'); });

const idOf = (name) => { const s = sessions.find((x) => x.name === name); assert.ok(s, `mock has ${name}`); return s.id; };

async function open(name, { width = 1440, height = 900, colorScheme = 'dark' } = {}) {
  const ctx = await browser.newContext({ viewport: { width, height }, colorScheme });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`${base}/#/conversations/${encodeURIComponent(idOf(name))}`);
  await page.locator('#timeline .msg').first().waitFor();
  return { page, errors, close: () => ctx.close() };
}

test('every kind of entry reads differently, and folded context stays one keypress away', { skip }, async () => {
  const { page, errors, close } = await open('Storefront copy audit (coordinator)');
  try {
    const tl = page.locator('#timeline');
    const kinds = await tl.locator('.msg').evaluateAll((els) => els.map((e) => [...e.classList].find((c) => c.startsWith('is-') && c !== 'is-turn')));
    assert.deepEqual(kinds, ['is-own', 'is-progress', 'is-in', 'is-in', 'is-in', 'is-note', 'is-note', 'is-own', 'is-reply', 'is-own', 'is-reply']);
    assert.equal(await tl.locator('.msg.is-turn').count(), 6, 'your words and every delivery start a turn');
    assert.equal(await tl.locator('.tgroup-events').count(), 2, 'event-only runs read as dividers');

    // Your prompt: what you typed, with the IDE reminder folded under it.
    const prompt = tl.locator('.msg.is-own').first();
    assert.match(await prompt.locator('.msg-head').innerText(), /^You/);
    assert.match(await prompt.innerText(), /Audit the storefront copy for tone/);
    assert.doesNotMatch(await prompt.innerText(), /opened src\/pages/);
    const fold = prompt.locator('details.msg-ctx');
    assert.match(await fold.locator('summary').innerText(), /Context\s*System reminder/);
    await fold.locator('summary').focus();
    await page.keyboard.press('Enter');
    await prompt.getByText(/opened src\/pages\/cart\/EmptyCart\.tsx/).waitFor();

    // Peer deliveries: who sent them and about which task; the hub's header is folded; acknowledged is not queued.
    const peer = tl.locator('.msg-peer').first();
    const head = await peer.locator('.msg-head').innerText();
    assert.match(head, /Peer delivery[\s\S]*ag3f0c71d2[\s\S]*task t52c0e1a9f4[\s\S]*acknowledged/);
    assert.doesNotMatch(head, /queued/);
    assert.equal(await peer.locator('.msg.is-queued, .is-queued').count(), 0);
    assert.match(await peer.innerText(), /14 strings use "purchase"/);
    assert.doesNotMatch(await peer.innerText(), /What follows was written by a peer agent/);
    await peer.locator('details.msg-ctx summary').click();
    await peer.getByText(/What follows was written by a peer agent/).waitFor();
    const result = tl.locator('.msg-peer').nth(1);
    assert.match(await result.locator('.msg-head').innerText(), /Peer result[\s\S]*delivered at its next Stop/);

    // A subagent report, a notification, app context, a shell command and a message sent through the hub.
    const report = tl.locator('.msg.is-in', { hasText: 'Subagent report' });
    assert.match(await report.innerText(), /Glossary check done/);
    assert.doesNotMatch(await report.innerText(), /\[Subagent hand-back\]/);
    assert.match(await tl.locator('.msg.is-note').first().innerText(), /Agent notification[\s\S]*pnpm test copy/);
    assert.match(await tl.locator('.msg.is-note').nth(1).innerText(), /App context[\s\S]*System reminder/);
    assert.match(await tl.locator('.msg.is-own', { hasText: 'ran a shell command' }).innerText(), /\$ git status --short/);
    assert.match(await tl.locator('.msg.msg-hub.is-own').locator('.msg-head').innerText(), /You[\s\S]*via the hub[\s\S]*delivered with its next prompt/);

    // A long reply opens and closes; a clipped one loads its full text from the archive.
    const long = tl.locator('.msg.is-reply').first();
    const more = long.locator('.msg-more');
    assert.equal(await more.getAttribute('aria-expanded'), 'false');
    assert.equal(await long.locator('.msg-body.is-clamped').count(), 1);
    await more.focus(); await page.keyboard.press('Enter');
    await long.locator('.msg-more[aria-expanded="true"]').waitFor();
    assert.equal(await long.locator('.msg-body.is-clamped').count(), 0);
    const clipped = tl.locator('.msg.is-reply').nth(1);
    assert.match(await clipped.locator('.msg-clipped').innerText(), /keeps 1,2\d\d of 3,\d{3} characters/);
    await clipped.getByRole('button', { name: 'Load the whole message' }).click();
    await clipped.locator('.msg-clipped').waitFor({ state: 'detached' });
    await clipped.locator('.msg-more').click();
    await clipped.getByText('Term 60: used on', { exact: false }).waitFor();
    assert.deepEqual(errors, []);
  } finally { await close(); }
});

test('token usage: totals, the split and cost at a glance, details on request, partial and missing data said plainly', { skip }, async () => {
  {
    const { page, errors, close } = await open('Rate limiter middleware');
    try {
      const usage = page.locator('.usage');
      const tiles = await usage.locator('.usage-tile').evaluateAll((els) => els.map((e) => [e.querySelector('.usage-k').textContent.trim(), e.querySelector('.usage-v').textContent.trim()]));
      assert.deepEqual(tiles, [['Est. cost', '$12.47'], ['Tokens', '7.3M'], ['Input', '412'], ['Cache write', '319K'], ['Cache read', '6.9M'], ['Output', '41.3K']]);
      assert.equal(await usage.locator('.usage-seg').count(), 4);
      assert.match(await usage.locator('.usage-bar').getAttribute('aria-label'), /input 412 \(<0\.1%\), cache write 319K \(4\.4%\), cache read 6\.9M \(95%\), output 41\.3K \(0\.6%\)/);
      assert.equal(await usage.locator('.chip').count(), 0, 'complete and priced: no warnings');
      const toggle = usage.getByRole('button', { name: 'Details' });
      assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
      assert.equal(await usage.locator('.usage-more').isVisible(), false);
      await toggle.focus(); await page.keyboard.press('Enter');
      await usage.locator('.usage-more').waitFor();
      assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
      assert.match(await usage.locator('.usage-models').innerText(), /claude-opus-5-5\s+38\s+412\s+318,905\s+6,912,330\s+41,277\s+\$12\.47/);
      assert.match(await usage.locator('.usage-notes').innerText(), /The whole transcript is counted\.[\s\S]*excludes subagents/);
      await toggle.click(); // the choice is kept for the next session (saved in this browser)
      assert.deepEqual(errors, []);
    } finally { await close(); }
  }
  {
    const { page, close } = await open('Rate limiter review');
    try {
      const usage = page.locator('.usage');
      const partial = usage.locator('.chip', { hasText: 'partial' });
      assert.match(await partial.getAttribute('title'), /not counted[\s\S]*may be low/);
      await usage.getByRole('button', { name: 'Details' }).click();
      assert.match(await usage.locator('.usage-notes').innerText(), /Partial: [\s\S]*Output includes 11,220 reasoning tokens\./);
    } finally { await close(); }
  }
  {
    const { page, close } = await open('Checkout v2 address form', { colorScheme: 'light' });
    try {
      const usage = page.locator('.usage');
      assert.equal(await usage.locator('.usage-tile-cost .usage-v').innerText(), '$2.31+');
      assert.match(await usage.locator('.chip', { hasText: 'cost incomplete' }).getAttribute('title'), /4 usage records without a catalog price are not included/);
      await usage.getByRole('button', { name: 'Details' }).click();
      assert.match(await usage.locator('tr', { hasText: 'gpt-6-astra-preview' }).innerText(), /no price/);
      assert.deepEqual(await usage.locator('tfoot th, tfoot td').allInnerTexts(), ['Total', '37', '291,318', '0', '3,281,280', '42,535', '$2.31+']);
    } finally { await close(); }
  }
  {
    const { page, close } = await open('Dependency audit');
    try {
      assert.match(await page.locator('.usage.usage-none').innerText(), /Token usage\s*Not available\s*No requests counted from its transcript\./);
      assert.equal(await page.locator('.usage-bar').count(), 0, 'no empty bar or zeros');
    } finally { await close(); }
  }
});

test('themes and narrow widths: your prompts keep their bubble, the picker folds away, nothing overflows', { skip }, async () => {
  for (const [scheme, color] of [['light', 'rgb(221, 227, 234)'], ['dark', 'rgb(40, 49, 61)']]) {
    const { page, close } = await open('Storefront copy audit (coordinator)', { colorScheme: scheme });
    try {
      assert.equal(await page.locator('.msg.is-own .msg-bubble').first().evaluate((el) => getComputedStyle(el).backgroundColor), color, `${scheme} bubble`);
      const seg = await page.locator('.usage-seg.usage-part-output').evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.equal(seg, 'rgb(217, 119, 87)', 'output takes the Claude colour');
    } finally { await close(); }
  }
  for (const width of [760, 390]) {
    const { page, errors, close } = await open('Storefront copy audit (coordinator)', { width, height: 900, colorScheme: 'light' });
    try {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
      assert.equal(overflow, false, `no horizontal overflow at ${width}px`);
      assert.ok(await page.getByRole('button', { name: 'Mute' }).isVisible(), 'icon-only actions keep their names');
      if (width === 390) {
        assert.equal(await page.locator('.conv-picker').isVisible(), false, 'one column: the conversation');
        await page.getByRole('button', { name: 'Sessions' }).click();
        await page.locator('.conv-picker').waitFor();
        assert.equal(await page.locator('.conv-main').isVisible(), false);
        await page.getByRole('button', { name: 'Back to the conversation' }).click();
        await page.locator('.conv-main').waitFor();
        assert.equal(await page.locator('.conv-picker').isVisible(), false);
      }
      assert.deepEqual(errors, []);
    } finally { await close(); }
  }
});
