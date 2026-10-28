/**
 * Owner review drafts (docs/api.md: Review workspace): what the owner typed at a review pause — item decisions and
 * edits, the summary, the note, the files marked viewed — kept by the hub under the review revision it belongs to
 * (`gate:<since>` for a pause, `review:<artifactId>` for the viewed state of a finished review), so a reload, another
 * tab or a reconnect finds it instead of starting over. A save carries the revision it was based on (`rev`, 0 for a
 * first save): a save on a stale rev is a conflict (409 `draft_conflict`) that answers with the current draft, never
 * a silent overwrite. Nothing here resolves a gate: the draft is the owner's working copy; `POST /api/runs/:id/gate`
 * with the edited review is what acts, and the draft stays as history.
 */
export const DRAFT_MAX_BYTES = 3 * 1024 * 1024; // above a review artifact's own limit (2 MiB): a draft copies the items it decides on
const KEY_RE = /^(gate:\d{1,16}|review:[\w-]{1,40})$/;
const fail = (status, code, msg, extra = {}) => Object.assign(new Error(msg), { status, code, body: { code, ...extra } });

export class ReviewDrafts {
  constructor(hub) { this.hub = hub; }
  get db() { return this.hub.db; }

  static key(key) {
    if (typeof key !== 'string' || !KEY_RE.test(key)) throw fail(400, 'invalid_key', 'key must be gate:<since> (a review pause) or review:<artifactId> (a finished review)');
    return key;
  }

  /** The draft under `key`, or an empty one at rev 0. */
  get(runId, key) {
    const k = ReviewDrafts.key(key);
    return this.db?.reviewDraft(runId, k) || { key: k, rev: 0, data: null, client: null, updatedAt: null };
  }

  /**
   * Store `data` as the next revision of the draft, if `rev` is the revision it was based on. The same save again
   * (the answer was lost: same client, same content, one revision behind) is answered with the revision it already
   * made (`repeated: true`), not a conflict with itself.
   */
  save(runId, body) {
    const { key, rev, data, client = null } = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const k = ReviewDrafts.key(key);
    if (!Number.isInteger(rev) || rev < 0) throw fail(400, 'invalid_rev', 'rev must be the integer revision this save is based on (0 for a new draft)');
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'invalid_data', 'data must be a JSON object');
    if (client != null && (typeof client !== 'string' || client.length > 64)) throw fail(400, 'invalid_client', 'client must be a short string');
    const text = JSON.stringify(data);
    const bytes = Buffer.byteLength(text);
    if (bytes > DRAFT_MAX_BYTES) throw fail(413, 'too_large', `the draft is ${bytes} bytes (limit ${DRAFT_MAX_BYTES})`, { bytes, limit: DRAFT_MAX_BYTES });
    if (!this.db) throw fail(503, 'no_store', 'this hub cannot store drafts');
    const at = Date.now();
    let saved = null;
    this.db.tx(() => {
      const ok = this.db.saveReviewDraft(runId, k, { rev, data: text, client, at });
      if (ok) saved = this.db.reviewDraft(runId, k);
    });
    if (!saved) {
      const current = this.db.reviewDraft(runId, k) || { key: k, rev: 0, data: null, client: null, updatedAt: null };
      if (current.rev === rev + 1 && current.client === client && JSON.stringify(current.data) === text) return { key: k, rev: current.rev, updatedAt: current.updatedAt, repeated: true };
      throw fail(409, 'draft_conflict', `the draft was changed since revision ${rev} (now ${current.rev}${current.client ? `, by ${current.client}` : ''}); load it before saving over it`, { current });
    }
    return { key: saved.key, rev: saved.rev, updatedAt: saved.updatedAt };
  }
}
