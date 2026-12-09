// stripDebugFields (library 2.4.0; technical design part E §3.1, moved from the adapters' exec.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stripDebugFields, DEBUG_FIELDS } from './exec-util.js';

const sample = () => ({
  success: true, debug: { x: 1 }, raw_response: 'r', _trace: [1], _timing: 5,
  results: [{ path: '/a', _timing: 2, error: { code: 'X', debug: 'd' } }],
});

test('stripDebugFields strips debug fields recursively', () => {
  assert.deepEqual(stripDebugFields(sample()), { success: true, results: [{ path: '/a', error: { code: 'X' } }] });
  assert.equal(stripDebugFields('text'), 'text');
  assert.equal(stripDebugFields(null), null);
  assert.deepEqual(stripDebugFields([{ debug: 1, a: 2 }]), [{ a: 2 }]);
  assert.deepEqual([...DEBUG_FIELDS].sort(), ['_timing', '_trace', 'debug', 'raw_response']);
});

test('stripDebugFields with { verbose: true } keeps everything', () => {
  const v = sample();
  assert.equal(stripDebugFields(v, { verbose: true }), v);
  assert.deepEqual(stripDebugFields(v, { verbose: false }), stripDebugFields(v));
});
