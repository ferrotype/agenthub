import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Db } from '../../server/core/db.mjs';

test('restart restores prompts and replies alongside recent tools without changing archive pagination', () => {
  const db = new Db(':memory:');
  try {
    const s = { id: 'claude:long', agent: 'claude', sessionId: 'long', createdAt: 1, messages: [], outbox: [] };
    db.persist({ sessions: { [s.id]: s }, runs: {}, alerts: [], repos: {}, msgSeq: 1000 });
    for (let id = 1; id <= 1000; id++) db.insertMessage({ id, sessionId: s.id, kind: id === 1 ? 'user' : id === 2 ? 'assistant' : 'tool', text: `message ${id}` });
    const restored = db.load().sessions[s.id].messages;
    assert.equal(restored.length, 400);
    assert.deepEqual(restored.slice(0, 2).map((m) => [m.id, m.kind]), [[1, 'user'], [2, 'assistant']]);
    assert.deepEqual(restored.slice(2).map((m) => m.id), Array.from({ length: 398 }, (_, i) => i + 603));
    const page = db.messages({ sessionId: s.id, before: 603, limit: 200 });
    assert.equal(page.total, 1000, 'every evicted tool remains archived');
    assert.equal(page.items.at(-1).id, 602);
    assert.deepEqual(db.load({ messageWindow: 2 }).sessions[s.id].messages.map((m) => m.id), [999, 1000]);
  } finally { db.close(); }
});

test('a conversation-heavy restart still reserves the latest forty entries for current activity', () => {
  const db = new Db(':memory:');
  try {
    const s = { id: 'claude:many', agent: 'claude', sessionId: 'many', createdAt: 1, messages: [], outbox: [] };
    db.persist({ sessions: { [s.id]: s }, runs: {}, alerts: [], repos: {}, msgSeq: 1100 });
    for (let id = 1; id <= 1100; id++) db.insertMessage({ id, sessionId: s.id, kind: id <= 1000 ? 'assistant' : 'tool', text: `message ${id}` });
    const restored = db.load().sessions[s.id].messages;
    assert.equal(restored.length, 400);
    assert.equal(restored[0].id, 641);
    assert.equal(restored[359].id, 1000);
    assert.deepEqual(restored.slice(-40).map((m) => m.id), Array.from({ length: 40 }, (_, i) => i + 1061));
  } finally { db.close(); }
});
