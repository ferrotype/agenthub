/** Read-only context for a selected run role. Paths are relative to that workspace, not its repo. */
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { workingDiff, workingTreeInfo, canonicalPath } from '../../integrations/git.mjs';

const fail = (status, code, error) => Object.assign(new Error(error), { status, code });
export async function reviewContext(hub, run, kind, query) {
  const role = query.get('role') ?? 'implementer';
  const meta = { role, sessionId: null, cwd: null };
  try {
    if (!Object.hasOwn(run.flow?.roles || {}, role)) throw fail(400, 'invalid_role', `Unknown role: ${role}`);
    const sid = run.bindings?.[role];
    const launch = sid ? Object.values(run.launch || {}).find((l) => l.sessionId === sid) : run.launch?.[role];
    meta.sessionId = sid || launch?.sessionId || null;
    const cwd = (role === run.flow.git?.role ? run.git?.cwd : null) || (sid && hub.flows.cwdOfSession(run, sid)) || launch?.cwd;
    if (!cwd) throw fail(404, 'no_workspace', `No workspace known for role ${role}`);
    meta.cwd = cwd;
    const workspace = sid && hub.flows.workspaceStatus?.(run, sid);
    if (workspace?.matches === false) throw fail(409, 'workspace_mismatch', `Desktop workspace mismatch: requested ${workspace.requested}, app reports ${workspace.reported}. Correct the desktop folder before reviewing its files.`);
    try { meta.cwd = await fs.realpath(cwd); if (!(await fs.stat(meta.cwd)).isDirectory()) throw new Error(); }
    catch (err) { if (['ENOENT', 'ENOTDIR'].includes(err.code) || !err.code) throw fail(404, 'workspace_gone', `The workspace is gone or not a directory: ${cwd}`); throw err; }
    if ((query.has('sessionId') && query.get('sessionId') !== (meta.sessionId || '')) || (query.has('cwd') && query.get('cwd') !== cwd && query.get('cwd') !== meta.cwd)) {
      throw fail(409, 'workspace_changed', 'The role workspace changed. Refresh the run before loading context.');
    }
    const rel = query.get('path') || '';
    if (kind === 'diff' && !query.has('path')) return { status: 200, body: { ...meta, ...await workingDiff(meta.cwd) } };
    if (!rel || rel.includes('\0') || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw fail(400, 'invalid_path', 'Path must be relative to the workspace, without traversal');
    const inside = (p) => p.startsWith(meta.cwd + path.sep);
    if (kind === 'diff') {
      // Deleted paths still have a diff. Resolve the nearest existing ancestor to reject symlink escapes.
      const real = canonicalPath(path.resolve(meta.cwd, rel));
      if (!inside(real)) throw fail(400, 'outside_workspace', 'Path is outside the workspace (including symlinks)');
      try { if ((await fs.stat(real)).isDirectory()) throw fail(400, 'not_file', 'Select a file, not a directory'); }
      catch (err) { if (!['ENOENT', 'ENOTDIR'].includes(err.code)) throw err; }
      const file = path.relative(meta.cwd, path.resolve(meta.cwd, rel));
      return { status: 200, body: { ...meta, path: file, ...await workingDiff(meta.cwd, { file }) } };
    }
    let real;
    try { real = await fs.realpath(path.resolve(meta.cwd, rel)); }
    catch (err) { if (['ENOENT', 'ENOTDIR'].includes(err.code)) throw fail(404, 'missing_file', `No such file: ${rel}`); throw err; }
    if (!inside(real)) throw fail(400, 'outside_workspace', 'Path is outside the workspace (including symlinks)');
    const integer = (key, fallback, min, max) => {
      if (!query.has(key)) return fallback;
      const n = Number(query.get(key));
      if (!/^\d+$/.test(query.get(key)) || !Number.isSafeInteger(n) || n < min || n > max) throw fail(400, 'invalid_range', `Invalid ${key}: expected an integer from ${min} to ${max}`);
      return n;
    };
    const from = integer('from', 1, 1, Number.MAX_SAFE_INTEGER), to = integer('to', from, from, Number.MAX_SAFE_INTEGER);
    const context = integer('context', 8, 0, 60);
    // Reject devices/FIFOs before opening. O_NONBLOCK + fstat also guard a replacement after this check.
    if (!(await fs.stat(real)).isFile()) throw fail(400, 'not_file', 'Path is not a regular file');
    // Read at most 2 MB, even if a file grows between stat and read.
    const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes;
    try {
      const stat = await handle.stat();
      // Verify again after opening: a workspace/file may have moved during an agent's write.
      const current = await fs.realpath(path.resolve(meta.cwd, rel));
      if (!inside(current)) throw fail(400, 'outside_workspace', 'Path is outside the workspace (including symlinks)');
      const currentStat = await fs.stat(current);
      if (current !== real || currentStat.dev !== stat.dev || currentStat.ino !== stat.ino) throw fail(409, 'file_changed', 'File changed while opening it. Refresh to read the current file.');
      if (!stat.isFile()) throw fail(400, 'not_file', 'Path is not a regular file');
      if (stat.size > 2_000_000) throw fail(413, 'too_large', 'File is larger than 2 MB');
      const buffer = Buffer.alloc(2_000_001);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      if (size > 2_000_000) throw fail(413, 'too_large', 'File is larger than 2 MB');
      bytes = buffer.subarray(0, size);
    } finally { await handle.close(); }
    if (bytes.includes(0)) throw fail(415, 'binary_file', 'Binary file: no text excerpt');
    const lines = bytes.toString('utf8').split(/\r?\n/), total = lines.length;
    if (from > total) throw fail(416, 'range_outside_file', `Requested line ${from} is beyond the file (${total} lines)`);
    const start = Math.max(1, from - context), requestedEnd = Math.min(total, to + context);
    const excerpt = []; let chars = 0;
    for (let n = start; n <= requestedEnd && excerpt.length < 240 && chars < 100_000; n++) {
      const text = lines[n - 1].slice(0, 100_000 - chars); chars += text.length;
      excerpt.push({ n, text, hit: n >= from && n <= to });
      if (text.length < lines[n - 1].length) break;
    }
    const end = excerpt.at(-1)?.n || start;
    return { status: 200, body: { ...meta, ...await workingTreeInfo(meta.cwd), path: path.relative(meta.cwd, path.resolve(meta.cwd, rel)), from, to, start, end, total, lines: excerpt,
      truncated: end < requestedEnd || to > total || excerpt.at(-1)?.text.length < lines[end - 1]?.length } };
  } catch (err) {
    return { status: err.status || 500, body: { ...meta, code: err.code || 'context_error', error: err.message } };
  }
}
