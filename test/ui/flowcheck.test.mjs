import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFlow, NEW_FLOW_TEMPLATE } from '../../ui/lib/flowcheck.js';

test('the editor checks number param bounds the way the hub does', () => {
  const withRounds = (maxRounds) => ({ ...NEW_FLOW_TEMPLATE, params: { ...NEW_FLOW_TEMPLATE.params, maxRounds: { type: 'number', label: 'Max rounds', default: 3, ...maxRounds } } });
  assert.deepEqual(checkFlow(withRounds({ min: 1, max: 12 })).errors, []);
  assert.match(checkFlow(withRounds({ min: 1, default: 0 })).errors.join('\n'), /params.maxRounds: the default 0 is outside min\/max/);
  assert.match(checkFlow(withRounds({ max: 2 })).errors.join('\n'), /the default 3 is outside/);
  assert.match(checkFlow(withRounds({ min: 5, max: 2, default: 3 })).errors.join('\n'), /params.maxRounds: min must not exceed max/);
  assert.match(checkFlow(withRounds({ min: 'one' })).errors.join('\n'), /params.maxRounds.min: must be a number/);
});
