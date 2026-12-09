// isSandboxedEnv precedence (library 2.4.0; technical design part A §2.4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSandboxedEnv } from './env.js';

test('isSandboxedEnv: AIFS_SANDBOXED wins both ways, then COWORK / COWORK_SESSION, CI, a /sessions/ cwd', () => {
  const plain = '/home/me/project';
  assert.equal(isSandboxedEnv({ AIFS_SANDBOXED: '1' }, plain), true);
  assert.equal(isSandboxedEnv({ AIFS_SANDBOXED: 'TRUE' }, plain), true);
  assert.equal(isSandboxedEnv({ AIFS_SANDBOXED: '0', COWORK: '1' }, '/sessions/x'), false);
  assert.equal(isSandboxedEnv({ AIFS_SANDBOXED: 'false', COWORK_SESSION: 'abc', CI: 'true' }, plain), false);
  assert.equal(isSandboxedEnv({ COWORK: '1' }, plain), true);
  assert.equal(isSandboxedEnv({ COWORK_SESSION: 'abc' }, plain), true);
  assert.equal(isSandboxedEnv({ CI: 'true' }, plain), true);
  assert.equal(isSandboxedEnv({ CI: '1' }, plain), true);
  assert.equal(isSandboxedEnv({ CI: 'false' }, plain), false);
  assert.equal(isSandboxedEnv({}, '/sessions/focused/mnt/x'), true);
  assert.equal(isSandboxedEnv({}, plain), false);
  assert.equal(isSandboxedEnv({}, 'C:\\Users\\me\\project'), false);
});
