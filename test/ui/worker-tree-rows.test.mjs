// The worker tree's rows (ui/lib/worker-tree.js): expanding and paging choose rows and never change a figure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleRows, treeSignature, PAGE, nodeName, adjustmentDetail } from '../../ui/lib/worker-tree.js';

const fig = (total) => ({ total, events: total ? 1 : 0, estimatedCost: total / 1000, coverage: 'complete' });
const node = (id, total, children = [], extra = {}) => {
  const combined = children.reduce((t, k) => t + k.combined.total, total);
  return { id, kind: 'worker', label: id, direct: fig(total), combined: fig(combined), children, flags: [], ...extra };
};

function sample() {
  const wide = Array.from({ length: PAGE + 7 }, (_, i) => node(`w${i}`, 1));
  const grand = node('grand', 5);
  const a = node('a', 10, [node('b', 20, [grand])]);
  const group = { ...node('wf', 0, wide), kind: 'workflow' };
  const unknown = { ...node('unknown', 0, [node('orphan', 3)]), kind: 'unknown-parent' };
  return { root: { ...node('session', 100, [a, group, unknown]), kind: 'session' } };
}
const figures = (rows) => rows.filter((r) => !r.more).map((r) => [r.node.id, r.node.direct.total, r.node.combined.total]);

test('by default the session and Parent unknown are open; other branches stay closed', () => {
  const rows = visibleRows(sample());
  assert.deepEqual(rows.map((r) => r.more ? `+${r.more}` : r.node.id), ['session', 'a', 'wf', 'unknown', 'orphan']);
  assert.deepEqual(rows.map((r) => r.depth), [0, 1, 1, 1, 2]);
});

test('expanding a branch shows its grandchildren; a wide branch is paged; no figure changes', () => {
  const t = sample();
  const closed = visibleRows(t);
  const open = visibleRows(t, { expanded: { a: true, b: true, wf: true } });
  const ids = open.map((r) => r.more ? `+${r.more}` : r.node.id);
  assert.deepEqual(ids.slice(0, 5), ['session', 'a', 'b', 'grand', 'wf']);
  assert.equal(ids.filter((x) => /^w\d+$/.test(x)).length, PAGE);
  assert.ok(ids.includes('+7'), 'the rest of the wide branch waits behind one row');
  const paged = visibleRows(t, { expanded: { a: true, b: true, wf: true }, pages: { wf: 2 } });
  assert.equal(paged.filter((r) => /^w\d+$/.test(r.node.id) && !r.more).length, PAGE + 7);
  assert.ok(!paged.some((r) => r.more));
  // The same node shows the same figures however the tree is opened.
  const byId = (rows) => new Map(figures(rows).map(([id, d, c]) => [id, [d, c]]));
  for (const rows of [open, paged]) for (const [id, v] of byId(closed)) assert.deepEqual(byId(rows).get(id), v);
  assert.deepEqual(byId(paged).get('session'), [100, 100 + 10 + 20 + 5 + PAGE + 7 + 3]);
  // Fully open, the direct figures add up to the session's combined figure.
  const all = figures(paged).reduce((t, [, d]) => t + d, 0);
  assert.equal(all, byId(paged).get('session')[1]);
  // Collapsing the session hides everything else.
  assert.deepEqual(visibleRows(t, { expanded: { session: false } }).map((r) => r.node.id), ['session']);
});

test('a fetched tree is stale when the session\'s usage or its workers change, not otherwise', () => {
  const u = { total: 5, events: 1, children: { workers: 2, coverage: 'complete' }, combined: { total: 9, events: 3, coverage: 'complete' } };
  const kids = { a: { id: 'a', status: 'running', events: 2, lastEventAt: 1 } };
  const sig = treeSignature(u, kids);
  assert.equal(treeSignature({ ...u }, { a: { ...kids.a, lastEventAt: 99 } }), sig, 'activity alone does not refetch');
  assert.notEqual(treeSignature(u, { a: { ...kids.a, status: 'stopped' } }), sig);
  assert.notEqual(treeSignature({ ...u, combined: { ...u.combined, total: 10 } }, kids), sig);
  assert.equal(nodeName({ kind: 'worker', nativeId: 'abcdef0123456789' }), 'abcdef012345');
  assert.equal(nodeName({ kind: 'unknown-parent' }), 'Parent unknown');
});

test('final worker copies: the adjustment row keeps the tree\'s sum, adds no request, and a change to it alone refetches', () => {
  // The session saw a request in progress (10 in + 1 out); its worker holds the final copy (10 + 91) and made one
  // request of its own (10 + 5). Combined keeps the final copy: 11 + 15 + 90 = 116, not 26.
  const adj = { id: 'reconciliation', kind: 'adjustment', label: 'Final usage from worker copies', children: [], flags: [], workers: 0,
    direct: { requests: 1, events: 0, total: 90, pricedCost: 0.00018, estimatedCost: 0.00018 }, combined: { requests: 1, events: 0, total: 90, pricedCost: 0.00018, estimatedCost: 0.00018 } };
  const worker = node('w', 15, [], { repeatedOfSession: 1 });
  const t = { root: { ...node('session', 11, [worker]), kind: 'session', children: [adj, worker], combined: fig(116) } };
  for (const expanded of [{}, { session: false }, { session: true }]) {
    const rows = visibleRows(t, { expanded });
    assert.equal(rows[0].node.combined.total, 116, 'opening or closing changes no figure');
  }
  const rows = visibleRows(t);
  assert.deepEqual(rows.map((r) => r.node.id), ['session', 'reconciliation', 'w']);
  assert.equal(rows.reduce((sum, r) => sum + r.node.direct.total, 0), 116, 'direct figures, the adjustment included, add up to combined');
  assert.equal(rows.reduce((sum, r) => sum + r.node.direct.events, 0), 2, 'two requests, not three');
  assert.equal(nodeName(adj), 'Final usage from worker copies');
  assert.equal(nodeName({ ...adj, label: '' }), 'Final usage from worker copies', 'never named like a worker');
  assert.equal(adjustmentDetail(adj), '1 session request · no extra request');
  assert.equal(adjustmentDetail({ ...adj, direct: { ...adj.direct, requests: 3 } }), '3 session requests · no extra request');

  // The session's usage as the panel has it; the tree is fetched again when the adjustment alone changes.
  const u = { total: 11, events: 1, estimatedCost: 0.00002, children: { workers: 1, total: 15, events: 1, coverage: 'complete' },
    combined: { total: 116, events: 2, estimatedCost: 0.00023, coverage: 'complete' }, reconciliation: { requests: 1, total: 90, estimatedCost: 0.00018 } };
  const sig = treeSignature(u, {});
  assert.equal(treeSignature(structuredClone(u), {}), sig);
  // A worker copy with the same tokens and another model: no token total moves, the cost and the adjustment do.
  assert.notEqual(treeSignature({ ...u, reconciliation: { ...u.reconciliation, requests: 2 } }, {}), sig);
  assert.notEqual(treeSignature({ ...u, combined: { ...u.combined, estimatedCost: 0.0003 } }, {}), sig);
  assert.notEqual(treeSignature({ ...u, reconciliation: { ...u.reconciliation, estimatedCost: null } }, {}), sig, 'a copy without a price');
  assert.notEqual(treeSignature({ ...u, reconciliation: undefined }, {}), sig, 'the adjustment going away');
});
