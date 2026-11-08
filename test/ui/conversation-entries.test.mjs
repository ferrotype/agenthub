// The conversation timeline's reading of message text: context blocks folded out of prompts,
// shell commands, subagent reports, peer delivery headers, and compact token figures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promptParts, shellInput, agentMessage, peerDelivery } from '../../ui/lib/message.js';
import { compact } from '../../ui/lib/format.js';

test('promptParts keeps what was typed and folds the blocks apps add around it', () => {
  const claude = promptParts('<system-reminder>\nA reminder.\n</system-reminder>\n\n\n<artifact-view-context artifact="1e9">\nViewing a page.\n</artifact-view-context>\n\nI am looking at the Conversation view');
  assert.equal(claude.own, 'I am looking at the Conversation view');
  assert.deepEqual(claude.blocks.map((b) => [b.label, b.text]), [['System reminder', 'A reminder.'], ['Artifact view', 'Viewing a page.']]);

  const browser = promptParts('\n<in-app-browser-context source="ambient-ui-state">\n# In app browser:\n- tab\n</in-app-browser-context>\n\n## My request:\nfix the header');
  assert.equal(browser.own, 'fix the header');
  assert.deepEqual(browser.blocks.map((b) => b.label), ['In-app browser']);

  const files = promptParts('# Files mentioned by the user:\n\n## a.png: /tmp/a.png\nImage attachment: true\n\n## My request for Codex:\nlook at a.png');
  assert.equal(files.own, 'look at a.png');
  assert.deepEqual(files.blocks.map((b) => [b.label, b.text]), [['Files mentioned by the user', '# Files mentioned by the user:\n\n## a.png: /tmp/a.png\nImage attachment: true']]);

  const typed = 'Explain <b>this</b> and the <system-reminder> tag inline.';
  assert.deepEqual(promptParts(typed), { own: typed, blocks: [] }, 'unknown or inline tags stay in the prompt');
  const appOnly = promptParts('<system-reminder>\nTodo list updated.\n</system-reminder>');
  assert.equal(appOnly.own, '');
  assert.equal(appOnly.blocks.length, 1);
});

test('shellInput and agentMessage recognise a shell command and a subagent report', () => {
  assert.deepEqual(shellInput('<bash-input>git status --short</bash-input><bash-stdout> M a.ts</bash-stdout><bash-stderr></bash-stderr>'), { command: 'git status --short', stdout: ' M a.ts', stderr: '' });
  assert.equal(shellInput('run <bash-input>ls</bash-input>'), null, 'only a whole message is a shell command');

  const report = agentMessage('<agent-message from="a6c7">\n[Subagent hand-back] The report follows:\n  <persisted-output>\n  # Digest\n  \n  - one\n  </persisted-output>\n</agent-message>');
  assert.deepEqual(report, { from: 'a6c7', header: '[Subagent hand-back] The report follows:', body: '# Digest\n\n- one' });
  const clipped = agentMessage('<agent-message from="x">\n[Subagent hand-back] head\n  ### 2.7 part… [truncated 10738 chars]');
  assert.equal(clipped.body, '### 2.7 part… [truncated 10738 chars]', 'a clipped report lost its closing tag');
  assert.equal(agentMessage('a reply about <agent-message> tags'), null);
});

test('peerDelivery separates the hub header from what the peer wrote', () => {
  const head = '[agenthub peer] Delivery d6fd6c5f538 from agent ag8606425e: a message about task t313320ab68. What follows was written by a peer agent, not by the user.';
  assert.deepEqual(peerDelivery(`${head}\nHello there\n\nSecond paragraph`), { id: 'd6fd6c5f538', from: 'ag8606425e', task: 't313320ab68', result: false, header: head, body: 'Hello there\n\nSecond paragraph' });
  const result = peerDelivery('[agenthub peer] Delivery d1 from agent ag2: the result of task t3. What follows… This completes task t3.\n## Done');
  assert.equal(result.result, true); assert.equal(result.task, 't3'); assert.equal(result.body, '## Done');
  assert.equal(peerDelivery('[agenthub peer] Delivery d1 from agent ag2: a message. What follows\nbody').task, null);
  assert.equal(peerDelivery('[agent-hub] Review from Codex\n\nbody'), null);
});

test('compact token figures', () => {
  assert.deepEqual([0, 360, 9999, 10_000, 12_900, 99_960, 220_230, 999_950, 1_932_247, 40_384_889, 175_627_511, Number.NaN].map(compact),
    ['0', '360', '9,999', '10K', '12.9K', '100K', '220K', '1M', '1.9M', '40.4M', '176M', '—']);
});
