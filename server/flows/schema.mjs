/**
 * Structured artifacts: plans, reviews and designs that agents end their turn with as one fenced
 * ```json block. A small JSON-schema subset validates them (type, properties, required, items,
 * enum, const, pattern, min/max for strings, numbers and arrays, additionalProperties: false);
 * `consistency()` adds the cross-field rules a schema cannot express; `renderArtifact()` turns a
 * validated artifact into the markdown the next role is prompted with.
 *
 * Schemas live in flows/schemas/<id>.json (`$id` = "plan.v1" …, `kind` = plan | review | design);
 * blueprints (the format guide injected into prompts as {{blueprint.<name>}}) in flows/blueprints.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SCHEMA_DIR = path.join(HERE, '..', '..', 'flows', 'schemas');
export const BLUEPRINT_DIR = path.join(HERE, '..', '..', 'flows', 'blueprints');

export function loadSchemas(dir = SCHEMA_DIR) {
  const out = new Map();
  let files = []; try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return out; }
  for (const f of files) {
    try { const s = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); out.set(s.$id || f.replace(/\.json$/, ''), s); } catch { /* a broken schema is reported by validateFlow when referenced */ }
  }
  return out;
}

export function loadBlueprints(dir = BLUEPRINT_DIR) {
  const out = {};
  let files = []; try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { return out; }
  for (const f of files) out[f.replace(/\.md$/, '')] = fs.readFileSync(path.join(dir, f), 'utf8').trim();
  return out;
}

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? (Number.isInteger(v) ? 'integer' : 'number') : typeof v);

/** Errors as [{ path, message }] with JSON-path-like locations ($.items[2].severity). Empty = valid. */
export function validate(schema, value, at = '$', errors = []) {
  if (!schema || typeof schema !== 'object') return errors;
  if ('const' in schema && value !== schema.const) { errors.push({ path: at, message: `must be ${JSON.stringify(schema.const)}` }); return errors; }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) { errors.push({ path: at, message: `must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}` }); return errors; }
  if (schema.type) {
    const types = [].concat(schema.type); const t = typeOf(value);
    if (!types.some((x) => x === t || (x === 'number' && t === 'integer'))) { errors.push({ path: at, message: `must be ${types.join(' or ')}, got ${t}` }); return errors; }
  }
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) errors.push({ path: at, message: `must be at least ${schema.minLength} characters` });
    if (schema.maxLength != null && value.length > schema.maxLength) errors.push({ path: at, message: `must be at most ${schema.maxLength} characters` });
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push({ path: at, message: `must match /${schema.pattern}/` });
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) errors.push({ path: at, message: `must be ≥ ${schema.minimum}` });
    if (schema.maximum != null && value > schema.maximum) errors.push({ path: at, message: `must be ≤ ${schema.maximum}` });
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) errors.push({ path: at, message: `needs at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}` });
    if (schema.maxItems != null && value.length > schema.maxItems) errors.push({ path: at, message: `allows at most ${schema.maxItems} items` });
    if (schema.items) value.forEach((v, i) => validate(schema.items, v, `${at}[${i}]`, errors));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required || []) if (value[k] === undefined) errors.push({ path: `${at}.${k}`, message: 'is required' });
    for (const [k, sub] of Object.entries(schema.properties || {})) if (value[k] !== undefined) validate(sub, value[k], `${at}.${k}`, errors);
    if (schema.additionalProperties === false) for (const k of Object.keys(value)) if (!(k in (schema.properties || {}))) errors.push({ path: `${at}.${k}`, message: 'is not a field of this schema' });
  }
  return errors;
}

/** Cross-field rules per artifact kind. */
export function consistency(kind, v) {
  const errs = [];
  if (!v || typeof v !== 'object') return errs;
  if (kind === 'review') {
    const items = Array.isArray(v.items) ? v.items : [];
    if (v.verdict === 'approve' && items.some((i) => i?.severity === 'blocker')) errs.push({ path: '$.verdict', message: 'approve cannot carry a blocker item; use changes_requested or lower the severity' });
    if ((v.verdict === 'changes_requested' || v.verdict === 'blocked') && !items.length) errs.push({ path: '$.items', message: `${v.verdict} needs at least one item saying what to change` });
    const ids = new Set();
    items.forEach((it, i) => { if (it && ids.has(it.id)) errs.push({ path: `$.items[${i}].id`, message: `duplicate id "${it.id}"` }); if (it) ids.add(it.id); });
  }
  if (kind === 'plan') {
    const steps = Array.isArray(v.steps) ? v.steps : [];
    const ids = new Set(steps.map((s) => s?.id));
    steps.forEach((s, i) => { (Array.isArray(s?.dependsOn) ? s.dependsOn : []).forEach((d) => { if (!ids.has(d)) errs.push({ path: `$.steps[${i}].dependsOn`, message: `unknown step "${d}"` }); }); });
    const seen = new Set();
    steps.forEach((s, i) => { if (s && seen.has(s.id)) errs.push({ path: `$.steps[${i}].id`, message: `duplicate id "${s.id}"` }); if (s) seen.add(s.id); });
  }
  if (kind === 'design') {
    const names = new Set((Array.isArray(v.options) ? v.options : []).map((o) => o?.name));
    if (v.decision?.option && names.size && !names.has(v.decision.option)) errs.push({ path: '$.decision.option', message: `must name one of the options: ${[...names].join(', ')}` });
  }
  return errs;
}

/**
 * Fenced blocks of a message, in order, with their info string. An opening fence may carry a
 * language attached to it (```json); a closing fence is bare, or followed by separated trailing
 * text (``` (end)), which some tools append after the block — an attached info string never closes.
 */
