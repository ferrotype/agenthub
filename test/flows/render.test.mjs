// Prompt templates (docs/api.md: Flow): values, first-non-empty alternatives and conditionals, which may nest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from '../../server/flows/engine.mjs';

const FLOWS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'flows');
const builtin = (file) => JSON.parse(fs.readFileSync(path.join(FLOWS, file), 'utf8'));

test('render: values and first-non-empty alternatives', () => {
  assert.equal(render('{{a.b}} {{missing}}!', { a: { b: 'x' } }), 'x !');
  assert.equal(render('{{none|a}}', { a: 'y' }), 'y');
  assert.equal(render(null, {}), '');
  assert.equal(render(3, {}), '3');
});

test('render: conditionals in sequence stay independent', () => {
  assert.equal(render('{{#if a}}A{{/if}}-{{#if b}}B{{/if}}', { a: 1 }), 'A-');
  assert.equal(render('{{#if none|b}}B{{/if}}', { b: 1 }), 'B');
});

test('render: conditionals nest, at any depth', () => {
  const tpl = '[{{#if a}}a{{#if b}}b{{#if c}}c{{/if}}{{/if}}!{{/if}}]';
  assert.equal(render(tpl, { a: 1, b: 1, c: 1 }), '[abc!]');
  assert.equal(render(tpl, { a: 1, b: 1 }), '[ab!]');
  assert.equal(render(tpl, { a: 1 }), '[a!]');
  assert.equal(render(tpl, {}), '[]');
  assert.equal(render(tpl, { b: 1, c: 1 }), '[]', 'a false outer conditional hides what it holds, whatever the inner ones say');
  assert.equal(render('{{#if a}}{{#if b}}1{{/if}}{{#if c}}2{{/if}}{{/if}}', { a: 1, c: 1 }), '2', 'siblings inside a conditional');
});

test('render: template syntax inside a value is text, never evaluated', () => {
  const message = '{{#if secret}}leak{{/if}} {{secret}} {{/if}}';
  assert.equal(render('{{#if m}}<{{m}}>{{/if}}', { m: message, secret: 'nope' }), `<${message}>`);
});

test('render: an unbalanced conditional stays visible instead of swallowing the text after it', () => {
  assert.equal(render('{{#if a}}x', { a: 1 }), '{{#if a}}x');
  assert.equal(render('x{{/if}}y', {}), 'x{{/if}}y');
});

/** Every combination of what the built-in prompts branch on, with no other value that could hold template syntax. */
const contexts = () => [true, false].flatMap((snapshot) => [true, false].map((mcp) => ({
  snapshot: snapshot ? { id: 'sn1', summary: '1 changed file' } : { id: '' }, mcp: mcp ? 'mcp' : '',
  params: { task: 'T', design: 'D', context: 'C', maxRounds: 3, planRounds: 3, postToGithub: true }, message: 'M', checks: 'C', run: { id: 'r1', round: 1 },
  roles: Object.fromEntries(['implementer', 'reviewer', 'planner', 'architect', 'a', 'b'].map((r) => [r, { agent: 'codex', name: r, cwd: '/w', branch: 'b' }])),
  artifacts: { plan: 'P', review: 'R', design: 'D' }, blueprint: { plan: 'bp', review: 'br', design: 'bd' },
})));

test('every built-in prompt renders without template syntax left over', () => {
  for (const file of fs.readdirSync(FLOWS).filter((f) => f.endsWith('.json'))) {
    for (const step of builtin(file).steps.filter((s) => s.prompt)) {
      for (const ctx of contexts()) {
        assert.doesNotMatch(render(step.prompt, ctx), /\{\{/, `${file} step ${step.id}, snapshot ${!!ctx.snapshot.id}, mcp ${!!ctx.mcp}`);
      }
    }
  }
});

test('the code review prompts name the snapshot, and its tool only in an MCP run', () => {
  for (const file of ['implement-review.json', 'plan-implement-review.json']) {
    const { prompt } = builtin(file).steps.find((s) => s.id === 'review');
    const [both, snapshotOnly, mcpOnly, neither] = contexts().map((ctx) => render(prompt, ctx));
    assert.match(both, /review snapshot sn1/, file); assert.match(both, /agenthub_snapshot_get/, file);
    assert.match(snapshotOnly, /review snapshot sn1/, file); assert.doesNotMatch(snapshotOnly, /agenthub_snapshot_get/, file);
    for (const out of [mcpOnly, neither]) { assert.doesNotMatch(out, /review snapshot/, file); assert.doesNotMatch(out, /agenthub_snapshot_get/, file); }
  }
});
