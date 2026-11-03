/**
 * Client-side flow validation for the JSON editor. Mirrors the shape in docs/api.md; the hub
 * has the final say when the flow is saved (PUT /api/flows/:id).
 */
const PARAM_TYPES = new Set(['text', 'number', 'boolean', 'select']);
const CHECK_TYPES = new Set(['shell', 'llm', 'regex', 'git-clean', 'schema']);

/** Position (line, column) of a JSON.parse error, when the engine reports one. */
function parseErrorAt(text, err) {
  const m = String(err.message).match(/position (\d+)/i);
  if (m) {
    const pos = Number(m[1]);
    const before = text.slice(0, pos);
    const line = before.split('\n').length;
    const col = pos - before.lastIndexOf('\n');
    return `line ${line}, column ${col}`;
  }
  const lc = String(err.message).match(/line (\d+) column (\d+)/i);
  return lc ? `line ${lc[1]}, column ${lc[2]}` : null;
}

export function checkFlowText(text) {
  let flow;
  try {
    flow = JSON.parse(text);
  } catch (err) {
    const at = parseErrorAt(text, err);
    return { flow: null, errors: [`Not valid JSON${at ? ` (${at})` : ''}: ${String(err.message).replace(/^JSON\.parse: /, '')}`], warnings: [] };
  }
  return { flow, ...checkFlow(flow) };
}

