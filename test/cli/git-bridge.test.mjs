import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, BRIDGE_VERSION } from '../../mcp/agenthub-mcp.mjs';

test('Git bridge preserves completion handoff and validates review parts before routing', async () => {
  assert.equal(BRIDGE_VERSION, '0.14.1');
  const calls = [];
  const hub = { request: async (...args) => { calls.push(args); return { status: 200, body: {} }; } };
  const who = { runId: 'abc123' };
  const reader = TOOLS.find(t => t.name === 'agenthub_review_get');
  for (const part of ['draft', '../gate', '', 'source?x=1']) {
    const result = await reader.call(hub, { handle: 'test', executionId: 'x1', part }, who);
    assert.equal(result.status, 400);
  }
  assert.equal(calls.length, 0, 'invalid parts never reach another API route');
  await reader.call(hub, { handle: 'test', executionId: 'x1', part: 'source', path: 'docs/plan.md', context: 0 }, who);
  assert.match(calls[0][1], /^\/api\/runs\/abc123\/review-source\?/);
  assert.equal(new URL(calls[0][1], 'http://localhost').searchParams.get('context'), '0');
  const git = { cwd: '/fixture/repo', branch: 'feature', base: 'main', commit: 'a'.repeat(40) };
  await TOOLS.find(t => t.name === 'agenthub_step_complete').call(hub, { handle: 'test', requestId: 'finish', artifactId: 'a1', git }, who);
  assert.deepEqual(calls.at(-1)[2].body.git, git);
});
