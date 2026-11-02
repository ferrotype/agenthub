import { startCodeHub as startHub } from '../code-fixture.mjs';
// The owner's review drafts (docs/api.md: Review workspace): saved by key and revision, a stale revision is a
// conflict that returns the current draft (never a silent overwrite), validated and bounded, kept across a hub
// restart; and the run's review entry records the Git handoff it was given.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { makeRepo } from '../helpers.mjs';
import { DRAFT_MAX_BYTES } from '../../server/flows/evidence/review-drafts.mjs';
import { MIGRATION_SQL, SCHEMA_VERSION } from '../../server/core/db.mjs';

const runOf = (st, id) => st.runs.find((x) => x.id === id);
const pendingCount = (st, sid) => st.sessions.find((x) => x.id === sid)?.pendingCount || 0;
const review = (items) => ({ schema: 'review.v1', subject: 'code', verdict: 'changes_requested', summary: 'Summary of the review.', items, notes: null });
const item = (id, file) => ({ id, severity: 'major', kind: 'bug', file, lines: [1], step: null, title: `Finding ${id}`, detail: 'Detail of the finding.', suggestion: null });
const block = (v) => '```json\n' + JSON.stringify(v) + '\n```';
/** Remove a test folder even while a straggling child (a real `codex` helper) is still writing into it. */
const rmrf = (p) => { for (let i = 0; ; i += 1) { try { fs.rmSync(p, { recursive: true, force: true }); return; } catch (err) { if (i >= 10) throw err; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200); } } };

