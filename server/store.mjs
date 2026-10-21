/**
 * Tiny JSON-file store with debounced atomic writes.
 * Keeps hub state (sessions, pairs, messages) across restarts.
 */
import fs from 'node:fs';
import path from 'node:path';

export class Store {
  constructor(file) {
    this.file = file;
    this.timer = null;
    this.data = this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        parsed.sessions ||= {};
        parsed.pairs ||= {};
        parsed.version ||= 1;
        return parsed;
      }
    } catch { /* first run or corrupt file: start fresh */ }
    return { version: 1, sessions: {}, pairs: {} };
  }

  /** Schedule a write; many changes in a burst produce one write. */
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 250);
  }

  flush() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data));
      fs.renameSync(tmp, this.file);
    } catch (err) {
      process.stderr.write(`[store] write failed: ${err.message}\n`);
    }
  }
}
