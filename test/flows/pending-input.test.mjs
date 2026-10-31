import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startHub } from '../helpers.mjs';
import { FlowEngine } from '../../server/flows/engine.mjs';

test('queued input drained while a step handover settles still prevents routing the older Stop', async () => {
  let release;
  const s = { id: 'codex:worker', outbox: [{ text: 'Owner note' }] };
  const run = { id: 'r', status: 'running', expecting: { stepId: 'work', listen: [s.id] } };
  const engine = Object.assign(Object.create(FlowEngine.prototype), {
    hub: { runs: { r: run }, log() {} }, entering: new Set(['r']), gen: new Map(),
    waitSettled: () => new Promise((r) => { release = r; }),
    stepOf() { throw Error('The pre-note response must not reach checks or routing'); },
  });
  const stopped = engine.onStop(s, 'Finished before seeing the note');
  s.outbox = []; engine.entering.clear(); release(true);
  assert.equal(await stopped, null); assert.equal(run.status, 'running');
});

for (const hold of [false, true]) for (const agent of ['claude', 'codex']) {
  test(`${agent} ${hold ? 'held' : 'mailbox'} flow waits for queued owner input before handing work to the reviewer`, async () => {
    const H = await startHub({ env: { AGENTHUB_HOLD_SECONDS: '2' } });
    try {
      const flow = { id: 'pending-owner-input', name: 'Pending owner input', roles: { implementer: {}, reviewer: {} }, params: {}, checks: {}, steps: [
        { id: 'work', role: 'implementer', prompt: 'Implement the task', next: 'review' },
        { id: 'review', role: 'reviewer', prompt: 'Review this final output: {{message}}', next: 'done' },
        { id: 'done', role: 'reviewer', terminal: true },
      ] };
      assert.equal((await H.api(`/api/flows/${flow.id}`, flow, 'PUT')).status, 200);
      await H.hook(agent, 'worker', 'SessionStart');
      await H.hook('claude', 'reviewer', 'SessionStart');
      const result = await H.api('/api/runs', { flowId: flow.id, hold, bindings: { implementer: `${agent}:worker`, reviewer: 'claude:reviewer' } });
      assert.equal(result.status, 200);
      const run = result.body;
      await H.hook(agent, 'worker', 'UserPromptSubmit', { prompt: 'Start' });
      // Exercise both the run-role composer and the session's Send to composer.
      const sent = agent === 'claude'
        ? await H.api(`/api/runs/${run.id}/message`, { role: 'implementer', text: 'Also fix the keyboard menu and include it in your final output.' })
        : await H.api(`/api/sessions/${agent}:worker/send`, { text: 'Also fix the keyboard menu and include it in your final output.' });
      assert.equal(sent.body.transport, 'outbox-at-stop');
      const first = await H.hook(agent, 'worker', 'Stop', { last_assistant_message: 'The original work is complete.', turn_id: 'before-note' });
      assert.equal(first.body.decision, 'block');
      assert.match(first.body.reason, /Also fix the keyboard menu/);
      const waiting = (await H.api(`/api/runs/${run.id}`)).body;
      assert.equal(waiting.step, 'work', 'the old response must not hand the checkout to the reviewer');
      assert.equal(waiting.stepMessages?.work, undefined, 'checks must wait for the response addressing the note');
      assert.equal((await H.api('/api/sessions/claude:reviewer')).body.outbox.length, 0);

      const second = H.hook(agent, 'worker', 'Stop', { last_assistant_message: 'Work and keyboard menu are complete.', turn_id: 'after-note', stop_hook_active: true });
      const reviewing = await H.until(s => s.runs.find(r => r.id === run.id)?.step === 'review');
      assert.equal(reviewing.runs.find(r => r.id === run.id)?.step, 'review');
      const queued = (await H.api('/api/sessions/claude:reviewer')).body.outbox;
      assert.equal(queued.length, 1);
      assert.match(queued[0].text, /Work and keyboard menu are complete/);
      assert.doesNotMatch(queued[0].text, /The original work is complete/);
      await H.hook('claude', 'reviewer', 'UserPromptSubmit', { prompt: 'Review' });
      await H.hook('claude', 'reviewer', 'Stop', { last_assistant_message: 'Approved', turn_id: 'reviewed' });
      await second;
      const done = await H.until(s => s.runs.find(r => r.id === run.id)?.status === 'done');
      assert.equal(done.runs.find(r => r.id === run.id)?.status, 'done');
    } finally { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
  });
}
