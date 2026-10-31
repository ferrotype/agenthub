import crypto from 'node:crypto';

export const INSTRUCTION_PAGE_LIMIT = 12000;
export const INSTRUCTION_IDS_LIMIT = 128;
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
  const rows = messageIds.map(id => db.messageRow(id));
  // Authorize the entire requested batch before returning any content, including later pages.
  if (!rows.every(row => canReadInstruction(row, who))) throw fail(404, 'instruction_unavailable', 'An instruction is unavailable for this handle; no content returned');
  const full = rows.map(row => row.text).join('\n\n');
  const chars = Array.from(full);
  if (offset > chars.length) throw fail(400, 'invalid_offset', 'Offset is past the end of the instruction');
  const end = Math.min(chars.length, offset + limit);
  return { messageIds, text: chars.slice(offset, end).join(''), offset, totalChars: chars.length,
    nextOffset: end < chars.length ? end : null, complete: end === chars.length,
    sha256: crypto.createHash('sha256').update(full).digest('hex') };
}