export function checkFlow(flow) {
  const errors = [];
  const warnings = [];
  if (!flow || typeof flow !== 'object' || Array.isArray(flow)) return { errors: ['The flow must be a JSON object.'], warnings };
  if (typeof flow.id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(flow.id)) errors.push('id: required; letters, digits, dot, dash or underscore (max 64), starting with a letter or digit.');
  if (!flow.name || typeof flow.name !== 'string') warnings.push('name: add a human-readable name.');
  const roles = flow.roles && typeof flow.roles === 'object' && !Array.isArray(flow.roles) ? flow.roles : null;
  if (!roles || !Object.keys(roles).length) errors.push('roles: define at least one role, e.g. { "implementer": { "label": "Implementer" } }.');
  const params = flow.params == null ? {} : flow.params;
  if (typeof params !== 'object' || Array.isArray(params)) errors.push('params: must be an object keyed by parameter name.');
  else {
    for (const [k, p] of Object.entries(params)) {
      if (!p || typeof p !== 'object') { errors.push(`params.${k}: must be an object like { "type": "text" }.`); continue; }
      if (p.type && !PARAM_TYPES.has(p.type)) warnings.push(`params.${k}.type "${p.type}" is unusual; the UI shows it as a text field.`);
      if (p.type === 'select' && !Array.isArray(p.options) && !Array.isArray(p.enum)) errors.push(`params.${k}: a select needs an "options" array.`);
      if (p.type === 'number') {
        for (const b of ['min', 'max']) if (p[b] !== undefined && !Number.isFinite(p[b])) errors.push(`params.${k}.${b}: must be a number.`);
        if (Number.isFinite(p.min) && Number.isFinite(p.max) && p.min > p.max) errors.push(`params.${k}: min must not exceed max.`);
        const d = Number(p.default);
        if (p.default !== undefined && p.default !== '' && Number.isFinite(d) && ((p.min !== undefined && d < p.min) || (p.max !== undefined && d > p.max))) errors.push(`params.${k}: the default ${p.default} is outside min/max.`);
      }
    }
  }
  const checks = flow.checks == null ? {} : flow.checks;
  if (typeof checks !== 'object' || Array.isArray(checks)) errors.push('checks: must be an object keyed by check id.');
  else {
    for (const [k, c] of Object.entries(checks)) {
      if (!c || typeof c !== 'object') { errors.push(`checks.${k}: must be an object.`); continue; }
      if (!CHECK_TYPES.has(c.type)) warnings.push(`checks.${k}.type should be "shell", "llm", "regex", "git-clean" or "schema".`);
      if (c.type === 'schema' && !c.schema) warnings.push(`checks.${k}: a schema check needs a "schema" id (plan.v1, review.v1, design.v1).`);
      if (c.type === 'regex' && !c.pattern) warnings.push(`checks.${k}: a regex check needs a "pattern".`);
      if (c.type === 'shell' && !c.command) warnings.push(`checks.${k}: a shell check needs a "command".`);
      if (c.type === 'llm' && !c.prompt) warnings.push(`checks.${k}: an llm check needs a "prompt".`);
    }
  }
  if (!Array.isArray(flow.steps) || !flow.steps.length) {
    errors.push('steps: add at least one step.');
    return { errors, warnings };
  }
  const ids = new Set();
  for (const [i, s] of flow.steps.entries()) {
    const where = `steps[${i}]${s?.id ? ` ("${s.id}")` : ''}`;
    if (!s || typeof s !== 'object') { errors.push(`${where}: must be an object.`); continue; }
    if (!s.id || typeof s.id !== 'string') errors.push(`${where}: needs an "id".`);
    else if (ids.has(s.id)) errors.push(`${where}: duplicate step id "${s.id}".`);
    else ids.add(s.id);
    if (!s.human && roles && !roles[s.role] && !String(s.role ?? '').startsWith('$')) errors.push(`${where}: role "${s.role ?? ''}" is not one of ${Object.keys(roles).map((r) => `"${r}"`).join(', ') || 'the roles'}.`);
  }
  const target = (where, to) => { if (typeof to !== 'string' || !ids.has(to)) errors.push(`${where}: goes to unknown step "${to}".`); };
  let terminals = 0;
  for (const [i, s] of flow.steps.entries()) {
    if (!s || typeof s !== 'object') continue;
    const where = `steps[${i}] ("${s.id}")`;
    if (s.terminal) terminals += 1;
    if (s.next != null) target(`${where}.next`, s.next);
    if (s.onExhausted != null) target(`${where}.onExhausted`, s.onExhausted);
    if (s.gate?.step != null) {
      target(`${where}.gate.step`, s.gate.step);
      const stage = flow.steps.find((step) => step?.id === s.gate.step);
      if (stage && !stage.human) errors.push(`${where}.gate.step: must name a human review stage.`);
    }
    if (s.route != null) {
      if (typeof s.route !== 'object' || Array.isArray(s.route)) errors.push(`${where}.route: must be an object.`);
      else {
        const regex = (at, pat) => { try { new RegExp(pat); } catch (err) { errors.push(`${at}: "${pat}" is not a valid regular expression (${err.message}).`); } };
        for (const [k, v] of Object.entries(s.route)) {
          const at = `${where}.route.${k}`;
          if (k === 'checksFirst') { if (typeof v !== 'boolean') errors.push(`${at}: must be a boolean.`); continue; }
          if (k === 'default') { target(at, v); continue; }
          if (Array.isArray(v)) {
            v.forEach((item, j) => {
              if (!item || typeof item !== 'object') { errors.push(`${at}[${j}]: use an object like { "pattern": "^APPROVED", "to": "finish" }.`); return; }
              target(`${at}[${j}].to`, item.to);
              const pat = item.pattern ?? item.regex;
              if (k === 'verdict') { if (typeof pat !== 'string') errors.push(`${at}[${j}]: needs a "pattern".`); else regex(`${at}[${j}].pattern`, pat); }
            });
          } else if (v && typeof v === 'object') {
            if (k === 'llm' && (v.options || v.question)) {
              if (!v.question) warnings.push(`${at}: add a "question" for the LLM to answer.`);
              for (const to of Object.keys(v.options || {})) target(`${at}.options`, to);
            } else if (k === 'field') {
              if (typeof v.path !== 'string' || !v.path) errors.push(`${at}: needs a "path" into the artifact (e.g. "verdict").`);
              if (!v.map || typeof v.map !== 'object') errors.push(`${at}: needs a "map" of value → step.`);
              for (const [val, to] of Object.entries(v.map || {})) target(`${at}.map["${val}"]`, to);
            } else if (k === 'bySpeaker') {
              for (const [role, to] of Object.entries(v)) {
                if (roles && !roles[role] && !role.startsWith('$')) warnings.push(`${at}: "${role}" is not a role.`);
                target(`${at}["${role}"]`, to);
              }
            } else {
              for (const [pat, to] of Object.entries(v)) {
                target(`${at}["${pat}"]`, to);
                if (k === 'verdict') regex(at, pat);
              }
            }
          } else if (typeof v === 'string') target(at, v);
          else errors.push(`${at}: expected a step id, a map or a list.`);
        }
      }
    }
    if (!s.human && !s.terminal && s.next == null && s.route == null) warnings.push(`${where}: has no "next" or "route", so the run stops there.`);
    for (const c of Array.isArray(s.checks) ? s.checks : []) if (!checks || typeof checks !== 'object' || !checks[c]) errors.push(`${where}.checks: unknown check "${c}".`);
    if (s.checks != null && !Array.isArray(s.checks)) errors.push(`${where}.checks: must be an array of check ids.`);
    for (const m of String(s.prompt || '').matchAll(/\{\{\s*params\.(\w+)\s*\}\}/g)) if (!params || !params[m[1]]) warnings.push(`${where}.prompt: uses {{params.${m[1]}}} but there is no such parameter.`);
  }
  if (!terminals) warnings.push('No step has "terminal": true, so runs only end when you stop them.');
  return { errors, warnings };
}

export const NEW_FLOW_TEMPLATE = {
  id: 'my-flow',
  name: 'My flow',
  description: 'What this flow does, in one sentence.',
  roles: {
    worker: { label: 'Worker', hint: 'does the task' },
    checker: { label: 'Checker', hint: 'prefer the other tool' },
  },
  params: {
    task: { type: 'text', label: 'Task', required: true },
    maxRounds: { type: 'number', label: 'Max rounds', default: 3, min: 1 },
  },
  steps: [
    { id: 'work', role: 'worker', label: 'Work', prompt: '{{params.task}}', next: 'check' },
    { id: 'check', role: 'checker', label: 'Check', prompt: 'Check this work. Start with APPROVED or CHANGES REQUESTED.\n\n{{message}}', route: { verdict: [{ pattern: '^\\s*APPROVED', to: 'done' }], default: 'work' }, maxVisits: '{{params.maxRounds}}', onExhausted: 'stuck' },
    { id: 'done', role: 'worker', label: 'Done', terminal: true },
    { id: 'stuck', role: 'worker', label: 'Needs a human', terminal: true, outcome: 'failed' },
  ],
  checks: {},
  hold: false,
};
