/**
 * Parallel specialist review on the run page (docs/specialist-review.md). The decision itself reuses the review
 * gate (ui/views/runs.js: Keep / Drop / Edit / Add, notes, saved drafts, the review workspace); this module adds what
 * is particular to several reviewers on one commit: each reviewer's state with its evidence and a retry for an
 * incomplete one, the reviewer group and source of every finding, and the decision buttons. Approval stays disabled
 * until every review is valid for the assigned commit; the hub refuses it in that case as well.
 */
import { html, cls } from '../lib/html.js';
import * as F from '../lib/format.js';
import { invalidate, runById, toast, isBusy, setBusy } from '../lib/store.js';
import { api, enc, token as apiToken } from '../lib/api.js';
import { attempt, loadRun, refreshSoon } from '../lib/ops.js';
import { dropDraft } from '../lib/review.js';
import { btn, chip, timeAgo } from './components.js';

const STATUS = {
  pending: ['Reviewing', 'live'], valid: ['Complete', 'done'], blocked: ['Blocked', 'attn'], invalid: ['Invalid review', 'attn'],
  'wrong-commit': ['Wrong commit', 'attn'], 'timed-out': ['Timed out', 'attn'], failed: ['Failed', 'attn'], missing: ['Not started', 'muted'],
};
const short = (sha) => String(sha || '').slice(0, 12);
const statusChip = (s) => { const [label, kind] = STATUS[s] || [s, 'muted']; return chip(label, kind); };
export const isSpecialistGate = (run) => run?.status === 'paused' && run.gate?.kind === 'specialists';

/** The status line while reviewers work. */
export function specialistStatus(run) {
  const s = run.specialists;
  if (!s || run.status !== 'running' || run.step !== 'reviews') return '';
  const list = F.arr(s.reviewers); const settled = list.filter((r) => r.status !== 'pending').length;
  return html`Review round ${s.round} of <span class="mono" title="${s.commit}">${short(s.commit)}</span>: ${settled} of ${list.length} reviews in. You decide once every reviewer has answered, failed or timed out.`;
}

function reviewerRow(run, r, { retry = false } = {}) {
  const busy = isBusy(`sr-retry:${run.id}`);
  return html`<li class="${cls('sr-reviewer', `sr-${r.status}`)}" data-key="${r.role}">
    <div class="sr-reviewer-head"><strong>${r.label}</strong>${r.status === 'pending' && !r.deliveredAt ? chip('Awaiting delivery', 'muted', 'The timer starts at delivery. If this session cannot resume, open its Reviewer run and stop it. Retry that reviewer when the round settles.') : statusChip(r.status)}${r.status === 'valid' || r.status === 'blocked' ? html`<span class="dim">${String(r.verdict || '').replace('_', ' ')} · ${F.plural(r.items || 0, 'finding')}</span>` : ''}${r.attempt > 1 ? html`<span class="dim">attempt ${r.attempt}</span>` : ''}</div>
    ${r.question ? html`<p class="sr-question dim">${r.question}</p>` : ''}
    ${r.detail ? html`<p class="${cls('sr-detail', r.status !== 'valid' && 'err-text')}">${r.detail}</p>` : ''}
    <p class="sr-evidence dim">${r.runId ? html`<a href="${`#/runs/${r.runId}`}">Reviewer run ${r.runId}</a>` : 'No reviewer run'}${r.artifactId ? html` · review <a class="mono" href="${`/api/artifacts/${enc(r.artifactId)}?download=1${apiToken ? `&token=${enc(apiToken)}` : ''}`}" download>${r.artifactId}</a>` : ''}${r.reviewedCommit ? html` · reviewed <span class="mono" title="${r.reviewedCommit}">${short(r.reviewedCommit)}</span>` : ''}${r.endedAt ? html` · ${timeAgo(r.endedAt)}` : ''}</p>
    ${retry && r.status !== 'valid' ? btn(`Retry ${r.label}`, { act: 'sr-retry', data: { id: run.id, role: r.role }, size: 'sm', ic: 'retry', disabled: busy, busyKey: `sr-retry:${run.id}`, title: 'Ask only this reviewer again on the same commit; every valid review is kept' }) : ''}
  </li>`;
}

