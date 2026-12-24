// Advisory, read-only configuration audit. This deliberately does not resolve a
// runtime's managed policy, workspace trust, hooks, saved approvals or CLI flags.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';

/** What a worker needs, and a conversation that another one asks for work: neither has anybody at its window to approve a call. */
export const DELEGATION_TOOLS = Object.freeze([
  'agenthub_session_connect', 'agenthub_instruction_read', 'agenthub_agent_enroll',
  'agenthub_agent_spawn', 'agenthub_agent_cancel', 'agenthub_agent_peers', 'agenthub_agent_send',
  'agenthub_agent_receive', 'agenthub_agent_complete', 'agenthub_agent_acknowledge',
  'agenthub_agent_status',
  'agenthub_session_find', 'agenthub_session_assign', 'agenthub_session_send', 'agenthub_session_release',
  'agenthub_board_post', 'agenthub_board_list', 'agenthub_board_get', 'agenthub_board_retract', 'agenthub_board_claim', 'agenthub_board_rate',
]);
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const strings = x => Array.isArray(x) && x.every(v => typeof v === 'string');
const own = (x, key) => Object.hasOwn(x, key);
const LIMIT = 2 * 1024 * 1024;

function readSource(file, kind, parser) {
  const source = { path: file, kind, state: 'missing' };
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > LIMIT) return { source: { ...source, state: 'unknown', reason: 'Not a regular configuration file, or larger than the 2 MiB audit limit.' } };
    const data = parser(fs.readFileSync(file, 'utf8'));
    if (!object(data)) throw new Error('not an object');
    return { source: { ...source, state: 'read' }, data };
  } catch (error) {
    if (error.code === 'ENOENT') return { source };
    // Parser errors can quote credentials or other configuration contents.
    return { source: { ...source, state: 'unknown', reason: 'The configuration could not be read or parsed; inspect it locally.' } };
  }
}

/** Candidate project files, from the nearest repository marker through cwd.
 * Without a marker only cwd is inspected. Runtime trust/worktree resolution is
 * intentionally not inferred from filesystem presence. */
function projectDirectories(cwd) {
  const dirs = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, '.git'))) return dirs.reverse();
    if (path.dirname(dir) === dir) return [cwd];
  }
}

function merge(a, b) {
  const out = Object.create(null);
  for (const [key, value] of Object.entries(a)) out[key] = value;
  for (const [key, value] of Object.entries(b)) out[key] = object(value) && object(out[key]) ? merge(out[key], value) : value;
  return out;
}

function finish(result) {
  if (result.assessment === 'not-applicable') return result;
  result.assessment = result.tools.some(t => t.permission === 'unknown') || result.sources.some(s => s.state === 'unknown')
    ? 'unknown' : result.tools.every(t => t.permission === 'grant') ? 'grants-configured' : 'needs-attention';
  return result;
}
function unknownTools(result, reason) {
  result.tools = DELEGATION_TOOLS.map(name => ({ name, permission: 'unknown', source: null, reason, nextAction: 'Resolve the reported configuration ambiguity, then rerun this audit. Check effective policy in the runtime itself.' }));
  return finish(result);
}

