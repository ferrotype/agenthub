#!/usr/bin/env node
/**
 * AgentHub MCP bridge (docs/api.md: MCP). A small stdio MCP server that a client (Codex, Claude Code, Claude
 * desktop) starts; it talks to the running hub through its authenticated local API and never starts a hub or
 * opens its database. Protocol on stdout only, logs on stderr only. Dependency-free on purpose: `agenthub mcp
 * install` copies this file to <AGENTHUB_HOME>/mcp and points the client at it, so the client never depends on
 * a checkout that may move; the system Node runs it.
 *
 *   agenthub-mcp.mjs --home <dir> --profile local   # <dir>/mcp/profiles/local.json: { hubUrl, credentialFile }
 *                                                   # (--home beats AGENTHUB_HOME; the installer writes it into the client's command)
 *   agenthub-mcp.mjs --self-test                    # reach the hub with the profile's credential; JSON report on stdout
 *
 * Every tool except agenthub_session_connect takes the role's session `handle` (from connect): nothing about
 * "the current role" is kept on the connection, so several threads may share one server process.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const BRIDGE_VERSION = '0.2.1';
export const PROTOCOL = 'agenthub-mcp/1';
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const GET_BUDGET_CHARS = 60_000;

const argv = process.argv.slice(2);
const opt = (name, dflt = null) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? (argv[i + 1] ?? dflt) : dflt; };
export const hubHome = (env = process.env) => env.AGENTHUB_HOME || env.AGENT_HUB_HOME || path.join(os.homedir(), '.agenthub');
const log = (...a) => { try { process.stderr.write(`[agenthub-mcp] ${a.join(' ')}\n`); } catch { /* stderr gone */ } };

/**
 * The profile names the hub and the credential file; the environment overrides both (AGENTHUB_URL,
 * AGENTHUB_MCP_CREDENTIAL_FILE). The hub home comes from `--home` first (the installer writes it into every client's
 * command: a GUI client inherits no AGENTHUB_HOME), else from the environment, else ~/.agenthub.
 */
export function loadProfile({ home = opt('home') || hubHome(), name = opt('profile', 'local'), env = process.env } = {}) {
  let p = {};
  const file = path.join(home, 'mcp', 'profiles', `${name}.json`);
  try { p = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { p = {}; }
  const hubUrl = env.AGENTHUB_URL || env.AGENT_HUB_URL || p.hubUrl || 'http://127.0.0.1:4777';
  const credentialFile = env.AGENTHUB_MCP_CREDENTIAL_FILE || p.credentialFile || path.join(home, 'mcp', 'client.token');
  let credential = null;
  try { credential = fs.readFileSync(credentialFile, 'utf8').trim() || null; } catch { credential = null; }
  return { name, home, file, hubUrl, credentialFile, credential };
}

/** JSON over the hub's HTTP API with the client credential and, per call, the role's handle. */
export class HubClient {
  constructor({ hubUrl, credential = null }) { this.url = new URL(hubUrl); this.credential = credential; }
  request(method, p, { body, handle = null, timeoutMs = 120_000 } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const headers = { accept: 'application/json' };
      if (data !== null) { headers['content-type'] = 'application/json'; headers['content-length'] = Buffer.byteLength(data); }
      if (this.credential) headers.authorization = `Bearer ${this.credential}`;
      if (handle) headers['x-agenthub-session'] = handle;
      const mod = this.url.protocol === 'https:' ? https : http;
      const req = mod.request({ host: this.url.hostname, port: this.url.port || (this.url.protocol === 'https:' ? 443 : 80), path: p, method, headers, timeout: timeoutMs }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => { let parsed; try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { error: text.slice(0, 500) }; } resolve({ status: res.statusCode, body: parsed }); });
      });
      req.on('timeout', () => { req.destroy(new Error(`the hub did not answer within ${Math.round(timeoutMs / 1000)} s`)); });
      req.on('error', (err) => reject(Object.assign(new Error(`cannot reach the hub at ${this.url.origin}: ${err.message}`), { code: 'hub_unreachable' })));
      if (data !== null) req.write(data);
      req.end();
    });
  }
}

