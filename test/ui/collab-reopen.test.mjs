// How a closed conversation comes back, everywhere the UI gives advice about one: the Sessions list, its own page,
// the start-run and send dialogs, and a run that waits for it. The app it belongs to decides, never the provider: a
// Desktop conversation is reopened in its app and no terminal command is offered for it. A terminal one keeps its command.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { T, session, text } from './collab-env.mjs';

const { st } = await import('../../ui/lib/store.js');
const { renderSessions } = await import('../../ui/views/sessions.js');
const { renderConversations } = await import('../../ui/views/conversations.js');
const { openDialog, renderDialog } = await import('../../ui/views/dialogs.js');
const { renderRuns } = await import('../../ui/views/runs.js');

const COMMAND = /claude --resume|codex resume/;
const ended = { status: 'ended', endedAt: T, endReason: 'other' };
const sid = (n) => `0a1b2c3d-0000-4000-8000-00000000000${n}`;
const desktop = session(`claude:${sid(1)}`, 'Copy pass', ended);
const tried = session(`claude:${sid(2)}`, 'Cart plan', { ...ended, entrypoint: 'cli', desktop: { entrypoint: 'claude-desktop', hostSessionId: 'local_1' } });
const chatgpt = session(`codex:${sid(3)}`, 'Review thread', { ...ended, entrypoint: null, originator: 'Codex Desktop' });
const cli = session(`claude:${sid(4)}`, 'CLI chat', { ...ended, entrypoint: 'cli' });
const codexCli = session(`codex:${sid(5)}`, 'Codex TUI chat', ended);
const unknown = session(`claude:${sid(6)}`, 'Unknown chat', { ...ended, entrypoint: null });
const idle = session(`claude:${sid(7)}`, 'Open chat');
const DESKTOPS = [[desktop, 'Claude Desktop'], [tried, 'Claude Desktop'], [chatgpt, 'ChatGPT app']];
const TERMINALS = [[cli, `claude --resume ${sid(4)}`], [codexCli, `codex resume ${sid(5)}`]];

const flow = { id: 'pair', name: 'Pair', roles: { left: { label: 'Left' }, right: { label: 'Right' } }, params: {}, steps: [{ id: 'one', label: 'One', role: 'left', prompt: 'Go', next: 'two' }, { id: 'two', label: 'Two', role: 'right', terminal: true }] };
beforeEach(() => {
  Object.assign(st, { booted: true, sessions: [desktop, tried, chatgpt, cli, codexCli, unknown, idle], runs: [], flows: [flow], collaborations: [], details: {}, runDetails: {}, route: { view: 'sessions', id: null } });
  st.ui.dialog = null;
  st.ui.sessions.showEnded = true;
  st.ui.conv.lastSend = {};
});

const page = (s) => {
  st.route = { view: 'conversations', id: s.id };
  st.details = { [s.id]: { loading: false, data: { ...s, messages: [], outbox: [] } } };
  return text(renderConversations());
};

test('the Sessions list names the app a conversation belongs to, and an ended one says how it comes back', () => {
  const markup = String(renderSessions());
  assert.doesNotMatch(markup, COMMAND);
  for (const s of [desktop, tried]) {
    const row = markup.slice(markup.indexOf(`>${s.name}<`));
    assert.match(row, />Claude Desktop</, s.name);
  }
  assert.match(markup, /title="Belongs to Claude Desktop; last seen in a terminal"/);
  assert.match(markup, /title="Ended\. Reopen in Claude Desktop"/);
  assert.match(markup, /title="Ended\. Reopen in ChatGPT app"/);
  assert.match(markup, /title="Ended\. Resume in a terminal"/);
});

test('its own page: what a message sent now waits for, next to the button that sends it', () => {
  for (const [s, app] of DESKTOPS) {
    const said = page(s);
    assert.match(said, new RegExp(`Reopen in ${app}: Open "${s.name}" \\(0a1b2c3d\\) in the ${app} sidebar\\. .*opening alone may not wake it`), s.name);
    assert.doesNotMatch(said, COMMAND, s.name);
  }
  assert.match(page(tried), /app Claude Desktop last seen in a terminal/);
  for (const [s, command] of TERMINALS) {
    const said = page(s);
    assert.ok(said.includes(command), command);
    assert.doesNotMatch(said, /only if it ran in a terminal/);
  }
  assert.match(page(unknown), /Waiting for the original session: .*has not seen which one that is.*claude --resume \S+ only if it ran in a terminal/);
  // What was sent stays visible beside the reason it waits.
  st.ui.conv.lastSend[desktop.id] = { transport: 'outbox-next-prompt', ts: T };
  assert.match(page(desktop), /Message queued for its next prompt .*Reopen in Claude Desktop/);
  assert.match(page(idle), /Needs a turn: Send any message in "Open chat" in Claude Desktop/);
});

