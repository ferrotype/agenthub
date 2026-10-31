import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { alive, killGroup } from '../../server/transport/launch.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (predicate()) return true; await pause(20); }
  return predicate();
}

test('process-group termination escalates when the leader exits but a child ignores SIGTERM', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-process-group-regression-'));
  const inventory = { task: 'agenthub-process-group-regression', root, liveHubUsed: false, processes: [], paths: ['inventory.json', 'child.pid'], cleanup: 'SIGKILL only the recorded detached group, verify it is absent, then remove this exact root.' };
  const save = () => fs.writeFileSync(path.join(root, 'inventory.json'), JSON.stringify(inventory, null, 2), { mode: 0o600 });
  save();
  let leader;
  t.after(async () => {
    if (leader?.pid) {
      try { process.kill(-leader.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
      assert.equal(await until(() => !alive(-leader.pid)), true, `owned group remains; inventory retained at ${root}`);
      for (const p of inventory.processes) p.state = 'verified-absent';
      save();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const ready = path.join(root, 'child.pid');
  const childProgram = "const fs=require('fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)";
  const leaderProgram = "const {spawn}=require('child_process');spawn(process.execPath,['-e',process.argv[1],process.argv[2]],{stdio:'ignore'});setInterval(()=>{},1000)";
  leader = spawn(process.execPath, ['-e', leaderProgram, childProgram, ready], { cwd: root, detached: true, stdio: 'ignore' });
  await once(leader, 'spawn');
  inventory.processes.push({ pid: leader.pid, group: leader.pid, label: 'leader', state: 'running' }); save();
  assert.equal(await until(() => fs.existsSync(ready)), true, 'child must install its signal handler before termination');
  const childPid = Number(fs.readFileSync(ready, 'utf8'));
  inventory.processes.push({ pid: childPid, group: leader.pid, label: 'child-ignoring-SIGTERM', state: 'running' }); save();

  const exited = once(leader, 'exit');
  assert.equal(killGroup(leader.pid, 150), true);
  await exited;
  assert.equal(await until(() => !alive(-leader.pid), 3000), true, 'SIGKILL must reach the surviving child even though its group leader has exited');
  assert.equal(alive(childPid), false);
});
