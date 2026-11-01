/**
 * `agenthub artifact publish --file <json> --handle <handle> [--execution <id>] [--schema <id>] [--parent <id>] [--key <k>]`
 *
 * For a client that prefers writing the artifact to a local file: this reads the file here, in the agent's
 * own environment, and sends its bytes to the hub with the role's handle. The hub never reads a path a client
 * names. Prints the stored revision (id, hash, bytes, summary) as JSON; the hub's problems come back as JSON too.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_FILE_BYTES = 3 * 1024 * 1024; // a 2 MiB artifact pretty-printed

export async function publishFromFile(args, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  const v = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : null; };
  const file = v('file'); const handle = v('handle');
  if (!file || !handle) { stderr.write('usage: agenthub artifact publish --file <json> --handle <handle> [--execution <id>] [--schema <id>] [--parent <id>] [--key <idempotency key>] [--profile <name>]\n'); return 2; }
  const abs = path.resolve(file);
  let st;
  try { st = fs.statSync(abs); } catch (err) { stderr.write(`agenthub artifact: cannot read ${abs}: ${err.message}\n`); return 2; }
  if (!st.isFile()) { stderr.write(`agenthub artifact: ${abs} is not a regular file\n`); return 2; }
  if (st.size > MAX_FILE_BYTES) { stderr.write(`agenthub artifact: ${abs} is ${st.size} bytes; the hub takes at most 2 MiB of canonical JSON\n`); return 2; }
  let content;
  try { content = JSON.parse(fs.readFileSync(abs, 'utf8')); } catch (err) { stderr.write(`agenthub artifact: ${abs} is not valid JSON: ${err.message}\n`); return 2; }
  const schema = v('schema') || (content && typeof content === 'object' ? content.schema : null);
  if (!schema) { stderr.write('agenthub artifact: the file has no "schema" field; pass --schema plan.v1|collaboration-plan.v1|review.v1|design.v1\n'); return 2; }
  const { loadProfile, HubClient } = await import(path.join(ROOT, 'mcp', 'agenthub-mcp.mjs'));
  const profile = loadProfile({ name: v('profile') || 'local', env });
  const hub = new HubClient(profile);
  let r;
  try { r = await hub.request('POST', '/api/artifacts', { handle, body: { schema, content, executionId: v('execution') || null, parentId: v('parent') || null, idempotencyKey: v('key') || null } }); }
  catch (err) { stderr.write(`agenthub artifact: ${err.message}\n`); return 1; }
  if (r.status === 201) { const a = r.body.artifact; stdout.write(`${JSON.stringify({ id: a.id, kind: a.kind, schema: a.schema, hash: a.hash, bytes: a.bytes, summary: a.summary, executionId: a.executionId })}\n`); return 0; }
  stdout.write(`${JSON.stringify({ status: r.status, ...r.body })}\n`);
  return 1;
}
