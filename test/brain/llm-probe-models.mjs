import { LLM } from '../../server/brain/llm.mjs';
for (const m of ['openai-codex/gpt-5.6-luna', 'openai-codex/gpt-5.3-codex-spark', 'openai-codex/gpt-5.6-terra', 'openai-codex/gpt-5.4', 'openai-codex/gpt-5.5']) {
  const llm = await new LLM({ modelSpec: m }).init();
  if (!llm.enabled) { console.log(m, '→ disabled:', llm.reason); continue; }
  const t0 = Date.now();
  try { const r = await llm.ask('Reply with exactly: pong', { reasoning: 'low' }); console.log(m, '→ OK', JSON.stringify(r).slice(0, 40), `${Date.now() - t0}ms`, 'cost', llm.stats.cost.toFixed(5)); }
  catch (e) { console.log(m, '→ ERR', e.message.slice(0, 120)); }
}
