/**
 * Flow engine — predefined multi-agent runbooks (see docs/api.md: Flow, Run).
 *
 * A flow is a small state machine: steps bound to roles, each step a prompt that the hub delivers
 * to the role's session when the step is entered. When that session ends a turn, the step's checks
 * run (shell / regex / llm / git-clean) and the route decides the next step: by speaker, by verdict
 * regex, by check results, by an LLM router, or a default. Loops are bounded by maxVisits.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectTestCommand } from './git.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_DIR = path.join(__dirname, '..', 'flows');
const CHECK_TYPES = ['shell', 'regex', 'llm', 'git-clean'];

// ---------------------------------------------------------------- templating
function lookup(ctx, p) { return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx); }
function truthy(v) { return !(v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && !v.length)); }
function resolve(ctx, expr) { for (const alt of expr.split('|')) { const v = lookup(ctx, alt.trim()); if (truthy(v)) return v; } return undefined; }
/** `{{a.b}}`, `{{a|b}}` (first non-empty), `{{#if a.b}}…{{/if}}` */
export function render(tpl, ctx) {
  if (typeof tpl !== 'string') return tpl == null ? '' : String(tpl);
  return tpl
    .replace(/\{\{#if ([\w.|]+)\}\}([\s\S]*?)\{\{\/if\}\}/g, (_, expr, body) => (truthy(resolve(ctx, expr)) ? body : ''))
    .replace(/\{\{([\w.|]+)\}\}/g, (_, expr) => { const v = resolve(ctx, expr); return v == null ? '' : String(v); });
}

function runShell(cmd, cwd, timeoutMs = 300_000) {
  return new Promise((resolve) => {
    let output = ''; let timedOut = false;
    const child = spawn('/bin/sh', ['-c', cmd], { cwd, env: { ...process.env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const take = (c) => { output += c.toString(); if (output.length > 64_000) output = output.slice(-64_000); };
    child.stdout.on('data', take); child.stderr.on('data', take);
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: timedOut ? -1 : code, output, timedOut }); });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, output: err.message, timedOut }); });
  });
}

export function formatChecks(checks) {
  if (!checks?.length) return '';
  return checks.map((c) => {
    const verdict = c.skipped ? 'SKIPPED' : c.pass ? 'PASS' : 'FAIL';
    const first = (c.detail || '').split('\n').find((l) => l.trim()) || '';
    return `- ${c.label}: ${verdict}${c.ms ? ` (${(c.ms / 1000).toFixed(1)}s)` : ''}${first && !c.pass && !c.skipped ? ` — ${first.slice(0, 300)}` : ''}`;
  }).join('\n');
}

// ---------------------------------------------------------------- validation
export function validateFlow(flow) {
  const errors = [];
  if (!flow || typeof flow !== 'object') return ['flow must be an object'];
  if (!flow.id || !/^[\w-]+$/.test(flow.id)) errors.push('id must be a slug');
  if (!flow.name) errors.push('name required');
  if (!flow.roles || typeof flow.roles !== 'object' || !Object.keys(flow.roles).length) errors.push('roles required');
  if (!Array.isArray(flow.steps) || !flow.steps.length) errors.push('steps required');
  const ids = new Set();
  for (const s of flow.steps || []) {
    if (!s.id) errors.push('every step needs an id');
    if (ids.has(s.id)) errors.push(`duplicate step id ${s.id}`); ids.add(s.id);
    if (!flow.roles?.[s.role] && s.role !== '$partner' && s.role !== '$speaker') errors.push(`step ${s.id}: unknown role ${s.role}`);
    for (const c of s.checks || []) if (!flow.checks?.[c]) errors.push(`step ${s.id}: unknown check ${c}`);
    for (const r of s.listen || []) if (!flow.roles?.[r]) errors.push(`step ${s.id}: listen names unknown role ${r}`);
  }
  for (const s of flow.steps || []) {
    const targets = [s.next, s.onExhausted, s.route?.default, s.route?.checks?.all_pass, s.route?.checks?.any_fail, ...(s.route?.verdict || []).map((v) => v.to), ...Object.values(s.route?.bySpeaker || {}), ...Object.keys(s.route?.llm?.options || {})].filter(Boolean);
    for (const t of targets) if (!ids.has(t)) errors.push(`step ${s.id}: route target ${t} does not exist`);
    if (!s.terminal && !targets.length) errors.push(`step ${s.id}: no next/route and not terminal`);
  }
  for (const [id, c] of Object.entries(flow.checks || {})) if (!CHECK_TYPES.includes(c.type)) errors.push(`check ${id}: type must be one of ${CHECK_TYPES.join(', ')}`);
  return errors;
}

