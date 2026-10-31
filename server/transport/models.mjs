/**
 * Which model a session runs, and which models a new session could be started with.
 *
 *  - observedModel(file, agent, prev)  the model named in a transcript (Claude: assistant
 *                                `message.model`; Codex: `turn_context.payload.model`), read
 *                                line by line from where the previous read stopped (bounded per
 *                                call, continued until caught up)
 *  - modelCatalog(…)             per-agent launch choices from local sources only: the configured
 *                                default (~/.claude/settings.json, ~/.codex/config.toml), Claude's
 *                                aliases from `claude --help`, Codex's own model cache
 *                                (~/.codex/models_cache.json) and models seen in this hub's sessions.
 *                                Nothing here claims to be the provider's current remote catalog.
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

/** Codex's own local model cache (written by the Codex CLI/app), visible entries only. */
export function codexCachedModels(home = os.homedir()) {
  const d = readJson(path.join(home, '.codex', 'models_cache.json'));
  const list = Array.isArray(d?.models) ? d.models : Array.isArray(d) ? d : [];
  const models = list
    .filter((m) => m && typeof m.slug === 'string' && m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => ({ id: m.slug, label: m.display_name || m.slug, description: typeof m.description === 'string' ? m.description.slice(0, 160) : null }));
  const hidden = list.filter((m) => m && typeof m.slug === 'string' && m.visibility === 'hide').map((m) => m.slug);
  return { models, hidden, fetchedAt: d?.fetched_at || null, clientVersion: d?.client_version || null };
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

/**
 * Launch choices per agent. `seen` = models observed in this hub's sessions ({ claude: [], codex: [] }).
 * Each choice: { id, label, description?, source } with source config | cli-help | local-cache | seen.
 */
export async function modelCatalog({ home = os.homedir(), claudeBin = null, seen = { claude: [], codex: [] } } = {}) {
  const add = (list, id, extra) => { if (id && !list.some((x) => x.id === id)) list.push({ id, label: id, ...extra }); };
  const claudeSettings = readJson(path.join(home, '.claude', 'settings.json'));
  const claudeDefault = process.env.ANTHROPIC_MODEL ? { model: process.env.ANTHROPIC_MODEL, source: 'ANTHROPIC_MODEL' } : typeof claudeSettings?.model === 'string' && claudeSettings.model ? { model: claudeSettings.model, source: '~/.claude/settings.json' } : null;
  const claude = [];
  for (const a of await claudeAliases(claudeBin)) add(claude, a, { source: 'cli-help', description: 'alias for the latest model of that family' });
  if (claudeDefault) add(claude, claudeDefault.model, { source: 'config' });
  for (const m of seen.claude || []) add(claude, m, { source: 'seen' });
  const codexDefault = codexConfiguredModel(home);
  const cache = codexCachedModels(home);
  const codex = [];
  for (const m of cache.models) add(codex, m.id, { label: m.label, description: m.description, source: 'local-cache' });
  if (codexDefault) add(codex, codexDefault, { source: 'config' });
  for (const m of seen.codex || []) if (!cache.hidden.includes(m)) add(codex, m, { source: 'seen' }); // Codex's own helpers (hidden in its list) stay hidden
  return {
    claude: { configured: claudeDefault, choices: claude, note: claudeBin ? 'Aliases from claude --help, your configured default and models seen in sessions here.' : 'The claude CLI was not found; only models seen in sessions here are listed.' },
    codex: { configured: codexDefault ? { model: codexDefault, source: '~/.codex/config.toml' } : null, choices: codex, cache: cache.models.length ? { fetchedAt: cache.fetchedAt, clientVersion: cache.clientVersion } : null, note: cache.models.length ? `From Codex's local model cache${cache.fetchedAt ? ` (fetched ${cache.fetchedAt.slice(0, 10)})` : ''}, your configured default and models seen in sessions here.` : 'No local Codex model cache found; only your configured default and models seen in sessions here are listed.' },
    desktop: 'Desktop apps keep their own model choice; pick it in the app.',
  };
}
