// Launch choices and reasoning effort (docs/api.md: Launch choices, Launch fields) and transcript roles
// (docs/api.md: TranscriptEntry): per-model Codex levels from its cache, modes that are no effort, Claude aliases,
// historical models; Codex instructions and client wrappers kept apart from replies and typed prompts.
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { normalizeLaunch, providers } from '../../server/transport/launch.mjs';
import { modelCatalog } from '../../server/transport/models.mjs';
import { lineEntries, readTranscript } from '../../server/transport/transcript.mjs';

function home(t, { cache = null, config = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.codex'));
  fs.mkdirSync(path.join(dir, 'work'));
  if (cache) fs.writeFileSync(path.join(dir, '.codex', 'models_cache.json'), JSON.stringify(cache));
  if (config) fs.writeFileSync(path.join(dir, '.codex', 'config.toml'), config);
  return dir;
}
const levels = (l) => l.map((effort) => ({ effort, description: `${effort} reasoning` }));
const CACHE = {
  fetched_at: '2026-12-01T00:00:00Z', client_version: '0.177.1',
  models: [
    { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3 Astra', visibility: 'list', priority: 1, default_reasoning_level: 'low', supported_reasoning_levels: levels(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) },
    { slug: 'gpt-5.5', visibility: 'list', priority: 2, default_reasoning_level: 'medium', supported_reasoning_levels: levels(['low', 'medium', 'high', 'xhigh']) },
    { slug: 'gpt-helper', visibility: 'hide', supported_reasoning_levels: levels(['low', 'max']) },
  ],
};
function script(t, dir, name, body) {
  const f = path.join(dir, name);
  fs.writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return f;
}

test('Codex effort follows the levels its cache lists per model; ultra and persistent are modes, never efforts', (t) => {
  const h = home(t, { cache: CACHE });
  const cwd = path.join(h, 'work');
  const launch = (model, effort) => normalizeLaunch('worker', { agent: 'codex', cwd, model, effort }, { home: h }).effort;
  assert.equal(launch('gpt-6.3-astra', 'max'), 'max', 'a capable model takes max');
  assert.equal(launch('gpt-helper', 'max'), 'max', 'an explicit ID of a hidden entry is still described');
  assert.throws(() => launch('gpt-5.5', 'max'), /effort must be one of low, medium, high, xhigh for gpt-5\.5/);
  for (const mode of ['ultra', 'persistent']) assert.throws(() => launch('gpt-6.3-astra', mode), new RegExp(`${mode} is a Codex mode of gpt-6\\.3-astra, not a reasoning effort`));
  // A custom ID the cache does not describe keeps the common levels; no level is inferred for it.
  assert.equal(launch('my-proxy-model', 'xhigh'), 'xhigh');
  assert.throws(() => launch('my-proxy-model', 'max'), /effort must be one of low, medium, high, xhigh$/);
  // Without a model, the configured default model decides; Claude takes its levels for any model.
  const conf = home(t, { cache: CACHE, config: 'model = "gpt-6.3-astra"\n' });
  assert.equal(normalizeLaunch('worker', { agent: 'codex', cwd, effort: 'max' }, { home: conf }).effort, 'max');
  assert.throws(() => normalizeLaunch('worker', { agent: 'codex', cwd, effort: 'max' }, { home: h }), /effort must be one of low, medium, high, xhigh$/);
  assert.equal(normalizeLaunch('worker', { agent: 'claude', cwd, model: 'haiku', effort: 'max' }, { home: h }).effort, 'max');
  assert.deepEqual(providers({ home: h }).find((p) => p.id === 'codex-cli').effortLevels, ['low', 'medium', 'high', 'xhigh'], 'the provider keeps the fallback');
});

test('model catalog: per-model levels, Claude aliases with haiku, historical models only of the right client, a stale cache said plainly', async (t) => {
  const h = home(t, { cache: CACHE, config: 'model = "gpt-5.5"\nmodel_reasoning_effort = "high"\n' });
  const claudeBin = script(t, h, 'claude', `printf '%s\\n' "  --model <model>  Provide an alias for the latest model (e.g. 'fable', 'opus' or 'sonnet')" "  --verbose"`);
  const codexBin = script(t, h, 'codex', 'echo "codex-cli 0.178.0"');
  const seen = { claude: [{ id: 'claude-opus-5-5', lastSeen: 1765000000000 }, { id: 'grok-4.7-high-fast', lastSeen: 1765000000001 }, 'test'], codex: [{ id: 'gpt-5.1-old', lastSeen: 5 }, { id: 'gpt-helper', lastSeen: 6 }] };
  const cat = await modelCatalog({ home: h, claudeBin, codexBin, seen });
  assert.deepEqual(cat.claude.choices.map((c) => [c.id, c.source]), [['fable', 'alias'], ['opus', 'alias'], ['sonnet', 'alias'], ['haiku', 'alias'], ['claude-opus-5-5', 'seen']]);
  assert.match(cat.claude.choices.find((c) => c.id === 'haiku').description, /documents/);
  assert.equal(cat.claude.choices.at(-1).lastSeen, 1765000000000);
  const astra = cat.codex.choices.find((c) => c.id === 'gpt-6.3-astra');
  assert.deepEqual([astra.efforts, astra.modes, astra.defaultEffort], [['low', 'medium', 'high', 'xhigh', 'max'], ['ultra', 'persistent'], 'low']);
  assert.deepEqual(cat.codex.choices.find((c) => c.id === 'gpt-5.5').efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(cat.codex.choices.map((c) => [c.id, c.source]), [['gpt-6.3-astra', 'local-cache'], ['gpt-5.5', 'local-cache'], ['gpt-5.1-old', 'seen']], 'a hidden helper never becomes a choice');
  assert.deepEqual(cat.codex.configuredEffort, { effort: 'high', source: '~/.codex/config.toml' });
  assert.deepEqual(cat.codex.cache, { fetchedAt: '2026-12-01T00:00:00Z', clientVersion: '0.177.1', installedVersion: '0.178.0', stale: true });
  assert.match(cat.codex.note, /written by Codex 0\.177\.1\); Codex 0\.178\.0 is installed now/);
  // Without the CLI no alias is offered: nothing claims a model the machine cannot start.
  const bare = await modelCatalog({ home: h, seen });
  assert.deepEqual(bare.claude.choices.map((c) => c.id), ['claude-opus-5-5']);
});

const codexLine = (role, text, extra = {}) => ({ type: 'response_item', timestamp: '2026-12-16T00:00:00Z', payload: { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }], ...extra } });
const one = (agent, d) => { const [e] = lineEntries(agent, d); return e && [e.role, e.kind, e.label || null, e.phase || null]; };

