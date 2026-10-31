// Shared by the public CLI and the former standalone reader. Always opens the archive read-only.
import { DatabaseSync } from 'node:sqlite';

export function readInstruction(args) {
  const options = {};
  const allowed = new Set(['--db', '--session', '--ids', '--offset', '--limit']);
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!allowed.has(key) || value === undefined || key in options) throw new Error('Expected --db PATH --session ID --ids ID[,ID...] [--offset N] [--limit N]');
    options[key] = value;
  }
  if (!options['--db'] || !options['--session'] || !/^\d+(,\d+)*$/.test(options['--ids'] || '')) throw new Error('Database, session and message IDs are required');
  const integer = (value, fallback) => {
    if (value === undefined) return fallback;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Offsets, limits and IDs must be nonnegative safe integers');
    return Number(value);
  };
  const ids = options['--ids'].split(',').map((id) => integer(id));
  const offset = integer(options['--offset'], 0), limit = integer(options['--limit'], Infinity);
  const db = new DatabaseSync(options['--db'], { readOnly: true });
  let text;
  try {
    const query = db.prepare("SELECT text FROM messages WHERE id = ? AND session_id = ? AND direction = 'in'");
    text = ids.map((id) => {
      const row = query.get(id, options['--session']);
      if (!row) throw new Error(`Instruction ${id} is unavailable for this session; nothing was printed`);
      return row.text;
    }).join('\n\n');
  } finally { db.close(); }
  return Array.from(text).slice(offset, offset + limit).join('');
}
