/**
 * Finding an existing conversation by name, id, project, model or state (docs/api.md: Session collaboration).
 * Read-only: a lookup starts, wakes, renames and records nothing. A conversation is its session id. A search is loose and
 * answers with candidates. An address is not: only a whole id, or a title that one listed conversation has exactly,
 * says who gets a message, and anything less is answered with the candidates it resembles.
 */
import { fail } from './identity.mjs';
import { activityOf, shortId, titleOf } from './reach.mjs';

const PROVIDERS = ['claude', 'codex'];
const STATES = ['working', 'needs-input', 'idle', 'ended'];
const TEXT_FILTERS = ['name', 'id', 'provider', 'project', 'model', 'status'];
const LIMIT = 20;
const MAX_LIMIT = 100;
const ID_CHARS = 8; // the least of an id a search takes

/** One text, however its accented letters are encoded. In an address nothing else is equal: a mark or a width can make it another word. */
const exact = (v) => String(v ?? '').normalize('NFC').trim();
/** For a search, names as people type them: case, accents and spacing do not count. */
const plain = (v) => String(v ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
const has = (value, part) => plain(value).includes(plain(part));
const given = (v) => v !== undefined && v !== null && v !== '';
const idOf = (v) => { const [, provider, id] = /^(?:(claude|codex):)?(.*)$/s.exec(String(v).trim().toLowerCase()); return { provider, id }; };
const isId = (s, { provider, id }) => (!provider || s.agent === provider) && s.sessionId.toLowerCase() === id;
const startsId = (s, { provider, id }) => (!provider || s.agent === provider) && id.length >= ID_CHARS && s.sessionId.toLowerCase().startsWith(id);

export class SessionDiscovery {
  constructor(hub) { this.hub = hub; }

  /** Conversations a person would recognise: no helper threads, none archived in Codex. Live ones first, then the most recent. */
  visible() {
    return Object.values(this.hub.sessions).filter((s) => PROVIDERS.includes(s.agent) && !s.helper && !s.codexArchived)
      .sort((a, b) => Number(a.status === 'ended') - Number(b.status === 'ended') || (b.lastEventAt || 0) - (a.lastEventAt || 0));
  }

  /** The conversations an id finds: the one with this whole id, its provider in front or not, else every one it is the beginning of. */
  byId(value, list = this.visible()) {
    const id = idOf(value);
    const whole = list.filter((s) => isId(s, id));
    return whole.length ? whole : list.filter((s) => startsId(s, id));
  }

  /**
   * What a lookup by id cannot show: a conversation with such an id that the hub does not list. In words, or null. It may
   * be the one that is meant, and then the listed one that shares its beginning is not. A helper thread never is.
   */
  unlisted(value) {
    const id = idOf(value);
    const { sessions, db } = this.hub;
    const forgotten = [...db.forgottenSessionIds()].map((x) => { const [agent, sessionId] = x.split(/:(.*)/s); return { id: x, agent, sessionId, why: 'forgotten in AgentHub' }; });
    const archived = Object.values(sessions).filter((s) => s.codexArchived).map((s) => ({ id: s.id, agent: s.agent, sessionId: s.sessionId, why: 'archived in Codex' }));
    const found = [...forgotten, ...archived].filter((s) => startsId(s, id) && !(sessions[s.id] || db.storedSession(s.id))?.helper);
    const itself = found.find((s) => isId(s, id));
    if (itself) return `That conversation is not listed: it was ${itself.why}.`;
    return found.length ? `${found.length} conversation${found.length === 1 ? '' : 's'} with an id that starts like this ${found.length === 1 ? 'is' : 'are'} not listed (archived in Codex, or forgotten in AgentHub). Ask the user which one is meant before you choose.` : null;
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
    const listed = this.visible();
    const items = (f.id ? this.byId(f.id, listed) : listed).filter((s) => (!f.name || has(titleOf(s), f.name))
      && (!f.provider || s.agent === f.provider)
      && (!folder || [s.project, s.cwd, s.mainRoot].some((v) => has(v, folder)))
      && (!f.model || has(s.model, f.model))
      && (!f.status || s.status === f.status || activityOf(s) === f.status));
    const note = f.id && !listed.some((s) => isId(s, idOf(f.id))) ? this.unlisted(f.id) : null;
    return { items: items.slice(0, limit).map((s) => this.candidate(s, caller)), total: items.length, ...(note ? { note } : {}) };
  }

  /**
   * The one conversation a target addresses: { id }, its whole id, or { name }, its exact title. Never a guess: a short id
   * may be what is left of two, and a conversation without a title is shown under a stand-in that contains one.
   */
  resolveTarget(caller, target) {
    this.admit(caller);
    const { id, name } = target && typeof target === 'object' ? target : {};
    const key = given(id) ? id : name;
    if (typeof key !== 'string' || !key.trim()) throw fail(400, 'target', 'target must be { "id": … } (the whole id from agenthub_session_find) or { "name": … } (the exact title)');
    const listed = this.visible();
    const notSelf = (s) => s.id !== caller?.sessionId;
    const candidates = (list) => ({ candidates: list.slice(0, LIMIT).map((s) => this.candidate(s, caller)) });
    const found = listed.filter((s) => (given(id) ? isId(s, idOf(id)) : s.name && exact(s.name) === exact(name)));
    const others = found.filter(notSelf);
    if (others.length === 1) return others[0];
    if (others.length) throw fail(409, 'ambiguous_target', `${others.length} conversations ${given(id) ? 'have the id' : 'are called'} "${key}"; nothing was sent. Choose one by its whole id`, candidates(others));
    if (found.length) throw fail(400, 'self_target', 'that is the conversation making this call; choose another one');
    const near = (given(id) ? this.byId(id, listed) : listed.filter((s) => has(titleOf(s), name))).filter(notSelf);
    const next = [near.length === 1 ? '1 comes close: if that is the one, address it by its whole id.' : near.length ? `${near.length} come close: if one of them is meant, address it by its whole id.` : 'Look with agenthub_session_find.', given(id) && this.unlisted(id)].filter(Boolean).join(' ');
    throw fail(404, 'unknown_session', `no listed conversation ${given(id) ? 'has the id' : 'is called exactly'} "${key}"; nothing was sent. ${next}`, near.length ? candidates(near) : {});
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
