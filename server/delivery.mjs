import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const READER = fileURLToPath(new URL('./read-instruction.mjs', import.meta.url));
const shellQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

/** Keep transport payloads small without losing any instruction or queued message. */
export function deliveryText(items, { db, dbPath, sessionId }) {
  const text = items.map((item) => item.text).join('\n\n');
  if (Buffer.byteLength(text) <= 40_000) return text;
  // Archive writes can temporarily fail. Never deliver a pointer to missing content:
  // use the complete inline payload; an argv-size failure falls back to the outbox.
  if (!items.every((item) => {
    const row = db.messageRow(item.id);
    return row?.session_id === sessionId && row.direction === 'in' && row.text === item.text;
  })) return text;
  const command = [process.execPath, '--no-warnings', READER, '--db', dbPath, '--session', sessionId,
    '--ids', items.map((item) => item.id).join(',')].map(shellQuote).join(' ');
  const length = Array.from(text).length;
  const digest = crypto.createHash('sha256').update(text).digest('hex');
  return `[agent-hub] The complete instruction is stored in the local message archive (${items.length} message(s), ${length} Unicode characters; SHA-256 ${digest}). Nothing has been cut.\n\nRead ALL of it before acting, including the final requirements and output schema. This read-only command prints the first chunk:\n\n${command} --offset 0 --limit 12000\n\nRepeat with offsets 12000, 24000, etc. until you have read all ${length} characters. Offsets and limits count Unicode characters. Messages are returned in delivery order, separated by a blank line. Omit --offset and --limit to print the complete text if your tool can display it. If reading fails, report that failure; do not act on a partial instruction.`;
}
