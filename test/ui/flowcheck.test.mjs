import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFlow, checkFlowText, jsonSpans, problemPath, spanOf, NEW_FLOW_TEMPLATE } from '../../ui/lib/flowcheck.js';

test('the editor checks number param bounds the way the hub does', () => {
  const withRounds = (maxRounds) => ({ ...NEW_FLOW_TEMPLATE, params: { ...NEW_FLOW_TEMPLATE.params, maxRounds: { type: 'number', label: 'Max rounds', default: 3, ...maxRounds } } });
  assert.deepEqual(checkFlow(withRounds({ min: 1, max: 12 })).errors, []);
  assert.match(checkFlow(withRounds({ min: 1, default: 0 })).errors.join('\n'), /params.maxRounds: the default 0 is outside min\/max/);
  assert.match(checkFlow(withRounds({ max: 2 })).errors.join('\n'), /the default 3 is outside/);
  assert.match(checkFlow(withRounds({ min: 5, max: 2, default: 3 })).errors.join('\n'), /params.maxRounds: min must not exceed max/);
  assert.match(checkFlow(withRounds({ min: 'one' })).errors.join('\n'), /params.maxRounds.min: must be a number/);
});

test('every problem the editor reports can be found in the text', () => {
  const flow = structuredClone(NEW_FLOW_TEMPLATE);
  delete flow.name;
  flow.steps[1].route.verdict[0].to = 'nowhere';
  flow.steps[1].route['bySpeaker'] = { 'no"body': 'work' };
  flow.steps[2].role = 'ghost';
  flow.params.maxRounds.min = 'one';
  const text = JSON.stringify(flow, null, 2);
  const { errors, warnings, at } = checkFlowText(text);
  assert.equal(at, null);
  const spans = jsonSpans(text);
  const picked = (message) => { const sp = spanOf(text, spans, problemPath(message)); return sp && text.slice(sp.start, sp.end); };
  const find = (re) => [...errors, ...warnings].find((m) => re.test(m));
  assert.equal(picked(find(/goes to unknown step "nowhere"/)), '"to": "nowhere"');
  assert.equal(picked(find(/role "ghost"/)), '{\n      "id": "done",', 'a step: its opening brace and its id');
  assert.equal(picked(find(/params\.maxRounds\.min/)), '"min": "one"');
  assert.match(picked(find(/"no"body" is not a role/)), /^"bySpeaker": \{$/, 'a key the message cannot quote exactly: the nearest value that exists');
  assert.equal(picked(find(/^name: /)), '{\n  "id": "my-flow",', 'a missing member: the top of the flow');
  assert.equal(problemPath('steps[2] ("check").route.verdict[0].to: goes to unknown step "x".').join('/'), 'steps/2/route/verdict/0/to');
  assert.equal(problemPath('checks.tests.type should be "shell", "llm", "regex", "git-clean" or "schema".').join('/'), 'checks/tests/type');
  assert.deepEqual(problemPath('No step has "terminal": true, so runs only end when you stop them.'), ['steps']);
  assert.deepEqual(problemPath('“review-only” is a built-in flow id. Save under another id.'), ['id']);
  assert.equal(problemPath('The flow must be a JSON object.'), null);
  // every value has a span that is exactly its JSON text
  const prompt = spans.get(['steps', 1, 'prompt'].join('\u0001'));
  assert.equal(JSON.parse(text.slice(prompt.start, prompt.end)), flow.steps[1].prompt);
  assert.deepEqual(JSON.parse(text.slice(spans.get('roles').start, spans.get('roles').end)), flow.roles);
});

test('text that is not JSON says where it breaks, whatever the engine reports', () => {
  const cases = [
    ['{"a": [,1]}', 7],
    ['{"a": 1,}', 8],
    ['{a: 1}', 1],
    ['{"a": "x\ny"}', 8],
    ['{"a": 1} x', 9],
    ['{"a": 01}', 7],
    ['[1, 2', 5],
    ['{"a": "\\q"}', 8],
    ['', 0],
  ];
  for (const [text, at] of cases) {
    const r = checkFlowText(text);
    assert.equal(r.flow, null);
    assert.equal(r.at, at, JSON.stringify(text));
    assert.match(r.errors[0], new RegExp(`^Not valid JSON \\(line 1, column ${at + 1}\\): \\S`), JSON.stringify(text));
  }
  const two = checkFlowText('{\n  "id": "x",\n  roles: {}\n}');
  assert.match(two.errors[0], /^Not valid JSON \(line 3, column 3\): /);
  assert.equal(two.errors[0].includes('position'), false, 'the place is said once');
  for (const ok of ['{"a": [1, -2.5e3, true, null, "q\\n\\"x\\"\\u00e9"], "o": {}, "e": []}', ' [ ] ', '"s"', '-0.5', 'null']) assert.equal(checkFlowText(ok).at, null, ok);
});
