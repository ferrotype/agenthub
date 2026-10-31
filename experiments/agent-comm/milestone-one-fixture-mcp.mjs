#!/usr/bin/env node
// Opt-in live acceptance fixture only. The production bridge owns all delegation,
// peer messages, completion and acknowledgement. This fixture controls timing and
// checks remembered context; it never calls an AgentHub agent endpoint.
import fs from 'node:fs';
import readline from 'node:readline';

const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const tools = [
  { name: 'checkpoint', description: 'Wait at a controlled live-test barrier. Use exactly the caseId and stage from your original test instructions.', inputSchema: { type: 'object', properties: { caseId: { type: 'string' }, stage: { type: 'string', enum: ['coordinator-enrollment', 'worker-result', 'manual-continuation'] } }, required: ['caseId', 'stage'], additionalProperties: false } },
  { name: 'context_receipt', description: 'After the production AgentHub result acknowledgement succeeds, prove that the resumed conversation remembers its ORIGINAL contextProof. This fixture does not acknowledge any AgentHub delivery.', inputSchema: { type: 'object', properties: { caseId: { type: 'string' }, deliveryId: { type: 'string' }, contextProof: { type: 'string' } }, required: ['caseId', 'deliveryId', 'contextProof'], additionalProperties: false } },
];
for (const tool of tools) tool.annotations = { readOnlyHint: tool.name === 'checkpoint', destructiveHint: false, openWorldHint: false, idempotentHint: true };
const emit = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
readline.createInterface({ input: process.stdin }).on('line', async line => {
  let request;
  try {
    request = JSON.parse(line);
    if (request.id === undefined) return;
    let result;
    if (request.method === 'initialize') result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'agenthub-milestone-one-fixture', version: '0.1.0' } };
    else if (request.method === 'tools/list') result = { tools };
    else if (request.method === 'ping') result = {};
    else if (request.method === 'tools/call') {
      if (!tools.some(t => t.name === request.params.name)) throw new Error('Unknown fixture tool');
      const response = await fetch(config.url + '/fixture', { method: 'POST', headers: { authorization: `Bearer ${config.token}`, 'content-type': 'application/json' }, body: JSON.stringify(request.params), signal: AbortSignal.timeout(1_200_000) });
      const body = await response.json();
      result = { ...(response.ok ? {} : { isError: true }), content: [{ type: 'text', text: JSON.stringify(body) }] };
    } else return emit({ id: request.id, error: { code: -32601, message: 'Unsupported method' } });
    emit({ id: request.id, result });
  } catch (error) { if (request?.id !== undefined) emit({ id: request.id, result: { isError: true, content: [{ type: 'text', text: error.message }] } }); }
});
