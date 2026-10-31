// Browser regression: many AgentHub tabs in ONE browser context (one HTTP/1.1 connection pool per
// host) share a single live stream per token through a SharedWorker, so pages keep loading.
// Skipped (not failed) when playwright-core or its cached Chromium is unavailable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sleep, startHub } from '../helpers.mjs';

let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const available = !!(chromium && fs.existsSync(chromium.executablePath()));
const skipNote = available ? false : 'playwright-core or its Chromium build is not available';

const TABS = 8;
let browser;
before(async () => { if (available) browser = await chromium.launch({ headless: true }); });
after(async () => { await Promise.race([browser?.close(), sleep(5000)]).catch(() => {}); });

const streams = async (H) => (await H.api('/api/state')).body.hub.liveStreams;
async function until(fn, ms = 10000) {
  const t0 = Date.now(); let last;
  while (Date.now() - t0 < ms) { last = await fn(); if (last) return last; await sleep(100); }
  return last;
}
function watch(page, errors) {
  page.on('console', (m) => { if (m.type() === 'error' && !/401|Unauthorized/i.test(m.text())) errors.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
}
const sharedWorkers = async () => {
  const cdp = await browser.newBrowserCDPSession();
  try { return (await cdp.send('Target.getTargets')).targetInfos.filter((t) => t.type === 'shared_worker'); } finally { await cdp.detach().catch(() => {}); }
};
/** Records every `log` event a tab is handed, through the shared worker's port or its own EventSource. */
function countDeliveries() {
  window.__liveLog = [];
  const note = (raw) => { try { window.__liveLog.push(JSON.parse(raw).text); } catch { /* not JSON */ } };
  if (window.SharedWorker) {
    const S = window.SharedWorker;
    window.SharedWorker = class extends S {
      constructor(...a) { super(...a); this.port.addEventListener('message', (e) => { if (e.data?.type === 'event' && e.data.event === 'log') note(e.data.data); }); }
    };
  }
  const E = window.EventSource;
  window.EventSource = class extends E {
    constructor(...a) { super(...a); this.addEventListener('log', (e) => note(e.data)); }
  };
}
/** Fire a real hook on the isolated hub; its log line must reach every tab exactly once, over the live stream. */
async function probe(H, pages, sid) {
  const line = `new claude session ${sid}`;
  await H.hook('claude', sid, 'SessionStart', { source: 'startup' });
  await Promise.all(pages.map((p, i) => p.getByText(line).first().waitFor({ timeout: 8000 })
    .catch(() => { throw new Error(`tab ${i} never received the live event for ${sid}`); })));
  await sleep(300); // a duplicate would arrive right behind the first copy
  for (const [i, p] of pages.entries()) {
    assert.equal(await p.evaluate((l) => window.__liveLog.filter((t) => t.startsWith(l)).length, line), 1, `tab ${i} got ${sid} exactly once`);
    assert.equal(await p.getByText(line).count(), 1, `tab ${i} shows ${sid} once`);
  }
}
const fakeVisibility = (page, state) => page.evaluate((s) => {
  Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
  Object.defineProperty(document, 'hidden', { value: s === 'hidden', configurable: true });
  document.dispatchEvent(new Event('visibilitychange'));
}, state);
const bfcacheCycle = (page) => page.evaluate(() => {
  window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
});

test(`${TABS} tabs in one context share one live stream per token: load, API, live events, reload, reconnect`, { skip: skipNote, timeout: 120000 }, async () => {
  let H = await startHub({ env: { AGENTHUB_TOKEN: 'tk' } });
  const home = H.tmp; const port = H.port;
  const ctx = await browser.newContext();
  await ctx.addInitScript(countDeliveries);
  const errors = [];
  try {
    const pages = [];
    for (let i = 0; i < TABS; i++) {
      const page = await ctx.newPage();
      watch(page, errors);
      await page.goto(`${H.base}/?token=tk#/activity`);
      await page.locator('.conn-live').waitFor({ timeout: 10000 });
      const status = await page.evaluate(async () => (await fetch('/api/state', { headers: { authorization: 'Bearer tk' } })).status);
      assert.equal(status, 200, `tab ${i} can still reach the API`);
      pages.push(page);
    }
    assert.equal(await streams(H), 1, 'one /events connection for every tab with the same token');
    const workers = await sharedWorkers();
    assert.equal(workers.length, 1, 'one shared worker');
    assert.ok(!workers[0].title.includes('tk') && !workers[0].url.includes('tk'), 'the token is not in the worker name or URL');
    await probe(H, pages, 'live-probe-1');

    // Reload every tab: each loads, goes live again, and the hub still sees one stream.
    for (const [i, page] of pages.entries()) {
      const t0 = Date.now();
      await page.reload();
      await page.locator('.conn-live').waitFor({ timeout: 10000 });
      assert.ok(Date.now() - t0 < 10000, `tab ${i} reloaded promptly`);
    }
    assert.equal(await until(async () => (await streams(H)) === 1), true, 'still one stream after reloads');
    await probe(H, pages, 'live-probe-2');

    // bfcache-style pagehide/pageshow: the tab detaches, reattaches, and keeps receiving events.
    await bfcacheCycle(pages[0]);
    await pages[0].locator('.conn-live').waitFor({ timeout: 10000 });
    await probe(H, pages, 'live-probe-3');

    // The hub restarts on the same port: the shared stream reconnects for every tab, still once.
    await H.stop();
    await Promise.all(pages.map((p) => p.locator('.conn-live').waitFor({ state: 'detached', timeout: 10000 })));
    H = await startHub({ home, port, env: { AGENTHUB_TOKEN: 'tk' } });
    await Promise.all(pages.map((p) => p.locator('.conn-live').waitFor({ timeout: 25000 })));
    assert.equal(await until(async () => (await streams(H)) === 1), true, 'one stream after reconnecting');
    await probe(H, pages, 'live-probe-4');

    // Closing the tab that first started the worker leaves the others on the same single stream.
    await pages.shift().close();
    await sleep(500);
    assert.equal(await streams(H), 1, 'the remaining tabs keep one stream');
    assert.equal((await sharedWorkers()).length, 1);
    await probe(H, pages, 'live-probe-5');

    // Another token in the same origin gets its own worker; a bad token is refused by the hub,
    // and the tk group's stream and workers are untouched.
    const bad = await ctx.newPage();
    watch(bad, errors);
    await bad.goto(`${H.base}/?token=wrong#/activity`);
    await bad.getByText('The hub rejected this token.').waitFor({ timeout: 10000 });
    assert.equal((await until(async () => (await sharedWorkers()).length === 2)), true, 'a separate worker for the other token');
    assert.equal(await streams(H), 1, 'the wrong token opened no stream');
    // A port that joins the tk worker with another token is refused (defence in depth behind the name).
    const refused = await pages[0].evaluate((name) => new Promise((resolve) => {
      const w = new SharedWorker('/ui/lib/live-worker.js?v=1', { name });
      w.port.onmessage = (ev) => { if (ev.data?.type === 'refused' || ev.data?.type === 'status') resolve(ev.data.type); };
      w.port.start();
      w.port.postMessage({ type: 'hello', token: 'wrong', events: ['log'] });
    }), workers[0].title);
    assert.equal(refused, 'refused');
    await bad.close();

    // The last tab of the group goes away: the stream is released.
    for (const page of pages) await page.close();
    assert.equal(await until(async () => (await streams(H)) === 0, 15000), true, 'no stream once every tab is closed');
  } finally {
    await ctx.close().catch(() => {});
    await H.stop();
  }
  assert.deepEqual(errors, [], 'no console/page errors');
});

test('without SharedWorker each tab uses its own stream, releases it while hidden or unloading, and resyncs', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { delete window.SharedWorker; });
  await ctx.addInitScript(countDeliveries);
  const errors = [];
  try {
    const pages = [];
    for (let i = 0; i < 3; i++) {
      const page = await ctx.newPage();
      watch(page, errors);
      await page.goto(`${H.base}/#/activity`);
      await page.locator('.conn-live').waitFor({ timeout: 10000 });
      pages.push(page);
    }
    assert.equal(await streams(H), 3, 'one stream per tab in fallback mode');

    await fakeVisibility(pages[0], 'hidden');
    assert.equal(await until(async () => (await streams(H)) === 2), true, 'a hidden tab releases its stream');
    await pages[0].locator('.conn-live').waitFor({ state: 'detached', timeout: 5000 });
    await pages[0].locator('.conn-paused', { hasText: 'Paused' }).waitFor({ timeout: 5000 }); // never claims Live
    await H.hook('claude', 'missed-while-hidden', 'SessionStart', { source: 'startup' });
    await pages[1].getByText('new claude session missed-while-hidden').waitFor({ timeout: 8000 });
    await fakeVisibility(pages[0], 'visible');
    await pages[0].locator('.conn-live').waitFor({ timeout: 10000 });
    await pages[0].getByText('new claude session missed-while-hidden').waitFor({ timeout: 8000 }); // resynced on return
    assert.equal(await until(async () => (await streams(H)) === 3), true);

    await pages[1].evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    assert.equal(await until(async () => (await streams(H)) === 2), true, 'pagehide releases the stream');
    await pages[1].evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    await pages[1].locator('.conn-live').waitFor({ timeout: 10000 });
    assert.equal(await until(async () => (await streams(H)) === 3), true, 'pageshow reconnects');

    await pages[2].reload();
    await pages[2].locator('.conn-live').waitFor({ timeout: 10000 });
    assert.equal(await until(async () => (await streams(H)) === 3), true, 'a reload does not leak a stream');
    await probe(H, pages, 'fallback-probe');
  } finally {
    await ctx.close().catch(() => {});
    await H.stop();
  }
  assert.deepEqual(errors, [], 'no console/page errors');
});

