import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeLaunch, launchCommand } from '../../server/transport/launch.mjs';

test('effort and managed hook ownership survive fresh and resumed launches without changing permissions', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-effort-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const agent of ['claude', 'codex']) {
    const spec = normalizeLaunch('worker', { agent, cwd: root, effort: 'xhigh' }, { home: root });
    for (const resume of [null, { sessionId: 'original' }]) {
      const cmd = launchCommand(spec, { sessionUuid: 'fresh', launchId: 'attempt', hookClient: '/task/hooks/hook-client.mjs', resume, prompt: 'task' });
      if (agent === 'claude') {
        assert.equal(cmd.args[cmd.args.indexOf('--effort') + 1], 'xhigh');
        assert.equal(cmd.args[cmd.args.indexOf('--permission-mode') + 1], 'auto');
        assert.equal(cmd.env.AGENTHUB_MANAGED_HOOK_SESSION, resume ? 'original' : 'fresh');
        const { hooks } = JSON.parse(cmd.args[cmd.args.indexOf('--settings') + 1]);
        assert.equal(hooks.SessionStart[0].hooks.length, 2);
        assert.equal(hooks.Stop[0].hooks.length, 2);
        for (const groups of Object.values(hooks)) for (const h of groups[0].hooks) assert.match(h.command, / --managed$/);
        assert.equal(hooks.Stop[0].hooks[1].asyncRewake, true);
      } else {
        assert.ok(cmd.args.includes('model_reasoning_effort="xhigh"'));
        assert.equal(cmd.args[cmd.args.indexOf('--sandbox') + 1], 'workspace-write');
        assert.equal(cmd.env.AGENTHUB_MANAGED_HOOK_SESSION, undefined);
      }
    }
    for (const effort of ['bogus', 'XHIGH', 4, 'high;echo oops']) assert.throws(() => normalizeLaunch('worker', { agent, cwd: root, effort }, { home: root }), /effort must/);
    const omitted = normalizeLaunch('worker', { agent, cwd: root }, { home: root });
    assert.equal(omitted.effort, undefined);
  }
  assert.throws(() => normalizeLaunch('worker', { agent: 'codex', cwd: root, effort: 'max' }, { home: root }), /effort must/);
  assert.equal(normalizeLaunch('worker', { agent: 'claude', cwd: root, effort: 'max' }, { home: root }).effort, 'max');
  assert.throws(() => normalizeLaunch('worker', { provider: 'claude-desktop', cwd: root, effort: 'xhigh' }, { home: root }), /controlled by the desktop/);
});
