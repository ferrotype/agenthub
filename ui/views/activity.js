/** Activity: ask the hub, hub log stream, LLM status and hub info. */
import { html, raw, cls } from '../lib/html.js';
import { icon } from '../lib/icons.js';
import { md } from '../lib/md.js';
import * as F from '../lib/format.js';
import { st, invalidate, sessionById } from '../lib/store.js';
import { api } from '../lib/api.js';
import { attempt } from '../lib/ops.js';
import { btn, kv, secHead, sessionChip, timeAgo, lamp, convHref, agentMark } from './components.js';

const ERR_RE = /\b(error|failed|failure|exception|refused|denied|timed? ?out)\b/i;
const SID_RE = /\b(claude|codex):([0-9a-f][0-9a-f-]{6,})(…)?/gi;

/** Log text with session ids turned into conversation links (prefix match for shortened ids). */
function linkify(text) {
  const out = [];
  let last = 0;
  let m;
  SID_RE.lastIndex = 0;
  while ((m = SID_RE.exec(text))) {
    const full = `${m[1].toLowerCase()}:${m[2]}`;
    const s = sessionById(full) || st.sessions.find((x) => x.id.startsWith(full));
    out.push(text.slice(last, m.index));
    out.push(s ? html`<a class="log-sid" href="${convHref(s.id)}" title="${s.id}">${agentMark(s.agent)}${F.sessionTitle(s)}</a>` : m[0]);
    last = m.index + m[0].length;
  }
  out.push(text.slice(last));
  return out;
}

function askPanel() {
  const a = st.ui.ask;
  const l = st.llm || st.hub?.llm;
  const off = l && l.enabled === false;
  const suggestions = ['What needs me right now?', 'Summarize every running flow.', 'Which sessions are idle, and what were they last doing?'];
  return html`<section class="panel ask" aria-labelledby="ask-h">
    ${secHead('Ask the hub', { id: 'ask-h', meta: 'answers from the live summaries, digest and run states' })}
    <form class="ask-form" data-submit="ask">
      <label class="sr-only" for="ask-q">Question</label>
      <textarea id="ask-q" class="input" rows="2" data-bind="ui.ask.q" data-rerender data-enter-submit placeholder="${off ? 'The hub’s LLM is off, so it cannot answer questions.' : 'Which session touched src/limiter? Is anything stuck?'}"${off ? raw(' disabled') : ''}>${a.q}</textarea>
      <button type="submit" class="btn btn-primary"${a.pending || off || !a.q.trim() ? raw(' disabled') : ''}>${a.pending ? html`${icon('refresh', 16, 'spin')}<span>Asking…</span>` : html`${icon('send')}<span>Ask</span>`}</button>
    </form>
    ${!a.history.length && !off ? html`<div class="ask-suggest">${suggestions.map((q) => html`<button type="button" class="chip chip-button" data-act="ask-suggest" data-q="${q}">${q}</button>`)}</div>` : ''}
    ${off ? html`<p class="dim">${l.reason || 'No model is configured.'}</p>` : ''}
    <div class="ask-history">${a.history.map((h) => html`<article class="qa" data-key="${`qa${h.id}`}">
      <p class="qa-q">${icon('user', 14)}<span>${h.q}</span><time>${F.clock(h.ts)}</time></p>
      ${h.pending ? html`<div class="qa-a dim">${icon('refresh', 14, 'spin')} Thinking…</div>` : h.error ? html`<div class="qa-a err-text">${h.error}</div>` : html`<div class="qa-a md">${raw(md(h.a))}</div>`}
    </article>`)}</div>
  </section>`;
}

function logPanel() {
  const f = st.ui.log;
  const q = f.q.trim().toLowerCase();
  const lines = st.log.filter((l) => (!f.errorsOnly || ERR_RE.test(l.text)) && (!q || l.text.toLowerCase().includes(q)));
  const shown = lines.slice(-500);
  return html`<section class="panel logp" aria-labelledby="log-h">
    ${secHead('Hub log', { id: 'log-h', count: st.log.length, actions: html`
      <label class="search-field">${icon('search', 14)}<input class="input input-sm" type="search" placeholder="Filter lines" aria-label="Filter log lines" data-bind="ui.log.q" data-rerender data-search value="${f.q}"></label>
      <label class="check"><input type="checkbox" data-bind="ui.log.errorsOnly" data-rerender${f.errorsOnly ? raw(' checked') : ''}><span>Errors only</span></label>
      <label class="check"><input type="checkbox" data-bind="ui.log.follow" data-rerender${f.follow ? raw(' checked') : ''}><span>Follow</span></label>` })}
    ${shown.length ? html`<ol class="log" id="hub-log" tabindex="0" aria-label="Hub log lines">${shown.map((l) => html`<li class="${cls('log-line', ERR_RE.test(l.text) && 'is-err')}" data-key="${`l${l.seq}`}"><time title="${F.stamp(l.ts)}">${F.clock(l.ts, { seconds: true })}</time><span class="log-text">${linkify(l.text)}</span></li>`)}</ol>`
      : html`<p class="inline-empty">${st.log.length ? 'No line matches the filter.' : 'No log lines yet.'}</p>`}
    ${lines.length > shown.length ? html`<p class="dim">Showing the newest 500 of ${lines.length} matching lines.</p>` : ''}
  </section>`;
}

