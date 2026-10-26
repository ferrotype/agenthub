/**
 * Flow engine — predefined multi-agent runbooks (see docs/api.md: Flow, Run).
 *
 * A flow is a small state machine: steps bound to roles, each step a prompt that the hub delivers
 * to the role's session when the step is entered. When that session ends a turn, the step's checks
 * run (shell / regex / llm / git-clean) and the route decides the next step: by speaker, by verdict
 * regex, by check results, by an LLM router, or a default. Loops are bounded by maxVisits.
 */
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectTestCommand, planWorkspace, createPlannedWorktrees, inspectTreeSync, retainedTrees, workspaceProvenanceSync } from './git.mjs';
import { normalizeLaunch, launchCommand, readyPrompt, startProcess, newLaunchId, newUuid, killGroup, alive, commandOf, logTail, desktopLink, launchToken } from './launch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_DIR = path.join(__dirname, '..', 'flows');
import { loadSchemas, loadBlueprints, validate as validateArtifact, extractJson, consistency, renderArtifact } from './schema.mjs';
import { emptyCheckState, checkKey, applyChecks, waiveCheck, openFailures, effectOf } from './checks.mjs';
import { initialTitle } from './run-titles.mjs';

const CHECK_TYPES = ['shell', 'regex', 'llm', 'git-clean', 'schema'];
/** Terminal outcomes that are not a success: only the others are held back by an unresolved failed check. */
const UNSUCCESSFUL = new Set(['failed', 'changes-requested', 'stopped']);
const STEP_MESSAGE_MAX = 1_000_000; // characters of a turn kept for retries of its message checks
const HISTORY_MESSAGE_MAX = 20_000; // a history `message` entry is clipped to this
const conflict = (msg) => Object.assign(new Error(msg), { status: 409 });
const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });

/** The identity of a working directory: its real path when it exists. */
function canonicalDir(p) { if (!p) return ''; try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } }
export const SCHEMAS = loadSchemas();
export const BLUEPRINTS = loadBlueprints();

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

/**
 * What a command check ran against (docs/api.md: Check state → provenance): when it started and
 * ended, the commit and working-tree fingerprint it saw, a hash of its command and folder, the
 * process environment, and whether the tree changed while it ran (null when that cannot be told).
 */
function provenanceOf(before, after, { startedAt, command, cwd }) {
  return {
    startedAt, endedAt: Date.now(),
    commit: before.commit, fingerprint: before.fingerprint, dirty: before.dirty,
    changedDuring: before.fingerprint && after.fingerprint ? before.fingerprint !== after.fingerprint : null,
    commandHash: crypto.createHash('sha256').update(`${command}\0${cwd}`).digest('hex').slice(0, 16),
    env: { platform: process.platform, arch: process.arch, node: process.version },
  };
}

function runShell(cmd, cwd, timeoutMs = 300_000) {
  return new Promise((resolve) => {
    let output = ''; let timedOut = false; let done = false;
    const env = { ...process.env, CI: '1' }; delete env.AGENTHUB_TOKEN; delete env.AGENT_HUB_TOKEN;
    let child;
    try { child = spawn('/bin/sh', ['-c', cmd], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch (err) { return resolve({ code: -1, output: err.message, timedOut: false }); }
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* */ } resolve({ code, output, timedOut }); };
    const killTree = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
    const take = (c) => { output += c.toString(); if (output.length > 64_000) output = output.slice(-64_000); };
    child.stdout.on('data', take); child.stderr.on('data', take);
    const timer = setTimeout(() => { timedOut = true; killTree(); finish(-1); }, timeoutMs);
    child.on('exit', (code, signal) => { if (!timedOut) killTree(); finish(code ?? (signal ? -1 : 0)); }); // exit, not close: grandchildren may keep pipes open
    child.on('error', (err) => { output += err.message; finish(-1); });
  });
}

export function formatChecks(checks) {
  if (!checks?.length) return '';
  return checks.map((c) => {
    const verdict = c.skipped ? 'SKIPPED' : c.pass ? 'PASS' : 'FAIL';
    if (c.pass || c.skipped) return `- ${c.label}: ${verdict}${c.ms ? ` (${(c.ms / 1000).toFixed(1)}s)` : ''}${c.skipped && c.detail ? ` — ${c.detail.split('\n')[0].slice(0, 200)}` : ''}`;
    const lines = (c.detail || '').split('\n').filter((l) => l.trim());
    const tail = lines.slice(-20).join('\n').slice(-1500);
    return `- ${c.label}: ${verdict}${c.ms ? ` (${(c.ms / 1000).toFixed(1)}s)` : ''}\n${tail.split('\n').map((l) => `    ${l}`).join('\n')}`;
  }).join('\n');
}

// ---------------------------------------------------------------- validation
const FLOW_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export function validateFlow(flow) {
  const errors = [];
  if (!flow || typeof flow !== 'object') return ['flow must be an object'];
  if (!FLOW_ID_RE.test(String(flow.id || ''))) errors.push('id must be 1-64 letters, digits, dots, dashes or underscores');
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
    const r = s.route || {};
    if (r.verdict !== undefined && !Array.isArray(r.verdict)) errors.push(`step ${s.id}: route.verdict must be an array of {pattern, to}`);
    for (const v of Array.isArray(r.verdict) ? r.verdict : []) {
      if (!v || typeof v.pattern !== 'string' || typeof v.to !== 'string') { errors.push(`step ${s.id}: each verdict needs a string pattern and to`); continue; }
      try { new RegExp(v.pattern, v.flags || 'i'); } catch (e) { errors.push(`step ${s.id}: bad verdict regex /${v.pattern}/: ${e.message}`); }
    }
    if (r.checks !== undefined && (typeof r.checks !== 'object' || Array.isArray(r.checks))) errors.push(`step ${s.id}: route.checks must be an object`);
    if (r.bySpeaker !== undefined && (typeof r.bySpeaker !== 'object' || Array.isArray(r.bySpeaker))) errors.push(`step ${s.id}: route.bySpeaker must be an object`);
    if (r.llm !== undefined && (typeof r.llm !== 'object' || typeof r.llm.options !== 'object')) errors.push(`step ${s.id}: route.llm needs an options object`);
    if (r.field !== undefined && (typeof r.field !== 'object' || typeof r.field.path !== 'string' || !r.field.map || typeof r.field.map !== 'object')) errors.push(`step ${s.id}: route.field needs { path, map }`);
    if (s.listen !== undefined && !Array.isArray(s.listen)) errors.push(`step ${s.id}: listen must be an array of roles`);
    if (s.gate !== undefined && s.gate !== true && (typeof s.gate !== 'object' || typeof s.gate.param !== 'string' || (s.gate.values !== undefined && !Array.isArray(s.gate.values)))) errors.push(`step ${s.id}: gate must be true or { param, values? }`);
    if (s.checks !== undefined && !Array.isArray(s.checks)) errors.push(`step ${s.id}: checks must be an array of check ids`);
    if (s.progress !== undefined && !Array.isArray(s.progress)) errors.push(`step ${s.id}: progress must be an array of step ids`);
    if (s.budgetOf !== undefined && (typeof s.budgetOf !== 'string' || !ids.has(s.budgetOf))) errors.push(`step ${s.id}: budgetOf must name a step`);
    const targets = [s.next, s.onExhausted, r.default, r.checks?.all_pass, r.checks?.any_fail, ...(Array.isArray(s.progress) ? s.progress : []), ...(Array.isArray(r.verdict) ? r.verdict : []).map((v) => v.to), ...Object.values(r.bySpeaker && typeof r.bySpeaker === 'object' ? r.bySpeaker : {}), ...Object.keys(r.llm?.options && typeof r.llm.options === 'object' ? r.llm.options : {}), ...Object.values(r.field?.map && typeof r.field.map === 'object' ? r.field.map : {})].filter(Boolean);
    for (const t of targets) if (!ids.has(t)) errors.push(`step ${s.id}: route target ${t} does not exist`);
    if (!s.terminal && !targets.length) errors.push(`step ${s.id}: no next/route and not terminal`);
  }
  for (const [k, def] of Object.entries(flow.params || {})) {
    if (def?.type === 'select' && !(Array.isArray(def.options) && def.options.length && def.options.every((o) => typeof o === 'string' || (o && typeof o.value === 'string')))) errors.push(`param ${k}: a select needs an options array of strings or { value, label }`);
  }
  for (const [id, c] of Object.entries(flow.checks || {})) {
    if (!c || !CHECK_TYPES.includes(c.type)) { errors.push(`check ${id}: type must be one of ${CHECK_TYPES.join(', ')}`); continue; }
    if (c.type === 'regex') { try { new RegExp(String(c.pattern), c.flags || ''); } catch (e) { errors.push(`check ${id}: bad regex: ${e.message}`); } }
    if (c.type === 'schema' && !SCHEMAS.has(c.schema)) errors.push(`check ${id}: unknown schema "${c.schema}" (known: ${[...SCHEMAS.keys()].join(', ')})`);
  }
  return errors;
}

// ---------------------------------------------------------------- engine
export class FlowEngine {
  /** launch: { hookClient, hubUrl, logDir, timeoutMs, home } for roles the hub starts itself. */
  constructor(hub, brain, { userDir, launch = {} }) {
    this.hub = hub; this.brain = brain; this.userDir = userDir;
    this.launchOpts = { timeoutMs: 120_000, assistedTimeoutMs: 900_000, ...launch };
    this.flows = new Map();
    this.gen = new Map();      // runId -> generation, bumped by every state transition (stop/advance/swap/enter)
    this.routing = new Set();  // runs whose turn is being routed right now
    this.entering = new Set(); // runs whose next step prompt is being delivered right now
    this.settled = new Map();  // runId -> { promise, resolve }: resolves once the run is neither routing nor entering
    this.launchTimers = new Map(); // runId -> startup watchdog
    this.retrying = new Map(); // runId -> promise of the check retry in progress (one per run)
    this.ending = new Set();     // runs entering a successful end right now (decided; its final prompt being delivered)
    this.checkLocks = new Map(); // runId -> tail of its check rounds: a run's rounds (turns and retries) run one at a time
    this.loadFlows();
  }

  /** The run started a transition (routing or entering a step). */
  busy(runId) { if (!this.settled.has(runId)) { let resolve; const promise = new Promise((r) => { resolve = r; }); this.settled.set(runId, { promise, resolve }); } }
  /** A transition part ended: wake whoever waits once nothing is in progress. */
  maybeSettled(runId) {
    if (this.routing.has(runId) || this.entering.has(runId)) return;
    const w = this.settled.get(runId); if (w) { this.settled.delete(runId); w.resolve(); }
  }
  /** Wait until the run's current transition is over (bounded by `ms`). */
  async waitSettled(runId, ms) {
    const until = Date.now() + ms;
    while ((this.routing.has(runId) || this.entering.has(runId)) && Date.now() < until) {
      await Promise.race([this.settled.get(runId)?.promise, new Promise((r) => setTimeout(r, Math.min(1000, Math.max(1, until - Date.now()))).unref?.())]);
    }
    return !(this.routing.has(runId) || this.entering.has(runId));
  }

  bump(run) { const g = (this.gen.get(run.id) || 0) + 1; this.gen.set(run.id, g); return g; }
  genOf(run) { return this.gen.get(run.id) || 0; }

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

