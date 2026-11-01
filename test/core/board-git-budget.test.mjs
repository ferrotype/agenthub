import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { makeRepo } from '../helpers.mjs';

test('freshness discovery and continuation obey the actual Git subprocess budget', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-board-git-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = makeRepo(path.join(root, 'repo'));
  const bin = path.join(root, 'bin'), log = path.join(root, 'git-calls.log');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ task: 'board-git-budget', root,
    agenthubHome: path.join(root, 'hub'), processes: 'one synchronous isolated Node child and its Git commands; all exit before cleanup',
    liveHubUsed: false, cleanup: 'Remove this exact fixture root after the synchronous child exits.' }));
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\nprintf ".\\n" >> "$BOARD_GIT_AUDIT_LOG"\nexec "$BOARD_GIT_AUDIT_REAL" "$@"\n', { mode: 0o755 });
  // Keep PATH changes in a separate process: concurrently running tests retain their normal Git.
  const source = `
    import fs from 'node:fs';
    import { Board } from ${JSON.stringify(new URL('../../server/core/board.mjs', import.meta.url).href)};
    import { Db } from ${JSON.stringify(new URL('../../server/core/db.mjs', import.meta.url).href)};
    const db = new Db(':memory:');
    const board = new Board({ db, checkouts: () => [process.env.BOARD_GIT_AUDIT_REPO] });
    try {
      await board.post(null, { requestId: 'seed', kind: 'learning', title: 'Budget', body: 'Check paths',
        paths: ['README.md'], repos: [process.env.BOARD_GIT_AUDIT_REPO] });
      const samples = [];
      for (const maxGitCalls of [0, 5, 6, 7]) {
        fs.writeFileSync(process.env.BOARD_GIT_AUDIT_LOG, '');
        const result = await board.checkDrift({ maxGitCalls });
        const actual = fs.readFileSync(process.env.BOARD_GIT_AUDIT_LOG, 'utf8').split('\\n').filter(Boolean).length;
        samples.push({ maxGitCalls, actual, reported: result.gitCalls });
      }
      process.stdout.write(JSON.stringify(samples));
    } finally { db.close(); }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, AGENTHUB_HOME: path.join(root, 'hub'),
      BOARD_GIT_AUDIT_REAL: realGit, BOARD_GIT_AUDIT_LOG: log, BOARD_GIT_AUDIT_REPO: repo },
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  const samples = JSON.parse(result.stdout);
  assert.deepEqual(samples.map(s => s.actual), [0, 0, 6, 7]);
  for (const sample of samples) {
    assert.equal(sample.reported, sample.actual, JSON.stringify(sample));
    assert.ok(sample.actual <= sample.maxGitCalls, JSON.stringify(sample));
  }
});
