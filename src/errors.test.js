// Error additions (library 2.4.0; technical design part E §2.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AccessDeniedError, BackendError, RevisionConflictError, CreateDeniedError, DuplicateFileError,
  classify403, responseForUnknownError,
} from './errors.js';

const drive403 = (reason) => Object.assign(new Error(`drive says ${reason ?? 'no'}`), { code: 403, errors: reason ? [{ reason }] : [] });
const driveNested403 = (reason) => Object.assign(new Error('nested'), { response: { status: 403, data: { error: { code: 403, errors: [{ reason }] } } } });
const graph403 = (code) => Object.assign(new Error(`graph says ${code}`), { status: 403, body: { error: { code } } });

test('classify403: Drive reasons', () => {
  for (const r of ['insufficientFilePermissions', 'insufficientPermissions', 'forbidden', 'accessDenied', 'appNotAuthorizedToFile']) {
    assert.equal(classify403(drive403(r)), 'permission', r);
  }
  for (const r of ['rateLimitExceeded', 'userRateLimitExceeded', 'activityRateLimitExceeded', 'sharingRateLimitExceeded']) {
    assert.equal(classify403(drive403(r)), 'rate_limit', r);
  }
  for (const r of ['storageQuotaExceeded', 'teamDriveFileLimitExceeded', 'numChildrenInNonRootLimitExceeded', 'dailyLimitExceeded']) {
    assert.equal(classify403(drive403(r)), 'quota', r);
  }
  // policy and permanent refusals stay refusals (the default is 'permission')
  for (const r of ['cannotModifyInheritedTeamDrivePermission', 'teamDriveDomainUsersOnlyRestriction',
    'cannotShareTeamDriveTopFolderWithAnyoneOrDomains', 'publishOutNotPermitted', 'domainPolicy']) {
    assert.equal(classify403(drive403(r)), 'permission', r);
  }
  assert.equal(classify403(driveNested403('userRateLimitExceeded')), 'rate_limit');
  assert.equal(classify403(drive403(null)), 'permission');
  assert.equal(classify403(new Error('plain')), 'permission');
});

test('classify403: Graph codes', () => {
  assert.equal(classify403(graph403('accessDenied')), 'permission');
  assert.equal(classify403(graph403('notAllowed')), 'permission');
  assert.equal(classify403(graph403('quotaLimitReached')), 'quota');
  assert.equal(classify403(Object.assign(new Error('x'), { response: { status: 403, data: { error: { code: 'quotaLimitReached' } } } })), 'quota');
});

test('BackendError: a details argument reaches the response; two-argument calls unchanged', () => {
  assert.deepEqual(new BackendError('Google Drive refused the write: storageQuotaExceeded', new Error('orig'), { reason: 'storageQuotaExceeded' }).toResponse(), {
    error: 'BACKEND_ERROR', message: 'Google Drive refused the write: storageQuotaExceeded', originalMessage: 'orig', reason: 'storageQuotaExceeded',
  });
  assert.deepEqual(new BackendError('m', new Error('o')).toResponse(), { error: 'BACKEND_ERROR', message: 'm', originalMessage: 'o' });
});

test('RevisionConflictError: with and without extra', () => {
  assert.deepEqual(new RevisionConflictError('/a', 'r1', 'r2').toResponse(), {
    error: 'REVISION_CONFLICT', message: 'Revision mismatch at path: /a. Re-read, re-apply changes, and retry.',
    path: '/a', expected_revision: 'r1', actual_revision: 'r2',
  });
  const e = new RevisionConflictError('/a', 'r1', null, { stage: 'before_write', reason: 'file_missing', message: 'The file was deleted.' });
  assert.equal(e.message, 'The file was deleted.');
  assert.deepEqual(e.toResponse(), {
    error: 'REVISION_CONFLICT', message: 'The file was deleted.', path: '/a', expected_revision: 'r1', actual_revision: null,
    stage: 'before_write', reason: 'file_missing',
  });
  const r = new RevisionConflictError('/a', 'r1', 'r3', { stage: 'after_write', restored: true, our_write_current: false }).toResponse();
  assert.equal(r.restored, true);
  assert.equal(r.message, 'Revision mismatch at path: /a. Re-read, re-apply changes, and retry.');
});

test('CreateDeniedError and DuplicateFileError responses', () => {
  const c = new CreateDeniedError('/shared/x', '/shared/x/new.md');
  assert.ok(c instanceof AccessDeniedError);
  assert.deepEqual(c.toResponse(), {
    error: 'ACCESS_DENIED', message: 'You don\'t have permission to create files in /shared/x.',
    path: '/shared/x/new.md', folder: '/shared/x', action: 'create',
  });
  const d = new DuplicateFileError({ path: '/shared/a.md', folder: '/shared', name: 'a.md', ours: 'ID1', others: ['ID2'] });
  assert.deepEqual(d.toResponse(), {
    error: 'DUPLICATE_FILE',
    message: 'Another file named a.md was created in /shared at the same moment as yours, so the folder now holds 2. Yours is ID1; the other is ID2. Read them and merge them into one.',
    path: '/shared/a.md', folder: '/shared', name: 'a.md', ours: 'ID1', others: ['ID2'],
  });
  const d2 = new DuplicateFileError({ path: '/p', folder: '/', name: 'p', ours: 'A', others: ['B', 'C'] });
  assert.match(d2.message, /holds 3\. Yours is A; the others are B, C\./);
});

test('responseForUnknownError: gaxios 403 permission and rate limit, Graph 403, 401, plain Error', () => {
  assert.deepEqual(responseForUnknownError(drive403('insufficientFilePermissions'), '/shared/x'), {
    error: 'ACCESS_DENIED', message: 'Permission denied: drive says insufficientFilePermissions', path: '/shared/x',
  });
  assert.deepEqual(responseForUnknownError(drive403('rateLimitExceeded'), '/shared/x'), {
    error: 'BACKEND_ERROR', message: 'drive says rateLimitExceeded', reason: 'rateLimitExceeded', path: '/shared/x',
  });
  assert.equal(responseForUnknownError(graph403('accessDenied'), '/p').error, 'ACCESS_DENIED');
  assert.equal(responseForUnknownError(graph403('quotaLimitReached'), '/p').error, 'BACKEND_ERROR');
  assert.deepEqual(responseForUnknownError(Object.assign(new Error('unauthorized'), { response: { status: 401 } }), '/p'), {
    error: 'NOT_AUTHENTICATED', reason: 'expired', needs_auth: true, message: 'unauthorized',
  });
  assert.deepEqual(responseForUnknownError(new Error('ENOENT: no such file'), '/p'), { error: 'BACKEND_ERROR', message: 'ENOENT: no such file', path: '/p' });
  assert.deepEqual(responseForUnknownError(new Error('x')), { error: 'BACKEND_ERROR', message: 'x' });
});
