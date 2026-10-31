#!/usr/bin/env node
// Read-only MCP fixture for the transport spike. All state stays in the supplied task root.
import fs from 'node:fs';
import readline from 'node:readline';

const [scope, callsFile] = process.argv.slice(2);
if (!/^[ab]$/.test(scope) || !callsFile) throw new Error('scope and task-local calls file required');
const send = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
for await (const line of readline.createInterface({ input: process.stdin })) {
  let m; try { m = JSON.parse(line); } catch { continue; }
  if (m.id === undefined) continue;
  if (m.method === 'initialize') send(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: `spike-${scope}`, version: '1.0.0' } });
  else if (m.method === 'tools/list') send(m.id, { tools: [
    { name: `hold_${scope}`, description: 'Read-only test marker; returns after 12 seconds. Call exactly once when instructed.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: `scope_${scope}`, description: 'Return this worker MCP scope marker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  ] });
  else if (m.method === 'tools/call') {
    const name = m.params.name;
    fs.appendFileSync(callsFile, `${JSON.stringify({ at: new Date().toISOString(), scope, name })}\n`);
    if (name === `hold_${scope}`) setTimeout(() => send(m.id, { content: [{ type: 'text', text: `HOLD_${scope.toUpperCase()}_DONE` }] }), 12_000);
    else if (name === `scope_${scope}`) send(m.id, { content: [{ type: 'text', text: `SCOPE_${scope.toUpperCase()}` }] });
    else send(m.id, { isError: true, content: [{ type: 'text', text: 'tool not in this worker scope' }] });
  } else send(m.id, {});
}
