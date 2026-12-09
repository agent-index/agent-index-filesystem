// Refresh-failure classification (library 2.4.0; technical design part A §2.5).
// The gdrive cases moved here from gdrive.test.js with the function.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyRefreshError, refreshNeedsAuth, classifyTokenResponse } from './refresh-errors.js';

const errWith = (props) => Object.assign(new Error(props.message || 'boom'), props);

test('invalid_grant and revoked -> expired', () => {
  assert.equal(classifyRefreshError(errWith({ message: 'invalid_grant', response: { status: 400, data: { error: 'invalid_grant' } } })), 'expired');
  assert.equal(classifyRefreshError(errWith({ message: 'Token has been expired or revoked.' })), 'expired');
});

test('DNS, timeouts, resets, undici connect errors -> network_error, never expired', () => {
  for (const e of [
    errWith({ message: 'getaddrinfo ENOTFOUND oauth2.googleapis.com', code: 'ENOTFOUND' }),
    errWith({ message: 'request failed', cause: { code: 'ETIMEDOUT' } }),
    errWith({ message: 'connect ECONNREFUSED', code: 'ECONNREFUSED' }),
    errWith({ message: 'socket hang up' }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } }),
  ]) {
    assert.equal(classifyRefreshError(e), 'network_error', e.message);
  }
});

test('TLS, certificate and proxy failures -> tls_or_proxy_error', () => {
  for (const e of [
    errWith({ message: 'self-signed certificate in certificate chain', code: 'SELF_SIGNED_CERT_IN_CHAIN' }),
    errWith({ message: 'unable to get local issuer certificate', code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }),
    errWith({ message: 'Proxy Authentication Required', response: { status: 407 } }),
    Object.assign(new TypeError('fetch failed'), { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } }),
  ]) {
    assert.equal(classifyRefreshError(e), 'tls_or_proxy_error', e.message);
  }
});

test('A2: a 5xx or 429 from the sign-in server -> network_error', () => {
  assert.equal(classifyRefreshError(errWith({ message: 'Internal Server Error', response: { status: 500 } })), 'network_error');
  assert.equal(classifyRefreshError(errWith({ message: 'Service Unavailable', response: { status: 503 } })), 'network_error');
  assert.equal(classifyRefreshError(errWith({ message: 'Too Many Requests', status: 429 })), 'network_error');
});

test('local write refusals -> credential_write_failed; a pre-set refresh_reason wins; anything else -> refresh_failed', () => {
  for (const code of ['EACCES', 'EPERM', 'EROFS']) {
    assert.equal(classifyRefreshError(errWith({ message: `${code}: open lock`, code })), 'credential_write_failed');
  }
  assert.equal(classifyRefreshError(errWith({ message: 'x', refresh_reason: 'credential_write_failed' })), 'credential_write_failed');
  // A socket refusal (firewall / sandbox policy) is a network problem, not local storage.
  assert.equal(classifyRefreshError(errWith({ message: 'connect EACCES 142.250.0.1:443', code: 'EACCES', syscall: 'connect' })), 'network_error');
  assert.equal(classifyRefreshError(errWith({ message: 'fetch failed', cause: { code: 'EACCES', syscall: 'connect', address: '142.250.0.1', port: 443 } })), 'network_error');
  assert.equal(classifyRefreshError(errWith({ message: 'open lock', code: 'EACCES', syscall: 'open', path: '/x/.lock' })), 'credential_write_failed');
  assert.equal(classifyRefreshError(new Error('clock skew weirdness')), 'refresh_failed');
  assert.equal(classifyRefreshError(errWith({ message: 'unauthorized_client', response: { status: 400 } })), 'refresh_failed');
  assert.equal(classifyRefreshError(null), 'refresh_failed');
});

test('classifyTokenResponse: invalid_grant, invalid_client, 407, 5xx, 429', () => {
  assert.equal(classifyTokenResponse({ status: 400, body: { error: 'invalid_grant' } }), 'expired');
  assert.equal(classifyTokenResponse({ status: 400, body: { error: 'invalid_client' } }), 'refresh_failed');
  assert.equal(classifyTokenResponse({ status: 407, body: {} }), 'tls_or_proxy_error');
  assert.equal(classifyTokenResponse({ status: 502, body: {} }), 'network_error');
  assert.equal(classifyTokenResponse({ status: 429 }), 'network_error');
  assert.equal(classifyTokenResponse({ status: 401, body: { error: 'unauthorized_client' } }), 'refresh_failed');
});

test('refreshNeedsAuth: only expired and refresh_failed', () => {
  assert.equal(refreshNeedsAuth('expired'), true);
  assert.equal(refreshNeedsAuth('refresh_failed'), true);
  for (const r of ['network_error', 'tls_or_proxy_error', 'credential_write_failed', 'credential_lock_busy']) assert.equal(refreshNeedsAuth(r), false);
});
