/** A context request belongs to one pause, role binding, workspace, view and location. */
import { html, cls } from '../lib/html.js';
import { api, enc } from '../lib/api.js';
import { st, invalidate, sessionById, runById, flowForRun } from '../lib/store.js';
import { btn } from './components.js';

function target(run, draft) {
  const role = 'implementer', sid = run.bindings?.[role];
  const launch = sid ? Object.values(run.launch || {}).find((l) => l.sessionId === sid) : run.launch?.[role];
  const cwd = launch?.cwd || sessionById(sid)?.cwd || '';
  const item = draft.items.find((it) => it.id === draft.selected);
  const file = draft.sourceFile || (run.gate?.review?.subject === 'code' ? item?.file : '');
  const lines = draft.sourceFile ? '' : String(item?.lines || '').trim();
  const view = draft.contextView || 'source';
  const diffAll = !!draft.diffAll;
  const key = JSON.stringify([run.id, draft.since, role, sid, cwd, sessionById(sid)?.launchWorkspace, view, draft.selected, file, lines, diffAll]);
  return { key, role, sid, cwd, file, lines, view, diffAll };
}

function request(run, d, t) {
  d.context?.controller?.abort();
  const req = d.context = { key: t.key, loading: true, controller: new AbortController() };
  const q = new URLSearchParams({ role: t.role });
  if (t.sid) q.set('sessionId', t.sid);
  if (t.cwd) q.set('cwd', t.cwd);
  if (t.view === 'diff' && t.file && !t.diffAll) q.set('path', t.file);
  if (t.view === 'source') {
    q.set('path', t.file);
    if (t.lines) {
      if (!/^\d+(?:\s*-\s*\d+)?$/.test(t.lines)) { req.loading = false; req.error = 'Invalid finding lines. Edit to a line number or start-end range.'; return; }
      const [from, to = from] = t.lines.split(/\s*-\s*/);
      q.set('from', from); q.set('to', to);
    }
  }
  api(`/api/runs/${enc(run.id)}/${t.view === 'diff' ? 'diff' : 'code'}?${q}`, { signal: req.controller.signal })
    .then((data) => {
      if (data.role !== t.role || (t.sid && data.sessionId !== t.sid)) throw new Error('Context belongs to a different role binding. Refresh the run.');
      req.data = data;
    }).catch((err) => { if (err.name !== 'AbortError') { req.error = err.message; req.meta = err.body; } })
    .finally(() => {
      req.loading = false;
      const current = runById(run.id);
      if (st.ui.runs.gate?.[run.id] === d && d.context === req && current?.gate && target(current, d).key === req.key) invalidate();
    });
}