function checkEvidence(run) {
  const check = run.specialists?.verification;
  if (!check) return '';
  const label = { passed: 'Tests passed', untested: 'Untested', 'not-run': 'Tests not run' }[check.status];
  return html`<p class="sr-check">${chip(label, check.status === 'passed' ? 'done' : 'attn')}${check.command ? html` <code>${check.command}</code>` : ''} ${check.detail}</p>`;
}

/** Each reviewer at the decision: its result, evidence and, when incomplete, a retry for it alone. */
export function specialistReviewers(run) {
  const g = run.gate; const list = F.arr(g.reviewers);
  const open = list.filter((r) => r.status !== 'valid');
  return html`<div class="sr-round">
    <p class="sr-round-head">Round ${g.round} · commit <span class="mono" title="${g.commit}">${short(g.commit)}</span>${g.git?.branch ? html` on <span class="mono">${g.git.branch}</span>` : ''} · ${list.length - open.length} of ${list.length} reviews valid</p>
    ${checkEvidence(run)}
    ${open.length ? html`<p class="sr-blocked" role="status">Approval is blocked (${open.map((r) => `${r.label}: ${(STATUS[r.status]?.[0] || r.status).toLowerCase()}`).join('; ')}). Retry the affected reviewer, send the findings you keep to the implementer, or return the work with a note.</p>` : ''}
    <ul class="sr-reviewers">${list.map((r) => reviewerRow(run, r, { retry: true }))}</ul>
    ${open.length > 1 ? btn(`Retry ${open.length} incomplete reviews`, { act: 'sr-retry', data: { id: run.id }, size: 'sm', ic: 'retry', busyKey: `sr-retry:${run.id}` }) : ''}
  </div>`;
}

/** While a round runs: who has answered (the decision opens when every reviewer has settled). */
export function specialistPanel(run) {
  const s = run.specialists;
  if (!s || !s.round || isSpecialistGate(run)) return '';
  const decisions = F.arr(s.decisions);
  return html`<section class="comparison-panel sr-panel"><h3>Specialist review · round ${s.round}</h3>
    <p class="dim">Every reviewer checks commit <span class="mono" title="${s.commit}">${short(s.commit)}</span> independently and read-only.${s.timeoutMin ? ` Reviewers have ${s.timeoutMin} min after delivery.` : ''}</p>
    ${checkEvidence(run)}
    ${s.error ? html`<p class="err-text">${s.error}</p>` : ''}
    <ul class="sr-reviewers">${F.arr(s.reviewers).map((r) => reviewerRow(run, r))}</ul>
    ${decisions.length ? html`<details><summary>${F.plural(decisions.length, 'decision')}</summary><ul class="sr-decisions">${decisions.map((d) => html`<li>Round ${d.round} · <span class="mono">${short(d.commit)}</span> · <strong>${d.action}</strong>${d.roles ? ` ${d.roles.join(', ')}` : ''}${d.kept != null ? ` · ${d.kept} kept, ${d.dropped} dropped${d.added ? `, ${d.added} added` : ''}` : ''}${d.note ? html` · <span class="dim">${F.clip(d.note, 120)}</span>` : ''} · ${timeAgo(d.at)}</li>`)}</ul></details>` : ''}
  </section>`;
}

const sourceOf = (run, id) => run.gate?.sources?.[id] || null;
/** A reviewer heading before the first visible finding of each reviewer (owner-added findings form their own group). */
export function specialistGroupHead(run, d, i, visible) {
  const label = (it) => sourceOf(run, it.id)?.label || 'Added by you';
  const it = d.items[i];
  const prev = d.items.slice(0, i).filter(visible).at(-1);
  if (prev && label(prev) === label(it)) return '';
  const n = d.items.filter((x) => visible(x) && label(x) === label(it)).length;
  return html`<li class="sr-group" aria-hidden="true"><span>${label(it)}</span><span class="dim">${F.plural(n, 'finding')}</span></li>`;
}

