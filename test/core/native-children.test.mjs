// Native children (Codex spawned threads, Claude subagents and workflow workers) name their root
// session in every hook. They are recorded under it, never acted on as its own events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../helpers.mjs';
import { hookChild, noteChild, claudeChildFiles } from '../../server/core/native-children.mjs';

const A = '01a28008-3f2d-7da1-95a9-6be869a2245f'; // parent (root) thread
const B = '01a28008-4018-7fd1-8434-b8c3de5df61a'; // its spawned child
const Z = '01a28008-5555-7fd1-8434-b8c3de5df61a'; // an unrelated root
const C = '01a28008-6666-7fd1-8434-b8c3de5df61a'; // that root's child
const ts = (s) => `2026-12-16T18:05:${String(s).padStart(2, '0')}.000Z`;
const line = (type, payload, s = 0) => JSON.stringify({ timestamp: ts(s), type, payload }) + '\n';
const tokens = (input, output) => ({ input_tokens: input, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output });
const meta = (id, root, parent) => line('session_meta', parent
  ? { id, session_id: root, parent_thread_id: parent, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1 } } } }
  : { id, session_id: id, cwd: '/w', source: 'exec' });
const request = (thread, response, u, model, s) => line('token_usage_record', { thread_id: thread, response_id: response, model, usage: u, thread_token_usage: u }, s)
  + line('event_msg', { type: 'token_count', info: { total_token_usage: u, last_token_usage: u } }, s);
const tmp = (t, name) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), name)); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('hook input reaches no object prototype and no unrelated thread\'s or folder\'s file', t => {
  const dir = tmp(t, 'native-children-guards-');
  for (const name of ['constructor', '__proto__', 'toString']) assert.equal(hookChild('codex', { session_id: A, hook_event_name: name }), null, name);
  // Any other agent_id marks a child; one unusable as a key leaves it unidentified.
  const odd = hookChild('codex', { session_id: A, hook_event_name: 'PostToolUse', agent_id: '__proto__' });
  assert.equal(odd.id, null);
  const s = { agent: 'codex' };
  noteChild(s, odd, { hook_event_name: 'PostToolUse' }, 1);
  noteChild(s, { id: '__proto__', lifecycle: 'start' }, { hook_event_name: 'SubagentStart' }, 2);
  noteChild(s, { id: 'constructor', lifecycle: 'stop' }, { hook_event_name: 'SubagentStop' }, 3);
  assert.deepEqual(Object.keys(s.children).sort(), ['constructor', 'unidentified']);
  assert.deepEqual([s.children.unidentified.events, s.children.constructor.status], [2, 'stopped']);
  assert.equal(({}).events, undefined);

  // A child rollout of another root, named by a hook of A: not adopted, not read for A's usage.
  const foreign = path.join(dir, 'foreign.jsonl');
  fs.writeFileSync(foreign, meta(C, Z, Z));
  const c = hookChild('codex', { session_id: A, hook_event_name: 'SubagentStart', agent_id: C, transcript_path: foreign });
  assert.deepEqual([c.id, c.transcriptPath, c.conflict], [C, null, true]);
  const own = path.join(dir, 'own-child.jsonl');
  fs.writeFileSync(own, meta(B, A, A));
  assert.equal(hookChild('codex', { session_id: A, hook_event_name: 'SubagentStart', agent_id: B, transcript_path: own }).transcriptPath, own);

  // Claude: a subagent file is the session's only inside `<its transcript's folder>/<session>/subagents/`.
  const sid = 'aaaa1111-2222-4333-8444-555566667777';
  const main = path.join(dir, 'p', `${sid}.jsonl`);
  const stop = (file) => hookChild('claude', { session_id: sid, hook_event_name: 'SubagentStop', agent_id: 'x1', transcript_path: main, agent_transcript_path: file });
  assert.equal(stop(path.join(dir, 'p', sid, 'subagents', 'agent-x1.jsonl')).transcriptPath, path.join(dir, 'p', sid, 'subagents', 'agent-x1.jsonl'));
  for (const file of [path.join(dir, 'q', sid, 'subagents', 'agent-x1.jsonl'), `${dir}/p/${sid}/subagents/../../../q/${sid}/subagents/agent-x1.jsonl`]) {
    assert.deepEqual([stop(file).transcriptPath, stop(file).conflict], [null, true], file);
  }
});

