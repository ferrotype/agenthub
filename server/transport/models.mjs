/**
 * Which model a session runs, and which models a new session could be started with.
 *
 *  - observedModel(file, agent, prev)  the model named in a transcript (Claude: assistant
 *                                `message.model`; Codex: `turn_context.payload.model`), read
 *                                line by line from where the previous read stopped (bounded per
 *                                call, continued until caught up)
 *  - modelCatalog(…)             per-agent launch choices from local sources only: the configured
 *                                default (~/.claude/settings.json, ~/.codex/config.toml), Claude Code's
 *                                model aliases (those `claude --help` quotes plus the documented family
 *                                aliases), Codex's own model cache (~/.codex/models_cache.json, with each
 *                                model's reasoning levels) and models seen in this hub's sessions (marked
 *                                historical). Nothing here claims to be the provider's current remote catalog.
 *  - codexEfforts(home, model)   the fixed reasoning efforts Codex's cache lists for a model, or null
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const HEAD_BYTES = 256 * 1024;
export const SCAN_CHUNK = 1024 * 1024;     // bytes read at a time
export const SCAN_BUDGET = 8 * 1024 * 1024; // bytes one call reads at most; the caller continues when `more`
const MAX_LINE_BYTES = 32 * 1024 * 1024;   // a longer single line is stepped over unread

function readSlice(fd, start, len) {
  const buf = Buffer.alloc(len);
  const got = fs.readSync(fd, buf, 0, len, start);
  return buf.toString('utf8', 0, got);
}

/** Byte offset of the next newline at or after `from`, or -1 when the file has none (yet). */
function nextNewline(fd, from, size) {
  const buf = Buffer.alloc(SCAN_CHUNK);
  for (let at = from; at < size;) {
    const got = fs.readSync(fd, buf, 0, Math.min(buf.length, size - at), at);
    if (got <= 0) break;
    const i = buf.subarray(0, got).indexOf(0x0a);
    if (i >= 0) return at + i;
    at += got;
  }
  return -1;
}

/** The model of one parsed transcript line, or null. */
export function lineModel(agent, d) {
  if (!d || typeof d !== 'object') return null;
  if (agent === 'claude') {
    const m = d.type === 'assistant' && !d.isSidechain ? d.message?.model : null;
    return typeof m === 'string' && m && !m.startsWith('<') ? m : null; // "<synthetic>" marks hub-less filler messages
  }
  if (d.type === 'turn_context' && typeof d.payload?.model === 'string' && d.payload.model) return d.payload.model;
  if (d.type === 'session_meta' && typeof d.payload?.model === 'string' && d.payload.model) return d.payload.model;
  return null;
}

function lineCheck(agent, text) {
  if (!text.includes('"model"')) return null;
  try { return lineModel(agent, JSON.parse(text)); } catch { return null; }
}

/**
 * Every complete line from `from` on, in order, at most SCAN_BUDGET bytes: { pos, model, more }.
 * `pos` stops at the start of the first line not read — an unfinished last line (no newline yet)
 * or whatever the budget did not reach — so nothing is ever skipped by moving past it.
 */
function scanForward(fd, from, size, agent) {
  let pos = from; let model = null; let read = 0;
  while (pos < size && read < SCAN_BUDGET) {
    const len = Math.min(SCAN_CHUNK, size - pos);
    const buf = Buffer.alloc(len);
    const got = fs.readSync(fd, buf, 0, len, pos); read += got;
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, start);
      if (nl < 0 || nl >= got) break;
      const m = lineCheck(agent, buf.toString('utf8', start, nl)); if (m) model = m;
      start = nl + 1;
    }
    if (start > 0) { pos += start; continue; }
    // No newline in the whole chunk: one long line, or the unfinished last one.
    const nl = nextNewline(fd, pos + got, size);
    if (nl < 0) break; // still being written: read it next time
    const bytes = nl - pos;
    if (bytes <= MAX_LINE_BYTES) { const big = Buffer.alloc(bytes); fs.readSync(fd, big, 0, bytes, pos); const m = lineCheck(agent, big.toString('utf8')); if (m) model = m; }
    read += bytes; pos = nl + 1;
  }
  return { pos, model, more: pos < size && read >= SCAN_BUDGET };
}