test('transcript: Codex instructions and client wrappers are labelled context; replies keep their phase; a typed prompt stays a prompt', () => {
  assert.deepEqual(one('codex', codexLine('developer', 'You are Codex.')), ['developer', 'context', 'Developer instructions', null]);
  assert.deepEqual(one('codex', codexLine('system', 'rules')), ['system', 'context', 'System instructions', null]);
  assert.deepEqual(one('codex', codexLine('user', '<environment_context>\n  <cwd>/w</cwd>\n</environment_context>')), ['user', 'context', 'Environment context', null]);
  assert.deepEqual(one('codex', codexLine('user', '<skills_instructions>a</skills_instructions>\n<permissions instructions>b</permissions instructions>')), ['user', 'context', 'Skills', null]);
  assert.deepEqual(one('codex', codexLine('user', '# AGENTS.md instructions for /w\n\n<INSTRUCTIONS>x</INSTRUCTIONS>')), ['user', 'context', 'AGENTS.md instructions', null]);
  for (const typed of ['fix the bug', '<b>bold</b> is broken', 'see <x>y</x>', '<a>never closed', '<a>typed</a>', '<task>fix it</task>', '<system-reminder>context</system-reminder><p>typed</p>']) assert.deepEqual(one('codex', codexLine('user', typed)), ['user', 'text', null, null], typed);
  assert.deepEqual(one('codex', codexLine('assistant', 'looking', { phase: 'commentary' })), ['assistant', 'text', null, 'commentary']);
  assert.deepEqual(one('codex', codexLine('assistant', 'done', { phase: 'final_answer' })), ['assistant', 'text', null, 'final_answer']);
  assert.deepEqual(one('codex', { type: 'event_msg', payload: { type: 'user_message', message: '<environment_context>x</environment_context>' } }), ['user', 'context', 'Environment context', null]);
  const browser = '<in-app-browser-context source="ambient-ui-state">url</in-app-browser-context>';
  assert.deepEqual(one('codex', codexLine('user', browser)), ['user', 'context', 'In-app browser', null]);
  assert.equal(one('codex', codexLine('user', browser + '\nmy question'))[1], 'text');
  // Claude: injected meta lines and hook wrappers are context; text before a tool call is progress.
  assert.deepEqual(one('claude', { type: 'user', isMeta: true, message: { content: 'Caveat: local command output' } }), ['user', 'context', 'Claude Code context', null]);
  assert.deepEqual(one('claude', { type: 'user', message: { content: '<task-notification><summary>Stop hook feedback</summary></task-notification>' } }), ['user', 'context', 'Agent notification', null]);
  assert.deepEqual(one('claude', { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'checking' }] } }), ['assistant', 'text', null, 'commentary']);
  assert.deepEqual(one('claude', { type: 'user', message: { content: 'typed' } }), ['user', 'text', null, null]);
  assert.deepEqual(one('claude', { type: 'user', message: { content: '<command-name>/review</command-name>\n<command-message>review</command-message>\n<command-args></command-args>' } }), ['user', 'text', null, null], 'a slash command is typed');
});

test('transcript: wrapper detection stays linear on adversarial text', () => {
  const t0 = Date.now();
  for (const n of [5000, 50000]) {
    assert.equal(one('codex', codexLine('user', `<system-reminder>${'</system-reminder><system-reminder>'.repeat(n)}</system-reminder> tail`))[1], 'text');
    assert.equal(one('codex', codexLine('user', `<system-reminder>${'y'.repeat(n * 100)}</system-reminder>`))[1], 'context');
  }
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
});

test('transcript drawer: a prompt the hub recorded sending is labelled; twins of context collapse', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-roles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rollout.jsonl');
  const env = '<environment_context>x</environment_context>';
  fs.writeFileSync(file, [codexLine('user', env), { type: 'event_msg', payload: { type: 'user_message', message: env } }, codexLine('user', 'typed'), codexLine('user', 'HUB TEXT')].map((d) => JSON.stringify(d)).join('\n') + '\n');
  const r = readTranscript({ agent: 'codex', transcriptPath: file }, { provenance: (text) => (text === 'HUB TEXT' ? 'Queued delivery' : null) });
  assert.deepEqual(r.entries.map((e) => [e.kind, e.text, e.from || null, e.label || null]), [['context', env, null, 'Environment context'], ['text', 'typed', null, null], ['text', 'HUB TEXT', 'hub', 'Queued delivery']]);
});