export function reviewSource(run, d) {
  const roles = flowForRun(run)?.roles || run.bindings || {};
  if (!Object.hasOwn(roles, 'implementer')) {
    d.context?.controller?.abort(); d.context = null;
    return html`<aside class="review-source" id="${`review-source-${run.id}`}" tabindex="-1" aria-label="Finding context"><p role="status">This run has no implementer role. Source excerpts and working-tree diffs are unavailable.</p></aside>`;
  }
  const t = target(run, d), noLocation = t.view === 'source' && !t.file;
  if (d.context?.key !== t.key) {
    d.context?.controller?.abort();
    d.context = null;
    if (!noLocation) request(run, d, t);
  }
  const req = d.context, data = req?.data, meta = data || req?.meta;
  const cwd = meta?.cwd || t.cwd;
  const folder = cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || cwd : 'Workspace not known';
  const tabs = (v, label) => html`<button type="button" class="${cls('seg-btn', t.view === v && 'is-on')}" data-act="review-view" data-id="${run.id}" data-v="${v}" aria-pressed="${t.view === v ? 'true' : 'false'}">${label}</button>`;
  return html`<aside class="review-source" id="${`review-source-${run.id}`}" tabindex="-1" aria-label="Finding context">
    <div class="review-context-bar"><div class="seg" role="group" aria-label="Code context view">${tabs('source', 'Source')}${tabs('diff', 'Diff')}</div>${btn('Refresh', { act: 'review-refresh', data: { id: run.id }, size: 'sm', ic: 'refresh', disabled: noLocation })}</div>
    ${d.selected ? html`<button type="button" class="linkbtn review-back" data-act="review-back" data-id="${run.id}">Back to selected finding</button>` : ''}
    <details class="review-provenance" data-key="${`provenance-${run.id}`}">
      <summary class="review-location" aria-label="Workspace provenance"><strong>Implementer</strong> · <span class="mono">${folder}</span>${meta?.branch ? html` · <span class="mono">${meta.branch}</span>` : meta?.repo === false ? ' · not a Git repository' : ''}</summary>
      <dl><dt>Workspace</dt><dd class="mono">${cwd || 'Not known'}</dd><dt>Session</dt><dd class="mono">${meta?.sessionId || t.sid || 'Not bound'}</dd></dl>
    </details>
    ${t.view === 'diff' ? html`<div class="review-context-bar"><span class="review-file mono" title="${t.diffAll ? '' : t.file || ''}">${!t.diffAll && t.file ? t.file.split('/').at(-1) : 'Whole workspace'}</span>${t.file ? btn(t.diffAll ? 'Selected file' : 'Whole workspace', { act: 'review-diff-scope', data: { id: run.id, v: t.diffAll ? 'file' : 'all' }, size: 'sm' }) : ''}</div>` : ''}
    ${noLocation ? html`<p class="dim" role="status">${run.gate.review.subject !== 'code' ? 'This is not a code review; it has no automatic source excerpt.' : 'This finding has no file location. Select a finding with a file to see source.'}</p>`
      : req?.loading ? html`<p role="status">Loading ${t.view === 'source' ? t.file : 'working-tree diff'}…</p>`
      : req?.error ? html`<p class="err-text" role="alert">${req.error}</p>`
      : data ? t.view === 'source' ? html`
        <p class="review-file mono">${data.path} · ${data.start}–${data.end} of ${data.total} lines</p>
        ${data.truncated ? html`<p class="review-warning" role="status">Excerpt truncated. Requested lines ${data.from}–${data.to}; showing at most 240 lines / 100,000 characters.</p>` : ''}
        <div class="review-code" tabindex="0" aria-label="Source excerpt">${data.lines.map((l) => html`<div class="${cls('code-line', l.hit && 'is-hit')}"><span class="code-number" aria-label="${`Line ${l.n}${l.hit ? ', requested' : ''}`}">${l.n}</span><code>${l.text || ' '}</code></div>`)}</div>`
        : html`${!data.repo ? html`<p role="status">This workspace is not a Git repository. File excerpts are still available.</p>` : html`
          <p class="dim">Staged + unstaged changes ${data.base === 'unborn' ? '(no commit yet)' : 'against HEAD'}. Untracked files are listed below; ignored files are excluded.</p>
          ${data.truncated ? html`<p class="review-warning" role="status">Diff truncated at 200,000 bytes. Inspect the full diff in this workspace.</p>` : ''}
          ${data.diff ? html`<pre class="review-diff" tabindex="0" aria-label="Working-tree diff">${data.diff}</pre>` : html`<p role="status">No tracked changes in ${data.path ? 'this file' : 'this workspace'}.</p>`}
          <details class="review-untracked" open><summary>Untracked files (${data.untracked.length}${data.untrackedTruncated ? '+' : ''})</summary>
            ${data.untrackedTruncated ? html`<p role="status">File list truncated at 64,000 bytes.</p>` : ''}
            ${data.untracked.length ? html`<ul>${data.untracked.map((file) => html`<li><button type="button" class="linkbtn mono" data-act="review-file" data-id="${run.id}" data-file="${file}">${file}</button></li>`)}</ul>` : html`<p class="dim">No untracked files.</p>`}
          </details>`}` : ''}
  </aside>`;
}
