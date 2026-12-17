/**
 * Tool calls and events, rendered the same way everywhere (conversation timeline, run archive
 * Hook messages and Transcript tabs, transcript drawer): contiguous tool calls and events fold into
 * one compact group, collapsed by default; each call is one line (tool name + the command or file
 * it touched) that opens into separately labelled Input and Result. "Show tools" lists the calls
 * one per line instead of grouping them; "Show events" lists events instead of counting them in the
 * group. Nothing is ever filtered out: a group always says what it holds.
 */
import { html, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import * as F from '../lib/format.js';
import { st, invalidate } from '../lib/store.js';
import { token as apiToken } from '../lib/api.js';
import { fullKey, loadFull } from '../lib/ops.js';
import { chip } from './components.js';

const SHOW_CHARS = 20_000; // display limit of one input/result block; the full entry is a link away

function parse(text) { if (typeof text !== 'string') return text ?? null; try { return JSON.parse(text); } catch { return null; } }

/** The one-line "what did it touch" of a tool input (command, file, pattern …). */
export function inputPreview(input) {
  const o = typeof input === 'string' ? parse(input) : input;
  if (o && typeof o === 'object') {
    const main = o.command ?? o.cmd ?? o.file_path ?? o.path ?? o.pattern ?? o.url ?? o.query ?? o.description ?? o.prompt ?? null;
    if (main != null) return F.oneLine(Array.isArray(main) ? main.join(' ') : String(main));
    return F.oneLine(JSON.stringify(o));
  }
  return F.oneLine(input || '');
}

/** Pretty text of a tool input: the command as a shell line, other inputs as indented JSON. */
function inputText(input) {
  const o = parse(input);
  if (o && typeof o === 'object') {
    const cmd = o.command ?? o.cmd;
    if (cmd != null && Object.keys(o).every((k) => ['command', 'cmd', 'description', 'timeout', 'workdir'].includes(k))) {
      return `$ ${Array.isArray(cmd) ? cmd.join(' ') : cmd}${o.workdir ? `\n  (in ${o.workdir})` : ''}${o.description ? `\n  # ${o.description}` : ''}`;
    }
    return JSON.stringify(o, null, 2);
  }
  return String(input ?? '');
}

/** Result text and whether it reports an error (only where the tool says so). */
export function resultInfo(result, knownError = null) {
  const o = parse(result);
  let text = String(result ?? '');
  let isError = knownError;
  if (o && typeof o === 'object' && !Array.isArray(o)) {
    if (o.is_error === true || o.isError === true || (typeof o.error === 'string' && o.error)) isError = true;
    const code = o.exit_code ?? o.exitCode ?? o.returncode;
    if (typeof code === 'number') isError = code !== 0;
    if ('stdout' in o || 'stderr' in o) text = [o.stdout && String(o.stdout), o.stderr && `[stderr]\n${o.stderr}`, o.interrupted ? '[interrupted]' : ''].filter(Boolean).join('\n') || '(no output)';
    else text = JSON.stringify(o, null, 2);
  } else if (typeof result === 'string') {
    const m = result.match(/^(?:Exit code|exit_code|Process exited with code):?\s*(-?\d+)/im);
    if (m && isError == null) isError = Number(m[1]) !== 0;
  }
  return { text, isError };
}

// ------------------------------------------------------------------ normalizers → tool items
const whoOf = (x) => (x && (x.sessionId || x.role) ? { sessionId: x.sessionId || null, role: x.role || null, agent: x.agent || String(x.sessionId || '').split(':')[0] || null } : null);

/** A hook tool message (conversation window or run archive). `archived`: it may carry meta.input/response. */
export function toolFromMessage(m, { prefix = 'm', runId = null } = {}) {
  const t = String(m.text || '');
  const i = t.indexOf(': ');
  const name = m.meta?.tool || (i > 0 ? t.slice(0, i) : 'tool');
  const arg = i > 0 && t.slice(0, i) === name ? t.slice(i + 2) : t;
  const hasPayload = m.meta && ('input' in m.meta || 'response' in m.meta);
  return {
    key: `${prefix}${m.id}`, ts: m.ts, name, preview: F.oneLine(arg) || inputPreview(m.meta?.input),
    input: m.meta?.input ?? null, result: m.meta?.response ?? null, isError: null,
    cutInput: !!m.meta?.inputChars, cutResult: !!m.meta?.responseChars, full: { kind: 'message', id: m.id, runId }, loaded: !!hasPayload,
    // A hook tool message holds both the input and the result: one archived entry for both.
    inputRef: { kind: 'message', id: m.id, runId }, resultRef: { kind: 'message', id: m.id, runId }, who: whoOf(m),
  };
}

/**
 * Transcript entries → items. A tool_use and its tool_result are one call when they carry the same
 * call id (Claude tool_use.id / tool_use_id, Codex call_id) in the same session, wherever they sit
 * in the list (calls run in parallel: use A, use B, result A, result B). Entries without an id
 * (cached before ids were kept) are never guessed together: each shows on its own.
 */
export function itemsFromTranscript(entries, { prefix = 't', runId = null } = {}) {
  const keyOf = (e) => (e.callId ? `${e.sessionId || ''}\u0001${e.callId}` : null);
  const results = new Map();
  for (const e of entries) if (e.kind === 'tool_result' && keyOf(e) && !results.has(keyOf(e))) results.set(keyOf(e), e);
  const paired = new Set();
  const out = [];
  const ref = (e) => (e?.id != null ? { kind: 'transcript', id: e.id, runId } : null);
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (e.kind === 'tool_use') {
      const res = keyOf(e) ? results.get(keyOf(e)) || null : null;
      if (res) paired.add(res);
      out.push({ type: 'tool', entry: e, tool: { key: `${prefix}${e.id ?? i}`, ts: e.ts, name: e.tool || 'tool', preview: inputPreview(e.text), input: e.text, result: res ? res.text : null, isError: res ? !!res.isError : null, full: ref(e), inputRef: ref(e), resultRef: ref(res), loaded: true, noResult: !res, who: whoOf(e) } });
    } else if (e.kind === 'tool_result') {
      if (paired.has(e)) continue;
      out.push({ type: 'tool', entry: e, tool: { key: `${prefix}${e.id ?? i}`, ts: e.ts, name: e.tool || 'result', preview: F.oneLine(e.text).slice(0, 200) || '(empty)', input: null, result: e.text, isError: !!e.isError, full: ref(e), inputRef: null, resultRef: ref(e), loaded: true, orphan: true, who: whoOf(e) } });
    } else if (e.kind === 'event' || e.kind === 'meta' || (e.role === 'system' && e.kind !== 'context')) {
      out.push({ type: 'event', entry: e, key: `${prefix}${e.id ?? i}`, ts: e.ts, text: e.text, who: whoOf(e) });
    } else out.push({ type: 'other', entry: e });
  }
  return out;
}

