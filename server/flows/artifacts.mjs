/**
 * Artifact revisions (docs/api.md: Artifact revision): a plan, review or design stored exactly as it was
 * validated, addressed by an id that never changes meaning. A revision is immutable: an owner amendment or a
 * resent plan is a new revision with `parentId` pointing at the one it replaces, so the original and every
 * decision about it stay readable. Nothing here routes a run: publishing is a write, completing a step is the
 * flow engine's business (server/flows/engine.mjs, step executions).
 *
 * Validation is the schema check's (server/flows/schema.mjs: schema + cross-field rules); content is canonical JSON
 * (sorted keys), hashed with SHA-256; a canonical document over ARTIFACT_MAX_BYTES is refused whole, never clipped.
 */
import crypto from 'node:crypto';
import { validate, consistency } from './schema.mjs';

export const ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;
export const FINDINGS_PAGE_MAX = 200;

/** An error the API answers with `{ error, code, ...extra }` (the hub spreads `body`). */
const fail = (status, code, msg, extra = {}) => Object.assign(new Error(msg), { status, code, ...extra, body: { code, ...extra } });
const badRequest = (msg, { code = 'invalid', ...extra } = {}) => fail(400, code, msg, extra);
const conflict = (msg, { code = 'conflict', ...extra } = {}) => fail(409, code, msg, extra);

/** JSON with object keys sorted at every level: the same document always hashes the same. */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}
export const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
export const newArtifactId = () => `a${crypto.randomBytes(6).toString('hex')}`;

/** One line about an artifact, for history entries, cards and compact handoffs. */
export function summaryOf(kind, v) {
  if (!v || typeof v !== 'object') return '';
  if (kind === 'review') return `${v.verdict} with ${Array.isArray(v.items) ? v.items.length : 0} item(s)`;
  if (kind === 'plan') return `${(Array.isArray(v.steps) ? v.steps : []).length} step(s): ${v.title || ''}`;
  if (kind === 'design') return `${v.title || ''}: ${v.decision?.option || ''}`;
  return String(v.title || v.summary || '').slice(0, 200);
}

/** The itemised part of an artifact that can be paged: review items (findings) or plan steps. */
export function itemsOf(kind, v) {
  if (kind === 'review') return Array.isArray(v?.items) ? v.items : [];
  if (kind === 'plan') return Array.isArray(v?.steps) ? v.steps : [];
  return null;
}
const compactItem = (kind, it) => (kind === 'review'
  ? { id: it.id, severity: it.severity, kind: it.kind, title: it.title, file: it.file ?? null, lines: it.lines ?? null, step: it.step ?? null }
  : { id: it.id, title: it.title, dependsOn: Array.isArray(it.dependsOn) ? it.dependsOn : [], files: Array.isArray(it.files) ? it.files.length : 0 });

/**
 * The id a stored artifact of a run gets when it is imported from the run's JSON (recorded before revisions
 * existed): a function of what was recorded, so every start imports the same ids. `variant` separates the
 * original of an owner-edited review from the edited value.
 */
export function legacyRevisionId(runId, entry, value, variant = '') {
  return `aL${sha256([runId, entry.kind, entry.step || '', entry.round ?? '', entry.ts ?? '', variant, canonical(value)].join('\0')).slice(0, 14)}`;
}

export class Artifacts {
  constructor(hub, schemas) { this.hub = hub; this.schemas = schemas; }
  get db() { return this.hub.db; }

  /** Validate `content` against a known schema. Returns what a revision stores, or throws 400 / 413 with the problems. */
  prepare(schemaId, content) {
    const schema = typeof schemaId === 'string' ? this.schemas.get(schemaId) : null;
    if (!schema) throw badRequest(`unknown schema ${JSON.stringify(schemaId ?? null)} (known: ${[...this.schemas.keys()].join(', ')})`, { code: 'unknown_schema' });
    if (!content || typeof content !== 'object' || Array.isArray(content)) throw badRequest('content must be a JSON object', { code: 'invalid' });
    const text = canonical(content); const bytes = Buffer.byteLength(text);
    if (bytes > ARTIFACT_MAX_BYTES) throw fail(413, 'too_large', `artifact too large: ${bytes} bytes of canonical JSON (limit ${ARTIFACT_MAX_BYTES})`, { bytes, limit: ARTIFACT_MAX_BYTES });
    const problems = [...validate(schema, content), ...consistency(schema.kind, content)];
    if (problems.length) throw badRequest(`${schemaId}: ${problems.length} problem(s): ${problems.map((e) => `${e.path} ${e.message}`).join('; ')}`, { code: 'invalid', problems });
    return { kind: schema.kind, schema: schemaId, text, bytes, hash: sha256(text), summary: summaryOf(schema.kind, content) };
  }