  run(id) { return typeof id === 'string' && Object.hasOwn(this.runs, id) ? this.runs[id] : undefined; }

  /** The active (starting or running) run a session is bound to. */
  /** The run that owns a session: starting, running or paused at a gate (a pause never releases its bindings). */
  runOf(sessionId) { return Object.values(this.runs).find((r) => (r.status === 'running' || r.status === 'starting' || r.status === 'paused') && Object.values(r.bindings).includes(sessionId)) || null; }
  roleOf(run, sessionId) { return Object.entries(run.bindings).find(([, sid]) => sid === sessionId)?.[0] || null; }
  stepOf(run, id) { return run.flow.steps.find((s) => s.id === id) || null; }
  /** The launch record of a session the hub started for this run (follows the session across swaps). */
  launchOf(run, sessionId) { return Object.values(run.launch || {}).find((L) => L.sessionId === sessionId && L.state === 'registered') || null; }
  /** Is this session's Stop hook held between steps? (the run's hold, or a launched role's own hold) */
  holdsFor(run, sessionId) { return !!(run.hold || this.launchOf(run, sessionId)?.hold); }
  /** A launched, held session waits in its Stop hook whenever it is idle and the run is active (a one-shot CLI exits otherwise). */
  launchHold(run, sessionId) { return !!(run && (run.status === 'starting' || run.status === 'running' || run.status === 'paused') && this.launchOf(run, sessionId)?.hold); }
  /**
   * Hold a Stop hook that routing did not hold: a launched held role whenever it is idle (so it
   * survives until its first assignment), and in a hold run any bound session that is not the one
   * the run is waiting on (e.g. the reviewer finishing an unrelated turn before the first review).
   */
  idleHold(run, sessionId) {
    if (this.launchHold(run, sessionId)) return true;
    return !!(run && run.hold && run.status === 'running' && run.expecting && !run.expecting.listen.includes(sessionId));
  }

  /** A run as clients see it: no flow snapshot; the task summary and the title as their current state (server/task-summaries.mjs, server/run-titles.mjs). */
  publicRun(run) {
    this.checkState(run);
    const { flow, taskSummary, title, ...rest } = run;
    const ts = this.hub.taskSummaries?.stateFor(run);
    const out = { ...rest, title: this.hub.runTitles ? this.hub.runTitles.stateFor(run) : title };
    return ts ? { ...out, taskSummary: ts } : out;
  }

  /**
   * Plan the run's workspace (POST /api/runs/plan-workspace previews the same thing). `folder` (the
   * default) keeps every role where it is told to start; the worktree modes put the fresh roles in
   * new worktrees created before anything is launched. Existing sessions keep their own folders.
   */
  async planWorkspace(flow, workspace, freshRoles) {
    if (workspace == null || workspace.mode == null || workspace.mode === 'folder') return null;
    if (typeof workspace !== 'object' || Array.isArray(workspace)) throw Object.assign(new Error('workspace must be an object { mode, root, base, branch }'), { status: 400 });
    return planWorkspace({ mode: workspace.mode, root: workspace.root, base: workspace.base, branch: workspace.branch, suffix: workspace.suffix, baseCommit: workspace.baseCommit, roles: freshRoles, flowId: flow.id });
  }

  async start({ flowId, bindings = {}, params = {}, hold, launch = {}, workspace = null }) {
    const flow = this.get(flowId);
    if (!flow) { const e = new Error(`unknown flow ${flowId}`); e.status = 404; throw e; }
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw Object.assign(new Error('bindings must be an object'), { status: 400 });
    if (launch == null) launch = {};
    if (typeof launch !== 'object' || Array.isArray(launch)) throw Object.assign(new Error('launch must be an object of role → { provider, cwd, … }'), { status: 400 });
    for (const role of [...Object.keys(bindings), ...Object.keys(launch)]) if (!Object.hasOwn(flow.roles, role)) throw Object.assign(new Error(`unknown role ${role}`), { status: 400 });
    // Validated before anything is created or launched: a bad workspace is a 400 with nothing left behind.
    const ws = await this.planWorkspace(flow, workspace, Object.keys(flow.roles).filter((r) => launch[r] && !bindings[r]));
    if (ws?.errors.length) throw Object.assign(new Error(`workspace: ${ws.errors.join('; ')}`), { status: 400, plan: ws });
    const clean = {};
    const fresh = {};
    for (const role of Object.keys(flow.roles)) {
      const sid = bindings[role];
      if (sid && launch[role]) throw Object.assign(new Error(`role ${role} is both bound to a session and launched; pick one`), { status: 400 });
      if (launch[role]) { fresh[role] = normalizeLaunch(role, launch[role], { home: this.launchOpts.home, plannedCwd: ws ? ws.trees.find((t) => t.roles.includes(role))?.path : null }); continue; }
      if (!sid) throw Object.assign(new Error(`role ${role} is not bound to a session (bind one, or launch a fresh session for it)`), { status: 400 });
      if (typeof sid !== 'string' || !Object.hasOwn(this.hub.sessions, sid)) throw Object.assign(new Error(`unknown session ${sid}`), { status: 400 });
      const s = this.hub.sessions[sid];
      if (s.status === 'ended') throw Object.assign(new Error(`session ${sid} has ended`), { status: 400 });
      const other = this.runOf(sid);
      if (other) throw Object.assign(new Error(`${sid} is already in run ${other.id}`), { status: 409 });
      clean[role] = sid;
    }
    const speakerSensitive = flow.steps.some((st) => st.role === '$partner' || st.role === '$speaker' || st.route?.bySpeaker);
    if (speakerSensitive && new Set(Object.values(clean)).size < Object.keys(clean).length) throw Object.assign(new Error('this flow needs a different session per role (it routes by speaker)'), { status: 400 });
    const p = {};
    for (const [k, def] of Object.entries(flow.params || {})) {
      const v = params?.[k];
      p[k] = v === undefined || v === null || v === '' ? (def.default ?? '') : (def.type === 'number' ? Number(v) : def.type === 'boolean' ? (v === true || v === 'true') : String(v));
      if (def.type === 'number' && !(Number.isFinite(p[k]) && p[k] >= 0)) throw Object.assign(new Error(`param ${k} must be a non-negative number`), { status: 400 });
      if (def.type === 'select') {
        const allowed = (def.options || []).map((o) => (typeof o === 'string' ? o : o?.value));
        if (!allowed.includes(p[k])) throw Object.assign(new Error(`param ${k} must be one of ${allowed.join(', ')}`), { status: 400 });
      }
      if (def.required && !truthy(p[k])) throw Object.assign(new Error(`param ${k} is required`), { status: 400 });
    }
    bindings = clean;
    const freshRoles = Object.keys(fresh);
    let id; do { id = crypto.randomBytes(3).toString('hex'); } while (this.runs[id] || this.hub.db?.runRow(id));
    const { builtin, ...snapshot } = flow;
    const run = {
      id, flowId, flow: structuredClone(snapshot), status: freshRoles.length ? 'starting' : 'running', outcome: null,
      bindings: { ...bindings }, params: p, step: null, expecting: null, visits: {},
      createdAt: Date.now(), endedAt: null, hold: hold ?? flow.hold === true, history: [], lastMessage: '', lastChecks: null, checkState: emptyCheckState(), stepMessages: {},
      artifacts: { plan: null, design: null, reviews: [] }, lastArtifact: null,
      launch: freshRoles.length ? {} : null,
      workspace: ws ? { mode: ws.mode, root: ws.root, repoName: ws.repoName, base: ws.base, baseCommit: ws.baseCommit, branch: ws.branch, trees: ws.trees.map((t) => ({ roles: t.roles, branch: t.branch, path: t.path, state: 'planned' })) } : null,
    };
    run.title = initialTitle(run, flow.name); // a deterministic title from the first write; the hub's LLM may replace it (server/run-titles.mjs)
    for (const role of freshRoles) {
      const L = fresh[role];
      const sessionUuid = L.agent === 'claude' && !L.assisted ? newUuid() : null;
      run.launch[role] = { ...L, state: 'pending', launchId: newLaunchId(), sessionUuid, sessionId: sessionUuid ? `claude:${sessionUuid}` : null, pid: null, logFile: null, command: null, startedAt: null, registeredAt: null, readyAt: null, exit: null, error: null };
    }
    // The run row and its bindings are durable before the request is acknowledged (the archive API reads the row).
    this.hub.db?.tx(() => {
      this.hub.db.saveRun(run);
      for (const [role, sid] of Object.entries(bindings)) this.hub.db.bind(run.id, role, sid);
    });
    this.runs[run.id] = run;
    for (const sid of Object.values(bindings)) { const s = this.hub.sessions[sid]; if (s) { s.runId = run.id; delete s.completionReply; } }
    const cast = [...Object.entries(bindings).map(([r, s]) => `${r}=${s}`), ...freshRoles.map((r) => `${r}=fresh ${fresh[r].provider}`)].join(', ');
    if (!freshRoles.length) {
      this.hub.log(`run ${run.id}: ${flowId} started with ${cast}`);
      this.history(run, { event: 'started', step: flow.steps[0].id });
      await this.enter(run, flow.steps[0].id, { message: '', fromSession: null });
      return run;
    }
    this.hub.log(`run ${run.id}: ${flowId} starting with ${cast}; launching ${freshRoles.length} session(s)`);
    this.history(run, { event: 'starting', note: `launching ${freshRoles.map((r) => `${r} (${fresh[r].provider})`).join(', ')}` });
    if (run.workspace) {
      const W = run.workspace;
      this.touch(run);
      // Stopping the run between two trees stops the creation; each finished tree is saved as it lands.
      const res = await createPlannedWorktrees(W, { cancelled: () => run.status !== 'starting', onProgress: () => this.touch(run) });
      for (const t of W.trees) if (t.state === 'created') this.history(run, { event: 'worktree-created', note: `${t.path} on new branch ${t.branch} from ${W.base} (${String(W.baseCommit || '').slice(0, 8)}) for ${t.roles.join(', ')}` });
      if (res.failed) { this.failStartup(run, `could not create the worktree ${res.failed.path}: ${res.failed.error}`); return run; }
      if (run.status !== 'starting') { // stopped while the trees were being created
        const kept = retainedTrees(W);
        this.history(run, { event: 'worktrees-stopped', note: `worktree creation stopped with the run; ${W.trees.filter((t) => t.state === 'not-created').length} not created${kept.length ? `; kept: ${kept.join(', ')}` : ''}` });
        this.touch(run);
        return run;
      }
      for (const t of W.trees) this.hub.log(`run ${run.id}: worktree ${t.path} (${t.branch}) for ${t.roles.join(', ')}`);
    }
    for (const role of freshRoles) {
      try { await this.spawnLaunch(run, role); }
      catch (err) { this.failStartup(run, `could not launch ${role} (${run.launch[role].provider}): ${err.message}`, role); return run; }
      if (run.status !== 'starting') return run; // failed while the next role was being started
    }
    const timer = setTimeout(() => this.launchTimeout(run.id), this.startupTimeoutMs(run));
    timer.unref?.();
    this.launchTimers.set(run.id, timer);
    this.touch(run);
    return run;
  }