function codexAudit(result, env, userHome, dirs) {
  const userFile = path.join(path.resolve(env.CODEX_HOME || path.join(userHome, '.codex')), 'config.toml');
  const candidates = [{ file: userFile, kind: 'user' }, ...dirs.map(dir => ({ file: path.join(dir, '.codex', 'config.toml'), kind: 'candidate-project' }))];
  let combined = Object.create(null);
  const origin = new Map();
  const seen = new Set();
  for (const { file, kind } of candidates) {
    if (seen.has(file)) continue; seen.add(file);
    const read = readSource(file, kind, text => parseToml(text, { integersAsBigInt: 'asNeeded', unsafeKeyBehaviour: 'throw' }));
    result.sources.push(read.source);
    if (!read.data) continue;
    if (read.data.profile != null) return unknownTools(result, 'A selected Codex profile is present; this audit does not resolve profile selection.');
    if (read.data.mcp_servers !== undefined && !object(read.data.mcp_servers)) return unknownTools(result, 'mcp_servers is not a table.');
    const server = read.data.mcp_servers?.agenthub;
    if (server !== undefined && !object(server)) return unknownTools(result, 'The AgentHub MCP server configuration is not a table.');
    if (!server) continue;
    combined = merge(combined, server);
    for (const key of ['enabled', 'enabled_tools', 'disabled_tools', 'default_tools_approval_mode', 'omit_tools_from']) if (own(server, key)) origin.set(key, file);
    if (object(server.tools)) for (const [name, settings] of Object.entries(server.tools)) if (object(settings) && own(settings, 'approval_mode')) origin.set(`tool:${name}`, file);
  }
  result.limitations.push('Codex project candidates are combined from repository marker to cwd; workspace trust, profiles, managed requirements, saved approvals and invocation overrides are not resolved.');
  result.limitations.push('Codex exec normally defaults to never asking, but an applicable auto-review policy may authorize calls without these explicit grants. Missing grants do not prove execution is blocked.');
  if (result.sources.some(s => s.state === 'unknown')) return unknownTools(result, 'At least one candidate configuration file could not be read or parsed.');
  const validMode = value => value === undefined || ['approve', 'prompt', 'auto', 'writes'].includes(value);
  if ((combined.enabled !== undefined && typeof combined.enabled !== 'boolean') ||
      (combined.enabled_tools !== undefined && !strings(combined.enabled_tools)) ||
      (combined.disabled_tools !== undefined && !strings(combined.disabled_tools)) ||
      !validMode(combined.default_tools_approval_mode) ||
      (combined.tools !== undefined && !object(combined.tools)) ||
      (combined.omit_tools_from !== undefined && (!strings(combined.omit_tools_from) || combined.omit_tools_from.length))) {
    return unknownTools(result, 'A relevant Codex permission or tool-exposure setting has an unsupported value.');
  }
  result.tools = DELEGATION_TOOLS.map(name => {
    let permission, reason, source;
    const settings = combined.tools?.[name];
    const mode = settings?.approval_mode ?? combined.default_tools_approval_mode;
    if (combined.enabled === false) { permission = 'deny'; source = origin.get('enabled'); reason = 'The server is disabled in the inspected configuration.'; }
    else if (combined.disabled_tools?.includes(name)) { permission = 'deny'; source = origin.get('disabled_tools'); reason = 'The tool appears in disabled_tools.'; }
    else if (combined.enabled_tools && !combined.enabled_tools.includes(name)) { permission = 'deny'; source = origin.get('enabled_tools'); reason = 'The tool is excluded by enabled_tools.'; }
    else if ((settings !== undefined && (!object(settings) || ['enabled', 'disabled', 'deny'].some(key => own(settings, key)))) || !validMode(mode)) { permission = 'unknown'; reason = 'This tool has an unsupported configuration value.'; }
    else {
      source = settings?.approval_mode !== undefined ? origin.get(`tool:${name}`) : origin.get('default_tools_approval_mode');
      permission = mode === 'approve' ? 'grant' : mode === 'prompt' ? 'ask' : mode === undefined ? 'missing' : 'unknown';
      reason = mode === 'approve' ? 'An explicit approve grant is configured.' : mode === 'prompt' ? 'An explicit prompt is configured.' : mode === undefined ? 'No explicit approval grant was found.' : 'auto/writes depends on tool metadata and effective runtime policy; it is not an unconditional grant.';
    }
    const nextAction = permission === 'grant' ? 'Verify effective runtime policy for the intended worker invocation.' : permission === 'deny' || permission === 'ask'
      ? `Review the restriction in ${source || userFile}; only change it if unattended access to ${name} is intended.`
      : `If unattended access is intended, explicitly configure [mcp_servers.agenthub.tools.${name}] approval_mode = "approve" in ${userFile}; first check project and managed restrictions.`;
    return { name, permission, source: source || null, reason, nextAction };
  });
  return finish(result);
}

/** Match only literal characters and *, with O(pattern.length * text.length)
 * work and O(text.length) memory. Configuration globs must not become a
 * backtracking regular expression that can stall the CLI. */
function matchesGlob(pattern, text) {
  let previous = new Uint8Array(text.length + 1); previous[0] = 1;
  for (const ch of pattern) {
    const next = new Uint8Array(text.length + 1);
    if (ch === '*') next[0] = previous[0];
    for (let i = 1; i <= text.length; i += 1) {
      next[i] = ch === '*' ? previous[i] || next[i - 1] : previous[i - 1] && ch === text[i - 1];
    }
    previous = next;
  }
  return previous[text.length] === 1;
}

function ruleMatch(rule, tool, kind) {
  if (rule.length > 1024) return rule.includes('agenthub') || rule.includes('*') ? 'unknown' : 'no';
  const paren = rule.indexOf('(');
  const name = paren < 0 ? rule : rule.slice(0, paren);
  if (name === 'mcp__agenthub') return paren < 0 ? 'yes' : 'unknown';
  if (!/^[A-Za-z0-9_.*-]+$/.test(name)) return name.includes('agenthub') || name.includes('*') ? 'unknown' : 'no';
  if (kind === 'allow' && name.includes('*') && !name.startsWith('mcp__agenthub__')) return 'no'; // unanchored allow globs do not grant tools
  if (!matchesGlob(name, tool)) return 'no';
  return paren < 0 ? 'yes' : 'unknown'; // argument restrictions are not unconditional grants
}

