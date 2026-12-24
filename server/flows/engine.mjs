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
import { detectTestCommand, planWorkspace, createPlannedWorktrees, inspectTreeSync, retainedTrees, canonicalPath, headOf } from '../integrations/git.mjs';
import { normalizeLaunch, launchCommand, readyPrompt, startProcess, newLaunchId, newUuid, killGroup, alive, commandOf, logTail, desktopLink, launchToken } from '../transport/launch.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_DIR = path.join(__dirname, '..', '..', 'flows');
import { loadSchemas, loadBlueprints, validate as validateArtifact, extractJson, consistency, renderArtifact } from './schema.mjs';
import { emptyCheckState, checkKey, applyChecks, waiveCheck, openFailures, effectOf, attemptIdOf } from './checks.mjs';
import { initialTitle } from '../brain/run-titles.mjs';
import { summaryOf } from './artifacts.mjs';
import { planGitHandoff, validateGitHandoff, parseGitHandoff, existingGitHandoff, gitInstructions } from './git-handoff.mjs';
import { enrollmentText } from '../core/identity.mjs';
import { cliResumable } from '../core/reach.mjs';
import { Comparisons, expandComparison, MODES as COMPARISON_MODES } from './comparisons.mjs';
import { Collaborations, expandCollaboration, collaborationPlanErrors } from './collaborations.mjs';
import { Specialists, specialistErrors } from './specialists.mjs';
import { connectOutcome, connectReason } from '../core/turn-outcome.mjs';

const CHECK_TYPES = ['shell', 'regex', 'llm', 'git-clean', 'schema'];
/** Terminal outcomes that are not a success: only the others are held back by an unresolved failed check. */
const UNSUCCESSFUL = new Set(['failed', 'changes-requested', 'stopped']);
const STEP_MESSAGE_MAX = 1_000_000; // characters of a turn kept for retries of its message checks
const HISTORY_MESSAGE_MAX = 20_000; // a history `message` entry is clipped to this
const conflict = (msg) => Object.assign(new Error(msg), { status: 409 });
const badRequest = (msg) => Object.assign(new Error(msg), { status: 400 });
/** An API error with a machine-readable `code` (and more) in its body: `{ error, code, ... }`. */
const apiError = (status, code, msg, body = {}) => Object.assign(new Error(msg), { status, code, body: { code, ...body } });
const newExecutionId = () => `x${crypto.randomBytes(5).toString('hex')}`;

/**
 * The identity of a working directory: its real path, resolving the nearest existing ancestor of a
 * path that does not exist (yet), so a missing descendant of a symlinked folder (/var → /private/var)
 * still compares as inside it.
 */
function canonicalDir(p) { return p ? canonicalPath(p, { native: true }) : ''; }
export const SCHEMAS = loadSchemas();
export const BLUEPRINTS = loadBlueprints();
/** The format guides of an MCP run: publish through the tools instead of a fenced block (`<name>.mcp.md`, falling back to the message variant). */
const MCP_BLUEPRINTS = Object.fromEntries(Object.entries(BLUEPRINTS).filter(([k]) => !k.endsWith('.mcp')).map(([k, v]) => [k, BLUEPRINTS[`${k}.mcp`] || v]));