  // ---------------------------------------------------------------- launched roles
  /** A person has to press Send for an assisted (desktop) role, so such runs wait longer. */
  startupTimeoutMs(run) { return Object.values(run.launch || {}).some((L) => L.assisted) ? this.launchOpts.assistedTimeoutMs : this.launchOpts.timeoutMs; }

  async spawnLaunch(run, role) {
    const L = run.launch[role];
    if (L.assisted) {
      // Desktop app: build the documented deep link with the READY prompt and its startup token; the user opens it and presses Send.
      L.token = launchToken(L.launchId);
      L.url = desktopLink(L.provider, { cwd: L.cwd, prompt: readyPrompt({ run, role, label: run.flow.roles?.[role]?.label, token: L.token }) });
      L.state = 'awaiting-user'; L.startedAt = Date.now();
      this.history(run, { event: 'launch-link', role, note: `${L.provider}: open the link on the run page, then press Send in the app (the role registers when its prompt reaches the hub)` });
      this.hub.log(`run ${run.id}: ${role} waits for the user to send the prefilled ${L.provider} prompt`);
      this.hub.alert({ level: 'warn', runId: run.id, title: `Run ${run.id}: open the ${L.provider === 'codex-app' ? 'ChatGPT/Codex app' : 'Claude desktop'} link for the ${role} and press Send`, detail: 'The run page has the link. The run starts once every role has registered.', key: `launch-link:${run.id}:${role}` });
      this.touch(run);
      return;
    }
    const prompt = readyPrompt({ run, role, label: run.flow.roles?.[role]?.label });
    const cmd = launchCommand(L, { hookClient: this.launchOpts.hookClient, hubUrl: this.launchOpts.hubUrl, launchId: L.launchId, sessionUuid: L.sessionUuid, prompt });
    L.state = 'launching'; L.startedAt = Date.now();
    const p = await startProcess(cmd, { cwd: L.cwd, logDir: this.launchOpts.logDir, label: `run-${run.id}-${role}`, onExit: (x) => this.onLaunchExit(run.id, role, x) });
    L.pid = p.pid; L.logFile = p.logFile; L.command = p.command;
    this.history(run, { event: 'launched', role, note: `${L.provider} pid ${p.pid} in ${L.cwd}` });
    this.hub.log(`run ${run.id}: launched ${role} (${L.provider}, pid ${p.pid}) in ${L.cwd}; log ${p.logFile}`);
    this.touch(run);
  }

  /** Called for every hook: is this the first hook of a session the hub launched? Binds it; starts the run when every role is in. */
  async claimLaunch(session, input) {
    const lid = input?.hub_env?.AGENTHUB_LAUNCH_ID;
    const prompt = typeof input?.prompt === 'string' ? input.prompt : '';
    for (const run of Object.values(this.runs)) {
      if (run.status !== 'starting' || !run.launch) continue;
      for (const [role, L] of Object.entries(run.launch)) {
        if (L.state !== 'launching' && L.state !== 'pending' && L.state !== 'awaiting-user') continue;
        if (L.assisted && session.agent !== L.agent) continue;
        const byToken = L.assisted && L.token && prompt.includes(L.token);
        if (!(byToken || (!L.assisted && lid && L.launchId === lid) || (!L.assisted && L.sessionId && L.sessionId === session.id))) continue;
        if (this.runOf(session.id)) { this.hub.log(`run ${run.id}: ${session.id} claims the ${role} launch but is already in run ${this.runOf(session.id).id}; ignored`); return null; }
        L.state = 'registered'; L.registeredAt = Date.now(); L.sessionId = session.id;
        run.bindings[role] = session.id;
        session.runId = run.id;
        session.launch = { runId: run.id, role, provider: L.provider, ready: false };
        session.requestedModel = L.model || null; // what the run asked for; `model` is what the session reports
        if (L.assisted) session.requestedModel = null;
        if (!session.name) { session.name = `${run.flow.roles?.[role]?.label || role} · run ${run.id}`; session.nameSource = 'launch'; }
        this.hub.db?.bind(run.id, role, session.id, { launched: true });
        this.history(run, { event: 'registered', role, sessionId: session.id, note: `${L.provider} registered after ${((L.registeredAt - (L.startedAt || L.registeredAt)) / 1000).toFixed(1)} s` });
        this.hub.log(`run ${run.id}: ${role} registered as ${session.id}`);
        if (Object.values(run.launch).every((x) => x.state === 'registered')) await this.activate(run);
        else this.touch(run);
        return { run, role };
      }
    }
    return null;
  }

  async activate(run) {
    if (run.status !== 'starting') return run;
    clearTimeout(this.launchTimers.get(run.id)); this.launchTimers.delete(run.id);
    run.status = 'running';
    this.history(run, { event: 'started', step: run.flow.steps[0].id, note: 'every launched role registered' });
    this.hub.log(`run ${run.id}: every role registered; starting at "${run.flow.steps[0].id}"`);
    await this.enter(run, run.flow.steps[0].id, { message: '', fromSession: null });
    return run;
  }

  launchTimeout(runId) {
    this.launchTimers.delete(runId);
    const run = this.run(runId);
    if (!run || run.status !== 'starting') return;
    const missing = Object.entries(run.launch || {}).filter(([, L]) => L.state !== 'registered');
    const secs = Math.round(this.startupTimeoutMs(run) / 1000);
    const detail = missing.map(([role, L]) => (L.assisted
      ? `${role} (${L.provider}): its prefilled prompt did not reach the hub within ${secs} s (link not opened, Send not pressed, or the app's hooks are not installed/allowed)`
      : `${role} (${L.provider}, pid ${L.pid ?? '?'}) sent no hook within ${secs} s${L.logFile ? `; last output:\n${logTail(L.logFile) || '(none)'}` : ''}`)).join('\n');
    this.failStartup(run, `startup timed out: ${detail}`, missing[0]?.[0] || null);
  }

  onLaunchExit(runId, role, { code, signal, ms, tail }) {
    const run = this.run(runId);
    const L = run?.launch?.[role];
    if (!L) return;
    L.exit = { code, signal, at: Date.now(), ms };
    const s = L.sessionId ? this.hub.sessions[L.sessionId] : null;
    if (s && s.status !== 'ended') { s.status = 'ended'; s.endedAt = Date.now(); s.endReason = `process exited (${code ?? signal})`; this.hub.releaseHold(s.id, null, { gone: true }); this.hub.emit('session', s); }
    if (run.status === 'starting' && !L.killed) {
      const when = L.state === 'registered' ? 'while the run was still starting' : 'before it registered with the hub';
      this.failStartup(run, `${role} (${L.provider}) exited with ${code ?? signal} after ${(ms / 1000).toFixed(1)} s ${when}${tail ? `:\n${tail}` : ' (no output)'}`, role);
      return;
    }
    this.history(run, { event: 'process-exited', role, sessionId: L.sessionId, note: `${L.provider} pid ${L.pid} exited with ${code ?? signal}${L.killed ? ` (${L.killed.why})` : ''}` });
    this.touch(run);
  }

  /** Stop every process this run launched that is still running (startup failure, stop during startup, restart recovery). */
  killLaunched(run, why) {
    for (const [role, L] of Object.entries(run.launch || {})) {
      if (!L.pid || L.exit || L.killed) continue;
      if (!alive(L.pid)) continue;
      L.killed = { at: Date.now(), why };
      killGroup(L.pid);
      this.history(run, { event: 'process-killed', role, sessionId: L.sessionId, note: `pid ${L.pid}: ${why}` });
      const s = L.sessionId ? this.hub.sessions[L.sessionId] : null;
      if (s && s.status !== 'ended') { s.status = 'ended'; s.endedAt = Date.now(); s.endReason = why; this.hub.releaseHold(s.id, null, { gone: true }); }
    }
  }

  failStartup(run, reason, role = null) {
    if (run.status !== 'starting') return run;
    clearTimeout(this.launchTimers.get(run.id)); this.launchTimers.delete(run.id);
    if (role && run.launch?.[role]) { run.launch[role].state = 'failed'; run.launch[role].error = reason; }
    for (const L of Object.values(run.launch || {})) if (L.state === 'pending' || L.state === 'launching' || L.state === 'awaiting-user') { L.state = 'cancelled'; L.error ||= 'another role failed to start'; }
    run.status = 'failed'; run.outcome = 'failed'; run.endedAt = Date.now(); run.expecting = null;
    const kept = retainedTrees(run.workspace);
    if (kept.length) reason += `\nWorktrees created for this run were kept (nothing is removed automatically): ${kept.join(', ')}`;
    this.history(run, { event: 'launch-failed', role, note: reason });
    this.hub.log(`run ${run.id}: startup failed — ${reason.split('\n')[0]}`);
    this.hub.alert({ level: 'warn', runId: run.id, title: `Run ${run.id} (${run.flow.name}) could not start${role ? `: ${role}` : ''}`, detail: reason, key: `launch-fail:${run.id}` });
    this.killLaunched(run, 'run startup failed');
    return this.finish(run);
  }

  /** After a hub restart: a run that was still starting cannot be resumed (its launches lost their hub); fail it and stop what it started. */
  recoverAfterRestart() {
    for (const run of Object.values(this.runs)) {
      if (run.status !== 'starting') continue;
      // Interrupted while creating its worktrees: whatever exists now is reported (and kept).
      for (const t of run.workspace?.trees || []) {
        if (t.state !== 'planned') continue;
        const r = inspectTreeSync(run.workspace.root, t);
        if (r.registered && r.branch && r.path) t.state = 'created';
        else if (r.branch || r.path || r.registered) { t.state = 'failed'; t.residue = r; t.error = 'the hub restarted while this worktree was being created'; }
        else t.state = 'not-created';
      }
      for (const L of Object.values(run.launch || {})) {
        // Only signal a pid that still runs the agent we started (pids are reused).
        if (L.pid && !L.exit && !L.killed && alive(L.pid) && !commandOf(L.pid).includes(L.agent)) L.exit = { code: null, signal: null, at: Date.now(), note: 'pid reused; not signalled' };
      }
      this.failStartup(run, 'the hub restarted while this run was starting; launched sessions were stopped');
    }
  }

  ctxFor(run, step, extra = {}) {
    const roles = {};
    for (const [role, sid] of Object.entries(run.bindings)) {
      const s = this.hub.sessions[sid] || {};
      const cwd = this.cwdOfSession(run, sid) || undefined;
      roles[role] = { id: sid, agent: s.agent, name: s.name, cwd, project: s.project, branch: s.branch, repoRoot: s.repoRoot, status: s.status, testCommand: detectTestCommand(cwd) };
    }
    const primary = roles.implementer || roles[step.role] || Object.values(roles)[0] || {};
    return {
      params: run.params, roles,
      auto: { testCommand: primary.testCommand || Object.values(roles).map((r) => r.testCommand).find(Boolean) || '' },
      run: { id: run.id, round: run.visits[step.id] || 0, fromRound: extra.fromStep ? (run.visits[extra.fromStep] || 0) : 0, exchanges: run.history.filter((h) => h.event === 'message').length, step: step.id },
      step: { id: step.id, label: step.label }, flow: { id: run.flow.id, name: run.flow.name },
      message: extra.message || '', checks: extra.checksText || '',
      artifacts: this.artifactsCtx(run, extra), artifact: run.lastArtifact ? renderArtifact(run.lastArtifact.kind, run.lastArtifact.value) : '',
      blueprint: BLUEPRINTS,
    };
  }