test('a tab that starts hidden, or misses run archive and transcript updates while its stream is released, catches up when shown', { skip: skipNote, timeout: 60000 }, async () => {
  const H = await startHub();
  const ctx = await browser.newContext();
  await ctx.addInitScript(() => { delete window.SharedWorker; });
  const errors = [];
  try {
    const fa = path.join(H.tmp, 'a.jsonl');
    const line = (o) => `${JSON.stringify({ timestamp: new Date().toISOString(), ...o })}\n`;
    fs.writeFileSync(fa, line({ type: 'user', message: { role: 'user', content: 'TRANSCRIPT-FIRST' } }));
    await H.hook('claude', 'wa', 'SessionStart', { source: 'startup', transcript_path: fa });
    await H.hook('codex', 'wb', 'SessionStart', { source: 'startup' });
    const runId = (await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:wa', b: 'codex:wb' }, params: { maxMessages: 10 } })).body.id;
    assert.ok(runId, 'a run to archive');

    // Starts hidden: state loads, the stream never opens, and the badge says Paused, not Live.
    const early = await ctx.newPage();
    watch(early, errors);
    await early.addInitScript(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    });
    await early.goto(`${H.base}/#/activity`);
    await early.locator('.conn-paused').waitFor({ timeout: 10000 });
    await early.getByText('new claude session wa').waitFor({ timeout: 8000 }); // the boot load
    assert.equal(await streams(H), 0, 'a hidden fallback tab holds no stream');
    await H.hook('claude', 'missed-before-open', 'SessionStart', { source: 'startup' });
    await sleep(300);
    await fakeVisibility(early, 'visible');
    await early.locator('.conn-live').waitFor({ timeout: 10000 });
    await early.getByText('new claude session missed-before-open').waitFor({ timeout: 8000 }); // caught up on the first open

    // Run archive and session transcript open; both miss updates while the tab is hidden.
    const page = await ctx.newPage();
    watch(page, errors);
    await page.goto(`${H.base}/#/runs/${runId}`);
    await page.locator('.conn-live').waitFor({ timeout: 10000 });
    await H.hook('claude', 'wa', 'UserPromptSubmit', { prompt: 'ARCHIVE-FIRST', transcript_path: fa });
    await page.locator('.archlist', { hasText: 'ARCHIVE-FIRST' }).waitFor({ timeout: 10000 });
    await fakeVisibility(page, 'hidden');
    await page.locator('.conn-paused').waitFor({ timeout: 5000 });
    await H.hook('claude', 'wa', 'UserPromptSubmit', { prompt: 'ARCHIVE-MISSED', transcript_path: fa });
    await sleep(1000); // well past the archive refresh debounce
    assert.equal(await page.getByText('ARCHIVE-MISSED').count(), 0, 'nothing arrives while released');
    await fakeVisibility(page, 'visible');
    await page.locator('.archlist', { hasText: 'ARCHIVE-MISSED' }).waitFor({ timeout: 10000 });
    assert.equal(await page.locator('.archlist', { hasText: 'ARCHIVE-FIRST' }).count(), 1, 'loaded items are kept');

    await page.goto(`${H.base}/#/conversations/claude%3Awa`);
    await page.locator('#view', { hasText: 'ARCHIVE-MISSED' }).waitFor({ timeout: 10000 }); // the conversation has loaded
    await page.locator('[data-act="open-transcript"]').click();
    await page.locator('.drawer').waitFor({ timeout: 5000 });
    await page.getByText('TRANSCRIPT-FIRST').first().waitFor({ timeout: 10000 });
    await fakeVisibility(page, 'hidden');
    await page.locator('.conn-paused').waitFor({ timeout: 5000 });
    fs.appendFileSync(fa, line({ type: 'user', message: { role: 'user', content: 'TRANSCRIPT-MISSED' } }));
    await fakeVisibility(page, 'visible');
    await page.getByText('TRANSCRIPT-MISSED').first().waitFor({ timeout: 10000 });
    await H.api(`/api/runs/${runId}/stop`, {});
  } finally {
    await ctx.close().catch(() => {});
    await H.stop();
  }
  assert.deepEqual(errors, [], 'no console/page errors');
});
