import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { Board } from '../../server/core/board.mjs';
import { Db } from '../../server/core/db.mjs';
import { makeRepo } from '../helpers.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('partial-clone board inspection preserves missing blobs and reports unknown instead of fetching them', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-board-partial-'));
  const source = makeRepo(path.join(root, 'source')), clone = path.join(root, 'partial');
  const db = new Db(path.join(root, 'hub', 'state.db'));
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'board-partial-clone', root,
    agenthubHome: path.join(root, 'hub'), processes: 'awaited fixture Git commands only', liveHubUsed: false,
    cleanup: 'Close the fixture database, then remove this exact root.' }));
  const origin = pathToFileURL(source).href;
  git(source, 'config', 'uploadpack.allowFilter', 'true');
  git(source, 'remote', 'add', 'origin', origin);
  fs.writeFileSync(path.join(source, 'old.txt'), Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n'));
  git(source, 'add', 'old.txt'); git(source, 'commit', '-qm', 'baseline with rename content');
  const base = git(source, 'rev-parse', 'HEAD');
  const board = new Board({ db, checkouts: () => [source, clone] });
  const original = (await board.post(null, { requestId: 'original', kind: 'learning', title: 'Old file', body: 'Check renamed content.',
    paths: ['old.txt'], repos: [source] })).post;
  git(source, 'mv', 'old.txt', 'new.txt'); fs.appendFileSync(path.join(source, 'new.txt'), '\nnew line');
  git(source, 'add', 'new.txt'); git(source, 'commit', '-qm', 'rename with a small change');
  const head = git(source, 'rev-parse', 'HEAD');
  git(root, 'clone', '-q', '--filter=blob:none', '--no-checkout', origin, clone);
  assert.equal(git(clone, 'config', '--get', 'remote.origin.promisor'), 'true');
  assert.equal(git(clone, 'cat-file', '-t', base), 'commit');
  assert.equal(git(clone, 'cat-file', '-t', head), 'commit');
  const missing = () => git(clone, 'rev-list', '--objects', '--all', '--missing=print').split('\n').filter(line => line.startsWith('?')).sort();
  const missingBefore = missing(); assert.ok(missingBefore.length >= 2, 'rename source and destination blobs are unavailable');
  const packs = () => fs.readdirSync(path.join(clone, '.git', 'objects', 'pack')).sort();
  const packsBefore = packs();

  // Stamping reads commit metadata without acquiring content from the remote.
  const stamped = (await board.post(null, { requestId: 'partial-author', kind: 'learning', title: 'Partial checkout', body: 'Metadata only.',
    paths: ['new.txt'], repos: [clone] })).post;
  assert.equal(stamped.repos[0].commit, head);
  assert.deepEqual(missing(), missingBefore);

  await board.get(null, original.id, { checkout: clone });
  for (let i = 0; i < 10 && board.freshness.queue.size; i++) await board.checkDrift({ maxGitCalls: 12, discover: false });
  const result = await board.get(null, original.id, { checkout: clone });
  assert.equal(result.freshness, 'unknown');
  assert.match(result.git.reason, /incomplete/i);
  assert.deepEqual(missing(), missingBefore, 'rename detection must not lazily fetch missing blobs');
  assert.deepEqual(packs(), packsBefore, 'inspection creates no fetched object packs');
  assert.ok((await board.list(null, { checkout: clone })).items.some(p => p.id === original.id), 'incomplete coverage remains visible');
});
