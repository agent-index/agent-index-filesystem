// Permission listing version 2 (library 2.4.0; technical design part E §2.5, §6).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PERMISSIONS_LISTING_VERSION, listingVisible, listingHidden, hasOwnerOrEditor, isListingV2, HIDDEN_MESSAGE,
} from './permissions.js';

const entry = (over) => ({
  subject: 'sam@acme.com', subject_type: 'user', role: 'writer', backend_role: 'writer', backend_role_name: 'Contributor',
  permission_id: 'p1', inherited: false, inherited_from: null, inherited_from_id: null, inherited_via: null, granted_date: null, ...over,
});

test('visible shape, field by field', () => {
  const entries = [entry()];
  const r = listingVisible({ path: '/shared/p', itemId: '1KYS', driveId: '0AP3', parent: { id: '1PRJ', drive_id: '0AP3' }, callerCanEdit: true, entries });
  assert.deepEqual(r, {
    listing_version: 2, visible: true, path: '/shared/p', item_id: '1KYS', drive_id: '0AP3',
    parent: { id: '1PRJ', drive_id: '0AP3' }, caller_can_edit: true, permissions: entries,
  });
  assert.equal(PERMISSIONS_LISTING_VERSION, 2);
  assert.deepEqual(Object.keys(r), ['listing_version', 'visible', 'path', 'item_id', 'drive_id', 'parent', 'caller_can_edit', 'permissions']);
  // OneDrive: no per-caller capability, no parent
  const o = listingVisible({ path: '/p', itemId: 'X', driveId: 'D', callerCanEdit: null, entries: [] });
  assert.equal(o.caller_can_edit, null);
  assert.equal(o.parent, null);
});

test('hidden shape: permissions empty, partial_permissions kept, the SD sentence as message', () => {
  const partial = [entry({ subject: 'agent-index-all@acme.com', subject_type: 'group', role: 'reader' })];
  const r = listingHidden({ path: '/shared/p', itemId: '1KYS', driveId: '0AP3', parent: null, callerCanEdit: false, reason: 'not_editor', partialEntries: partial });
  assert.deepEqual(r, {
    listing_version: 2, visible: false, reason: 'not_editor',
    message: 'I can\'t see who has access to /shared/p; only people who can edit it can see its sharing. That doesn\'t mean nobody has access.',
    path: '/shared/p', item_id: '1KYS', drive_id: '0AP3', parent: null, caller_can_edit: false,
    permissions: [], partial_permissions: partial,
  });
  assert.equal(r.message, HIDDEN_MESSAGE('/shared/p'));
  assert.deepEqual(listingHidden({ path: '/x', reason: 'backend_refused' }).partial_permissions, []);
});

test('hasOwnerOrEditor: users, groups and site groups with owner or writer; links, anyone and domain never count', () => {
  assert.equal(hasOwnerOrEditor([entry()]), true);
  assert.equal(hasOwnerOrEditor([entry({ role: 'owner' })]), true);
  assert.equal(hasOwnerOrEditor([entry({ subject_type: 'group' })]), true);
  assert.equal(hasOwnerOrEditor([entry({ subject_type: 'site_group' })]), true);
  assert.equal(hasOwnerOrEditor([entry({ role: 'reader' }), entry({ role: 'commenter' })]), false);
  assert.equal(hasOwnerOrEditor([entry({ subject_type: 'link', subject: 'link:organization' })]), false);
  assert.equal(hasOwnerOrEditor([entry({ subject_type: 'anyone', subject: '*' })]), false);
  assert.equal(hasOwnerOrEditor([entry({ subject_type: 'domain', subject: 'domain:acme.com' })]), false);
  assert.equal(hasOwnerOrEditor([]), false);
  assert.equal(hasOwnerOrEditor(null), false);
});

test('isListingV2: new shapes true; the old { permissions } shape false', () => {
  assert.equal(isListingV2(listingVisible({ path: '/a', entries: [] })), true);
  assert.equal(isListingV2(listingHidden({ path: '/a' })), true);
  assert.equal(isListingV2({ permissions: [entry()] }), false);
  assert.equal(isListingV2(null), false);
});
