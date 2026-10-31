import crypto from 'node:crypto';

export const INSTRUCTION_PAGE_LIMIT = 12000;
export const INSTRUCTION_IDS_LIMIT = 128;
export const INSTRUCTION_CHAR_LIMIT = 262144; // UTF-16 units; bounds the initial split/hash and cache size
const caches = new WeakMap();
const fail = (status, code, message) => Object.assign(new Error(message), { status, body: { code } });

/** A handle grants its own role/agent's incoming instructions, never arbitrary session history. */
export function canReadInstruction(row, who) {
  if (!row || row.direction !== 'in' || row.session_id !== who.sessionId) return false;
  let meta; try { meta = JSON.parse(row.meta || '{}'); } catch { return false; }
  if (who.agentId) return meta?.agentId === who.agentId;
  return !meta?.agentId && row.run_id === who.runId && row.run_role === who.role;
}

export function readInstructionPage(db, who, { messageIds, offset = 0, limit = INSTRUCTION_PAGE_LIMIT }) {
  if (!Array.isArray(messageIds) || !messageIds.length || messageIds.length > INSTRUCTION_IDS_LIMIT ||
      messageIds.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(messageIds).size !== messageIds.length ||
      !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > INSTRUCTION_PAGE_LIMIT) {
    throw fail(400, 'invalid_arguments', `Use 1–${INSTRUCTION_IDS_LIMIT} distinct message IDs, a nonnegative offset, and a limit of 1–${INSTRUCTION_PAGE_LIMIT}`);
  }
  const rows = messageIds.map(id => db.instructionMeta ? db.instructionMeta(id) : db.messageRow(id));
  // Authorize the entire requested batch before returning any content, including later pages.
  if (!rows.every(row => canReadInstruction(row, who))) throw fail(404, 'instruction_unavailable', 'An instruction is unavailable for this handle; no content returned');
  if (rows.reduce((n, row) => n + (row.text_chars ?? row.text.length), (rows.length - 1) * 2) > INSTRUCTION_CHAR_LIMIT) throw fail(413, 'instruction_too_large', 'Use the standalone CLI reader for this instruction');
  let cache = caches.get(db); if (!cache) { cache = new Map(); caches.set(db, cache); }
  const key = messageIds.join(','); const now = Date.now();
  for (const [k, value] of cache) if (value.expires <= now) cache.delete(k);
  let entry = cache.get(key);
  if (!entry) {
    const full = messageIds.map((id, i) => rows[i].text ?? db.messageRow(id).text).join('\n\n');
    entry = { chars: Array.from(full), sha256: crypto.createHash('sha256').update(full).digest('hex'), expires: now + 60000 };
    if (cache.size >= 8) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
  }
  const { chars, sha256 } = entry;
  if (offset > chars.length) throw fail(400, 'invalid_offset', 'Offset is past the end of the instruction');
  const end = Math.min(chars.length, offset + limit);
  return { messageIds, text: chars.slice(offset, end).join(''), offset, totalChars: chars.length,
    nextOffset: end < chars.length ? end : null, complete: end === chars.length,
    sha256 };
}
