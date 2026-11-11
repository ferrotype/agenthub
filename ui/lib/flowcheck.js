/**
 * Client-side flow validation for the JSON editor. Mirrors the shape in docs/api.md; the hub
 * has the final say when the flow is saved (PUT /api/flows/:id).
 */
const PARAM_TYPES = new Set(['text', 'number', 'boolean', 'select']);
const CHECK_TYPES = new Set(['shell', 'llm', 'regex', 'git-clean', 'schema']);

const NUMBER_OR_WORD = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/** Offset of the first JSON syntax error, or null. (The engine's own message does not always say where.) */
function jsonErrorAt(text) {
  let i = 0;
  const fail = () => { throw new RangeError(String(Math.min(i, text.length))); };
  const ws = () => { while (i < text.length && ' \n\t\r'.includes(text[i])) i++; };
  const string = () => {
    i++;
    for (;;) {
      if (i >= text.length) fail();
      const c = text[i];
      if (c === '"') { i++; return; }
      if (c < ' ') fail(); // a raw line break or control character inside a string
      if (c !== '\\') { i++; continue; }
      i++;
      if (text[i] === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 1, i + 5))) i += 5;
      else if (text[i] && '"\\/bfnrt'.includes(text[i])) i++;
      else fail();
    }
  };
  const value = () => {
    ws();
    const c = text[i];
    if (c === '"') { string(); return; }
    if (c === '{' || c === '[') {
      const close = c === '{' ? '}' : ']';
      i++; ws();
      if (text[i] === close) { i++; return; }
      for (;;) {
        if (c === '{') {
          ws();
          if (text[i] !== '"') fail();
          string(); ws();
          if (text[i] !== ':') fail();
          i++;
        }
        value(); ws();
        if (text[i] === ',') { i++; continue; }
        if (text[i] === close) { i++; return; }
        fail();
      }
    }
    NUMBER_OR_WORD.lastIndex = i;
    const m = NUMBER_OR_WORD.exec(text);
    if (!m) fail();
    i += m[0].length;
  };
  try {
    value(); ws();
    if (i < text.length) fail();
    return null;
  } catch (err) {
    if (err instanceof RangeError && /^\d+$/.test(err.message)) return Number(err.message);
    throw err;
  }
}

/** `at` is the offset of a JSON syntax error (null when the text parses). */
export function checkFlowText(text) {
  let flow;
  try {
    flow = JSON.parse(text);
  } catch (err) {
    const pos = jsonErrorAt(text);
    const before = pos == null ? '' : text.slice(0, pos);
    const where = pos == null ? '' : ` (line ${before.split('\n').length}, column ${pos - before.lastIndexOf('\n')})`;
    const why = String(err.message).replace(/^JSON\.parse: /, '').replace(/ (in JSON )?at (position \d+ ?)?(\(?line \d+ column \d+\)?)?( of the JSON data)?$/, '').replace(/\s+/g, ' ');
    return { flow: null, errors: [`Not valid JSON${where}: ${why}`], warnings: [], at: pos };
  }
  return { flow, ...checkFlow(flow), at: null };
}

// ------------------------------------------------------------------ where a problem is in the text
const pathKey = (path) => path.join('\u0001');

/**
 * Offsets of every value in valid JSON text, by path: spans.get(pathKey(['steps', 0, 'id'])) is
 * { start, end, key } with `key` the offset of the member's name (null for array items and the root).
 */
export function jsonSpans(text) {
  const spans = new Map();
  let i = 0;
  const ws = () => { while (i < text.length && (text[i] === ' ' || text[i] === '\n' || text[i] === '\t' || text[i] === '\r')) i++; };
  const string = () => {
    const from = i;
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    i++;
    return JSON.parse(text.slice(from, i));
  };
  const value = (path, key) => {
    ws();
    const start = i;
    if (text[i] === '{') {
      i++; ws();
      while (i < text.length && text[i] !== '}') {
        const k = i;
        const name = string();
        ws(); i++; // the colon
        value([...path, name], k);
        ws(); if (text[i] === ',') i++;
        ws();
      }
      i++;
    } else if (text[i] === '[') {
      i++; ws();
      for (let n = 0; i < text.length && text[i] !== ']'; n++) {
        value([...path, n], null);
        ws(); if (text[i] === ',') i++;
        ws();
      }
      i++;
    } else if (text[i] === '"') string();
    else while (i < text.length && !',]} \n\t\r'.includes(text[i])) i++;
    spans.set(pathKey(path), { start, end: i, key });
  };
  try { value([], null); } catch { /* not valid JSON: whatever was read so far */ }
  return spans;
}

const TOP_LEVEL = new Set(['id', 'name', 'description', 'roles', 'params', 'steps', 'checks', 'hold', 'comparison', 'collaboration', 'git']);

/**
 * The JSON path a problem's text starts with, as far as it can be read:
 * 'steps[2] ("check").route.verdict[0].to: goes to …' → ['steps', 2, 'route', 'verdict', 0, 'to'].
 */
export function problemPath(message) {
  let s = String(message);
  if (/^No step has "terminal"/.test(s)) return ['steps'];
  if (/is a built-in flow id/.test(s)) return ['id'];
  const first = s.match(/^[A-Za-z_]\w*/);
  if (!first || !TOP_LEVEL.has(first[0])) return null;
  const out = [first[0]];
  s = s.slice(first[0].length);
  for (;;) {
    let m;
    if ((m = s.match(/^ \("[^"]*"\)/))) { /* the step id, shown for reading */ }
    else if ((m = s.match(/^\[(\d+)\]/))) out.push(Number(m[1]));
    else if ((m = s.match(/^\["((?:[^"\\]|\\.)*)"\]/))) out.push(m[1]);
    else if ((m = s.match(/^\.([A-Za-z_][\w-]*)/))) out.push(m[1]);
    else break;
    s = s.slice(m[0].length);
  }
  return out;
}

/**
 * The text range to select for a path: the member's name and the first line of its value, or the
 * nearest enclosing value that exists (a missing "name" selects nothing more than the flow's start).
 */
export function spanOf(text, spans, path) {
  if (!path) return null;
  for (let n = path.length; n >= 0; n--) {
    const sp = spans.get(pathKey(path.slice(0, n)));
    if (!sp) continue;
    const start = sp.key ?? sp.start;
    // An array item that is an object opens with a bare "{": include its next line so the selection can be seen.
    const lineEnd = (from) => { const nl = text.indexOf('\n', from); return nl < 0 ? text.length : nl; };
    const first = lineEnd(start);
    const end = Math.min(sp.end, sp.key == null && text.slice(start, first).trim().length <= 1 ? lineEnd(first + 1) : first);
    return { start, end: Math.max(end, start + 1), exact: n === path.length, value: sp };
  }
  return null;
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