// ------------------------------------------------------------------ rendering
const fullHref = (f) => (f ? `${f.kind === 'transcript' ? `/api/runs/${encodeURIComponent(f.runId)}/transcript/${f.id}` : `/api/messages/${f.id}`}${apiToken ? `?token=${encodeURIComponent(apiToken)}` : ''}` : null);

function block(label, text, { error = false, href = null } = {}) {
  const s = String(text ?? '');
  const shown = s.length > SHOW_CHARS ? s.slice(0, SHOW_CHARS) : s;
  return html`<div class="${cls('tool-block', error && 'is-error')}"><p class="tool-block-label">${label}${error ? chip('error', 'attn') : ''}</p><pre class="tool-pre">${shown || '(empty)'}</pre>${shown.length < s.length ? html`<p class="dim">Showing ${F.num(shown.length)} of ${F.num(s.length)} characters.${href ? html` <a href="${href}" target="_blank" rel="noopener">Open the full entry</a>` : ''}</p>` : ''}</div>`;
}

/** Data attributes for a tool row's toggle: what to fetch from the archive when it opens. */
function fetchAttrs(t) {
  if (!t.full || (t.loaded && !t.cutInput && !t.cutResult)) return {};
  return { fk: t.full.kind, fid: t.full.id, frun: t.full.runId || '' };
}

