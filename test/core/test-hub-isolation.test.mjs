import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startHub } from '../helpers.mjs';

test('fixture hubs shadow ambient Codex but honor an explicit runtime PATH', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-test-path-'));
  const bin = path.join(root, 'ambient-bin'), marker = path.join(root, 'calls');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$TEST_CODEX_CALLS"\nexit 1\n', { mode: 0o755 });
  const runtimePath = `${bin}${path.delimiter}${process.env.PATH || ''}`;
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const explicit of [false, true]) {
    const previous = process.env.PATH;
    let h;
    try {
      process.env.PATH = runtimePath;
      h = await startHub({ home: path.join(root, explicit ? 'override' : 'default'), env: { TEST_CODEX_CALLS: marker, ...(explicit ? { PATH: runtimePath } : {}) } });
    } finally {
      if (previous === undefined) delete process.env.PATH; else process.env.PATH = previous;
    }
    try {
      await h.hook('codex', 'synthetic', 'SessionStart');
      const delivered = await h.api('/api/sessions/codex:synthetic/send', { text: 'Fixture instruction' });
      assert.equal(delivered.body.transport, 'outbox-next-prompt');
      assert.equal(fs.existsSync(marker), explicit, 'only an explicit runtime PATH reaches the ambient CLI');
      if (explicit) assert.match(fs.readFileSync(marker, 'utf8'), /queue/);
    } finally { await h.stop(); }
  }
});