  /** Latest artifact of each kind, rendered as markdown for prompts ({{artifacts.plan}} …). */
  artifactsCtx(run, extra = {}) {
    const a = run.artifacts || {};
    // The review a prompt refers to is the one that caused this transition; a plain-text review must not resurface an older structured one.
    const cur = run.lastArtifact && run.lastArtifact.kind === 'review' && (!extra.fromStep || run.lastArtifact.step === extra.fromStep) ? run.lastArtifact.value : null;
    return {
      plan: a.plan ? renderArtifact('plan', a.plan.value) : '',
      design: a.design ? renderArtifact('design', a.design.value) : '',
      review: cur ? renderArtifact('review', cur) : '',
    };
  }

  /** A validated artifact from this turn: stored on the run (plans and designs replace, reviews accumulate) and in the history. */
  storeArtifact(run, step, session, kind, value) {
    run.artifacts ||= { plan: null, design: null, reviews: [] };
    const entry = { kind, step: step.id, role: this.roleOf(run, session.id), sessionId: session.id, round: run.visits[step.id] || 0, ts: Date.now(), value };
    if (kind === 'review') { run.artifacts.reviews.push({ ...entry, subject: value.subject || null, verdict: value.verdict, items: Array.isArray(value.items) ? value.items.length : 0 }); if (run.artifacts.reviews.length > 50) run.artifacts.reviews.splice(0, run.artifacts.reviews.length - 50); }
    else run.artifacts[kind] = entry;
    run.lastArtifact = { kind, step: step.id, value };
    const summary = kind === 'review' ? `${value.verdict} with ${Array.isArray(value.items) ? value.items.length : 0} item(s)` : kind === 'plan' ? `${(value.steps || []).length} step(s): ${value.title || ''}` : `${value.title || ''}: ${value.decision?.option || ''}`;
    this.history(run, { step: step.id, role: entry.role, sessionId: session.id, event: 'artifact', kind, note: summary });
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
    // A successful end needs every failed check resolved (passed again or waived): otherwise the run waits at a check gate.
    // A retry in progress decides first; the run may have been stopped meanwhile.
    const success = step.terminal && !UNSUCCESSFUL.has(step.outcome || 'done');
    if (success) {
      const g0 = this.genOf(run);
      while (this.retrying.has(run.id)) await this.afterRetry(run);
      if (run.status !== 'running' || this.genOf(run) !== g0) { this.hub.log(`run ${run.id}: changed while its end waited for a check retry; "${stepId}" not entered`); return run; }
    }
    if (!(step.terminal && UNSUCCESSFUL.has(step.outcome)) && this.workspaceMismatches(run).length) return this.pauseWorkspace(run, step, extra);
    if (this.endBlocked(run, step)) return this.checkGate(run, step, extra);
    if (!extra.repeatWorkspaceVisit) run.visits[stepId] = (run.visits[stepId] || 0) + 1;
    const role = extra.workspaceRole || this.resolveRole(run, step, extra);
    const sid = run.bindings[role];
    // step and expectation change together, before any await: a save (or a restart) in between stays consistent
    run.step = stepId;
    run.expecting = { stepId, sessionId: sid, listen: (step.listen || [role]).map((r) => run.bindings[r]).filter(Boolean), since: Date.now() };
    this.bump(run);
    const session = this.hub.sessions[sid];
    // A bound session may be temporarily inactive and later resume with the same ID.
    // deliver() keeps its step prompt in the outbox until that session returns.
    if (!session) return this.fail(run, `session for role ${role} (${sid}) no longer exists`);
    const ctx = this.ctxFor(run, step, extra);
    this.history(run, { step: stepId, role, sessionId: sid, event: 'entered', round: run.visits[stepId] });
    // Decided with no await since the check above: until the run has ended no retry is admitted.
    if (success) this.ending.add(run.id);
    this.entering.add(run.id); this.busy(run.id);
    try {
    if (step.terminal) {
      if (step.prompt) {
        const g = this.genOf(run);
        const transport = await this.hub.deliver(sid, { kind: 'partner', text: render(step.prompt, ctx), meta: { runId: run.id, type: 'final', step: stepId, from: extra.fromSession || null } });
        this.history(run, { step: stepId, role, sessionId: sid, event: 'delivered', transport });
        // Stopped (or otherwise moved on) while the final prompt was being delivered: that decision stands, not this end.
        if (run.status !== 'running' || this.genOf(run) !== g) { this.hub.log(`run ${run.id}: changed while the final prompt of "${stepId}" was delivered; not marked ${step.outcome || 'done'}`); return run; }
      }
      run.status = 'done'; run.outcome = step.outcome || 'done'; run.endedAt = Date.now(); run.expecting = null;
      this.hub.log(`run ${run.id}: finished at "${stepId}" (${run.outcome})`);
      this.hub.alert({ level: run.outcome === 'failed' ? 'warn' : 'info', runId: run.id, title: `Run ${run.id} (${run.flow.name}) ${run.outcome}`, detail: (extra.message || '').slice(0, 300), key: `run-end:${run.id}` });
      return this.finish(run);
    }
    const skip = step.skipPromptIfEmpty && !truthy(resolve(ctx, step.skipPromptIfEmpty));
    if (step.prompt && !skip) {
      const transport = await this.hub.deliver(sid, { kind: 'partner', text: render(step.prompt, ctx), meta: { runId: run.id, type: 'step', step: stepId, from: extra.fromSession || null, passive: !!step.passive } });
      this.history(run, { step: stepId, role, sessionId: sid, event: 'delivered', transport });
    } else {
      this.history(run, { step: stepId, role, sessionId: sid, event: 'waiting', note: 'no prompt sent; waiting for this role to end a turn' });
    }
    this.touch(run);
    return run;
    } finally { this.entering.delete(run.id); this.ending.delete(run.id); this.maybeSettled(run.id); }
  }

  fail(run, reason) {
    run.status = 'failed'; run.outcome = 'failed'; run.endedAt = Date.now(); run.expecting = null;
    this.history(run, { event: 'failed', note: reason });
    this.hub.log(`run ${run.id}: failed — ${reason}`);
    this.hub.alert({ level: 'warn', runId: run.id, title: `Run ${run.id} failed`, detail: reason, key: `run-fail:${run.id}` });
    return this.finish(run);
  }

  finish(run, { release = true } = {}) {
    this.bump(run);
    this.hub.dropRunMessages(run.id);
    // Last transcript pass while the bindings are known (late flushes are picked up by delayed passes).
    try { this.hub.captureRunTranscripts?.(run, { final: true }); } catch (err) { this.hub.log(`run ${run.id}: transcript capture failed: ${err.message}`); }
    for (const sid of Object.values(run.bindings)) {
      const s = this.hub.sessions[sid];
      if (s && s.runId === run.id) s.runId = null;
      if (release) this.hub.releaseHold(sid, null);
    }
    this.hub.db?.unbindRun(run.id, run.endedAt || Date.now());
    this.touch(run);
    return run;
  }

  /** Called by the hub on every turn-final message. Returns { hold } or null when no run cares. */
  async onStop(session, text) {
    const run = Object.values(this.runs).find((r) => r.status === 'running' && r.expecting?.listen?.includes(session.id));
    if (!run) return null;
    const message = (text || '').trim();
    if (!message) return null;
    // Snapshot before waiting: the Stop handler can drain this queue while delivery settles.
    const hadQueuedInput = !!session.outbox?.length;
    // The step's prompt is still queued for this session: this turn is an unrelated one, not the answer.
    if (this.entering.has(run.id)) {
      // The step prompt for this session is being handed over right now (e.g. `codex queue` has
      // delivered it but not exited yet), so this turn can be its answer: route it once the
      // transition is over, unless the run moved on meanwhile.
      const gen0 = this.genOf(run); const step0 = run.expecting.stepId;
      this.hub.log(`run ${run.id}: ${session.id} ended a turn while its step prompt was being delivered; routing it once that finishes`);
      if (!(await this.waitSettled(run.id, 15 * 60_000))) { this.hub.log(`run ${run.id}: the transition did not finish; the turn of ${session.id} is not routed`); return null; }
      if (run.status !== 'running' || this.genOf(run) !== gen0 || run.expecting?.stepId !== step0 || !run.expecting.listen.includes(session.id)) { this.hub.log(`run ${run.id}: moved on while ${session.id}'s turn waited; not routed`); return null; }
    }
    // The Stop hook delivers queued input before letting the agent finish. Its current response
    // cannot include that input yet: keep the workspace with this role until its next response,
    // whether the queue holds a step prompt, an owner note or a direct session message.
    if (hadQueuedInput || session.outbox?.length) { this.hub.log(`run ${run.id}: ${session.id} ended a turn before its queued input was delivered; not routed`); return null; }
    if (this.routing.has(run.id)) { this.hub.log(`run ${run.id}: a turn is already being routed; ignoring a second Stop from ${session.id}`); return null; }
    const step = this.stepOf(run, run.expecting.stepId);
    if (this.workspaceStatus(run, session.id)?.matches === false) {
      this.pauseWorkspace(run, step, { fromSession: run.expecting.sessionId, fromStep: run.step, workspaceRole: this.roleOf(run, session.id), repeatWorkspaceVisit: true });
      return { hold: false };
    }
    const gen = this.genOf(run);
    run.lastArtifact = null; // every turn starts without an artifact: only this response can provide one
    this.routing.add(run.id); this.busy(run.id);
    try {
      run.lastMessage = message;
      const role = this.roleOf(run, session.id);
      this.history(run, { step: step.id, role, sessionId: session.id, event: 'message', message: message.slice(0, 20_000) });
      const msgTs = Date.now();
      // What a later retry of this step's checks reads: the whole turn (checks see all of it), unless it is huge;
      // `chars` says how long it was, so a retry never judges a clipped copy.
      (run.stepMessages ||= {})[step.id] = { sessionId: session.id, role, cwd: this.cwdOfSession(run, session.id) || session.cwd || null, ts: msgTs, message: message.slice(0, STEP_MESSAGE_MAX), chars: message.length };
      this.touch(run);
      // One check round at a time per run: a retry still running finishes and is recorded first, so this turn
      // (an approval included) is checked and routed on the settled state.
      if (this.checkLocks.has(run.id)) this.hub.log(`run ${run.id}: ${session.id}'s turn waits for the check retry in progress`);
      const checks = await this.withCheckLock(run.id, async () => {
        if (this.genOf(run) !== gen || run.status !== 'running') return null;
        const res = await this.runChecks(run, step, message, session, { basis: msgTs });
        this.recordChecks(run, step, res, { sessionId: session.id });
        return res;
      });
      if (!checks) { this.hub.log(`run ${run.id}: changed while ${session.id}'s turn waited for a check retry; not routed`); return { hold: false }; }
      if (this.genOf(run) === gen) run.lastChecks = checks;
      if (this.genOf(run) !== gen || run.status !== 'running') { this.hub.log(`run ${run.id}: changed while checks ran; this turn is not routed`); return { hold: false }; }
      if (checks.some((c) => c.workspaceMismatch) || this.workspaceStatus(run, session.id)?.matches === false) {
        this.pauseWorkspace(run, step, { fromSession: session.id, fromStep: step.id, workspaceRole: this.roleOf(run, session.id), repeatWorkspaceVisit: true });
        return { hold: false };
      }
      const route = await this.route(run, step, message, checks, session);
      if (this.genOf(run) !== gen || run.status !== 'running') { this.hub.log(`run ${run.id}: changed while routing; this turn is not routed`); return { hold: false }; }
      if (!route) {
        if (run.status !== 'running') return { hold: false }; // route() already failed the run
        // Ending without a route is a successful end too: it waits for a retry in progress and for unresolved failed checks like a terminal step.
        while (this.retrying.has(run.id)) await this.afterRetry(run);
        if (this.genOf(run) !== gen || run.status !== 'running') { this.hub.log(`run ${run.id}: changed while its end waited for a check retry`); return { hold: false }; }
        if (this.endBlocked(run, null)) { this.checkGate(run, null, { message, checksText: formatChecks(checks), fromSession: session.id, fromStep: step.id }); return { hold: false }; }
        this.finishDone(run, step.id); return { hold: false };
      }
      if (run.lastArtifact?.kind === 'review' && run.lastArtifact.step === step.id && this.gateActive(run, step, run.lastArtifact.value)) return this.pause(run, step, session, route, message, checks);
      this.history(run, { step: step.id, event: 'routed', route });
      this.hub.log(`run ${run.id}: "${step.id}" → "${route.to}" by ${route.by}${route.reason ? ` (${route.reason})` : ''}`);
      await this.enter(run, route.to, { message, checksText: formatChecks(checks), fromSession: session.id, fromStep: step.id });
      const next = this.stepOf(run, route.to);
      const nextSid = next ? run.bindings[this.resolveRole(run, next, { fromSession: session.id })] : null;
      const hold = !!(this.holdsFor(run, session.id) && run.status === 'running' && nextSid && nextSid !== session.id);
      return { hold };
    } finally { this.routing.delete(run.id); this.maybeSettled(run.id); }
  }

