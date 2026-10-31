import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startHub, sleep } from '../helpers.mjs';
import { messagePresentation, senderRole } from '../../ui/lib/message.js';

async function eventually(read, predicate) {
  for (let i = 0; i < 100; i++) { const value = await read(); if (predicate(value)) return value; await sleep(50); }
  throw new Error('Archive did not reach the expected persisted state');
}

test('archive labels require persisted flow provenance and report actual delivery', () => {
  const flow = { source: 'hub', kind: 'partner', meta: { runId: 'r', type: 'step', step: 'review' } };
  for (const [it, label, delivery] of [
    [flow, 'Flow prompt', 'queued'],
    [{ ...flow, meta: { ...flow.meta, from: 'claude:a' }, deliveredAt: 5, transport: 'outbox-at-stop' }, 'Flow handoff', 'delivered'],
    [{ ...flow, meta: { ...flow.meta, type: 'final' }, transport: 'cancelled' }, 'Flow completion', 'cancelled'],
    [{ ...flow, meta: { ...flow.meta, type: 'kickoff' }, transport: 'superseded' }, 'Flow prompt', 'superseded'],
    [{ ...flow, meta: { ...flow.meta, type: 'manual' } }, 'Coordinator message', 'queued'],
    [{ ...flow, meta: { from: 'ui' }, transport: 'mailbox', deliveredAt: 5 }, 'Coordinator message', 'delivered'],
    [{ ...flow, meta: { runId: 'r', type: 'unknown' } }, 'Hub message', 'queued'],
    [{ ...flow, meta: { type: 'step' } }, 'Hub message', 'queued'],
    [{ ...flow, source: 'hook', kind: 'user', text: '[agent-hub] human quote' }, 'Prompt', null],
    [{ source: 'hook', kind: 'user', text: 'Reply READY', meta: { launchPrompt: true, runId: 'r', role: 'implementer' } }, 'Startup prompt', null],
    [{ source: 'hook', kind: 'user', text: '[agenthub] You were started by AgentHub. Reply READY' }, 'Prompt', null],
    [{ source: 'hook', kind: 'assistant', text: 'Done' }, 'Final reply', null],
    [{ source: 'hook', kind: 'assistant', text: '' }, 'Reply unavailable', null],
  ]) {
    const actual = messagePresentation(it);
    assert.deepEqual([actual.label, actual.delivery], [label, delivery]);
  }
  assert.equal(senderRole({ ...flow, ts: 10, meta: { from: 'claude:a' } }, { bindings: { reviewer: 'claude:a' }, bindingHistory: [
    { sessionId: 'claude:a', role: 'implementer', boundAt: 1, unboundAt: 20 },
    { sessionId: 'claude:a', role: 'reviewer', boundAt: 20, unboundAt: null },
  ] }), 'implementer', 'sender uses historical role, not current swapped role');
});

const flow = { id: 'archive-completion', name: 'Archive completion fixture', hold: false, roles: { implementer: {} }, params: {}, checks: {}, steps: [
  { id: 'work', role: 'implementer', prompt: 'Do the work', next: 'finish', passive: true },
  { id: 'finish', role: 'implementer', terminal: true, prompt: 'Report completion', passive: true },
] };

