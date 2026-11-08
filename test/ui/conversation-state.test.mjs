import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../helpers.mjs';

let chromium;
try { ({ chromium } = await import('playwright-core')); } catch { /* optional browser runtime */ }
const available = chromium && fs.existsSync(chromium.executablePath());

test('conversation separates live status, old summaries, flow prompts and collapsed Claude notifications', { skip: available ? false : 'Chromium unavailable', timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-state-'));
  const llm = path.join(dir, 'llm.json');
  fs.writeFileSync(llm, JSON.stringify({ default: JSON.stringify({ headline: 'Awaiting instructions', summary: 'No work has begun.', state: 'idle' }), rules: [] }));
  const H = await startHub({ home: path.join(dir, 'hub'), env: { AGENTHUB_TEST_LLM: llm } });
  let browser;
  const notification = '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>Stop hook blocking error from command "Stop": [agent-hub] The complete instruction is stored in the local message archive. Nothing has been cut.</system-reminder>';
  try {
    await H.hook('claude', 'speaker', 'SessionStart');
    assert.equal((await H.api('/api/sessions/claude:speaker/summarize', {})).status, 200);
    const flow = { id: 'conversation-flow', name: 'Conversation flow', hold: false, roles: { implementer: {} }, params: {}, checks: {}, steps: [
      { id: 'work', role: 'implementer', prompt: 'Implement the requested change.', next: 'finish' },
      { id: 'finish', role: 'implementer', terminal: true },
    ] };
    assert.equal((await H.api('/api/flows/conversation-flow', flow, 'PUT')).status, 200);
    const run = await H.api('/api/runs', { flowId: flow.id, bindings: { implementer: 'claude:speaker' } });
    assert.equal(run.status, 200);
    await H.hook('claude', 'speaker', 'UserPromptSubmit', { prompt: notification });
    await H.hook('claude', 'speaker', 'UserPromptSubmit', { prompt: '<task-notification><summary>Background tests completed</summary><output>83 passed</output></task-notification>' });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, permissions: ['clipboard-read', 'clipboard-write'] });
    const errors = []; page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(H.base + '/#/conversations/claude%3Aspeaker');
    await page.getByText('Earlier summary', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Copy the session id' }).first().click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'speaker', 'copies the id the agent resumes by, without the hub prefix');
    const box = page.getByLabel('LLM summary');
    assert.match(await box.locator('summary').innerText(), /working/i);
    assert.doesNotMatch(await box.locator('summary').innerText(), /idle/i);
    assert.match(await box.innerText(), /out of date/);
    await page.getByText('Flow prompt', { exact: true }).waitFor();
    const card = page.locator('.msg').filter({ has: page.getByText('Hook delivery', { exact: true }) });
    assert.equal(await card.count(), 1);
    const details = card.locator('details');
    assert.equal(await details.getAttribute('open'), null);
    assert.doesNotMatch(await card.innerText(), /blocking error/);
    await details.locator('summary').click();
    assert.match(await card.innerText(), /blocking error/);
    await page.goto(H.base + '/#/runs/' + run.body.id);
    await page.getByRole('tab', { name: /^Messages/ }).click();
    const runCard = page.locator('.arch-item').filter({ has: page.getByText('Hook delivery', { exact: true }) });
    await runCard.waitFor();
    assert.equal(await runCard.locator('details').getAttribute('open'), null);
    assert.doesNotMatch(await runCard.innerText(), /blocking error/);
    await runCard.getByText('Show notification details', { exact: true }).click();
    assert.match(await runCard.innerText(), /blocking error/);
    const background = page.locator('.arch-item').filter({ has: page.getByText('Agent notification', { exact: true }) });
    assert.equal(await background.count(), 1);
    assert.equal(await background.locator('details').getAttribute('open'), null);
    assert.doesNotMatch(await background.innerText(), /<task-notification>/);
    assert.equal(await page.locator('.arch-item.arch-flow').count(), 1, 'only persisted hub provenance marks a flow instruction');
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await H.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const agent of ['claude', 'codex']) test(`${agent} progress arrives live in run Messages and conversations without exposing thinking or becoming a final reply`, { skip: available ? false : 'Chromium unavailable', timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${agent}-progress-ui-`));
  const file = path.join(dir, `${agent}.jsonl`);
  const H = await startHub({ home: path.join(dir, 'hub') });
  let browser;
  const append = text => fs.appendFileSync(file, agent === 'claude' ? JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: {
    stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: 'Hidden thinking text' }, { type: 'text', text }],
  } }) + '\n' : [
    { type: 'reasoning', summary: [{ text: 'Hidden thinking text' }] },
    { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text }] },
  ].map(payload => JSON.stringify({ type: 'response_item', timestamp: new Date().toISOString(), payload }) + '\n').join(''));
  try {
    fs.writeFileSync(file, '');
    await H.hook(agent, 'worker', 'SessionStart', { transcript_path: file });
    await H.hook('claude', 'reviewer', 'SessionStart');
    const run = await H.api('/api/runs', { flowId: 'relay', bindings: { a: `${agent}:worker`, b: 'claude:reviewer' } });
    assert.equal(run.status, 200);
    await H.hook(agent, 'worker', 'UserPromptSubmit', { transcript_path: file, prompt: 'Implement this task' });
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(H.base + '/#/runs/' + run.body.id);
    await page.getByRole('tab', { name: /^Messages/ }).click();
    await page.getByText('Implement this task', { exact: true }).waitFor();
    append('Checking **existing tests** before changing the implementation.');
    const card = page.locator('.arch-progress');
    await card.getByText('Progress', { exact: true }).waitFor();
    assert.equal(await card.locator('strong').innerText(), 'existing tests', 'progress renders as assistant Markdown');
    assert.equal(await page.getByText('Final reply', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Latest reply', exact: true }).count(), 0);
    assert.equal(await page.getByText('Hidden thinking text', { exact: true }).count(), 0);
    assert.equal(await card.locator('.hubsum').count(), 0, 'no per-update summary');

    await page.goto(H.base + `/#/conversations/${agent}%3Aworker`);
    await page.locator('.msg-progress').getByText('Progress', { exact: true }).waitFor();
    append('Now implementing the fix.');
    await page.locator('.msg-progress').getByText('Now implementing the fix.', { exact: true }).waitFor();
    assert.equal(await page.locator(`.msg-progress.ag-${agent}`).count(), 2);
    assert.equal(await page.getByText('Hidden thinking text', { exact: true }).count(), 0);
    assert.deepEqual(errors, []);
  } finally { await browser?.close(); await H.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