  // ------------------------------------------------------------------ human gate
  /** A step's gate is on when its param has one of the listed values (or is truthy when no list is given). */
  gateActive(run, step, artifact = null) {
    const g = step.gate; if (!g) return false;
    if (g === true) return true;
    const v = run.params?.[g.param];
    const on = Array.isArray(g.values) ? g.values.includes(String(v)) : (v === true || v === 'true' || v === 'on' || v === 'all' || v === 'yes' || v === 'findings');
    if (!on) return false;
    // "findings" modes pause only when there is something to act on: a non-approving verdict or at least one item.
    if (/findings$/.test(String(v)) && artifact) return artifact.verdict !== 'approve' || (Array.isArray(artifact.items) && artifact.items.length > 0);
    return true;
  }

  /** Hold the run at a validated review so the owner can amend, drop or add items before anything is passed on. */
  pause(run, step, session, route, message, checks) {
    const art = run.lastArtifact.value;
    const items = Array.isArray(art.items) ? art.items.length : 0;
    run.status = 'paused'; run.expecting = null;
    run.gate = { step: step.id, sessionId: session.id, role: this.roleOf(run, session.id), since: Date.now(), route, message: (message || '').slice(0, 20_000), checks: Array.isArray(checks) ? checks : [], checksText: formatChecks(checks), original: structuredClone(art), review: structuredClone(art) };
    this.bump(run);
    this.history(run, { step: step.id, role: run.gate.role, sessionId: session.id, event: 'paused', note: `waiting for the owner: ${art.verdict} with ${items} item(s)` });
    this.hub.log(`run ${run.id}: paused at "${step.id}" for the owner's review`);
    this.hub.alert({ level: 'info', runId: run.id, sessionId: session.id, title: `Run ${run.id} waits for your review`, detail: `${step.label || step.id}: ${String(art.verdict).replace('_', ' ')} with ${items} item(s). Amend, drop or add items, then pass them on, approve, or return the review to the reviewer.`, key: `gate:${run.id}:${run.gate.since}` }); // one alert per pause: an acknowledged earlier one must not swallow the next
    this.touch(run);
    return { hold: false };
  }

  /**
   * Hold the run before a successful end while failed checks are unresolved: nothing is delivered,
   * bindings and launched roles stay held (like a review pause) until the owner retries the checks
   * or waives the failures and continues.
   */
  checkGate(run, target, extra = {}) {
    const blockers = openFailures(this.checkState(run));
    const from = extra.fromStep || run.step;
    target ||= { id: null, label: 'the end of the run' }; // null: the run ends without a terminal step (no route; outcome done)
    run.status = 'paused'; run.expecting = null;
    run.gate = { kind: 'checks', step: from, to: target.id, since: Date.now(), sessionId: extra.fromSession || null, role: extra.fromSession ? this.roleOf(run, extra.fromSession) : null, message: String(extra.message || '').slice(0, 20_000), checksText: extra.checksText || '', blockers: blockers.map((f) => f.attempt) };
    this.bump(run);
    const names = blockers.map((f) => `${f.label} (${f.step})`).join(', ');
    this.history(run, { step: from, event: 'paused', kind: 'checks', note: `"${target.label || target.id}" waits: ${blockers.length} failed check(s) unresolved: ${names}` });
    this.hub.log(`run ${run.id}: "${target.id || 'end'}" held back by ${blockers.length} unresolved failed check(s)`);
    this.hub.alert({ level: 'warn', runId: run.id, title: `Run ${run.id} cannot finish: ${blockers.length} failed check(s) unresolved`, detail: `${names}. Retry the checks, or waive each failure with a reason, then continue to ${target.label || target.id}.`, key: `checks-gate:${run.id}:${run.gate.since}` });
    this.touch(run);
    return run;
  }

  /** Ending at `step` (or, with null, without a route) would be a success, and a failed check is unresolved. */
  endBlocked(run, step) {
    if (step && !(step.terminal && !UNSUCCESSFUL.has(step.outcome || 'done'))) return false;
    return openFailures(this.checkState(run)).length > 0;
  }

  /** The run ends without a terminal step (no route from the step that spoke). */
  finishDone(run, fromStep) {
    run.status = 'done'; run.outcome = 'done'; run.endedAt = Date.now(); run.expecting = null;
    this.hub.log(`run ${run.id}: no route from "${fromStep}"; finished`);
    return this.finish(run);
  }

  /** Run `fn` as the run's only check round in progress (turn checks and retries queue up in order). */
  async withCheckLock(runId, fn) {
    const prev = this.checkLocks.get(runId) || Promise.resolve();
    let release; const mine = new Promise((r) => { release = r; });
    const tail = prev.then(() => mine);
    this.checkLocks.set(runId, tail);
    await prev;
    try { return await fn(); } finally { release(); if (this.checkLocks.get(runId) === tail) this.checkLocks.delete(runId); }
  }

  /** A check gate ended (continued, advanced past or stopped): its alert is over. */
  endCheckGate(run, by) {
    const g = run.gate;
    if (g?.kind === 'checks') this.hub.resolveAlerts?.((a) => a.runId === run.id && a.key === `checks-gate:${run.id}:${g.since}`, { by });
  }

  /** pass: the edited review goes on as if the reviewer had sent it; approve: verdict set to approve; return: back to the reviewer with a note; continue: a check gate's pending step. */
  async resolveGate(id, { action = 'pass', review = null, note = '', since = null } = {}) {
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (run.status !== 'paused' || !run.gate) throw Object.assign(new Error('run is not paused at a review'), { status: 409 });
    if (since !== null && since !== run.gate.since) throw conflict('this review pause has changed; refresh before submitting');
    this.notRetrying(run);
    if (run.gate.kind === 'workspace') {
      if (action !== 'continue') throw badRequest('correct the desktop workspace, then continue');
      const mismatches = this.workspaceMismatches(run);
      if (mismatches.length) throw conflict(this.workspaceMismatchText(mismatches));
      const g = run.gate;
      run.gate = null; run.status = 'running'; this.bump(run);
      this.history(run, { step: g.step, event: 'resumed', kind: 'workspace', note: 'desktop workspaces now match their requested folders' });
      await this.enter(run, g.step, { ...g.extra, message: run.lastMessage || '', checksText: formatChecks(run.lastChecks || []) });
      this.touch(run); return run;
    }
    if (run.gate.kind === 'checks') {
      if (action !== 'continue') throw badRequest('the run waits for failed checks: retry them or waive them, then continue');
      if (this.checksPending(run)) throw conflict('checks of this run are still running; continue once their result is in');
      const g = run.gate; const target = g.to ? this.stepOf(run, g.to) : null;
      const open = openFailures(this.checkState(run));
      if (open.length) throw Object.assign(conflict(`${open.length} failed check(s) still unresolved: ${open.map((f) => `${f.label} (${f.step}, attempt ${f.attempt})`).join(', ')}`), { open });
      this.endCheckGate(run, 'continued');
      run.gate = null; run.status = 'running'; this.bump(run);
      this.history(run, { step: g.step, event: 'resumed', kind: 'checks', note: `every failed check resolved; continuing to ${g.to ? `"${g.to}"` : 'the end of the run'}` });
      if (!target) return this.finishDone(run, g.step);
      await this.enter(run, target.id, { message: g.message, checksText: g.checksText, fromSession: g.sessionId, fromStep: g.step });
      this.touch(run); return run;
    }
    if (!['pass', 'approve', 'return'].includes(action)) throw Object.assign(new Error('action must be pass, approve or return'), { status: 400 });
    const g = run.gate; const step = this.stepOf(run, g.step);
    const noteText = String(note || '').trim().slice(0, 4000);
    if (action === 'return') {
      run.gate = null; run.status = 'running'; this.bump(run);
      const sid = g.sessionId;
      run.expecting = { stepId: step.id, sessionId: sid, listen: (step.listen || [g.role]).map((r) => run.bindings[r]).filter(Boolean), since: Date.now() };
      this.history(run, { step: step.id, event: 'returned', sessionId: sid, note: noteText || 'returned to the reviewer' });
      const text = `[agent-hub] The owner returned your review${noteText ? ` with this note:\n---\n${noteText}\n---` : '.'}\nSend a revised review in the same format (review.v1); keep the ids of the items you keep.`;
      const transport = await this.hub.deliver(sid, { kind: 'hub', text, meta: { runId: run.id, type: 'step', step: step.id } });
      this.history(run, { step: step.id, sessionId: sid, event: 'delivered', transport });
      this.hub.log(`run ${run.id}: owner returned the review at "${step.id}"`);
      this.touch(run); return run;
    }
    const base = review && typeof review === 'object' ? review : g.review;
    const value = { ...g.original, ...base, schema: 'review.v1', items: Array.isArray(base.items) ? base.items.filter((it) => it && !it.dropped).map(({ dropped, ...it }) => it) : [] };
    if (action === 'approve') value.verdict = 'approve';
    const errs = validateArtifact(SCHEMAS.get('review.v1'), value).concat(action === 'approve' ? [] : consistency('review', value));
    if (errs.length) throw Object.assign(new Error(`edited review is not valid: ${errs.map((e) => `${e.path} ${e.message}`).join('; ')}`), { status: 400 });
    if (noteText) value.notes = `${value.notes ? `${value.notes}\n\n` : ''}Owner note: ${noteText}`;
    const byId = (arr) => new Map((Array.isArray(arr) ? arr : []).map((it) => [it.id, it]));
    const o = byId(g.original.items), e = byId(value.items);
    const edits = { removed: [...o.keys()].filter((k) => !e.has(k)).length, added: [...e.keys()].filter((k) => !o.has(k)).length, changed: [...e.keys()].filter((k) => o.has(k) && !isDeepStrictEqual(o.get(k), e.get(k))).length };
    run.gate = null; run.status = 'running'; this.bump(run);
    run.lastArtifact = { kind: 'review', step: step.id, value };
    const last = run.artifacts?.reviews?.at(-1);
    if (last && last.step === step.id) Object.assign(last, { original: g.original, value, verdict: value.verdict, items: value.items.length, edits, editedBy: 'owner' });
    this.history(run, { step: step.id, event: 'resumed', note: `${action}: ${edits.removed} removed, ${edits.changed} changed, ${edits.added} added${noteText ? '; note added' : ''}` });
    // Routed exactly as the reviewer's turn would be (field map, visit and round budgets): the owner amends the review, never its limits.
    const computed = await this.route(run, step, g.message, Array.isArray(g.checks) ? g.checks : [], { id: g.sessionId });
    if (!computed) throw Object.assign(new Error(`no route from ${step.id} for verdict ${value.verdict}`), { status: 409 });
    const route = { ...computed, by: 'owner', reason: `${action}: ${computed.by}${computed.reason ? ` (${computed.reason})` : ''}` };
    this.history(run, { step: step.id, event: 'routed', route });
    this.hub.log(`run ${run.id}: owner ${action} at "${step.id}" → "${route.to}"`);
    await this.enter(run, route.to, { message: g.message, checksText: g.checksText, fromSession: g.sessionId, fromStep: step.id });
    this.touch(run); return run;
  }