export function fencedBlocks(text) {
  const out = [];
  let open = null;
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*(`{3,}|~{3,})(\S*)(?:\s+(.*))?\s*$/);
    if (!open) { if (m) open = { fence: m[1][0], len: m[1].length, lang: (m[2] || '').toLowerCase(), lines: [] }; continue; }
    if (m && m[1][0] === open.fence && m[1].length >= open.len && !m[2]) { out.push({ lang: open.lang, body: open.lines.join('\n').trim() }); open = null; }
    else open.lines.push(line);
  }
  if (open) out.push({ lang: open.lang, body: open.lines.join('\n').trim(), unterminated: true }); // a fence that never closed is still the author's last block
  return out;
}

/**
 * The artifact block of a message: the last fenced block tagged json (or untagged), or the whole
 * message when it is bare JSON. The final block decides: when it does not parse, the result is
 * `{ error }` and never an earlier block (an earlier draft or the blueprint's example must not
 * stand in for the answer).
 */
export function extractJson(text) {
  const blocks = fencedBlocks(text).filter((b) => b.lang === 'json' || b.lang === '');
  if (blocks.length) {
    const last = blocks[blocks.length - 1];
    if (last.unterminated) return { error: 'the final ```json block is not closed (its closing ``` is missing)', raw: last.body, source: 'fence' };
    try { return { value: JSON.parse(last.body), raw: last.body, source: 'fence' }; }
    catch (err) { return { error: `the final \`\`\`json block is not valid JSON: ${err.message}`, raw: last.body, source: 'fence' }; }
  }
  const t = String(text || '').trim();
  if (/^[[{]/.test(t)) { try { return { value: JSON.parse(t), raw: t, source: 'body' }; } catch (err) { return { error: `the message is not valid JSON: ${err.message}`, raw: t, source: 'body' }; } }
  return null;
}

const list = (arr, fn = (x) => x) => (Array.isArray(arr) && arr.length ? arr.map((x) => `- ${fn(x)}`).join('\n') : '- (none)');
const where = (it) => (it.file ? `${it.file}${Array.isArray(it.lines) && it.lines.length ? `:${it.lines.join('-')}` : ''}` : it.step ? `plan step ${it.step}` : '');

/** Markdown for prompts and the UI. */
export function renderArtifact(kind, v) {
  if (!v || typeof v !== 'object') return '';
  if (kind === 'plan') {
    const steps = (Array.isArray(v.steps) ? v.steps : []).map((s, i) => {
      const files = (Array.isArray(s.files) ? s.files : []).map((f) => `   - \`${f.path}\`: ${f.change}`).join('\n');
      return `${i + 1}. **${s.id} — ${s.title}**${Array.isArray(s.dependsOn) && s.dependsOn.length ? ` (after ${s.dependsOn.join(', ')})` : ''}\n${files}\n   ${s.details || ''}\n   - verify: ${s.verify || '—'}`;
    }).join('\n');
    return `## Plan: ${v.title || ''}\n\n**Goal:** ${v.goal || ''}\n\n**Assumptions:**\n${list(v.assumptions)}\n\n### Steps\n${steps || '(no steps)'}\n\n### Verification\n${list(v.verification)}\n\n### Risks\n${list(v.risks, (r) => `${r.risk}${r.mitigation ? ` — mitigation: ${r.mitigation}` : ''}`)}\n\n### Open questions\n${list(v.openQuestions)}`;
  }
  if (kind === 'review') {
    const items = (Array.isArray(v.items) ? v.items : []).map((it, i) => `${i + 1}. **[${it.severity}] [${it.kind}]** ${where(it) ? `${where(it)} — ` : ''}${it.title} (${it.id})\n   ${it.detail || ''}${it.suggestion ? `\n   → ${it.suggestion}` : ''}`).join('\n');
    return `## Review${v.subject ? ` of the ${v.subject}` : ''}: **${String(v.verdict || '').replace('_', ' ')}**\n\n${v.summary || ''}\n\n### Items\n${items || '(no items)'}${v.notes ? `\n\n${v.notes}` : ''}`;
  }
  if (kind === 'design') {
    const options = (Array.isArray(v.options) ? v.options : []).map((o) => `- **${o.name}**: ${o.summary}${Array.isArray(o.pros) && o.pros.length ? `\n  - pros: ${o.pros.join('; ')}` : ''}${Array.isArray(o.cons) && o.cons.length ? `\n  - cons: ${o.cons.join('; ')}` : ''}`).join('\n');
    const comps = (Array.isArray(v.components) ? v.components : []).map((c) => `- **${c.name}**: ${c.responsibility}${Array.isArray(c.interfaces) && c.interfaces.length ? `\n  - interfaces: ${c.interfaces.join('; ')}` : ''}${Array.isArray(c.files) && c.files.length ? `\n  - files: ${c.files.map((f) => `\`${f}\``).join(', ')}` : ''}`).join('\n');
    return `## Design: ${v.title || ''}\n\n**Problem:** ${v.problem || ''}\n${v.context ? `\n**Context:** ${v.context}\n` : ''}\n**Constraints:**\n${list(v.constraints)}\n\n### Options\n${options || '(none)'}\n\n### Decision\n**${v.decision?.option || ''}** — ${v.decision?.rationale || ''}\n\n### Components\n${comps || '(none)'}\n\n### Data flow\n${list(v.dataFlow)}\n\n### Risks\n${list(v.risks, (r) => `${r.risk}${r.mitigation ? ` — mitigation: ${r.mitigation}` : ''}`)}\n\n### Open questions\n${list(v.openQuestions)}\n\n### Acceptance\n${list(v.acceptance)}`;
  }
  return '```json\n' + JSON.stringify(v, null, 2) + '\n```';
}
