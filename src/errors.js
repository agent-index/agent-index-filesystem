/**
 * Typed errors for the AIFS MCP server.
 * Each error maps to a machine-readable code returned in tool responses.
 */

export class AifsError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AifsError';
    this.code = code;
    this.details = details;
  }

  toResponse() {
    return {
      error: this.code,
      message: this.message,
      ...this.details,
    };
  }
}

export class FileNotFoundError extends AifsError {
  constructor(path) {
    super('FILE_NOT_FOUND', `No file exists at path: ${path}`, { path });
  }
}

export class PathNotFoundError extends AifsError {
  constructor(path) {
    super('PATH_NOT_FOUND', `No directory exists at path: ${path}`, { path });
  }
}

export class AccessDeniedError extends AifsError {
  constructor(path, action = 'access', detail = null) {
    let message = `Permission denied to ${action}: ${path}`;
    if (detail) {
      message += `. ${detail}`;
    }
    super('ACCESS_DENIED', message, { path });
  }
}

export class NotAuthenticatedError extends AifsError {
  constructor(reason = 'no_credential') {
    // needs_auth is a top-level flag on the response so callers can branch
    // on a single boolean instead of pattern-matching the `error` string.
    super('NOT_AUTHENTICATED', `Not authenticated: ${reason}`, { reason, needs_auth: true });
  }
}

export class WriteConflictError extends AifsError {
  constructor(path) {
    super('WRITE_CONFLICT', `Write conflict at path: ${path}. Retry with a fresh read.`, { path });
  }
}

export class NotEmptyError extends AifsError {
  constructor(path) {
    super('NOT_EMPTY', `Cannot delete non-empty directory: ${path}`, { path });
  }
}

export class AuthFailedError extends AifsError {
  constructor(message = 'Authentication failed', details = {}) {
    super('AUTH_FAILED', message, details);
  }
}

export class BackendError extends AifsError {
  /**
   * @param details (2.4.0) merged into the response after originalMessage, so a
   *   `reason` (rate limit, quota, file limit) reaches the caller.
   */
  constructor(message, originalError, details = {}) {
    super('BACKEND_ERROR', message, {
      originalMessage: originalError?.message,
      ...(details || {}),
    });
  }
}

// ─── v2.0 errors (access control + revision-aware writes + search) ────

export class RevisionConflictError extends AifsError {
  /**
   * @param extra (2.4.0) merged into details after the three existing fields:
   *   stage ('before_write' | 'after_write' | 'verify'), reason, and the restore
   *   fields of the gdrive after-write check. extra.message, when given, replaces
   *   the default message and is not copied into details.
   */
  constructor(path, expectedRevision, actualRevision, extra = {}) {
    const { message, ...rest } = extra || {};
    super(
      'REVISION_CONFLICT',
      message || `Revision mismatch at path: ${path}. Re-read, re-apply changes, and retry.`,
      { path, expected_revision: expectedRevision, actual_revision: actualRevision, ...rest }
    );
  }
}

/** A create (file or folder) the backend refused for permission reasons (2.4.0, C2 #18). */
export class CreateDeniedError extends AccessDeniedError {
  constructor(folder, path) {
    super(path, 'create');
    this.message = `You don't have permission to create files in ${folder}.`;
    this.details = { path, folder, action: 'create' };
  }
}

/**
 * A create that ended with two (or more) same-named files in one folder
 * (2.4.0, E4). Our content was written: callers that don't know the code
 * treat it as "maybe landed", which is correct.
 */
export class DuplicateFileError extends AifsError {
  constructor({ path, folder, name, ours, others = [] } = {}) {
    const list = Array.isArray(others) ? others : [others];
    super(
      'DUPLICATE_FILE',
      `Another file named ${name} was created in ${folder} at the same moment as yours, so the folder now holds ${1 + list.length}. `
        + `Yours is ${ours}; the other${list.length > 1 ? 's are' : ' is'} ${list.join(', ')}. Read them and merge them into one.`,
      { path, folder, name, ours, others: list }
    );
  }
}

// ─── What a 403 means (2.4.0) ─────────────────────────────────────────