  /**
   * Store a validated revision. The caller has authorized the write (the engine checks the execution and role).
   * With an `idempotencyKey`, the same key and content again returns the revision already stored; the same key
   * with other content is a 409 that names it.
   */
  publish(run, { schema, content, executionId = null, step = null, role = null, sessionId = null, source = 'api', parentId = null, messageId = null, idempotencyKey = null, audit = null }) {
    if (!this.db) throw new Error('no database: artifacts cannot be stored');
    const p = this.prepare(schema, content);
    if (idempotencyKey != null) {
      if (typeof idempotencyKey !== 'string' || !idempotencyKey || idempotencyKey.length > 128) throw badRequest('idempotencyKey must be a string of at most 128 characters');
      const prev = this.db.artifactByKey(run.id, idempotencyKey);
      if (prev) {
        if (prev.hash === p.hash && prev.schema === p.schema) return prev;
        throw conflict(`idempotency key ${idempotencyKey} was already used for a different artifact (${prev.id})`, { code: 'key_reused', artifact: prev });
      }
    }
    if (parentId != null) {
      const parent = typeof parentId === 'string' ? this.db.artifact(parentId) : null;
      if (!parent || parent.runId !== run.id) throw badRequest(`parent revision ${JSON.stringify(parentId)} is not an artifact of run ${run.id}`, { code: 'unknown_parent' });
      if (parent.kind !== p.kind) throw badRequest(`parent revision ${parent.id} is a ${parent.kind}, not a ${p.kind}`, { code: 'parent_kind' });
    }
    const rev = { id: newArtifactId(), runId: run.id, executionId, step, role, sessionId, kind: p.kind, schema: p.schema, content: p.text, hash: p.hash, bytes: p.bytes, summary: p.summary, parentId, source, messageId, idempotencyKey, audit, createdAt: Date.now() };
    this.db.insertArtifact(rev);
    return this.db.artifact(rev.id);
  }

  /** Import a value recorded on a run before revisions existed, under its deterministic id; already imported = returned as is. Never validated again: it is history. */
  importLegacy(run, entry, value, { variant = '', parentId = null, audit = null } = {}) {
    if (!this.db) return null;
    const id = legacyRevisionId(run.id, entry, value, variant);
    const have = this.db.artifact(id);
    if (have) return have;
    const schema = typeof value?.schema === 'string' ? value.schema : `${entry.kind}.v1`;
    const text = canonical(value);
    this.db.insertArtifact({ id, runId: run.id, executionId: null, step: entry.step || null, role: entry.role || null, sessionId: entry.sessionId || null, kind: entry.kind, schema, content: text, hash: sha256(text), bytes: Buffer.byteLength(text), summary: summaryOf(entry.kind, value), parentId, source: 'legacy', messageId: null, idempotencyKey: null, audit: { ...(audit || {}), provenance: { from: 'run.artifacts', step: entry.step || null, round: entry.round ?? null, ts: entry.ts ?? null, execution: 'unknown' } }, createdAt: entry.ts || Date.now() });
    return this.db.artifact(id);
  }

  get(id, { content = false } = {}) { return this.db?.artifact(id, { content }) || null; }
  list(runId) { return this.db?.artifacts(runId) || []; }

  /** A page of a review's findings (or a plan's steps): stable ids, compact entries, `next` = the id to continue after. */
  findings(id, { after = null, limit = 50 } = {}) {
    const rev = this.get(id, { content: true });
    if (!rev) return null;
    const items = itemsOf(rev.kind, rev.content);
    if (!items) throw badRequest(`a ${rev.kind} has no itemised part to page`, { code: 'not_itemised' });
    const lim = Math.max(1, Math.min(FINDINGS_PAGE_MAX, Number(limit) || 50));
    let start = 0;
    if (after != null && after !== '') {
      const i = items.findIndex((it) => it?.id === String(after));
      if (i < 0) throw badRequest(`no item ${JSON.stringify(after)} in ${rev.id}`, { code: 'unknown_item' });
      start = i + 1;
    }
    const page = items.slice(start, start + lim);
    const hasMore = start + lim < items.length;
    return { artifact: { id: rev.id, kind: rev.kind, schema: rev.schema, hash: rev.hash }, total: items.length, items: page.map((it) => compactItem(rev.kind, it)), hasMore, next: hasMore ? page[page.length - 1].id : null };
  }

  /** One finding (or plan step), complete. */
  finding(id, itemId) {
    const rev = this.get(id, { content: true });
    if (!rev) return null;
    const items = itemsOf(rev.kind, rev.content) || [];
    const it = items.find((x) => x?.id === String(itemId));
    return it ? { artifact: { id: rev.id, kind: rev.kind, schema: rev.schema, hash: rev.hash }, item: it } : null;
  }
}
