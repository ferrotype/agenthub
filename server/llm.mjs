/**
 * LLM access for the hub, through pi-ai (@earendil-works/pi-ai).
 *
 * Model selection:  AGENTHUB_MODEL=<provider>/<model>[,<provider>/<model>…]  (first that resolves wins)
 *                   AI gateway models are registered when their base URLs are configured.
 * Credentials:      AI gateway providers call AGENTHUB_GATEWAY_LOGIN for a fresh key per request.
 *                   API-key providers read their env var (OPENAI_API_KEY, ANTHROPIC_API_KEY, …);
 *                   OAuth providers (openai-codex = ChatGPT plan, anthropic = Claude plan) read and
 *                   refresh tokens in AGENT_HUB_AUTH_FILE (default ~/.pi-ai/auth.json, the same
 *                   file `npx @earendil-works/pi-ai login` writes).
 * If nothing resolves, the hub runs with llm.enabled=false and every LLM feature degrades to "off".
 *
 * Tests only: AGENTHUB_TEST_LLM=<file.json> replaces the model with canned replies, re-read per call:
 *   { "rules": [{ "match": "<regex on the prompt>", "reply": "…", "error": "…", "delayMs": 0 }],
 *     "default": "…", "log": "<file that gets one JSON line per call>" }
 */
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const DEFAULT_MODEL = 'openai-codex/gpt-5.6-luna,openai-codex/gpt-5.6-terra,openai/gpt-5.4-mini,anthropic/claude-haiku-5-5';
const TIMEOUT_MS = 90_000;
const MAX_IN_FLIGHT = 2;
const execFileAsync = promisify(execFile);

