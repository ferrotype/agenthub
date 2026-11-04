import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub, sleep } from '../helpers.mjs';
import { Db } from '../../server/core/db.mjs';
import { ingestTranscript } from '../../server/transport/transcript.mjs';

const line = (text, extra = {}) => JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(),
  message: { stop_reason: 'tool_use', content: [{ type: 'text', text }] }, ...extra }) + '\n';

test('Claude progress appears during work, stays distinct from final replies, and survives restart without duplicates', { timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-progress-'));
  const file = path.join(dir, 'claude.jsonl');
  let H = await startHub({ home: dir });
  const hook = (event, extra = {}) => H.hook('claude', 'worker', event, { transcript_path: file, ...extra });
  const messages = () => H.api('/api/sessions/claude:worker/messages?limit=500').then(r => r.body.items);
  try {
    const old = line('Old commentary', { timestamp: new Date(Date.now() - 86400000).toISOString() });
    fs.writeFileSync(file, old);
    await hook('SessionStart');
    await H.hook('claude', 'reviewer', 'SessionStart');
    const started = await H.api('/api/runs', { flowId: 'relay', bindings: { a: 'claude:worker', b: 'claude:reviewer' }, params: { maxMessages: 20 } });
    assert.equal(started.status, 200);
    const run = started.body;
    await hook('UserPromptSubmit', { prompt: 'Implement the task' });
    const progress = 'I am checking the existing tests. '.repeat(12);
    const rows = [line(progress), line('ignored', { message: { stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: 'private reasoning' }] } }),
      line('Sidechain commentary', { isSidechain: true }), line('Ambiguous text', { message: { content: [{ type: 'text', text: 'Ambiguous text' }] } })];
    fs.appendFileSync(file, rows.join(''));
    await hook('PreToolUse', { tool_name: 'Bash', tool_use_id: 't1' });
    let items = await messages();
    assert.deepEqual(items.filter(m => m.kind === 'progress').map(m => m.text), [progress]);
    assert.equal(items.filter(m => m.kind === 'assistant').length, 0);
    const entry = items.find(m => m.kind === 'progress');
    assert.deepEqual([entry.source, entry.runId, entry.role, entry.meta.file], ['transcript', run.id, 'a', file]);
    assert.equal((await H.api(`/api/messages/${entry.id}/summary`, {})).status, 409, 'progress is not sent to the message summarizer');
    await hook('PostToolUse', { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'npm test' } });
    items = await messages();
    assert.ok(items.find(m => m.kind === 'tool').id > entry.id, 'commentary precedes its tool call');

    const second = line('Now implementing the fix.');
    fs.appendFileSync(file, second.slice(0, -1));
    await hook('PreToolUse', { tool_name: 'Read', tool_use_id: 't2' });
    assert.equal((await messages()).filter(m => m.kind === 'progress').length, 1, 'partial JSONL waits for a newline');
    fs.appendFileSync(file, '\n');
    for (let i = 0; i < 50; i++) {
      items = await messages();
      if (items.some(m => m.text === 'Now implementing the fix.')) break;
      await sleep(100);
    }
    assert.ok(items.some(m => m.text === 'Now implementing the fix.'), 'periodic capture needs neither a tool hook nor Stop');
    const active = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(active.step, run.step, 'progress does not advance the flow');
    assert.equal(active.status, 'running');
    const runMessages = (await H.api(`/api/runs/${run.id}/messages`)).body.items;
    assert.equal(runMessages.filter(m => m.kind === 'progress').length, 2);
    assert.ok(runMessages.filter(m => m.kind === 'progress').every(m => !m.summary));

    const final = line('Implementation complete.', { message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Implementation complete.' }] } });
    fs.appendFileSync(file, final);
    await hook('Stop', { last_assistant_message: 'Implementation complete.' });
    items = await messages();
    assert.deepEqual(items.filter(m => m.kind === 'assistant').map(m => m.text), ['Implementation complete.']);
    assert.equal(items.filter(m => m.text === 'Implementation complete.').length, 1);
    assert.ok(!items.some(m => /private reasoning|Sidechain commentary|Ambiguous text|Old commentary/.test(m.text)));
    await H.stop();
    H = await startHub({ home: dir });
    await hook('PreToolUse', { tool_name: 'Read', tool_use_id: 'restart' });
    assert.equal((await messages()).filter(m => m.kind === 'progress').length, 2);
    const replacement = path.join(dir, 'replacement.jsonl');
    fs.writeFileSync(replacement, '{}\n' + old + rows.join('') + second + final);
    fs.renameSync(replacement, file);
    await hook('PreToolUse', { tool_name: 'Read', tool_use_id: 'rotation' });
    assert.equal((await messages()).filter(m => m.kind === 'progress').length, 2, 'rotation reuses transcript deduplication');

    await H.hook('claude', 'standalone', 'SessionStart', { transcript_path: file });
    fs.appendFileSync(file, line('Standalone progress.'));
    await H.hook('claude', 'standalone', 'PreToolUse', { transcript_path: file, tool_use_id: 'standalone' });
    const standalone = (await H.api('/api/sessions/claude:standalone/messages')).body.items.filter(m => m.kind === 'progress');
    assert.deepEqual(standalone.map(m => [m.text, m.runId]), [['Standalone progress.', null]]);
  } finally { await H.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('progress copy, transcript entry and cursor roll back together; late capture uses historical bindings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-progress-transaction-'));
  const db = new Db(':memory:');
  const file = path.join(dir, 'claude.jsonl');
  const T = Date.now() - 20000;
  const session = { id: 'claude:worker', agent: 'claude', transcriptPath: file, createdAt: T };
  const rows = [line('Earlier run progress', { timestamp: new Date(T + 1000).toISOString() }), line('Later run progress', { timestamp: new Date(T + 11000).toISOString() })];
  try {
    db.bind('old', 'implementer', session.id, { at: T });
    db.unbind('old', session.id, T + 4000);
    db.bind('new', 'reviewer', session.id, { at: T + 10000 });
    fs.writeFileSync(file, rows.join(''));
    let id = 0;
    const copy = e => db.insertMessage({ id: ++id, ...e, kind: 'progress' });
    assert.throws(() => ingestTranscript(db, session, { onProgress: e => { copy(e); throw new Error('write failed'); } }), /write failed/);
    assert.equal(db.cursor(session.id, file), null);
    assert.equal(db.messages({ sessionId: session.id }).total, 0);
    assert.equal(db.transcript({ runId: 'old' }).total, 0);
    ingestTranscript(db, session, { onProgress: copy });
    assert.deepEqual(db.messages({ sessionId: session.id }).items.map(m => [m.text, m.runId, m.role]), [
      ['Earlier run progress', 'old', 'implementer'], ['Later run progress', 'new', 'reviewer'],
    ]);
    ingestTranscript(db, session, { onProgress: copy });
    assert.equal(db.messages({ sessionId: session.id }).total, 2);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
