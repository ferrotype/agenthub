// Standard API rates in USD per million tokens, checked 2026-11-22. These cover
// transcript models that the installed model catalog does not yet recognize.
const OPENAI = 'https://developers.openai.com/api/docs/pricing';
const ANTHROPIC = 'https://platform.claude.com/docs/en/about-claude/pricing';

const codex = new Map([
  ['gpt-6.2-sol', {
    input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.50, source: OPENAI,
    tiers: [{ inputTokensAbove: 272_000, input: 4, output: 15, cacheRead: 0.20, cacheWrite: 5 }],
  }],
  ['gpt-6.2-astra', {
    input: 8, output: 40, cacheRead: 0.40, cacheWrite: 10, source: OPENAI,
    tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.80, cacheWrite: 20 }],
  }],
]);
const claude = new Map([
  ['claude-opus-5-5', { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5, source: ANTHROPIC }],
  ['claude-fable-5-2', { input: 8, output: 40, cacheRead: 0.20, cacheWrite: 10, source: ANTHROPIC }],
]);

const CATALOG = '@earendil-works/pi-ai installed model catalog';
const bare = model => model.replace(/^(?:openai(?:-codex)?|anthropic)\//, '');

/** Rates from the installed model catalog (`models` from pi-ai's builtinModels), or null when it does not price the model. */
export function catalogUsageRates(models, agent, model) {
  if (!models || typeof model !== 'string' || !model) return null;
  const cost = models.getModel(agent === 'claude' ? 'anthropic' : 'openai', bare(model))?.cost;
  return cost && typeof cost.input === 'number' ? { ...cost, source: CATALOG } : null;
}

export function publishedUsageRates(agent, model) {
  if (typeof model !== 'string') return null;
  if (agent === 'codex') return codex.get(model.replace(/^openai(?:-codex)?\//, '')) || null;
  if (agent === 'claude') return claude.get(model.replace(/^anthropic\//, '')) || null;
  return null;
}
