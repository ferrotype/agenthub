#!/usr/bin/env node
/**
 * Checks the maintained docs against the code. Read-only: it starts nothing and writes nothing.
 *
 *   node docs/tools/check-docs.mjs
 *
 * Checked: relative links and anchors; environment variables and their defaults; HTTP routes in both directions;
 * MCP tools and their parameters; flows, roles and parameters; commands and flags; repository and home paths; API
 * error codes and their statuses; the limits named in FACTS; diagrams; README.html being up to date; paragraph length
 * and wording. Exits 1 when anything is wrong.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS, BRIDGE_VERSION } from '../../mcp/agenthub-mcp.mjs';
import { DELEGATION_TOOLS } from '../../cli/headless-grants.mjs';
import { validateFlow } from '../../server/flows/engine.mjs';
import { page, slug } from './build-readme-html.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DOCS = ['README.md', 'docs/installation.md', 'docs/configuration.md', 'docs/running-flows.md', 'docs/flow-authoring.md', 'docs/delegation.md', 'docs/session-collaboration.md', 'docs/mcp-tools.md', 'docs/api.md', 'docs/developer-guide.md'];
const CODE_DIRS = ['server', 'cli', 'hooks', 'mcp', 'shared', 'install.mjs'];
const problems = [];
const counts = {};
const note = (kind, n = 1) => { counts[kind] = (counts[kind] || 0) + n; };
const bad = (doc, msg) => problems.push(`${doc}: ${msg}`);
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(ROOT, rel));
const unique = (a) => [...new Set(a)];

function* walk(rel) {
  const abs = path.join(ROOT, rel);
  if (fs.statSync(abs).isFile()) { yield rel; return; }
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) if (e.name !== 'node_modules') yield* walk(path.join(rel, e.name));
}
const codeFiles = CODE_DIRS.flatMap((d) => [...walk(d)]);
const CODE = codeFiles.map(read).join('\n');
const docText = Object.fromEntries(DOCS.map((d) => [d, read(d)]));
/** Doc text outside fenced code, and the fenced blocks with their language. */
const split = (text) => {
  const prose = []; const blocks = [];
  let cur = null;
  for (const line of text.split('\n')) {
    const fence = line.match(/^```(\w*)/);
    if (fence) { if (cur) { blocks.push(cur); cur = null; } else cur = { lang: fence[1], lines: [] }; continue; }
    if (cur) cur.lines.push(line); else prose.push(line);
  }
  return { prose: prose.join('\n'), blocks };
};
const spans = (text) => [...split(text).prose.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].replace(/\\\|/g, '|'));

// ------------------------------------------------------------------ links and anchors
const headings = (text) => {
  const seen = new Map(); const out = new Set();
  for (const line of split(text).prose.split('\n')) {
    const m = line.match(/^#{1,6} (.+)$/);
    if (!m) continue;
    const base = slug(m[1].replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[`*]/g, ''));
    const n = seen.get(base) || 0; seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
};
for (const doc of DOCS) {
  const { prose } = split(docText[doc]);
  for (const m of prose.matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const href = m[1];
    if (/^https?:/.test(href)) continue;
    note('links');
    const [file, anchor] = href.split('#');
    const target = file ? path.normalize(path.join(path.dirname(doc), file)) : doc;
    if (!exists(target)) { bad(doc, `broken link ${href}`); continue; }
    if (anchor && target.endsWith('.md')) {
      note('anchors');
      if (!headings(read(target)).has(anchor)) bad(doc, `no heading for ${href}`);
    }
  }
}

