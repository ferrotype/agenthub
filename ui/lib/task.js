/**
 * What a run is about, and short labels for its parameters. Pure functions shared by the UI and the
 * hub (server/task-summaries.mjs imports this file), so both pick the same task field.
 */

/** Parameter keys that hold a run's task, in order of preference. No other key is ever a task. */
export const TASK_KEYS = ['task', 'goal', 'topic', 'feature', 'description', 'prompt', 'spec'];

/**
 * The run's task: the first task-like parameter with text, as the original string (never trimmed
 * or clipped). A task-like parameter that is present but empty is still the selected field, with
 * `empty: true`, so the Parameters view does not list it as a second "task". Long values of other
 * keys (a test command, a path) are never a task. Null when the run has no task-like parameter.
 */
export function selectTask(params) {
  const p = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const filled = TASK_KEYS.find((k) => typeof p[k] === 'string' && p[k].trim());
  if (filled) return { key: filled, text: p[filled], empty: false };
  const blank = TASK_KEYS.find((k) => k in p && (p[k] == null || typeof p[k] === 'string'));
  return blank ? { key: blank, text: '', empty: true } : null;
}

/** Short labels for parameter keys the builtin flows use; a flow may set `short` itself. */
const SHORT = {
  task: 'Task', goal: 'Goal', topic: 'Topic', feature: 'Feature', description: 'Description', prompt: 'Prompt', spec: 'Spec',
  testCommand: 'Test command', buildCommand: 'Build command', maxRounds: 'Max rounds', maxExchanges: 'Max exchanges',
  maxMessages: 'Max messages', postToGithub: 'Post review', cwd: 'Folder', base: 'Base ref', focus: 'Focus', rounds: 'Rounds',
  strictness: 'Strictness', paths: 'Docs paths', tone: 'Tone',
};
const SHORT_MAX = 24;

function humanize(key) {
  const s = String(key ?? '').replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim().toLowerCase();
  return s ? s[0].toUpperCase() + s.slice(1) : '';
}

/**
 * { short, help, key } for one parameter: a short label for tight layouts, and the full text (the
 * flow's description or its long label) as help. `help` is '' when the short label says it all.
 */
export function paramLabel(key, spec) {
  const s = spec && typeof spec === 'object' ? spec : {};
  const full = String(s.description || s.help || s.label || '').trim();
  const short = String(s.short || s.shortLabel || SHORT[key] || (full && full.length <= SHORT_MAX ? full : humanize(key))).trim();
  return { short, help: full && full !== short ? full : '', key: String(key) };
}
