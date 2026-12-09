// Argument check (library 2.4.0; technical design part E §2.2, §5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkArgs, suggestArg, ARG_ALIASES } from './arg-check.js';

// A sample table: gdrive 2.12.0's (arg-warnings.mjs).
const TOOL_ARGS = Object.freeze({
  aifs_read: ['path', 'encoding'],
  aifs_write: ['path', 'content', 'content_file', 'content_stdin', 'encoding', 'if_revision'],
  aifs_list: ['path', 'recursive'],
  aifs_exists: ['path'],
  aifs_stat: ['path'],
  aifs_delete: ['path'],
  aifs_copy: ['source', 'destination'],
  aifs_auth_status: [],
  aifs_authenticate: ['action', 'auth_code', 'force'],
  aifs_share: ['path', 'subject', 'role', 'inherit'],
  aifs_unshare: ['path', 'subject'],
  aifs_get_permissions: ['path', 'include_inherited'],
  aifs_search: ['scope', 'name_contains', 'type', 'max_results'],
  aifs_transfer_ownership: ['path', 'new_owner'],
  aifs_write_batch: ['entries'],
  aifs_stat_batch: ['paths'],
});
const WRITE_BATCH_ENTRY_ARGS = Object.freeze(['path', 'content', 'content_file', 'encoding']);
const opts = (extra = {}) => ({ toolArgs: TOOL_ARGS, batchEntryArgs: WRITE_BATCH_ENTRY_ARGS, nextRelease: 'gdrive 2.14.0', ...extra });

test('clean calls for every tool: no error, no warning', () => {
  for (const [tool, args] of Object.entries(TOOL_ARGS)) {
    const call = Object.fromEntries(args.map((a) => [a, a === 'entries' ? [{ path: '/a', content: 'x' }] : 'x']));
    if (tool === 'aifs_write') { delete call.content_file; delete call.content_stdin; }
    const r = checkArgs(tool, call, opts());
    assert.deepEqual(r, { error: null, warnings: [] }, tool);
  }
  assert.deepEqual(checkArgs('aifs_auth_status', undefined, opts()), { error: null, warnings: [] });
});

test('one unknown key: exact message and details', () => {
  const r = checkArgs('aifs_read', { pth: '/a' }, opts());
  assert.equal(r.error.code, 'INVALID_ARGS');
  assert.equal(r.error.message, 'aifs_read doesn\'t take `pth` (did you mean `path`?). It takes: path, encoding.');
  assert.deepEqual(r.error.details, { tool: 'aifs_read', unknown: ['pth'], accepted: ['path', 'encoding'], suggestions: { pth: 'path' } });
  const s = checkArgs('aifs_list', { path: '/shared/x', recurse: true }, opts());
  assert.equal(s.error.message, 'aifs_list doesn\'t take `recurse` (did you mean `recursive`?). It takes: path, recursive.');
});

test('aliases and several keys with one "for" clause', () => {
  const r = checkArgs('aifs_search', { scope: '/shared', query: 'x' }, opts());
  assert.deepEqual(r.error.details.suggestions, { query: 'name_contains' });
  const l = checkArgs('aifs_list', { path: '/a', recurse: true, depth: 2 }, opts());
  assert.equal(l.error.message, 'aifs_list doesn\'t take `recurse`, `depth` (did you mean `recursive` for `recurse`?). It takes: path, recursive.');
  assert.deepEqual(l.error.details.unknown, ['recurse', 'depth']);
  assert.deepEqual(l.error.details.suggestions, { recurse: 'recursive' });
});

test('a tool that takes no arguments', () => {
  const r = checkArgs('aifs_auth_status', { verbose: true }, opts());
  assert.equal(r.error.message, 'aifs_auth_status doesn\'t take any arguments; it got `verbose`.');
});

test('aifs_write_batch: an entry key is refused with its index', () => {
  const r = checkArgs('aifs_write_batch', { entries: [{ path: '/a', content: 'x' }, { path: '/b', content: 'y', if_revision: 'r' }] }, opts());
  assert.equal(r.error.message, 'aifs_write_batch entries[1] doesn\'t take `if_revision`. An entry takes: path, content, content_file, encoding.');
  assert.equal(r.error.details.index, 1);
  assert.deepEqual(r.error.details.unknown, ['if_revision']);
  // an entry that isn't an object is left for routeToolCall
  assert.equal(checkArgs('aifs_write_batch', { entries: ['x', null] }, opts()).error, null);
});

