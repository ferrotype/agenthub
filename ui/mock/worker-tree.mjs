/**
 * Mock of Usage.workerTree() (server/core/worker-tree.mjs) for one Claude session: invented requests
 * run through the hub's own tree builder, so the mock's figures add up exactly as the hub's do. Also
 * returns the session's `children` and `combined` usage, which match the tree's root.
 */
import { buildWorkerTree, ROOT, flag } from '../../server/core/worker-tree.mjs';
import { Usage } from '../../server/core/usage.mjs';

// Usage.totals() needs rates only to price rows saved without a cost; every mock row has one.
const totals = (rows) => Usage.prototype.totals.call({ rates: () => null }, rows);

/** `events` requests that add up exactly to one model's figures in a session's mock usage. */
function split(id, model, m, ts) {
  const n = m.events; const keys = ['input', 'cacheRead', 'cacheWrite', 'output'];
  return Array.from({ length: n }, (_, i) => {
    const r = { key: `${id}-${model}-${i}`, ts: ts + i * 20_000, model, reasoning: 0, source: 'claude transcript' };
    for (const k of keys) { const each = Math.floor((m[k] || 0) / n); r[k] = i === 0 ? (m[k] || 0) - each * (n - 1) : each; }
    r.cost = m.estimatedCost == null ? null : i === 0 ? m.estimatedCost - Math.round((m.estimatedCost / n) * 1e6) / 1e6 * (n - 1) : Math.round((m.estimatedCost / n) * 1e6) / 1e6;
    return r;
  });
}
const reqs = (id, n, model, ts, { input = 30, cacheRead = 48_000, cacheWrite = 3_200, output = 760, cost = 0.041 } = {}) =>
  Array.from({ length: n }, (_, i) => ({ key: `${id}-${i}`, ts: ts + i * 15_000, model, input, cacheRead, cacheWrite, output, reasoning: 0, cost, source: 'claude transcript' }));

/**
 * The tree of `s` (its `usage` from mockUsage), with workers started `ago(minutes)` back.
 * → { tree, children, combined }
 */
export function mockWorkerTree(s, ago) {
  const direct = Object.entries(s.usage.models).flatMap(([model, m]) => split('own', model, m, ago(30)));
  const opus = 'claude-opus-5-5'; const sonnet = 'claude-sonnet-5-5';
  const trace = reqs('trace', 9, opus, ago(28), { cost: 0.069 });
  const nodes = [
    { id: 'c:agent-a4f19c2e7b3d5a801', kind: 'worker', provider: 'claude', nativeId: 'a4f19c2e7b3d5a801', label: 'Trace DB setup', agentType: 'Explore', parent: ROOT, parentVia: 'worker metadata, confirmed by the spawning transcript',
      rows: trace, coverage: 'complete', state: 'finished', startedAt: ago(28), endedAt: ago(25.5), lastActivityAt: ago(25.5) },
    { id: 'c:agent-b81d0e55c2a94f163', kind: 'worker', provider: 'claude', nativeId: 'b81d0e55c2a94f163', label: 'Check migration order', agentType: 'general-purpose', parent: 'c:agent-a4f19c2e7b3d5a801', parentVia: 'worker metadata, confirmed by the spawning transcript',
      rows: [...reqs('order', 4, sonnet, ago(27), { cost: 0.012 }), { ...trace[8], output: 10 }], coverage: 'complete', state: 'finished', startedAt: ago(27), endedAt: ago(26), lastActivityAt: ago(26) },
    { id: 'wf:wf_3c9e21a0-7d4', kind: 'workflow', provider: 'claude', nativeId: 'wf_3c9e21a0-7d4', label: 'Settlement repro', parent: ROOT, parentVia: 'workflow folder', rows: [],
      model: sonnet, modelSource: 'workflow record', state: 'running', startedAt: ago(12), workflow: { agentCount: 3, found: 3, record: 'read' } },
    { id: 'c:workflows/wf_3c9e21a0-7d4/agent-c03f', kind: 'worker', provider: 'claude', nativeId: 'c03f7a12e98b4d6a0', agentType: 'workflow-subagent', parent: 'wf:wf_3c9e21a0-7d4', parentVia: 'workflow folder',
      rows: reqs('rep1', 5, sonnet, ago(12), { cost: 0.014 }), coverage: 'complete', state: 'finished', startedAt: ago(12), endedAt: ago(9), lastActivityAt: ago(9) },
    { id: 'c:workflows/wf_3c9e21a0-7d4/agent-d77e', kind: 'worker', provider: 'claude', nativeId: 'd77e2b90a1c5f3e48', agentType: 'workflow-subagent', parent: 'wf:wf_3c9e21a0-7d4', parentVia: 'workflow folder',
      rows: reqs('rep2', 3, sonnet, ago(11), { cost: 0.014 }), coverage: 'partial', flags: [flag('not-read')], state: 'running', startedAt: ago(11), lastActivityAt: ago(1) },
    { id: 'c:workflows/wf_3c9e21a0-7d4/agent-e512', kind: 'worker', provider: 'claude', nativeId: 'e5120c4fb7d8a9e21', agentType: 'workflow-subagent', parent: 'wf:wf_3c9e21a0-7d4', parentVia: 'workflow folder',
      rows: reqs('rep3', 2, sonnet, ago(10), { cost: 0.014 }), coverage: 'complete', state: 'finished', startedAt: ago(10), endedAt: ago(8), lastActivityAt: ago(8) },
    { id: 'c:hook:f9a0', kind: 'worker', provider: 'claude', nativeId: 'f9a0b1c2d3e4f5a67', agentType: 'Plan', parent: null, rows: [], coverage: 'unavailable', flags: [flag('no-transcript')],
      model: opus, modelSource: 'hook', state: 'running', startedAt: ago(2), lastActivityAt: ago(1) },
  ];
  const tree = buildWorkerTree({ root: { provider: 'claude', nativeId: s.id.replace(/^claude:/, ''), label: 'This session', model: opus, state: 'running', startedAt: s.startedAt, lastActivityAt: s.lastEventAt, coverage: s.usage.coverage }, nodes, rootRows: direct, totals, now: ago(0) });
  const own = new Set(direct.map((r) => r.key));
  const best = new Map();
  for (const r of nodes.flatMap((n) => n.rows)) if (!own.has(r.key) && (!best.has(r.key) || r.output > best.get(r.key).output)) best.set(r.key, r);
  const kids = totals([...best.values()]);
  return {
    tree: { sessionId: s.id, provider: 'claude', generatedAt: ago(0), scope: 'session-tree', scopeLabel: 'Session lifetime: the session and every native worker found on this machine, each request counted once', costLabel: 'Estimated API cost; not your subscription bill', ...tree },
    children: { ...kids, scope: 'native-children', scopeLabel: 'Native subagents and workflow workers found on this machine', workers: tree.workers, coverage: 'partial' },
    combined: { ...totals([...direct, ...best.values()]), scope: 'session-tree', scopeLabel: 'Direct session usage plus its native subagents', coverage: 'partial' },
  };
}