test('review drafts: first save at rev 0, reads, updates by rev, conflicts return the current draft, an identical retry is not a conflict, validation and size limits, owner only, a deleted run; the draft survives a restart; the review entry names its Git handoff on both completion paths', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-drafts-'));
  const credential = crypto.randomBytes(32).toString('hex'); // the MCP bridge's credential: a client, never the owner
  fs.mkdirSync(path.join(home, 'hub', 'mcp'), { recursive: true }); fs.writeFileSync(path.join(home, 'hub', 'mcp', 'client.token'), `${credential}\n`, { mode: 0o600 });
  let H = await startHub({ home });
  let run, key, sha;
  try {
    const repo = makeRepo(path.join(home, 'r'));
    await H.hook('claude', 'dr-i', 'SessionStart', { cwd: repo }); await H.hook('codex', 'dr-r', 'SessionStart');
    run = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:dr-i', reviewer: 'codex:dr-r' }, params: { task: 'T', maxRounds: 2, humanReview: 'all' } })).body;
    await H.hook('claude', 'dr-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo }); fs.writeFileSync(path.join(repo, 'a.js'), 'a\n'); execFileSync('git', ['add', 'a.js'], { cwd: repo }); execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Commit reviewed file'], { cwd: repo }); await H.hook('claude', 'dr-i', 'Stop', { last_assistant_message: 'Implemented', cwd: repo });
    await H.until((s) => runOf(s, run.id)?.step === 'review' && pendingCount(s, 'codex:dr-r') > 0);
    sha = (await H.api(`/api/runs/${run.id}`)).body.execution.git.commit; assert.ok(sha);
    await H.hook('codex', 'dr-r', 'UserPromptSubmit', { prompt: 'r' }); await H.hook('codex', 'dr-r', 'Stop', { last_assistant_message: block(review([item('r1', 'a.js')])) });
    await H.until((s) => runOf(s, run.id)?.status === 'paused', 20000);
    run = (await H.api(`/api/runs/${run.id}`)).body;
    assert.equal(run.status, 'paused', `paused at the review: ${JSON.stringify(run.history.slice(-6).map((h) => [h.event, h.note || h.route || '']))}`);
    assert.equal(run.gate.git.commit, sha, 'the pause carries the evidence');
    assert.equal(run.artifacts.reviews.at(-1).git.commit, sha, 'the recorded review names the Git handoff it was given');
    key = `gate:${run.gate.since}`;
    // nothing yet: rev 0
    let r = await H.api(`/api/runs/${run.id}/review-draft?key=${encodeURIComponent(key)}`);
    assert.equal(r.status, 200); assert.deepEqual(r.body, { key, rev: 0, data: null, client: null, updatedAt: null });
    // validation
    r = await H.api(`/api/runs/${run.id}/review-draft?key=nope`); assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid_key');
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 0, data: [] }, 'PUT'); assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid_data');
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: -1, data: {} }, 'PUT'); assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid_rev');
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 0, data: {}, client: 'c'.repeat(65) }, 'PUT'); assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid_client');
    r = await H.api(`/api/runs/${run.id}/review-draft`); assert.equal(r.status, 400); assert.equal(r.body.code, 'invalid_key', 'a read needs its key');
    r = await fetch(`${H.base}/api/runs/${run.id}/review-draft`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: 'null' }); assert.equal(r.status, 400); assert.equal((await r.json()).code, 'invalid_key', 'a null body is a bad request, not a crash');
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 0, data: { note: 'é'.repeat(Math.ceil(DRAFT_MAX_BYTES / 2) + 10) } }, 'PUT'); assert.equal(r.status, 413); assert.equal(r.body.code, 'too_large', 'the limit counts bytes, not characters'); assert.ok(r.body.bytes > DRAFT_MAX_BYTES);
    r = await fetch(`${H.base}/api/runs/${run.id}/review-draft`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, rev: 0, data: { note: 'x'.repeat(4 * 1024 * 1024 + 10) } }) }); assert.equal(r.status, 413, 'a body over the route limit is a 413 too');
    r = await H.api('/api/runs/nope/review-draft', { key, rev: 0, data: {} }, 'PUT'); assert.equal(r.status, 404);
    // the bridge's client credential reaches no draft, with or without a role handle: drafts are the owner's
    for (const [method, body] of [['GET', undefined], ['PUT', JSON.stringify({ key, rev: 0, data: {} })]]) {
      const c = await fetch(`${H.base}/api/runs/${run.id}/review-draft?key=${encodeURIComponent(key)}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body });
      assert.equal(c.status, 403); assert.equal((await c.json()).code, 'client_scope');
    }
    // first save, by tab A
    const d1 = { summary: 'Owner summary', note: '', items: [{ id: 'r1', dropped: false }], viewed: { 'a.js': true } };
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 0, data: d1, client: 'tab-A' }, 'PUT');
    assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.rev, 1); assert.ok(r.body.updatedAt);
    r = await H.api(`/api/runs/${run.id}/review-draft?key=${encodeURIComponent(key)}`); assert.equal(r.body.rev, 1); assert.deepEqual(r.body.data, d1); assert.equal(r.body.client, 'tab-A');
    // a second first-save (another tab that never loaded) is a conflict with the current draft, not an overwrite
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 0, data: { summary: 'B' }, client: 'tab-B' }, 'PUT');
    assert.equal(r.status, 409); assert.equal(r.body.code, 'draft_conflict'); assert.equal(r.body.current.rev, 1); assert.deepEqual(r.body.current.data, d1); assert.equal(r.body.current.client, 'tab-A'); assert.match(r.body.error, /by tab-A/);
    // update by rev
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 1, data: { ...d1, note: 'priority' }, client: 'tab-A' }, 'PUT'); assert.equal(r.status, 200); assert.equal(r.body.rev, 2);
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 1, data: { ...d1, note: 'stale' }, client: 'tab-B' }, 'PUT'); assert.equal(r.status, 409); assert.equal(r.body.current.rev, 2); assert.equal(r.body.current.data.note, 'priority');
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 2, data: { ...d1, note: 'B wins' }, client: 'tab-B' }, 'PUT'); assert.equal(r.status, 200); assert.equal(r.body.rev, 3, 'a tab that loaded the current revision may save over it');
    // the same save again (its answer lost on the way back) is the revision it already made, not a conflict with itself
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 2, data: { ...d1, note: 'B wins' }, client: 'tab-B' }, 'PUT'); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.rev, 3); assert.equal(r.body.repeated, true);
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 2, data: { ...d1, note: 'B wins' }, client: 'tab-C' }, 'PUT'); assert.equal(r.status, 409, 'another client with the same content is still behind');
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 2, data: { ...d1, note: 'B wins!' }, client: 'tab-B' }, 'PUT'); assert.equal(r.status, 409, 'the same client with other content is behind too');
    // viewed state of a finished review has its own key form
    const rk = `review:${run.artifacts.reviews.at(-1).revisionId}`;
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key: rk, rev: 0, data: { viewed: { 'a.js': true } } }, 'PUT'); assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await H.api(`/api/runs/${run.id}/review-draft?key=${encodeURIComponent(rk)}`); assert.equal(r.body.rev, 1);
    // the client credential cannot reach drafts
    assert.equal((await fetch(`${H.base}/api/runs/${run.id}/review-draft?key=${encodeURIComponent(key)}`, { headers: { authorization: 'Bearer nope' } })).status, 200, 'a tokenless hub serves the owner');
  } finally { await H.stop(); }
  H = await startHub({ home });
  try {
    let r = await H.api(`/api/runs/${run.id}/review-draft?key=${encodeURIComponent(key)}`);
    assert.equal(r.status, 200); assert.equal(r.body.rev, 3); assert.equal(r.body.data.note, 'B wins'); assert.equal(r.body.client, 'tab-B');
    const R = (await H.api(`/api/runs/${run.id}`)).body; assert.equal(R.status, 'paused'); assert.equal(`gate:${R.gate.since}`, key, 'the pause is the same revision after a restart');
    assert.equal((await H.api(`/api/runs/${run.id}/gate`, { action: 'approve', since: R.gate.since })).status, 200);
    await H.until((s) => runOf(s, run.id)?.status === 'done');
    assert.equal((await H.api(`/api/runs/${run.id}`)).body.artifacts.reviews.at(-1).git.commit, sha, 'the owner\'s approval keeps the review on its Git handoff');
    // a deleted run takes no more drafts
    assert.equal((await H.api(`/api/runs/${run.id}/delete`, {})).status, 200);
    r = await H.api(`/api/runs/${run.id}/review-draft?key=${encodeURIComponent(key)}`); assert.equal(r.status, 404);
    r = await H.api(`/api/runs/${run.id}/review-draft`, { key, rev: 3, data: { note: 'into a deleted run' } }, 'PUT'); assert.equal(r.status, 404);
    // the API completion path records the Git handoff on the review too
    const repo2 = makeRepo(path.join(home, 'r2'));
    await H.hook('claude', 'da-i', 'SessionStart', { cwd: repo2 }); await H.hook('codex', 'da-r', 'SessionStart');
    let run2 = (await H.api('/api/runs', { flowId: 'implement-review', bindings: { implementer: 'claude:da-i', reviewer: 'codex:da-r' }, params: { task: 'T', maxRounds: 2, humanReview: 'all' } })).body;
    await H.hook('claude', 'da-i', 'UserPromptSubmit', { prompt: 'go', cwd: repo2 }); fs.writeFileSync(path.join(repo2, 'b.js'), 'b\n'); await H.hook('claude', 'da-i', 'Stop', { last_assistant_message: 'Implemented', cwd: repo2 });
    await H.until((s) => runOf(s, run2.id)?.step === 'review' && pendingCount(s, 'codex:da-r') > 0, 20000);
    run2 = (await H.api(`/api/runs/${run2.id}`)).body; const sha2 = run2.execution.git.commit; assert.ok(sha2);
    const pub = await H.api('/api/artifacts', { runId: run2.id, executionId: run2.execution.id, role: 'reviewer', schema: 'review.v1', content: review([item('q1', 'b.js')]) }); assert.equal(pub.status, 201, JSON.stringify(pub.body));
    assert.equal((await H.api(`/api/runs/${run2.id}/executions/${run2.execution.id}/complete`, { requestId: 'c1', role: 'reviewer', artifactId: pub.body.artifact.id })).status, 200);
    await H.until((s) => runOf(s, run2.id)?.status === 'paused', 20000);
    run2 = (await H.api(`/api/runs/${run2.id}`)).body; assert.equal(run2.status, 'paused'); assert.equal(run2.artifacts.reviews.at(-1).git.commit, sha2);
  } finally { await H.stop(); rmrf(home); }
});

test('migration 8 upgrades a version-7 database in place: the drafts table appears, the rows already there are intact', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-drafts-upgrade-'));
  const hubHome = path.join(home, 'hub'); fs.mkdirSync(hubHome, { recursive: true });
  const file = path.join(hubHome, 'state.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = WAL;');
    for (let i = 0; i < 7; i += 1) { db.exec('BEGIN'); db.exec(MIGRATION_SQL[i]); db.exec(`PRAGMA user_version = ${i + 1}`); db.exec('COMMIT'); }
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 7); assert.ok(SCHEMA_VERSION >= 8);
    db.prepare('INSERT INTO runs (id, flow_id, status, created_at, ended_at, deleted_at, flow_snapshot, data) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)').run('old1', 'implement-review', 'done', 1700000000000, 1700000001000, JSON.stringify({ id: 'implement-review', name: 'x', roles: { a: {} }, steps: [{ id: 's', role: 'a', terminal: true }] }), JSON.stringify({ id: 'old1', flowId: 'implement-review', status: 'done', bindings: {}, history: [], params: {} }));
  } finally { db.close(); }
  const H = await startHub({ home });
  try {
    const after = new DatabaseSync(file);
    try {
      assert.equal(after.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
      const cols = after.prepare('PRAGMA table_info(review_drafts)').all().map((c) => [c.name, c.pk > 0]);
      assert.deepEqual(cols, [['run_id', true], ['key', true], ['rev', false], ['data', false], ['client', false], ['updated_at', false]]);
      assert.equal(after.prepare('SELECT count(*) AS n FROM runs WHERE id = ?').get('old1').n, 1, 'the old row is intact');
    } finally { after.close(); }
    assert.equal((await H.api('/api/runs/old1')).status, 200, 'the old run loads');
    const r = await H.api('/api/runs/old1/review-draft', { key: 'review:aL00000000000000', rev: 0, data: { viewed: {} } }, 'PUT'); assert.equal(r.status, 200, JSON.stringify(r.body)); assert.equal(r.body.rev, 1);
  } finally { await H.stop(); rmrf(home); }
});