test('the start-run dialog: a role bound to a closed conversation says where to reopen that one', () => {
  const dialog = (s) => {
    openDialog({ type: 'start-run', title: 'Start a run', pristine: '', form: { flowId: 'pair', pickedFlow: true, mode: { left: 'existing', right: 'existing' }, bindings: { left: s.id, right: idle.id }, params: {}, launch: {}, workerNotes: {}, cwd: '/w/app', ws: { mode: 'folder' }, hold: true } });
    return text(renderDialog());
  };
  for (const [s, app] of DESKTOPS) {
    const said = dialog(s);
    assert.match(said, new RegExp(`Inactive — reopen this chat in ${app} to receive flow instructions`), s.name);
    assert.match(said, new RegExp(`its prompt is queued for the left until you reopen that session in ${app}\\.`));
    assert.match(said, new RegExp(`${s.name} \\(inactive, reopen it in ${app} · last active`));
    assert.doesNotMatch(said, COMMAND, s.name);
  }
  for (const [s, command] of TERMINALS) {
    const said = dialog(s);
    assert.match(said, /Inactive — resume this chat to receive flow instructions/);
    assert.match(said, /until you resume that session\./);
    assert.match(said, new RegExp(`Resume with ${command}`));
  }
  assert.match(dialog(unknown), /Inactive — reopen this chat where it ran .*Resume with claude --resume \S+ only if it ran in a terminal/);
});

test('the send dialog says when the picked conversation needs you before it can take a message', () => {
  const busy = session(`claude:${sid(8)}`, 'Asks permission', { status: 'working', attention: { type: 'permission_prompt', message: 'Allow it?' } });
  const muted = session(`claude:${sid(9)}`, 'Muted chat', { muted: true });
  const inFlow = session(`codex:${sid(0)}`, 'In a flow', {}, { run: { id: 'r4', role: 'left' } });
  st.sessions = [idle, busy, muted, inFlow];
  const hint = (s) => { openDialog({ type: 'send-to', title: 'Send', form: { q: '', target: s?.id || null, text: '' } }); return text(renderDialog()); };
  assert.match(hint(idle), /Needs a turn: Send any message in "Open chat" in Claude Desktop/);
  assert.match(hint(busy), /Waiting for your input: Answer it in the conversation/);
  assert.match(hint(muted), /Muted: Unmute it/);
  // Your own note is not held by a flow, so it must not say that it is.
  assert.match(hint(inFlow), /The hub delivers through the best path/);
  assert.doesNotMatch(hint(inFlow), /Busy in flow run/);
  assert.match(hint(null), /The hub delivers through the best path/);
});

test('a run that waits for a closed conversation says where to reopen it; the CLIs the hub launched it resumes itself', () => {
  const run = (s, launch = null) => {
    st.runs = [{ id: 'r1', flowId: 'pair', flow, status: 'running', step: 'one', bindings: { left: s.id, right: idle.id }, launch, expecting: { sessionId: s.id, stepId: 'one' }, params: {}, history: [], visits: { one: 1 }, createdAt: T, title: { text: 'Run', rev: 1, source: 'manual' } }];
    st.route = { view: 'runs', id: 'r1' };
    st.ui.runs.tab = 'roles';
    st.ui.runs.roleOpen = { 'r1:left': true };
    return text(renderRuns());
  };
  const launch = (provider, s) => ({ left: { provider, agent: s.agent, state: 'registered', sessionId: s.id, cwd: '/w/app', assisted: !/-cli$/.test(provider) } });
  for (const [s, app] of DESKTOPS) {
    const said = run(s);
    assert.match(said, new RegExp(`The run waits for Left, whose conversation is closed\\. Open "${s.name}" \\(0a1b2c3d\\) in the ${app} sidebar`), s.name);
    assert.match(said, /Reopen Open "/, 'the same in its launch details');
    assert.doesNotMatch(said, COMMAND, s.name);
  }
  assert.match(run(cli), new RegExp(`whose conversation is closed\\. .*How to resume.*Resume claude --resume ${sid(4)}`));
  // The hub reopens a CLI it launched, so nobody is asked to; its command stays in the details, also once the session is forgotten.
  const own = { ...cli, launch: { provider: 'claude-cli', runId: 'r1' } };
  st.sessions = [own, idle];
  assert.doesNotMatch(run(own, launch('claude-cli', own)), /The run waits for/);
  st.sessions = [idle];
  assert.match(run(own, launch('claude-cli', own)), new RegExp(`Resume claude --resume ${sid(4)}`));
  assert.doesNotMatch(run(desktop, launch('claude-desktop', desktop)), COMMAND, 'a forgotten Desktop role is not turned into a CLI one');
  assert.doesNotMatch(run(desktop), COMMAND, 'nor is one the hub knows nothing about');
});
