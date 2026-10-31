import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { codexSetThreadName } from '../../server/transport/adapters.mjs';
import { startProcess, alive } from '../../server/transport/launch.mjs';

async function until(predicate, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < end) await delay(10);
  assert.ok(predicate(), 'fixture must reach its expected process state');
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-lifecycle-stress-'));
  for (const name of ['bin', 'home', 'hub']) fs.mkdirSync(path.join(root, name));
  const owned = [], inventoryPath = path.join(root, 'inventory.json');
  const save = () => fs.writeFileSync(inventoryPath, JSON.stringify({
    task: 'agent-lifecycle-stress', root, processes: owned, sessions: [], runs: [], flows: [],
    liveHubUsed: false, cleanup: 'Verify these exact PIDs/groups absent, then remove this fixture directory.',
  }, null, 2));
  save();
  const own = (pid, group = null) => { owned.push({ pid, group }); save(); };
  const env = { ...process.env, HOME: path.join(root, 'home'), AGENTHUB_HOME: path.join(root, 'hub'), CODEX_HOME: path.join(root, 'home', '.codex'), CLAUDE_CONFIG_DIR: path.join(root, 'home', '.claude') };
  const saved = {};
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    // A helper can fail before the test has read its recorded PID.
    const helperPid = path.join(root, 'helper.pid');
    if (fs.existsSync(helperPid)) {
      const pid = Number(fs.readFileSync(helperPid, 'utf8'));
      if (!owned.some(p => p.pid === pid)) own(pid);
    }
    for (const p of owned) {
      const target = p.group ? -p.group : p.pid;
      if (alive(target)) process.kill(target, 'SIGKILL');
      await until(() => !alive(p.pid) && (!p.group || !alive(-p.group)));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  function fakeCodex(program) {
    const script = `#!${process.execPath}\nconst fs=require('node:fs');\nfs.writeFileSync(${JSON.stringify(path.join(root, 'helper.pid'))},String(process.pid));\n${program}\n`;
    fs.writeFileSync(path.join(root, 'bin', 'codex'), script, { mode: 0o700 });
    for (const [key, value] of Object.entries({ ...env, PATH: path.join(root, 'bin') + path.delimiter + process.env.PATH })) {
      if (process.env[key] !== value) { saved[key] = process.env[key]; process.env[key] = value; }
    }
  }
  return { root, env, own, fakeCodex };
}

// Naming assertions test protocol/error handling, not a two-second OS startup budget.
const lineReader = `
let pending='';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk=>{
  pending+=chunk;
  let end;
  while((end=pending.indexOf('\\n'))>=0){
    const m=JSON.parse(pending.slice(0,end));pending=pending.slice(end+1);onMessage(m);
  }
});
const send=m=>process.stdout.write(JSON.stringify(m)+'\\n');
`;

test('naming ignores non-RPC JSON and malformed lines, and preserves fragmented Unicode parameters', async t => {
  const f = fixture(t), received = path.join(f.root, 'received.json');
  f.fakeCodex(`${lineReader}
    function onMessage(m){
      if(m.id===1){
        process.stdout.write('null\\n[]\\n17\\n"noise"\\n{bad json}\\n');
        send({method:'progress',params:{message:'noise'}});send({id:91,result:{}});
        process.stdout.write('{"id":1,"res');
        setTimeout(()=>process.stdout.write('ult":{}}\\n'),15);
      }else if(m.id===2){
        fs.writeFileSync(${JSON.stringify(received)},JSON.stringify(m));
        process.stdout.write('{"id":2,');
        setTimeout(()=>process.stdout.write('"result":{}}\\n'),15);
      }
    }
  `);
  const label = 'agenthub:worker:分片😀';
  assert.deepEqual(await codexSetThreadName('thread-unicode', label, { timeoutMs: 5000 }), { ok: true });
  const request = JSON.parse(fs.readFileSync(received));
  assert.deepEqual(request.params, { threadId: 'thread-unicode', name: label });
  assert.equal(alive(Number(fs.readFileSync(path.join(f.root, 'helper.pid')))), false);
});

test('naming reports early process failure with the bounded stderr tail', async t => {
  const f = fixture(t);
  f.fakeCodex(`process.stderr.write('x'.repeat(8000)+'\\nfinal diagnostic\\n',()=>process.exit(23));`);
  const result = await codexSetThreadName('thread', 'label', { timeoutMs: 5000 });
  assert.equal(result.ok, false);
  assert.match(result.error, /app-server exited with 23: final diagnostic$/);
  assert.ok(result.error.length < 260);
});