function claudeAudit(result, env, userHome, dirs) {
  const userFile = path.join(path.resolve(env.CLAUDE_CONFIG_DIR || path.join(userHome, '.claude')), 'settings.json');
  const candidates = [{ file: userFile, kind: 'user' }, ...dirs.flatMap(dir => [
    { file: path.join(dir, '.claude', 'settings.json'), kind: 'candidate-project' },
    { file: path.join(dir, '.claude', 'settings.local.json'), kind: 'candidate-local' },
  ])];
  const rules = { allow: [], ask: [], deny: [] }, seen = new Set();
  for (const { file, kind } of candidates) {
    if (seen.has(file)) continue; seen.add(file);
    const read = readSource(file, kind, JSON.parse); result.sources.push(read.source);
    if (!read.data) continue;
    const permissions = read.data.permissions;
    if (permissions === undefined) continue;
    if (!object(permissions)) return unknownTools(result, 'A permissions value is not an object.');
    for (const key of Object.keys(rules)) {
      if (permissions[key] !== undefined && !strings(permissions[key])) return unknownTools(result, `permissions.${key} is not a list of strings.`);
      for (const rule of permissions[key] || []) rules[key].push({ rule, source: file });
    }
  }
  result.limitations.push('Claude candidate rules are combined with deny before ask before allow. Managed/remote settings, workspace trust, main-worktree local settings, permission modes, hooks, mods and CLI flags are not resolved.');
  result.limitations.push('Explicit grants are configuration evidence only. Classifier or other runtime approval mechanisms can authorize calls without these grants.');
  if (result.sources.some(s => s.state === 'unknown')) return unknownTools(result, 'At least one candidate settings file could not be read or parsed.');
  result.tools = DELEGATION_TOOLS.map(name => {
    const fullName = `mcp__agenthub__${name}`;
    let permission = 'missing', source = null, reason = 'No unconditional allow rule was found in the inspected files.';
    for (const key of ['deny', 'ask', 'allow']) {
      const matches = rules[key].map(entry => ({ ...entry, match: ruleMatch(entry.rule, fullName, key) }));
      const certain = matches.find(entry => entry.match === 'yes');
      const uncertain = matches.find(entry => entry.match === 'unknown');
      if (certain) { permission = key === 'allow' ? 'grant' : key; source = certain.source; reason = `A matching ${key} rule is configured.`; break; }
      if (uncertain) { permission = 'unknown'; source = uncertain.source; reason = 'A relevant rule has argument constraints or syntax this audit cannot evaluate.'; break; }
    }
    const nextAction = permission === 'grant' ? 'Verify effective runtime policy for the intended worker invocation.' : permission === 'deny' || permission === 'ask'
      ? `Review the matching ${permission} rule in ${source}; only change it if unattended access to ${fullName} is intended.`
      : permission === 'unknown' ? `Inspect the relevant rule in ${source} and check it in Claude's /permissions view.`
        : `If unattended access is intended, add ${fullName} to permissions.allow in ${userFile}; first check project and managed restrictions.`;
    return { name, permission, source, reason, nextAction };
  });
  return finish(result);
}

export function auditHeadlessGrants({ client, cwd = process.cwd(), userHome = os.homedir(), env = process.env } = {}) {
  const result = { client, cwd: path.resolve(cwd), assessment: 'unknown', scope: 'session collaboration and delegation tool grants in inspected configuration files', effectivePolicyVerified: false, inferenceRun: false, readOnly: true, sources: [], tools: [], limitations: ['This is a static grant audit, not proof that the runtime will execute a tool. No configuration or permissions are changed.'] };
  if (client === 'claude-desktop') return { ...result, assessment: 'not-applicable', reason: 'Claude desktop is not a headless worker runtime; audit codex or claude-code instead.' };
  if (!['codex', 'claude-code'].includes(client)) return unknownTools(result, 'Unsupported headless runtime.');
  try {
    if (!fs.statSync(result.cwd).isDirectory()) throw new Error('not a directory');
    // --cwd may enter a repository through a symlink. Traverse the actual
    // ancestors so an alias cannot hide a restrictive repository config.
    result.cwd = fs.realpathSync(result.cwd);
  }
  catch { return unknownTools(result, 'The requested working directory is unavailable.'); }
  const dirs = projectDirectories(result.cwd);
  return client === 'codex' ? codexAudit(result, env, userHome, dirs) : claudeAudit(result, env, userHome, dirs);
}

/** Exit status applies only to this explicit static audit, never runtime authorization. */
export function headlessAuditExitCode(audit) {
  return audit.assessment === 'grants-configured' ? 0 : audit.assessment === 'needs-attention' ? 1 : 2;
}