const S = {
  handle: { type: 'string', description: 'The session handle agenthub_session_connect returned for this role.' },
  requestId: { type: 'string', description: 'An id of your choice for this request; reuse it when you retry after a lost answer.' },
};
const obj = (properties, required) => ({ type: 'object', properties, required, additionalProperties: false });

/** The tools, their schemas and how each maps onto the hub's API. */
export const TOOLS = [
  { name: 'agenthub_session_connect', description: 'Exchange the enrollment token from your startup prompt for a session handle scoped to your run and role. The token works once; the same requestId again returns the same answer. Errors name the cause: unknown_token, expired_token, already_used, registration_pending, role_reassigned, run_ended.',
    inputSchema: obj({ token: { type: 'string', description: 'The agenthub-enroll:… token from your startup prompt.' }, requestId: S.requestId }, ['token', 'requestId']),
    call: async (hub, a) => hub.request('POST', '/api/mcp/connect', { body: { token: a.token, requestId: a.requestId } }) },
  { name: 'agenthub_session_probe', description: 'Prove the connection end to end: a small payload is written through the artifact service, read back and returned with its hash. Your first instruction is released once this succeeds. A probe is not an artifact; its id cannot complete a step.',
    inputSchema: obj({ handle: S.handle, payload: { type: 'string', description: 'Up to 4096 bytes; a random nonce when omitted.' } }, ['handle']),
    call: async (hub, a) => hub.request('POST', '/api/mcp/probe', { handle: a.handle, body: { payload: a.payload ?? crypto.randomBytes(16).toString('hex') } }) },
  { name: 'agenthub_run_context', description: 'What you are expected to do now: your current step execution (its id, round, and the artifact schema it expects, if any), whether the run waits on you, and exact references to the run\'s latest plan, design and review.',
    inputSchema: obj({ handle: S.handle }, ['handle']),
    call: async (hub, a, who) => hub.request('GET', `/api/runs/${enc(who.runId)}/context`, { handle: a.handle }) },
  { name: 'agenthub_artifact_publish', description: 'Publish a plan, review or design for your current step execution. Validated against the schema (plan.v1, review.v1, design.v1) and its cross-field rules; returns the immutable artifact id, hash and summary, or the field problems. Publishing never advances the flow: complete the step afterwards.',
    inputSchema: obj({ handle: S.handle, schema: { type: 'string', enum: ['plan.v1', 'review.v1', 'design.v1'] }, content: { type: 'object', description: 'The artifact as a JSON object (its own "schema" field must match).' }, parentId: { type: 'string', description: 'The revision this one replaces, if any.' }, idempotencyKey: { type: 'string', description: 'Reuse when you retry a publish after a lost answer.' }, executionId: { type: 'string', description: 'Defaults to your current execution.' } }, ['handle', 'schema', 'content']),
    call: async (hub, a) => hub.request('POST', '/api/artifacts', { handle: a.handle, body: { schema: a.schema, content: a.content, parentId: a.parentId ?? null, idempotencyKey: a.idempotencyKey ?? null, executionId: a.executionId ?? null } }) },
  { name: 'agenthub_artifact_get', description: 'Read one exact revision by id. Returns the whole content when it fits the response budget; otherwise its metadata, item count and the paging tools to use.',
    inputSchema: obj({ handle: S.handle, artifactId: { type: 'string' }, maxChars: { type: 'integer', minimum: 1000, description: `Response budget for the content (default ${GET_BUDGET_CHARS}).` } }, ['handle', 'artifactId']),
    call: async (hub, a) => {
      const r = await hub.request('GET', `/api/artifacts/${enc(a.artifactId)}`, { handle: a.handle });
      if (r.status !== 200) return r;
      const budget = Number(a.maxChars) || GET_BUDGET_CHARS;
      const text = JSON.stringify(r.body.content);
      if (text.length <= budget) return { status: 200, body: { ...r.body, complete: true } };
      const { content, ...meta } = r.body;
      const items = meta.kind === 'review' ? (content.items || []).length : meta.kind === 'plan' ? (content.steps || []).length : 0;
      return { status: 200, body: { ...meta, complete: false, contentChars: text.length, budget, items, headline: content.title || content.summary || null, next: items ? 'page it with agenthub_artifact_list_findings and read entries with agenthub_artifact_get_finding' : 'raise maxChars to read it whole' } };
    } },
  { name: 'agenthub_artifact_list_findings', description: 'Page a review\'s findings (or a plan\'s steps) by stable id: compact entries, total, and the id to continue after.',
    inputSchema: obj({ handle: S.handle, artifactId: { type: 'string' }, after: { type: 'string', description: 'Continue after this item id.' }, limit: { type: 'integer', minimum: 1, maximum: 200 } }, ['handle', 'artifactId']),
    call: async (hub, a) => hub.request('GET', `/api/artifacts/${enc(a.artifactId)}/findings?${qs({ after: a.after, limit: a.limit })}`, { handle: a.handle }) },
  { name: 'agenthub_artifact_get_finding', description: 'One finding (or plan step) in full, by its id within the revision.',
    inputSchema: obj({ handle: S.handle, artifactId: { type: 'string' }, itemId: { type: 'string' } }, ['handle', 'artifactId', 'itemId']),
    call: async (hub, a) => hub.request('GET', `/api/artifacts/${enc(a.artifactId)}/findings/${enc(a.itemId)}`, { handle: a.handle }) },
  { name: 'agenthub_step_complete', description: 'Complete your current step execution: with the artifact you published when the step asks for one, and a one-line summary. Accepted exactly once; the same requestId again returns the same receipt. The hub then runs the step\'s checks and routes the run.',
    inputSchema: obj({ handle: S.handle, requestId: S.requestId, artifactId: { type: 'string' }, summary: { type: 'string', description: 'What was done, in a line or two (at most 20000 characters).' }, executionId: { type: 'string', description: 'Defaults to your current execution.' } }, ['handle', 'requestId']),
    call: async (hub, a, who) => hub.request('POST', `/api/runs/${enc(who.runId)}/executions/${enc(a.executionId || 'current')}/complete`, { handle: a.handle, body: { requestId: a.requestId, artifactId: a.artifactId ?? null, summary: a.summary ?? '' } }) },
  { name: 'agenthub_snapshot_get', description: 'Read an immutable review snapshot (manifest, or a file\'s source or diff). Not available on this hub yet: snapshots arrive with the review evidence work; until then the live workspace named in your instruction is what you review.',
    inputSchema: obj({ handle: S.handle, snapshotId: { type: 'string' }, path: { type: 'string' }, part: { type: 'string', enum: ['manifest', 'source', 'diff'] } }, ['handle', 'snapshotId']),
    call: async () => ({ status: 501, body: { error: 'review snapshots are not available on this hub yet; review the live workspace named in your instruction', code: 'snapshot_unavailable' } }) },
];
const enc = encodeURIComponent;
const qs = (o) => Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${enc(k)}=${enc(v)}`).join('&');

/** Who a handle stands for, asked of the hub once per handle (the hub re-checks on every call anyway). */
const whoCache = new Map();
async function whoIs(hub, handle) {
  if (whoCache.has(handle)) return whoCache.get(handle);
  const r = await hub.request('GET', '/api/mcp/whoami', { handle });
  if (r.status !== 200 || !r.body.principal) throw Object.assign(new Error(r.body?.error || 'unknown session handle'), { code: r.body?.code || 'unknown_handle', status: r.status });
  whoCache.set(handle, r.body.principal);
  return r.body.principal;
}

export async function callTool(hub, name, args = {}) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return toolError({ error: `unknown tool ${name}`, code: 'unknown_tool' });
  for (const k of tool.inputSchema.required || []) if (args[k] === undefined || args[k] === null || args[k] === '') return toolError({ error: `${k} is required`, code: 'invalid_arguments' });
  try {
    let who = null;
    if (args.handle && /runId/.test(String(tool.call))) { try { who = await whoIs(hub, args.handle); } catch (err) { return toolError({ error: err.message, code: err.code || 'unknown_handle' }); } }
    const r = await tool.call(hub, args, who);
    if (r.status >= 200 && r.status < 300) return { content: [{ type: 'text', text: JSON.stringify(r.body) }], structuredContent: r.body };
    if (r.status === 401 || r.status === 403 || r.status === 410) whoCache.delete(args.handle);
    return toolError({ ...(r.body && typeof r.body === 'object' ? r.body : { error: String(r.body) }), status: r.status });
  } catch (err) { return toolError({ error: err.message, code: err.code || 'bridge_error' }); }
}
const toolError = (body) => ({ content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: true });

/** A JSON-RPC 2.0 MCP server over newline-delimited stdio. */
export function serve({ profile = loadProfile(), input = process.stdin, output = process.stdout } = {}) {
  const hub = new HubClient(profile);
  if (!profile.credential) log(`no client credential at ${profile.credentialFile}: run \`agenthub mcp install\` (tools will be refused by the hub)`);
  const write = (msg) => { try { output.write(`${JSON.stringify(msg)}\n`); } catch (err) { log(`stdout closed: ${err.message}`); } };
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const error = (id, code, message, data) => write({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  const handle = async (msg) => {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;
    const { id, method, params = {} } = msg;
    if (id === undefined) return; // notifications (notifications/initialized, notifications/cancelled): nothing to answer
    try {
      if (method === 'initialize') return reply(id, { protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : DEFAULT_PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'agenthub', version: BRIDGE_VERSION }, instructions: 'AgentHub flow roles: connect with the enrollment token from your startup prompt (agenthub_session_connect), probe (agenthub_session_probe), then publish artifacts and complete steps with your handle.' });
      if (method === 'ping') return reply(id, {});
      if (method === 'tools/list') return reply(id, { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      if (method === 'tools/call') return reply(id, await callTool(hub, params.name, params.arguments || {}));
      if (method === 'resources/list') return reply(id, { resources: [] });
      if (method === 'prompts/list') return reply(id, { prompts: [] });
      return error(id, -32601, `method not found: ${method}`);
    } catch (err) { log(`${method}: ${err.message}`); return error(id, -32603, err.message); }
  };
  let buf = '';
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { error(null, -32700, 'parse error'); continue; }
      handle(msg);
    }
  });
  // The client closed its side: answers already written are flushed before the process ends (a pipe write is asynchronous).
  input.on('end', () => { log('stdin closed; exiting'); output.write('', () => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
  log(`serving ${profile.name} → ${profile.hubUrl} (bridge ${BRIDGE_VERSION})`);
}

/** `--self-test`: can this profile reach the hub, and does the hub accept the credential? A JSON line on stdout. */
export async function selfTest(profile = loadProfile()) {
  const out = { bridge: BRIDGE_VERSION, profile: profile.name, home: profile.home, profileFile: profile.file, hubUrl: profile.hubUrl, credentialFile: profile.credentialFile, credential: !!profile.credential, hub: null, accepted: null, ok: false };
  const hub = new HubClient(profile);
  try { const h = await hub.request('GET', '/healthz', { timeoutMs: 5000 }); out.hub = h.status === 200 ? { reachable: true, version: h.body.version } : { reachable: false, status: h.status }; }
  catch (err) { out.hub = { reachable: false, error: err.message }; }
  if (out.hub?.reachable && profile.credential) {
    try { const w = await hub.request('GET', '/api/mcp/whoami', { timeoutMs: 5000 }); out.accepted = w.status === 200 && w.body.client === true; out.protocol = w.body.protocol || null; if (!out.accepted) out.error = w.body?.error || `whoami answered ${w.status}`; }
    catch (err) { out.accepted = false; out.error = err.message; }
  } else if (out.hub?.reachable) out.error = 'no client credential: run `agenthub mcp install`';
  out.ok = !!(out.hub?.reachable && out.accepted);
  return out;
}

// Started directly (not imported by the CLI): compare real paths, since Node resolves the main module through symlinks (/var → /private/var).
const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const isMain = !!process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url));
if (isMain) {
  if (argv.includes('--self-test')) selfTest().then((r) => { process.stdout.write(`${JSON.stringify(r)}\n`); process.exit(r.ok ? 0 : 1); });
  else if (argv.includes('--version')) process.stdout.write(`${BRIDGE_VERSION}\n`);
  else serve();
}