function llmPanel() {
  const l = st.llm || st.hub?.llm;
  if (!l) return html`<section class="panel">${secHead('LLM', { level: 2 })}<p class="dim">This hub does not report an LLM status.</p></section>`;
  const on = l.enabled !== false;
  return html`<section class="panel" aria-labelledby="llm-h">
    ${secHead(html`LLM <span class="${cls('onoff', on ? 'is-on' : 'is-off')}">${lamp(on ? 'working' : 'ended')}${on ? 'on' : 'off'}</span>`, { id: 'llm-h', actions: btn('', { act: 'llm-reload', ic: 'refresh', size: 'sm', variant: 'ghost', title: 'Reload LLM status', busyKey: 'llm' }) })}
    ${kv([
      ['Model', l.model || '—', true],
      l.reason ? ['Status', l.reason] : null,
      ['Calls', F.num(l.calls ?? 0)],
      ['Errors', l.errors ? html`<span class="err-text">${F.num(l.errors)}</span>` : '0'],
      ['Cost', F.money(l.cost ?? 0)],
      l.inputTokens != null ? ['Tokens', `${F.num(l.inputTokens)} in · ${F.num(l.outputTokens ?? 0)} out`] : null,
      l.lastCallAt ? ['Last call', timeAgo(l.lastCallAt)] : null,
      l.lastError ? ['Last error', html`<span class="err-text">${l.lastError}</span>`] : null,
      l.authFile ? ['Credentials', F.shortPath(l.authFile), true] : null,
    ])}
  </section>`;
}

function idList(ids) {
  const list = F.arr(ids).map((x) => (typeof x === 'string' ? x : x?.sessionId || x?.id)).filter(Boolean);
  return list.length ? html`<span class="chiplist">${list.map((id) => sessionChip(id))}</span>` : html`<span class="dim">none</span>`;
}

function hubPanel() {
  const h = st.hub || {};
  const started = F.toMs(h.startedAt);
  return html`<section class="panel" aria-labelledby="hub-h">
    ${secHead('Hub', { id: 'hub-h' })}
    ${kv([
      ['Version', h.version || '—', true],
      ['Started', started ? html`${timeAgo(started)} <span class="dim">(up ${F.since(started)})</span>` : '—'],
      ['Home', F.shortPath(h.home) || '—', true],
      ['Address', location.host, true],
      ['Live stream', html`${lamp(st.conn === 'live' ? 'working' : st.conn === 'down' ? 'attention' : 'waiting')}${st.conn === 'live' ? 'connected' : st.conn === 'down' ? 'disconnected' : st.conn === 'paused' ? 'paused while hidden' : 'reconnecting'}`],
      ['Held Stop hooks', idList(h.holds)],
      ['Mailbox pollers', idList(h.mailboxes)],
      h.hookClient ? ['Hook client', F.shortPath(h.hookClient), true] : null,
    ])}
  </section>`;
}

export function renderActivity() {
  return html`<div class="view-pad act">
    <div class="act-main">${askPanel()}${logPanel()}</div>
    <aside class="act-side">${llmPanel()}${hubPanel()}</aside>
  </div>`;
}

let askSeq = 0;

export const activityActions = {
  ask: async () => {
    const a = st.ui.ask;
    const q = a.q.trim();
    if (!q || a.pending) return;
    const item = { id: ++askSeq, q, ts: Date.now(), pending: true, a: '', error: null };
    a.history.unshift(item);
    a.q = '';
    a.pending = true;
    invalidate();
    try {
      const r = await api('/api/llm/ask', { method: 'POST', body: { question: q } });
      item.a = String(r?.answer ?? '').trim() || '_The hub returned an empty answer._';
    } catch (err) {
      item.error = err.message;
    } finally {
      item.pending = false;
      a.pending = false;
      if (a.history.length > 20) a.history.length = 20;
      invalidate();
    }
  },
  'ask-suggest': (el) => { st.ui.ask.q = el.dataset.q || ''; st.ui.focus = '#ask-q'; invalidate(); },
  'llm-reload': async () => {
    const r = await attempt('Reload LLM status', () => api('/api/llm'), { busy: 'llm', ok: 'LLM status reloaded' });
    if (r.ok && r.value) { st.llm = r.value; invalidate(); }
  },
};