/** One tool call: a single line that opens into Input and Result. `open` comes from the caller's state. */
export function toolRow(t, { open = false, act = 'tool-toggle', data = {}, attribution = null } = {}) {
  const full = t.full ? st.full[fullKey(t.full.kind, t.full.id)] : null;
  // A conversation window message has no payload, and a listing shortens long ones: the whole
  // archived message is fetched when the call is opened (fetchAttrs) and used once it is here.
  const whole = t.full?.kind === 'message' ? full?.data : null;
  const input = whole ? whole.meta?.input ?? null : t.loaded ? t.input : null;
  const resultRaw = whole ? whole.meta?.response ?? null : t.loaded ? t.result : null;
  const ready = !!whole || (t.loaded && !t.cutInput && !t.cutResult) || (t.loaded && full?.error);
  const res = resultRaw != null ? resultInfo(resultRaw, t.isError) : { text: null, isError: t.isError };
  const href = fullHref(t.full);
  const inHref = fullHref(t.inputRef || t.full);
  const resHref = fullHref(t.resultRef || t.full);
  const attrs = Object.entries({ k: t.key, ...data, ...fetchAttrs(t) }).map(([k, v]) => html` data-${k}="${v}"`);
  return html`<div class="${cls('tool', open && 'is-open', res.isError && 'is-error')}" data-key="${t.key}">
    <button type="button" class="tool-line" data-act="${act}"${attrs} aria-expanded="${open ? 'true' : 'false'}">${icon(open ? 'chevD' : 'chevR', 14)}${attribution && t.who ? attribution(t.who) : ''}<span class="tool-name">${t.name}</span><span class="tool-arg mono" title="${t.preview}">${t.preview}</span>${res.isError ? chip('error', 'attn') : ''}${t.ts ? html`<time title="${F.stamp(t.ts)}">${F.clock(t.ts)}</time>` : ''}</button>
    ${open ? html`<div class="tool-body">
      ${!ready && !(t.loaded && full?.loading) && !t.loaded ? (full?.error ? html`<p class="err-text">Couldn't load the archived call: ${full.error}</p>` : html`<p class="dim">${icon('refresh', 14, 'spin')} Loading the archived input and result…</p>`) : html`
        ${input != null ? block('Input', inputText(input), { href: inHref }) : t.orphan ? html`<p class="dim">Its call is not on this page, or it was cached without a call id.</p>` : html`<p class="dim">No input recorded.</p>`}
        ${resultRaw != null ? block('Result', res.text, { error: !!res.isError, href: resHref }) : t.noResult ? html`<p class="dim">No result linked to this call (not cached yet, on another page, or cached without a call id).</p>` : t.orphan ? '' : html`<p class="dim">No result recorded.</p>`}
        ${!ready ? html`<p class="dim">${full?.error ? html`<span class="err-text">${full.error}</span> ` : html`${icon('refresh', 14, 'spin')} Loading the whole call… `}${href ? html`<a href="${href}" target="_blank" rel="noopener">Open the full entry</a>` : ''}</p>` : ''}`}
    </div>` : ''}
  </div>`;
}

const whoItem = (x) => (x.type === 'tool' ? x.tool.who : x.who) || null;

export function eventRow(e) {
  return html`<div class="tool-ev" data-key="${e.key}"><span class="tool-ev-text">${e.text}</span>${e.ts ? html`<time title="${F.stamp(e.ts)}">${F.clock(e.ts)}</time>` : ''}</div>`;
}

/**
 * Fold a list of { type: 'tool' | 'event' | other } into rendered markup: `render(other)` draws
 * everything that is not a tool call or event. Contiguous tools/events become one group unless
 * showTools; events show as lines only with showEvents.
 */