/**
 * The newest model a transcript names, read incrementally. `prev` is the caller's last result for
 * this file ({ size: bytes consumed, ino, model }, persisted with the session).
 *  - the file grew: every line after `prev.size` is read in order (bounded per call; `more` says
 *    there is more to read now — call again), so a model switch followed by any amount of output
 *    is still seen; lines that name no model leave the previous answer standing
 *  - a new, replaced or truncated file: its last SCAN_BUDGET bytes are read in order; only when
 *    they name no model at all does its head decide
 * `size` in the result is how far it read (never past an unread line). Returns { model, size, ino, more } or null.
 */
export function observedModel(file, agent, prev = null) {
  if (!file) return null;
  let st; try { st = fs.statSync(file); } catch { return null; }
  const ino = String(st.ino);
  const grew = prev && prev.ino === ino && Number.isFinite(prev.size) && st.size >= prev.size;
  if (grew && st.size === prev.size) return { model: prev.model ?? null, size: st.size, ino, more: false };
  try {
    const fd = fs.openSync(file, 'r');
    try {
      if (grew) {
        const r = scanForward(fd, prev.size, st.size, agent);
        return { model: r.model || prev.model || null, size: r.pos, ino, more: r.more };
      }
      let from = 0;
      if (st.size > SCAN_BUDGET) { const nl = nextNewline(fd, st.size - SCAN_BUDGET, st.size); from = nl < 0 ? st.size : nl + 1; }
      const r = scanForward(fd, from, st.size, agent);
      let model = r.model;
      if (!model && from > 0) model = lastModelIn(agent, readSlice(fd, 0, Math.min(HEAD_BYTES, st.size)));
      return { model, size: r.pos, ino, more: r.more };
    } finally { fs.closeSync(fd); }
  } catch { return null; }
}

function lastModelIn(agent, text) {
  const lines = text.split('\n');
  lines.pop(); // possibly cut off
  for (let i = lines.length - 1; i >= 0; i -= 1) { const m = lineCheck(agent, lines[i]); if (m) return m; }
  return null;
}

// ---------------------------------------------------------------- launch choices
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } }

/** Top-level `model = "…"` of ~/.codex/config.toml, or null. */
export function codexConfiguredModel(home = os.homedir()) {
  let text; try { text = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) break;
    const m = line.match(/^\s*model\s*=\s*["']([^"']+)["']/);
    if (m) return m[1];
  }
  return null;
}

/**
 * Reasoning efforts that are a fixed API setting. A Codex model may list further values (e.g. `ultra`, `persistent`):
 * those select how Codex schedules and continues the work, not just an effort sent with each request (`ultra` went out
 * as xhigh, `persistent` with reasoning disabled), so they are reported as the model's `modes` and are never offered
 * or passed as an effort.
 */
export const FIXED_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function cacheEntries(home) {
  const d = readJson(path.join(home, '.codex', 'models_cache.json'));
  const models = Array.isArray(d?.models) ? d.models : Array.isArray(d) ? d : [];
  return {
    list: models.filter((m) => typeof m?.slug === 'string' && m.slug),
    fetchedAt: typeof d?.fetched_at === 'string' ? d.fetched_at : null,
    clientVersion: typeof d?.client_version === 'string' ? d.client_version : null,
  };
}

/** A cache entry's reasoning levels → { efforts, modes, defaultEffort } (efforts null when it lists none). */
function levelsOf(m) {
  const listed = Array.isArray(m.supported_reasoning_levels)
    ? [...new Set(m.supported_reasoning_levels.map((l) => (typeof l === 'string' ? l : l?.effort)).filter((x) => typeof x === 'string' && /^[\w-]{1,40}$/.test(x)))]
    : [];
  const efforts = FIXED_EFFORTS.filter((e) => listed.includes(e));
  return {
    // A modes-only list explicitly offers no fixed effort. Only a missing list needs the CLI fallback.
    efforts: listed.length ? efforts : null,
    modes: listed.filter((e) => !FIXED_EFFORTS.includes(e)),
    defaultEffort: FIXED_EFFORTS.includes(m.default_reasoning_level) ? m.default_reasoning_level : null,
  };
}

