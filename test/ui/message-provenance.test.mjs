// Message labels from recorded provenance (docs/api.md: Message labels, Codex queue echoes): a Codex prompt that is
// exactly a queued hub delivery is never shown as typed, and a reply to a queue entry no run is owed says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messagePresentation } from '../../ui/lib/message.js';

test('a queued delivery echo and a late reply are labelled from their metadata, not their text', () => {
  const typed = messagePresentation({ kind: 'user', source: 'hook', text: '[agent-hub] looks like a delivery' });
  assert.deepEqual([typed.label, typed.echo], ['Prompt', null], 'a prefix in the text proves nothing');
  const echo = messagePresentation({ kind: 'user', source: 'hook', text: 'x', meta: { queueEcho: { ids: [4], runIds: ['r1'], stale: false } } });
  assert.deepEqual([echo.label, echo.icon, echo.delivery], ['Queued delivery started', 'hub', null]);
  assert.equal(messagePresentation({ kind: 'user', source: 'hook', text: 'x', meta: { queueEcho: { ids: [4], runIds: ['r0'], stale: true } } }).label, 'Late queued delivery');
  assert.equal(messagePresentation({ kind: 'assistant', source: 'hook', text: 'old answer', meta: { lateQueued: { live: [] } } }).label, 'Reply to a late queued delivery');
  assert.equal(messagePresentation({ kind: 'assistant', source: 'hook', text: 'answer' }).label, 'Final reply');
});