// ---------------------------------------------------------------- templating
function lookup(ctx, p) { return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ctx); }
function truthy(v) { return !(v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && !v.length)); }
/** Number params: `min` and `max` bound the value when a run starts, not only in the form. A loop bound of 0 would mean no bound at all. */
function outOfBounds(n, def) { return (def.min !== undefined && n < def.min) || (def.max !== undefined && n > def.max); }
function boundsText(def) { return def.min !== undefined && def.max !== undefined ? `between ${def.min} and ${def.max}` : def.min !== undefined ? `at least ${def.min}` : `at most ${def.max}`; }
function resolve(ctx, expr) { for (const alt of expr.split('|')) { const v = lookup(ctx, alt.trim()); if (truthy(v)) return v; } return undefined; }
/** Plain verdicts belong on the first or last nonempty line; both format checks and routes use these boundaries. */
function matchesVerdict(pattern, flags, message, artifact = null) {
  const lines = String(message || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const candidates = artifact?.verdict ? [{ approve: 'APPROVED', changes_requested: 'CHANGES REQUESTED', blocked: 'BLOCKED' }[artifact.verdict] || String(artifact.verdict)] : [lines[0] || '', lines.at(-1) || ''];
  return candidates.some(text => new RegExp(pattern, flags || '').test(text));
}
const INNERMOST_IF = /\{\{#if ([\w.|]+)\}\}((?:(?!\{\{#if [\w.|]+\}\}|\{\{\/if\}\})[\s\S])*)\{\{\/if\}\}/g;
/** `{{a.b}}`, `{{a|b}}` (first non-empty), `{{#if a.b}}…{{/if}}`, which may nest */
export function render(tpl, ctx) {
  if (typeof tpl !== 'string') return tpl == null ? '' : String(tpl);
  // Conditionals resolve innermost first and before any value is filled in, so template syntax inside a value stays text.
  let text = tpl; let before;
  do { before = text; text = text.replace(INNERMOST_IF, (_, expr, body) => (truthy(resolve(ctx, expr)) ? body : '')); } while (text !== before);
  return text.replace(/\{\{([\w.|]+)\}\}/g, (_, expr) => { const v = resolve(ctx, expr); return v == null ? '' : String(v); });
}

function runShell(cmd, cwd, timeoutMs = 300_000, signal = null) {
  return new Promise((resolve) => {
    let output = ''; let timedOut = false; let cancelled = false; let done = false;
    const env = { ...process.env, CI: '1' }; delete env.AGENTHUB_TOKEN; delete env.AGENT_HUB_TOKEN;
    let child;
    try { child = spawn('/bin/sh', ['-c', cmd], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); }
    catch (err) { return resolve({ code: -1, output: err.message, timedOut: false }); }
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener('abort', cancel); try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* */ } resolve({ code, output, timedOut, cancelled }); };
    const killTree = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
    const cancel = () => { cancelled = true; killTree(); output += '\nCheck cancelled'; finish(-1); };
    const take = (c) => { output += c.toString(); if (output.length > 64_000) output = output.slice(-64_000); };
    child.stdout.on('data', take); child.stderr.on('data', take);
    const timer = setTimeout(() => { timedOut = true; killTree(); finish(-1); }, timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    child.on('exit', (code, signal) => { if (!timedOut) killTree(); finish(code ?? (signal ? -1 : 0)); }); // exit, not close: grandchildren may keep pipes open
    child.on('error', (err) => { output += err.message; finish(-1); });
  });
}

export function formatChecks(checks) {
  if (!checks?.length) return '';
  return checks.map((c) => {
    const verdict = c.cancelled ? 'CANCELLED' : c.interrupted ? 'UNKNOWN' : c.waived ? 'WAIVED' : c.skipped ? 'SKIPPED' : c.pass ? 'PASS' : 'FAIL';
    if (c.pass || c.skipped) return `- ${c.label}: ${verdict}${c.ms ? ` (${(c.ms / 1000).toFixed(1)}s)` : ''}${c.skipped && c.detail ? ` — ${c.detail.split('\n')[0].slice(0, 200)}` : ''}`;
    let detail = c.detail || '';
    const header = [];
    if (c.type === 'shell' && c.context?.command) {
      if (c.context.cwd) header.push(`cwd: ${c.context.cwd}`);
      const command = `$ ${c.context.command}`;
      header.push(command);
      if (detail.startsWith(`${command}\n`)) detail = detail.slice(command.length + 1);
      const exit = detail.match(/^exit -?\d+[^\n]*(?:\n|$)/);
      if (exit) { header.push(exit[0].trimEnd()); detail = detail.slice(exit[0].length); }
    }
    const lines = detail.split('\n').filter((l) => l.trim());
    const tail = lines.slice(-20).join('\n').slice(-1500);
    return `- ${c.label}: ${verdict}${c.ms ? ` (${(c.ms / 1000).toFixed(1)}s)` : ''}\n${[...header, tail].filter(Boolean).join('\n').split('\n').map((l) => `    ${l}`).join('\n')}`;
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
  if (flow.comparison) {
    const mode = flow.comparison.mode;
    if (!COMPARISON_MODES.includes(mode) || !flow.roles?.coordinator) errors.push('comparison needs a coordinator and research, implementation or discussion mode');
    // A discussion ends in whatever its coordinator writes (a plan, say): it has no choice to make.
    for (const id of ['brief', 'workers', 'done', ...(mode === 'discussion' ? [] : ['compare', 'choice'])]) if (!flow.steps?.some(s => s.id === id)) errors.push(`comparison needs the ${id} step`);
    const workers = flow.steps?.find(s => s.id === 'workers');
    if (workers && !(workers.parallel && (workers.next || workers.route?.default))) errors.push('the workers step needs parallel: true and a next step or route.default');
  }
  if (flow.collaboration) {
    if (flow.comparison || !['coordinator', 'board'].includes(flow.collaboration.mode) || !flow.roles?.planner || (flow.collaboration.mode === 'coordinator' && !flow.roles?.coordinator)) errors.push('collaboration needs a planner and coordinator or board mode');
    for (const id of ['plan', 'workers', 'verify', 'done']) if (!flow.steps?.some(s => s.id === id)) errors.push(`collaboration needs the ${id} step`);
  }
  if (!flow.comparison && flow.steps?.some(s => s.userChoice)) errors.push('userChoice steps need a comparison flow');
  errors.push(...specialistErrors(flow));
  if (!flow.comparison && !flow.collaboration && !flow.specialists && flow.steps?.some(s => s.parallel)) errors.push('parallel steps need a comparison, collaboration or specialists flow');
  if (flow.git && (!flow.roles?.[flow.git.role] || !['implementation','review'].includes(flow.git.mode))) errors.push('git needs a role and implementation or review mode');
  if (!flow.roles || typeof flow.roles !== 'object' || !Object.keys(flow.roles).length) errors.push('roles required');
  if (!Array.isArray(flow.steps) || !flow.steps.length) errors.push('steps required');
  const ids = new Set();
  for (const s of flow.steps || []) {
    if (!s.id) errors.push('every step needs an id');
    if (ids.has(s.id)) errors.push(`duplicate step id ${s.id}`); ids.add(s.id);
    if (!s.human && !flow.roles?.[s.role] && s.role !== '$partner' && s.role !== '$speaker') errors.push(`step ${s.id}: unknown role ${s.role}`);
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
    if (r.checksFirst !== undefined && typeof r.checksFirst !== 'boolean') errors.push(`step ${s.id}: route.checksFirst must be a boolean`);
    if (r.bySpeaker !== undefined && (typeof r.bySpeaker !== 'object' || Array.isArray(r.bySpeaker))) errors.push(`step ${s.id}: route.bySpeaker must be an object`);
    if (r.llm !== undefined && (typeof r.llm !== 'object' || typeof r.llm.options !== 'object')) errors.push(`step ${s.id}: route.llm needs an options object`);
    if (r.field !== undefined && (typeof r.field !== 'object' || typeof r.field.path !== 'string' || !r.field.map || typeof r.field.map !== 'object')) errors.push(`step ${s.id}: route.field needs { path, map }`);
    if (s.listen !== undefined && !Array.isArray(s.listen)) errors.push(`step ${s.id}: listen must be an array of roles`);
    if (s.gate !== undefined && s.gate !== true && (typeof s.gate !== 'object' || typeof s.gate.param !== 'string' || (s.gate.values !== undefined && !Array.isArray(s.gate.values)))) errors.push(`step ${s.id}: gate must be true or { param, values? }`);
    if (s.git !== undefined && !['commit', 'review', 'prepare'].includes(s.git)) errors.push(`step ${s.id}: git must be commit, review or prepare`);
    if (s.git && !flow.git) errors.push(`step ${s.id}: git requires the flow.git capability`);
    if (s.gate?.step && !ids.has(s.gate.step)) errors.push(`step ${s.id}: unknown human stage ${s.gate.step}`);
    if (s.retry && (!s.retry || typeof s.retry !== 'object' || Object.entries(s.retry).some(([k,v]) => !['tests','format','handoff','findings'].includes(k) || !v || typeof v.prompt !== 'string'))) errors.push(`step ${s.id}: invalid retry policy`);
    for (const [reason, policy] of Object.entries(s.retry || {})) {
      if (policy?.max !== undefined && (!Number.isSafeInteger(policy.max) || policy.max < 0)) errors.push(`step ${s.id}: ${reason} retry max must be a non-negative integer`);
      if (reason !== 'findings' && !ids.has(s.onExhausted || 'exhausted')) errors.push(`step ${s.id}: ${reason} retry needs an exhaustion target`);
    }
    if (s.checks !== undefined && !Array.isArray(s.checks)) errors.push(`step ${s.id}: checks must be an array of check ids`);
    if (s.progress !== undefined && !Array.isArray(s.progress)) errors.push(`step ${s.id}: progress must be an array of step ids`);
    if (s.budgetOf !== undefined && (typeof s.budgetOf !== 'string' || !ids.has(s.budgetOf))) errors.push(`step ${s.id}: budgetOf must name a step`);
    const targets = [s.next, s.onExhausted, r.default, r.checks?.all_pass, r.checks?.any_fail, ...(Array.isArray(s.progress) ? s.progress : []), ...(Array.isArray(r.verdict) ? r.verdict : []).map((v) => v.to), ...Object.values(r.bySpeaker && typeof r.bySpeaker === 'object' ? r.bySpeaker : {}), ...Object.keys(r.llm?.options && typeof r.llm.options === 'object' ? r.llm.options : {}), ...Object.values(r.field?.map && typeof r.field.map === 'object' ? r.field.map : {})].filter(Boolean);
    for (const t of targets) if (!ids.has(t)) errors.push(`step ${s.id}: route target ${t} does not exist`);
    if (!s.human && !s.terminal && !targets.length) errors.push(`step ${s.id}: no next/route and not terminal`);
  }
  for (const [k, def] of Object.entries(flow.params || {})) {
    if (def?.type === 'select' && !(Array.isArray(def.options) && def.options.length && def.options.every((o) => typeof o === 'string' || (o && typeof o.value === 'string')))) errors.push(`param ${k}: a select needs an options array of strings or { value, label }`);
    if (def?.type === 'number') {
      for (const b of ['min', 'max']) if (def[b] !== undefined && !Number.isFinite(def[b])) errors.push(`param ${k}: ${b} must be a number`);
      if (Number.isFinite(def.min) && Number.isFinite(def.max) && def.min > def.max) errors.push(`param ${k}: min must not exceed max`);
      // A run started with the field empty uses the default, so the default must pass the same bounds.
      if (def.default !== undefined && def.default !== '' && Number.isFinite(Number(def.default)) && outOfBounds(Number(def.default), def)) errors.push(`param ${k}: the default ${def.default} is outside min/max`);
    }
  }
  for (const [id, c] of Object.entries(flow.checks || {})) {
    if (!c || !CHECK_TYPES.includes(c.type)) { errors.push(`check ${id}: type must be one of ${CHECK_TYPES.join(', ')}`); continue; }
    if (c.type === 'regex') { try { new RegExp(String(c.pattern), c.flags || ''); } catch (e) { errors.push(`check ${id}: bad regex: ${e.message}`); } }
    if (c.type === 'schema' && !SCHEMAS.has(c.schema)) errors.push(`check ${id}: unknown schema "${c.schema}" (known: ${[...SCHEMAS.keys()].join(', ')})`);
    if (c.fallbackPattern !== undefined) {
      if (c.type !== 'schema' || typeof c.fallbackPattern !== 'string') errors.push(`check ${id}: fallbackPattern must be a schema-check regex string`);
      else try { new RegExp(c.fallbackPattern, 'im'); } catch (e) { errors.push(`check ${id}: bad fallbackPattern: ${e.message}`); }
    }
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
    this.resuming = new Set(); // sessions of launched roles whose resumed process is being started
    this.checkControllers = new Map();
    this.retrying = new Map(); // runId -> promise of the check retry in progress (one per run)
    this.ending = new Set();     // runs entering a successful end right now (decided; its final prompt being delivered)
    this.checkLocks = new Map(); // runId -> tail of its check rounds: a run's rounds (turns and retries) run one at a time
    this.executions = new Map(); // runId -> the live copy of the run's current step execution (its step_executions row)
    this.comparisons = new Comparisons(this);
    this.collaborations = new Collaborations(this);
    this.specialists = new Specialists(this);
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
    if (!f) throw apiError(404, 'unknown_flow', 'unknown flow');
    if (f.builtin) throw apiError(409, 'builtin_flow', 'built-in flows cannot be deleted (save a copy under another id instead)');
    fs.rmSync(path.join(this.userDir, `${id}.json`), { force: true });
    this.loadFlows();
  }

  run(id) { return typeof id === 'string' && Object.hasOwn(this.runs, id) ? this.runs[id] : undefined; }

  /** The active (starting or running) run a session is bound to. */
  /** The run that owns a session: starting, running or paused at a gate (a pause never releases its bindings). */
  runOf(sessionId) { return Object.values(this.runs).sort((a, b) => Number(!!b.parentRunId) - Number(!!a.parentRunId)).find((r) => (r.status === 'running' || r.status === 'starting' || r.status === 'paused') && Object.values(r.bindings).includes(sessionId)) || null; }
  roleOf(run, sessionId) { return Object.entries(run.bindings).find(([, sid]) => sid === sessionId)?.[0] || null; }
  stepOf(run, id) { return run.flow.steps.find((s) => s.id === id) || null; }
  /** The launch record of a session the hub started for this run (follows the session across swaps); a child run of a launched role shares its parent's record. */
  launchOf(run, sessionId) {
    const find = (r) => Object.values(r?.launch || {}).find((L) => L.sessionId === sessionId && L.state === 'registered') || null;
    return find(run) || (run?.parentRunId ? find(this.run(run.parentRunId)) : null);
  }
  /** Is this session's Stop hook held between steps? (the run's hold, or a launched role's own hold) */
  holdsFor(run, sessionId) { return !!(run.hold || this.launchOf(run, sessionId)?.hold); }
  /** A launched, held session waits in its Stop hook whenever it is idle and the run is active (a one-shot CLI exits otherwise). */
  launchHold(run, sessionId) { return !!(run && (run.status === 'starting' || run.status === 'running' || run.status === 'paused') && this.launchOf(run, sessionId)?.hold); }
  /** A child run's session that its active parent launched and holds: the parent delivers through that hold or releases it when it ends. */
  heldByParent(run, sessionId) {
    const parent = run.parentRunId ? this.run(run.parentRunId) : null;
    return !!(parent && ['starting', 'running', 'paused'].includes(parent.status) && Object.values(parent.launch || {}).some((L) => L.sessionId === sessionId && L.state === 'registered' && L.hold));
  }
  /**
   * Hold a Stop hook that routing did not hold: a launched held role whenever it is idle (so it
   * survives until its first assignment), and in a hold run any bound session that is not the one
   * the run is waiting on (e.g. the reviewer finishing an unrelated turn before the first review).
   */
  idleHold(run, sessionId) {
    if (this.launchHold(run, sessionId)) return true;
    return !!(run && run.hold && run.status === 'running' && run.expecting && !run.expecting.listen.includes(sessionId));
  }

  /** A run as clients see it: no flow snapshot; the task summary and the title as their current state (server/brain/task-summaries.mjs, server/brain/run-titles.mjs). */
  publicRun(run) {
    this.checkState(run);
    const { flow, taskSummary, title, ...rest } = run;
    const ts = this.hub.taskSummaries?.stateFor(run);
    const out = { ...rest, usage: this.hub.usage?.run(run), ...(run.parentRunId || flow.comparison || flow.collaboration || flow.specialists ? { flow } : {}), ...(flow.comparison ? { comparison: this.comparisons.view(run) } : {}), ...(flow.specialists ? { specialists: this.specialists.view(run) } : {}), ...(flow.collaboration ? { collaboration: this.collaborations.view(run) } : {}), title: this.hub.runTitles ? this.hub.runTitles.stateFor(run) : title };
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

  async start({ flowId, bindings = {}, params = {}, hold, launch = {}, workspace = null, artifacts = 'message', workers }, internal = {}) {
    let flow = internal.flow || this.get(flowId);
    if (!flow) { const e = new Error(`unknown flow ${flowId}`); e.status = 404; throw e; }
    if (flow.comparison) flow = expandComparison(flow, workers);
    if (flow.collaboration) flow = expandCollaboration(flow, workers);
    // How roles hand plans, reviews and designs over: in the message (a fenced block, the default) or through the MCP tools.
    const transport = artifacts == null || artifacts === '' || artifacts === 'message' ? 'message' : artifacts === 'mcp' ? 'mcp' : null;
    if (!transport) throw badRequest('artifacts must be "message" (fenced blocks in the turn-final message) or "mcp" (published through the AgentHub MCP server)');
    if (transport === 'mcp' && !this.hub.mcp?.configured()) throw Object.assign(badRequest('MCP handoffs need the bridge credential on this hub: run `agenthub mcp install --client <codex|claude-code|claude-desktop>` first'), { code: 'mcp_not_installed' });
    // Claude Code refuses MCP tools in plan mode: a role that must enrol and publish through the bridge cannot be read-only that way.
    if (transport === 'mcp' && launch && typeof launch === 'object' && !Array.isArray(launch)) for (const [role, spec] of Object.entries(launch)) if (spec && typeof spec === 'object' && spec.permissionMode === 'plan') throw badRequest(`role ${role}: plan mode cannot call the AgentHub MCP tools this run hands artifacts through; use auto, acceptEdits or dontAsk`);
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw Object.assign(new Error('bindings must be an object'), { status: 400 });
    if (launch == null) launch = {};
    if (typeof launch !== 'object' || Array.isArray(launch)) throw Object.assign(new Error('launch must be an object of role → { provider, cwd, … }'), { status: 400 });
    for (const role of [...Object.keys(bindings), ...Object.keys(launch)]) if (!Object.hasOwn(flow.roles, role)) throw Object.assign(new Error(`unknown role ${role}`), { status: 400 });
    this.comparisons.validate(flow, bindings, launch, workspace);
    this.collaborations.validate(flow, bindings, launch, workspace, transport, params);
    this.specialists.validate(flow, bindings, transport);
    // Validated before anything is created or launched: a bad workspace is a 400 with nothing left behind.
    const ws = await this.planWorkspace(flow, workspace, Object.keys(flow.roles).filter((r) => launch[r] && !bindings[r]));
    if (internal.parent && (internal.parent.status !== 'running' || !this.stepOf(internal.parent, internal.parent.step)?.parallel)) throw Object.assign(new Error('The parent run is no longer dispatching workers'), { status: 409 });
    if (ws?.errors.length) throw Object.assign(new Error(`workspace: ${ws.errors.join('; ')}`), { status: 400, plan: ws });
    const clean = {};
    const fresh = {};
    for (const role of Object.keys(flow.roles)) {
      const sid = bindings[role];
      if (sid && launch[role]) throw Object.assign(new Error(`role ${role} is both bound to a session and launched; pick one`), { status: 400 });
      if (launch[role]) {
        const spec = normalizeLaunch(role, launch[role], { home: this.launchOpts.home, plannedCwd: ws ? ws.trees.find((t) => t.roles.includes(role))?.path : null });
        // Enforce the specialist launch policy for API callers as well as the wizard. Desktop sessions retain their own settings.
        if (!spec.assisted && flow.specialists?.reviewers.some(r => r.role === role)) {
          if (spec.agent === 'codex') spec.sandbox = 'read-only';
          else spec.permissionMode = 'plan';
        }
        fresh[role] = spec;
        continue;
      }
      if (!sid) throw Object.assign(new Error(`role ${role} is not bound to a session (bind one, or launch a fresh session for it)`), { status: 400 });
      if (typeof sid !== 'string' || !Object.hasOwn(this.hub.sessions, sid)) throw Object.assign(new Error(`unknown session ${sid}`), { status: 400 });
      const s = this.hub.sessions[sid];
      // An ended (inactive) session can hold a role: its instruction is queued until the same session resumes.
      // Helper threads are not conversations and never resume as one.
      if (s.helper) throw Object.assign(new Error(`session ${sid} is a ${s.helperKind || 'helper'} thread, not a conversation; it cannot hold a role`), { status: 400 });
      const other = this.runOf(sid);
      if (other && other.id !== internal.parent?.id) throw Object.assign(new Error(`${sid} is already in run ${other.id}`), { status: 409 });
      clean[role] = sid;
    }
    const speakerSensitive = flow.steps.some((st) => st.role === '$partner' || st.role === '$speaker' || st.route?.bySpeaker);
    if (speakerSensitive && new Set(Object.values(clean)).size < Object.keys(clean).length) throw Object.assign(new Error('this flow needs a different session per role (it routes by speaker)'), { status: 400 });
    let id; do { id = crypto.randomBytes(3).toString('hex'); } while (this.runs[id] || this.hub.db?.runRow(id));
    const p = {};
    for (const [k, def] of Object.entries(flow.params || {})) {
      const v = params?.[k];
      p[k] = v === undefined || v === null || v === '' ? (def.default ?? '') : (def.type === 'number' ? (typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN) : def.type === 'boolean' ? (v === true || v === 'true') : String(v));
      // Forms submit the displayed default too. Resolve run-specific text defaults once, before saving the run.
      if (!internal.flow && def.type === 'text' && typeof p[k] === 'string' && p[k] === def.default) p[k] = p[k].replaceAll('{{run.id}}', id);
      if (def.type === 'number' && !(Number.isFinite(p[k]) && p[k] >= 0)) throw Object.assign(new Error(`param ${k} must be a non-negative number`), { status: 400 });
      if (def.type === 'number' && outOfBounds(p[k], def)) throw Object.assign(new Error(`param ${k} must be ${boundsText(def)}`), { status: 400 });
      if (def.type === 'select') {
        const allowed = (def.options || []).map((o) => (typeof o === 'string' ? o : o?.value));
        if (!allowed.includes(p[k])) throw Object.assign(new Error(`param ${k} must be one of ${allowed.join(', ')}`), { status: 400 });
      }
      if (def.required && !truthy(p[k])) throw Object.assign(new Error(`param ${k} is required`), { status: 400 });
    }
    bindings = clean;
    const freshRoles = Object.keys(fresh);
    const { builtin, ...snapshot } = flow;
    const run = {
      id, flowId, ...(internal.parent ? { parentRunId: internal.parent.id, parentRole: internal.parentRole, ...(internal.collaborationStage ? { collaborationRound: internal.collaborationRound, collaborationStage: internal.collaborationStage } : {}), ...(internal.comparisonRound ? { comparisonRound: internal.comparisonRound } : {}), ...(internal.specialist ? { specialist: internal.specialist } : {}) } : {}), flow: structuredClone(snapshot), status: freshRoles.length ? 'starting' : 'running', outcome: null,
      bindings: { ...bindings }, params: p, step: null, expecting: null, visits: {},
      createdAt: Date.now(), endedAt: null, hold: hold ?? flow.hold === true, history: [], lastMessage: '', lastChecks: null, checkState: emptyCheckState(), stepMessages: {},
      artifacts: { plan: null, design: null, reviews: [] }, lastArtifact: null, execution: null,
      git: null, gitPlan: null, rounds: {}, retries: {}, checkActivity: null,
      transport, ...(transport === 'mcp' ? { enrollment: {}, capabilities: {}, awaiting: null } : {}),
      launch: freshRoles.length ? {} : null,
      workspace: ws ? { mode: ws.mode, root: ws.root, repoName: ws.repoName, base: ws.base, baseCommit: ws.baseCommit, branch: ws.branch, trees: ws.trees.map((t) => ({ roles: t.roles, branch: t.branch, path: t.path, state: 'planned' })) } : null,
    };
    // A specialist reviewer reviews the parent's tested commit: the same handoff every reviewer of the round gets, never a branch head read later.
    if (flow.git && internal.git) { run.gitPlan = structuredClone(internal.gitPlan); run.git = structuredClone(internal.git); }
    else if (flow.git) {
      const role = flow.git.role; const tree = ws?.trees.find((t) => t.roles.includes(role)) || internal.parent?.workspace?.trees.find(t => t.roles.includes(internal.parentRole));
      const cwd = tree ? (ws?.root || tree.path) : p.cwd || fresh[role]?.cwd || this.hub.sessions[bindings[role]]?.cwd;
      run.gitPlan = await planGitHandoff({ cwd, branch: tree?.branch || p.branch || workspace?.branch || internal.parent?.gitPlan?.branch, base: p.base || workspace?.base || internal.parent?.gitPlan?.base || internal.parent?.workspace?.base, id, flowId: flow.id, mode: flow.git.mode, provisioned: !!tree });
      if (tree) {
        if (run.gitPlan.projectCwd) run.gitPlan.projectCwd = path.join(tree.path, path.relative(run.gitPlan.cwd, run.gitPlan.projectCwd));
        run.gitPlan.cwd = tree.path;
      }
      if (flow.git.mode === 'review' && !ws) run.git = await existingGitHandoff(run.gitPlan);
    }
    run.title = initialTitle(run, flow.name); // a deterministic title from the first write; the hub's LLM may replace it (server/brain/run-titles.mjs)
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
    for (const [role, sid] of Object.entries(bindings)) {
      if (this.hub.sessions[sid]?.status !== 'ended') continue;
      this.history(run, { event: 'bound-inactive', role, sessionId: sid, note: `${sid} is inactive: its instructions are queued until that same session resumes` });
      this.hub.log(`run ${run.id}: ${role}=${sid} is inactive; its instructions wait until it resumes`);
    }
    const cast = [...Object.entries(bindings).map(([r, s]) => `${r}=${s}`), ...freshRoles.map((r) => `${r}=fresh ${fresh[r].provider}`)].join(', ');
    // MCP roles enroll before their first instruction; comparison workers enroll only in their child run.
    for (const role of Object.keys(bindings)) if (this.enrollsRole(run, role)) await this.enroll(run, role, { reason: 'run started' });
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
    const en = this.enrollsRole(run, role) ? this.hub.mcp.issue(run, role, { ttlMs: this.startupTimeoutMs(run) + 10 * 60_000, reason: 'launch' }) : null;
    const enroll = en ? enrollmentText({ run, role, label: run.flow.roles?.[role]?.label, token: en.token, expiresAt: en.expiresAt, ready: true }) : null;
    if (en) this.history(run, { event: 'enrollment-issued', role, note: `enrollment ${en.id} (expires ${new Date(en.expiresAt).toISOString()}) goes with the READY prompt` });
    if (L.assisted) {
      // Desktop app: build the documented deep link with the READY prompt and its startup token; the user opens it and presses Send.
      L.token = launchToken(L.launchId);
      L.url = desktopLink(L.provider, { cwd: L.cwd, prompt: readyPrompt({ run, role, label: run.flow.roles?.[role]?.label, cwd: L.cwd, token: L.token, enroll }) });
      L.state = 'awaiting-user'; L.startedAt = Date.now();
      this.history(run, { event: 'launch-link', role, note: `${L.provider}: open the link on the run page, then press Send in the app (the role registers when its prompt reaches the hub)` });
      this.hub.log(`run ${run.id}: ${role} waits for the user to send the prefilled ${L.provider} prompt`);
      this.hub.alert({ level: 'warn', runId: run.id, title: `Run ${run.id}: open the ${L.provider === 'codex-app' ? 'ChatGPT/Codex app' : 'Claude desktop'} link for the ${role} and press Send`, detail: 'The run page has the link. The run starts once every role has registered.', key: `launch-link:${run.id}:${role}` });
      this.touch(run);
      return;
    }
    const prompt = readyPrompt({ run, role, label: run.flow.roles?.[role]?.label, cwd: L.cwd, enroll });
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
        if (run.transport === 'mcp') this.hub.mcp.bindSession(run, role, session.id); // the token is bound to the observed provider session
        session.runId = run.id;
        session.launch = { runId: run.id, role, provider: L.provider, ready: false };
        session.requestedModel = L.model || null; // what the run asked for; `model` is what the session reports
        if (L.assisted) session.requestedModel = null;
        if (!session.name) { session.name = `${run.flow.roles?.[role]?.label || role} · run ${run.id}`; session.nameSource = 'launch'; session.nameSetAt = Date.now(); }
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

  onLaunchExit(runId, role, { code, signal, ms, tail, outcome = null, pid }) {
    const run = this.run(runId);
    const L = run?.launch?.[role];
    if (!L || (pid && L.pid !== pid)) return; // A previous attempt can exit after a retry has spawned.
    L.exit = { code, signal, at: Date.now(), ms, ...(outcome?.error ? { error: outcome.error } : {}), ...(outcome?.denials?.length ? { denials: outcome.denials } : {}) };
    const s = L.sessionId ? this.hub.sessions[L.sessionId] : null;
    if (s && s.status !== 'ended') { s.status = 'ended'; s.endedAt = Date.now(); s.endReason = `process exited (${code ?? signal})`; this.hub.releaseHold(s.id, null, { gone: true }); this.hub.emit('session', s); }
    // Its output, not its exit status, says whether its last turn failed (both CLIs can exit 0 after an API error or a denied tool).
    if (s && outcome?.error) this.hub.turnFailed(s, { error: outcome.error, details: outcome.details || '', source: 'process' });
    const denied = outcome?.denials?.length ? `; permission denied for ${outcome.denials.join(', ')}` : '';
    if (run.status === 'starting' && !L.killed) {
      const when = L.state === 'registered' ? 'while the run was still starting' : 'before it registered with the hub';
      this.failStartup(run, `${role} (${L.provider}) exited with ${code ?? signal} after ${(ms / 1000).toFixed(1)} s ${when}${tail ? `:\n${tail}` : ' (no output)'}`, role);
      return;
    }
    const workerRun = run.flow.comparison ? this.comparisons.current(run, role) : run.flow.collaboration ? this.collaborations.current(run, role) : run.flow.specialists ? this.specialists.current(run, role) : null;
    if (!L.killed && workerRun && ['starting','running','paused'].includes(workerRun.status)) {
      // A step completed through the API, or whose checks and routing are still in flight, is not abandoned by its process ending: the result decides.
      const completing = !!this.currentExecution(workerRun)?.completion || !!workerRun.checkActivity || this.checksPending(workerRun);
      if (completing) this.history(workerRun, { event: 'process-exited', role, sessionId: L.sessionId, note: `${L.provider} pid ${L.pid} exited with ${code ?? signal} after completing its step; its checks and routing continue` });
      else this.fail(workerRun, `Worker process exited before completing its alternative (${code ?? signal})`);
    }
    this.history(run, { event: 'process-exited', role, sessionId: L.sessionId, note: `${L.provider} pid ${L.pid} exited with ${code ?? signal}${L.killed ? ` (${L.killed.why})` : ''}${outcome?.error ? `; its last turn failed (${outcome.error})` : ''}${denied}` });
    if (!L.killed && L.state === 'registered') this.reportConnectGap(run, role, s, { phase: 'exit' });
    this.touch(run);
  }

  /**
   * A message is queued for a launched CLI role whose process has exited (its held Stop hook timed out during a long
   * gate, it crashed, the hub restarted): resume the same runtime session with what is queued as the prompt.
   * Returns the transport, or null when this session is not such a role (the message stays queued).
   */
  async resumeLaunched(s) {
    const active = this.runOf(s.id);
    if (!active || !['running', 'paused'].includes(active.status)) return null;
    const L = this.launchOf(active, s.id);
    if (!L || L.assisted || !L.sessionId || this.resuming.has(s.id)) return null;
    if (!cliResumable(s)) return null; // a conversation that lives in a desktop app or an IDE is reopened there, never continued through a CLI
    if (L.pid && !L.exit && !L.killed && alive(L.pid) && commandOf(L.pid).includes(L.agent)) return null;
    // The parent owns a launched worker across all its child attempts, including retries.
    const run = Object.values(active.launch || {}).includes(L) ? active : this.run(active.parentRunId);
    if (!run || !['running', 'paused'].includes(run.status)) return null;
    const key = Object.keys(run.launch || {}).find((k) => run.launch[k] === L);
    if (key == null) return null;
    const items = this.hub.deliverable(s, this.hub.pruneSettledOutbox(s)); // what another session sent it waits for the run to end: never part of a role's prompt
    if (!items.length) return null;
    const text = this.hub.deliveryText(s, items);
    const resume = { sessionId: L.sessionId.split(':').slice(1).join(':') };
    const cmd = launchCommand(L, { hookClient: this.launchOpts.hookClient, hubUrl: this.launchOpts.hubUrl, launchId: L.launchId, sessionUuid: L.sessionUuid, prompt: text, resume, stdinPrompt: true });
    this.resuming.add(s.id);
    try {
      // Taken from the outbox before stdin is released, so the resumed session's own hooks cannot inject it a second time.
      const onSpawn = (p) => {
        this.hub.takeOutbox(s, 'cli-resume-prompt', items, text);
        Object.assign(L, { pid: p.pid, logFile: p.logFile, command: p.command, exit: null, killed: null, resumes: (L.resumes || 0) + 1, resumedAt: Date.now() });
      };
      await startProcess(cmd, { cwd: L.cwd, logDir: this.launchOpts.logDir, label: `run-${run.id}-${key}-resume`, onSpawn, onExit: (x) => this.onLaunchExit(run.id, key, x) });
    } catch (err) {
      this.history(run, { event: 'resume-failed', role: key, sessionId: s.id, note: `${L.provider}: ${err.message}` });
      this.hub.log(`run ${run.id}: could not resume ${key} (${s.id}): ${err.message}`);
      this.touch(run);
      return null;
    } finally { this.resuming.delete(s.id); }
    this.history(run, { event: 'process-resumed', role: key, sessionId: s.id, note: `${L.provider} pid ${L.pid} resumed ${resume.sessionId} with ${items.length} queued message(s)` });
    this.hub.log(`run ${run.id}: resumed ${key} (${L.provider}, pid ${L.pid}) in ${L.cwd}; log ${L.logFile}`);
    this.touch(run);
    return 'cli-resume-prompt';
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
    const handoff = extra.git || this.currentExecution(run)?.effects?.git || run.git;
    const writer = handoff || run.gitPlan;
    if (writer && run.flow.git) {
      const writers = new Set([run.flow.git.role, ...run.flow.steps.filter(s => ['commit', 'prepare'].includes(s.git)).map(s => s.role)]);
      const cwd = writer.projectCwd || writer.cwd;
      for (const role of writers) if (roles[role]) Object.assign(roles[role], { cwd, branch: writer.branch, repoRoot: writer.cwd, testCommand: detectTestCommand(cwd) });
    }
    const primary = roles[run.flow.git?.role] || roles.implementer || roles[step.role] || Object.values(roles)[0] || {};
    return {
      params: run.params, roles, comparison: this.comparisons.context(run), collaboration: this.collaborations.context(run), specialists: this.specialists.context(run),
      auto: { testCommand: primary.testCommand || (!run.flow.git && Object.values(roles).map((r) => r.testCommand).find(Boolean)) || '' },
      run: { id: run.id, round: run.rounds?.[step.id] || run.visits[step.id] || 0, fromStep: extra.fromStep || '', fromRound: extra.fromStep ? (run.rounds?.[extra.fromStep] || run.visits[extra.fromStep] || 0) : 0, exchanges: run.history.filter((h) => h.event === 'message').length, step: step.id },
      step: { id: step.id, label: step.label }, flow: { id: run.flow.id, name: run.flow.name },
      message: extra.message || '', checks: extra.checksText || '',
      artifacts: this.artifactsCtx(run, extra), artifact: run.lastArtifact ? renderArtifact(run.lastArtifact.kind, run.lastArtifact.value) : '',
      artifactId: run.lastArtifact?.revisionId || '',
      execution: { id: run.execution?.state === 'open' ? run.execution.id : '' },
      git: handoff || run.gitPlan || {},
      mcp: run.transport === 'mcp' ? 'mcp' : '',
      blueprint: run.transport === 'mcp' ? MCP_BLUEPRINTS : BLUEPRINTS,
    };
  }

  /**
   * Latest artifact of each kind for prompts ({{artifacts.plan}} …): rendered as markdown in a message run; in an
   * MCP run a compact reference (id, schema, summary, the items' ids and titles) that the role reads through the tools.
   */
  artifactsCtx(run, extra = {}) {
    const a = run.artifacts || {};
    // The review a prompt refers to is the one that caused this transition; a plain-text review must not resurface an older structured one.
    const cur = run.lastArtifact && run.lastArtifact.kind === 'review' && (!extra.fromStep || run.lastArtifact.step === extra.fromStep) ? run.lastArtifact.value : null;
    if (run.transport === 'mcp') {
      const ref = (kind, id, value) => {
        if (!value) return '';
        if (!id) return renderArtifact(kind, value); // recorded without a revision (never for an MCP run, kept for safety)
        const items = kind === 'review' ? (Array.isArray(value.items) ? value.items : []).map((it) => `${it.id}: [${it.severity}] ${it.title}`) : kind === 'plan' ? (Array.isArray(value.steps) ? value.steps : []).map((st) => `${st.id}: ${st.title}`) : [];
        const head = `${kind[0].toUpperCase()}${kind.slice(1)} artifact ${id} (${value.schema || kind}; ${summaryOf(kind, value)})`;
        const list = items.length ? `\n${items.slice(0, 40).map((x) => `- ${x}`).join('\n')}${items.length > 40 ? `\n- … ${items.length - 40} more` : ''}` : '';
        return `${head}${kind === 'review' && value.summary ? `: ${value.summary}` : ''}${list}\nRead it with agenthub_artifact_get("${id}")${items.length ? `; one ${kind === 'review' ? 'item' : 'step'} in full with agenthub_artifact_get_finding("${id}", "<id>")` : ''}.`;
      };
      return {
        plan: ref('plan', a.plan?.revisionId, a.plan?.value), design: ref('design', a.design?.revisionId, a.design?.value), review: cur ? ref('review', run.lastArtifact.revisionId, cur) : '',
        planId: a.plan?.revisionId || '', designId: a.design?.revisionId || '', reviewId: cur ? (run.lastArtifact.revisionId || '') : '',
      };
    }
    return {
      plan: a.plan ? renderArtifact('plan', a.plan.value) : '',
      design: a.design ? renderArtifact('design', a.design.value) : '',
      review: cur ? renderArtifact('review', cur) : '',
      // The revision ids behind them, for compact handoffs ({{artifacts.planId}} …): exact, immutable references.
      planId: a.plan?.revisionId || '', designId: a.design?.revisionId || '', reviewId: cur ? (run.lastArtifact.revisionId || '') : '',
    };
  }

  /**
   * A validated artifact from this turn's message: stored as an immutable revision (the archived message is its
   * provenance; server/flows/artifacts.mjs) and recorded on the run. Without a database the run keeps the value alone.
   */
  storeArtifact(run, step, session, kind, value, { executionId = null, messageId = null, execution = null } = {}) {
    let rev = null;
    if (this.hub.artifacts && this.hub.db) {
      try { rev = this.hub.artifacts.publish(run, { schema: value.schema, content: value, executionId, step: step.id, role: this.roleOf(run, session.id), sessionId: session.id, source: 'message', messageId }); }
      catch (err) { this.hub.log(`run ${run.id}: the ${kind} of "${step.id}" could not be stored as a revision: ${err.message}`); }
    }
    return this.recordArtifact(run, step, session, kind, value, rev, { execution });
  }

  /** Record an artifact on the run (plans and designs replace, reviews accumulate) and in the history; `rev` is its stored revision when there is one; `execution` the visit that produced it. */
  recordArtifact(run, step, session, kind, value, rev = null, { execution = null } = {}) {
    run.artifacts ||= { plan: null, design: null, reviews: [] };
    const ids = rev ? { revisionId: rev.id, hash: rev.hash, bytes: rev.bytes, executionId: rev.executionId || null } : {};
    const effects = kind === 'review' ? (execution || this.currentExecution(run))?.effects : null;
    const git = effects?.git;
    const entry = { kind, step: step.id, role: this.roleOf(run, session.id), sessionId: session.id, round: run.rounds?.[step.id] || run.visits[step.id] || 0, ts: Date.now(), ...ids, ...(git ? { git, reviewedCommit: value.reviewedCommit || null } : {}), ...(effects?.legacyGit ? { legacyGit: effects.legacyGit } : {}), value };
    if (kind === 'review') { run.artifacts.reviews.push({ ...entry, subject: value.subject || null, verdict: value.verdict, items: Array.isArray(value.items) ? value.items.length : 0 }); if (run.artifacts.reviews.length > 50) run.artifacts.reviews.splice(0, run.artifacts.reviews.length - 50); }
    else run.artifacts[kind] = entry;
    run.lastArtifact = { kind, step: step.id, ...(rev ? { revisionId: rev.id } : {}), value };
    this.history(run, { step: step.id, role: entry.role, sessionId: session.id, event: 'artifact', kind, ...(rev ? { artifact: rev.id } : {}), note: summaryOf(kind, value) });
    return entry;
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
    if (step.human) throw badRequest('Human stages are entered by their review gate, not as agent steps');
    if (step.parallel && run.flow.specialists) return this.specialists.enter(run, step, extra);
    if (step.parallel || step.userChoice) return (run.flow.collaboration ? this.collaborations : this.comparisons).enter(run, step);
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
    run.rounds ||= {}; run.retries ||= {};
    if (!extra.repeatWorkspaceVisit && !['format','tests','handoff'].includes(extra.retryReason)) run.rounds[stepId] = (run.rounds[stepId] || 0) + 1;
    if (extra.retryReason && !extra.repeatWorkspaceVisit) { run.retries[stepId] ||= {}; run.retries[stepId][extra.retryReason] = (run.retries[stepId][extra.retryReason] || 0) + 1; }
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
    run.awaiting = null; // a new step supersedes an instruction held for a connection
    // The visit's identity: what its answer (a Stop, or a completion through the API) completes. A terminal step waits for nothing.
    if (step.terminal) this.closeExecution(run, 'cancelled', `the run moved to the terminal step "${stepId}"`);
    else this.openExecution(run, step, role, sid, { kind: extra.executionKind || 'visit', parentId: extra.executionParent || null, note: extra.executionNote || extra.retryReason || null, retryReason: extra.retryReason || null, feedback: extra });
    this.history(run, { step: stepId, role, sessionId: sid, event: 'entered', round: run.rounds[stepId] || run.visits[stepId], attempt: run.visits[stepId], retryReason: extra.retryReason || null, execution: run.execution?.id || null });
    // Decided with no await since the check above: until the run has ended no retry is admitted.
    if (success) this.ending.add(run.id);
    this.entering.add(run.id); this.busy(run.id);
    try {
    const generation = this.genOf(run);
    if (!step.terminal) await this.attachGit(run, step, extra);
    if (run.status !== 'running' || generation !== this.genOf(run)) return run;
    const ctx = this.ctxFor(run, step, extra);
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
      if (!run.specialist || run.outcome === 'failed') this.hub.alert({ level: run.outcome === 'failed' ? 'warn' : 'info', runId: run.id, title: `Run ${run.id} (${run.flow.name}) ${run.outcome}`, detail: (extra.message || '').slice(0, 300), key: `run-end:${run.id}` });
      return this.finish(run);
    }
    // An MCP run releases a role's instruction only once that role verified its connection (server/core/identity.mjs: probe).
    if (run.transport === 'mcp' && !run.capabilities?.[role]?.verifiedAt) { this.holdForConnect(run, step, role, sid, extra); this.touch(run); return run; }
    await this.deliverStep(run, step, role, sid, ctx, extra);
    this.touch(run);
    return run;
    } finally { this.entering.delete(run.id); this.ending.delete(run.id); this.maybeSettled(run.id); }
  }

  // ------------------------------------------------------------------ MCP handoffs
  // Comparison workers receive a handle for their child run when dispatched.
  enrollsRole(run, role) { return run.transport === 'mcp' && (!run.flow.comparison || role === 'coordinator') && (!run.flow.collaboration || ['planner', 'coordinator'].includes(role)); }

  /**
   * One alert per run, role, turn (`at`) and reason that the role's MCP connection is not verified. A newer reason for
   * the same turn (its process output, read at exit, says more than its hooks did) resolves the older one.
   */
  connectAlert(run, role, sessionId, why, at, tail) {
    const prefix = `connect:${run.id}:${role}:${at}:`;
    this.hub.resolveAlerts((a) => a.key?.startsWith(prefix) && a.key !== prefix + why.kind, { by: 'reclassified' });
    return this.hub.alert({ level: 'warn', sessionId, runId: run.id, title: `Run ${run.id}: ${run.flow.roles?.[role]?.label || role || 'a role'} is not connected (${connectReason(why.kind)})`, detail: `${why.detail}. ${tail}`, key: prefix + why.kind });
  }

  /**
   * A launched role ended its READY turn, or its process exited, and the probe of its MCP connection is still missing
   * (held instruction or not): say why from that turn's hooks, transcript and process output. Nothing is routed; the
   * enrollment stays issued. → the outcome, or null when there is nothing to report.
   */
  reportConnectGap(run, role, session, { phase }) {
    if (!run || !role || !['starting', 'running', 'paused'].includes(run.status) || !this.enrollsRole(run, role) || run.capabilities?.[role]?.verifiedAt) return null;
    const L = run.launch?.[role];
    let why = null;
    try { why = connectOutcome(session || { agent: L?.agent, turns: 0 }, { logFile: L?.logFile || null }); } catch { return null; }
    const at = `launch ${L?.launchId || '-'}.${L?.resumes || 0}`; // one process: its READY turn and its exit tell the same story
    const fresh = !this.hub.alerts.some((a) => a.key === `connect:${run.id}:${role}:${at}:${why.kind}`);
    if (fresh) {
      this.history(run, { event: 'connect-unverified', role, sessionId: session?.id || L?.sessionId || null, reason: why.kind, note: `the ${role} ${phase === 'exit' ? 'process exited' : 'finished its READY turn'} without a verified MCP connection (${why.kind}: ${why.detail}); its enrollment stays issued` });
      this.hub.log(`run ${run.id}: ${role} ${phase === 'exit' ? 'exited' : 'is READY'} without a verified MCP connection (${why.kind})`);
    }
    this.connectAlert(run, role, session?.id || L?.sessionId || null, why, at, 'Its instruction waits for agenthub_session_probe; nothing was routed.');
    return why;
  }

  /** Issue the role's enrollment token and deliver it to its session as the startup handoff (an instruction of its own, never superseded by a step). */
  async enroll(run, role, { reason = 'reissued' } = {}) {
    if (!this.enrollsRole(run, role)) throw apiError(409, 'child_enrollment', 'Enroll this worker through its child run');
    const sid = run.bindings[role];
    const en = this.hub.mcp.issue(run, role, { reason });
    const text = enrollmentText({ run, role, label: run.flow.roles?.[role]?.label, token: en.token, expiresAt: en.expiresAt });
    this.history(run, { event: 'enrollment-issued', role, sessionId: sid, note: `enrollment ${en.id} (expires ${new Date(en.expiresAt).toISOString()}): ${reason}` });
    this.hub.db?.tx(() => this.hub.db.saveRun(run));
    if (!sid) return en;
    const transport = await this.hub.deliver(sid, { kind: 'hub', text, meta: { runId: run.id, type: 'enroll', role } });
    this.history(run, { event: 'delivered', role, sessionId: sid, transport, note: 'enrollment handoff' });
    this.persistAll();
    this.touch(run);
    return en;
  }

  /** The owner reissues a role's enrollment (POST /api/runs/:id/enroll): the previous token and handle are revoked, the role must connect and probe again. */
  async reissueEnrollment(runId, role) {
    const run = this.run(runId); if (!run) throw apiError(404, 'unknown_run', 'unknown run');
    if (run.transport !== 'mcp') throw apiError(409, 'not_mcp', 'this run hands artifacts over in messages; there is nothing to enroll');
    if (typeof role !== 'string' || !Object.hasOwn(run.flow.roles || {}, role)) throw apiError(400, 'role', `unknown role ${JSON.stringify(role ?? null)}`);
    if (!['starting', 'running', 'paused'].includes(run.status)) throw apiError(409, 'run_ended', `run is ${run.status}`);
    if (run.launch?.[role] && run.launch[role].state !== 'registered') throw apiError(409, 'registration_pending', `the ${role} has not registered yet; its token travels with the READY prompt`);
    if (!run.bindings[role]) throw apiError(409, 'registration_pending', `the ${role} is not bound to a session yet`);
    await this.enroll(run, role, { reason: 'reissued by the owner' });
    this.hub.log(`run ${run.id}: enrollment of the ${role} reissued by the owner`);
    return run;
  }

  /** The step's instruction waits until the role's probe succeeds; the owner sees why. */
  holdForConnect(run, step, role, sid, extra = {}) {
    const since = Date.now();
    run.awaiting = { stepId: step.id, role, sessionId: sid, since, extra: { message: extra.message || '', checksText: extra.checksText || '', fromSession: extra.fromSession || null, fromStep: extra.fromStep || null, ownerNote: extra.ownerNote || '' } };
    this.history(run, { step: step.id, role, sessionId: sid, event: 'awaiting-connect', note: `the instruction of "${step.label || step.id}" waits until the ${role} connects through MCP and its probe succeeds` });
    this.hub.alert({ level: 'info', runId: run.id, sessionId: sid, title: `Run ${run.id} waits for the ${run.flow.roles?.[role]?.label || role} to connect through MCP`, detail: `Its enrollment token went with its first prompt. Once it calls agenthub_session_connect and agenthub_session_probe, the instruction of "${step.label || step.id}" is delivered. Reissue the token from the run page if it expired.`, key: `mcp-connect:${run.id}:${role}:${since}` });
    this.hub.log(`run ${run.id}: "${step.id}" waits for the ${role} (${sid}) to verify its MCP connection`);
    this.persistAll();
  }

  /** The role's probe succeeded: deliver the instruction held for it (nothing when the run moved on meanwhile). */
  async releaseAwaiting(run, role) {
    const a = run.awaiting;
    if (!a || a.role !== role || run.status !== 'running' || run.step !== a.stepId || run.bindings[role] !== a.sessionId) return false;
    const step = this.stepOf(run, a.stepId); if (!step) return false;
    run.awaiting = null;
    this.entering.add(run.id); this.busy(run.id);
    try {
      this.history(run, { step: step.id, role, sessionId: a.sessionId, event: 'released', note: `the ${role} verified its MCP connection; its instruction follows` });
      await this.deliverStep(run, step, role, a.sessionId, this.ctxFor(run, step, a.extra), a.extra);
      this.hub.resolveAlerts?.((x) => x.runId === run.id && x.key === `mcp-connect:${run.id}:${role}:${a.since}`, { by: 'verified' });
      this.touch(run);
      return true;
    } finally { this.entering.delete(run.id); this.maybeSettled(run.id); }
  }

  /** The owner's note from a review pause, for the role that gets the next step; a prompt that already renders the review carries it as "Owner note". */
  withOwnerNote(text, note) { const n = String(note || '').trim(); return n && !text.includes(n) ? `${text}\n\nNote from the owner:\n---\n${n}\n---` : text; }

  /**
   * Deliver a step's prompt to its role (or record that the step waits without one) and make the record durable at
   * once: the instruction a session now holds in its outbox and the history entry that says so are committed
   * together, not left to the debounced flush (a restart must find the queued instruction, not only the step).
   */
  async deliverStep(run, step, role, sid, ctx, extra = {}) {
    const xid = run.execution?.state === 'open' ? run.execution.id : null;
    const retryReason = extra.retryReason || this.currentExecution(run)?.effects?.retryReason;
    const skip = !retryReason && step.skipPromptIfEmpty && !truthy(resolve(ctx, step.skipPromptIfEmpty));
    const prompt = (retryReason && step.retry?.[retryReason]?.prompt) || step.prompt;
    const gitPrompt = gitInstructions(run, step, this.currentExecution(run)?.effects?.git);
    if (prompt && !skip || gitPrompt) {
      const transport = await this.hub.deliver(sid, { kind: 'partner', text: this.withOwnerNote((prompt && !skip ? render(prompt, ctx) : '') + gitPrompt, extra.ownerNote), meta: { runId: run.id, type: 'step', step: step.id, from: extra.fromSession || null, passive: !!step.passive, ...(xid ? { execution: xid } : {}) } });
      this.history(run, { step: step.id, role, sessionId: sid, event: 'delivered', transport, ...(xid ? { execution: xid } : {}) });
    } else {
      this.history(run, { step: step.id, role, sessionId: sid, event: 'waiting', note: 'no prompt sent; waiting for this role to end a turn', ...(xid ? { execution: xid } : {}) });
    }
    this.persistAll();
  }

  fail(run, reason) {
    this.closeExecution(run, 'cancelled', `the run failed: ${String(reason).split('\n')[0].slice(0, 200)}`);
    run.status = 'failed'; run.outcome = 'failed'; run.endedAt = Date.now(); run.expecting = null;
    this.history(run, { event: 'failed', note: reason });
    this.hub.log(`run ${run.id}: failed — ${reason}`);
    this.hub.alert({ level: 'warn', runId: run.id, title: `Run ${run.id} failed`, detail: reason, key: `run-fail:${run.id}` });
    return this.finish(run);
  }

  finish(run, { release = true } = {}) {
    if (run.parentRunId && ['stopped','failed'].includes(run.status)) { const parent = this.run(run.parentRunId); const L = parent?.launch?.[run.parentRole]; if (L) this.killLaunched({ ...parent, launch: { [run.parentRole]: L } }, 'worker alternative stopped'); }
    if (run.flow.comparison) { this.comparisons.stopChildren(run, 'parent run ended'); if (run.status === 'stopped' || run.status === 'failed') this.killLaunched(run, 'comparison stopped'); }
    if (run.flow.specialists) this.specialists.stopChildren(run, 'parent run ended');
    if (run.flow.collaboration) { this.collaborations.stopChildren(run, 'parent run ended'); if (['stopped','failed'].includes(run.status)) this.killLaunched(run, 'cooperative run stopped'); }
    this.closeExecution(run, 'cancelled', `the run ${run.status === 'done' ? 'ended' : run.status}`);
    if (run.transport === 'mcp') { try { this.hub.mcp?.revoke(run, null, `run ${run.status === 'done' ? 'ended' : run.status}`); } catch (err) { this.hub.log(`run ${run.id}: revoking its MCP handles failed: ${err.message}`); } run.awaiting = null; }
    this.checkControllers?.get(run.id)?.abort();
    run.checkActivity = null;
    this.bump(run);
    this.hub.dropRunMessages(run.id);
    // Last transcript pass while the bindings are known (late flushes are picked up by delayed passes).
    try { this.hub.captureRunTranscripts?.(run, { final: true }); } catch (err) { this.hub.log(`run ${run.id}: transcript capture failed: ${err.message}`); }
    for (const sid of Object.values(run.bindings)) {
      const s = this.hub.sessions[sid];
      if (s && s.runId === run.id) s.runId = null;
      if (release && !this.heldByParent(run, sid)) this.hub.releaseHold(sid, null);
    }
    // What other sessions sent these while the run had them waited in their outboxes: it goes now, or at their next turn boundary.
    const freed = Object.values(run.bindings).map((sid) => this.hub.sessions[sid]).filter((s) => s && !this.runOf(s.id));
    if (freed.length && this.hub.releaseLinked) setImmediate(() => { for (const s of freed) this.hub.releaseLinked(s, 'run-ended').catch((err) => this.hub.log(`run ${run.id}: releasing held session deliveries of ${s.id} failed: ${err.message}`)); });
    this.hub.db?.unbindRun(run.id, run.endedAt || Date.now());
    this.touch(run);
    // A specialist reviewer's run ended: its parent gathers the round now rather than at the next tick.
    if (run.specialist && run.parentRunId) { const parent = this.run(run.parentRunId); if (parent?.flow.specialists) setImmediate(() => this.specialists.reconcile(parent)); }
    return run;
  }

  /**
   * Called by the hub on every turn-final message; `meta` carries the archived message's id and the provider turn
   * it ends ({ seq, id }). Returns { hold } or null when no run cares.
   */
  async onStop(session, text, meta = {}) {
    const run = Object.values(this.runs).find((r) => r.status === 'running' && r.expecting?.listen?.includes(session.id));
    if (!run) return null;
    const message = (text || '').trim();
    if (!message) return null;
    // Snapshot before waiting: the Stop handler can drain this queue while delivery settles. What another session sent
    // this role stays in its outbox until the run ends (hub.deliverable): this Stop does not hand it over, so it is no queued input.
    const queuedInput = () => !!(this.hub.deliverable ? this.hub.deliverable(session) : session.outbox)?.length;
    const hadQueuedInput = queuedInput();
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
    // The turn in which this session completed an execution through the API ends with this Stop: that execution's own
    // lifecycle observation (or a repeat of it), not the answer to the step the run has moved to since. A Stop hook
    // that hands the next instruction over as blocking feedback keeps the turn going: the reply that follows (same
    // turn, no new prompt) is a genuine answer (lateStop).
    const late = this.lateStop(run, session, meta, message);
    // The Stop hook delivers queued input before letting the agent finish. Its current response
    // cannot include that input yet: keep the workspace with this role until its next response,
    // whether the queue holds a step prompt, an owner note or a direct session message.
    if (hadQueuedInput || queuedInput()) { this.hub.log(`run ${run.id}: ${session.id} ended a turn before its queued input was delivered; not routed`); return null; }
    // Its step message was submitted to Codex's queue and no turn has started with it: this turn is another one.
    if (this.hub.codexQueuePending?.(session, run.id)) { this.hub.log(`run ${run.id}: ${session.id} ended a turn while its step message waits in the Codex queue (not started yet); not routed`); return null; }
    // A turn Codex started from an entry this run is no longer owed (submitted by a run that ended, or a superseded step).
    if (this.hub.queuedTurnAnswers?.(session, run.id) === false) { this.hub.log(`run ${run.id}: ${session.id} ended a turn that ran an older Codex queue entry this run is not owed; not routed`); return null; }
    if (late) { this.hub.log(`run ${run.id}: ${session.id}'s turn was completed through the API; its Stop is not routed`); return null; }
    // The step's instruction is still held until its role verifies its MCP connection: nothing has been asked of this
    // session yet, so its turn (a report that the tools are missing, a reply to the enrollment handoff) answers nothing.
    // It is recorded on the run; the hold for the instruction stands until the probe succeeds or the owner intervenes.
    const x0 = this.currentExecution(run);
    if (x0?.state === 'open' && this.awaitingConnect(run, x0)) {
      const excerpt = message.length > 200 ? `${message.slice(0, 200)}…` : message;
      const held = run.awaiting?.stepId === run.expecting.stepId;
      const roleName = this.roleOf(run, session.id);
      // A zero exit or a reply is no enrollment: say what the turn shows (denied, failed, never called) so the owner can act.
      let why = null; try { why = connectOutcome(session); } catch { /* unreadable transcript: no reason given */ }
      this.history(run, { step: run.expecting.stepId, role: roleName, sessionId: session.id, event: 'not-routed', execution: x0.id, ...(why ? { reason: why.kind } : {}), note: `the ${roleName || 'session'} ended a turn before its MCP connection was verified${why ? ` (${why.kind}: ${why.detail})` : ''}; its reply is not the answer to "${run.expecting.stepId}" (${held ? 'the instruction is still held until its probe succeeds' : 'its enrollment was reissued: it must connect and probe again'}): ${JSON.stringify(excerpt)}` });
      if (why) this.connectAlert(run, roleName, session.id, why, `turn ${session.turns || 0}`, `Step "${run.expecting.stepId}" waits for its probe; nothing was routed.`);
      this.hub.log(`run ${run.id}: ${session.id} ended a turn while the instruction of "${run.expecting.stepId}" waits for its MCP connection${why ? ` (${why.kind})` : ''}; not routed`);
      this.persistAll(); this.touch(run);
      return null;
    }
    if (this.routing.has(run.id)) { this.hub.log(`run ${run.id}: a turn is already being routed; ignoring a second Stop from ${session.id}`); return null; }
    const step = this.stepOf(run, run.expecting.stepId);
    if (this.workspaceStatus(run, session.id)?.matches === false) {
      this.pauseWorkspace(run, step, { fromSession: run.expecting.sessionId, fromStep: run.step, workspaceRole: this.roleOf(run, session.id), repeatWorkspaceVisit: true });
      return { hold: false };
    }
    const role = this.roleOf(run, session.id);
    let x = this.currentExecution(run);
    if (!x || x.state !== 'open') x = this.openExecution(run, step, this.roleOf(run, run.expecting.sessionId) || role || step.role, run.expecting.sessionId, { parentId: x?.id || null, note: 'opened at its answer: this visit was recorded before step executions existed' });
    const gen = this.genOf(run);
    run.lastArtifact = null; // every turn starts without an artifact: only this response can provide one
    this.routing.add(run.id); this.busy(run.id);
    try {
      this.completeExecution(run, x, step, { by: 'message', session, role, message, messageId: meta.messageId ?? null, turn: meta.turn || null });
      return await this.applyEffects(run, x, step, { gen, session, message });
    } finally { this.routing.delete(run.id); this.maybeSettled(run.id); }
  }

  // ------------------------------------------------------------------ step executions
  /**
   * Open the execution a step visit waits on (docs/api.md: Step execution): the role and session it was opened
   * for, the round and the engine generation. The run's projection (`run.execution`) and the row are written in
   * one transaction; an execution still open (a visit that never got its answer) is superseded first.
   */
  openExecution(run, step, role, sid, { kind = 'visit', parentId = null, note = null, retryReason = null, feedback = null } = {}) {
    if (run.execution?.state === 'open') this.closeExecution(run, 'superseded', `superseded by a new visit of "${step.id}"`);
    const x = { id: newExecutionId(), runId: run.id, step: step.id, role, sessionId: sid || null, round: run.rounds?.[step.id] || run.visits[step.id] || 0, generation: this.genOf(run), kind: step.budgetOf && kind === 'visit' ? 'repair' : kind, parentId, state: 'open', startedAt: Date.now(), endedAt: null, completion: null, effects: { retryReason, feedback }, note };
    this.executions.set(run.id, x);
    run.execution = this.executionView(x);
    this.hub.db?.tx(() => { this.hub.db.insertExecution(x); this.hub.db.saveRun(run); });
    return x;
  }

  /** What the run carries about its current execution (the row has the rest: GET /api/runs/:id/executions). */
  executionView(x) {
    return { id: x.id, step: x.step, role: x.role, sessionId: x.sessionId, round: x.round, kind: x.kind, parentId: x.parentId, state: x.state, startedAt: x.startedAt,
      ...(x.completion ? { completedAt: x.completion.at, by: x.completion.by, artifactId: x.completion.artifactId || null } : {}), ...(x.effects ? { effects: x.effects.state } : {}),
      ...(x.effects?.git ? { git: x.effects.git } : {}), ...(x.effects?.legacyGit ? { legacyGit: x.effects.legacyGit } : {}), ...(x.effects?.retryReason ? { retryReason: x.effects.retryReason } : {}) };
  }

  /** Keep the Git references passed to this review, including during format corrections. */
  async attachGit(run, step, extra = {}) {
    if (run.gitPlan?.mode === 'review' && !run.git) run.git = await existingGitHandoff(run.gitPlan);
    const x = this.currentExecution(run);
    if (!x || x.state !== 'open') return;
    let git = run.git;
    if (extra.executionParent && ['format','returned'].includes(extra.retryReason || extra.executionKind)) {
      try { git = this.execution(run.id, extra.executionParent)?.effects?.git || git; } catch { /* no earlier target */ }
    }
    if (git && step.git === 'review') this.saveEffects(run, x, { git });
  }

  inheritGit(run, x, parent) {
    if (parent?.effects?.git) this.saveEffects(run, x, { git: parent.effects.git });
  }

  /** The live copy of the run's current execution (read from its row after a restart). */
  currentExecution(run) {
    const id = run.execution?.id; if (!id) return null;
    let x = this.executions.get(run.id);
    if (x?.id !== id) { x = this.hub.db?.execution?.(id) || null; if (x) this.executions.set(run.id, x); }
    return x;
  }

  /** An open execution ends without an answer: superseded (a new visit), reassigned (a swap) or cancelled (stop, fail, advance, end). */
  closeExecution(run, state, note) {
    const x = this.currentExecution(run);
    if (!x || x.state !== 'open') return null;
    x.state = state; x.endedAt = Date.now(); x.note = note;
    run.execution = this.executionView(x);
    this.hub.db?.updateExecution(x.id, { state, endedAt: x.endedAt, note });
    return x;
  }

  /**
   * Record a stage of the execution's effects in one transaction with the run and every changed session: the
   * stage, its history entry, the run's new status or gate and an instruction queued for a session land together,
   * so a restart finds either all of them or none.
   */
  saveEffects(run, x, fields, { sessions = false } = {}) {
    x.effects = { ...(x.effects || {}), ...fields };
    if (run.execution?.id === x.id) run.execution = this.executionView(x);
    this.hub.db?.tx(() => { this.hub.db.updateExecution(x.id, { effects: x.effects }); this.hub.db.saveRun(run); if (sessions) this.hub.persistNow?.(); });
  }

  /** Write every changed session and run now, in one transaction (nothing when the hub has no database). */
  persistAll() { if (this.hub.db && this.hub.persistNow) this.hub.db.tx(() => this.hub.persistNow()); }

  /**
   * Accept the answer to the run's open execution. Its receipt (who, how, which artifact, the provider turn it came
   * in) and the run's record of the turn are committed before any effect runs: a crash afterwards resumes the
   * effects (resumeExecutions) instead of losing the turn, and the same answer is never accepted twice.
   */
  completeExecution(run, x, step, { by, session, role, message, summary = null, artifactId = null, requestId = null, messageId = null, turn = null, apiTurn = null, git = null }) {
    const now = Date.now();
    const sid = session?.id || null;
    // Everything below is published only once the receipt is committed: a failed write puts it all back, so a retry
    // of the request starts from an execution that is still open (never from a receipt that was never stored).
    const before = { state: x.state, endedAt: x.endedAt, completion: x.completion, effects: x.effects, execution: run.execution, lastMessage: run.lastMessage, history: run.history.slice(), stepMessages: run.stepMessages, apiTurns: run.apiTurns };
    x.state = 'completed'; x.endedAt = now;
    x.completion = { by, at: now, requestId, sessionId: sid, role, summary, artifactId, messageId, turn, chars: message.length, ...(git ? { git } : {}) };
    x.effects = { ...x.effects, state: 'pending', since: now };
    run.execution = this.executionView(x);
    run.lastMessage = message;
    if (apiTurn && sid) run.apiTurns = { ...(run.apiTurns || {}), [sid]: apiTurn };
    this.history(run, { step: step.id, role, sessionId: sid, event: 'message', message: message.slice(0, HISTORY_MESSAGE_MAX), execution: x.id, ...(by === 'api' ? { via: 'api', ...(artifactId ? { artifact: artifactId } : {}) } : {}) });
    // What a later retry of this step's checks reads: the whole turn (checks see all of it), unless it is huge;
    // `chars` says how long it was, so a retry never judges a clipped copy. An API completion's artifact goes with it.
    run.stepMessages = { ...(run.stepMessages || {}), [step.id]: { sessionId: sid, role, cwd: this.cwdOfSession(run, sid) || session?.cwd || null, ts: now, message: message.slice(0, STEP_MESSAGE_MAX), chars: message.length, execution: x.id, ...(x.effects.git ? { git: x.effects.git } : {}), ...(artifactId ? { artifactId } : {}) } };
    try {
      this.hub.db?.tx(() => { this.hub.db.updateExecution(x.id, { state: 'completed', endedAt: now, completion: x.completion, effects: x.effects }); this.hub.db.saveRun(run); });
    } catch (err) {
      Object.assign(x, { state: before.state, endedAt: before.endedAt, completion: before.completion, effects: before.effects });
      run.execution = before.execution; run.lastMessage = before.lastMessage; run.history = before.history; run.stepMessages = before.stepMessages; run.apiTurns = before.apiTurns;
      this.hub.log(`run ${run.id}: the completion of execution ${x.id} could not be recorded (${err.message}); it stays open`);
      throw err;
    }
    this.touch(run);
    return x;
  }

  /**
   * The effects of a completed execution, in stages recorded on it as they land — the checks, then the routing (a
   * review pause, a check gate, the next step or the end) — so a hub restart in the middle resumes at the last
   * recorded stage instead of repeating one: a command check that was running when the hub stopped is recorded
   * as interrupted (result unknown), never run again on its own; a route already recorded is not decided twice.
   * Returns the Stop hook's hold decision.
   */
  async applyEffects(run, x, step, { gen, session, message, recovered = false }) {
    const sid = x.completion.sessionId;
    const role = x.completion.role || this.roleOf(run, sid);
    const dropped = (why) => { this.saveEffects(run, x, { state: 'dropped', at: Date.now(), why }, { sessions: true }); this.hub.log(`run ${run.id}: ${why}; the turn of ${sid} at "${step.id}" is not routed`); return { hold: false }; };
    const done = (outcome, extra = {}) => this.saveEffects(run, x, { state: 'done', at: Date.now(), outcome, ...extra }, { sessions: true });
    let checks;
    if (x.effects.state === 'pending') {
      // One check round at a time per run: a retry still running finishes and is recorded first, so this turn
      // (an approval included) is checked and routed on the settled state.
      if (this.checkLocks.has(run.id)) this.hub.log(`run ${run.id}: ${sid}'s turn waits for the check retry in progress`);
      checks = await this.withCheckLock(run.id, async () => {
        if (this.genOf(run) !== gen || run.status !== 'running') return null;
        const started = x.effects.checksStartedAt;
        if (!started) this.saveEffects(run, x, { checksStartedAt: Date.now() });
        if (['commit','prepare'].includes(step.git) && !x.effects.git) {
          try {
            const git = await validateGitHandoff(x.completion.git || parseGitHandoff(message), run.gitPlan);
            this.collaborations.validateHandoff(run, git);
            if (this.genOf(run) !== gen || run.status !== 'running') return null;
            run.git = git;
            if (run.stepMessages?.[step.id]) Object.assign(run.stepMessages[step.id], { cwd: git.cwd, git });
            this.saveEffects(run, x, { git });
            this.history(run, { event: 'git-handoff', step: step.id, execution: x.id, git, note: `${git.branch} against ${git.base} at ${git.commit.slice(0, 12)}` });
          } catch (err) {
            const seq = ++this.checkState(run).seq;
            const context = { role }; const check = { id: 'git-handoff', label: 'Git handoff', type: 'git-handoff', pass: false, skipped: false, detail: err.message, attempt: `a${seq}`, seq, basis: x.completion.at, context, key: checkKey('git-handoff', 'git-handoff', context) };
            this.recordChecks(run, step, [check], { sessionId: sid, execution: x.id });
            this.saveEffects(run, x, { state: 'checked', checksAt: Date.now() });
            return [check];
          }
        }
        const interrupted = recovered && started ? 'the hub restarted while this check was running: its result is unknown (run it again from the Checks tab if it matters)' : null;
        const res = await this.runChecks(run, step, message, session, { basis: x.completion.at, artifactId: x.completion.artifactId || null, execution: x, interrupted });
        if (['commit','prepare'].includes(step.git) && x.effects.git) { const seq = ++this.checkState(run).seq; const context = { role }; res.unshift({ id: 'git-handoff', label: 'Git handoff', type: 'git-handoff', pass: true, skipped: false, detail: `${x.effects.git.branch} at ${x.effects.git.commit}`, attempt: `a${seq}`, seq, basis: x.completion.at, context, key: checkKey('git-handoff', 'git-handoff', context) }); }
        this.recordChecks(run, step, res, { sessionId: sid, execution: x.id });
        this.saveEffects(run, x, { state: 'checked', checksAt: Date.now() });
        return res;
      });
      if (!checks) return dropped('changed while the turn waited for a check retry');
    } else {
      checks = (run.history.find((h) => h.event === 'checks' && h.execution === x.id) || {}).checks || [];
    }
    if (this.genOf(run) === gen) run.lastChecks = checks;
    if (this.genOf(run) !== gen || run.status !== 'running') return dropped('changed while its checks ran');
    let route = x.effects.route || null;
    if (x.effects.state === 'checked') {
      if (checks.some(c => c.interrupted)) {
        run.status = 'paused'; run.expecting = null; run.checkActivity = null;
        run.gate = { kind: 'check-interrupted', step: step.id, since: Date.now(), executionId: x.id, sessionId: sid, message, checks, checksText: formatChecks(checks) };
        this.bump(run); this.history(run, { event: 'paused', step: step.id, note: 'Check interrupted by a hub restart; retry or waive it in Checks, then continue.' });
        done('check-interrupted'); this.touch(run); return { hold: false };
      }
      // Each transition below is made in memory first and committed by the stage that records it (one transaction
      // with the run's new status and gate), so a restart never finds a finished stage beside a run that did not move.
      if (checks.some((c) => c.workspaceMismatch) || this.workspaceStatus(run, sid)?.matches === false) {
        this.pauseWorkspace(run, step, { fromSession: sid, fromStep: step.id, workspaceRole: role, repeatWorkspaceVisit: true, executionParent: x.id });
        done('workspace-gate');
        return { hold: false };
      }
      this.resetRetries(run, step, checks);
      route = await this.route(run, step, message, checks, { id: sid });
      if (this.genOf(run) !== gen || run.status !== 'running') return dropped('changed while routing');
      if (!route) {
        if (run.status !== 'running') { done('failed'); return { hold: false }; } // route() already failed the run
        // Ending without a route is a successful end too: it waits for a retry in progress and for unresolved failed checks like a terminal step.
        while (this.retrying.has(run.id)) await this.afterRetry(run);
        if (this.genOf(run) !== gen || run.status !== 'running') return dropped('changed while its end waited for a check retry');
        if (this.endBlocked(run, null)) { this.checkGate(run, null, { message, checksText: formatChecks(checks), fromSession: sid, fromStep: step.id }); done('check-gate'); return { hold: false }; }
        this.finishDone(run, step.id); done('ended'); return { hold: false };
      }
      if (checks.some(c => c.type === 'schema' && c.pass === true) && run.lastArtifact?.kind === 'review' && run.lastArtifact.step === step.id && this.gateActive(run, step, run.lastArtifact.value)) {
        const paused = this.pause(run, step, { id: sid }, route, message, checks, x.id);
        done('review-gate', { route });
        return paused;
      }
      this.history(run, { step: step.id, event: 'routed', route, execution: x.id });
      this.saveEffects(run, x, { state: 'routed', route, routedAt: Date.now() });
      this.hub.log(`run ${run.id}: "${step.id}" → "${route.to}" by ${route.by}${route.reason ? ` (${route.reason})` : ''}`);
    }
    // Routed: after a restart the next step may already have been entered (its own execution is open) or not yet;
    // entered without its prompt recorded (the restart came first), the prompt is delivered now, the step not entered again.
    // A visit entered because this turn's block failed its schema check is a format repair.
    const repair = route.retryReason === 'format' || route.by === 'checks' && checks.some((c) => c.type === 'schema' && c.pass === false);
    const handoff = { message, checksText: formatChecks(checks), fromSession: sid, fromStep: step.id, retryReason: route.retryReason || null };
    if (recovered && run.execution && run.execution.id !== x.id && run.execution.step === route.to) {
      const nx = run.execution;
      if (run.history.some((h) => h.execution === nx.id && (h.event === 'delivered' || h.event === 'waiting'))) this.hub.log(`run ${run.id}: "${route.to}" was entered before the restart; not entered again`);
      else {
        this.hub.log(`run ${run.id}: "${route.to}" was entered before the restart but its prompt was not recorded; delivering it`);
        const ns = this.stepOf(run, route.to);
        if (ns && nx.state === 'open') {
          await this.attachGit(run, ns, { ...handoff, executionParent: x.id });
          await this.deliverStep(run, ns, nx.role, nx.sessionId, this.ctxFor(run, ns, handoff), handoff);
        }
      }
    } else await this.enter(run, route.to, { ...handoff, executionKind: repair ? 'repair' : 'visit', executionParent: route.retryReason || repair ? x.id : null });
    done('routed');
    const next = this.stepOf(run, route.to);
    const nextSid = next ? run.bindings[this.resolveRole(run, next, { fromSession: sid })] : null;
    const hold = !!(this.holdsFor(run, sid) && run.status === 'running' && nextSid && nextSid !== sid);
    return { hold };
  }

  /**
   * Is this Stop the lingering end of the provider turn in which the session completed an execution through the
   * API? It is when the Stop belongs to that turn (the provider's turn id when both sides have one, else the
   * session's prompt counter) and either repeats a Stop of that turn already handled while the hub had handed the
   * session nothing new since (same text, same hand-off count: a provider event delivered again, outside the hub's
   * deduplication window) or arrives before the hub handed the session any new instruction within that turn. An
   * instruction handed over inside the turn (blocking Stop-hook feedback, a held hook, the mailbox, the Codex queue)
   * keeps the turn going, and the Stop that follows answers it, whatever its text; a hand-off made in a later turn
   * (at a new prompt) says nothing about the old turn's Stop. Every Stop of the turn is remembered with the hand-off
   * count it arrived at. (Within one turn, a provider event repeated after a hand-off reads like the reply to it.)
   */
  lateStop(run, session, meta, text) {
    const c = run.apiTurns?.[session.id];
    if (!c?.turn || !meta?.turn) return false;
    const byId = !!(c.turn.id && meta.turn.id);
    const belongs = byId ? meta.turn.id === c.turn.id : c.turn.seq != null && c.turn.seq === meta.turn.seq;
    if (!belongs) return false;
    const n = session.handoff?.n || 0;
    const h = crypto.createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
    const seen = Array.isArray(c.seen) ? c.seen.filter((e) => e && typeof e === 'object') : [];
    if (seen.some((e) => e.h === h && e.n === n)) return true;
    run.apiTurns = { ...run.apiTurns, [session.id]: { ...c, seen: [...seen, { h, n }].slice(-8) } };
    this.touch(run);
    const ho = session.handoff;
    const continued = !!ho && ho.n > (c.handoffN || 0) && (byId && ho.turnId ? ho.turnId === c.turn.id : ho.turnSeq === c.turn.seq);
    return !continued;
  }

  /** The completion receipt of an execution, as the API returns it. */
  receiptOf(x) {
    return { executionId: x.id, runId: x.runId, step: x.step, role: x.role, state: x.state, completion: x.completion ? { by: x.completion.by, requestId: x.completion.requestId, at: x.completion.at, sessionId: x.completion.sessionId, artifactId: x.completion.artifactId || null, summary: x.completion.summary || null } : null, effects: x.effects ? { state: x.effects.state, ...(x.effects.route ? { route: x.effects.route } : {}), ...(x.effects.outcome ? { outcome: x.effects.outcome } : {}), ...(x.effects.why ? { why: x.effects.why } : {}) } : null,
      git: x.effects?.git || null, ...(x.effects?.legacyGit ? { legacyGit: x.effects.legacyGit } : {}) };
  }

  /** The execution this role already completed through the API with this requestId (the live one, else its row), or null. */
  priorCompletion(run, role, requestId) {
    const live = this.executions.get(run.id);
    if (live && live.runId === run.id && live.role === role && live.completion?.by === 'api' && live.completion.requestId === requestId) return live;
    return (this.hub.db?.executions?.(run.id) || []).find((e) => e.role === role && e.completion?.by === 'api' && e.completion.requestId === requestId) || null;
  }

  /** Is this execution's instruction withheld until its role verifies its MCP connection (docs/api.md: Holding the first instruction)? */
  awaitingConnect(run, x) {
    if (run.transport !== 'mcp' || !x) return false;
    if (run.awaiting && run.awaiting.stepId === x.step && run.awaiting.role === x.role) return true;
    return !run.capabilities?.[x.role]?.verifiedAt;
  }

  /** The row of one execution of a run, as the API returns it (404 for another run's). */
  execution(runId, xid) {
    const live = this.executions.get(runId);
    const x = live?.id === xid ? live : this.hub.db?.execution?.(xid);
    if (!x || x.runId !== runId) throw apiError(404, 'unknown_execution', `unknown execution ${xid} in run ${runId}`);
    return x;
  }

  /**
   * Complete the run's current execution through the API (the MCP bridge calls this for `agenthub_step_complete`):
   * the answer is a short summary and, where the step takes one, a published artifact. Verified before anything
   * changes: the run is running, the execution is the current one and still open, the role (and session) is the
   * one it was opened for and still holds the binding, the artifact was published for this execution and follows
   * the step's schema. The receipt is committed and acknowledged before the effects (checks, routing, the next
   * prompt) run; a repeat with the same requestId returns the same receipt, whatever happened since.
   */
  async completeByApi(runId, xid, { requestId, role, sessionId = null, artifactId = null, summary = '', git = null } = {}, principal = null) {
    const run = this.run(runId); if (!run) throw apiError(404, 'unknown_run', 'unknown run');
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128) throw apiError(400, 'request_id', 'requestId required: a string (at most 128 characters) that identifies this completion request, reused on a retry');
    if (principal) {
      if (principal.runId !== run.id) throw apiError(403, 'wrong_run', `this session handle belongs to run ${principal.runId}, not ${run.id}`);
      role = principal.role; sessionId = principal.sessionId;
      if (xid == null || xid === '' || xid === 'current') {
        // A retry of a completion already accepted (its answer lost on the way back) gets that receipt, before the
        // role's current execution is even considered: once the run moved on to this role's next step, the retry
        // must not complete that step with the old summary.
        const prior = this.priorCompletion(run, role, requestId);
        if (prior) return { receipt: this.receiptOf(prior), repeated: true };
        xid = run.execution?.state === 'open' && run.execution.role === role ? run.execution.id : null;
        if (!xid) throw apiError(409, 'no_execution', `run ${run.id} is not waiting on the ${role} right now`);
      }
    }
    if (typeof artifactId === 'string' && artifactId.startsWith('probe_')) throw apiError(400, 'probe_not_artifact', `${artifactId} is a preflight probe, not an artifact; publish the artifact and complete the step with its id`);
    const x = this.execution(run.id, String(xid));
    if (x.completion?.by === 'api' && x.completion.requestId === requestId) return { receipt: this.receiptOf(x), repeated: true };
    if (x.state === 'completed') throw apiError(409, 'already_completed', `execution ${x.id} was already completed by another request`, { receipt: this.receiptOf(x) });
    if (x.state !== 'open') throw apiError(409, 'stale_execution', `execution ${x.id} is ${x.state}${x.note ? ` (${x.note})` : ''}`, { current: run.execution?.state === 'open' ? run.execution.id : null, receipt: this.receiptOf(x) });
    if (run.status !== 'running' || run.execution?.id !== x.id || run.expecting?.stepId !== x.step) throw apiError(409, 'stale_execution', `execution ${x.id} is not what run ${run.id} waits on (run ${run.status}${run.execution ? `, current execution ${run.execution.id}` : ''})`, { current: run.execution?.state === 'open' ? run.execution.id : null });
    if (typeof role !== 'string' || !role) throw apiError(400, 'role', 'role required: the flow role completing the step');
    if (role !== x.role) throw apiError(403, 'wrong_role', `execution ${x.id} belongs to the ${x.role}, not the ${role}`);
    const sid = run.bindings[role];
    if (sid !== x.sessionId) throw apiError(409, 'role_reassigned', `the ${role} is no longer the session execution ${x.id} was opened for`);
    if (sessionId != null && sessionId !== sid) throw apiError(403, 'wrong_session', `${sessionId} does not hold the ${role} of run ${run.id}`);
    // In an MCP run the step's instruction is held until the role's probe succeeds: nothing has been asked of the role
    // yet, so there is nothing to complete (and a role whose capability was revoked since must probe again).
    if (this.awaitingConnect(run, x)) throw apiError(409, 'awaiting_connect', `the instruction of "${x.step}" has not been delivered to the ${x.role}: its MCP connection is not verified yet (agenthub_session_probe releases it)`, { connection: { verified: !!run.capabilities?.[x.role]?.verifiedAt, awaiting: run.awaiting?.role === x.role ? run.awaiting.stepId : null } });
    const step = this.stepOf(run, x.step);
    const text = String(summary ?? '').trim();
    if (text.length > 20_000) throw apiError(400, 'summary', 'summary must be at most 20000 characters');
    let rev = null;
    if (artifactId != null) {
      rev = typeof artifactId === 'string' ? this.hub.artifacts?.get(artifactId) : null;
      if (!rev || rev.runId !== run.id) throw apiError(404, 'unknown_artifact', `unknown artifact ${JSON.stringify(artifactId)} in run ${run.id}`);
      if (rev.executionId !== x.id) throw apiError(409, 'artifact_mismatch', `artifact ${rev.id} was published for ${rev.executionId ? `execution ${rev.executionId}` : 'another turn'}, not for ${x.id}`);
      const expected = (step.checks || []).map((id) => run.flow.checks?.[id]).filter((d) => d?.type === 'schema').map((d) => d.schema);
      if (expected.length && !expected.includes(rev.schema)) throw apiError(400, 'schema_mismatch', `step "${step.id}" expects ${expected.join(' or ')}, and ${rev.id} follows ${rev.schema}`);
    }
    if (!text && !rev) throw apiError(400, 'empty', 'summary or artifactId required: say what was done, or name the published artifact');
    if (this.routing.has(run.id)) throw apiError(409, 'busy', 'a turn of this run is being routed; try again when it has settled');
    if (this.entering.has(run.id) && !(await this.waitSettled(run.id, 15_000))) throw apiError(409, 'busy', 'the step prompt is still being delivered; try again in a moment');
    if (run.status !== 'running' || run.execution?.id !== x.id || x.state !== 'open') throw apiError(409, 'stale_execution', `execution ${x.id} is no longer what run ${run.id} waits on`);
    const session = this.hub.sessions[sid] || { id: sid };
    const turn = session.turns ? { seq: session.turns, id: session.turnId || null } : null;
    const message = text || `Completed "${step.label || step.id}" with ${rev.kind} ${rev.id}: ${rev.summary}`;
    const gen = this.genOf(run);
    run.lastArtifact = null;
    this.routing.add(run.id); this.busy(run.id);
    try {
      this.completeExecution(run, x, step, { by: 'api', requestId, session, role, message, git, summary: text || null, artifactId: rev?.id || null, turn, apiTurn: turn ? { executionId: x.id, turn, handoffN: session.handoff?.n || 0, at: Date.now() } : null });
    } catch (err) { this.routing.delete(run.id); this.maybeSettled(run.id); throw apiError(503, 'not_recorded', `the completion could not be recorded (${err.message}); the execution is still open, repeat the request`); }
    this.hub.log(`run ${run.id}: ${role} (${sid}) completed "${step.id}" through the API${rev ? ` with ${rev.kind} ${rev.id}` : ''}`);
    // Acknowledged now that the receipt is committed; the effects follow (GET /api/runs/:id/executions/:xid shows their state).
    this.applyEffects(run, x, step, { gen, session, message })
      .catch((err) => { this.hub.log(`run ${run.id}: the effects of execution ${x.id} failed: ${err.message}`); this.saveEffects(run, x, { state: 'failed', at: Date.now(), error: err.message }); })
      .finally(() => { this.routing.delete(run.id); this.maybeSettled(run.id); });
    return { receipt: this.receiptOf(x) };
  }

  /** Publish an artifact for the run's current execution (POST /api/artifacts): verified like a completion, stored as an immutable revision; the flow does not move. */
  publishArtifact({ runId, executionId, role, sessionId = null, schema, content, parentId = null, idempotencyKey = null } = {}, principal = null) {
    if (principal) {
      runId = principal.runId; role = principal.role; sessionId = principal.sessionId;
      const run0 = this.run(runId);
      if (executionId == null || executionId === '' || executionId === 'current') executionId = run0?.execution?.state === 'open' && run0.execution.role === role ? run0.execution.id : null;
      if (!executionId) throw apiError(409, 'no_execution', `run ${runId} is not waiting on the ${role} right now; nothing to publish for`);
    }
    const run = this.run(runId); if (!run) throw apiError(404, 'unknown_run', `unknown run ${JSON.stringify(runId ?? null)}`);
    if (!this.hub.artifacts || !this.hub.db) throw apiError(503, 'no_store', 'this hub cannot store artifacts');
    if (typeof executionId !== 'string' || !executionId) throw apiError(400, 'execution_id', 'executionId required: the execution you were assigned (GET /api/runs/:id/context?role=…)');
    const x = this.execution(run.id, executionId);
    if (typeof role !== 'string' || !role) throw apiError(400, 'role', 'role required: the flow role publishing the artifact');
    if (role !== x.role) throw apiError(403, 'wrong_role', `execution ${x.id} belongs to the ${x.role}, not the ${role}`);
    if (x.state !== 'open' || run.execution?.id !== x.id || run.status !== 'running') throw apiError(409, 'stale_execution', `execution ${x.id} is ${x.state === 'open' ? 'not what the run waits on' : x.state}; nothing can be published for it`, { current: run.execution?.state === 'open' ? run.execution.id : null });
    if (run.bindings[role] !== x.sessionId) throw apiError(409, 'role_reassigned', `the ${role} is no longer the session execution ${x.id} was opened for`);
    if (sessionId != null && sessionId !== x.sessionId) throw apiError(403, 'wrong_session', `${sessionId} does not hold the ${role} of run ${run.id}`);
    const rev = this.hub.artifacts.publish(run, { schema, content, executionId: x.id, step: x.step, role, sessionId: x.sessionId, source: 'api', parentId, idempotencyKey });
    this.hub.log(`run ${run.id}: ${role} published ${rev.kind} ${rev.id} (${rev.bytes} bytes) for "${x.step}"`);
    return rev;
  }

  /** What a role needs to act (GET /api/runs/:id/context): its current execution and what the step expects, plus exact references to the run's artifacts. */
  runContext(runId, role, principal = null) {
    const run = this.run(runId); if (!run) throw apiError(404, 'unknown_run', 'unknown run');
    if (principal) { if (principal.runId !== run.id) throw apiError(403, 'wrong_run', `this session handle belongs to run ${principal.runId}, not ${run.id}`); role = principal.role; }
    if (typeof role !== 'string' || !Object.hasOwn(run.bindings || {}, role)) throw apiError(400, 'role', `unknown role ${JSON.stringify(role ?? null)} (roles: ${Object.keys(run.bindings || {}).join(', ')})`);
    const x = run.execution?.state === 'open' && run.execution.role === role ? run.execution : null;
    const step = x ? this.stepOf(run, x.step) : null;
    const expects = step ? (step.checks || []).map((id) => run.flow.checks?.[id]).filter((d) => d?.type === 'schema').map((d) => ({ schema: d.schema, strict: d.strict !== false })) : [];
    const a = run.artifacts || {};
    const ref = (e) => (e?.revisionId ? { id: e.revisionId, kind: e.kind, hash: e.hash || null, summary: summaryOf(e.kind, e.value), step: e.step, round: e.round } : null);
    return {
      run: { id: run.id, flowId: run.flowId, name: run.flow?.name || run.flowId, status: run.status, step: run.step, transport: run.transport || 'message', expecting: run.expecting ? { step: run.expecting.stepId, sessionId: run.expecting.sessionId } : null },
      role, sessionId: run.bindings[role] || null,
      ...(run.transport === 'mcp' ? { connection: { verified: !!run.capabilities?.[role]?.verifiedAt, awaiting: run.awaiting?.role === role ? run.awaiting.stepId : null } } : {}),
      execution: x ? { id: x.id, step: x.step, label: step?.label || x.step, round: x.round, kind: x.kind, startedAt: x.startedAt, expects, git: x.git || null, ...(x.legacyGit ? { legacyGit: x.legacyGit } : {}) } : null,
      inputs: { plan: ref(a.plan), design: ref(a.design), review: ref(Array.isArray(a.reviews) ? a.reviews.at(-1) : null) },
    };
  }

  /**
   * Startup: rows an interrupted transition left open are closed; a run that waits on a step without an execution
   * (recorded before executions existed) gets one; artifacts stored on runs before revisions existed are imported
   * under deterministic ids (their execution unknown, the run's record as provenance).
   */
  reconcileExecutions() {
    if (!this.hub.db?.openExecutions) return;
    for (const x of this.hub.db.openExecutions()) {
      const run = this.run(x.runId);
      if (run && run.execution?.id === x.id && (run.status === 'running' || run.status === 'paused')) continue;
      this.hub.db.updateExecution(x.id, { state: 'cancelled', endedAt: Date.now(), note: run ? `left open by an interrupted transition (the run is ${run.status})` : 'its run is not loaded' });
    }
    let changed = 0;
    for (const run of Object.values(this.runs)) {
      if (run.checkActivity) {
        const a = run.checkActivity; run.checkActivity = null;
        if (a.retry) {
          const seq = ++this.checkState(run).seq; const context = { cwd: a.cwd, command: a.command };
          this.recordChecks(run, this.stepOf(run, a.step), [{ id: a.id, label: a.label, type: a.type, pass: null, skipped: false, interrupted: true, detail: 'The hub restarted during this manual retry; its result is unknown.', attempt: `a${seq}`, seq, basis: a.startedAt, startedAt: a.startedAt, endedAt: Date.now(), context, key: checkKey(a.id, a.type, context) }], { retry: true });
        }
        changed += 1;
      }
      if (run.status === 'running' && run.expecting && !run.execution) {
        const step = this.stepOf(run, run.expecting.stepId);
        if (step && !step.terminal && !step.parallel && !step.userChoice) { this.openExecution(run, step, this.roleOf(run, run.expecting.sessionId) || step.role, run.expecting.sessionId, { note: 'opened at startup: this visit was recorded before step executions existed' }); changed += 1; }
      }
      changed += this.importLegacyArtifacts(run);
      const legacyFor = entry => {
        const xid = entry?.executionId || entry?.id;
        return (xid ? this.hub.db.execution?.(xid)?.effects?.legacyGit : null)
          || run.history?.find(h => h.legacyGit && (xid && h.execution === xid || entry?.snapshotId && (h.snapshot === entry.snapshotId || h.snapshotId === entry.snapshotId)))?.legacyGit;
      };
      for (const entry of [run.execution, run.gate, ...(run.artifacts?.reviews || [])].filter(Boolean)) {
        if (entry.git || entry.legacyGit) continue;
        const legacyGit = legacyFor(entry);
        if (legacyGit) { entry.legacyGit = legacyGit; changed++; }
      }
    }
    if (changed) this.hub.save();
  }

  /** Revisions for the artifacts a run recorded before revisions existed (idempotent: deterministic ids). Returns how many entries were linked. */
  importLegacyArtifacts(run) {
    const A = this.hub.artifacts; const a = run.artifacts;
    if (!A || !this.hub.db || !a) return 0;
    let n = 0;
    const one = (entry) => {
      if (!entry || entry.revisionId || !entry.value || typeof entry.value !== 'object') return;
      try {
        let parentId = null;
        if (entry.original && typeof entry.original === 'object') { const o = A.importLegacy(run, entry, entry.original, { variant: 'original' }); entry.originalRevisionId = o.id; parentId = o.id; }
        const rev = A.importLegacy(run, entry, entry.value, { parentId, audit: entry.editedBy ? { action: 'edited', by: entry.editedBy, edits: entry.edits || null } : null });
        entry.revisionId = rev.id; entry.hash = rev.hash; entry.bytes = rev.bytes; n += 1;
      } catch (err) { this.hub.log(`run ${run.id}: a stored ${entry.kind} could not be imported as a revision: ${err.message}`); }
    };
    one(a.plan); one(a.design);
    for (const r of Array.isArray(a.reviews) ? a.reviews : []) one(r);
    return n;
  }

  /** A legacy source-drift gate adds no decision now. Preserve and route its submitted review. */
  async retireSourceGates() {
    for (const run of Object.values(this.runs)) {
      if (run.status !== 'paused' || run.gate?.kind !== 'evidence') continue;
      const g = run.gate, step = this.stepOf(run, g.step);
      if (!step || !g.route?.to) { this.fail(run, 'The retired source gate has no recorded review route; the review remains in History.'); continue; }
      this.endCheckGate(run, 'source-gate-retired');
      run.gate = null; run.status = 'running'; run.lastArtifact = g.artifact || run.lastArtifact; this.bump(run);
      this.history(run, { event: 'source-gate-retired', step: step.id, execution: g.executionId, note: 'Source-change pauses were removed. Continuing with the submitted review and its existing human-review setting.' });
      if (run.lastArtifact?.kind === 'review' && this.gateActive(run, step, run.lastArtifact.value)) this.pause(run, step, { id: g.sessionId }, g.route, g.message, g.checks, g.executionId);
      else await this.enter(run, g.route.to, { message: g.message, checksText: g.checksText, fromSession: g.sessionId, fromStep: step.id, retryReason: g.route.retryReason || (this.stepOf(run, g.route.to)?.retry?.findings ? 'findings' : null) });
      this.persistAll(); this.touch(run);
    }
  }

  /** After a restart: continue the effects of completed executions that were not recorded as finished (once the hub listens). */
  async resumeExecutions() {
    await this.retireSourceGates();
    const pending = this.hub.db?.pendingExecutions?.() || [];
    for (const x of pending) {
      const run = this.run(x.runId);
      const step = run ? this.stepOf(run, x.step) : null;
      const current = run?.execution?.id === x.id;
      const entered = !current && x.effects.state === 'routed' && run?.execution?.step === x.effects.route?.to;
      if (!run || !step) { this.hub.db.updateExecution(x.id, { effects: { ...x.effects, state: 'dropped', at: Date.now(), why: 'its run or step is not loaded' } }); continue; }
      if (run.status !== 'running' || !(current || entered)) { this.saveEffects(run, x, { state: 'dropped', at: Date.now(), why: run.status !== 'running' ? `the run is ${run.status}` : 'the run moved on' }); continue; }
      if (current) this.executions.set(run.id, x);
      const src = run.stepMessages?.[x.step];
      const message = src && src.execution === x.id ? src.message : (x.completion.summary || run.lastMessage || '');
      const session = this.hub.sessions[x.completion.sessionId] || { id: x.completion.sessionId, cwd: src?.cwd || null };
      const stage = x.effects.state === 'pending' ? (x.effects.checksStartedAt ? 'its checks were running' : 'before its checks ran') : x.effects.state === 'checked' ? 'before it was routed' : 'while its next step was entered';
      this.hub.log(`run ${run.id}: resuming the effects of execution ${x.id} ("${x.step}"): the hub restarted ${stage}`);
      this.history(run, { step: x.step, event: 'resumed', kind: 'effects', execution: x.id, note: `the hub restarted ${stage}; continuing` });
      this.routing.add(run.id); this.busy(run.id);
      try { await this.applyEffects(run, x, step, { gen: this.genOf(run), session, message, recovered: true }); }
      catch (err) { this.hub.log(`run ${run.id}: resuming execution ${x.id} failed: ${err.message}`); this.saveEffects(run, x, { state: 'failed', at: Date.now(), error: err.message }); }
      finally { this.routing.delete(run.id); this.maybeSettled(run.id); }
    }
  }

  // ------------------------------------------------------------------ human gate
  /** A step's gate is on when its param has one of the listed values (or is truthy when no list is given). */
  gateActive(run, step, artifact = null) {
    const g = step.gate; if (!g || artifact?.verdict === 'blocked') return false;
    if (g === true) return true;
    const v = run.params?.[g.param];
    const on = Array.isArray(g.values) ? g.values.includes(String(v)) : (v === true || v === 'true' || v === 'on' || v === 'all' || v === 'yes' || v === 'findings');
    if (!on) return false;
    // "findings" modes pause only when there is something to act on: a non-approving verdict or at least one item.
    if (/findings$/.test(String(v)) && artifact) return artifact.verdict !== 'approve' || (Array.isArray(artifact.items) && artifact.items.length > 0);
    return true;
  }

  /** Hold the run at a validated review so the owner can amend, drop or add items before anything is passed on. */
  pause(run, step, session, route, message, checks, executionId = null) {
    const art = run.lastArtifact.value;
    const items = Array.isArray(art.items) ? art.items.length : 0;
    const x = executionId ? (() => { try { return this.execution(run.id, executionId); } catch { return null; } })() : null;
    run.status = 'paused'; run.expecting = null;
    if (step.gate?.step) run.step = step.gate.step;
    run.gate = { step: step.id, sessionId: session.id, role: this.roleOf(run, session.id), since: Date.now(), route, executionId, artifactId: run.lastArtifact.revisionId || null, message: (message || '').slice(0, 20_000), checks: Array.isArray(checks) ? checks : [], checksText: formatChecks(checks), original: structuredClone(art), review: structuredClone(art), git: x?.effects?.git || null, ...(x?.effects?.legacyGit ? { legacyGit: x.effects.legacyGit } : {}) };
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
    const names = blockers.map((f) => `${f.label} (${f.step}${f.interrupted ? ', result unknown' : ''})`).join(', ');
    const label = blockers.some(f => f.interrupted) ? 'check result(s)' : 'failed check(s)';
    this.history(run, { step: from, event: 'paused', kind: 'checks', note: `"${target.label || target.id}" waits: ${blockers.length} ${label} unresolved: ${names}` });
    this.hub.log(`run ${run.id}: "${target.id || 'end'}" held back by ${blockers.length} unresolved ${label}`);
    this.hub.alert({ level: blockers.every(f => f.interrupted) ? 'info' : 'warn', runId: run.id, title: `Run ${run.id} cannot finish: ${blockers.length} ${label} unresolved`, detail: `${names}. Retry the checks, or waive each unresolved result with a reason, then continue to ${target.label || target.id}.`, key: `checks-gate:${run.id}:${run.gate.since}` });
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

  /** A check or evidence gate ended (continued, accepted, advanced past or stopped): its alert is over. */
  endCheckGate(run, by) {
    const g = run.gate;
    if (g?.kind === 'checks') this.hub.resolveAlerts?.((a) => a.runId === run.id && a.key === `checks-gate:${run.id}:${g.since}`, { by });
    if (g?.kind === 'evidence') this.hub.resolveAlerts?.((a) => a.runId === run.id && a.key === `evidence-gate:${run.id}:${g.since}`, { by });
  }

  /** pass: the edited review goes on as if the reviewer had sent it; approve: verdict set to approve; return: back to the reviewer with a note; continue: a check gate's pending step. */
  async resolveGate(id, body = {}) {
    const { action = 'pass', review = null, note = '', since = null } = body || {};
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (run.status !== 'paused' || !run.gate) throw Object.assign(new Error('run is not paused at a review'), { status: 409 });
    if (run.gate.kind === 'specialists') return this.specialists.resolve(run, body);
    if (since !== null && since !== run.gate.since) throw conflict('this review pause has changed; refresh before submitting');
    this.notRetrying(run);
    if (run.gate.kind === 'workspace') {
      if (action !== 'continue') throw badRequest('correct the desktop workspace, then continue');
      this.hub.syncRegistry?.(); // Retry reads the app's current folder, without waiting for a hook or polling tick.
      const mismatches = this.workspaceMismatches(run);
      if (mismatches.length) {
        run.gate.mismatches = mismatches;
        this.touch(run);
        throw conflict(this.workspaceMismatchText(mismatches));
      }
      const g = run.gate;
      run.gate = null; run.status = 'running'; this.bump(run);
      this.history(run, { step: g.step, event: 'resumed', kind: 'workspace', note: 'desktop workspaces now match their requested folders' });
      await this.enter(run, g.step, { ...g.extra, message: run.lastMessage || '', checksText: formatChecks(run.lastChecks || []) });
      this.touch(run); return run;
    }
    if (run.gate.kind === 'check-interrupted') {
      if (action !== 'continue') throw badRequest('Retry or waive the interrupted checks, then continue');
      const g = run.gate; const step = this.stepOf(run, g.step);
      const original = g.checks || run.history.find(h => h.event === 'checks' && h.execution === g.executionId)?.checks || [];
      const retries = run.history.filter(h => h.event === 'checks' && h.step === step.id && h.retry && h.ts >= g.since).flatMap(h => h.checks);
      const state = this.checkState(run);
      const checks = original.map(c => {
        const latest = retries.findLast(r => r.id === c.id && r.key === c.key && !r.cancelled && (!r.skipped || r.lenient)) || c;
        const waived = state.items[latest.key]?.closed.some(f => f.attempt === latest.attempt && f.resolution?.by === 'waiver');
        return latest.interrupted && waived ? { ...latest, pass: null, skipped: true, interrupted: false, waived: true, detail: 'Unknown result waived by the owner.' } : latest;
      });
      if (checks.some(c => c.interrupted)) throw conflict('Retry or waive all interrupted checks first');
      this.resetRetries(run, step, checks);
      const route = await this.route(run, step, g.message, checks, { id: g.sessionId });
      if (!route) throw conflict('No route after the check retry');
      run.gate = null; run.status = 'running'; run.lastChecks = checks; this.bump(run);
      if (checks.some(c => c.type === 'schema' && c.pass === true) && run.lastArtifact?.kind === 'review' && run.lastArtifact.step === step.id && this.gateActive(run, step, run.lastArtifact.value)) {
        this.pause(run, step, { id: g.sessionId }, route, g.message, checks, g.executionId);
        this.touch(run); return run;
      }
      this.history(run, { event: 'routed', step: step.id, route, execution: g.executionId, note: 'continued after retrying interrupted checks' });
      await this.enter(run, route.to, { message: g.message, checksText: formatChecks(checks), fromStep: step.id, fromSession: g.sessionId, retryReason: route.retryReason, executionParent: g.executionId });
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
      run.step = step.id;
      run.expecting = { stepId: step.id, sessionId: sid, listen: (step.listen || [g.role]).map((r) => run.bindings[r]).filter(Boolean), since: Date.now() };
      const nx = this.openExecution(run, step, g.role, sid, { kind: 'returned', parentId: g.executionId || null, note: noteText ? 'the owner returned the review with a note' : 'the owner returned the review' });
      let prior = null; if (g.executionId) { try { prior = this.execution(run.id, g.executionId); } catch { prior = null; } }
      this.inheritGit(run, nx, prior); // the reviewer looks at the same code again
      this.history(run, { step: step.id, event: 'returned', sessionId: sid, execution: run.execution?.id || null, note: noteText || 'returned to the reviewer' });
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
    const last = run.artifacts?.reviews?.at(-1);
    // The owner's version is a revision of its own, after the reviewer's: the original stays, the decision about every item is recorded.
    let rev = null;
    if (this.hub.artifacts && this.hub.db) {
      const items = {};
      for (const k of o.keys()) items[k] = e.has(k) ? (isDeepStrictEqual(o.get(k), e.get(k)) ? 'kept' : 'changed') : 'dropped';
      for (const k of e.keys()) if (!o.has(k)) items[k] = 'added';
      try { rev = this.hub.artifacts.publish(run, { schema: 'review.v1', content: value, executionId: g.executionId || null, step: step.id, role: null, sessionId: null, source: 'owner', parentId: g.artifactId || (last?.step === step.id ? last.revisionId : null) || null, audit: { action, by: 'owner', note: noteText || null, edits, items, verdict: { from: g.original.verdict, to: value.verdict } } }); }
      catch (err) { this.hub.log(`run ${run.id}: the owner's review could not be stored as a revision: ${err.message}`); }
    }
    run.lastArtifact = { kind: 'review', step: step.id, ...(rev ? { revisionId: rev.id } : {}), value };
    if (last && last.step === step.id) Object.assign(last, { original: g.original, originalRevisionId: last.revisionId || null, ...(rev ? { revisionId: rev.id, hash: rev.hash, bytes: rev.bytes } : {}), value, verdict: value.verdict, items: value.items.length, edits, editedBy: 'owner' });
    this.history(run, { step: step.id, event: 'resumed', ...(rev ? { artifact: rev.id } : {}), note: `${action}: ${edits.removed} removed, ${edits.changed} changed, ${edits.added} added${noteText ? '; note added' : ''}` });
    // Routed exactly as the reviewer's turn would be (field map, visit and round budgets): the owner amends the review, never its limits.
    const computed = await this.route(run, step, g.message, Array.isArray(g.checks) ? g.checks : [], { id: g.sessionId });
    if (!computed) throw Object.assign(new Error(`no route from ${step.id} for verdict ${value.verdict}`), { status: 409 });
    const route = { ...computed, by: 'owner', reason: `${action}: ${computed.by}${computed.reason ? ` (${computed.reason})` : ''}` };
    this.history(run, { step: step.id, event: 'routed', route });
    this.hub.log(`run ${run.id}: owner ${action} at "${step.id}" → "${route.to}"`);
    await this.enter(run, route.to, { message: g.message, checksText: g.checksText, fromSession: g.sessionId, fromStep: step.id, ownerNote: noteText, retryReason: computed.retryReason || (this.stepOf(run, route.to)?.retry?.findings && run.visits[route.to] ? 'findings' : null) });
    this.touch(run); return run;
  }

  /** The run's current check status (server/flows/checks.mjs), inferred once from the history for runs recorded before it existed. */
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
    return `Desktop workspace mismatch: ${mismatches.map((m) => `${m.role} requested ${m.requested}, app reports ${m.reported}`).join('; ')}. Open the requested folder in each affected app, then retry the workspace check.`;
  }

  pauseWorkspace(run, step, extra = {}) {
    const mismatches = this.workspaceMismatches(run);
    const current = this.currentExecution(run);
    const prior = extra.repeatWorkspaceVisit && current?.step === step.id ? current.effects?.feedback || {} : {};
    // A repeated visit resumes its original handoff, including its repair prompt and source review.
    const feedback = extra.repeatWorkspaceVisit ? { ...extra, ...prior, workspaceRole: extra.workspaceRole, repeatWorkspaceVisit: true } : extra;
    run.status = 'paused'; run.expecting = null; run.step = step.id;
    // Resume from the run's retained message/checks rather than duplicating large payloads in every gate event.
    const resume = { fromSession: feedback.fromSession || null, fromStep: feedback.fromStep || null,
      workspaceRole: feedback.workspaceRole || null, repeatWorkspaceVisit: !!feedback.repeatWorkspaceVisit,
      retryReason: feedback.retryReason || current?.effects?.retryReason || null,
      executionKind: feedback.executionKind || (current?.kind === 'repair' ? 'repair' : null),
      executionParent: feedback.executionParent || current?.parentId || null, executionNote: feedback.executionNote || null };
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
  recordChecks(run, step, checks, { sessionId = null, retry = false, note, execution = null } = {}) {
    if (!checks.length) return [];
    const entry = { ts: Date.now(), step: step.id, sessionId, event: 'checks', checks, ...(execution ? { execution } : {}), ...(retry ? { retry: true, note: note || 'manual retry' } : {}) };
    run.history.push(entry);
    if (run.history.length > 500) run.history.splice(0, run.history.length - 500);
    const changes = applyChecks(this.checkState(run), entry, { retry });
    for (const ch of changes) {
      if (ch.type === 'opened') {
        const c = checks.find((x) => x.attempt === ch.failure.attempt) || {};
        this.hub.alert({ level: c.interrupted ? 'info' : 'warn', runId: run.id, sessionId, title: c.interrupted ? `Check "${ch.item.label}" result is unknown in run ${run.id}` : `Check "${ch.item.label}" failed in run ${run.id}`, detail: (c.detail || '').split('\n').slice(0, 3).join(' '), key: `check:${run.id}:${ch.failure.attempt}`, check: { key: ch.item.key, checkId: ch.item.id, attempt: ch.failure.attempt, step: step.id } });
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
    let inferred = 0, normalized = 0;
    for (const run of Object.values(this.runs)) {
      if (!run.checkState?.items) inferred += 1;
      const state = this.checkState(run);
      const interrupted = new Set((run.history || []).filter(h => h.event === 'checks').flatMap(h => (h.checks || []).flatMap((c, i) => c?.interrupted ? [attemptIdOf(h, c, i)] : [])));
      for (const item of Object.values(state.items)) {
        if (interrupted.has(item.last?.attempt) && item.last.verdict !== 'unknown') { item.last.verdict = 'unknown'; normalized++; }
        for (const result of [item.open, ...item.closed].filter(Boolean)) if (interrupted.has(result.attempt) && !result.interrupted) { result.interrupted = true; result.verdict = 'unknown'; normalized++; }
      }
      for (const item of Object.values(state.items)) for (const f of item.closed) this.resolveCheckAlerts(run, item, f, f.resolution);
    }
    if (inferred || normalized) this.hub.save(); // inferred states and corrected legacy interruption labels persist
  }

  /** `contexts`: checkId -> { cwd, command } to run a shell / git-clean check exactly where an earlier attempt ran (a retry). */
  /** `basis`: when the message the message checks read was written (a retry re-reads an older one); command checks use their start. */
  /** `artifactId`: the turn was completed through the API with that published revision, which the schema checks judge instead of the message; `interrupted`: command checks are not run (the hub restarted while they ran) and record this text as their unknown result. */
  async runChecks(run, step, message, session, { retry = false, only = null, role = null, contexts = {}, basis = null, artifactId = null, execution = null, interrupted = null, git = execution?.effects?.git || null } = {}) {
    const results = [];
    const generation = this.genOf(run);
    const state = this.checkState(run);
    const who = role || this.roleOf(run, session?.id) || this.resolveRole(run, step, { fromSession: session?.id });
    for (const id of step.checks || []) {
      if (this.genOf(run) !== generation) break; // stop/advance cancels the remaining commands as well
      if (only && !only.includes(id)) continue;
      const def = run.flow.checks?.[id];
      const t0 = Date.now();
      const seq = ++state.seq; // taken when the attempt starts: a slower older attempt never overrides a newer one
      const command = def?.type === 'shell' || def?.type === 'git-clean';
      // verifies: a command check runs in a working tree as it is now (`workspace`); a message check judges the recorded turn (`message`).
      const res = { startedAt: t0, ...(!command && git?.commit ? { commit: git.commit } : {}), id, label: def?.label || id, type: def?.type, pass: null, skipped: false, detail: '', ms: 0, attempt: `a${seq}`, seq, basis: command ? t0 : (basis || t0), round: run.visits[step.id] || 0, context: { role: who }, ...(def ? { verifies: command ? 'workspace' : 'message' } : {}) };
      const keyed = () => { res.key = checkKey(id, res.type, res.context); };
      if (!def) { res.skipped = true; res.detail = 'unknown check'; keyed(); results.push(res); continue; }
      const ctx = this.ctxFor(run, step, { message, git });
      const commitMatches = async cwd => {
        // The owner's manual retry explicitly tests today's checkout, not the earlier handoff.
        if (retry) { const head = await headOf(cwd); if (head?.commit) res.commit = head.commit; return true; }
        if (!git?.commit) return true;
        const head = await headOf(cwd);
        if (head?.commit === git.commit) { res.commit = git.commit; return true; }
        res.skipped = true; res.commitMismatch = true;
        res.detail = `Check not run: checkout HEAD ${head?.commit || 'unavailable'} differs from selected review commit ${git.commit}. Run verification in a checkout of that commit, then retry; AgentHub does not switch branches.`;
        return false;
      };
      try {
        if (def.type === 'shell') {
          const cmd = contexts[id]?.command || render(def.command, ctx).trim();
          const cwd = contexts[id]?.cwd || render(def.cwd || '', ctx) || this.cwdOfSession(run, session?.id) || session?.cwd;
          res.context = { cwd: canonicalDir(cwd), command: cmd }; keyed();
          const mismatches = this.workspaceMismatches(run).filter((m) => m.sessionId === session?.id);
          if (interrupted) { res.interrupted = true; res.detail = interrupted; }
          else if (mismatches.length) { res.skipped = true; res.workspaceMismatch = true; res.detail = this.workspaceMismatchText(mismatches); }
          else if (!cmd) { if (def.required) res.pass = false; else res.skipped = true; res.detail = def.required ? 'A final verification command is required; configure testCommand for this flow.' : def.skipIfEmpty ? 'No tests configured' : 'empty command'; }
          else if (!cwd || !fs.existsSync(cwd)) { res.pass = false; res.detail = `cwd missing: ${cwd}`; }
          else if (!await commitMatches(cwd)) { /* no result from another commit */ }
          else { const r = await this.runCommandCheck(run, step, res, cmd, cwd, (def.timeoutSec || 300) * 1000, { retry, execution }); res.pass = r.cancelled ? null : r.code === 0; res.skipped = !!r.cancelled; res.cancelled = !!r.cancelled; res.detail = r.cancelled ? 'Check cancelled.' : `$ ${cmd}\nexit ${r.code}${r.timedOut ? ' (timed out)' : ''}\n${r.output.slice(-1500)}`; }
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
          const ex = artifactId ? null : extractJson(message);
          if (!schema) { res.skipped = true; res.detail = `unknown schema ${def.schema}`; }
          else if (artifactId) {
            // Completed through the API with a published revision: that stored content is what is judged, never the message.
            const rev = this.hub.artifacts?.get(artifactId, { content: true });
            if (!rev) { res.pass = false; res.detail = `artifact ${artifactId} is not stored on this hub`; }
            else if (rev.schema !== def.schema) { res.pass = false; res.detail = `artifact ${rev.id} follows ${rev.schema}, not ${def.schema}. Publish a ${def.schema} artifact and complete the step with it.`; }
            else {
              const errs = [...validateArtifact(schema, rev.content), ...consistency(schema.kind, rev.content), ...collaborationPlanErrors(run, step, rev.content)];
              res.artifact = rev.id;
              if (errs.length) { res.pass = false; res.detail = `${def.schema} (artifact ${rev.id}): ${errs.length} problem(s)\n${errs.map((e) => `${e.path}: ${e.message}`).join('\n')}`; }
              else { res.pass = true; if (!retry) this.recordArtifact(run, step, session, schema.kind, rev.content, rev, { execution }); res.detail = `${def.schema} ok (artifact ${rev.id})${schema.kind === 'review' ? ` — ${rev.content.verdict}, ${(rev.content.items || []).length} item(s)` : schema.kind === 'plan' ? ` — ${(rev.content.steps || []).length} step(s)` : ''}`; }
            }
          } else if (!ex) {
            if (def.strict === false && (!def.fallbackPattern || matchesVerdict(def.fallbackPattern, 'i', message))) { res.skipped = true; res.lenient = true; res.detail = `no \`\`\`json block in the message (lenient: not required)`; }
            else { res.pass = false; res.detail = `no \`\`\`json block found. End the message with one fenced json block that follows ${def.schema}.`; }
          } else if (ex.error) {
            res.pass = false; res.detail = `${ex.error}. Resend the complete ${def.schema} block; it is the final fenced block that counts.`;
          } else {
            const errs = [...validateArtifact(schema, ex.value), ...consistency(schema.kind, ex.value), ...collaborationPlanErrors(run, step, ex.value)];
            if (errs.length) { res.pass = false; res.detail = `${def.schema}: ${errs.length} problem(s)\n${errs.map((e) => `${e.path}: ${e.message}`).join('\n')}`; }
            else {
              res.pass = true;
              if (!retry) { const entry = this.storeArtifact(run, step, session, schema.kind, ex.value, { executionId: execution?.id || null, messageId: execution?.completion?.messageId ?? null, execution }); if (entry.revisionId) res.artifact = entry.revisionId; }
              res.detail = `${def.schema} ok${res.artifact ? ` (artifact ${res.artifact})` : ''}${schema.kind === 'review' ? ` — ${ex.value.verdict}, ${(ex.value.items || []).length} item(s)` : schema.kind === 'plan' ? ` — ${(ex.value.steps || []).length} step(s)` : ''}`;
            }
          }
        } else if (def.type === 'git-clean') {
          const cwd = contexts[id]?.cwd || render(def.cwd || '', ctx) || this.cwdOfSession(run, session?.id) || session?.cwd;
          res.context = { cwd: canonicalDir(cwd) }; keyed();
          const mismatches = this.workspaceMismatches(run).filter((m) => m.sessionId === session?.id);
          if (interrupted) { res.interrupted = true; res.detail = interrupted; }
          else if (mismatches.length) { res.skipped = true; res.workspaceMismatch = true; res.detail = this.workspaceMismatchText(mismatches); }
          else if (!cwd || !fs.existsSync(cwd)) { res.pass = false; res.detail = `cwd missing: ${cwd}`; }
          else if (!await commitMatches(cwd)) { /* no result from another commit */ }
          else {
            const r = await this.runCommandCheck(run, step, res, 'git status --porcelain', cwd, 20_000, { retry, execution });
            if (r.cancelled) { res.cancelled = true; res.skipped = true; res.pass = null; res.detail = 'Check cancelled.'; }
            else if (r.code !== 0) { res.skipped = true; res.pass = null; res.detail = `git status failed (exit ${r.code}): ${r.output.slice(0, 300)}`; }
            else { res.pass = r.output.trim() === ''; res.detail = r.output.trim() ? `uncommitted:\n${r.output.slice(0, 800)}` : 'clean'; }
          }
        } else { keyed(); res.skipped = true; res.detail = `unsupported type ${def.type}`; }
      } catch (err) { if (!res.key) keyed(); res.pass = false; res.detail = err.message; }
      if (run.status === 'stopped' && this.genOf(run) !== generation) { res.pass = null; res.skipped = true; res.cancelled = true; res.detail = 'Check cancelled.'; }
      res.endedAt = Date.now(); res.ms = res.endedAt - t0;
      results.push(res);
    }
    return results;
  }

  /** The same durable activity drives automatic checks and manual retries in every client. */
  async runCommandCheck(run, step, result, command, cwd, timeout, { retry, execution }) {
    const controller = new AbortController();
    this.checkControllers.set(run.id, controller);
    run.checkActivity = { step: step.id, id: result.id, label: result.label, type: result.type, command, cwd: canonicalDir(cwd), startedAt: Date.now(), attempt: result.attempt, executionId: execution?.id || null, retry, commit: result.commit || null };
    this.persistAll(); this.touch(run);
    try { return await runShell(command, cwd, timeout, controller.signal); }
    finally {
      if (this.checkControllers.get(run.id) === controller) this.checkControllers.delete(run.id);
      if (run.checkActivity?.attempt === result.attempt) { run.checkActivity = null; this.persistAll(); this.touch(run); }
    }
  }

  resetRetries(run, step, checks) {
    run.retries ||= {}; run.retries[step.id] ||= {};
    for (const [reason, types] of [['tests', ['shell','git-clean']], ['format', ['schema']], ['handoff', ['git-handoff']]]) {
      const relevant = checks.filter(c => types.includes(c.type));
      if (relevant.length && !relevant.some(c => c.pass === false || c.interrupted)) run.retries[step.id][reason] = 0;
    }
  }

  async route(run, step, text, checks, speaker) {
    const r = step.route || {};
    const ctx = this.ctxFor(run, step, { message: text });
    const visits = step.retry ? (run.rounds?.[step.id] || run.visits[step.id] || 0) : run.visits[step.id] || 0;
    const maxVisits = Number(render(String(step.maxVisits ?? ''), ctx)) || 0;
    // An artifact was present but invalid: the format must be repaired first; a verdict regex or the LLM must not approve over it.
    const schemaFailed = checks.some((c) => c.type === 'schema' && c.pass === false);
    if (!schemaFailed && run.lastArtifact?.step === step.id && run.lastArtifact.value?.verdict === 'blocked' && r.field?.path === 'verdict' && r.field.map?.blocked) return { to: r.field.map.blocked, by: 'field', reason: 'verdict = blocked' };
    const reason = checks.some(c => c.type === 'git-handoff' && c.pass === false) ? 'handoff' : schemaFailed ? 'format' : checks.some(c => ['shell','git-clean'].includes(c.type) && c.pass === false) ? 'tests' : null;
    if (reason && step.retry?.[reason]) {
      const limit = step.retry[reason].max ?? 3; const used = run.retries?.[step.id]?.[reason] || 0;
      return used >= limit ? { to: step.onExhausted || 'exhausted', by: 'exhausted', reason: `${reason} repair limit (${limit}) reached` } : { to: step.id, by: 'checks', retryReason: reason, reason: formatChecks(checks.filter(c => c.pass === false)) };
    }
    const checkRoute = () => {
      const ran = checks.filter(c => !c.skipped), failed = ran.filter(c => c.pass === false);
      if (failed.length && r.checks?.any_fail) return { to: r.checks.any_fail, by: 'checks', reason: `failed: ${failed.map(c => c.label).join(', ')}` };
      if (ran.length && !failed.length && r.checks?.all_pass) return { to: r.checks.all_pass, by: 'checks', reason: 'all checks passed' };
      return null;
    };
    let d = r.checksFirst ? checkRoute() : null;
    if (!d && r.bySpeaker) { const role = this.roleOf(run, speaker.id); if (role && r.bySpeaker[role]) d = { to: r.bySpeaker[role], by: 'speaker', reason: `${role} spoke` }; }
    const currentArtifact = !schemaFailed && !checks.some(c => c.type === 'schema' && c.skipped) && run.lastArtifact?.step === step.id ? run.lastArtifact.value : null;
    if (!d && r.field && currentArtifact) {
      const v = lookup(currentArtifact, r.field.path);
      const to = v !== undefined && v !== null ? r.field.map[String(v)] : undefined;
      if (to) d = { to, by: 'field', reason: `${r.field.path} = ${JSON.stringify(v)}` };
    }
    if (!d && !schemaFailed && Array.isArray(r.verdict)) {
      for (const v of r.verdict) if (matchesVerdict(v.pattern, v.flags || 'i', text, currentArtifact)) { d = { to: v.to, by: 'verdict', reason: `matched /${v.pattern}/` }; break; }
    }
    if (!d) d = checkRoute();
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
    if (this.stepOf(run, d.to)?.retry?.findings && run.visits[d.to] && !['exhausted','checks'].includes(d.by)) d.retryReason = 'findings';
    return d;
  }

  stop(id, reason = 'stopped by user') {
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (run.status !== 'running' && run.status !== 'starting' && run.status !== 'paused') return run;
    const wasStarting = run.status === 'starting';
    this.endCheckGate(run, 'stopped');
    run.gate = null;
    if (wasStarting) { clearTimeout(this.launchTimers.get(run.id)); this.launchTimers.delete(run.id); }
    this.closeExecution(run, 'cancelled', reason);
    run.status = 'stopped'; run.outcome = 'stopped'; run.endedAt = Date.now(); run.expecting = null;
    this.bump(run);
    this.history(run, { event: 'stopped', note: reason });
    this.hub.log(`run ${run.id}: ${reason}`);
    // Stopped before it ever started: nothing the launched sessions did belongs to a user; do not leave them running unbound.
    if (wasStarting) this.killLaunched(run, `run stopped while starting (${reason})`);
    return this.finish(run);
  }

  async advance(id, stepId) {
    if (this.run(id)?.flow.specialists) throw apiError(409, 'specialists', 'Specialist review advances from the reviewers\' results and your decision; stop the run to end it');
    if (this.run(id)?.flow.collaboration) throw apiError(409, 'collaboration', 'Cooperative stages and bindings follow the task graph; stop the run to change them');
    if (this.run(id)?.flow.comparison) throw apiError(409, 'comparison', 'Comparison stages advance from worker results and your explicit choice');
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (run.status !== 'running' && run.status !== 'paused') throw Object.assign(new Error('run is not running'), { status: 409 });
    const step = this.stepOf(run, stepId); if (!step) throw Object.assign(new Error('unknown step'), { status: 400 });
    if (step.human) throw badRequest('Human stages are entered by their review gate, not as agent steps');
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
    this.closeExecution(run, 'cancelled', `advanced by user to "${stepId}"`);
    this.bump(run);
    this.history(run, { step: run.step, event: 'routed', route: { to: stepId, by: 'manual', reason: 'advanced by user' } });
    await this.enter(run, stepId, { message: run.lastMessage || '', checksText: formatChecks(run.lastChecks || []), fromSession: run.expecting?.sessionId || null, fromStep: run.step });
    return run;
  }

  swap(id, a, b) {
    if (this.run(id)?.flow.specialists) throw apiError(409, 'specialists', 'Specialist roles stay bound to their own reviews');
    if (this.run(id)?.flow.collaboration) throw apiError(409, 'collaboration', 'Cooperative stages and bindings follow the task graph; stop the run to change them');
    if (this.run(id)?.flow.comparison) throw apiError(409, 'comparison', 'Comparison roles stay bound to their independent alternatives');
    const run = this.run(id); if (!run) throw Object.assign(new Error('unknown run'), { status: 404 });
    if (!Object.hasOwn(run.bindings, a) || !Object.hasOwn(run.bindings, b)) throw Object.assign(new Error('unknown role'), { status: 400 });
    if (run.status !== 'running') throw Object.assign(new Error(`run is ${run.status}`), { status: 409 });
    [run.bindings[a], run.bindings[b]] = [run.bindings[b], run.bindings[a]];
    const at = Date.now();
    for (const role of [a, b]) { this.hub.db?.unbindRole(run.id, role, at); this.hub.db?.bind(run.id, role, run.bindings[role], { at, launched: !!this.launchOf(run, run.bindings[role]) }); }
    this.bump(run);
    if (run.expecting) { const step = this.stepOf(run, run.expecting.stepId); const role = this.roleOf(run, run.expecting.sessionId) === a ? b : this.roleOf(run, run.expecting.sessionId) === b ? a : step.role; run.expecting = { stepId: step.id, sessionId: run.bindings[role] || run.expecting.sessionId, listen: (step.listen || [role]).map((r) => run.bindings[r]).filter(Boolean), since: run.expecting.since || Date.now() }; }
    if (run.awaiting && (run.awaiting.role === a || run.awaiting.role === b)) run.awaiting.sessionId = run.bindings[run.awaiting.role];
    // An MCP run: the sessions changed roles, so their handles are revoked and both are enrolled again (their startup handoffs follow).
    if (run.transport === 'mcp') for (const r of [a, b]) this.enroll(run, r, { reason: `${a} ⇄ ${b}` }).catch((err) => this.hub.log(`run ${run.id}: re-enrolling the ${r} after the swap failed: ${err.message}`));
    // The open execution was opened for a session that no longer holds its role: it is reassigned, a new one waits on the role's new session.
    if (run.execution?.state === 'open' && (run.execution.role === a || run.execution.role === b)) {
      const step = this.stepOf(run, run.execution.step); const role = run.execution.role; const prev = run.execution.id;
      const old = this.currentExecution(run);
      this.closeExecution(run, 'reassigned', `${a} ⇄ ${b}`);
      if (step) {
        const nx = this.openExecution(run, step, role, run.bindings[role], { kind: 'reassigned', parentId: prev, note: `${role} is now ${run.bindings[role]} (${a} ⇄ ${b})` });
        this.inheritGit(run, nx, old); // the same code is still under review: the new session gets the same Git references
      }
    }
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
    const checks = await this.runChecks(run, step, src?.message || '', session, { retry: true, only: ids, role, contexts, basis: src?.ts || null, artifactId: src?.artifactId || null, git: src?.git || null });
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