// ------------------------------------------------------------------ environment variables
const envInCode = new Set([...CODE.matchAll(/\bAGENTHUB_[A-Z0-9_]*[A-Z0-9]\b/g)].map((m) => m[0]));
const defaults = new Map();
for (const m of CODE.matchAll(/\benv\('([A-Z_]+)'(?:, ([^)]*))?\)/g)) { envInCode.add(`AGENTHUB_${m[1]}`); if (m[2] !== undefined) defaults.set(`AGENTHUB_${m[1]}`, m[2]); }
for (const m of CODE.matchAll(/\benvNum\('([A-Z_]+)', ([^)]*)\)/g)) { envInCode.add(`AGENTHUB_${m[1]}`); defaults.set(`AGENTHUB_${m[1]}`, m[2]); }
envInCode.delete('AGENTHUB_GATEWAY'); // the template in llm.mjs's error text
const envDocumented = new Set();
for (const doc of DOCS) for (const m of docText[doc].matchAll(/\bAGENTHUB_[A-Z0-9_]*[A-Z0-9]\b/g)) {
  note('env mentions'); envDocumented.add(m[0]);
  if (!envInCode.has(m[0])) bad(doc, `${m[0]} is not in the code`);
}
for (const v of envInCode) if (!envDocumented.has(v)) bad('docs', `${v} is read by the code but not documented`);
for (const v of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'NVM_DIR', 'OPENAI_API_KEY', 'ANTHROPIC_MODEL', 'CLAUDE_PID']) if (!CODE.includes(v)) bad('docs', `${v} is not in the code`);
const numeric = (s) => { const t = String(s).replace(/[`_,\s]/g, ''); if (/^\d+<<\d+$/.test(t)) { const [a, b] = t.split('<<'); return String(Number(a) * 2 ** Number(b)); } return t.replace(/^'|'$/g, ''); };
for (const line of docText['docs/configuration.md'].split('\n')) {
  const m = line.match(/^\| `(AGENTHUB_[A-Z0-9_]+)` \| `([^`]+)` \|/);
  if (!m || !defaults.has(m[1])) continue;
  note('env defaults');
  const want = numeric(defaults.get(m[1]));
  if (want && numeric(m[2]) !== want) bad('docs/configuration.md', `${m[1]} default is ${want} in the code, ${m[2]} in the doc`);
}

// ------------------------------------------------------------------ routes
const hub = read('server/core/hub.mjs');
const server = hub.slice(hub.indexOf('http.createServer'));
const codeRoutes = [];
{
  // Include delegated routes only when the server dispatches to their handler.
  const comparisons = server.includes('hub.sessionComparisons.http(') ? read('server/core/session-comparisons.mjs') : '';
  const lines = [server, comparisons].join('\n').split('\n');
  lines.forEach((line, i) => {
    const eq = line.match(/\bp === '(\/[^']+)'/);
    const re = line.match(/p\.match\(\/\^(.+?)\$\/\)/);
    if ((!eq && !re) || /\bp === '\/' \|\|/.test(line)) return;
    if (comparisons && line.includes("p.startsWith('/api/session-comparisons/')")) return;
    const source = eq ? `^${eq[1].replace(/\//g, '\\/')}$` : `^${re[1]}$`;
    let methods = [...line.matchAll(/req\.method === '(\w+)'/g)].map((x) => x[1]);
    if (!methods.length && (/\{\s*$/.test(line) || line.includes('const m = p.match('))) {
      const indent = line.match(/^\s*/)[0] + (line.endsWith('{') ? '  ' : '');
      for (let j = i + 1; j < lines.length && lines[j].startsWith(indent); j += 1) {
        const method = lines[j].match(/^\s*if \((?:req\.)?method === '(\w+)'\)/);
        if (method) methods.push(method[1]);
      }
    }
    codeRoutes.push({ source, re: new RegExp(source), methods: unique(methods) });
  });
}
const sample = (p) => p.replace(/\?.*$/, '').replace(/:[A-Za-z]+/g, '123');
const routeMatches = (method, p) => codeRoutes.some((r) => r.re.test(p) && (!method || !r.methods.length || r.methods.includes(method)));
const documented = [];
for (const doc of DOCS) {
  const text = docText[doc];
  // | GET, POST | `/api/x` | and | `GET /api/x` | and `POST /api/x`
  for (const m of text.matchAll(/^\| ((?:GET|POST|PUT|DELETE)(?:, (?:GET|POST|PUT|DELETE))*) \| ((?:`\/[^`]*`(?:, )?)+) \|/gm)) {
    for (const pm of m[2].matchAll(/`(\/[^`]*)`/g)) for (const method of m[1].split(', ')) documented.push({ doc, method, path: sample(pm[1]) });
  }
  for (const s of spans(text)) {
    const m = s.match(/^(GET|POST|PUT|DELETE) (\/[^\s]*)/);
    if (m) documented.push({ doc, method: m[1], path: sample(m[2]) });
    else if (/^\/(api|hook|mailbox|events|healthz)(\/|$|\?)/.test(s) && !/[*…]/.test(s)) documented.push({ doc, method: null, path: sample(s.split(/\s/)[0]) });
  }
  for (const m of text.matchAll(/`(GET|POST|PUT|DELETE) (\/[^`\s]*)[^`]*`/g)) documented.push({ doc, method: m[1], path: sample(m[2]) });
}
for (const d of documented) {
  note('route mentions');
  if (d.path === '/api/agents/me' || d.path === '/') continue;
  if (!routeMatches(d.method, d.path)) bad(d.doc, `no route for ${d.method || ''} ${d.path}`);
}
/** Concrete paths a route's regex stands for: each alternation expanded, each parameter sampled. */
function expand(source) {
  let list = [source.replace(/^\^|\$$/g, '').replace(/\\\//g, '/')];
  for (;;) {
    const i = list[0].search(/\((?!\[|\\d)[a-z-|]+\)/);
    if (i < 0) break;
    list = list.flatMap((s) => { const m = s.match(/\(((?!\[|\\d)[a-z-|]+)\)/); return m[1].split('|').map((alt) => s.replace(m[0], alt)); });
  }
  return list.map((s) => s.replace(/\(\[\^\/\]\+\)|\(\[\\w-\]\+\)|\(\\d\+\)/g, '123'));
}
const apiIndex = documented.filter((d) => d.doc === 'docs/api.md');
for (const r of codeRoutes) {
  for (const p of expand(r.source)) {
    note('routes in code');
    for (const method of r.methods.length ? r.methods : [null]) {
      if (!apiIndex.some((d) => d.path === p && (!method || d.method === method || !d.method))) bad('docs/api.md', `${method || 'ANY'} ${p} is in the code but not documented`);
    }
  }
}
const clientRe = eval(hub.match(/const CLIENT_PATHS = (\/.*\/);/)[1]); // eslint-disable-line no-eval
const clientSection = docText['docs/api.md'].split('### Client routes')[1].split('### MCP runs')[0];
for (const m of clientSection.matchAll(/`(\/[^`]+)`/g)) {
  note('client routes');
  const p = m[1].replace(/^\/api\/agents\/:id/, '/api/agents/ag1').replace(/:[A-Za-z]+/g, '123');
  if (!clientRe.test(p)) bad('docs/api.md', `${m[1]} is listed as a client route but CLIENT_PATHS refuses it`);
}

// ------------------------------------------------------------------ MCP tools
const toolNames = new Set(TOOLS.map((t) => t.name));
for (const doc of DOCS) for (const m of docText[doc].matchAll(/\bagenthub_[a-z_]+\b/g)) {
  note('tool mentions');
  if (docText[doc][m.index + m[0].length] === '*' && m[0] === 'agenthub_board_') continue;
  if (!toolNames.has(m[0])) bad(doc, `${m[0]} is not a tool`);
}
{
  const text = docText['docs/mcp-tools.md'];
  if (!text.includes(`${TOOLS.length} tools`)) bad('docs/mcp-tools.md', `the tool count is not ${TOOLS.length}`);
  if (!docText['README.md'].includes(`The ${TOOLS.length} tools`)) bad('README.md', `the tool count is not ${TOOLS.length}`);
  if (!text.includes(`| Version | ${BRIDGE_VERSION} |`)) bad('docs/mcp-tools.md', `the bridge version is not ${BRIDGE_VERSION}`);
  if (!docText['docs/api.md'].includes(`Bridge ${BRIDGE_VERSION} has ${TOOLS.length} tools`)) bad('docs/api.md', `the bridge is not ${BRIDGE_VERSION} with ${TOOLS.length} tools`);
  for (const tool of TOOLS) {
    note('tools');
    const body = text.split(`\n### ${tool.name}\n`)[1]?.split(/\n#{2,3} /)[0];
    if (!body) { bad('docs/mcp-tools.md', `no section for ${tool.name}`); continue; }
    const rows = new Map([...body.matchAll(/^\| `(\w+)` \| [^|]*(?:\|[^|]*)*?\| (yes|) \|/gm)].map((m) => [m[1], m[2]]));
    const params = Object.keys(tool.inputSchema.properties);
    for (const p of params) {
      note('tool params');
      if (!rows.has(p)) bad('docs/mcp-tools.md', `${tool.name}: parameter ${p} is not documented`);
      else if ((rows.get(p) === 'yes') !== (tool.inputSchema.required || []).includes(p)) bad('docs/mcp-tools.md', `${tool.name}: parameter ${p} has the wrong required mark`);
    }
    for (const p of rows.keys()) if (!params.includes(p)) bad('docs/mcp-tools.md', `${tool.name}: ${p} is not a parameter`);
    const http = body.match(/\*\*HTTP\*\* `(\w+) ([^`,]+)/);
    if (!http) bad('docs/mcp-tools.md', `${tool.name}: no HTTP line`);
    else {
      const src = String(tool.call);
      if (!src.includes(`'${http[1]}'`)) bad('docs/mcp-tools.md', `${tool.name}: the bridge does not use ${http[1]}`);
      const head = http[2].split('/:')[0].replace(/\/current.*/, '');
      if (!src.includes(head)) bad('docs/mcp-tools.md', `${tool.name}: the bridge does not call ${http[2]}`);
    }
  }
  const delegation = docText['docs/delegation.md'];
  for (const name of DELEGATION_TOOLS) {
    note('grant tools');
    if (!delegation.includes(`[mcp_servers.agenthub.tools.${name}]`)) bad('docs/delegation.md', `${name} is missing from the TOML grants`);
    if (!delegation.includes(`"mcp__agenthub__${name}"`)) bad('docs/delegation.md', `${name} is missing from the Claude grants`);
  }
  const grants = [...delegation.matchAll(/mcp_servers\.agenthub\.tools\.(\w+)/g)].map((m) => m[1]);
  if (grants.length !== DELEGATION_TOOLS.length) bad('docs/delegation.md', `${grants.length} TOML grants, the audit expects ${DELEGATION_TOOLS.length}`);
  if (!delegation.includes(`The ${DELEGATION_TOOLS.length} tools`) || !delegation.includes(`all ${DELEGATION_TOOLS.length} grants`)) bad('docs/delegation.md', `the grant count is not ${DELEGATION_TOOLS.length}`);
}

// ------------------------------------------------------------------ flows
const flows = new Map(fs.readdirSync(path.join(ROOT, 'flows')).filter((f) => f.endsWith('.json')).map((f) => { const j = JSON.parse(read(`flows/${f}`)); return [j.id, j]; }));
{
  const readme = docText['README.md'];
  const running = docText['docs/running-flows.md'];
  const rows = new Map([...readme.matchAll(/^\| `([a-z-]+)` \| ([^|]+) \| [^|]+ \|$/gm)].filter((m) => !m[1].startsWith('--')).map((m) => [m[1], m[2].trim()]));
  for (const [id, flow] of flows) {
    note('flows');
    if (!rows.has(id)) { bad('README.md', `flow ${id} is not in the table`); continue; }
    const want = flow.comparison ? 'coordinator, 2–12 workers'
      : flow.collaboration ? `${Object.keys(flow.roles).join(', ')}, 2–12 workers`
        : Object.keys(flow.roles).join(', ');
    if (rows.get(id) !== want) bad('README.md', `flow ${id} roles: doc says "${rows.get(id)}", code says "${want}"`);
    if (!running.includes(`\`${id}\``) && !new RegExp(`^### .*${id}`, 'm').test(running)) bad('docs/running-flows.md', `flow ${id} is not described`);
    const section = running.split(new RegExp(`^### ${id}$`, 'm'))[1]?.split(/^### /m)[0];
    if (section) {
      for (const m of section.matchAll(/^\| `(\w+)` \| ([^|]+) \| [^|]+ \|$/gm)) {
        note('flow params');
        const def = flow.params?.[m[1]];
        if (!def) { bad('docs/running-flows.md', `${id} has no parameter ${m[1]}`); continue; }
        const cell = m[2].trim();
        if (/^`/.test(cell) && String(def.default) !== cell.replace(/`/g, '')) bad('docs/running-flows.md', `${id}.${m[1]} default is ${def.default}, doc says ${cell}`);
        if (cell === 'required' && !def.required) bad('docs/running-flows.md', `${id}.${m[1]} is not required`);
      }
      const named = new Set([...section.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]));
      for (const p of Object.keys(flow.params || {})) if (!named.has(p)) bad('docs/running-flows.md', `${id}.${p} is not documented`);
    }
  }
  for (const id of rows.keys()) if (!flows.has(id) && /^(implement|plan|design|review|ping|relay|parallel)/.test(id)) bad('README.md', `${id} is not a flow`);
  for (const m of running.matchAll(/`((?:off|findings|all|plan-findings|plan-all))`/g)) {
    const known = unique([...flows.values()].flatMap((f) => (f.params?.humanReview?.options || []).map((o) => o.value)));
    if (!known.includes(m[1])) bad('docs/running-flows.md', `humanReview value ${m[1]} does not exist`);
  }
  const authoring = docText['docs/flow-authoring.md'];
  const example = split(authoring).blocks.find((b) => b.lang === 'json' && b.lines.join('\n').includes('"fix-and-check"'));
  const errors = validateFlow(JSON.parse(example.lines.join('\n')));
  note('flow examples');
  if (errors.length) bad('docs/flow-authoring.md', `the example flow is invalid: ${errors.join('; ')}`);
  const stepFields = ['id', 'role', 'label', 'prompt', 'next', 'route', 'checks', 'terminal', 'outcome', 'maxVisits', 'onExhausted', 'progress', 'budgetOf', 'listen', 'passive', 'skipPromptIfEmpty', 'gate', 'git', 'reviewSubject', 'retry', 'human', 'parallel', 'userChoice'];
  const seen = new Set([...flows.values()].flatMap((f) => (f.steps || []).flatMap((s) => Object.keys(s))));
  for (const f of seen) if (!stepFields.includes(f)) bad('docs/flow-authoring.md', `step field ${f} is used by a built-in flow but not documented`);
  for (const f of stepFields) if (!authoring.includes(`\`${f}\``)) bad('docs/flow-authoring.md', `step field ${f} is not documented`);
  for (const f of ['plan', 'review', 'design']) {
    const required = JSON.parse(read(`flows/schemas/${f}.v1.json`)).required;
    note('schemas');
    const row = authoring.match(new RegExp(`^\\| \`${f}\\.v1\` \\| \\w+ \\| ([^|]+) \\|`, 'm'))?.[1] || '';
    if ([...row.matchAll(/`(\w+)`/g)].map((m) => m[1]).sort().join() !== [...required].sort().join()) bad('docs/flow-authoring.md', `${f}.v1 required fields differ from the schema (${required.join(', ')})`);
  }
}

// ------------------------------------------------------------------ commands and flags
{
  const pkg = JSON.parse(read('package.json'));
  const AGENTHUB_MCP = ['install', 'status', 'doctor', 'uninstall', 'serve', 'credential'];
  const cliCode = ['cli/agenthub.mjs', 'cli/mcp-install.mjs', 'cli/artifact.mjs', 'shared/instruction-reader.mjs', 'mcp/agenthub-mcp.mjs'].map(read).join('\n');
  const flagIn = (flag, code) => code.includes(`--${flag}`) || code.includes(`'${flag}'`) || code.includes(`"${flag}"`);
  for (const doc of DOCS) {
    const { blocks } = split(docText[doc]);
    const commands = [...spans(docText[doc]), ...blocks.filter((b) => ['bash', ''].includes(b.lang)).flatMap((b) => b.lines)];
    for (const raw of commands) {
      const c = raw.replace(/^(?:[A-Z_]+=\S+ )+/, '').trim();
      let m;
      if ((m = c.match(/^npm (run )?([\w:-]+)/))) {
        note('commands');
        const name = m[2];
        if (m[1] ? !pkg.scripts[name] : !(['install'].includes(name) || pkg.scripts[name])) bad(doc, `npm script ${name} does not exist`);
      } else if ((m = c.match(/^node (\S+\.m?js)(.*)$/))) {
        note('commands');
        if (!exists(m[1])) bad(doc, `${m[1]} does not exist`);
        else {
          const code = read(m[1]);
          const flagCode = m[1] === 'cli/agenthub.mjs' ? cliCode : code;
          for (const f of m[2].matchAll(/(?:^|\s)--([a-z-]+)/g)) if (!flagIn(f[1], flagCode)) bad(doc, `${m[1]} has no flag --${f[1]}`);
          if (m[1] === 'cli/agenthub.mjs') checkAgenthub(doc, m[2].trim());
        }
      } else if ((m = c.match(/^agenthub(?: (.*))?$/))) {
        note('commands');
        checkAgenthub(doc, (m[1] || '').trim());
      }
    }
    function checkAgenthub(where, args) {
      const words = args.split(/\s+/).filter(Boolean);
      const first = words[0];
      if (!first || first === '[start]' || first === 'start' || first === 'help' || first === 'version' || first.startsWith('--')) return;
      if (first === 'mcp') { if (words[1] && !AGENTHUB_MCP.includes(words[1]) && words[1] !== '…') bad(where, `agenthub mcp has no command ${words[1]}`); }
      else if (first === 'artifact') { if (words[1] !== 'publish') bad(where, `agenthub artifact has no command ${words[1]}`); }
      else if (first === 'instruction') { if (words[1] !== 'read') bad(where, `agenthub instruction has no command ${words[1]}`); }
      else bad(where, `agenthub has no command ${first}`);
      for (const f of args.matchAll(/(?:^|\s)--([a-z-]+)/g)) if (!flagIn(f[1], cliCode)) bad(where, `agenthub has no flag --${f[1]}`);
    }
    // flags listed in tables and prose of the installation guide
  }
  const install = docText['docs/installation.md'];
  for (const f of spans(install).filter((s) => /^--[a-z-]+/.test(s))) {
    note('flags');
    const flag = f.match(/^--([a-z-]+)/)[1];
    if (!flagIn(flag, `${cliCode}\n${read('install.mjs')}\n${read('cli/headless-grants.mjs')}`) && flag !== 'dangerously-bypass-hook-trust') bad('docs/installation.md', `no flag --${flag}`);
  }
  for (const f of spans(docText['docs/developer-guide.md']).filter((s) => /^--[a-z-]+/.test(s))) {
    note('flags');
    if (!flagIn(f.match(/^--([a-z-]+)/)[1], `${read('ui/mock/server.mjs')}\n${read('install.mjs')}`)) bad('docs/developer-guide.md', `no flag ${f}`);
  }
}

// ------------------------------------------------------------------ paths
{
  const repoPrefix = /^(server|cli|hooks|mcp|shared|flows|ui|test|experiments|docs)\//;
  const homeFiles = new Set();
  for (const doc of DOCS) {
    for (const s of spans(docText[doc])) {
      const token = s.split(/\s/)[0].replace(/[,;:]$/, '');
      if (/[*{}…]/.test(token) && !token.startsWith('~')) continue;
      if (repoPrefix.test(token) && !/<|:/.test(token)) {
        note('repo paths');
        if (!exists(token.replace(/\/$/, ''))) bad(doc, `${token} does not exist`);
      } else if (/^(install\.mjs|package\.json|\.env\.example|AGENTS\.md|README\.md)$/.test(token)) {
        note('repo paths');
        if (!exists(token)) bad(doc, `${token} does not exist`);
      } else if (/^(~\/|<AGENTHUB_HOME>\/)/.test(token) && !token.includes('…')) homeFiles.add(`${doc}\t${token}`);
    }
  }
  for (const entry of homeFiles) {
    const [doc, token] = entry.split('\t');
    note('home paths');
    const name = token.replace(/\/$/, '').split('/').pop();
    const stem = name.replace(/<[^>]+>.*$/, '').replace(/\.json$/, (x) => x);
    if (stem && !CODE.includes(stem)) bad(doc, `${token}: nothing in the code names "${stem}"`);
  }
  for (const f of ['client.token', 'install.json', 'agenthub-node', 'agenthub-mcp.mjs', 'local.json', 'hooks.debug', 'hooks.log', 'state.db', 'spawned', 'artifacts', 'blobs', 'state.json', 'models_cache.json', 'session_index.jsonl', 'config.toml', 'claude_desktop_config.json']) {
    note('home paths');
    if (!CODE.includes(f)) bad('docs', `nothing in the code names ${f}`);
  }
  // Developer guide: the layout tree against the repository, in both directions.
  const tree = split(docText['docs/developer-guide.md']).blocks.find((b) => b.lang === 'text');
  const stack = []; const listed = new Set();
  for (const line of tree.lines) {
    const m = line.match(/^(\s*)(\S+)/);
    if (!m) continue;
    const depth = m[1].length / 2; const name = m[2].replace(/,$/, '');
    stack.length = depth; stack[depth] = name.replace(/\/$/, '');
    const rel = stack.join('/');
    if (name.includes('*')) continue;
    note('layout entries');
    listed.add(rel);
    if (!exists(rel)) bad('docs/developer-guide.md', `layout names ${rel}, which does not exist`);
  }
  for (const f of ['server', 'cli', 'hooks', 'mcp', 'shared'].flatMap((d) => [...walk(d)])) if (!listed.has(f)) bad('docs/developer-guide.md', `${f} is missing from the layout`);
  // Storage tables.
  const db = read('server/core/db.mjs');
  const tables = unique([...db.matchAll(/CREATE TABLE (\w+) \(/g)].map((m) => m[1]).filter((t) => !t.endsWith('_v10')));
  for (const t of tables) { note('tables'); if (!docText['docs/developer-guide.md'].includes(`\`${t}\``)) bad('docs/developer-guide.md', `table ${t} is not listed`); }
  const migrations = (db.split('const MIGRATIONS = [')[1].split('\n];')[0].match(/^ {2}`/gm) || []).length;
  note('tables');
  if (!docText['docs/developer-guide.md'].includes(`current version is ${migrations}`)) bad('docs/developer-guide.md', `schema version is ${migrations}`);
}

// ------------------------------------------------------------------ error codes
{
  const pairs = new Map();
  const add = (code, status) => { if (!pairs.has(code)) pairs.set(code, new Set()); if (status) pairs.get(code).add(status); };
  for (const m of CODE.matchAll(/\b(?:fail|apiFail|apiError)\((\d{3}), '(\w+)'/g)) add(m[2], m[1]);
  for (const m of CODE.matchAll(/\bcode: '(\w+)'/g)) add(m[1]);
  for (const m of CODE.matchAll(/status: (\d{3}), code: '(\w+)'/g)) add(m[2], m[1]);
  for (const m of CODE.matchAll(/send\(res, (\d{3}), \{[^}]*code: '(\w+)'/g)) add(m[2], m[1]);
  const seen = new Set();
  const NOT_CODES = new Set(['request_id']);
  for (const doc of ['docs/api.md', 'docs/mcp-tools.md', 'docs/delegation.md']) {
    for (const line of docText[doc].split('\n')) {
      // | 409 | `code`, `code` | or | Hub (401) | or "409 `code`"
      const row = line.match(/^\| (\d{3}) \| ((?:`\w+`(?:, )?)+) \|/);
      const found = [];
      if (row) for (const c of row[2].matchAll(/`(\w+)`/g)) found.push([row[1], c[1]]);
      for (const m of line.matchAll(/\b(\d{3}) `(\w+)`/g)) found.push([m[1], m[2]]);
      const hubRow = line.match(/^\| `(\w+)` \| Hub \((\d{3})\)/);
      if (hubRow) found.push([hubRow[2], hubRow[1]]);
      const statusList = line.match(/^\| (\d{3}) \| \| /);
      if (statusList) continue;
      for (const [status, code] of found) {
        note('error codes');
        seen.add(code);
        const known = pairs.get(code);
        if (!known) { if (!NOT_CODES.has(code) && !CODE.includes(`'${code}'`)) bad(doc, `error code ${code} is not in the code`); continue; }
        if (known.size && !known.has(status)) bad(doc, `${code}: doc says ${status}, code says ${[...known].join('/')}`);
      }
    }
  }
  const all = `${docText['docs/api.md']}\n${docText['docs/mcp-tools.md']}`;
  const INTERNAL = new Set(['git_failed', 'git_timeout']); // raised inside snapshot capture, never in an API answer
  for (const code of pairs.keys()) if (!INTERNAL.has(code) && !all.includes(`\`${code}\``) && !all.includes(code)) bad('docs/api.md', `error code ${code} is in the code but not documented`);
}

// ------------------------------------------------------------------ facts: limits and values named in the docs
const FACTS = [
  ['docs/api.md', /Request body \| 8 MiB/, 'server/core/hub.mjs', /limit = 8 \* 1024 \* 1024/],
  ['docs/api.md', /Hook event \| 64 MiB/, 'server/core/hub.mjs', /HOOK_BODY_LIMIT = 64 \* 1024 \* 1024/],
  ['docs/api.md', /\| 400, text clipped at 40,000/, 'server/core/hub.mjs', /MAX_MESSAGES = 400;[\s\S]*MAX_TEXT = 40_000/],
  ['docs/api.md', /Run history \| 500 entries/, 'server/flows/engine.mjs', /run\.history\.length > 500/],
  ['docs/api.md', /Artifact \| 2 MiB/, 'server/flows/artifacts.mjs', /ARTIFACT_MAX_BYTES = 2 \*|ARTIFACT_MAX_BYTES = 2 <</],
  ['docs/api.md', /3 MiB of JSON in the document, 4 MiB request/, 'server/core/hub.mjs', /DRAFT_BODY_MAX = 4 \* 1024 \* 1024/],
  ['docs/api.md', /Payloads over 40,000 UTF-8 bytes/, 'server/core/delivery.mjs', /Buffer\.byteLength\(text\) <= 40_000/],
  ['docs/api.md', /Ids \| 1–128/, 'server/core/instructions.mjs', /INSTRUCTION_IDS_LIMIT = 128/],
  ['docs/api.md', /1–12000 Unicode/, 'server/core/instructions.mjs', /INSTRUCTION_PAGE_LIMIT = 12000/],
  ['docs/api.md', /Batch \| 262144/, 'server/core/instructions.mjs', /INSTRUCTION_CHAR_LIMIT = 262144/],
  ['docs/api.md', /over 4096 bytes/, 'server/core/identity.mjs', /PROBE_MAX_BYTES = 4096/],
  ['docs/api.md', /Probes live ten minutes/, 'server/core/identity.mjs', /PROBE_TTL_MS = 10 \* 60_000/],
  ['docs/api.md', /A ticket lasts 10 minutes/, 'server/core/agent-bootstrap.mjs', /BOOTSTRAP_TTL_MS = 10 \* 60_000/],
  ['docs/api.md', /at most 20,000 characters of `instructions`/, 'server/flows/comparisons.mjs', /instructions\.length > 20000/],
  ['docs/running-flows.md', /2–12 workers/, 'server/flows/comparisons.mjs', /MAX_WORKERS = 12/],
  ['docs/api.md', /with at most 240 lines and 100,000 characters/, 'server/flows/evidence/review-context.mjs', /excerpt\.length < 240 && chars < 100_000/],
  ['docs/api.md', /Source file \| 2,000,000 bytes/, 'server/flows/evidence/review-context.mjs', /stat\.size > 2_000_000/],
  ['docs/api.md', /Under 280 characters/, 'server/brain/summaries.mjs', /SUMMARY_MIN_CHARS = 280/],
  ['docs/api.md', /queue \(50\)/, 'server/brain/task-summaries.mjs', /MAX_QUEUE = 50/],
  ['docs/api.md', /queue \(50\) full/, 'server/brain/run-titles.mjs', /MAX_QUEUE = 50/],
  ['docs/api.md', /at most two run at a time|At most two run at a time/, 'server/brain/summaries.mjs', /CONCURRENCY = 2/],
  ['docs/api.md', /with 200 waiting/, 'server/brain/summaries.mjs', /MAX_QUEUE = 200/],
  ['docs/api.md', /over 120 characters/, 'ui/lib/task.js', /TITLE_MAX = 120/],
  ['docs/api.md', /\(72 characters\)/, 'ui/lib/task.js', /FALLBACK_MAX = 72/],
  ['docs/api.md', /Duplicates within 3 s/, 'server/core/hub.mjs', /DEDUP_MS = 3000/],
  ['docs/api.md', /those released in the last 24 hours/, 'server/core/hub.mjs', /const since = now\(\) - 24 \* 3600_000/],
  ['docs/api.md', /A proof is `agenthub-proof:`/, 'server/core/agent-bootstrap.mjs', /PROOF_PREFIX = 'agenthub-proof:'/],
  ['docs/api.md', /the first 8 or more characters of one\./, 'server/core/session-discovery.mjs', /const ID_CHARS = 8;/],
  ['docs/api.md', /`limit` is 1–100, 20 by default/, 'server/core/session-discovery.mjs', /const LIMIT = 20;\nconst MAX_LIMIT = 100;/],
  ['docs/api.md', /latest first, at most 200\. `state` is `open` or `released`; without it, the open ones and those released in the last day/, 'server/core/session-links.mjs', /const RECENT_MS = 24 \* 3600_000;[^\n]*\nconst LIST_MAX = 200;/],
  ['docs/api.md', /`task` is its first 400 characters/, 'server/core/session-links.mjs', /const TASK_PREVIEW = 400;/],
  ['docs/api.md', /at most 60 letters, digits, spaces and `- _ \/ & \+`/, 'server/core/session-links.mjs', /\[\\p\{L\}\\p\{N\} _\/&\+-\]\{0,59\}/],
  ['docs/api.md', /`task` is the text the target reads, at most 100,000 characters/, 'server/core/delegation.mjs', /export const TEXT_MAX_CHARS = 100_000;/],
  ['docs/api.md', /`Reply with agenthub_session_send \(assignmentId "sa…", replyTo "sd…", kind question \\\| update \\\| blocker \\\| follow-up \\\| result\)\.`/, 'server/core/session-links.mjs', /`Reply with agenthub_session_send \(assignmentId "\$\{a\.id\}", replyTo "\$\{d\.id\}", kind question \| update \| blocker \| follow-up \| result\)\.`/],
  ['docs/api.md', /`No reply is expected\. To continue, use agenthub_session_send \(assignmentId "sa…", replyTo "sd…"\)\.`/, 'server/core/session-links.mjs', /`No reply is expected\. To continue, use agenthub_session_send \(assignmentId "\$\{a\.id\}", replyTo "\$\{d\.id\}"\)\.`/],
  ['docs/api.md', /\| `update`, `result` \| `No reply is expected/, 'server/core/session-links.mjs', /const CLOSING_KINDS = \['update', 'result'\];/],
  ['docs/api.md', /A `replyTo` that names a delivery the hub has not handed over yet is 409 `not_delivered`/, 'server/core/session-links.mjs', /this\.mustHaveArrived\(d\);\n    return d;/],
  ['docs/api.md', /stored and shown as `agenthub-session:…`, `agenthub-bootstrap:…` or `agenthub-proof:…`/, 'server/core/identity.mjs', /agenthub-\(session\|bootstrap\|proof\):[^\n]*'agenthub-\$1:…'/],
  ['docs/api.md', /\| 409 \| `worker_conflict` \| `agentId`, `coordinatorId` \|/, 'server/core/hub.mjs', /code: 'worker_conflict',[^\n]*agentId: worker\.id, coordinatorId: /],
  ['docs/api.md', /\| `held-worker` \| The recipient's agent ends or fails/, 'server/core/hub.mjs', /if \(this\.workerOf\(s\)\) return 'worker';/],
  ['docs/api.md', /an installed bridge older than 0\.14\.0 gets no proof with a start or a prompt/, 'server/core/agent-bootstrap.mjs', /this\.hasOldBridge\(s\) \? this\.upgradeLine\(s\) : this\.proofLine\(s, proof\)/],
  ['docs/api.md', /A start of a Claude conversation begins no turn and carries none of them/, 'server/core/hub.mjs', /const forPoll = s\.agent === 'claude' && !inTurn;/],
  ['docs/api.md', /A Claude compaction outside a turn is like a start: it carries none\./, 'server/core/hub.mjs', /const inTurn = input\.source === 'compact' && s\.status === 'working';/],
  ['docs/api.md', /An assign or a send waits up to 2 s for that turn\./, 'server/core/hub.mjs', /const WAKE_CONFIRM_MS = 2000;/],
  ['docs/api.md', /One that sent a `hub_event_id` has 5 s to repeat the event first\./, 'server/core/handoff.mjs', /const HOOK_RETRY_MS = 5000;/],
  ['docs/api.md', /the `hub_event_id` of that event, or `true` for a client that sent none/, 'server/core/handoff.mjs', /a\.mark\.event = event \|\| true; this\.hub\.commitSoon\(\);/],
  ['docs/api.md', /polls again under the same `listener` id never got it/, 'server/core/handoff.mjs', /listenerAgain\(s, listener\) \{ if \(listener\) this\.unread\(s, \(it\) => it\.taken\.listener === listener,/],
  ['docs/api.md', /Names \[`agenthub_agent_receive`\]\(mcp-tools\.md#agenthub_agent_receive\) first/, 'server/core/delivery.mjs', /Call agenthub_agent_receive with your proof or handle/],
  ['docs/api.md', /the newest 50 for each caller/, 'server/core/session-links.mjs', /const EXISTING_KEPT = 50;/],
  ['docs/api.md', /`\{ on, reach, deliveryId, kind, state, uncertain \}`/, 'server/core/session-links.mjs', /deliveryId: next\.id, kind: next\.kind, state: this\.stateOf\(next\), uncertain:/],
  ['docs/api.md', /quoted in `task`, `text` or a release `reason` is replaced/, 'server/core/session-links.mjs', /return redactSecrets\(v\);\n\};[\s\S]*return redactSecrets\(v\)\.trim\(\) \|\| null;/],
  ['docs/api.md', /It reads them with `agenthub_agent_receive` and the `assignmentId`/, 'server/core/session-links.mjs', /Answers wait while you take part in a flow run: read them with agenthub_agent_receive \(assignmentId /],
  ['docs/api.md', /A `SessionStart` counts with its `source`/, 'server/core/hub.mjs', /typeof input\.source === 'string' \? input\.source : ''\]\)\);/],
  ['docs/api.md', /A `SessionEnd` from a process that another one has replaced/, 'server/core/hub.mjs', /pid !== known\.proc && known\.status !== 'ended'\) \{[^\n]*return \{\}; \}/],
  ['docs/api.md', /with label `Not known to the hub`/, 'server/core/reach.mjs', /label: 'Not known to the hub'/],
  ['docs/api.md', /filed in no run's archive/, 'server/core/hub.mjs', /meta\.linkDeliveryId \? \{ runId: null \} : \{\}/],
  ['docs/installation.md', /need bridge 0\.14\.0 and no enrollment/, 'server/core/agent-bootstrap.mjs', /const COLLABORATION_BRIDGE = '0\.14\.0';/],
  ['docs/installation.md', /the installed bridge is <version>, this checkout has <version>/, 'cli/mcp-install.mjs', /the installed bridge is \$\{have \|\| 'of an unknown version'\}, this checkout has \$\{latest\}/],
  ['docs/installation.md', /says the installed AgentHub tools are too old/, 'server/core/agent-bootstrap.mjs', /The installed AgentHub tools are too old to work with another existing conversation\./],
  ['docs/api.md', /It lasts ten minutes, and after that until the session starts a newer turn/, 'server/core/agent-bootstrap.mjs', /this\.clock\(\) - issuedAt > this\.ttlMs && issuedAt < \(s\.turnStartedAt \|\| 0\)/],
  ['docs/api.md', /every 15 s|arrives every 15 s/, 'server/core/hub.mjs', /': ping\\n\\n'\); \} catch \{ \/\* \*\/ \} \}, 15000/],
  ['docs/api.md', /retried every 2 s/, 'server/core/hub.mjs', /2000/],
  ['docs/api.md', /at most three attempts per runtime session|At most three attempts per runtime session/, 'server/core/delegation.mjs', /attempts|exhausted/],
  ['docs/api.md', /overflowing past 32/, 'server/core/delegation.mjs', /retiredPids\.length > 32/],
  ['docs/api.md', /up to five times/, 'hooks/hook-client.mjs', /input\.hook_event_name === 'Stop' \? 5 : 3;[\s\S]*attempt < max/],
  ['docs/api.md', /8 MiB passes, up to 64 per capture/, 'server/transport/transcript.mjs', /maxPasses = 64[\s\S]*|INGEST_CHUNK_BYTES = 8 \* 1024 \* 1024/],
  ['docs/api.md', /over 256 MiB/, 'server/transport/transcript.mjs', /MAX_LINE_BYTES = 256 \* 1024 \* 1024/],
  ['docs/api.md', /after 1\.5, 5 and 15 s/, 'server/core/hub.mjs', /CAPTURE_DELAYS_MS = \[0, 1500, 5000, 15000\]/],
  ['docs/delegation.md', /100,000 characters/, 'server/core/delegation.mjs', /TEXT_MAX_CHARS = 100_000/],
  ['docs/delegation.md', /Worker name \| 80 characters/, 'server/core/delegation.mjs', /name\.length > 80/],
  ['docs/delegation.md', /Up to `1000` USD/, 'server/core/delegation.mjs', /budgetUsd > 1000/],
  ['docs/delegation.md', /--max-budget-usd 3/, 'server/core/delegation.mjs', /DEFAULT_BUDGET_USD = 3/],
  ['docs/delegation.md', /first 240 characters/, 'server/core/delegation.mjs', /slice\(0, 240\)/],
  ['docs/delegation.md', /expires after 10 minutes/, 'server/core/agent-bootstrap.mjs', /BOOTSTRAP_TTL_MS = 10 \* 60_000/],
  ['docs/delegation.md', /Concurrent workers per coordinator \| 8/, 'server/core/hub.mjs', /env\('AGENT_MAX_WORKERS', 8\)/],
  ['docs/running-flows.md', /up to 20,000 characters of extra instructions/, 'server/flows/comparisons.mjs', /instructions\.length > 20000/],
  ['docs/running-flows.md', /`claude-cli` \| `claude -p --session-id <uuid>/, 'server/transport/launch.mjs', /'--session-id', sessionUuid/],
  ['docs/running-flows.md', /`auto` \(default\), `acceptEdits`, `plan`, `dontAsk` or `manual`/, 'server/transport/launch.mjs', /CLAUDE_PERMISSION_MODES = \['auto', 'acceptEdits', 'plan', 'dontAsk', 'manual'\]/],
  ['docs/running-flows.md', /`workspace-write` or `read-only`/, 'server/transport/launch.mjs', /CODEX_SANDBOXES = \['workspace-write', 'read-only'\]/],
  ['docs/flow-authoring.md', /`timeoutSec` \(default 300\)/, 'server/flows/engine.mjs', /def\.timeoutSec \|\| 300/],
  ['docs/flow-authoring.md', /including a final verdict line/, 'server/flows/engine.mjs', /matchesVerdict\(v\.pattern/],
  ['docs/configuration.md', /`AGENTHUB_MAILBOX_TOTAL_SECONDS` \| `72000`/, 'hooks/mailbox.mjs', /20 \* 3600/],
  ['docs/configuration.md', /`AGENTHUB_MAILBOX_RETRY_SECONDS` \| `90`/, 'hooks/mailbox.mjs', /: 90\)/],
  ['docs/configuration.md', /openai-codex\/gpt-5\.6-luna,openai-codex\/gpt-5\.6-terra,openai\/gpt-5\.4-mini,anthropic\/claude-haiku-5-5/, 'server/brain/llm.mjs', /DEFAULT_MODEL = 'openai-codex\/gpt-5\.6-luna,openai-codex\/gpt-5\.6-terra,openai\/gpt-5\.4-mini,anthropic\/claude-haiku-5-5'/],
  ['docs/installation.md', /Every 5 s/, 'server/core/hub.mjs', /syncRegistry\(\), 5000/],
  ['docs/installation.md', /Every 30 s/, 'server/core/hub.mjs', /syncCodexThreads\(\), 30_000/],
  ['docs/developer-guide.md', /250 ms debounced/, 'server/core/hub.mjs', /save\(delay = 250\)/],
  ['docs/mcp-tools.md', /Response budget for the content; default 60000/, 'mcp/agenthub-mcp.mjs', /GET_BUDGET_CHARS = 60_000/],
  ['README.md', /Up to 8 run at once/, 'server/core/hub.mjs', /env\('AGENT_MAX_WORKERS', 8\)/],
  ['README.md', /Node 22\.19 or later/, 'package.json', />=22\.19\.0/],
  ['README.md', /`AGENTHUB_MODEL`/, 'server/brain/llm.mjs', /AGENTHUB_MODEL/],
];
for (const [doc, claim, file, code] of FACTS) {
  note('facts');
  if (!claim.test(docText[doc])) bad(doc, `fact no longer stated: ${claim}`);
  if (!code.test(read(file))) bad(file, `fact not found in the code: ${code}`);
}
// Session collaboration: the values a client branches on, against the modules that produce them, in both directions.
{
  const api = docText['docs/api.md'];
  const inTable = (from, to) => unique([...(api.split(from)[1]?.split(to)[0] || '').matchAll(/^\| `([\w-]+)` \|.*\n(?!\| ---)/gm)].map((m) => m[1])); // first cells, without the header row
  const compare = (what, documented, inCode) => {
    for (const v of inCode) { note('collaboration values'); if (!documented.includes(v)) bad('docs/api.md', `${what} ${v} is in the code but not documented`); }
    for (const v of documented) if (!inCode.includes(v)) bad('docs/api.md', `${what} ${v} is documented but not in the code`);
  };
  const reach = read('server/core/reach.mjs');
  compare('reach key', inTable('**`reach`**', '**`nameSource`**'), unique([...reach.matchAll(/\bkey: '([\w-]+)'/g)].map((m) => m[1])));
  const kinds = api.match(/`kind` is ((?:`\w+`(?:, | or )?)+)\. `lastSeen`/)?.[1] || '';
  compare('app kind', [...kinds.matchAll(/`(\w+)`/g)].map((m) => m[1]), unique([...reach.matchAll(/\bkind: '(\w+)'/g)].map((m) => m[1])));
  {
    const links = read('server/core/session-links.mjs');
    const list = (name) => [...(links.match(new RegExp(`\\b${name} = (?:new Set\\()?\\[([^\\]]*)\\]`))?.[1] || '').matchAll(/'([\w-]+)'/g)].map((m) => m[1]);
    const sendKinds = [...(api.match(/`kind` is ((?:`[\w-]+`(?:, | or )?)+); only an assign makes a `request`/)?.[1] || '').matchAll(/`([\w-]+)`/g)].map((m) => m[1]);
    compare('delivery kind', ['request', ...sendKinds], list('KINDS'));
    compare('delivery state', inTable('**Kinds and states**', 'An assignment is `open` or `released`'), list('DELIVERY_STATES'));
  }
}
// The views and their keys, and the run tabs.
{
  const nav = [...read('ui/views/nav.js').matchAll(/label: '(\w+)'/g)].map((m) => m[1]);
  nav.forEach((label, i) => { note('ui labels'); if (!docText['README.md'].includes(`| **${label}** | \`${i + 1}\` |`)) bad('README.md', `view ${label} should have key ${i + 1}`); });
  const tabs = [...read('ui/views/runs.js').match(/const TABS = \[(.*)\];/)[1].matchAll(/\['\w+', '([^']+)'/g)].map((m) => m[1]);
  for (const t of tabs) { note('ui labels'); if (!docText['docs/running-flows.md'].includes(`| **${t}** |`)) bad('docs/running-flows.md', `run tab ${t} is not listed`); }
  const uiCode = [...walk('ui/views'), ...walk('ui/lib'), 'ui/app.js'].map(read).join('\n');
  for (const label of ['Fresh session', 'Existing session', 'Launch details', 'Reissue enrollment', 'Latest reply', 'Pass on', 'Add an item', 'Run again on current code', 'Open review', 'Reviewed revision', 'Live workspace', 'Running tests', 'Fold whitespace', 'Expand all', 'Swap roles', 'Start a run', 'Send to a session', 'Ask the hub', 'New shared worktree', 'Worktree per role', 'Existing folder', 'Waiting for partner', 'Needs you', 'This review was edited elsewhere', 'Use theirs', 'Keep mine', 'Forget', 'Waive']) {
    note('ui labels');
    if (!uiCode.includes(label)) bad('docs', `UI label "${label}" is not in the UI`);
  }
}

// ------------------------------------------------------------------ diagrams
{
  const assets = fs.readdirSync(path.join(ROOT, 'docs/assets')).filter((f) => f.endsWith('.svg'));
  const allText = Object.values(docText).join('\n');
  for (const f of assets) {
    note('diagrams');
    const svg = read(`docs/assets/${f}`);
    if (!/<title id="title">[^<]+<\/title>/.test(svg)) bad(`docs/assets/${f}`, 'no title');
    if (!svg.includes('prefers-color-scheme:dark')) bad(`docs/assets/${f}`, 'no dark palette');
    if (!allText.includes(`assets/${f}`)) bad(`docs/assets/${f}`, 'not used by any doc');
    if (/<script|href="http/.test(svg)) bad(`docs/assets/${f}`, 'must stay self-contained');
    const open = (svg.match(/<(?!\/|\?|!)[^>]*[^/]>/g) || []).length; const close = (svg.match(/<\/[^>]+>/g) || []).length;
    if (open !== close) bad(`docs/assets/${f}`, `unbalanced tags (${open} open, ${close} close)`);
  }
}

// ------------------------------------------------------------------ the HTML version
{
  note('html');
  const html = read('README.html');
  if (html !== page(read('README.md'))) bad('README.html', 'out of date: run node docs/tools/build-readme-html.mjs');
  for (const m of html.matchAll(/(?:href|src)="([^"#][^"]*)"/g)) {
    if (/^https?:/.test(m[1])) continue;
    note('html');
    if (!exists(m[1].split('#')[0])) bad('README.html', `broken reference ${m[1]}`);
  }
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const m of html.matchAll(/href="#([^"]+)"/g)) { note('html'); if (!ids.has(m[1])) bad('README.html', `no element for #${m[1]}`); }
}

// ------------------------------------------------------------------ writing: length and wording
{
  const LIMIT = { 'README.md': 200 };
  const history = /\b(previously|used to|no longer exists?|was added|were added|has been (?:added|replaced|removed)|in the past|back then|historically|legacy reasons?|PR #\d+|milestone one|as of 20\d\d|recently|nowadays)\b/i;
  for (const doc of DOCS) {
    const limit = LIMIT[doc] || 320;
    for (const raw of split(docText[doc]).prose.split('\n')) {
      const line = raw.trim();
      note('lines checked');
      if (!line || line.startsWith('|') || line.startsWith('#') || line.startsWith('![') || / · \[/.test(line)) continue;
      const text = line.replace(/\]\([^)]*\)/g, ']').replace(/`[^`]*`/g, 'x');
      if (text.length > limit) bad(doc, `${text.length} characters on one line (limit ${limit}): ${line.slice(0, 70)}…`);
    }
    for (const line of docText[doc].split('\n')) if (history.test(line)) bad(doc, `reads as history: ${line.trim().slice(0, 90)}`);
    if (/com\.cristian/.test(docText[doc])) bad(doc, 'names a personal service');
  }
}

// ------------------------------------------------------------------ tables: every row has the header's columns (a stray | breaks GitHub's rendering)
for (const doc of DOCS) {
  const lines = split(docText[doc]).prose.split('\n');
  let columns = 0;
  lines.forEach((line, i) => {
    if (!line.startsWith('|')) { columns = 0; return; }
    const n = line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).length;
    if (!columns) columns = n;
    note('table rows');
    if (n !== columns) bad(doc, `table row has ${n} columns, its header ${columns}: ${line.slice(0, 80)}`);
    if (columns && i > 0 && lines[i - 1].startsWith('|') === false && !/^\|[\s:|-]+\|$/.test(lines[i + 1] || '')) bad(doc, `table has no separator row: ${line.slice(0, 80)}`);
  });
}

const summary = Object.entries(counts).sort().map(([k, v]) => `${v} ${k}`).join(', ');
if (problems.length) {
  process.stdout.write(`${problems.length} problem(s):\n${problems.map((p) => `  ${p}`).join('\n')}\n\nChecked: ${summary}\n`);
  process.exit(1);
}
process.stdout.write(`docs match the code. Checked: ${summary}\n`);
