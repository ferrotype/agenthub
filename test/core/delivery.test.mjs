import { startCodeHub as startHub } from '../code-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { sleep } from '../helpers.mjs';

test('long Unicode deliveries survive mailbox, held Stop, queued batches and archive write failure', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "delivery-' quoted-"));
  const H = await startHub({ home, env: { AGENTHUB_HOLD_SECONDS: '20' } });
  const text = '🟢é'.repeat(9000) + '\nFINAL REQUIREMENT';
  const recover = (payload) => {
    const command = payload.split('\n').find((line) => line.includes("'instruction' 'read'"));
    assert.ok(command, 'long UTF-8 text gets a complete archive reference');
    const base = command.replace(' --offset 0 --limit 12000', '');
    const read = (suffix = '') => execFileSync('/bin/sh', ['-c', base + suffix], { encoding: 'utf8' });
    const full = read();
    assert.equal(read(' --offset 0 --limit 12000') + read(' --offset 12000 --limit 12000') + read(' --offset 24000'), full, 'Unicode chunks reassemble exactly');
    assert.equal(spawnSync('/bin/sh', ['-c', base.replace(/'--ids' '[^']*'/, "'--ids' '999999'")]).status, 1, 'missing IDs fail explicitly');
    return full;
  };
  let db;
  try {
    await H.hook('claude', 'long', 'SessionStart');
    const poll = fetch(`${H.base}/mailbox/claude:long?wait=5000`).then((r) => r.json());
    await sleep(150);
    assert.equal((await H.api('/api/sessions/claude:long/send', { text })).body.transport, 'mailbox');
    assert.equal(recover((await poll).text), text);
    await H.api('/api/sessions/claude:long/send', { text });
    await H.api('/api/sessions/claude:long/send', { text: 'SECOND INSTRUCTION — preserve this too' });
    const batch = (await H.hook('claude', 'long', 'Stop', { last_assistant_message: 'done' })).body.reason;
    assert.equal(recover(batch), text + '\n\nSECOND INSTRUCTION — preserve this too');
    assert.equal((await H.api('/api/sessions/claude:long')).body.outbox.length, 0);
    await H.hook('claude', 'partner', 'SessionStart');
    const run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:long', reviewer: 'claude:partner' }, hold: true })).body;
    await H.hook('claude', 'long', 'UserPromptSubmit', { prompt: 'receive the Git handoff contract' });
    const held = H.hook('claude', 'long', 'Stop', { last_assistant_message: 'ready for partner', turn_id: 'held-turn' });
    await H.until((state) => state.sessions.find((s) => s.id === 'claude:long')?.held);
    assert.equal((await H.api('/api/sessions/claude:long/send', { text })).body.transport, 'stop-hook');
    assert.equal(recover((await held).body.reason), text);
    await H.api(`/api/runs/${run.id}/stop`, {});
    db = new DatabaseSync(path.join(home, 'hub/state.db'), { timeout: 5000 }); // the hub may still be committing the stopped run: wait for its lock (bounded)
    db.exec("CREATE TRIGGER fail_msgs BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'fixture disk failure'); END;");
    await H.api('/api/sessions/claude:long/send', { text });
    assert.equal((await H.hook('claude', 'long', 'Stop', { last_assistant_message: 'last turn', turn_id: 'archive-failure' })).body.reason, text, 'unavailable archive falls back to full inline text, never a broken pointer');
    db.exec('DROP TRIGGER fail_msgs');
  } finally { db?.close(); await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});
