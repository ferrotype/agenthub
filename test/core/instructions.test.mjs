import test from 'node:test';
import assert from 'node:assert/strict';
import { readInstructionPage, canReadInstruction } from '../../server/core/instructions.mjs';

test('instruction authorization separates roles, runs, agents and incoming messages in the same session', () => {
  const role = { sessionId: 'claude:one', runId: 'run-one', role: 'implementer' };
  const agent = { sessionId: 'claude:one', agentId: 'agent-one' };
  const row = { session_id: role.sessionId, run_id: role.runId, run_role: role.role, direction: 'in', meta: '{}', text: '🚀first' };
  const peer = { ...row, meta: JSON.stringify({ agentId: agent.agentId, deliveryId: 'delivery-one' }), text: 'second🚀' };
  assert.equal(canReadInstruction(row, role), true);
  assert.equal(canReadInstruction(peer, agent), true);
  for (const bad of [null, { ...row, session_id: 'codex:other' }, { ...row, direction: 'out' }, { ...row, run_id: 'old-run' }, { ...row, run_role: 'reviewer' }, peer]) {
    assert.equal(canReadInstruction(bad, role), false);
  }
  for (const bad of [row, { ...peer, meta: '{}' }, { ...peer, meta: '{"agentId":"other-agent"}' }, { ...peer, session_id: 'other-session' }]) {
    assert.equal(canReadInstruction(bad, agent), false);
  }
  const db = { messageRow: id => ({ 1: row, 2: peer, 3: { ...row, text: 'last🚀' } })[id] };
  assert.throws(() => readInstructionPage(db, role, { messageIds: [1, 2], limit: 1 }), /no content returned/);
  const first = readInstructionPage(db, role, { messageIds: [3, 1], limit: 6 });
  const next = readInstructionPage(db, role, { messageIds: [3, 1], offset: first.nextOffset });
  assert.equal(first.text + next.text, 'last🚀\n\n🚀first');
  assert.equal(next.nextOffset, null);
  assert.equal(readInstructionPage(db, agent, { messageIds: [2] }).text, peer.text);
  for (const args of [{ messageIds: [] }, { messageIds: [1, 1] }, { messageIds: [1], offset: 100 }, { messageIds: [1], limit: Infinity }]) {
    assert.throws(() => readInstructionPage(db, role, args));
  }
});