  /** The run's current check status (server/checks.mjs), inferred once from the history for runs recorded before it existed. */
  checkState(run) {
    if (run.checkState && typeof run.checkState === 'object' && run.checkState.items) return run.checkState;
    const state = emptyCheckState();
    let n = 0;
    for (const h of run.history || []) {
      if (h?.event !== 'checks' || !Array.isArray(h.checks)) continue;
      const step = this.stepOf(run, h.step);
      const checks = h.checks.map((c) => {
        if (!c || typeof c !== 'object') return c;
        if (c.key && c.seq) return c;
        const def = run.flow.checks?.[c.id];
        const type = c.type || def?.type || null;
        const context = c.context || this.legacyContext(run, step, h, c, def, type, h.checks.indexOf(c));
        const lenient = type === 'schema' && c.skipped && /\(lenient: not required\)/.test(String(c.detail || ''));
        return { ...c, type, context, key: checkKey(c.id, type, context), seq: ++n, ...(lenient ? { lenient } : {}) };
      });
      applyChecks(state, { ...h, checks });
      n = Math.max(n, state.seq);
    }
    state.inferred = { at: Date.now(), from: 'history' };
    run.checkState = state;
    return state;
  }

  /**
   * Where a result recorded without its context ran, from historical evidence only: the command in its detail,
   * the frozen cwd template rendered with the folders the run launched its roles in (or their worktrees), the
   * role recorded with the turn. Never a session's present folder or present role (a session may have moved or
   * been swapped). What cannot be recovered is `unverified`: an identity of its own that only a waiver resolves.
   */
  legacyContext(run, step, entry, c, def, type, idx) {
    const unverified = `${entry.ts}.${idx}`;
    const role = this.historicalRole(run, entry);
    if (type !== 'shell' && type !== 'git-clean') return role ? { role, inferred: 'history' } : { role: null, unverified };
    const detail = String(c.detail || '');
    const missing = detail.match(/^cwd missing: (.*)$/m);
    let cwd = missing ? missing[1] : ''; let from = missing ? 'detail' : null;
    // The entry is written when the round ended; its checks started at most the round's total time earlier.
    const ranFrom = entry.ts - (entry.checks || []).reduce((n, x) => n + (Number(x?.ms) || 0), 0);
    if (!cwd) {
      const tpl = def?.cwd || '';
      if (tpl) {
        // Each role the template names is filled with the launch folder of the session that held that role when this check ran.
        const refs = [...new Set([...tpl.matchAll(/roles\.([\w-]+)\.cwd/g)].map((x) => x[1]))];
        const roles = {}; let known = true;
        for (const r of refs) { const sid = this.sessionForRoleAt(run, r, ranFrom, entry.ts); const d = sid ? this.launchFolderOf(run, sid) : ''; if (!d) known = false; roles[r] = { cwd: d || undefined }; }
        const rendered = known ? render(tpl, { params: run.params, roles, run: { id: run.id }, flow: { id: run.flow.id } }).trim() : '';
        if (rendered && path.isAbsolute(rendered)) { cwd = rendered; from = refs.length ? 'launch' : 'template'; }
      } else {
        const sid = entry.sessionId || (role ? this.sessionForRoleAt(run, role, ranFrom, entry.ts) : null);
        const d = sid ? this.launchFolderOf(run, sid) : '';
        if (d) { cwd = d; from = 'launch'; }
      }
    }
    const command = type === 'shell' ? this.legacyCommand(run, def, detail) : '';
    if (!cwd || (type === 'shell' && !command)) return { cwd: cwd ? canonicalDir(cwd) : null, ...(type === 'shell' ? { command } : {}), unverified };
    return { cwd: canonicalDir(cwd), ...(type === 'shell' ? { command } : {}), inferred: from };
  }

  /**
   * The exact command a recorded shell result ran (its detail is `$ <command>\nexit <code>…`): the frozen definition
   * rendered with the run's parameters when the detail starts with exactly that; else a one-line command followed by
   * its exit line. A multi-line definition that does not match, or anything else, is not recoverable ('').
   */
  legacyCommand(run, def, detail) {
    const tpl = String(def?.command || '');
    const cand = render(tpl, { params: run.params, run: { id: run.id }, flow: { id: run.flow.id } }).trim();
    if (cand && detail.startsWith(`$ ${cand}\nexit `)) return cand;
    if (tpl.includes('\n')) return '';
    const m = detail.match(/^\$ ([^\n]*)\nexit -?\d+/);
    return m ? m[1].trim() : '';
  }

  /**
   * The session that held `role` for the whole of [from, to] (a check that ran then), from the run's binding record
   * (swaps included); null when that is not certain, e.g. the role changed hands while the check ran.
   */
  sessionForRoleAt(run, role, from, to = from) {
    const rows = this.hub.db?.runSessions?.(run.id);
    if (Array.isArray(rows) && rows.length) {
      const overlap = rows.filter((x) => x.role === role && x.boundAt <= to && (x.unboundAt == null || from < x.unboundAt));
      return overlap.length === 1 && overlap[0].boundAt <= from ? overlap[0].sessionId : null;
    }
    if ((run.history || []).some((h) => h.event === 'swapped')) return null; // no binding record and roles moved
    return run.bindings?.[role] || null;
  }

  /** Where the run launched a session (its worktree when it had one); '' for a session it did not launch. */
  launchFolderOf(run, sid) {
    const e = Object.entries(run.launch || {}).find(([, L]) => L.sessionId && L.sessionId === sid);
    if (!e) return '';
    const [role, L] = e;
    return L.cwd || run.workspace?.trees?.find((t) => t.roles?.includes(role))?.path || '';
  }

  /** The role a turn was recorded under: its `message` entry (same step and session), else who the step was entered for. */
  historicalRole(run, entry) {
    const h = run.history || [];
    const i = h.indexOf(entry);
    for (let k = (i < 0 ? h.length : i) - 1; k >= 0; k--) {
      const x = h[k];
      if (x.step !== entry.step) continue;
      if (x.event === 'message' && x.role && (!entry.sessionId || x.sessionId === entry.sessionId)) return x.role;
      if (x.event === 'entered' && x.role && (!entry.sessionId || x.sessionId === entry.sessionId)) return x.role;
    }
    return null;
  }

  /** A session's folder; for a launched role whose session is gone, the folder it was launched in. */
  cwdOfSession(run, sid) {
    if (!sid) return '';
    // A launched role's workspace is stable. Hooks can report shell directory changes,
    // Desktop mismatches pause the run separately; they never silently move its workspace.
    const L = Object.values(run.launch || {}).find((x) => x.sessionId === sid);
    return L?.cwd || this.hub.sessions[sid]?.cwd || '';
  }

  /** Canonical containment accepts shell cd inside the requested tree and symlink aliases. */
  workspaceStatus(run, sid) {
    const L = this.launchOf(run, sid), reported = this.hub.sessions[sid]?.cwd;
    if (!L?.assisted || !L.cwd || !reported) return null;
    const requestedDir = canonicalDir(L.cwd), reportedDir = canonicalDir(reported);
    return { runId: run.id, requested: L.cwd, reported,
      matches: requestedDir === reportedDir || reportedDir.startsWith(requestedDir.endsWith(path.sep) ? requestedDir : requestedDir + path.sep) };
  }

  workspaceMismatches(run) {
    return Object.entries(run.bindings || {}).flatMap(([role, sid]) => {
      const status = this.workspaceStatus(run, sid);
      return status?.matches === false ? [{ role, sessionId: sid, ...status }] : [];
    });
  }

  workspaceMismatchText(mismatches) {
    return `Desktop workspace mismatch: ${mismatches.map((m) => `${m.role} requested ${m.requested}, app reports ${m.reported}`).join('; ')}. Open the requested folder and send a prompt there, then continue.`;
  }

  pauseWorkspace(run, step, extra = {}) {
    const mismatches = this.workspaceMismatches(run);
    run.status = 'paused'; run.expecting = null; run.step = step.id;
    // Resume from the run's retained message/checks rather than duplicating large payloads in every gate event.
    const resume = { fromSession: extra.fromSession || null, fromStep: extra.fromStep || null,
      workspaceRole: extra.workspaceRole || null, repeatWorkspaceVisit: !!extra.repeatWorkspaceVisit };
    run.gate = { kind: 'workspace', step: step.id, since: Date.now(), mismatches, extra: resume };
    this.bump(run);
    const note = this.workspaceMismatchText(mismatches);
    this.history(run, { step: step.id, event: 'paused', kind: 'workspace', note });
    this.hub.alert({ level: 'warn', runId: run.id, title: `Run ${run.id} needs its desktop workspace corrected`, detail: note, key: `workspace-gate:${run.id}:${run.gate.since}` });
    this.touch(run); return run;
  }

