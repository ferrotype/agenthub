// Pure state/argv helpers for the experimental resume recovery path.
export const pendingResults = agent => agent.inbox.filter(m => m.kind === 'result' && !m.consumedAt);

export function validateAcknowledgement(agent, args) {
  if (agent.role !== 'coordinator') throw new Error('Only the receiving coordinator may acknowledge');
  const delivery = agent.inbox.find(m => m.id === args.deliveryId && m.kind === 'result');
  if (!delivery) throw new Error('Delivery does not belong to this coordinator');
  if (args.text !== delivery.text) throw new Error('Exact delivery text is required');
  if (args.contextProof !== agent.contextProof) throw new Error('Original session context proof is required');
  return delivery;
}

export function acknowledgeDelivery(agent, args, now = Date.now()) {
  const delivery = validateAcknowledgement(agent, args);
  if (delivery.consumedAt) return { acknowledged: true, replayed: true, deliveryId: delivery.id };
  delivery.consumedAt = now;
  agent.receipts.push({ deliveryId: delivery.id, text: args.text, contextProof: args.contextProof, at: now });
  agent.done = pendingResults(agent).length === 0;
  return { acknowledged: true, replayed: false, deliveryId: delivery.id };
}

export function resumeCommand(command, runtime, sessionId, prompt) {
  if (!sessionId) throw new Error('Explicit recorded session ID required');
  const out = { ...command, args: [...command.args], env: { ...command.env } };
  const delimiter = out.args.lastIndexOf('--');
  if (delimiter < 0) throw new Error('Expected explicit prompt delimiter');
  out.args.splice(delimiter + 1, out.args.length, prompt);
  if (runtime === 'claude') {
    const i = out.args.indexOf('--session-id');
    if (i < 0) throw new Error('Expected initial Claude session-id flag');
    out.args.splice(i, 2, '--resume', sessionId);
  } else if (runtime === 'codex') {
    out.args.splice(delimiter, 0, 'resume', sessionId);
  } else throw new Error('Unsupported runtime');
  return out;
}
