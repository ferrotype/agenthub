// Comparing sessions in the browser: from Sessions, select four (two Claude, two Codex, one ended, one still working),
// compare, confirm the suggested starts and the handoffs, and read the report. The page makes no request but to the
// comparison routes, never opens a conversation, and leaves the unread counts as they were.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startHub } from '../helpers.mjs';

let chromium = null;
try { ({ chromium } = await import('playwright-core')); } catch { chromium = null; }
const skip = chromium && fs.existsSync(chromium.executablePath()) ? false : 'playwright-core or its Chromium build is not available';

const TASK = 'Make the search box remember the last query';
const SESSIONS = [['claude', 'ui-a', 'Alpha attempt'], ['claude', 'ui-b', 'Beta attempt'], ['codex', 'ui-c', 'Gamma attempt'], ['codex', 'ui-d', 'Delta attempt']];
const UNREAD = { 'claude:ui-a': 3, 'codex:ui-c': 1 };

test('browser: select four sessions, compare, confirm starts and handoffs, with no effect on the sessions', { skip }, async (t) => {
  const h = await startHub();
  fs.writeFileSync(path.join(h.tmp, 'inventory.json'), JSON.stringify({
    task: 'session-compare-ui', root: h.tmp, paths: ['hub/', 'HOME/', 'test-bin/', 'inventory.json'], sessions: SESSIONS.map(([a, s]) => `${a}:${s}`),
    processes: ['the disposable hub and one headless Chromium (closed in t.after)'], liveHubUsed: false, cleanup: 'Stop the hub, close the browser and remove this exact root.',
  }));
  t.after(async () => { await h.stop(); fs.rmSync(h.tmp, { recursive: true, force: true }); });
  for (const [agent, sid, name] of SESSIONS) {
    await h.hook(agent, sid, 'SessionStart');
    await h.api(`/api/sessions/${agent}:${sid}/name`, { name });
    await h.hook(agent, sid, 'UserPromptSubmit', { prompt: TASK });
    await h.hook(agent, sid, 'PostToolUse', { tool_name: 'Edit', tool_input: { file_path: 'search.ts' }, tool_response: 'ok' });
    if (sid !== 'ui-d') await h.hook(agent, sid, 'Stop', { last_assistant_message: `**Done** in ${sid}: the query is kept in localStorage.` });
  }
  await h.hook('claude', 'ui-b', 'SessionEnd', { reason: 'other' });
  const messagesBefore = (await h.api('/api/state')).body.sessions.map((s) => [s.id, s.messageCount, s.status, s.pendingCount]).sort();

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, reducedMotion: 'reduce' });
  await ctx.addInitScript((unread) => { if (!sessionStorage.getItem('seeded')) { localStorage.setItem('agenthub.unread', JSON.stringify(unread)); sessionStorage.setItem('seeded', '1'); } }, UNREAD);
  const page = await ctx.newPage();
  const errors = []; const writes = []; const hashes = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (r) => { if (r.method() !== 'GET') writes.push(`${r.method()} ${new URL(r.url()).pathname}`); });
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) hashes.push(new URL(f.url()).hash); });
  await page.exposeFunction('noteHash', (hash) => hashes.push(hash));
  await page.addInitScript(() => window.addEventListener('hashchange', () => window.noteHash(location.hash)));

  await page.goto(`${h.base}/#/sessions`);
  await page.getByRole('button', { name: 'Compare sessions' }).click();
  const compare = page.getByRole('region', { name: 'Compare sessions' }).getByRole('button', { name: 'Compare', exact: true });
  assert.equal(await compare.isDisabled(), true, 'needs at least two');
  // Ended sessions are hidden by default: show them, then pick all four (one by its checkbox, the rest by their rows).
  const showEnded = page.getByRole('checkbox', { name: 'Show ended' });
  if (!(await showEnded.isChecked())) await showEnded.check();
  await page.getByRole('checkbox', { name: 'Compare Alpha attempt' }).check();
  for (const name of ['Beta attempt', 'Gamma attempt', 'Delta attempt']) await page.getByRole('row', { name: `Select ${name}` }).click();
  await page.getByText('4 sessions selected').waitFor();
  await compare.click();
  await page.waitForURL(/#\/sessions\/compare\/[0-9a-f]+$/);
  const id = page.url().split('/').at(-1);

  const cols = page.locator('.cmp-col');
  await cols.nth(3).waitFor();
  assert.equal(await cols.count(), 4);
  assert.deepEqual(await cols.locator('.cmp-name').allTextContents(), SESSIONS.map(([, , name]) => name), 'in the order they were picked');
  await page.getByText('in 4 of 4 sessions').waitFor();
  await page.getByRole('button', { name: 'Confirm 4 suggested starts' }).click();
  await page.getByRole('button', { name: 'Start confirmed' }).nth(3).waitFor();
  for (const name of ['Alpha attempt', 'Beta attempt', 'Gamma attempt']) {
    const col = page.getByRole('region', { name });
    await col.getByRole('button', { name: 'Confirm handoff' }).click();
    await col.getByRole('button', { name: 'Handoff confirmed' }).waitFor();
    assert.match(await col.locator('.cmp-output').innerText(), /Done in ui-/);
  }
  const delta = page.getByRole('region', { name: 'Delta attempt' });
  await delta.getByText('No reply after the start yet: work in progress.').waitFor();
  await delta.getByText('so far', { exact: true }).waitFor();
  assert.match(await page.getByRole('region', { name: 'Alpha attempt' }).locator('.cmp-sec', { hasText: 'Direct usage' }).innerText(), /Unavailable/);
  await page.getByText('3 of 4 handoffs confirmed; the others are measured up to now, or to the session\'s end').waitFor();

  // Saved: the list shows it; reloading the report keeps every marker.
  await page.goto(`${h.base}/#/sessions/compare`);
  await page.getByRole('link', { name: '4 sessions compared' }).waitFor();
  await page.getByText('4/4 starts · 3/4 handoffs').waitFor();
  const rep = (await h.api(`/api/session-comparisons/${id}`)).body;
  assert.deepEqual(rep.members.map((m) => [m.start.state, m.handoff?.state ?? null]), [['confirmed', 'confirmed'], ['confirmed', 'confirmed'], ['confirmed', 'confirmed'], ['confirmed', null]]);

  assert.deepEqual(errors, []);
  assert.ok(writes.length >= 5, writes.join(', '));
  assert.deepEqual(writes.filter((w) => !/^(POST|PUT) \/api\/session-comparisons(\/[0-9a-f]+)?$/.test(w)), [], 'only comparison writes');
  assert.deepEqual(hashes.filter((x) => x.startsWith('#/conversations')), [], 'no conversation was opened');
  assert.deepEqual(JSON.parse(await page.evaluate(() => localStorage.getItem('agenthub.unread'))), UNREAD, 'unread counts untouched');
  const messagesAfter = (await h.api('/api/state')).body.sessions.map((s) => [s.id, s.messageCount, s.status, s.pendingCount]).sort();
  assert.deepEqual(messagesAfter, messagesBefore, 'no message, status or queued prompt changed');
});