test('an initialization error remains authoritative when a later success frame follows', async t => {
  const f = fixture(t);
  f.fakeCodex(`${lineReader}
    function onMessage(m){if(m.id===1){
      process.stdout.write(JSON.stringify({id:1,error:{code:-32001,message:'initialization refused'}})+'\\n'+JSON.stringify({id:2,result:{}})+'\\n');
    }}
  `);
  const result = await codexSetThreadName('thread', 'label', { timeoutMs: 5000 });
  assert.equal(result.ok, false);
  assert.match(result.error, /initialization refused/);
});

test('launch streams a backpressured multi-megabyte prompt exactly and reports one exit', async t => {
  const f = fixture(t), input = 'pending 😀 雪 delivery\n'.repeat(200_000);
  let exits = 0, finish;
  const exited = new Promise(resolve => { finish = resolve; });
  const receipt = await startProcess({ cmd: process.execPath, args: ['-e', `
    const crypto=require('node:crypto');const hash=crypto.createHash('sha256');let bytes=0;
    process.stdin.pause();setTimeout(()=>{
      process.stdin.on('data',chunk=>{bytes+=chunk.length;hash.update(chunk);process.stdin.pause();setTimeout(()=>process.stdin.resume(),1)});
      process.stdin.on('end',()=>process.stdout.write(JSON.stringify({bytes,sha256:hash.digest('hex')})));
      process.stdin.resume();
    },100);
  `], env: f.env, stdin: input }, {
    cwd: f.root, logDir: f.root, label: 'slow-reader',
    onSpawn: r => f.own(r.pid, r.pid), onExit: value => { exits++; finish(value); },
  });
  assert.equal((await exited).code, 0);
  const actual = JSON.parse(fs.readFileSync(receipt.logFile, 'utf8'));
  assert.deepEqual(actual, { bytes: Buffer.byteLength(input), sha256: crypto.createHash('sha256').update(input).digest('hex') });
  await delay(20); assert.equal(exits, 1);
});

test('launch records a broken input pipe without suppressing its child exit', async t => {
  const f = fixture(t);
  let finish;
  const exited = new Promise(resolve => { finish = resolve; });
  const receipt = await startProcess({ cmd: process.execPath, args: ['-e', `
    require('node:fs').closeSync(0);setTimeout(()=>process.exit(29),150);
  `], env: f.env, stdin: 'blocked prompt'.repeat(1_000_000) }, {
    cwd: f.root, logDir: f.root, label: 'pipe-error', onSpawn: r => f.own(r.pid, r.pid), onExit: finish,
  });
  assert.equal((await exited).code, 29);
  assert.match(fs.readFileSync(receipt.logFile, 'utf8'), /AgentHub prompt input failed:/);
});

test('an asynchronous ownership receipt is rejected before releasing prompt input', async t => {
  const f = fixture(t), effect = path.join(f.root, 'effect');
  let exits = 0, pid;
  await assert.rejects(startProcess({ cmd: process.execPath, args: ['-e', `
    process.stdin.on('data',()=>require('node:fs').writeFileSync(${JSON.stringify(effect)},'executed'));
  `], env: f.env, stdin: 'must remain withheld' }, {
    cwd: f.root, logDir: f.root, label: 'async-receipt',
    onSpawn: async receipt => { pid = receipt.pid; f.own(pid, pid); }, onExit: () => exits++,
  }), /onSpawn must persist synchronously/);
  assert.equal(alive(pid), false);
  assert.equal(alive(-pid), false);
  assert.equal(fs.existsSync(effect), false);
  assert.equal(exits, 0, 'a rejected reservation has no accepted-attempt exit callback');
});

test('rapid concurrent exits retain independent receipts, log tails, and exactly one callback', async t => {
  const f = fixture(t), counts = new Map(), receipts = new Map();
  const outcomes = await Promise.all(Array.from({ length: 24 }, async (_, index) => {
    let finish;
    const exited = new Promise(resolve => { finish = resolve; });
    const marker = `rapid-child-${index}`;
    const receipt = await startProcess({ cmd: process.execPath, args: ['-e', `
      process.stdout.write(${JSON.stringify(marker)},()=>process.exit(${index % 7}));
    `], env: f.env }, {
      cwd: f.root, logDir: f.root, label: marker,
      onSpawn: r => { f.own(r.pid, r.pid); receipts.set(index, r); },
      onExit: outcome => { counts.set(index, (counts.get(index) || 0) + 1); finish(outcome); },
    });
    assert.equal(receipts.get(index).pid, receipt.pid);
    return { index, marker, receipt, exit: await exited };
  }));
  await delay(20);
  assert.equal(new Set(outcomes.map(o => o.receipt.pid)).size, 24);
  assert.equal(new Set(outcomes.map(o => o.receipt.logFile)).size, 24);
  for (const { index, marker, receipt, exit } of outcomes) {
    assert.equal(counts.get(index), 1);
    assert.equal(exit.code, index % 7);
    assert.equal(exit.tail, marker);
    assert.equal(alive(receipt.pid), false);
  }
});
