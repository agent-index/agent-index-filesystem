/**
 * Refresh-failure classification shared by both adapters (2.4.0, part A §2.5).
 * Moved here from gdrive's classifyRefreshError (bug 20260822-8d20ea22-143449-a1c4)
 * so OneDrive classifies the same way.
 *
 * Only a genuine rejection (invalid_grant / revoked) is 'expired'; a transport
 * failure must never read as an expired credential. A server error (5xx) or
 * throttling (429) from the sign-in server is 'network_error' (A2).
 *
 * Outcomes: expired | network_error | tls_or_proxy_error | credential_write_failed | refresh_failed.
 */

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'ESOCKETTIMEDOUT', 'ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'ECONNABORTED',
  'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT',
]);

// A local file-system refusal (for example taking the credential lock in a
// read-only credential folder) is a local storage problem, not a sign-in one (M3).
const LOCAL_WRITE_ERROR_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);
// Socket calls: an EACCES/EPERM from one of these is a network refusal (a firewall
// or sandbox policy), not a local storage problem.
const SOCKET_SYSCALLS = new Set(['connect', 'getaddrinfo', 'read', 'write', 'bind', 'listen', 'accept', 'send', 'recv']);

/** True when an error (or its cause) is a local file-system refusal, not a socket one. */
function isLocalWriteError(err) {
  for (const e of [err, err?.cause]) {
    if (!e || typeof e.code !== 'string' || !LOCAL_WRITE_ERROR_CODES.has(e.code)) continue;
    const sys = typeof e.syscall === 'string' ? e.syscall : '';
    if (sys && SOCKET_SYSCALLS.has(sys)) continue;
    if (!sys && (e.address || e.port)) continue;
    return true;
  }
  return false;
}

export function classifyRefreshError(err) {
  if (!err) return 'refresh_failed';
  if (err.refresh_reason) return err.refresh_reason;
  const codes = [err.code, err.cause?.code, err.errno, err.cause?.errno]
    .filter((c) => typeof c === 'string');
  const status = err.response?.status ?? err.status;
  const oauthErr = err.response?.data?.error;
  const msg = `${err.message || ''} ${err.cause?.message || ''}`;
  if (isLocalWriteError(err)) return 'credential_write_failed';
  if (oauthErr === 'invalid_grant' || /invalid_grant|revoked/i.test(msg)) return 'expired';
  if (status === 407 || codes.some((c) => /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(c))
      || /certificate|self[- ]signed|\btls\b|\bssl\b|proxy/i.test(msg)) {
    return 'tls_or_proxy_error';
  }
  if ((typeof status === 'number' && (status >= 500 || status === 429))
      || codes.some((c) => NETWORK_ERROR_CODES.has(c))
      || codes.some((c) => LOCAL_WRITE_ERROR_CODES.has(c))
      || /getaddrinfo|timed? ?out|network|socket hang up|fetch failed/i.test(msg)) {
    return 'network_error';
  }
  return 'refresh_failed';
}

/** Whether a classified reason means the member must sign in again. */
export function refreshNeedsAuth(reason) {
  return reason === 'expired' || reason === 'refresh_failed';
}

/** Classify a non-OK token-endpoint response (fetch-based adapters). */
export function classifyTokenResponse({ status, body } = {}) {
  if (body && body.error === 'invalid_grant') return 'expired';
  if (typeof status === 'number' && (status >= 500 || status === 429)) return 'network_error';
  if (status === 407) return 'tls_or_proxy_error';
  return 'refresh_failed';
}