/** Codex's own local model cache (written by the Codex CLI/app), visible entries only, with each model's levels. */
export function codexCachedModels(home = os.homedir()) {
  const { fetchedAt, clientVersion, list } = cacheEntries(home);
  const models = list
    .filter((m) => m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => ({ id: m.slug, label: m.display_name || m.slug, description: typeof m.description === 'string' ? m.description.slice(0, 160) : null, ...levelsOf(m) }));
  const hidden = list.filter((m) => m.visibility === 'hide').map((m) => m.slug);
  return { models, hidden, fetchedAt, clientVersion };
}

/**
 * What Codex's cache says `model` supports (hidden entries included: an explicit ID may name one):
 * { efforts, modes, defaultEffort, clientVersion } or null when the cache does not list the model or its levels.
 */
export function codexEfforts(home = os.homedir(), model = null) {
  if (!model) return null;
  const { clientVersion, list } = cacheEntries(home);
  const m = list.find((x) => x.slug === model);
  const levels = m ? levelsOf(m) : null;
  return levels?.efforts ? { ...levels, clientVersion } : null;
}

/** Top-level `model_reasoning_effort` of ~/.codex/config.toml, or null. */
export function codexConfiguredEffort(home = os.homedir()) {
  let text; try { text = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8'); } catch { return null; }
  for (const line of text.split('\n')) {
    if (/^\s*\[/.test(line)) break;
    const m = line.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/);
    if (m) return m[1];
  }
  return null;
}

let claudeHelp = null; // { at, bin, aliases } — `claude --help` is run once per binary
/** Aliases quoted in the --model paragraph of `claude --help` (e.g. 'opus', 'sonnet'). */
export function claudeAliases(bin) {
  if (!bin) return Promise.resolve([]);
  if (claudeHelp?.bin === bin) return claudeHelp.promise;
  const promise = new Promise((resolve) => {
    const env = { ...process.env }; delete env.CLAUDECODE;
    execFile(bin, ['--help'], { timeout: 5000, cwd: os.tmpdir(), env, maxBuffer: 1 << 20 }, (err, stdout) => {
      if (err && !stdout) return resolve([]);
      const lines = String(stdout).split('\n');
      const i = lines.findIndex((l) => /^\s*--model\b/.test(l));
      if (i < 0) return resolve([]);
      let para = lines[i];
      for (let k = i + 1; k < lines.length && !/^\s*-/.test(lines[k]) && lines[k].trim(); k += 1) para += ` ${lines[k].trim()}`;
      const aliases = [...para.matchAll(/'([a-z][\w.-]{1,40})'/gi)].map((m) => m[1]).filter((a) => !/^claude-/.test(a));
      resolve([...new Set(aliases)]);
    });
  });
  claudeHelp = { bin, promise };
  return promise;
}

let codexVer = null; // { key, promise } — `codex --version` is run once per binary (path and modification time)
/** The installed Codex CLI's version ("0.178.0"), or null. Bounded: one call per binary and update, 5 s. */
export function codexVersion(bin) {
  if (!bin) return Promise.resolve(null);
  let key = bin; try { key = `${bin}\0${fs.statSync(bin).mtimeMs}`; } catch { /* keyed by path */ }
  if (codexVer?.key === key) return codexVer.promise;
  const promise = new Promise((resolve) => {
    execFile(bin, ['--version'], { timeout: 5000, cwd: os.tmpdir(), maxBuffer: 64 * 1024 }, (err, stdout) => {
      resolve(err ? null : String(stdout).match(/\b(\d+\.\d+\.\d+[\w.-]*)/)?.[1] || null);
    });
  });
  codexVer = { key, promise };
  return promise;
}

/**
 * Family aliases Claude Code documents for --model; it resolves each to the newest model of that family it supports.
 * `claude --help` quotes only some of them as examples, so these are offered too.
 */
export const CLAUDE_FAMILY_ALIASES = ['opus', 'sonnet', 'haiku'];
/** A model ID a Claude session reports that names a Claude model (other clients' hooks can report e.g. a Grok model). */
export const isClaudeModel = (id) => /(^|[./:-])claude-/i.test(String(id || ''));

/**
 * Launch choices per agent. `seen` = models observed in this hub's sessions ({ claude: [], codex: [] }, each an id or
 * { id, lastSeen }). Each choice: { id, label, description?, source } with source alias | config | local-cache | seen;
 * Codex cache choices add { efforts, modes, defaultEffort } and seen ones { lastSeen } (historical, not a current list).
 */
export async function modelCatalog({ home = os.homedir(), claudeBin = null, codexBin = null, seen = { claude: [], codex: [] } } = {}) {
  const add = (list, id, extra) => { if (id && !list.some((x) => x.id === id)) list.push({ id, label: id, ...extra }); };
  const seenList = (list) => (list || []).map((m) => (typeof m === 'string' ? { id: m, lastSeen: null } : m)).filter((m) => m?.id);
  const historical = (m) => ({ source: 'seen', lastSeen: m.lastSeen || null, description: 'reported by an earlier session here; it may no longer be offered' });
  const claudeSettings = readJson(path.join(home, '.claude', 'settings.json'));
  const claudeDefault = process.env.ANTHROPIC_MODEL ? { model: process.env.ANTHROPIC_MODEL, source: 'ANTHROPIC_MODEL' } : typeof claudeSettings?.model === 'string' && claudeSettings.model ? { model: claudeSettings.model, source: '~/.claude/settings.json' } : null;
  const claude = [];
  const helped = await claudeAliases(claudeBin);
  for (const a of [...helped, ...(claudeBin ? CLAUDE_FAMILY_ALIASES : [])]) add(claude, a, { source: 'alias', description: helped.includes(a) ? 'alias from claude --help; the CLI resolves it at start' : 'alias Claude Code documents; the CLI resolves it at start' });
  if (claudeDefault) add(claude, claudeDefault.model, { source: 'config' });
  // Only Claude model IDs: a session another client reported through Claude's hooks (e.g. a Grok model) is no Claude choice.
  for (const m of seenList(seen.claude)) if (isClaudeModel(m.id)) add(claude, m.id, historical(m));
  const codexDefault = codexConfiguredModel(home);
  const cache = codexCachedModels(home);
  const codex = [];
  for (const m of cache.models) add(codex, m.id, { label: m.label, description: m.description, source: 'local-cache', efforts: m.efforts, modes: m.modes, defaultEffort: m.defaultEffort });
  const defaultLevels = codexEfforts(home, codexDefault);
  if (codexDefault) add(codex, codexDefault, { source: 'config', ...(defaultLevels ? { efforts: defaultLevels.efforts, modes: defaultLevels.modes, defaultEffort: defaultLevels.defaultEffort } : {}) });
  for (const m of seenList(seen.codex)) if (!cache.hidden.includes(m.id)) add(codex, m.id, historical(m)); // Codex's own helpers (hidden in its list) stay hidden
  const installed = cache.models.length && cache.clientVersion ? await codexVersion(codexBin) : null;
  const stale = installed && cache.clientVersion && installed !== cache.clientVersion;
  const codexEffort = codexConfiguredEffort(home);
  const cacheFrom = [cache.fetchedAt && `fetched ${cache.fetchedAt.slice(0, 10)}`, cache.clientVersion && `written by Codex ${cache.clientVersion}`].filter(Boolean).join(', ');
  return {
    claude: { configured: claudeDefault, choices: claude, note: claudeBin ? 'Claude Code aliases (the CLI resolves each at start), your configured default and Claude models seen in sessions here (historical).' : 'The claude CLI was not found; only Claude models seen in sessions here are listed (historical).' },
    codex: {
      configured: codexDefault ? { model: codexDefault, source: '~/.codex/config.toml' } : null,
      ...(codexEffort ? { configuredEffort: { effort: codexEffort, source: '~/.codex/config.toml' } } : {}),
      choices: codex,
      cache: cache.models.length ? { fetchedAt: cache.fetchedAt, clientVersion: cache.clientVersion, installedVersion: installed, stale: !!stale } : null,
      note: cache.models.length ? `From Codex's local model cache${cacheFrom ? ` (${cacheFrom})` : ''}${stale ? `; Codex ${installed} is installed now: start it once to refresh the list` : ''}, your configured default and models seen in sessions here (historical).` : 'No local Codex model cache found; only your configured default and models seen in sessions here (historical) are listed.',
    },
    desktop: 'Desktop apps keep their own model choice; pick it in the app.',
  };
}