  /**
   * Record one round of check results: an immutable `checks` history entry, the current state, and
   * the alerts (one per failed attempt; resolved, never deleted, when that failure is resolved).
   */
  recordChecks(run, step, checks, { sessionId = null, retry = false, note } = {}) {
    if (!checks.length) return [];
    const entry = { ts: Date.now(), step: step.id, sessionId, event: 'checks', checks, ...(retry ? { retry: true, note: note || 'manual retry' } : {}) };
    run.history.push(entry);
    if (run.history.length > 500) run.history.splice(0, run.history.length - 500);
    const changes = applyChecks(this.checkState(run), entry, { retry });
    for (const ch of changes) {
      if (ch.type === 'opened') {
        const c = checks.find((x) => x.attempt === ch.failure.attempt) || {};
        this.hub.alert({ level: 'warn', runId: run.id, sessionId, title: `Check "${ch.item.label}" failed in run ${run.id}`, detail: (c.detail || '').split('\n').slice(0, 3).join(' '), key: `check:${run.id}:${ch.failure.attempt}`, check: { key: ch.item.key, checkId: ch.item.id, attempt: ch.failure.attempt, step: step.id } });
      } else if (ch.type === 'resolved') this.resolveCheckAlerts(run, ch.item, ch.failure, ch.resolution);
    }
    return changes;
  }

  /** Mark the alert(s) of one failed attempt resolved (an alert from before attempt ids matches its run, step and check). */
  resolveCheckAlerts(run, item, failure, resolution) {
    const legacy = `check:${run.id}:${failure.step}:${item.id}:`;
    const open = openFailures(this.checkState(run));
    return this.hub.resolveAlerts?.((a) => a.runId === run.id && (a.check ? a.check.attempt === failure.attempt
      : typeof a.key === 'string' && a.key.startsWith(legacy) && !open.some((f) => f.id === item.id && f.step === failure.step)), { ...resolution, checkId: item.id, failedAttempt: failure.attempt }) || 0;
  }

  /** Startup and legacy runs: build missing check states, then resolve check alerts whose failure is no longer open. */
  reconcileChecks() {
    let inferred = 0;
    for (const run of Object.values(this.runs)) {
      if (!run.checkState?.items) inferred += 1;
      const state = this.checkState(run);
      for (const item of Object.values(state.items)) for (const f of item.closed) this.resolveCheckAlerts(run, item, f, f.resolution);
    }
    if (inferred) this.hub.save(); // the inferred states are kept with their runs from now on
  }

  /** `contexts`: checkId -> { cwd, command } to run a shell / git-clean check exactly where an earlier attempt ran (a retry). */
  /** `basis`: when the message the message checks read was written (a retry re-reads an older one); command checks use their start. */
  async runChecks(run, step, message, session, { retry = false, only = null, role = null, contexts = {}, basis = null } = {}) {
    const results = [];
    const state = this.checkState(run);
    const who = role || this.roleOf(run, session?.id) || this.resolveRole(run, step, { fromSession: session?.id });
    for (const id of step.checks || []) {
      if (only && !only.includes(id)) continue;
      const def = run.flow.checks?.[id];
      const t0 = Date.now();
      const seq = ++state.seq; // taken when the attempt starts: a slower older attempt never overrides a newer one
      const command = def?.type === 'shell' || def?.type === 'git-clean';
      // verifies: a command check runs in a working tree as it is now (`workspace`); a message check judges the recorded turn (`message`).
      const res = { id, label: def?.label || id, type: def?.type, pass: null, skipped: false, detail: '', ms: 0, attempt: `a${seq}`, seq, basis: command ? t0 : (basis || t0), round: run.visits[step.id] || 0, context: { role: who }, ...(def ? { verifies: command ? 'workspace' : 'message' } : {}) };
      const keyed = () => { res.key = checkKey(id, res.type, res.context); };
      if (!def) { res.skipped = true; res.detail = 'unknown check'; keyed(); results.push(res); continue; }
      const ctx = this.ctxFor(run, step, { message });
      try {
        if (def.type === 'shell') {
          const cmd = contexts[id]?.command || render(def.command, ctx).trim();
          const cwd = contexts[id]?.cwd || render(def.cwd || '', ctx) || this.cwdOfSession(run, session?.id) || session?.cwd;
          res.context = { cwd: canonicalDir(cwd), command: cmd }; keyed();
          const mismatches = this.workspaceMismatches(run).filter((m) => m.sessionId === session?.id);
          if (mismatches.length) { res.skipped = true; res.workspaceMismatch = true; res.detail = this.workspaceMismatchText(mismatches); }
          else if (!cmd) { res.skipped = true; res.detail = def.skipIfEmpty ? 'no command configured' : 'empty command'; }
          else if (!cwd || !fs.existsSync(cwd)) { res.pass = false; res.detail = `cwd missing: ${cwd}`; }
          else {
            const before = workspaceProvenanceSync(cwd);
            const r = await runShell(cmd, cwd, (def.timeoutSec || 300) * 1000);
            res.pass = r.code === 0; res.detail = `$ ${cmd}\nexit ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${r.output.slice(-1500)}`;
            res.provenance = provenanceOf(before, workspaceProvenanceSync(cwd), { startedAt: t0, command: cmd, cwd: res.context.cwd });
          }
        } else if (def.type === 'regex') {
          keyed();
          res.pass = new RegExp(def.pattern, def.flags || '').test(message); res.detail = res.pass ? `matched /${def.pattern}/` : `no match for /${def.pattern}/`;
        } else if (def.type === 'llm') {
          keyed();
          try {
            const r = await this.brain.check(render(def.prompt, ctx));
            if (r.skipped || typeof r.pass !== 'boolean') { res.skipped = true; res.pass = null; res.detail = r.reason || 'no boolean verdict from the model'; }
            else { res.pass = r.pass; res.detail = r.reason || ''; }
          } catch (err) { res.skipped = true; res.pass = null; res.detail = `llm error: ${err.message}`; }
        } else if (def.type === 'schema') {
          keyed();
          const schema = SCHEMAS.get(def.schema);
          const ex = extractJson(message);
          if (!schema) { res.skipped = true; res.detail = `unknown schema ${def.schema}`; }
          else if (!ex) {
            if (def.strict === false) { res.skipped = true; res.lenient = true; res.detail = `no \`\`\`json block in the message (lenient: not required)`; }
            else { res.pass = false; res.detail = `no \`\`\`json block found. End the message with one fenced json block that follows ${def.schema}.`; }
          } else if (ex.error) {
            res.pass = false; res.detail = `${ex.error}. Resend the complete ${def.schema} block; it is the final fenced block that counts.`;
          } else {
            const errs = [...validateArtifact(schema, ex.value), ...consistency(schema.kind, ex.value)];
            if (errs.length) { res.pass = false; res.detail = `${def.schema}: ${errs.length} problem(s)\n${errs.map((e) => `${e.path}: ${e.message}`).join('\n')}`; }
            else { res.pass = true; if (!retry) this.storeArtifact(run, step, session, schema.kind, ex.value); res.detail = `${def.schema} ok${schema.kind === 'review' ? ` — ${ex.value.verdict}, ${(ex.value.items || []).length} item(s)` : schema.kind === 'plan' ? ` — ${(ex.value.steps || []).length} step(s)` : ''}`; }
          }
        } else if (def.type === 'git-clean') {
          const cwd = contexts[id]?.cwd || render(def.cwd || '', ctx) || this.cwdOfSession(run, session?.id) || session?.cwd;
          res.context = { cwd: canonicalDir(cwd) }; keyed();
          const mismatches = this.workspaceMismatches(run).filter((m) => m.sessionId === session?.id);
          if (mismatches.length) { res.skipped = true; res.workspaceMismatch = true; res.detail = this.workspaceMismatchText(mismatches); }
          else if (!cwd || !fs.existsSync(cwd)) { res.pass = false; res.detail = `cwd missing: ${cwd}`; }
          else {
            const before = workspaceProvenanceSync(cwd);
            const r = await runShell('git status --porcelain', cwd, 20_000);
            if (r.code !== 0) { res.skipped = true; res.pass = null; res.detail = `git status failed (exit ${r.code}): ${r.output.slice(0, 300)}`; }
            else { res.pass = r.output.trim() === ''; res.detail = r.output.trim() ? `uncommitted:\n${r.output.slice(0, 800)}` : 'clean'; }
            res.provenance = provenanceOf(before, workspaceProvenanceSync(cwd), { startedAt: t0, command: 'git status --porcelain', cwd: res.context.cwd });
          }
        } else { keyed(); res.skipped = true; res.detail = `unsupported type ${def.type}`; }
      } catch (err) { if (!res.key) keyed(); res.pass = false; res.detail = err.message; }
      res.ms = Date.now() - t0;
      results.push(res);
    }
    return results;
  }