function gatewayUrl(value, name) {
  if (!value) return null;
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTP(S) URL without credentials, query, or fragment`);
  }
  return url.toString().replace(/\/$/, '');
}

async function gatewayKey(login) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(login, [], { timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 }));
  } catch {
    throw new Error(`AI gateway login failed; check ${login}`);
  }
  const key = stdout.trim();
  if (!key || /\s/.test(key)) throw new Error(`AI gateway login returned an invalid key; check ${login}`);
  return key;
}

async function registerGatewayModels(models, { login, anthropicBaseUrl, openaiBaseUrl }) {
  const definitions = [
    { id: 'anthropic-gateway', source: 'anthropic', modelId: 'claude-haiku-5-5', baseUrl: anthropicBaseUrl, api: 'anthropic-messages', module: '@earendil-works/pi-ai/api/anthropic-messages.lazy', factory: 'anthropicMessagesApi' },
    { id: 'openai-gateway', source: 'openai', modelId: 'gpt-6.1-sol', baseUrl: openaiBaseUrl, api: 'openai-responses', module: '@earendil-works/pi-ai/api/openai-responses.lazy', factory: 'openAIResponsesApi' },
  ];
  for (const entry of definitions) {
    if (!entry.baseUrl) continue;
    const builtin = models.getModel(entry.source, entry.modelId);
    if (!builtin) continue; // A missing pi-ai catalog entry lets the next AGENTHUB_MODEL candidate win.
    const [{ createProvider }, apiModule] = await Promise.all([
      import('@earendil-works/pi-ai'), import(entry.module),
    ]);
    const baseUrl = gatewayUrl(entry.baseUrl, `AGENTHUB_GATEWAY_${entry.source.toUpperCase()}_BASE_URL`);
    models.setProvider(createProvider({
      id: entry.id,
      name: `AI gateway (${entry.source})`,
      baseUrl,
      auth: { apiKey: { name: 'AI gateway login', resolve: async () => ({
        auth: { apiKey: await gatewayKey(login) }, source: path.basename(login),
      }) } },
      models: [{ ...builtin, provider: entry.id, baseUrl }],
      api: { [entry.api]: apiModule[entry.factory]() },
    }));
  }
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

/** Credential store over a JSON auth file; writes serialized per provider (token refresh must land once). */
class JsonCredentialStore {
  constructor(filePath) { this.filePath = filePath; this.chains = new Map(); }
  async readAll() { try { return JSON.parse(await readFile(this.filePath, 'utf8')); } catch { return {}; } }
  async writeAll(c) { const tmp = `${this.filePath}.${process.pid}.tmp`; await writeFile(tmp, `${JSON.stringify(c, null, 2)}\n`, { mode: 0o600 }); const { rename } = await import('node:fs/promises'); await rename(tmp, this.filePath); }
  async read(id) { return (await this.readAll())[id]; }
  async list() { return Object.entries(await this.readAll()).map(([providerId, c]) => ({ providerId, type: c?.type })); }
  async modify(id, fn) {
    let result;
    const prev = this.chains.get(id) ?? Promise.resolve();
    const op = prev.catch(() => {}).then(async () => {
      const all = await this.readAll();
      const next = await fn(all[id]);
      if (next !== undefined) { all[id] = next; await this.writeAll(all); }
      result = next ?? all[id];
    });
    this.chains.set(id, op);
    try { await op; return result; } finally { if (this.chains.get(id) === op) this.chains.delete(id); }
  }
  async delete(id) {
    const prev = this.chains.get(id) ?? Promise.resolve();
    const op = prev.catch(() => {}).then(async () => { const all = await this.readAll(); if (id in all) { delete all[id]; await this.writeAll(all); } });
    this.chains.set(id, op);
    try { await op; } finally { if (this.chains.get(id) === op) this.chains.delete(id); }
  }
}

export class LLM {
  constructor({
    modelSpec = process.env.AGENTHUB_MODEL || process.env.AGENT_HUB_MODEL || DEFAULT_MODEL,
    authFile = process.env.AGENTHUB_AUTH_FILE || process.env.AGENT_HUB_AUTH_FILE || '~/.pi-ai/auth.json',
    gatewayLogin = process.env.AGENTHUB_GATEWAY_LOGIN || 'ai-gateway-login',
    anthropicGatewayUrl = process.env.AGENTHUB_GATEWAY_ANTHROPIC_BASE_URL,
    openaiGatewayUrl = process.env.AGENTHUB_GATEWAY_OPENAI_BASE_URL,
    testFile = process.env.AGENTHUB_TEST_LLM || null,
    log = () => {},
  } = {}) {
    this.testFile = testFile;
    this.modelSpec = modelSpec; this.authFile = expandHome(authFile); this.log = log;
    this.gateway = { login: gatewayLogin, anthropicBaseUrl: anthropicGatewayUrl, openaiBaseUrl: openaiGatewayUrl };
    this.enabled = false; this.reason = 'not initialised'; this.model = null; this.models = null;
    this.stats = { calls: 0, errors: 0, inputTokens: 0, outputTokens: 0, cost: 0, lastError: null, lastCallAt: null, purposes: {} };
    this.inFlight = 0; this.queue = [];
  }

  async init() {
    if (this.testFile) {
      this.modelSpec = 'test/fake-llm'; this.enabled = true; this.reason = `canned replies from ${this.testFile} (tests only)`;
      this.log(`llm: ${this.modelSpec} ready (${this.reason})`);
      return this;
    }
    const candidates = this.modelSpec.split(',').map((s) => s.trim()).filter(Boolean);
    const reasons = [];
    try {
      const { builtinModels } = await import('@earendil-works/pi-ai/providers/all');
      this.models = builtinModels({ credentials: new JsonCredentialStore(this.authFile) });
      await registerGatewayModels(this.models, this.gateway);
      for (const spec of candidates) {
        const [provider, ...rest] = spec.split('/');
        const model = this.models.getModel(provider, rest.join('/'));
        if (!model) { reasons.push(`${spec}: unknown model`); continue; }
        let auth = null;
        try { auth = await this.models.getAuth(model); } catch (err) { reasons.push(`${spec}: ${err.message}`); continue; }
        if (!auth) { reasons.push(`${spec}: no credentials`); continue; }
        this.model = model; this.modelSpec = spec; this.enabled = true; this.reason = `via ${auth.source || 'credentials'}`;
        this.log(`llm: ${spec} ready (${this.reason})`);
        return this;
      }
      this.reason = `no usable model — ${reasons.join('; ')} (env API key or ${this.authFile})`;
    } catch (err) {
      this.reason = `init failed: ${err.message}`;
    }
    this.log(`llm: disabled — ${this.reason}`);
    return this;
  }

  status() {
    return { enabled: this.enabled, model: this.modelSpec, reason: this.reason, authFile: this.authFile, ...this.stats };
  }

  /** Plain text answer. `purpose` says what the call is for (title, summary, digest …): the stats count calls and tokens per purpose. */
  async ask(prompt, { system = 'You are the agenthub assistant. Be precise and brief.', reasoning = 'low', signal, purpose = 'other' } = {}) {
    if (!this.enabled) throw new Error(`llm disabled: ${this.reason}`);
    await this.acquire();
    const by = this.stats.purposes[purpose] ||= { calls: 0, errors: 0, inputTokens: 0, outputTokens: 0 };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
    try {
      this.stats.calls += 1; by.calls += 1; this.stats.lastCallAt = Date.now();
      if (this.testFile) return await this.fakeAsk(prompt, controller.signal, purpose);
      const res = await this.models.completeSimple(this.model, {
        systemPrompt: system,
        messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
      }, { reasoning, signal: controller.signal });
      const u = res.usage || {};
      try { this.recordUsage?.({ model: this.modelSpec, purpose, usage: u }); } catch (err) { this.log(`usage: ${err.message}`); }
      this.stats.inputTokens += u.input || 0; this.stats.outputTokens += u.output || 0; this.stats.cost += u.cost?.total || 0;
      by.inputTokens += u.input || 0; by.outputTokens += u.output || 0;
      if (res.stopReason === 'error') throw new Error(res.errorMessage || 'model error');
      if (res.stopReason === 'aborted') throw new Error('model call aborted (timeout)');
      return res.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
    } catch (err) {
      this.stats.errors += 1; by.errors += 1; this.stats.lastError = `${new Date().toISOString()} ${err.message}`;
      throw err;
    } finally { clearTimeout(timer); this.release(); }
  }

  async fakeAsk(prompt, signal, purpose = 'other') {
    const cfg = JSON.parse(await readFile(this.testFile, 'utf8'));
    const rule = (cfg.rules || []).find((r) => new RegExp(r.match, 'i').test(prompt)) || { reply: cfg.default ?? '{}' };
    if (cfg.log) await appendFile(cfg.log, `${JSON.stringify({ ts: Date.now(), match: rule.match || null, purpose, prompt })}\n`);
    if (rule.delayMs) await new Promise((r, j) => { const t = setTimeout(r, rule.delayMs); signal.addEventListener('abort', () => { clearTimeout(t); j(new Error('model call aborted (timeout)')); }, { once: true }); });
    if (rule.error) throw new Error(rule.error);
    return String(rule.reply ?? '');
  }

  /** JSON answer: the prompt must describe the object; the first {...} block in the reply is parsed. One retry. */
  async askJson(prompt, opts = {}) {
    const wrapped = `${prompt}\n\nAnswer with a single JSON object and nothing else.`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const text = await this.ask(wrapped, opts);
      const m = text.match(/\{[\s\S]*\}/);
      if (m) { try { return JSON.parse(m[0]); } catch { /* retry */ } }
    }
    throw new Error('model did not return valid JSON');
  }

  acquire() {
    if (this.inFlight < MAX_IN_FLIGHT) { this.inFlight += 1; return Promise.resolve(); }
    return new Promise((resolve) => this.queue.push(() => { this.inFlight += 1; resolve(); }));
  }
  release() { this.inFlight -= 1; const next = this.queue.shift(); if (next) next(); }
}
