/** Existing transport/UI tests use this fixture actor to supply the shipped code flows' Git protocol.
 * Tests of the handoff itself use plain startHub and send each field explicitly.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { startHub, makeRepo } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
let sequence = 0;

export async function startCodeHub(options) {
  const h = await startHub(options), api = h.api, hook = h.hook;
  // The fixture's checkout is deliberately separate from hub data, HOME and test binaries.
  // Run requests never turn a caller-provided non-repository folder into a Git repository.
  h.repo = path.join(h.tmp, 'repo');
  if (!fs.existsSync(path.join(h.repo, '.git'))) makeRepo(h.repo);
  const sessions = new Map(), flows = new Map();
  const definition = id => {
    if (flows.has(id)) return flows.get(id);
    try { return JSON.parse(fs.readFileSync(path.join(root, 'flows', `${id}.json`), 'utf8')); } catch { return null; }
  };
  const handoff = async sid => {
    const known = (await api('/api/state')).body.runs.find(r => ['running','starting'].includes(r.status) && Object.values(r.bindings || {}).includes(sid));
    if (!known) return null;
    const r = (await api(`/api/runs/${known.id}`)).body;
    if (r.status !== 'running' || r.expecting?.sessionId !== sid) return null;
    const step = (r.flow || definition(r.flowId))?.steps?.find(s => s.id === r.step);
    if (!['commit','prepare'].includes(step?.git) || !r.gitPlan) return null;
    const p = r.gitPlan;
    return { cwd: p.cwd, branch: p.branch, base: p.base, commit: git(p.cwd, 'rev-parse', 'HEAD') };
  };
  h.api = async (url, body, method = body ? 'POST' : 'GET') => {
    if (method === 'PUT' && url.startsWith('/api/flows/') && body?.id) flows.set(body.id, body);
    if (url === '/api/runs' && method === 'POST' && body) {
      const f = definition(body.flowId), role = f?.git?.role;
      if (role) {
        const cwd = body.params?.cwd || body.workspace?.root || body.launch?.[role]?.cwd || sessions.get(body.bindings?.[role]) || h.repo;
        if (fs.existsSync(cwd) && (fs.realpathSync(cwd) === fs.realpathSync(os.tmpdir()) || fs.realpathSync(cwd).startsWith(fs.realpathSync(os.tmpdir()) + path.sep))) {
          let branch;
          try { branch = git(cwd, 'symbolic-ref', '--short', 'HEAD'); }
          catch { /* A non-repository or detached checkout stays as supplied to the hub. */ }
          if (branch && (!body.workspace || body.workspace.mode === 'folder')) {
            const base = body.params?.base || body.workspace?.base || 'main';
            const selected = body.params?.branch || (branch !== 'main' && branch !== base ? branch : `fixture/run-${++sequence}`);
            if (!body.params?.branch && selected !== branch) git(cwd, 'switch', '-c', selected);
            body = { ...body, params: { ...body.params, base, branch: selected } };
          }
        }
      }
    }
    if (method === 'POST' && /\/executions\/[^/]+\/complete$/.test(url) && body && !body.git) {
      const id = url.split('/')[3], r = (await api(`/api/runs/${id}`)).body;
      const sid = r?.bindings?.[body.role];
      if (sid) { const value = await handoff(sid); if (value) body = { ...body, git: value }; }
    }
    const result = await api(url, body, method);
    return result;
  };
  h.hook = async (agent, sid, event, extra = {}) => {
    const id = `${agent}:${sid}`;
    extra = { cwd: sessions.get(id) || h.repo, ...extra };
    if (event.toLowerCase() === 'sessionstart') sessions.set(id, extra.cwd);
    if (event.toLowerCase() === 'stop' && extra.last_assistant_message && !/^READY\s*$/i.test(extra.last_assistant_message) && !extra.last_assistant_message.includes('```git-handoff')) {
      const value = await handoff(id);
      if (value) extra = { ...extra, last_assistant_message: `${extra.last_assistant_message}\n\`\`\`git-handoff\n${JSON.stringify(value)}\n\`\`\`` };
    }
    return hook(agent, sid, event, extra);
  };
  return h;
}
