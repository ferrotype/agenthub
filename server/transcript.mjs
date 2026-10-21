/**
 * Best-effort transcript readers for both agents' on-disk session logs.
 * Hooks only carry the user prompt and the final assistant message per turn; the transcript
 * has everything in between (intermediate text, tool calls, results).
 *
 *  Claude Code: ~/.claude/projects/<slug>/<session_id>.jsonl   (one JSON object per line,
 *               `type: "user" | "assistant"`, Anthropic message content blocks)
 *  Codex:       ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl    (`type: "response_item" |
 *               "event_msg" | "session_meta"`, payload per type) — explicitly not a stable format.
 */
import fs from 'node:fs';

const MAX_TEXT = 4000;
const clip = (s, n = MAX_TEXT) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}… [${s.length - n} more chars]` : s);

function readLines(file, maxBytes = 8 * 1024 * 1024) {
  const stat = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  try {
    const start = Math.max(0, stat.size - maxBytes);
    const buf = Buffer.alloc(stat.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    const lines = text.split('\n');
    if (start > 0) lines.shift(); // drop a partial first line
    return lines.filter((l) => l.trim());
  } finally { fs.closeSync(fd); }
}

function claudeEntries(lines) {
  const out = [];
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    if (d.type !== 'user' && d.type !== 'assistant') continue;
    if (d.isSidechain) continue;
    const msg = d.message || {};
    const content = Array.isArray(msg.content) ? msg.content : (typeof msg.content === 'string' ? [{ type: 'text', text: msg.content }] : []);
    for (const block of content) {
      if (block.type === 'text' && block.text?.trim()) {
        out.push({ ts: d.timestamp, role: d.type, kind: 'text', text: clip(block.text) });
      } else if (block.type === 'tool_use') {
        out.push({ ts: d.timestamp, role: 'assistant', kind: 'tool_use', tool: block.name, text: clip(JSON.stringify(block.input), 1200) });
      } else if (block.type === 'tool_result') {
        const t = Array.isArray(block.content) ? block.content.map((c) => c.text || '').join('\n') : String(block.content ?? '');
        out.push({ ts: d.timestamp, role: 'tool', kind: 'tool_result', text: clip(t, 1200), isError: !!block.is_error });
      } else if (block.type === 'thinking' && block.thinking?.trim()) {
        out.push({ ts: d.timestamp, role: 'assistant', kind: 'thinking', text: clip(block.thinking, 800) });
      }
    }
  }
  return out;
}

function codexEntries(lines) {
  const out = [];
  for (const line of lines) {
    let d; try { d = JSON.parse(line); } catch { continue; }
    const p = d.payload || {};
    if (d.type === 'session_meta') {
      out.push({ ts: d.timestamp, role: 'system', kind: 'meta', text: `session ${p.id || p.session_id} cwd=${p.cwd} source=${p.source || p.originator || ''}` });
    } else if (d.type === 'response_item') {
      if (p.type === 'message') {
        const text = (p.content || []).map((c) => c.text || c.input_text || c.output_text || '').join('\n');
        if (text.trim()) out.push({ ts: d.timestamp, role: p.role === 'user' ? 'user' : 'assistant', kind: 'text', text: clip(text) });
      } else if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
        out.push({ ts: d.timestamp, role: 'assistant', kind: 'tool_use', tool: p.name || p.type, text: clip(typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments ?? p.action ?? {}), 1200) });
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const o = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
        out.push({ ts: d.timestamp, role: 'tool', kind: 'tool_result', text: clip(o, 1200) });
      } else if (p.type === 'reasoning') {
        const s = (p.summary || []).map((x) => x.text || '').join('\n');
        if (s.trim()) out.push({ ts: d.timestamp, role: 'assistant', kind: 'thinking', text: clip(s, 800) });
      }
    } else if (d.type === 'event_msg') {
      if (p.type === 'user_message' && p.message) out.push({ ts: d.timestamp, role: 'user', kind: 'text', text: clip(p.message) });
      else if (p.type === 'agent_message' && p.message) out.push({ ts: d.timestamp, role: 'assistant', kind: 'text', text: clip(p.message) });
      else if (p.type === 'task_complete') out.push({ ts: d.timestamp, role: 'system', kind: 'event', text: `turn complete${p.last_agent_message ? `: ${clip(p.last_agent_message, 600)}` : ''}` });
      else if (p.type === 'turn_aborted') out.push({ ts: d.timestamp, role: 'system', kind: 'event', text: 'turn aborted' });
    }
  }
  // Codex writes the same message both as response_item and event_msg; drop adjacent duplicates.
  return out.filter((e, i) => !(i > 0 && out[i - 1].role === e.role && out[i - 1].kind === e.kind && out[i - 1].text === e.text));
}

export function readTranscript(session, { limit = 300 } = {}) {
  const file = session.transcriptPath;
  if (!file || !fs.existsSync(file)) return { entries: [], error: 'transcript not found' };
  try {
    const lines = readLines(file);
    const entries = session.agent === 'claude' ? claudeEntries(lines) : codexEntries(lines);
    return { entries: entries.slice(-limit), total: entries.length, file };
  } catch (err) {
    return { entries: [], error: err.message };
  }
}
