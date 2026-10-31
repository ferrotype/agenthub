import test from 'node:test';
import assert from 'node:assert/strict';
import { pendingResults, acknowledgeDelivery, resumeCommand } from './resume-state.mjs';

const fixture = () => ({ role: 'coordinator', contextProof: 'old-session-memory', receipts: [], inbox: [{ id: 'd1', kind: 'result', text: 'fresh-proof', injectedAt: 1, consumedAt: null }] });
const args = { deliveryId: 'd1', text: 'fresh-proof', contextProof: 'old-session-memory' };

test('an injected delivery stays pending until exact acknowledgement; replay is idempotent', () => {
  const a = fixture();
  assert.equal(pendingResults(a).length, 1);
  assert.deepEqual(acknowledgeDelivery(a, args, 10), { acknowledged: true, replayed: false, deliveryId: 'd1' });
  assert.equal(pendingResults(a).length, 0);
  assert.equal(acknowledgeDelivery(a, args, 20).replayed, true);
  assert.equal(a.receipts.length, 1);
  assert.equal(a.inbox[0].consumedAt, 10);
});
test('wrong delivery, text, actor role, or session memory cannot consume a result', () => {
  for (const changes of [{ deliveryId: 'elsewhere' }, { text: 'guess' }, { contextProof: 'new-session' }]) {
    const a = fixture(); assert.throws(() => acknowledgeDelivery(a, { ...args, ...changes }));
    assert.equal(pendingResults(a).length, 1); assert.equal(a.receipts.length, 0);
  }
  const a = fixture(); a.role = 'worker'; assert.throws(() => acknowledgeDelivery(a, args));
});
test('acknowledging one result leaves other results pending and does not complete the coordinator', () => {
  const a = fixture();
  a.inbox.push({ id: 'd2', kind: 'result', text: 'second-proof', consumedAt: null });
  acknowledgeDelivery(a, args, 10);
  assert.equal(a.done, false);
  assert.deepEqual(pendingResults(a).map(m => m.id), ['d2']);
  acknowledgeDelivery(a, { ...args, deliveryId: 'd2', text: 'second-proof' }, 20);
  assert.equal(a.done, true);
  assert.equal(a.receipts.length, 2);
});
test('Codex resume preserves restrictive launch flags and addresses the recorded session', () => {
  const initial = { cmd: 'codex', args: ['exec', '--json', '--sandbox', 'read-only', '-C', '/fixture', '-c', 'hooks.Stop=[]', '--', 'first'], env: {} };
  const out = resumeCommand(initial, 'codex', 'session-123', 'pending data');
  assert.deepEqual(out.args, ['exec', '--json', '--sandbox', 'read-only', '-C', '/fixture', '-c', 'hooks.Stop=[]', 'resume', 'session-123', '--', 'pending data']);
  assert.equal(initial.args.at(-1), 'first');
  assert.ok(!out.args.includes('--last'));
});
test('Claude resume replaces session creation without forking or dropping permissions', () => {
  const out = resumeCommand({ args: ['-p', '--session-id', 'id', '--permission-mode', 'dontAsk', '--', 'first'], env: {} }, 'claude', 'id', 'pending data');
  assert.deepEqual(out.args, ['-p', '--resume', 'id', '--permission-mode', 'dontAsk', '--', 'pending data']);
  assert.ok(!out.args.includes('--fork-session'));
  assert.throws(() => resumeCommand({ args: ['exec', '--', 'x'], env: {} }, 'codex', null, 'x'));
});
