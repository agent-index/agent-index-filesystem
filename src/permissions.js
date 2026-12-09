/**
 * Permission listing, version 2 (shared library 2.4.0; core 4.3.0 technical
 * design part E §2.5, §6). Both adapters build their aifs_get_permissions
 * result with these helpers, so the shape is the same on every backend.
 *
 * Visible:  { listing_version: 2, visible: true, path, item_id, drive_id, parent,
 *             caller_can_edit, permissions: [...] }
 * Hidden:   { listing_version: 2, visible: false, reason, message, path, item_id,
 *             drive_id, parent, caller_can_edit, permissions: [], partial_permissions: [...] }
 *
 * Hidden reasons: not_editor | backend_refused | incomplete_listing. A hidden
 * listing means the item's sharing is unknown, never "nobody has access".
 * Decide visibility on the unfiltered entries, then apply include_inherited.
 */

export const PERMISSIONS_LISTING_VERSION = 2;

export const HIDDEN_MESSAGE = (path) =>
  `I can't see who has access to ${path}; only people who can edit it can see its sharing. That doesn't mean nobody has access.`;

const EDITOR_SUBJECT_TYPES = new Set(['user', 'group', 'site_group']);
const EDITOR_ROLES = new Set(['owner', 'writer']);

/**
 * True when some entry for a user, group or site group has role owner or writer.
 * A sharing link, 'anyone' or 'domain' entry never counts: a filtered listing
 * can show one to a read-only caller.
 */
export function hasOwnerOrEditor(entries) {
  if (!Array.isArray(entries)) return false;
  return entries.some((e) => e && EDITOR_SUBJECT_TYPES.has(e.subject_type) && EDITOR_ROLES.has(e.role));
}

/** True for a version-2 listing (gdrive 2.13.0+, onedrive 2.9.0+). */
export function isListingV2(result) {
  return typeof result?.visible === 'boolean';
}

function base({ path, itemId, driveId, parent }) {
  return {
    listing_version: PERMISSIONS_LISTING_VERSION,
    path: path ?? null,
    item_id: itemId ?? null,
    drive_id: driveId ?? null,
    parent: parent ?? null,
  };
}

export function listingVisible({ path, itemId, driveId, parent, callerCanEdit, entries } = {}) {
  const b = base({ path, itemId, driveId, parent });
  return {
    listing_version: b.listing_version,
    visible: true,
    path: b.path,
    item_id: b.item_id,
    drive_id: b.drive_id,
    parent: b.parent,
    caller_can_edit: callerCanEdit ?? null,
    permissions: Array.isArray(entries) ? entries : [],
  };
}

export function listingHidden({ path, itemId, driveId, parent, callerCanEdit, reason, partialEntries } = {}) {
  const b = base({ path, itemId, driveId, parent });
  return {
    listing_version: b.listing_version,
    visible: false,
    reason: reason || 'not_editor',
    message: HIDDEN_MESSAGE(path),
    path: b.path,
    item_id: b.item_id,
    drive_id: b.drive_id,
    parent: b.parent,
    caller_can_edit: callerCanEdit ?? null,
    permissions: [],
    partial_permissions: Array.isArray(partialEntries) ? partialEntries : [],
  };
}
