import { LLM } from '../../server/brain/llm.mjs';
const llm = await new LLM({ log: console.log }).init();
console.log('status:', llm.status());
if (llm.enabled) {
  const t0 = Date.now();
  const r = await llm.askJson('Summarise in JSON {"ok": boolean, "word": string} — the word must be "pong".', { reasoning: 'low' });
  console.log('answer:', r, `in ${Date.now() - t0}ms`);
  console.log('stats:', llm.status());
}