test('a late callback from a completed turn leaves a reused native worker on its current turn', () => {
  for (const agent of ['codex', 'claude']) {
    const s = { agent };
    const event = (lifecycle, turn, at) => noteChild(s, { id: B, lifecycle }, {
      hook_event_name: lifecycle === 'start' ? 'SubagentStart' : lifecycle === 'stop' ? 'SubagentStop' : 'PostToolUse',
      turn_id: turn, model: turn === 'one' ? 'first' : 'second',
    }, at);
    event('start', 'one', 1);
    event('stop', 'one', 2);
    event('start', 'two', 3);
    event('stop', 'one', 4);
    event('start', 'one', 5);
    const worker = event(null, 'one', 6);
    assert.deepEqual([worker.status, worker.turnId, worker.model, worker.stoppedAt], ['running', 'two', 'second', null], agent);
    assert.equal(event('stop', 'two', 7).status, 'stopped');
  }
});

test('Claude worker files are listed from real folders inside the session folder only', t => {
  const dir = tmp(t, 'native-children-files-');
  const sid = 'aaaa1111-2222-4333-8444-555566667777';
  const project = path.join(dir, 'proj'); const sub = path.join(project, sid, 'subagents');
  fs.mkdirSync(path.join(sub, 'workflows', 'wf1'), { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), '');
  fs.writeFileSync(path.join(sub, 'workflows', 'wf1', 'agent-w1.jsonl'), '');
  const elsewhere = path.join(dir, 'elsewhere'); fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'agent-b1.jsonl'), '');
  fs.symlinkSync(elsewhere, path.join(sub, 'workflows', 'linked'));
  fs.symlinkSync(path.join(elsewhere, 'agent-b1.jsonl'), path.join(sub, 'agent-c1.jsonl'));
  assert.deepEqual(claudeChildFiles(path.join(project, `${sid}.jsonl`), sid).files.map(f => [f.rel, f.kind]), [['agent-a1', 'subagent'], ['workflows/wf1/agent-w1', 'workflow']]);
  const other = 'cccc1111-2222-4333-8444-555566667777';
  fs.symlinkSync(path.join(project, sid), path.join(project, other));
  assert.deepEqual(claudeChildFiles(path.join(project, `${other}.jsonl`), other).files, [], 'a symlinked session folder');
  assert.deepEqual(claudeChildFiles(path.join(dir, 'x', 'y.jsonl'), `../proj/${sid}`).files, [], 'a session id that leaves the folder');
});

