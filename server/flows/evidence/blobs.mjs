/**
 * Content-addressed blob store for review evidence (docs/api.md: Review evidence): the bytes a snapshot captured
 * (a file before and after the change, its patch, a non-Git baseline's file manifest), each named by its SHA-256
 * under <AGENTHUB_HOME>/artifacts/blobs/<hh>/<hash>. A blob is written to a temporary file, verified and renamed
 * into place, so a reader never sees a partial blob, and its hash is checked again when it is read. The store
 * knows nothing about who references a blob: the database does (blob_refs), and `sweep` removes what nothing
 * references once it is older than a grace period (an interrupted capture leaves blobs nobody refers to).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const HASH_RE = /^[0-9a-f]{64}$/;

export class BlobStore {
  constructor(dir) { this.dir = dir; this.tmp = path.join(dir, 'tmp'); }
  file(hash) { return path.join(this.dir, hash.slice(0, 2), hash); }
  has(hash) { if (!HASH_RE.test(String(hash))) return false; try { return fs.statSync(this.file(hash)).isFile(); } catch { return false; } }

  /** Store `buf` under its hash: { hash, bytes, stored } (`stored` false when the store already had it). */
  put(buf) {
    const hash = sha256(buf); const file = this.file(hash);
    if (this.has(hash)) return { hash, bytes: buf.length, stored: false };
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.mkdirSync(this.tmp, { recursive: true });
    const tmp = path.join(this.tmp, `${hash}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`);
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { let off = 0; while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // What landed on disk is published under its name only when it hashes to it.
    if (sha256(fs.readFileSync(tmp)) !== hash) { fs.rmSync(tmp, { force: true }); throw new Error(`blob ${hash.slice(0, 12)} did not read back what was written`); }
    try { fs.renameSync(tmp, file); } catch (err) { fs.rmSync(tmp, { force: true }); if (!this.has(hash)) throw err; }
    return { hash, bytes: buf.length, stored: true };
  }

  /** The blob's bytes; null when the store has no such blob; a blob that no longer hashes to its name throws `blob_corrupt`. */
  get(hash) {
    if (!HASH_RE.test(String(hash))) return null;
    let buf; try { buf = fs.readFileSync(this.file(hash)); } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null; throw err; }
    if (sha256(buf) !== hash) throw Object.assign(new Error(`blob ${hash.slice(0, 12)} is corrupt on disk`), { code: 'blob_corrupt', status: 500 });
    return buf;
  }

  /** Every blob on disk: [{ hash, bytes, mtimeMs }]. */
  list() {
    const out = [];
    let shards = []; try { shards = fs.readdirSync(this.dir); } catch { return out; }
    for (const shard of shards) {
      if (!/^[0-9a-f]{2}$/.test(shard)) continue;
      let names = []; try { names = fs.readdirSync(path.join(this.dir, shard)); } catch { continue; }
      for (const name of names) { if (!HASH_RE.test(name)) continue; try { const st = fs.statSync(path.join(this.dir, shard, name)); if (st.isFile()) out.push({ hash: name, bytes: st.size, mtimeMs: st.mtimeMs }); } catch { /* removed meanwhile */ } }
    }
    return out;
  }

  /** Disk usage: { count, bytes }. */
  usage() { const all = this.list(); return { count: all.length, bytes: all.reduce((n, b) => n + b.bytes, 0) }; }

  /**
   * Remove temporary files an interrupted write left (older than `tmpAgeMs`) and blobs that `referenced(hash)` does
   * not claim, once they are older than `graceMs` (a capture in progress has written its blobs before it records
   * what refers to them). Returns { tmp, blobs, bytes } removed.
   */
  sweep({ referenced = () => true, graceMs = 24 * 3600_000, tmpAgeMs = 3600_000, now = Date.now() } = {}) {
    const out = { tmp: 0, blobs: 0, bytes: 0 };
    let tmps = []; try { tmps = fs.readdirSync(this.tmp); } catch { tmps = []; }
    for (const name of tmps) { const f = path.join(this.tmp, name); try { if (now - fs.statSync(f).mtimeMs > tmpAgeMs) { fs.rmSync(f, { force: true }); out.tmp += 1; } } catch { /* gone */ } }
    for (const b of this.list()) {
      if (now - b.mtimeMs < graceMs || referenced(b.hash)) continue;
      try { fs.rmSync(this.file(b.hash), { force: true }); out.blobs += 1; out.bytes += b.bytes; } catch { /* gone */ }
    }
    return out;
  }
}