test('Codex completion echoes match lossless inline and archive delivery: batches, queue push and flush', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-echo-'));
  const bin = path.join(home, 'bin'), pushed = path.join(home, 'pushed.json');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}\nimport fs from 'node:fs';\nconst arg = (name) => process.argv.find((a) => a.startsWith(name + '='))?.slice(name.length + 1);\nfs.writeFileSync(${JSON.stringify(pushed)}, JSON.stringify({ thread: arg('--thread'), text: arg('--message') }));\n`, { mode: 0o755 });
  const H = await startHub({ home, env: { PATH: `${bin}:${process.env.PATH}` } });
  try {
    for (const mode of ['single', 'batch', 'truncated', 'direct-truncated', 'queue-flush', 'quoted', 'cut-away']) {
      const long = ['truncated', 'direct-truncated', 'queue-flush'].includes(mode);
      const original = long ? 'Report completion: ' + 'Full terminal instruction. '.repeat(2000) : 'Report completion';
      const spec = { ...flow, steps: [flow.steps[0], { ...flow.steps[1], prompt: original }] };
      assert.equal((await H.api(`/api/flows/${flow.id}`, spec, 'PUT')).status, 200);
      await H.hook('codex', mode, 'SessionStart');
      const run = (await H.api('/api/runs', { flowId: flow.id, bindings: { implementer: `codex:${mode}` } })).body;
      if (mode !== 'direct-truncated') await H.hook('codex', mode, 'UserPromptSubmit', { prompt: 'work' });
      const batched = ['batch', 'truncated', 'queue-flush', 'cut-away'].includes(mode);
      const prefix = mode === 'cut-away' ? 'Earlier note. '.repeat(4000) : 'Earlier coordinator note.';
      if (batched) await H.api(`/api/sessions/codex:${mode}/send`, { text: prefix });
      await H.api(`/api/runs/${run.id}/advance`, { stepId: 'finish' });
      let delivered;
      if (['direct-truncated', 'queue-flush'].includes(mode)) {
        if (mode === 'queue-flush') await H.hook('codex', mode, 'Interrupt');
        delivered = (await eventually(() => { try { return JSON.parse(fs.readFileSync(pushed, 'utf8')); } catch { return {}; } }, (x) => x.thread === mode)).text;
        await H.until((s) => s.sessions.find((x) => x.id === `codex:${mode}`)?.completionReply);
      } else {
        delivered = (await H.hook('codex', mode, 'Stop', { last_assistant_message: 'Before delivery', turn_id: 'before' })).body.reason;
      }
      assert.equal(typeof delivered, 'string');
      if (long || mode === 'cut-away') {
        assert.match(delivered, /Nothing has been cut/); assert.ok(delivered.length < 4000);
        const command = delivered.split('\n').find((line) => line.includes("'instruction' 'read'"));
        const full = execFileSync('/bin/sh', ['-c', command.replace(' --offset 0 --limit 12000', '')], { encoding: 'utf8' });
        assert.equal(full, batched ? `${prefix}\n\n${original}` : original, 'the executable archive reference recovers every queued byte');
      } else if (batched) assert.ok(delivered.startsWith(prefix), 'inline batch includes the coordinator note');
      const prompt = mode === 'quoted' ? `A different prompt quoting: ${delivered}` : delivered;
      await H.hook('codex', mode, 'UserPromptSubmit', { prompt, prompt_id: 'echo' });
      const reply = `Completion reply for ${mode}`;
      await H.hook('codex', mode, 'Stop', { last_assistant_message: reply, turn_id: 'after' });
      const items = (await H.api(`/api/runs/${run.id}/messages`)).body.items;
      const terminal = items.find((m) => m.meta?.type === 'final');
      assert.equal(terminal.text, original, 'full archived instruction never changes with transport references');
      const result = items.find((m) => m.text === reply);
      if (mode === 'quoted') assert.equal(result, undefined, 'a different prompt must not inherit attribution');
      else assert.equal(result?.meta?.completionPromptId, terminal.id, `${mode}: echoed delivery retains its completion association`);
    }
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('a delivered terminal prompt owns exactly one post-run reply, across restart, with summary and original provenance', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-completion-'));
  const fake = path.join(home, 'llm.json');
  const log = path.join(home, 'llm.log');
  fs.writeFileSync(fake, JSON.stringify({ log, rules: [{ match: '^Summarize', reply: 'Completion summary.' }], default: '{}' }));
  let H = await startHub({ home, env: { AGENTHUB_TEST_LLM: fake } });
  try {
    assert.equal((await H.api(`/api/flows/${flow.id}`, flow, 'PUT')).status, 200);
    await H.hook('claude', 'completion', 'SessionStart');
    const run = (await H.api('/api/runs', { flowId: flow.id, bindings: { implementer: 'claude:completion' } })).body;
    await H.hook('claude', 'completion', 'UserPromptSubmit', { prompt: 'work' });
    await H.hook('claude', 'completion', 'Stop', { last_assistant_message: 'Work finished', turn_id: 'work' });
    const state = await H.until((s) => s.runs.find((r) => r.id === run.id)?.status === 'done' && s.sessions.find((x) => x.id === 'claude:completion')?.completionReply);
    assert.equal(state.runs.find((r) => r.id === run.id)?.status, 'done');
    const messages = () => H.api(`/api/runs/${run.id}/messages`).then((r) => r.body.items);
    const completion = (await eventually(messages, (items) => items.some((m) => m.meta?.type === 'final' && m.deliveredAt))).find((m) => m.meta?.type === 'final');
    assert.ok(completion.deliveredAt, 'terminal prompt was really delivered');
    await H.stop();
    H = await startHub({ home, env: { AGENTHUB_TEST_LLM: fake } });
    const original = `Completion final. ${'Preserve the full original response. '.repeat(20)}END`;
    const file = path.join(home, 'transcript.jsonl');
    fs.writeFileSync(file, JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'Intermediate commentary must not become a summarized reply.' }] } }) + '\n');
    await H.hook('claude', 'completion', 'Stop', { last_assistant_message: original, turn_id: 'completion', transcript_path: file });
    let reply;
    for (let i = 0; i < 100; i++) {
      reply = (await messages()).find((m) => m.text === original);
      if (reply?.summary?.status === 'done') break;
      await sleep(50);
    }
    assert.ok(reply, 'post-run final is in Messages');
    assert.deepEqual([reply.role, reply.source, reply.meta.completionPromptId, reply.summary?.text, reply.summary?.model], ['implementer', 'hook', completion.id, 'Completion summary.', 'test/fake-llm']);
    assert.equal((await H.api(`/api/messages/${reply.id}`)).body.text, original);
    assert.ok((await H.api(`/api/runs/${run.id}/transcript`)).body.items.some((e) => e.text === original && e.source === 'stop-hook'));
    assert.ok(!(await messages()).some((m) => m.text.includes('Intermediate commentary')));
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse).filter((c) => c.prompt.startsWith('Summarize'));
    assert.equal(calls.length, 1); assert.ok(calls[0].prompt.includes(original));
    await H.hook('claude', 'completion', 'Stop', { last_assistant_message: 'An unrelated later reply', turn_id: 'later' });
    assert.ok(!(await messages()).some((m) => m.text === 'An unrelated later reply'), 'association is consumed once');
  } finally { await H.stop(); fs.rmSync(home, { recursive: true, force: true }); }
});

test('completion attribution waits for delivery, clears on a new human turn, and never guesses missing Stop text', async () => {
  const H = await startHub();
  try {
    await H.api(`/api/flows/${flow.id}`, flow, 'PUT');
    for (const mode of ['new-human', 'new-run', 'rebind-ended', 'interrupt', 'empty', 'missing']) {
      await H.hook('claude', mode, 'SessionStart');
      const run = (await H.api('/api/runs', { flowId: flow.id, bindings: { implementer: `claude:${mode}` } })).body;
      await H.api(`/api/runs/${run.id}/advance`, { stepId: 'finish' });
      const messages = () => H.api(`/api/runs/${run.id}/messages`).then((r) => r.body.items);
      let items = await eventually(messages, (items) => items.some((m) => m.meta?.type === 'final' && m.transport));
      const completion = items.find((m) => m.meta?.type === 'final');
      assert.equal(completion.transport, 'outbox-next-prompt'); assert.equal(completion.deliveredAt, undefined);
      assert.equal(items.find((m) => m.meta?.type === 'step').transport, 'superseded');
      // This Stop precedes injection: only the following turn can answer the terminal prompt.
      await H.hook('claude', mode, 'Stop', { last_assistant_message: 'Before injection', turn_id: 'before' });
      assert.ok(!(await H.api(`/api/runs/${run.id}/messages`)).body.items.some((m) => m.text === 'Before injection'));
      if (mode === 'new-human') await H.hook('claude', mode, 'UserPromptSubmit', { prompt: 'A new human task' });
      if (mode === 'interrupt') await H.hook('claude', mode, 'Interrupt');
      if (['new-run', 'rebind-ended'].includes(mode)) {
        const next = (await H.api('/api/runs', { flowId: flow.id, bindings: { implementer: `claude:${mode}` } })).body;
        if (mode === 'rebind-ended') await H.api(`/api/runs/${next.id}/stop`, {});
      }
      await H.hook('claude', mode, 'Stop', { turn_id: 'after', ...(mode === 'missing' ? {} : { last_assistant_message: mode === 'empty' ? '' : 'After injection' }) });
      items = (await H.api(`/api/runs/${run.id}/messages`)).body.items;
      if (['empty', 'missing'].includes(mode)) {
        const reply = items.find((m) => m.kind === 'assistant');
        assert.equal(reply.text, ''); assert.equal(reply.summary, undefined);
        assert.equal(reply.meta.completionPromptId, completion.id);
      } else assert.ok(!items.some((m) => m.text === 'After injection'), `${mode} does not inherit the old completion`);
    }
  } finally { await H.stop(); fs.rmSync(H.tmp, { recursive: true, force: true }); }
});