  async route(run, step, text, checks, speaker) {
    const r = step.route || {};
    const ctx = this.ctxFor(run, step, { message: text });
    const visits = run.visits[step.id] || 0;
    const maxVisits = Number(render(String(step.maxVisits ?? ''), ctx)) || 0;
    // An artifact was present but invalid: the format must be repaired first; a verdict regex or the LLM must not approve over it.
    const schemaFailed = checks.some((c) => c.type === 'schema' && c.pass === false);
    let d = null;
    if (r.bySpeaker) { const role = this.roleOf(run, speaker.id); if (role && r.bySpeaker[role]) d = { to: r.bySpeaker[role], by: 'speaker', reason: `${role} spoke` }; }
    if (!d && r.field && run.lastArtifact && run.lastArtifact.step === step.id) {
      const v = lookup(run.lastArtifact.value, r.field.path);
      const to = v !== undefined && v !== null ? r.field.map[String(v)] : undefined;
      if (to) d = { to, by: 'field', reason: `${r.field.path} = ${JSON.stringify(v)}` };
    }
    if (!d && !schemaFailed && Array.isArray(r.verdict)) {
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
    if (!d && !schemaFailed && r.llm && this.brain?.enabled) {
      try {
        const res = await this.brain.route(r.llm.question || 'Which step should run next?', r.llm.options, `Message:\n${text}\n\nChecks:\n${formatChecks(checks) || 'none'}`);
        if (res) d = { to: res.next, by: 'llm', reason: res.reason };
      } catch (err) { this.hub.log(`run ${run.id}: llm route failed: ${err.message}`); }
    }
    if (!d) { const to = r.default || step.next; if (to) d = { to, by: 'default' }; }
    if (!d) return null;
    const target = this.stepOf(run, d.to);
    // A repair step spends the budget of the step it repairs: a corrected rejection must not start a cycle the original step could no longer start.
    const budget = step.budgetOf ? this.stepOf(run, step.budgetOf) : null;
    if (budget && target && !target.terminal && !(Array.isArray(budget.progress) && budget.progress.includes(target.id)) && !(Array.isArray(step.progress) && step.progress.includes(target.id) && target.id === budget.id)) {
      const bv = run.visits[budget.id] || 0; const bmax = Number(render(String(budget.maxVisits ?? ''), ctx)) || 0;
      if (bmax && bv >= bmax) d = { to: budget.onExhausted || 'exhausted', by: 'exhausted', reason: `"${budget.id}" visited ${bv}× (max ${bmax}); corrected ${d.to} not started` };
    }
    if (d.by !== 'exhausted' && maxVisits && visits >= maxVisits && target && !target.terminal && !(Array.isArray(step.progress) && step.progress.includes(target.id))) {
      const to = step.onExhausted || 'exhausted';
      d = { to, by: 'exhausted', reason: `"${step.id}" visited ${visits}× (max ${maxVisits})` };
      if (!this.stepOf(run, to)) { this.fail(run, d.reason); return null; }
    }
    return d;
  }

  stop(id, reason = 'stopped by user') {
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (run.status !== 'running' && run.status !== 'starting' && run.status !== 'paused') return run;
    const wasStarting = run.status === 'starting';
    this.endCheckGate(run, 'stopped');
    run.gate = null;
    if (wasStarting) { clearTimeout(this.launchTimers.get(run.id)); this.launchTimers.delete(run.id); }
    run.status = 'stopped'; run.outcome = 'stopped'; run.endedAt = Date.now(); run.expecting = null;
    this.bump(run);
    this.history(run, { event: 'stopped', note: reason });
    this.hub.log(`run ${run.id}: ${reason}`);
    // Stopped before it ever started: nothing the launched sessions did belongs to a user; do not leave them running unbound.
    if (wasStarting) this.killLaunched(run, `run stopped while starting (${reason})`);
    return this.finish(run);
  }

  async advance(id, stepId) {
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (run.status !== 'running' && run.status !== 'paused') throw Object.assign(new Error('run is not running'), { status: 409 });
    const step = this.stepOf(run, stepId); if (!step) throw Object.assign(new Error('unknown step'), { status: 400 });
    this.notRetrying(run);
    // A successful end is never forced while a check round may still fail: nothing is released, the run is unchanged.
    if (step.terminal && !UNSUCCESSFUL.has(step.outcome || 'done') && this.checksPending(run)) throw conflict('checks of this run are still running; advance to a successful end once their result is in');
    // A blocked successful end is decided before anything is released: every hold and binding stays while the run waits.
    if (this.endBlocked(run, step)) {
      if (run.status === 'paused' && run.gate?.kind === 'checks') { run.gate.to = step.id; this.touch(run); return run; }
      const extra = { message: run.lastMessage || '', checksText: formatChecks(run.lastChecks || []), fromSession: run.expecting?.sessionId || null, fromStep: run.step };
      run.gate = null;
      this.history(run, { step: run.step, event: 'routed', route: { to: stepId, by: 'manual', reason: 'advanced by user' } });
      return this.checkGate(run, step, extra);
    }
    if (run.status === 'paused') { this.endCheckGate(run, 'advanced'); run.gate = null; run.status = 'running'; }
    const target = run.bindings[this.resolveRole(run, step, { fromSession: run.expecting?.sessionId })];
    for (const sid of Object.values(run.bindings)) if (sid !== target) this.hub.releaseHold(sid, null);
    this.bump(run);
    this.history(run, { step: run.step, event: 'routed', route: { to: stepId, by: 'manual', reason: 'advanced by user' } });
    await this.enter(run, stepId, { message: run.lastMessage || '', checksText: formatChecks(run.lastChecks || []), fromSession: run.expecting?.sessionId || null, fromStep: run.step });
    return run;
  }

  swap(id, a, b) {
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (!Object.hasOwn(run.bindings, a) || !Object.hasOwn(run.bindings, b)) throw Object.assign(new Error('unknown role'), { status: 400 });
    if (run.status !== 'running') throw Object.assign(new Error(`run is ${run.status}`), { status: 409 });
    [run.bindings[a], run.bindings[b]] = [run.bindings[b], run.bindings[a]];
    const at = Date.now();
    for (const role of [a, b]) { this.hub.db?.unbindRole(run.id, role, at); this.hub.db?.bind(run.id, role, run.bindings[role], { at, launched: !!this.launchOf(run, run.bindings[role]) }); }
    this.bump(run);
    if (run.expecting) { const step = this.stepOf(run, run.expecting.stepId); const role = this.roleOf(run, run.expecting.sessionId) === a ? b : this.roleOf(run, run.expecting.sessionId) === b ? a : step.role; run.expecting = { stepId: step.id, sessionId: run.bindings[role] || run.expecting.sessionId, listen: (step.listen || [role]).map((r) => run.bindings[r]).filter(Boolean), since: run.expecting.since || Date.now() }; }
    this.history(run, { event: 'swapped', note: `${a} ⇄ ${b}` });
    this.touch(run);
    return run;
  }

  async message(id, role, text) {
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    const sid = run.bindings[role]; if (!sid) throw Object.assign(new Error('unknown role'), { status: 400 });
    const transport = await this.hub.deliver(sid, { kind: 'hub', text, meta: { runId: run.id, type: 'manual' } });
    this.history(run, { event: 'manual-message', role, sessionId: sid, transport, message: text.slice(0, 2000) });
    this.touch(run);
    return { transport };
  }

  /** Gate decisions and manual routing wait for a running retry: its result may change what they are allowed to do. */
  notRetrying(run) { if (this.retrying.has(run.id)) throw conflict('checks of this run are being retried; try again when they finish'); }
  /** A check round (a turn's or a retry) is running or queued: its result is not known yet. */
  checksPending(run) { return this.checkLocks.has(run.id) || this.retrying.has(run.id) || this.routing.has(run.id); }

  /**
   * Re-run the checks of one step (`step`, default: the current step of an active run), or one of
   * them (`checkId`), against that step's last message and context. Works on finished runs. Records
   * a new attempt only: the run is never routed, reopened or resumed and no session is prompted.
   */
  async retryChecks(id, { step: stepId = null, checkId = null } = {}) {
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (this.retrying.has(run.id)) throw conflict('checks of this run are already being retried');
    if (this.ending.has(run.id)) throw conflict('the run is ending right now; retry once it has ended');
    // It queues behind a turn's check round (never behind its routing); a successful end that is being entered
    // meanwhile waits for it (enter → afterRetry), so a retry asked for before the run ended always counts.
    const p = this.withCheckLock(run.id, () => this.retryLocked(run, { stepId, checkId }));
    this.retrying.set(run.id, p);
    try { return await p; } finally { if (this.retrying.get(run.id) === p) this.retrying.delete(run.id); }
  }

  /** Wait for the check retry in progress, if any (its result may hold back a successful end). */
  async afterRetry(run) {
    const p = this.retrying.get(run.id);
    if (!p) return;
    this.hub.log(`run ${run.id}: the end waits for the check retry in progress`);
    await p.catch(() => {});
  }

  async retryLocked(run, { stepId, checkId }) {
    if (this.runs[run.id] !== run) throw Object.assign(new Error('unknown run'), { status: 404 });
    const mismatches = this.workspaceMismatches(run);
    if (mismatches.length) throw conflict(this.workspaceMismatchText(mismatches));
    const active = run.status === 'running' || run.status === 'paused';
    const sid = stepId ?? (active ? run.step : null);
    if (!sid) throw badRequest('step required: name the step whose checks to retry');
    const step = this.stepOf(run, String(sid)); if (!step) throw badRequest(`unknown step ${sid}`);
    const ids = (step.checks || []).filter((c) => !checkId || c === checkId);
    if (!ids.length) throw badRequest(checkId ? `step ${step.id} has no check ${checkId}` : `step ${step.id} has no checks`);
    // The selected step's own turn: its message and the session that wrote it (not the run's latest message).
    const src = run.stepMessages?.[step.id] || [...run.history].reverse().find((h) => h.event === 'message' && h.step === step.id) || null;
    const needsMessage = ids.some((c) => !['shell', 'git-clean'].includes(run.flow.checks?.[c]?.type));
    if (needsMessage && !src) throw conflict(`the message of step ${step.id} is no longer recorded; its message checks cannot be re-run`);
    // Message checks are re-run only on the whole turn: a clipped copy is different evidence (e.g. a block past the clip).
    const clipped = src && (src.chars != null ? String(src.message || '').length < src.chars : String(src.message || '').length >= HISTORY_MESSAGE_MAX);
    if (needsMessage && clipped) throw conflict(`only a clipped copy of the message of step ${step.id} is recorded; its message checks cannot be re-run on it`);
    const fromSid = src?.sessionId || run.bindings[this.resolveRole(run, step, {})] || null;
    const role = src?.role || this.roleOf(run, fromSid) || this.resolveRole(run, step, {});
    const session = { id: fromSid, cwd: src?.cwd || this.cwdOfSession(run, fromSid) };
    // A command check with an unresolved failure from this step is re-run exactly where that attempt ran (directory and command),
    // so its pass resolves it even when the session has moved since; otherwise the step's context is rendered again.
    const open = openFailures(this.checkState(run));
    const contexts = {};
    const ctx = this.ctxFor(run, step, { message: src?.message || '' });
    for (const c of ids) {
      const def = run.flow.checks?.[c];
      if (def?.type !== 'shell' && def?.type !== 'git-clean') continue;
      const prior = open.filter((f) => f.id === c && f.step === step.id && f.context?.cwd).at(-1);
      if (prior) contexts[c] = def.type === 'shell' ? { cwd: prior.context.cwd, command: prior.context.command } : { cwd: prior.context.cwd };
      const cwd = contexts[c]?.cwd || render(def.cwd || '', ctx) || session.cwd;
      // Fail before running anything when a command has nowhere to run.
      if (!cwd || !fs.existsSync(cwd)) throw conflict(`check ${c} has no working directory to run in (${cwd || 'its session and launch folder are unknown'})`);
    }
    const gen = this.genOf(run); const wasStep = run.step; const wasStatus = run.status;
    const checks = await this.runChecks(run, step, src?.message || '', session, { retry: true, only: ids, role, contexts, basis: src?.ts || null });
    if (this.runs[run.id] !== run) { this.hub.log(`run ${run.id}: deleted while its checks were retried; result dropped`); return { checks, dropped: true }; }
    const changes = this.recordChecks(run, step, checks, { sessionId: fromSid, retry: true, note: `manual retry of ${step.id}${checkId ? ` / ${checkId}` : ''}` });
    const effects = checks.map((c) => ({ id: c.id, attempt: c.attempt, ...effectOf(this.checkState(run), changes, c, step.id) }));
    // Only a retry of the current step of an unchanged active run refreshes what {{checks}} of the next step will say.
    if (active && this.genOf(run) === gen && run.step === wasStep && run.status === wasStatus && step.id === run.step && run.status === 'running') run.lastChecks = checks;
    this.hub.log(`run ${run.id}: re-ran ${checks.length} check(s) of "${step.id}"`);
    this.touch(run);
    return { checks, effects, open: openFailures(this.checkState(run)) };
  }

  /** Accept one failed attempt with a reason. Later failures of the same check are not covered. */
  waiveCheck(id, { attempt, reason } = {}) {
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    const why = String(reason ?? '').trim();
    if (typeof attempt !== 'string' || !attempt) throw badRequest('attempt required: the id of the failed check attempt to waive');
    if (!why) throw badRequest('reason required: say why this failure is accepted');
    this.notRetrying(run);
    const ch = waiveCheck(this.checkState(run), attempt, why.slice(0, 2000));
    if (!ch) throw conflict(`attempt ${attempt} is not an unresolved failure of run ${run.id}`);
    this.history(run, { step: ch.failure.step, event: 'check-waived', checkId: ch.item.id, attempt, note: ch.resolution.reason });
    this.resolveCheckAlerts(run, ch.item, ch.failure, ch.resolution);
    this.hub.log(`run ${run.id}: failed check ${ch.item.id} (${attempt}) waived: ${why.split('\n')[0].slice(0, 200)}`);
    this.touch(run);
    return { waived: ch.failure, open: openFailures(this.checkState(run)) };
  }
}
