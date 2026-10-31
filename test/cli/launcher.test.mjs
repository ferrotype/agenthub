import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureInstalled, paths, bridgeCommand } from '../../cli/mcp-install.mjs';
import { BRIDGE_VERSION } from '../../mcp/agenthub-mcp.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;

test('service and installed MCP launchers: PATH 24 wins; absent or wrong Node falls back; missing 24 fails cleanly', t => {
  if (process.versions.node.split('.')[0] !== '24') return t.skip('launcher policy requires a Node 24 fixture');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-launcher-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify({ root, task: 'launcher-test', processes: 'synchronous children only', cleanup: 'test after hook removes this root', liveHubUsed: false }));
  const good = path.join(root, "Node 24's bin"), bad = path.join(root, 'wrong-bin'), nvm = path.join(root, 'nvm');
  for (const dir of [good, bad, nvm]) fs.mkdirSync(dir);
  fs.symlinkSync(process.execPath, path.join(good, 'node'));
  fs.writeFileSync(path.join(bad, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const P = paths({ home: path.join(root, 'hub'), userHome: root });
  ensureInstalled(P);
  const installed = bridgeCommand(P);
  const service = path.join(root, 'agenthub'); fs.symlinkSync(path.join(ROOT, 'cli/agenthub-nvm.sh'), service);
  const marker = path.join(root, 'nvm-used');
  const env = { HOME: root, NVM_DIR: nvm, PATH: `${good}:/usr/bin:/bin` };
  const call = (command, args, overrides = {}) => spawnSync(command, args, { cwd: '/', env: { ...env, ...overrides }, encoding: 'utf8', timeout: 15000 });
  const commands = [[service, ['version'], /^agenthub /], [installed.command, [P.bridge, '--version'], new RegExp(`^${BRIDGE_VERSION.replaceAll('.', '\\.')}\\s*$`)]];
  // If sourced, this nvm would fail: a valid PATH installation must bypass it entirely.
  fs.writeFileSync(path.join(nvm, 'nvm.sh'), `echo touched > ${quote(marker)}\nreturn 1\n`);
  for (const [command, args, expected] of commands) {
    const r = call(command, args); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, expected);
  }
  assert.equal(fs.existsSync(marker), false);
  fs.writeFileSync(path.join(nvm, 'nvm.sh'), `echo touched > ${quote(marker)}\nnvm() { [ "$1 $2 $3" = 'use --silent 24' ] || return 1; export PATH=${quote(good)}:/usr/bin:/bin; }\n`);
  for (const PATH of ['/usr/bin:/bin', `${bad}:/usr/bin:/bin`]) {
    for (const [command, args, expected] of commands) {
      const r = call(command, args, { PATH }); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, expected);
    }
  }
  assert.equal(fs.existsSync(marker), true);
  for (const [command, args] of commands) {
    const r = call(command, args, { PATH: '/usr/bin:/bin', NVM_DIR: path.join(root, 'missing') });
    if (command === installed.command) { assert.equal(r.status, 0, r.stderr); } // installation-time fallback supports GUI environments
    else if (r.status === 0) assert.match(r.stdout, /^agenthub /, 'a system package-manager Node 24 is usable');
    else { assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.match(r.stderr, /Node 24 is not on PATH/); }
  }
  fs.writeFileSync(path.join(nvm, 'nvm.sh'), 'nvm() { return 1; }\n');
  const missing = call(installed.command, [P.bridge, '--version'], { PATH: '/usr/bin:/bin' });
  assert.equal(missing.status, 0, missing.stderr);
  // The installed launcher and bridge are self-contained; the installer Node is only a last resort.
  assert.ok(!fs.readFileSync(P.launcher, 'utf8').includes(ROOT));
  assert.ok(fs.readFileSync(P.launcher, 'utf8').includes('AGENTHUB_NODE_FALLBACK='));
  const protocol = call(installed.command, installed.args);
  assert.equal(protocol.status, 0, protocol.stderr);
});