/** Where a finding came from: its reviewer, its own id and the stored review. */
export function specialistSource(run, it) {
  const src = sourceOf(run, it.id);
  if (!src) return html`<p class="sr-source dim">Added by you</p>`;
  return html`<p class="sr-source dim">From ${src.label} · reviewer item <span class="mono">${src.itemId}</span>${src.artifactId ? html` · review <span class="mono">${src.artifactId}</span>` : ''}</p>`;
}

/** The decision: one set of findings to the implementer, an approval (only when every review is valid), or a return with a note. */
export function specialistActions(run, d, blocked) {
  const g = run.gate;
  const kept = d.items.filter((it) => !it.dropped).length;
  const incomplete = F.arr(g.reviewers).filter((r) => r.status !== 'valid');
  const approveWhy = blocked || (incomplete.length ? `Every reviewer needs a valid review of ${short(g.commit)} first: ${incomplete.map((r) => r.label).join(', ')}` : null);
  const passWhy = blocked || (!kept ? 'Every finding is dropped: approve, or return the work with a note' : null);
  const returnWhy = blocked || (!String(d.note || '').trim() ? 'Write a note for the implementer first' : null);
  return html`<div class="run-actions gate-actions">
    ${btn(`Send ${F.plural(kept, 'finding')} → Implement`, { act: 'sr-pass', data: { id: run.id }, variant: 'primary', size: 'sm', busyKey: `gate:${run.id}`, disabled: !!passWhy, title: passWhy })}
    ${btn('Approve commit', { act: 'sr-approve', data: { id: run.id }, size: 'sm', busyKey: `gate:${run.id}`, disabled: !!approveWhy, title: approveWhy })}
    ${btn('Return to implementer', { act: 'sr-return', data: { id: run.id }, size: 'sm', busyKey: `gate:${run.id}`, disabled: !!returnWhy, title: returnWhy })}
  </div>`;
}

/** Retry one reviewer (data-role) or every incomplete one. The owner's saved decisions carry over to the next pause. */
async function retry(el, draftOf) {
  const { id, role } = el.dataset;
  const run = runById(id); if (!run?.gate || run.gate.kind !== 'specialists') return;
  const busyKey = `sr-retry:${id}`;
  if (isBusy(busyKey)) return;
  const d = draftOf(run);
  setBusy(busyKey, true); invalidate();
  let flushed;
  try { flushed = d ? await dropDraft(id, d) : { ok: true }; } finally { setBusy(busyKey, false); }
  if (!flushed.ok) { toast(flushed.reason === 'conflict' ? 'This review was edited elsewhere. Choose Use theirs or Keep mine first.' : `The saved draft could not be loaded (${flushed.error}).`, { kind: 'error', title: 'Retry reviewer' }); invalidate(); return; }
  const r = await attempt('Retry reviewer', () => api(`/api/runs/${enc(id)}/gate`, { method: 'POST', body: { action: 'retry', since: run.gate.since, round: run.gate.round, commit: run.gate.commit, draftRev: d?.rev || 0, ...(role ? { roles: [role] } : {}), note: d?.note || '' } }), { busy: busyKey, ok: 'Asked again; valid reviews are kept' });
  if (r.ok) { loadRun(id); refreshSoon(); invalidate(); }
}

/** Actions for runsActions: the pass / approve / return buttons go through the review gate's own submit. */
export function specialistActionHandlers({ submit, draftOf }) {
  return {
    'sr-pass': (el) => submit(el.dataset.id, 'pass'),
    'sr-approve': (el) => submit(el.dataset.id, 'approve'),
    'sr-return': (el) => submit(el.dataset.id, 'return'),
    'sr-retry': (el) => retry(el, draftOf),
  };
}

/** The body fields a specialist decision adds, and its labels. */
export function specialistSubmit(run) {
  if (run?.gate?.kind !== 'specialists') return null;
  return {
    body: { round: run.gate.round, commit: run.gate.commit },
    labels: { pass: 'Send findings', approve: 'Approve commit', return: 'Return to implementer' },
    ok: { pass: 'Findings sent to the implementer', approve: 'Approved', return: 'Returned to the implementer' },
  };
}