test('a native child\'s hooks never act as its parent\'s: transcript, model, status and flow step stay the parent\'s', { timeout: 30000 }, async t => {
  const dir = tmp(t, 'native-children-hub-');
  const H = await startHub({ home: dir });
  t.after(() => H.stop());
  const parentFile = path.join(dir, 'parent.jsonl'); const childFile = path.join(dir, 'child.jsonl');
  fs.writeFileSync(parentFile, meta(A) + request(A, 'resp_1', tokens(1000, 10), 'gpt-6.2-sol', 1));
  // A spawned child's rollout: its own header, the inherited parent history, then its own requests.
  fs.writeFileSync(childFile, meta(B, A, A) + meta(A) + request(A, 'resp_1', tokens(1000, 10), 'gpt-6.2-sol', 1) + request(B, 'resp_3', tokens(3000, 30), 'gpt-6.3-astra', 3));
  const parent = (ev, extra = {}) => H.hook('codex', A, ev, { transcript_path: parentFile, model: 'gpt-6.2-sol', turn_id: 'tp', ...extra });
  const child = (ev, extra = {}) => H.hook('codex', A, ev, { agent_id: B, agent_type: 'worker', transcript_path: childFile, model: 'gpt-6.3-astra', turn_id: 'tc', ...extra });
  await parent('SessionStart');
  await H.hook('claude', 'partner', 'SessionStart');
  const run = await H.api('/api/runs', { flowId: 'relay', bindings: { a: `codex:${A}`, b: 'claude:partner' }, params: { maxMessages: 5 } });
  assert.equal(run.status, 200);
  await parent('UserPromptSubmit', { prompt: 'Do the task' });
  const step = (await H.api(`/api/runs/${run.body.id}`)).body.step;
  const session = async () => (await H.api(`/api/sessions/codex:${A}`)).body;
  const before = await session();

  assert.deepEqual((await child('SubagentStart')).body, {}, 'no context or decision for a child');
  await child('PostToolUse', { tool_name: 'shell', tool_use_id: 'c1' });
  await child('PostToolUse', { tool_name: 'shell', tool_use_id: 'c1' }); // the same hook installed twice
  // Codex sends a child's Stop without agent_id: its rollout's header is the evidence.
  await H.hook('codex', A, 'Stop', { transcript_path: childFile, model: 'gpt-6.3-astra', turn_id: 'tc', last_assistant_message: 'child result' });
  await child('SubagentStop', { transcript_path: parentFile, agent_transcript_path: childFile, last_assistant_message: 'child result' });
  let s = await session();
  assert.deepEqual([s.transcriptPath, s.model, s.status], [parentFile, before.model, before.status]);
  assert.equal((await H.api(`/api/runs/${run.body.id}`)).body.step, step, 'a child\'s Stop completes no step of its parent');
  const kid = s.children[B];
  assert.deepEqual([kid.status, kid.agentType, kid.model, kid.transcriptPath, kid.events], ['stopped', 'worker', 'gpt-6.3-astra', childFile, 4]);
  assert.equal(s.duplicatesByEvent.posttooluse, 1);
  assert.ok(!JSON.stringify(s.children).includes('child result'), 'metadata only');
  const messages = (await H.api(`/api/sessions/codex:${A}/messages?limit=100`)).body.items;
  assert.deepEqual(messages.filter(m => m.meta?.childId).map(m => m.text), ['SubagentStart (worker)', 'SubagentStop (worker)']);
  assert.ok(!messages.some(m => m.kind === 'assistant' && m.text === 'child result'));

  await parent('Stop', { last_assistant_message: 'parent result' });
  assert.notEqual((await H.api(`/api/runs/${run.body.id}`)).body.step, step, 'the parent\'s own Stop does');

  const usage = (await H.api(`/api/sessions/codex:${A}/usage`)).body;
  assert.deepEqual([usage.total, usage.children.total, usage.children.workers, usage.combined.total], [1010, 3030, 1, 4040]);
});

test('on start, a Codex session left with its child\'s rollout and marked a sub-agent of itself is repaired', { timeout: 30000 }, async t => {
  const dir = tmp(t, 'native-children-repair-');
  const childFile = path.join(dir, 'child.jsonl');
  fs.writeFileSync(childFile, meta(B, A, A) + meta(A));
  fs.mkdirSync(path.join(dir, 'hub'), { recursive: true });
  const polluted = { id: `codex:${A}`, agent: 'codex', sessionId: A, status: 'idle', createdAt: 1, lastEventAt: 2, transcriptPath: childFile, helper: true, helperKind: 'thread_spawn sub-agent', parentThreadId: A, outbox: [], messages: [] };
  fs.writeFileSync(path.join(dir, 'hub', 'state.json'), JSON.stringify({ version: 1, msgSeq: 0, sessions: { [polluted.id]: polluted }, runs: {}, alerts: [], repos: [], pairs: {} }));
  const H = await startHub({ home: dir });
  t.after(() => H.stop());
  const s = (await H.api(`/api/sessions/codex:${A}`)).body;
  assert.deepEqual([s.transcriptPath, s.helper, s.parentThreadId], [null, undefined, undefined]);
  assert.ok((await H.api('/api/state')).body.sessions.some(x => x.id === `codex:${A}`), 'listed again');
});
