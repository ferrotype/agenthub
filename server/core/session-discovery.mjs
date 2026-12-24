/**
 * Finding an existing conversation by name, id, project, model or state (docs/api.md: Session collaboration).
 * Read-only: a lookup starts, wakes, renames and records nothing. A conversation is its session id. A name narrows the
 * choice and never makes it, so when several conversations share one, the answer is the candidates.
 */
import { fail } from './identity.mjs';
import { activityOf, shortId, titleOf } from './reach.mjs';

const PROVIDERS = ['claude', 'codex'];
const STATES = ['working', 'needs-input', 'idle', 'ended'];
const TEXT_FILTERS = ['name', 'id', 'provider', 'project', 'model', 'status'];
const LIMIT = 20;
const MAX_LIMIT = 100;
const ID_CHARS = 8; // what is shown as the short id is also the least that names a conversation

/** Names as people type them: case, accents and spacing do not count. */
const plain = (v) => String(v ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const has = (value, part) => plain(value).includes(plain(part));
const given = (v) => v !== undefined && v !== null && v !== '';

export class SessionDiscovery {
  constructor(hub) { this.hub = hub; }

  /** Conversations a person would recognise: no helper threads, none archived in Codex. Live ones first, then the most recent. */
  visible() {
    return Object.values(this.hub.sessions).filter((s) => PROVIDERS.includes(s.agent) && !s.helper && !s.codexArchived)
      .sort((a, b) => Number(a.status === 'ended') - Number(b.status === 'ended') || (b.lastEventAt || 0) - (a.lastEventAt || 0));
  }

  /** The conversations an id names: the whole id, with or without its provider, else every one it is the beginning of. */
  byId(value, list = this.visible()) {
    const [, provider, id] = /^(?:(claude|codex):)?(.*)$/s.exec(String(value).trim().toLowerCase());
    const mine = list.filter((s) => !provider || s.agent === provider);
    const exact = mine.filter((s) => s.sessionId.toLowerCase() === id);
    return exact.length || id.length < ID_CHARS ? exact : mine.filter((s) => s.sessionId.toLowerCase().startsWith(id));
  }

  /** A worker was started by another agent for one task. It reaches its coordinator and teammates, not the user's other conversations. */
  admit(caller) {
    if (caller?.agentId && caller.role === 'worker') throw fail(403, 'worker_scope', 'a worker reaches only its coordinator and teammates (agenthub_agent_peers, agenthub_agent_send); ask your coordinator to contact another conversation');
  }

  find(caller, filters = {}) {
    this.admit(caller);
    const f = Object.fromEntries(Object.entries(filters || {}).filter(([, v]) => given(v)));
    // A misspelled filter that is ignored would list every conversation as if it matched.
    const unknown = Object.keys(f).find((k) => k !== 'limit' && !TEXT_FILTERS.includes(k));
    if (unknown) throw fail(400, 'filter', `there is no filter "${unknown}"; use ${TEXT_FILTERS.join(', ')} or limit`);
    for (const k of TEXT_FILTERS) if (given(f[k]) && typeof f[k] !== 'string') throw fail(400, 'filter', `${k} must be a string`);
    if (f.provider && !PROVIDERS.includes(f.provider)) throw fail(400, 'filter', `provider must be ${PROVIDERS.join(' or ')}`);
    if (f.status && !STATES.includes(f.status)) throw fail(400, 'filter', `status must be one of ${STATES.join(', ')}`);
    const limit = given(f.limit) ? Number(f.limit) : LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw fail(400, 'filter', `limit must be a whole number from 1 to ${MAX_LIMIT}`);
    const folder = f.project?.replace(/(.)\/+$/, '$1');
    const items = (f.id ? this.byId(f.id) : this.visible()).filter((s) => (!f.name || has(titleOf(s), f.name))
      && (!f.provider || s.agent === f.provider)
      && (!folder || [s.project, s.cwd, s.mainRoot].some((v) => has(v, folder)))
      && (!f.model || has(s.model, f.model))
      && (!f.status || s.status === f.status || activityOf(s) === f.status));
    return { items: items.slice(0, limit).map((s) => this.candidate(s, caller)), total: items.length };
  }

  /** The one conversation a target names: { id } (whole or short), or { name } (its exact title). Never a guess. */
  resolveTarget(caller, target) {
    this.admit(caller);
    const { id, name } = target && typeof target === 'object' ? target : {};
    const key = given(id) ? id : name;
    if (typeof key !== 'string' || !key.trim()) throw fail(400, 'target', 'target must be { "id": … } (an id or short id from agenthub_session_find) or { "name": … } (the exact title)');
    const found = given(id) ? this.byId(id) : this.visible().filter((s) => plain(titleOf(s)) === plain(name));
    const others = found.filter((s) => s.id !== caller?.sessionId);
    if (others.length === 1) return others[0];
    if (others.length) throw fail(409, 'ambiguous_target', `${others.length} conversations ${given(id) ? 'have an id that starts with' : 'are called'} "${key}"; nothing was sent. Choose one by its id`, { candidates: others.slice(0, LIMIT).map((s) => this.candidate(s, caller)) });
    if (found.length) throw fail(400, 'self_target', 'that is the conversation making this call; choose another one');
    const near = given(id) ? 0 : this.visible().filter((s) => has(titleOf(s), name)).length;
    throw fail(404, 'unknown_session', `no conversation ${given(id) ? 'has the id' : 'is called exactly'} "${key}"${near ? `; ${near} contain${near === 1 ? 's' : ''} it, look with agenthub_session_find` : '; look with agenthub_session_find'}`);
  }

  candidate(s, caller = null) {
    const { app, reach, identity } = this.hub.reach(s);
    const assignments = (this.hub.links?.assignmentsOf(s.id, { state: 'open' }) || []).map((a) => {
      const { id, shortId: short, name, provider } = a.caller.id === s.id ? a.target : a.caller;
      return { id: a.id, role: a.role, state: a.state, with: { id, shortId: short, name, provider } };
    });
    return { id: s.id, shortId: shortId(s), name: titleOf(s), provider: s.agent, project: s.project || null, cwd: s.cwd || null, branch: s.branch || null, model: s.model || null, status: s.status, lastActivityAt: s.lastEventAt || null, app, reach, identity, assignments, self: s.id === caller?.sessionId };
  }
}