test('arguments that are not an object', () => {
  assert.equal(checkArgs('aifs_read', [], opts()).error.message, 'aifs_read: arguments must be a JSON object, got an array.');
  assert.equal(checkArgs('aifs_read', 'x', opts()).error.message, 'aifs_read: arguments must be a JSON object, got a string.');
  assert.equal(checkArgs('aifs_read', null, opts()).error.message, 'aifs_read: arguments must be a JSON object, got null.');
  assert.deepEqual(checkArgs('aifs_read', 5, opts()).error.details, { tool: 'aifs_read', got: 'a number' });
});

test('warn-only keys warn (with the next release), and are independent of batch entries', () => {
  const warnOnly = { aifs_read: ['legacy'], aifs_write_batch: ['legacy'] };
  const r = checkArgs('aifs_read', { path: '/a', legacy: 1 }, opts({ warnOnly }));
  assert.equal(r.error, null);
  assert.deepEqual(r.warnings, ['aifs_read: ignored unknown argument "legacy" (accepted: path, encoding). From gdrive 2.14.0 this argument is refused.']);
  const b = checkArgs('aifs_write_batch', { entries: [{ path: '/a', content: 'x', legacy: 1 }], legacy: 1 }, opts({ warnOnly }));
  assert.equal(b.warnings.length, 1);
  assert.equal(b.error.details.index, 0);
  assert.deepEqual(b.error.details.unknown, ['legacy']);
});

test('content-source duplicates are still warnings only', () => {
  const r = checkArgs('aifs_write', { path: '/a', content: 'x', content_file: '/tmp/f' }, opts());
  assert.equal(r.error, null);
  assert.deepEqual(r.warnings, ['aifs_write: more than one content source given (content, content_file); used content, ignored content_file']);
  const b = checkArgs('aifs_write_batch', { entries: [{ path: '/a', content: 'x', content_file: '/f' }] }, opts());
  assert.equal(b.error, null);
  assert.deepEqual(b.warnings, ['aifs_write_batch: entries[0] has both content and content_file; used content, ignored content_file']);
});

test('unknown tools and inherited names get no result', () => {
  for (const tool of ['aifs_nope', 'constructor', '__proto__', 'toString']) {
    assert.deepEqual(checkArgs(tool, { x: 1 }, opts()), { error: null, warnings: [] }, tool);
  }
});

test('a checker fault never fails the call', () => {
  const toolArgs = {};
  Object.defineProperty(toolArgs, 'aifs_read', { enumerable: true, get() { throw new Error('boom'); } });
  const r = checkArgs('aifs_read', { path: '/a' }, { toolArgs, batchEntryArgs: [] });
  assert.equal(r.error, null);
  assert.deepEqual(r.warnings, []);
  assert.equal(r.skipped, 'boom');
});

test('suggestArg: alias, case, prefix, edit distance 1 and 2, short names, ties, never outside accepted', () => {
  assert.equal(suggestArg('query', ['scope', 'name_contains']), 'name_contains');
  assert.equal(suggestArg('query', ['path']), null); // alias target not accepted
  assert.equal(suggestArg('Path', ['path', 'encoding']), 'path');
  assert.equal(suggestArg('include_inherit', ['path', 'include_inherited']), 'include_inherited');
  assert.equal(suggestArg('recursive_', ['path', 'recursive']), 'recursive');
  assert.equal(suggestArg('pth', ['path', 'encoding']), 'path');
  assert.equal(suggestArg('subjet', ['path', 'subject']), 'subject');
  assert.equal(suggestArg('if_revison', ['path', 'if_revision']), 'if_revision');
  assert.equal(suggestArg('sbujetc', ['subject']), 'subject'); // transposition + edit = 2
  assert.equal(suggestArg('pa', ['path']), null);
  assert.equal(suggestArg('xy', ['ab', 'path']), null);
  assert.equal(suggestArg('bat', ['cat', 'hat']), null); // tie
  assert.equal(suggestArg('zzzzzz', ['path']), null);
  assert.equal(suggestArg('constructor', ['path']), null);
  assert.equal(Object.isFrozen(ARG_ALIASES), true);
});
