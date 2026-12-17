// The worker tree's rows (ui/lib/worker-tree.js): expanding and paging choose rows and never change a figure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visibleRows, treeSignature, PAGE, nodeName } from '../../ui/lib/worker-tree.js';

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
