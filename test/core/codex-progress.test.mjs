import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub, sleep } from '../helpers.mjs';
import { Db } from '../../server/core/db.mjs';
import { ingestTranscript } from '../../server/transport/transcript.mjs';

const rec = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';
const response = (text, phase = 'commentary') => rec('response_item', { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }] });
const event = (text, phase = 'commentary') => rec('event_msg', { type: 'agent_message', phase, message: text });

test('Codex progress uses explicit commentary only and deduplicates paired records across captures', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-progress-dedup-'));
  const file = path.join(dir, 'rollout.jsonl');
  const db = new Db(':memory:');
  const s = { id: 'codex:worker', agent: 'codex', transcriptPath: file, createdAt: Date.now() - 1000 };
  let id = 0;
  const capture = () => ingestTranscript(db, s, { onProgress: e => db.insertMessage({ ...e, id: ++id, kind: 'progress' }) });
  try {
    fs.writeFileSync(file, response('Checking existing tests.'));
    capture();
    fs.appendFileSync(file, event('Checking existing tests.') + event('Implementing the fix.'));
    capture();
    fs.appendFileSync(file, response('Implementing the fix.')
      + rec('response_item', { type: 'reasoning', summary: [{ text: 'Private reasoning' }] })
      + response('Unmarked legacy reply', null) + event('Unmarked event reply', null)
      + response('Analysis text', 'analysis') + response('Done', 'final_answer')
      + rec('response_item', { type: 'message', role: 'user', phase: 'commentary', content: [{ type: 'input_text', text: 'User text' }] })
      + rec('response_item', { type: 'function_call', name: 'shell', arguments: '{}', call_id: 't1' })
      + response('Checking existing tests.'));
    capture();
    assert.deepEqual(db.messages({ sessionId: s.id }).items.map(m => m.text), ['Checking existing tests.', 'Implementing the fix.', 'Checking existing tests.']);
    capture();
    assert.equal(db.messages({ sessionId: s.id }).total, 3);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Codex CLI commentary reaches Messages during the turn, without routing, and resumes its cursor after restart', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-progress-live-'));
  const file = path.join(dir, 'rollout.jsonl');
  let H = await startHub({ home: dir });
  const hook = (eventName, extra = {}) => H.hook('codex', 'worker', eventName, { transcript_path: file, ...extra });
  const messages = () => H.api('/api/sessions/codex:worker/messages?limit=500').then(r => r.body.items);
  try {
    fs.writeFileSync(file, rec('session_meta', { id: 'worker', originator: 'codex_exec', source: 'cli', cwd: dir }));
    await hook('SessionStart');
    await H.hook('claude', 'reviewer', 'SessionStart');
    const run = await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'codex:worker', b: 'claude:reviewer' }, params: { maxMessages: 20 } });
    assert.equal(run.status, 200);
    await hook('UserPromptSubmit', { prompt: 'Implement this task' });
    fs.appendFileSync(file, response('Checking the implementation.')
      + rec('response_item', { type: 'reasoning', summary: [{ text: 'Private reasoning' }] })
      + response('Unmarked legacy reply', null) + response('Not a progress update', 'final_answer'));
    let items;
    for (let i = 0; i < 60; i++) {
      items = await messages();
      if (items.some(m => m.kind === 'progress')) break;
      await sleep(100);
    }
    const progress = items.find(m => m.kind === 'progress');
    assert.ok(progress, 'polling surfaces commentary without a tool or Stop hook');
    assert.deepEqual([progress.text, progress.runId, progress.role, progress.source], ['Checking the implementation.', run.body.id, 'a', 'transcript']);
    assert.ok(!items.some(m => m.kind === 'assistant' || /Private reasoning|Unmarked legacy|Not a progress/.test(m.text)));
    assert.equal((await H.api(`/api/runs/${run.body.id}`)).body.step, run.body.step);
    assert.equal((await H.api(`/api/runs/${run.body.id}/messages`)).body.items.filter(m => m.kind === 'progress').length, 1);

    await H.stop();
    H = await startHub({ home: dir });
    fs.appendFileSync(file, response('Implementation complete.', 'final_answer'));
    await hook('Stop', { last_assistant_message: 'Implementation complete.' });
    items = await messages();
    assert.equal(items.filter(m => m.kind === 'progress').length, 1);
    assert.deepEqual(items.filter(m => m.kind === 'assistant').map(m => m.text), ['Implementation complete.']);
    assert.equal(items.filter(m => m.text === 'Implementation complete.').length, 1);
  } finally { await H.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});