const RATE_LIMIT_403 = new Set([
  'rateLimitExceeded', 'userRateLimitExceeded', 'activityRateLimitExceeded', 'sharingRateLimitExceeded',
]);
const QUOTA_403 = new Set([
  'storageQuotaExceeded', 'teamDriveFileLimitExceeded', 'numChildrenInNonRootLimitExceeded',
  'dailyLimitExceeded', 'quotaLimitReached',
]);

/** The backend's reason for an error: Drive's errors[0].reason, else Graph's error.code. */
export function errorReason(err) {
  const str = (v) => (typeof v === 'string' && v ? v : undefined);
  return str(err?.errors?.[0]?.reason)
    ?? str(err?.response?.data?.error?.errors?.[0]?.reason)
    ?? str(err?.body?.error?.code)
    ?? str(err?.response?.data?.error?.code);
}

/**
 * The one place that decides what a 403 means (2.4.0):
 *   'rate_limit'  rate-limit reasons (retry once, then BACKEND_ERROR with reason)
 *   'quota'       quota and file-limit reasons (BACKEND_ERROR with reason)
 *   'permission'  every other reason, and no reason (a refusal: ACCESS_DENIED,
 *                 CreateDeniedError or backend_refused)
 */
export function classify403(err) {
  const reason = errorReason(err);
  if (reason && RATE_LIMIT_403.has(reason)) return 'rate_limit';
  if (reason && QUOTA_403.has(reason)) return 'quota';
  return 'permission';
}

/**
 * The executor's backstop for an error that is not an AifsError (2.4.0, C2 #18):
 * a raw backend error becomes the standard response.
 */
export function responseForUnknownError(err, attemptedPath) {
  const message = err?.message ?? String(err);
  const status = err?.status ?? err?.response?.status ?? (Number.isInteger(err?.code) ? err.code : undefined);
  const withPath = attemptedPath ? { path: attemptedPath } : {};
  if (status === 403) {
    if (classify403(err) === 'permission') {
      return { error: 'ACCESS_DENIED', message: `Permission denied: ${message}`, ...withPath };
    }
    return { error: 'BACKEND_ERROR', message, reason: errorReason(err) ?? null, ...withPath };
  }
  if (status === 401) {
    return { error: 'NOT_AUTHENTICATED', reason: 'expired', needs_auth: true, message };
  }
  return { error: 'BACKEND_ERROR', message, ...withPath };
}

export class InvalidSubjectError extends AifsError {
  constructor(subject, reason = 'unknown') {
    super(
      'INVALID_SUBJECT',
      `Subject is not a valid identity: ${subject} (${reason})`,
      { subject, reason }
    );
  }
}

export class InvalidRoleError extends AifsError {
  constructor(role, validRoles = ['reader', 'commenter', 'writer']) {
    super(
      'INVALID_ROLE',
      `Role "${role}" is not accepted. Valid roles: ${validRoles.join(', ')}`,
      { role, valid_roles: validRoles }
    );
  }
}

export class InvalidRecipientError extends AifsError {
  constructor(recipient, reason = 'unknown') {
    super(
      'INVALID_RECIPIENT',
      `Recipient is not a valid identity for ownership transfer: ${recipient} (${reason})`,
      { recipient, reason }
    );
  }
}

export class InvalidScopeError extends AifsError {
  constructor(scope, reason = 'unknown') {
    super(
      'INVALID_SCOPE',
      `Search scope is invalid: ${scope} (${reason})`,
      { scope, reason }
    );
  }
}

export class NotImplementedError extends AifsError {
  constructor(operation, backend = 'this backend') {
    super(
      'NOT_IMPLEMENTED',
      `Operation "${operation}" is not implemented for ${backend}`,
      { operation, backend }
    );
  }}

export class NotProvisionedError extends AifsError {
  constructor(message = 'Member space is not provisioned', details = {}) {
    // needs_provision is a top-level flag so callers can branch on one boolean
    // (mirrors NotAuthenticatedError's needs_auth). Raised when a member's
    // backing store does not yet exist (e.g. a OneDrive that has never been
    // signed into) — distinct from FILE_NOT_FOUND for a real missing file.
    super('NOT_PROVISIONED', message, { needs_provision: true, ...details });
  }
}