// ---------------------------------------------------------------- engine
export class FlowEngine {
  constructor(hub, brain, { userDir }) {
    this.hub = hub; this.brain = brain; this.userDir = userDir;
    this.flows = new Map();
    this.loadFlows();
  }

  get runs() { return this.hub.runs; }

  loadFlows() {
    this.flows.clear();
    const load = (dir, builtin) => {
      let files = [];
      try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return; }
      for (const f of files) {
        try {
          const flow = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          const errors = validateFlow(flow);
          if (errors.length) { this.hub.log(`flow ${f}: ${errors.join('; ')}`); continue; }
          this.flows.set(flow.id, { ...flow, builtin });
        } catch (err) { this.hub.log(`flow ${f}: ${err.message}`); }
      }
    };
    load(BUILTIN_DIR, true);
    load(this.userDir, false);
  }

  list() { return [...this.flows.values()]; }
  get(id) { return this.flows.get(id) || null; }

  save(flow) {
    const errors = validateFlow(flow);
    if (errors.length) { const e = new Error(errors.join('; ')); e.status = 400; throw e; }
    fs.mkdirSync(this.userDir, { recursive: true });
    const clean = { ...flow }; delete clean.builtin;
    fs.writeFileSync(path.join(this.userDir, `${flow.id}.json`), `${JSON.stringify(clean, null, 2)}\n`);
    this.flows.set(flow.id, { ...clean, builtin: false });
    return this.flows.get(flow.id);
  }

  remove(id) {
    const f = this.flows.get(id);
    if (!f) throw new Error('unknown flow');
    if (f.builtin) throw new Error('built-in flows cannot be deleted (save a copy under another id instead)');
    fs.rmSync(path.join(this.userDir, `${id}.json`), { force: true });
    this.loadFlows();
  }

  runOf(sessionId) { return Object.values(this.runs).find((r) => r.status === 'running' && Object.values(r.bindings).includes(sessionId)) || null; }
  roleOf(run, sessionId) { return Object.entries(run.bindings).find(([, sid]) => sid === sessionId)?.[0] || null; }
  stepOf(run, id) { return run.flow.steps.find((s) => s.id === id) || null; }

  publicRun(run) { const { flow, ...rest } = run; return rest; }

  async start({ flowId, bindings = {}, params = {}, hold }) {
    const flow = this.get(flowId);
    if (!flow) { const e = new Error(`unknown flow ${flowId}`); e.status = 404; throw e; }
    for (const role of Object.keys(flow.roles)) {
      const sid = bindings[role];
      if (!sid) throw Object.assign(new Error(`role ${role} is not bound to a session`), { status: 400 });
      const s = this.hub.sessions[sid];
      if (!s) throw Object.assign(new Error(`unknown session ${sid}`), { status: 400 });
      if (s.status === 'ended') throw Object.assign(new Error(`session ${sid} has ended`), { status: 400 });
      const other = this.runOf(sid);
      if (other) throw Object.assign(new Error(`${sid} is already in run ${other.id}`), { status: 409 });
    }
    const p = {};
    for (const [k, def] of Object.entries(flow.params || {})) {
      const v = params[k];
      p[k] = v === undefined || v === null || v === '' ? (def.default ?? '') : (def.type === 'number' ? Number(v) : def.type === 'boolean' ? (v === true || v === 'true') : v);
      if (def.required && !truthy(p[k])) throw Object.assign(new Error(`param ${k} is required`), { status: 400 });
    }
    const run = {
      id: crypto.randomBytes(3).toString('hex'), flowId, flow, status: 'running', outcome: null,
      bindings: { ...bindings }, params: p, step: null, expecting: null, visits: {},
      createdAt: Date.now(), endedAt: null, hold: hold ?? flow.hold === true, history: [], lastMessage: '', lastChecks: null,
    };
    this.runs[run.id] = run;
    for (const sid of Object.values(bindings)) { const s = this.hub.sessions[sid]; if (s) s.runId = run.id; }
    this.hub.log(`run ${run.id}: ${flowId} started with ${Object.entries(bindings).map(([r, s]) => `${r}=${s}`).join(', ')}`);
    await this.enter(run, flow.steps[0].id, { message: '', fromSession: null });
    return run;
  }

  ctxFor(run, step, extra = {}) {
    const roles = {};
    for (const [role, sid] of Object.entries(run.bindings)) {
      const s = this.hub.sessions[sid] || {};
      roles[role] = { id: sid, agent: s.agent, name: s.name, cwd: s.cwd, project: s.project, branch: s.branch, repoRoot: s.repoRoot, status: s.status, testCommand: detectTestCommand(s.cwd) };
    }
    const primary = roles.implementer || roles[step.role] || Object.values(roles)[0] || {};
    return {
      params: run.params, roles,
      auto: { testCommand: primary.testCommand || Object.values(roles).map((r) => r.testCommand).find(Boolean) || '' },
      run: { id: run.id, round: run.visits[step.id] || 0, fromRound: extra.fromStep ? (run.visits[extra.fromStep] || 0) : 0, exchanges: run.history.filter((h) => h.event === 'message').length, step: step.id },
      step: { id: step.id, label: step.label }, flow: { id: run.flow.id, name: run.flow.name },
      message: extra.message || '', checks: extra.checksText || '',
    };
  }

  history(run, entry) {
    run.history.push({ ts: Date.now(), ...entry });
    if (run.history.length > 500) run.history.splice(0, run.history.length - 500);
  }

  touch(run) { this.hub.save(); this.hub.emit('run', this.publicRun(run)); }

  /** `$speaker` = the role whose session triggered this transition; `$partner` = the other role (2-role flows). */
  resolveRole(run, step, extra) {
    if (step.role === '$speaker' || step.role === '$partner') {
      const speakerRole = extra.fromSession ? this.roleOf(run, extra.fromSession) : null;
      if (step.role === '$speaker') return speakerRole || Object.keys(run.bindings)[0];
      return Object.keys(run.bindings).find((r) => r !== speakerRole) || Object.keys(run.bindings)[0];
    }
    return step.role;
  }

  async enter(run, stepId, extra = {}) {
    const step = this.stepOf(run, stepId);
    if (!step) return this.fail(run, `step ${stepId} does not exist`);
    run.visits[stepId] = (run.visits[stepId] || 0) + 1;
    run.step = stepId;
    const role = this.resolveRole(run, step, extra);
    const sid = run.bindings[role];
    const session = this.hub.sessions[sid];
    if (!session || session.status === 'ended') return this.fail(run, `session for role ${role} (${sid}) is gone`);
    const ctx = this.ctxFor(run, step, extra);
    this.history(run, { step: stepId, role, sessionId: sid, event: 'entered', round: run.visits[stepId] });
    if (step.terminal) {
      if (step.prompt) {
        const transport = await this.hub.deliver(sid, { kind: 'partner', text: render(step.prompt, ctx), meta: { runId: run.id, type: 'final', step: stepId, from: extra.fromSession || null } });
        this.history(run, { step: stepId, role, sessionId: sid, event: 'delivered', transport });
      }
      run.status = 'done'; run.outcome = step.outcome || 'done'; run.endedAt = Date.now(); run.expecting = null;
      this.hub.log(`run ${run.id}: finished at "${stepId}" (${run.outcome})`);
      this.hub.alert({ level: run.outcome === 'failed' ? 'warn' : 'info', runId: run.id, title: `Run ${run.id} (${run.flow.name}) ${run.outcome}`, detail: (extra.message || '').slice(0, 300), key: `run-end:${run.id}` });
      return this.finish(run);
    }
    const skip = step.skipPromptIfEmpty && !truthy(resolve(ctx, step.skipPromptIfEmpty));
    if (step.prompt && !skip) {
      const transport = await this.hub.deliver(sid, { kind: 'partner', text: render(step.prompt, ctx), meta: { runId: run.id, type: 'step', step: stepId, from: extra.fromSession || null } });
      this.history(run, { step: stepId, role, sessionId: sid, event: 'delivered', transport });
    } else {
      this.history(run, { step: stepId, role, sessionId: sid, event: 'waiting', note: 'no prompt sent; waiting for this role to end a turn' });
    }
    run.expecting = { stepId, sessionId: sid, listen: (step.listen || [role]).map((r) => run.bindings[r]).filter(Boolean), since: Date.now() };
    this.touch(run);
    return run;
  }

  fail(run, reason) {
    run.status = 'failed'; run.outcome = 'failed'; run.endedAt = Date.now(); run.expecting = null;
    this.history(run, { event: 'failed', note: reason });
    this.hub.log(`run ${run.id}: failed — ${reason}`);
    this.hub.alert({ level: 'warn', runId: run.id, title: `Run ${run.id} failed`, detail: reason, key: `run-fail:${run.id}` });
    return this.finish(run);
  }

  finish(run, { release = true } = {}) {
    for (const sid of Object.values(run.bindings)) {
      const s = this.hub.sessions[sid];
      if (s && s.runId === run.id) s.runId = null;
      if (release) this.hub.releaseHold(sid, null);
    }
    this.touch(run);
    return run;
  }

  /** Called by the hub on every turn-final message. Returns { hold } or null when no run cares. */
  async onStop(session, text) {
    const run = Object.values(this.runs).find((r) => r.status === 'running' && r.expecting?.listen?.includes(session.id));
    if (!run) return null;
    const message = (text || '').trim();
    if (!message) return null;
    const step = this.stepOf(run, run.expecting.stepId);
    run.lastMessage = message;
    this.history(run, { step: step.id, role: this.roleOf(run, session.id), sessionId: session.id, event: 'message', message: message.slice(0, 20_000) });
    this.touch(run);
    const checks = await this.runChecks(run, step, message, session);
    if (checks.length) this.history(run, { step: step.id, sessionId: session.id, event: 'checks', checks });
    const route = await this.route(run, step, message, checks, session);
    if (!route) { run.status = 'done'; run.outcome = 'done'; run.endedAt = Date.now(); run.expecting = null; this.hub.log(`run ${run.id}: no route from "${step.id}"; finished`); this.finish(run); return { hold: false }; }
    this.history(run, { step: step.id, event: 'routed', route });
    this.hub.log(`run ${run.id}: "${step.id}" → "${route.to}" by ${route.by}${route.reason ? ` (${route.reason})` : ''}`);
    await this.enter(run, route.to, { message, checksText: formatChecks(checks), fromSession: session.id, fromStep: step.id });
    const next = this.stepOf(run, route.to);
    const nextSid = next ? run.bindings[this.resolveRole(run, next, { fromSession: session.id })] : null;
    const hold = !!(run.hold && run.status === 'running' && nextSid && nextSid !== session.id);
    return { hold };
  }

  async runChecks(run, step, message, session) {
    const results = [];
    for (const id of step.checks || []) {
      const def = run.flow.checks?.[id];
      const t0 = Date.now();
      const res = { id, label: def?.label || id, type: def?.type, pass: null, skipped: false, detail: '', ms: 0 };
      if (!def) { res.skipped = true; res.detail = 'unknown check'; results.push(res); continue; }
      const ctx = this.ctxFor(run, step, { message });
      try {
        if (def.type === 'shell') {
          const cmd = render(def.command, ctx).trim();
          const cwd = render(def.cwd || '', ctx) || session.cwd;
          if (!cmd) { res.skipped = true; res.detail = def.skipIfEmpty ? 'no command configured' : 'empty command'; }
          else if (!cwd || !fs.existsSync(cwd)) { res.pass = false; res.detail = `cwd missing: ${cwd}`; }
          else { const r = await runShell(cmd, cwd, (def.timeoutSec || 300) * 1000); res.pass = r.code === 0; res.detail = `$ ${cmd}\nexit ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${r.output.slice(-1500)}`; }
        } else if (def.type === 'regex') {
          res.pass = new RegExp(def.pattern, def.flags || '').test(message); res.detail = res.pass ? `matched /${def.pattern}/` : `no match for /${def.pattern}/`;
        } else if (def.type === 'llm') {
          const r = await this.brain.check(render(def.prompt, ctx));
          res.pass = r.pass; res.skipped = !!r.skipped; res.detail = r.reason || '';
        } else if (def.type === 'git-clean') {
          const cwd = render(def.cwd || '', ctx) || session.cwd;
          const r = await runShell('git status --porcelain', cwd, 20_000);
          res.pass = r.code === 0 && r.output.trim() === ''; res.detail = r.output.trim() ? `uncommitted:\n${r.output.slice(0, 800)}` : 'clean';
        } else { res.skipped = true; res.detail = `unsupported type ${def.type}`; }
      } catch (err) { res.pass = false; res.detail = err.message; }
      res.ms = Date.now() - t0;
      results.push(res);
      if (res.pass === false) this.hub.alert({ level: 'warn', runId: run.id, sessionId: session.id, title: `Check "${res.label}" failed in run ${run.id}`, detail: (res.detail || '').split('\n').slice(0, 3).join(' '), key: `check:${run.id}:${step.id}:${id}:${run.visits[step.id]}` });
    }
    run.lastChecks = results;
    return results;
  }

  async route(run, step, text, checks, speaker) {
    const r = step.route || {};
    const ctx = this.ctxFor(run, step, { message: text });
    const visits = run.visits[step.id] || 0;
    const maxVisits = Number(render(String(step.maxVisits ?? ''), ctx)) || 0;
    let d = null;
    if (r.bySpeaker) { const role = this.roleOf(run, speaker.id); if (role && r.bySpeaker[role]) d = { to: r.bySpeaker[role], by: 'speaker', reason: `${role} spoke` }; }
    if (!d && Array.isArray(r.verdict)) {
      for (const v of r.verdict) if (new RegExp(v.pattern, v.flags || 'i').test(text.slice(0, 400))) { d = { to: v.to, by: 'verdict', reason: `matched /${v.pattern}/` }; break; }
    }
    if (!d && r.checks) {
      const ran = checks.filter((c) => !c.skipped);
      if (ran.length) {
        const failed = ran.filter((c) => c.pass === false);
        if (failed.length && r.checks.any_fail) d = { to: r.checks.any_fail, by: 'checks', reason: `failed: ${failed.map((c) => c.label).join(', ')}` };
        else if (!failed.length && r.checks.all_pass) d = { to: r.checks.all_pass, by: 'checks', reason: 'all checks passed' };
      }
    }
    if (!d && r.llm && this.brain?.enabled) {
      try {
        const res = await this.brain.route(r.llm.question || 'Which step should run next?', r.llm.options, `Message:\n${text}\n\nChecks:\n${formatChecks(checks) || 'none'}`);
        if (res) d = { to: res.next, by: 'llm', reason: res.reason };
      } catch (err) { this.hub.log(`run ${run.id}: llm route failed: ${err.message}`); }
    }
    if (!d) { const to = r.default || step.next; if (to) d = { to, by: 'default' }; }
    if (!d) return null;
    const target = this.stepOf(run, d.to);
    if (maxVisits && visits >= maxVisits && target && !target.terminal) {
      const to = step.onExhausted || 'exhausted';
      d = { to, by: 'exhausted', reason: `"${step.id}" visited ${visits}× (max ${maxVisits})` };
      if (!this.stepOf(run, to)) { this.fail(run, d.reason); return null; }
    }
    return d;
  }

  stop(id, reason = 'stopped by user') {
    const run = this.runs[id]; if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (run.status !== 'running') return run;
    run.status = 'stopped'; run.outcome = 'stopped'; run.endedAt = Date.now(); run.expecting = null;
    this.history(run, { event: 'stopped', note: reason });
    this.hub.log(`run ${run.id}: ${reason}`);
    return this.finish(run);
  }

  async advance(id, stepId) {
    const run = this.runs[id]; if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (run.status !== 'running') throw Object.assign(new Error('run is not running'), { status: 409 });
    const step = this.stepOf(run, stepId); if (!step) throw Object.assign(new Error('unknown step'), { status: 400 });
    const target = run.bindings[this.resolveRole(run, step, { fromSession: run.expecting?.sessionId })];
    for (const sid of Object.values(run.bindings)) if (sid !== target) this.hub.releaseHold(sid, null);
    this.history(run, { event: 'advanced', note: `forced to ${stepId}` });
    await this.enter(run, stepId, { message: run.lastMessage || '', checksText: formatChecks(run.lastChecks || []) });
    return run;
  }

  swap(id, a, b) {
    const run = this.runs[id]; if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (!(a in run.bindings) || !(b in run.bindings)) throw Object.assign(new Error('unknown role'), { status: 400 });
    [run.bindings[a], run.bindings[b]] = [run.bindings[b], run.bindings[a]];
    if (run.expecting) { const step = this.stepOf(run, run.expecting.stepId); const role = this.roleOf(run, run.expecting.sessionId) === a ? b : this.roleOf(run, run.expecting.sessionId) === b ? a : step.role; run.expecting = { stepId: step.id, sessionId: run.bindings[role] || run.expecting.sessionId, listen: (step.listen || [role]).map((r) => run.bindings[r]).filter(Boolean), since: run.expecting.since || Date.now() }; }
    this.history(run, { event: 'swapped', note: `${a} ⇄ ${b}` });
    this.touch(run);
    return run;
  }

  async message(id, role, text) {
    const run = this.runs[id]; if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    const sid = run.bindings[role]; if (!sid) throw Object.assign(new Error('unknown role'), { status: 400 });
    const transport = await this.hub.deliver(sid, { kind: 'hub', text, meta: { runId: run.id, type: 'manual' } });
    this.history(run, { event: 'manual-message', role, sessionId: sid, transport, message: text.slice(0, 2000) });
    this.touch(run);
    return { transport };
  }

  async retryChecks(id) {
    const run = this.runs[id]; if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    const step = this.stepOf(run, run.step); if (!step) throw new Error('no current step');
    const session = this.hub.sessions[run.expecting?.sessionId || run.bindings[step.role]];
    const checks = await this.runChecks(run, step, run.lastMessage || '', session);
    this.history(run, { step: step.id, event: 'checks', checks, note: 'manual retry' });
    this.touch(run);
    return checks;
  }
}
