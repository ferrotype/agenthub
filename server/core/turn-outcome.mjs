/**
 * Why a flow role's turn ended without a verified MCP connection, from that turn's own evidence (docs/api.md:
 * Holding the first instruction). A zero exit or a reply is no enrollment: only a verified probe is.
 */
import { turnToolCalls } from '../transport/transcript.mjs';
import { launchToolCalls } from '../transport/launch.mjs';

const ENROLLMENT_TOOLS = /agenthub_(session_connect|session_probe|agent_enroll)\b/;
const PERMISSION = /permission|haven.t granted|not granted|denied|approv|rejected|not allowed|blocked by/i;
const FAILURE = /\berror\b|failed|unavailable|not connected|timed out|cancell?ed|ECONNREFUSED|"isError"\s*:\s*true/i;
const NO_APPROVAL = /approval is unavailable|approval unavailable|non-?interactive|exec mode/i;
const toolName = (t) => /agenthub_\w+/.exec(String(t || ''))?.[0] || 'an AgentHub tool';

/** A call that did not succeed: refused, flagged as an error, or (Codex transcripts carry no flag) an error text. */
const unsuccessful = (c) => c.denied || c.isError === true || (c.isError == null && c.answered && (FAILURE.test(c.result || '') || PERMISSION.test(c.result || '')));
const refused = (c) => c.denied || (unsuccessful(c) && PERMISSION.test(c.result || ''));

/**
 * The provider failed the turn; an AgentHub tool call was refused (a permission rule, or an approval the session
 * could not get); the call failed (connection or server error); calls returned but no probe was verified; or no
 * AgentHub tool was called at all (the MCP server is missing or unavailable to that client, or the agent ignored it).
 * Evidence: the session's transcript since its turn started and, for a launched CLI, its JSON output (`logFile`).
 * Details name tools and fixed reasons only: never a tool's result, a token or a handle.
 * → { kind: 'turn-failed' | 'permission-denied' | 'tool-error' | 'unverified' | 'not-enrolled', detail }
 */
export function connectOutcome(s, { calls = null, logFile = null } = {}) {
  const failed = s.lastFailure && s.lastFailure.turn === (s.turns || 0) ? s.lastFailure : null;
  if (failed) return { kind: 'turn-failed', detail: `the provider ended the turn with an error (${String(failed.error || 'error').slice(0, 80)})` };
  calls ??= [
    ...(s.transcriptPath ? turnToolCalls(s.agent, s.transcriptPath, s.turnStartedAt ? s.turnStartedAt - 1000 : 0, ENROLLMENT_TOOLS).map((c) => ({ ...c, isError: s.agent === 'codex' && !c.isError ? null : c.isError })) : []),
    ...(logFile ? launchToolCalls(logFile, ENROLLMENT_TOOLS) : []),
  ];
  const facts = s.lastTurnFacts || {};
  const denied = calls.find(refused);
  if (denied || (facts.permission && (calls.some((c) => !c.answered) || !calls.length)) || facts.unfinishedTools?.some((t) => /agenthub_/.test(t))) {
    const why = !denied ? 'an AgentHub tool call needed an approval it did not get' : NO_APPROVAL.test(denied.result || '') ? `${toolName(denied.tool)} needed an interactive approval this session cannot ask for` : `${toolName(denied.tool)} was refused by a permission rule or the user`;
    return { kind: 'permission-denied', detail: `${why}. Allow the AgentHub MCP tools for this client (agenthub mcp install, or its permission settings), then retry the step` };
  }
  const failedCall = calls.find(unsuccessful);
  if (failedCall) return { kind: 'tool-error', detail: `${toolName(failedCall.tool)} returned an error (the AgentHub MCP server failed or was unreachable)` };
  if (calls.length) {
    const used = [...new Set(calls.map((c) => toolName(c.tool)))];
    return { kind: 'unverified', detail: `it called ${used.join(', ')}${used.includes('agenthub_session_probe') ? '' : ' but never agenthub_session_probe'}, and no probe of its connection was verified` };
  }
  return { kind: 'not-enrolled', detail: 'it called no AgentHub tool: the AgentHub MCP server is missing or unavailable to that client, or the agent did not use it' };
}

/** The alert title's reason for a connect outcome kind. */
export const connectReason = (kind) => ({ 'permission-denied': 'permission denied', 'turn-failed': 'its turn failed', 'tool-error': 'AgentHub tool failed', unverified: 'probe not verified' })[kind] || 'not enrolled';
