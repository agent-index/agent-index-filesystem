// Test fixture (not a test file): a fake adapter implementing the sign-in hooks
// (SPEC.md § "Backend Adapter Contract", part A §2.6.1), used in-process by
// sign-in.test.js and in the listener child started through listener-entry.mjs.
//
// Behaviour comes from {credentialStore}/fake-config.json:
//   style            'gdrive' (verifier in the record) | 'onedrive' (verifier and state in its own file)
//   exchangeDelayMs  delay inside exchangeCode (race tests)
//   exchangeFail     'retryable' -> AUTH_FAILED with retryable: true
//   identity         the email exchangeCode returns
//   pollMs           the listener's re-read interval
//   reentrantLock    withCredentialLock is an in-process re-entrant flag (gdrive style)
// Every hook call is appended to {credentialStore}/fake-events.jsonl with the pid,
// so the test can count calls made by either process.
import { readFileSync, writeFileSync, appendFileSync, unlinkSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { getGlobalDispatcher } from 'undici';
import { AuthFailedError } from '../errors.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function readFakeConfig(store) {
  try { return JSON.parse(readFileSync(join(store, 'fake-config.json'), 'utf-8')); } catch { return {}; }
}

export function readEvents(store) {
  try {
    return readFileSync(join(store, 'fake-events.jsonl'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
}

export class FakeSignInAdapter {
  constructor({ credentialStore, style } = {}) {
    this.store = credentialStore;
    this.style = style || readFakeConfig(credentialStore).style || 'gdrive';
    this.signInProvider = this.style === 'onedrive'
      ? { backend: 'onedrive', service: 'OneDrive', account: 'Microsoft' }
      : { backend: 'gdrive', service: 'Google Drive', account: 'Google' };
    // Deprecated contract methods: sign-in goes through the library now.
    this.startAuth = async () => { throw new Error('startAuth must not be called'); };
    this.completeAuth = async () => { throw new Error('completeAuth must not be called'); };
  }

  event(type, extra = {}) {
    try { appendFileSync(join(this.store, 'fake-events.jsonl'), `${JSON.stringify({ type, pid: process.pid, ...extra })}\n`); } catch { /* store may be unwritable in a test */ }
  }

  get secretsFile() { return join(this.store, 'fake-od-secrets.json'); }

  async createSignIn({ fresh, state }) {
    const code_verifier = randomBytes(32).toString('base64url');
    this.event('create', { fresh });
    const auth_url = `https://auth.example.test/authorize?client_id=x&state=${encodeURIComponent(state)}&code_challenge=c`;
    if (this.style === 'onedrive') {
      try { writeFileSync(this.secretsFile, JSON.stringify({ code_verifier, state, created: Date.now() })); } catch { /* unwritable store */ }
      return { auth_url, state };
    }
    return { auth_url, state, code_verifier };
  }

  async signInSecrets(record) {
    if (this.style === 'onedrive') {
      let s = null;
      try { s = JSON.parse(readFileSync(this.secretsFile, 'utf-8')); } catch { s = null; }
      return s && s.code_verifier && s.state === record?.state ? { state: s.state, code_verifier: s.code_verifier } : null;
    }
    return record?.state && record?.code_verifier ? { state: record.state, code_verifier: record.code_verifier } : null;
  }

  async exchangeCode({ code, code_verifier }) {
    const cfg = readFakeConfig(this.store);
    let dispatcher = null;
    try { dispatcher = getGlobalDispatcher()?.constructor?.name || null; } catch { dispatcher = null; }
    this.event('exchange', { code, code_verifier, dispatcher });
    if (cfg.exchangeDelayMs) await sleep(cfg.exchangeDelayMs);
    if (cfg.exchangeFail === 'retryable') {
      throw new AuthFailedError('The authorization code has expired or was already used.', { retryable: true });
    }
    return { user_identity: cfg.identity || 'member.three@example.com' };
  }

  async clearSignInSecrets() {
    this.event('clear');
    if (this.style === 'onedrive') { try { unlinkSync(this.secretsFile); } catch { /* none */ } }
  }

  // A non-re-entrant file lock, like OneDrive's: a nested call would wait and fail.
  // With reentrantLock in fake-config.json, an instance-flag lock like gdrive's
  // _withCredentialLock: a second call in the same process runs at once.
  async withCredentialLock(fn) {
    if (readFakeConfig(this.store).reentrantLock) {
      if (this._held) return fn();
      this._held = true;
      this.event('lock');
      try { return await fn(); } finally { this._held = false; }
    }
    const lockFile = join(this.store, 'fake-cred.lock');
    const until = Date.now() + (readFakeConfig(this.store).lockTimeoutMs ?? 10000);
    for (;;) {
      try { closeSync(openSync(lockFile, 'wx')); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (Date.now() > until) throw new Error('credential lock busy');
        await sleep(20);
      }
    }
    this.event('lock');
    try { return await fn(); } finally { try { unlinkSync(lockFile); } catch { /* gone */ } }
  }
}
