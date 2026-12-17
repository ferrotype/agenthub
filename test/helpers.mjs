// Test helpers: boot an isolated hub (own port, state dir, HOME) and talk to it.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
}

export async function startHub({ env = {}, home, noHomeEnv = false, port: fixedPort } = {}) {
  const port = fixedPort || await freePort();
  const tmp = home || fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-test-'));
  const fakeHome = path.join(tmp, 'HOME');
  fs.mkdirSync(path.join(fakeHome, '.claude', 'sessions'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  // Synthetic session IDs must never reach the installed CLI. Tests exercising a
  // runtime provide their own env.PATH, which overrides this default below.
  const bin = path.join(tmp, 'test-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  // Repository discovery must not invoke the installed GitHub CLI or leave its state writer behind on hub exit.
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('AGENT_HUB_') && !k.startsWith('AGENTHUB_')));
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'core', 'hub.mjs'), `test${port}`], {
    env: { ...childEnv, PATH: `${bin}${path.delimiter}${childEnv.PATH || ''}`, HOME: fakeHome, AGENTHUB_PORT: String(port), ...(noHomeEnv ? {} : { AGENTHUB_HOME: path.join(tmp, 'hub') }), AGENTHUB_MODEL: 'faux/none', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (c) => { log += c; });
  child.stderr.on('data', (c) => { log += c; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`${base}/healthz`); if (r.ok) break; } catch { /* not yet */ }
    await sleep(100);
  }
  const headers = env.AGENTHUB_TOKEN ? { authorization: `Bearer ${env.AGENTHUB_TOKEN}` } : {};
  const api = async (p, body, method = body ? 'POST' : 'GET') => {
    const r = await fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json };
  };
  // Like hooks/hook-client.mjs: one event id per event, and a transient connection error (a full accept queue under a
  // burst resets new sockets) is retried a bounded number of times with that id; the hub handles the event once.
  const hook = async (agent, sid, ev, extra = {}) => {
    const body = { session_id: sid, cwd: tmp, hook_event_name: ev, transcript_path: path.join(tmp, 'nope.jsonl'), permission_mode: 'default', model: 'test', hub_event_id: crypto.randomUUID(), ...extra };
    for (let attempt = 0; ; attempt += 1) {
      try { return await api(`/hook/${agent}`, body); } catch (err) {
        const code = err?.cause?.code || err?.code;
        if (attempt >= 3 || !['ECONNRESET', 'EPIPE', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(code)) throw err;
        await sleep(25 * 2 ** attempt);
      }
    }
  };
  const until = async (pred, ms = 8000) => { const t0 = Date.now(); let last; while (Date.now() - t0 < ms) { last = (await api('/api/state')).body; if (pred(last)) return last; await sleep(80); } return last; };
  // Already gone (exited, or killed by a signal: exitCode stays null then) resolves at once.
  const stop = () => new Promise((resolve) => { if (child.exitCode !== null || child.signalCode !== null) return resolve(); child.on('exit', resolve); child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 2000).unref(); });
  return { port, base, tmp, fakeHome, child, api, hook, until, stop, log: () => log };
}

export function makeRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const g = (args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  g(['init', '-q', '-b', 'main', '.']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# t\n');
  g(['add', '-A']); g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  return dir;
}