export function foldTools(items, { render, groupKey, isOpen, toggleAct = 'tool-group-toggle', toolOpen, toolAct = 'tool-toggle', data = {}, listItems = false, attribution = null }) {
  const { showTools, showEvents } = st.ui.conv;
  const out = [];
  // Inside a list (<ol>) every folded piece is its own keyed <li>; render() returns its own <li>.
  const push = (key, m) => out.push(listItems ? html`<li class="arch-fold" data-key="${`f-${key}`}">${m}</li>` : m);
  let run = null;
  const flush = () => {
    if (!run) return;
    const list = run; run = null;
    const tools = list.filter((x) => x.type === 'tool');
    const events = list.filter((x) => x.type === 'event');
    if (showTools) {
      for (const x of list) {
        if (x.type === 'tool') push(x.tool.key, toolRow(x.tool, { open: toolOpen(x.tool.key), act: toolAct, data, attribution }));
        else if (showEvents) push(x.key, eventRow(x));
      }
      if (!showEvents && events.length) push(`ev-${events[0].key}`, html`<p class="tool-ev tool-ev-count dim" data-key="${`ev-${events[0].key}`}">${F.plural(events.length, 'event')} hidden (Show events)</p>`);
      return;
    }
    if (!tools.length && showEvents) { for (const x of events) push(x.key, eventRow(x)); return; }
    const first = list[0]; const last = list[list.length - 1];
    const key = groupKey(first);
    const open = isOpen(key);
    const counts = F.countBy(tools, (x) => x.tool.name);
    const names = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(' · ');
    const errors = tools.filter((x) => x.tool.isError).length;
    const label = [tools.length ? F.plural(tools.length, 'tool call') : '', events.length ? F.plural(events.length, 'event') : ''].filter(Boolean).join(', ');
    const preview = tools.length ? tools[tools.length - 1].tool.preview : events[events.length - 1].text;
    const ts0 = (first.tool || first).ts; const ts1 = (last.tool || last).ts;
    const attrs = Object.entries({ k: key, ...data }).map(([k, v]) => html` data-${k}="${v}"`);
    push(`g-${key}`, html`<div class="${cls('tgroup', open && 'is-open', !tools.length && 'tgroup-events')}" data-key="${`g-${key}`}">
      <button type="button" class="tgroup-btn" data-act="${toggleAct}"${attrs} aria-expanded="${open ? 'true' : 'false'}">${icon(open ? 'chevD' : 'chevR', 14)}${attribution && whoItem(first) ? attribution(whoItem(first)) : ''}<span class="tgroup-label">${label}</span>${names ? html`<span class="tgroup-names mono">${names}</span>` : ''}<span class="tgroup-preview mono" title="${preview}">${preview}</span>${errors ? chip(F.plural(errors, 'error'), 'attn') : ''}<span class="grow"></span>${ts0 ? html`<time>${F.clock(ts0)}${ts1 && ts1 !== ts0 ? `–${F.clock(ts1)}` : ''}</time>` : ''}</button>
      ${open ? html`<div class="tgroup-body">${list.map((x) => (x.type === 'tool' ? toolRow(x.tool, { open: toolOpen(x.tool.key), act: toolAct, data }) : eventRow(x)))}</div>` : ''}
    </div>`);
  };
  // A group never spans two sessions or roles: whose calls they are stays visible.
  let runWho = null;
  for (const x of items) {
    if (x.type === 'tool' || x.type === 'event') {
      const w = whoItem(x); const k = w ? `${w.sessionId}|${w.role}` : '';
      if (run && k !== runWho) flush();
      runWho = k;
      (run ||= []).push(x);
      continue;
    }
    flush();
    out.push(render(x));
  }
  flush();
  return out;
}

/** The Show tools / Show events switches (one setting for every view, saved in this browser). */
export function toolSwitches() {
  const { showTools, showEvents } = st.ui.conv;
  return html`<span class="tool-switches">
    <label class="switch"><input type="checkbox" role="switch" data-bind="ui.conv.showTools" data-rerender data-persist="showTools"${showTools ? html` checked` : ''}><span class="switch-track" aria-hidden="true"></span><span>Show tools</span></label>
    <label class="switch"><input type="checkbox" role="switch" data-bind="ui.conv.showEvents" data-rerender data-persist="showEvents"${showEvents ? html` checked` : ''}><span class="switch-track" aria-hidden="true"></span><span>Show events</span></label>
  </span>`;
}

export const toolActions = {
  'tool-toggle': (el) => {
    const k = el.dataset.k;
    const open = !st.ui.conv.tools[k];
    st.ui.conv.tools[k] = open;
    if (open && el.dataset.fk) loadFull(el.dataset.fk, Number(el.dataset.fid), el.dataset.frun || null);
    invalidate();
  },
  'tool-group-toggle': (el) => { const k = el.dataset.k; st.ui.conv.groups[k] = !st.ui.conv.groups[k]; invalidate(); },
};
