import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchCommand, startProcess } from '../../server/transport/launch.mjs';

const fake = fileURLToPath(new URL('../fake-agent.mjs', import.meta.url));

for (const runtime of ['claude', 'codex']) test(`${runtime}: a large Unicode recovery prompt travels intact on stdin, outside argv`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-stdin-'));
  try {
    fs.writeFileSync(path.join(root, 'fake-agent.json'), JSON.stringify({ [runtime]: { mode: 'exit' } }));
    const prompt = 'pending delivery 😀\n'.repeat(70_000);
    const command = launchCommand({ agent: runtime, cwd: root, sandbox: 'read-only', permissionMode: 'dontAsk' }, {
      launchId: 'large-prompt-attempt', sessionUuid: 'original-session', resume: { sessionId: 'original-session' }, prompt, stdinPrompt: true,
    });
    assert.ok(!command.args.some(arg => arg.includes('pending delivery')));
    assert.equal(command.args.at(-1), runtime === 'codex' ? '-' : '--');
    let onExit;
    const exited = new Promise(resolve => { onExit = resolve; });
    const started = await startProcess({ ...command, cmd: process.execPath, args: [fake, runtime, ...command.args] }, { cwd: root, logDir: root, label: runtime, onExit });
    const outcome = await exited;
    assert.equal(outcome.code, 3); // the fake exits deliberately, after recording stdin
    const actual = JSON.parse(fs.readFileSync(path.join(root, `fake-${runtime}-args.json`)));
    assert.equal(actual.prompt, prompt);
    assert.equal(actual.resume, 'original-session');
    assert.equal(actual.pid, started.pid);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a launch receipt is persisted before the child receives its task', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-spawn-receipt-'));
  try {
    const receiptFile = path.join(root, 'receipt.json');
    const program = `const fs=require('fs');let text='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>{if(!fs.existsSync(process.argv[1]))process.exit(17);text+=c});process.stdin.on('end',()=>process.stdout.write(text));`;
    let finish;
    const exited = new Promise(resolve => { finish = resolve; });
    const started = await startProcess({ cmd: process.execPath, args: ['-e', program, receiptFile], env: process.env, stdin: 'authorized task' }, {
      cwd: root, logDir: root, label: 'receipt', onExit: finish,
      onSpawn: receipt => fs.writeFileSync(receiptFile, JSON.stringify(receipt)),
    });
    assert.equal((await exited).code, 0);
    assert.equal(fs.readFileSync(started.logFile, 'utf8'), 'authorized task');
    assert.equal(JSON.parse(fs.readFileSync(receiptFile)).pid, started.pid);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a failed launch receipt stops the process without releasing task input', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-spawn-rejected-'));
  let pid;
  try {
    const effect = path.join(root, 'task-ran');
    const program = `const fs=require('fs');process.stdin.on('data',()=>fs.writeFileSync(process.argv[1],'ran'));`;
    await assert.rejects(startProcess({ cmd: process.execPath, args: ['-e', program, effect], env: process.env, stdin: 'must not execute' }, {
      cwd: root, logDir: root, label: 'rejected', onSpawn: receipt => { pid = receipt.pid; throw new Error('receipt write failed'); },
    }), /receipt write failed/);
    assert.equal(fs.existsSync(effect), false);
    assert.throws(() => process.kill(pid, 0), err => err.code === 'ESRCH');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
