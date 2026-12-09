# Agent Index Filesystem — Tool Interface Specification

Version: 2.0.0

## Overview

The Agent Index Filesystem (AIFS) tools provide a backend-agnostic interface for reading and writing files on a remote filesystem. They are available as built-in tools in Cowork and can be called directly in exec mode. The same interface is implemented by backend adapters (Google Drive, OneDrive, S3) to handle the actual storage operations.

This package (`@agent-index/filesystem`) contains the core framework: tool interface definitions, config loader, typed errors, and the `BackendAdapter` contract. It is a development foundation for adapter developers — adapter developers import from it to implement the `BackendAdapter` interface against their respective storage services.

Backend adapters are separate packages that depend on this core:

- `@agent-index/filesystem-gdrive` — Google Drive adapter
- `@agent-index/filesystem-onedrive` — Microsoft OneDrive/SharePoint adapter
- `@agent-index/filesystem-s3` — Amazon S3 adapter

Each adapter provides an implementation of the backend-specific operations. Credentials are stored locally at `.agent-index/credentials/` within the project directory. This location is used because the project directory persists across Cowork sessions (it's mounted from the host), while `~/` is ephemeral within the sandbox. The credential store path is configurable via `auth.credential_store` in `agent-index.json`.

## Configuration

The tools read their configuration from `agent-index.json`, located in the current working directory or specified via environment variable. The tools use the `remote_filesystem` section:

```json
{
  "remote_filesystem": {
    "backend": "gdrive",
    "auth": {
      "method": "per-member",
      "credential_store": ".agent-index/credentials/"
    },
    "connection": { }
  }
}
```

The `connection` object is backend-specific and is used by the adapter implementation. It never contains secrets — only endpoint identifiers (bucket names, drive IDs, OAuth client IDs).

## Tool Definitions

### aifs_read

Read file content at a path on the remote filesystem.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Path relative to remote filesystem root (e.g., '/org-config.json', '/shared/reports/q1.md'), or an id: anchor (see Path Conventions)"
    },
    "encoding": {
      "type": "string",
      "enum": ["base64"],
      "description": "Optional (gdrive 2.11.3+, onedrive 2.9.0+). \"base64\" always returns the base64: form, even for content that would decode as text."
    }
  },
  "required": ["path"]
}
```

**Returns:** File content as UTF-8 text, or `base64:` followed by the base64 of the bytes for binary content (content containing NUL). With `encoding: "base64"`, always the `base64:` form, on both adapters (gdrive 2.11.3+, onedrive 2.9.0+). The output is printed as is (no JSON wrapper, no trailing newline): parse by the `base64:` prefix (projects' `append.mjs` does).

**Read integrity.** A read never returns content the backend says is incomplete:
- **Empty reads (gdrive 2.6.0+, onedrive).** If the body is empty but the file's metadata reports a size above 0, the read retries with backoff (500, 1000, 2000 ms). Still empty: `AIFS_READ_UNRELIABLE` with `declared_size` and `retries`. A file that really is empty (size 0) returns immediately.
- **Size and checksum (gdrive 2.11.6+, bug 733b).** Every read also fetches the file's `size`, `md5Checksum` and `mimeType` (one extra metadata call) and compares the body: its byte length must equal `size`, and its MD5 must equal `md5Checksum`. On a mismatch it re-reads the body and the metadata (the file may have changed between the two calls) with the same backoff. Still mismatched: `AIFS_READ_UNRELIABLE` with `reason` `size_mismatch` or `checksum_mismatch`, `declared_size`, `received_size` and `retries`. Not checked: a file without an `md5Checksum`, native Google Docs/Sheets/Slides files, and a non-empty read whose metadata call fails (the body is returned unchecked; an empty read still needs the metadata, so there the metadata error is returned).

```json
{
  "error": "AIFS_READ_UNRELIABLE",
  "message": "read: content returned for \"/shared/projects/x/action-items.json\" doesn't match the file's current size (got 1200 bytes, metadata reports 1803 bytes; retried 3x). Stale or incomplete read — retry the operation; do NOT use this content.",
  "path": "/shared/projects/x/action-items.json",
  "reason": "size_mismatch",
  "declared_size": 1803,
  "received_size": 1200,
  "retries": 3
}
```
Retry the operation later; never use or write back content from a failed read.

**Errors:**
- `FILE_NOT_FOUND` — No file exists at the given path
- `ACCESS_DENIED` — Authenticated but lacks permission to read this file
- `NOT_AUTHENTICATED` — No valid credential; member must authenticate
- `AIFS_READ_UNRELIABLE` — The backend returned empty, short or mismatched content after retries (see Read integrity)
- `BACKEND_ERROR` — Storage backend returned an unexpected error (details in message)

---

### aifs_write

Write content to a path on the remote filesystem. Creates parent directories/folders as needed. Overwrites existing files. Supports optional revision-aware writes (v2.0+) for safe concurrent editing of shared state files.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Path relative to remote filesystem root"
    },
    "content": {
      "type": "string",
      "description": "File content to write inline (UTF-8 text, or base64-encoded with 'base64:' prefix for binary). Carried in the command-line arguments, so bounded by the OS argument limit (about 128 KiB). Use content_file or content_stdin for anything larger."
    },
    "content_file": {
      "type": "string",
      "description": "Path to a local file whose bytes are the content to write. The executor reads the file directly; there is no size limit. The path is on the machine running the executor, not on the remote filesystem."
    },
    "content_stdin": {
      "type": "boolean",
      "const": true,
      "description": "If true, the executor reads the content from standard input. No size limit."
    },
    "encoding": {
      "type": "string",
      "enum": ["utf8", "base64"],
      "default": "utf8",
      "description": "Optional. With inline content: 'base64' means the string is base64 text, which is decoded to binary before upload. With content_file or content_stdin: 'base64' means the payload is taken as raw bytes and stored exactly; without it the payload is decoded as UTF-8 text, which corrupts binary files."
    },
    "if_revision": {
      "type": "string",
      "description": "Optional (v2.0+). Backend revision identifier from a prior aifs_read or aifs_stat. If supplied, the write is rejected with REVISION_CONFLICT when the file's current revision differs, or when the file has since been deleted or trashed (reason file_missing). On Google Drive (gdrive 2.13.0+) the adapter also checks afterwards: if another write landed between its check and its upload, it puts that version back and reports REVISION_CONFLICT (stage after_write, restored true/false/\"uncertain\"); guard_check: \"unconfirmed\" on a successful write means the after-check couldn't read the version history in time. Used for safe concurrent edits to shared state files (activity-log.jsonl, action-items.json). Callers that omit this parameter get the legacy unconditional-write behavior."
    }
  },
  "required": ["path"],
  "oneOf": [
    { "required": ["content"] },
    { "required": ["content_file"] },
    { "required": ["content_stdin"] }
  ]
}
```

**Content sources.** Exactly one of `content`, `content_file` or `content_stdin` must be supplied. `content_file` and `content_stdin` are resolved by the executor, which reads the payload and passes it to the adapter as ordinary content, so they add nothing to the `BackendAdapter` contract below: `write(path, content, options)` is unchanged. Both executors accept them: gdrive since 2.6.0, onedrive since 2.0.1 (onedrive's `adapter.json` doesn't yet declare `write_supports_content_file` / `write_supports_content_stdin`, but its executor resolves both). The gdrive executor (2.6.0+) does not enforce "exactly one": when more than one is supplied it uses the first present of `content`, `content_file`, `content_stdin` and ignores the rest without an error (a warning on stderr names the ignored sources). A `content_file` that cannot be read fails the call with `BACKEND_ERROR`; the message carries the local file error. With `encoding: "base64"`, a `content_file` or `content_stdin` payload is the raw bytes themselves; the executor encodes them. Don't put base64 text in the file: it would be stored as that text (finding 145).

**Returns:**
```json
{ "success": true, "path": "/shared/reports/q1.md", "revision": "0BxYz..." }
```

The `revision` field (v2.0+) is the new revision identifier post-write — pass it as `if_revision` on the next write in a read-modify-write cycle. May be `null` for backends without revision identifiers.

Optional success fields (gdrive 2.13.0+, onedrive 2.9.0+; also on each `aifs_write_batch` success entry):
- `guard_check: "unconfirmed"` — (gdrive, guarded write) the write landed, but the after-write check couldn't read Drive's revision history in time. Never reported as a conflict.
- `duplicates: [ids]` — (gdrive) the folder already held more than one file with this name; the write went to the oldest, and these are the others.
- `superseded_by: <revision>` — this write's upload was complete, but another write landed on top of it before the size and end-marker checks; `revision` is ours.

**Errors:**
- `ACCESS_DENIED` — Authenticated but lacks write permission. A refused create of the file or a parent folder (permission reasons only) is `ACCESS_DENIED` with `folder` and `action: "create"` and the message "You don't have permission to create files in {folder}." (gdrive 2.13.0+, onedrive 2.9.0+).
- `NOT_AUTHENTICATED` — No valid credential
- `REVISION_CONFLICT` — `if_revision` was supplied but does not match the file's current revision. Re-read, re-apply, retry. Cap at 5 retries before surfacing. From gdrive 2.13.0 / onedrive 2.9.0 it carries `stage` (`before_write` | `after_write` | `verify`) and, where they apply, `reason` (`file_missing`, `changed_again`, `other_incomplete`, `head_unreadable`, `changed_during_upload`, `torn_then_superseded`, `unverifiable`), `other_revision`, `other_revisions`, `overwritten_revisions`, `our_revision`, `restored_revision`, `restored` (true / false / `"uncertain"`), `our_write_current`, `restore_error`, `pin_error`, `other_modified`, `other_author`. **`our_write_current` decides what to do:** `true` — your change is already in the file, don't re-apply it; `null` — it may be, read the file first and re-apply only if your change is missing; `false` (or absent) — re-read, re-apply, retry (with `restored: "uncertain"`, read the pinned versions named in `overwritten_revisions` and merge rather than re-applying blindly). A generic "re-read and re-apply" on every `REVISION_CONFLICT` would apply a change twice in the `true` / `null` cases. `restored: false` tells the member the other version is in the file's version history (Google Drive: Manage versions).
- `DUPLICATE_FILE` — (gdrive 2.13.0+) a create ended with two or more same-named files in the folder (another computer created the same file at the same moment). The write landed: `ours` is this write's id, `others` the other ids, plus `folder` and `name`. Read them (by `id:`) and merge them into one.
- `AIFS_WRITE_VERIFY_FAILED` — the upload could not be verified as complete after one rewrite. From gdrive 2.13.0 / onedrive 2.9.0, also when the upload was incomplete and another write replaced it before it could be retried (`reason: "superseded_before_retry"`), or when that can't be told (`reason: "unverifiable"`), with `our_revision` and `current_revision`; the rewrite is never made over another write. Re-read before writing again.
- `WRITE_CONFLICT` — Conditional write failed at a lower layer (e.g., ETag mismatch unrelated to `if_revision`). Retry with fresh read.
- `BACKEND_ERROR` — Storage backend error. A 403 for rate-limit, quota or file-limit reasons is `BACKEND_ERROR` with `reason` (gdrive 2.13.0+, onedrive 2.9.0+; was `ACCESS_DENIED`).

**Backend mapping for `if_revision`:** Drive uses `headRevisionId`; OneDrive uses ETag; S3 uses ETag with `If-Match` on `PutObject` (supported since August 2024). Adapters whose backend has no native conditional-write mechanism must implement application-layer locking or document that they don't support `if_revision`.

---

### aifs_list

List directory contents at a path on the remote filesystem.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Directory path relative to remote filesystem root"
    },
    "recursive": {
      "type": "boolean",
      "description": "If true, return full subtree. Use sparingly on large directories.",
      "default": false
    }
  },
  "required": ["path"]
}
```

**Returns:**
```json
{
  "entries": [
    { "name": "org-config.json", "type": "file", "size": 1024, "modified": "2026-03-24T10:00:00Z" },
    { "name": "shared", "type": "directory" },
    { "name": "agent-index-core", "type": "directory" }
  ]
}
```

**Errors:**
- `PATH_NOT_FOUND` — No directory exists at the given path
- `ACCESS_DENIED` — Lacks permission to list this directory
- `NOT_AUTHENTICATED` — No valid credential
- `BACKEND_ERROR` — Storage backend error

---

### aifs_exists

Check whether a path exists without reading its content. Lightweight — preferred over `aifs_read` when you only need existence.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Path to check"
    }
  },
  "required": ["path"]
}
```

**Returns:**
```json
{ "exists": true, "type": "file" }
```
or
```json
{ "exists": false }
```

**Errors:**
- `NOT_AUTHENTICATED` — No valid credential
- `BACKEND_ERROR` — Storage backend error

---

### aifs_stat

Get file metadata without reading content. Used for staleness checks and conditional operations.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Path to get metadata for"
    }
  },
  "required": ["path"]
}
```

**Returns:**
```json
{
  "id": "1T4eTjV5jUpLNCvgc4INPSkK_WSf5SOjM",
  "size": 1024,
  "modified": "2026-03-24T10:00:00Z",
  "created": "2026-03-20T08:00:00Z",
  "etag": "\"abc123\"",
  "revision": "0BxYz...",
  "drive_id": "0AP3wpFk8LzTOUk9PVA",
  "web_url": "https://drive.google.com/file/d/1T4eTjV5jUpLNCvgc4INPSkK_WSf5SOjM/view"
}
```

Fields `created`, `etag`, and `revision` are optional — included when the backend supports them. The `revision` field (v2.0+) is the value to pass as `if_revision` on a subsequent revision-aware write.

- **`id`** — the backend's id for the item; pass it as `id:{id}` (see Path Conventions).
- **`drive_id`** — the drive the item lives in. gdrive (2.11.4+): the Shared Drive id, or `null` for an item in someone's My Drive. onedrive: the item's home drive (`parentReference.driveId`). Pointer files record it as `item_drive_id`, so a reader can address an item on another member's OneDrive as `id:{drive_id}:{id}`, and member-bootstrap uses it to tell a member's own space from a Shared Drive folder.
- **`web_url`** — a browser link to the item (gdrive `webViewLink`, onedrive `webUrl`), or `null` when the backend has none. invite-member puts it in the welcome email as the bootstrap-zip link.
- onedrive also returns **`is_dir`**.

**Errors:**
- `FILE_NOT_FOUND` — No file at this path
- `NOT_AUTHENTICATED` — No valid credential
- `BACKEND_ERROR` — Storage backend error

---

### aifs_delete

Delete a file or empty directory.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Path to delete"
    }
  },
  "required": ["path"]
}
```

**Returns:**
```json
{ "success": true }
```

**gdrive in a Shared Drive org: delete may mean trash.** This depends on the connection, not on where the item lives: it applies when the connection has a `drive_id` (a Shared Drive org). The adapter tries a permanent delete first. If Drive refuses it with 404 or 403 (on a Shared Drive only organizers can delete permanently; Drive answers 404 rather than 403 for some permission refusals), it moves the item to the trash instead and still returns `{ "success": true }`. The result doesn't say which happened; the item is restorable from the Shared Drive's trash. If trashing is refused too, the delete fails with `ACCESS_DENIED` and an explanation (organizer or contentManager role needed) when the first refusal was a 403, or a 404 that the adapter confirms was a permission refusal (a lookup by path still finds the item). Other trash failures return the backend error as usual. A 404 that comes from a stale cached id is re-resolved by path first, so a file that really is gone returns `FILE_NOT_FOUND`. On an org without a Shared Drive (no `drive_id`), and on onedrive, there is no trash fallback.

**Errors:**
- `FILE_NOT_FOUND` — Nothing exists at this path
- `ACCESS_DENIED` — Lacks delete permission (gdrive Shared Drive: lacks permission to delete or trash)
- `NOT_EMPTY` — Attempted to delete a non-empty directory
- `NOT_AUTHENTICATED` — No valid credential
- `BACKEND_ERROR` — Storage backend error

---

### aifs_copy

Copy a file within the remote filesystem.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "source": {
      "type": "string",
      "description": "Source path"
    },
    "destination": {
      "type": "string",
      "description": "Destination path"
    }
  },
  "required": ["source", "destination"]
}
```

**Returns:**
```json
{ "success": true }
```

**Errors:**
- `FILE_NOT_FOUND` — Source does not exist
- `ACCESS_DENIED` — Lacks permission
- `NOT_AUTHENTICATED` — No valid credential
- `BACKEND_ERROR` — Storage backend error

---

### aifs_auth_status

Check the current authentication state. Always succeeds — returns auth state without requiring auth.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {},
  "required": []
}
```

**Returns:**
```json
{
  "authenticated": true,
  "backend": "gdrive",
  "user_identity": "bill@agent-index.ai",
  "expires_at": "2026-03-24T11:00:00Z"
}
```
or
```json
{
  "authenticated": false,
  "backend": "gdrive",
  "reason": "no_credential"
}
```

or, when a stored credential could not be refreshed:
```json
{
  "authenticated": false,
  "backend": "gdrive",
  "reason": "network_error",
  "detail": "getaddrinfo ENOTFOUND oauth2.googleapis.com"
}
```

Possible `reason` values when not authenticated:

| `reason` | Meaning | Re-authenticate? |
|---|---|---|
| `no_credential` | No stored credential | Yes |
| `expired` | The refresh token was rejected (`invalid_grant`) or revoked | Yes |
| `refresh_failed` | The refresh failed for a reason the adapter can't classify | Yes |
| `network_error` | The token endpoint couldn't be reached (DNS, connection refused or reset, timeout) | No: a connection problem |
| `tls_or_proxy_error` | A TLS/certificate or proxy failure (including HTTP 407) on the way to the token endpoint | No: a network-configuration problem |
| `credential_write_failed` | The refresh succeeded but the new credential couldn't be written to the credential store (or the credential lock couldn't be taken in a read-only credential folder) | No: a local storage problem |
| `credential_lock_busy` | Another agent-index process on this computer is renewing the sign-in (the credential lock stayed busy for the whole wait) | No: retry in a moment |

`network_error`, `tls_or_proxy_error`, `credential_write_failed` and `credential_lock_busy` are not credential problems, and signing in again doesn't fix them: report `detail` and carry on, rather than starting `aifs_authenticate`. `detail` (string) carries the underlying error message whenever a refresh was attempted. The adapter reports only `expired` for a genuine `invalid_grant` / revocation; a transport failure must never be reported as `expired`. A server error (HTTP 5xx) or throttling (429) from the sign-in server is `network_error` (shared library 2.4.0).

The classified values (`refresh_failed`, `network_error`, `tls_or_proxy_error`, `credential_write_failed`) and `detail` are reported by gdrive 2.11.5+ and onedrive 2.9.0+; `credential_lock_busy` by gdrive 2.13.0+ and onedrive 2.9.0+. From gdrive 2.13.0 / onedrive 2.9.0 every not-signed-in answer also carries a top-level `needs_auth` (`true` only for `no_credential`, `expired` and `refresh_failed`). Adapters that don't classify refresh failures (onedrive 2.8.0 and earlier) report `no_credential` or `expired`. `revoked` and `invalid` are accepted legacy values with the meaning of `expired`.

**Bootstrap fields (executor; shared library 2.3.0+, extended in 2.4.0).** The executor adds the bootstrap state, computed from local files only: `bootstrap` (`ready` | `needs_auth` | `needs_setup`), `member_hash`, and, when not plainly ready, `bootstrap_reason` (and `identity_match: false` with `signed_in_hash`, or `local_member_hashes`, when the signed-in account's hash isn't a local workspace). From 2.4.0, a sign-in that is busy or unreachable (`needs_auth: false`, or one of the four reasons above with no `needs_auth`) is not a rejected one: with a saved identity (`{credential_store}/identity.json`) the workspace resolves as for a signed-in member (`ready`, or `needs_setup` / `no_member_workspace` when there is no workspace), and the answer adds `auth_reason` (the adapter's reason) and `saved_identity` (the saved email). With no saved identity it is `needs_auth` / `identity_unknown` with `auth_reason`. `expired`, `refresh_failed` and `no_credential` stay `needs_auth` / `not_signed_in`. `saved_identity` appears only when `authenticated` is false.

```json
{ "authenticated": false, "backend": "gdrive", "reason": "credential_lock_busy", "needs_auth": false,
  "detail": "Timed out waiting for the credential-store lock (...)...",
  "bootstrap": "ready", "member_hash": "3f1c...", "auth_reason": "credential_lock_busy",
  "saved_identity": "member.three@agent-index.ai" }
```

---

### aifs_authenticate

Initiate or complete the authentication flow. Backend-specific.

For OAuth-based backends (Google Drive, OneDrive), sign-in runs through the shared library's sign-in flow (shared library 2.4.0; gdrive 2.13.0+, onedrive 2.9.0+): PKCE and a `state` value on both backends, a pending sign-in record in the credential folder, and either the **paste flow** or the **no-paste flow**:
- **Paste flow** (in a sandbox such as Cowork, where the member's browser can't reach the executor's loopback; or whenever the listener can't be used): the member opens the link, signs in, and pastes back the **whole address** from the browser's address bar (it starts with `http://localhost:3939/` and carries `code` and `state`).
- **No-paste flow** (on the member's own computer): `start` also starts a small sign-in listener on `127.0.0.1:3939` (§ "Additional Adapter Requirements"), which receives the browser's redirect and saves the sign-in; nothing needs pasting.

**Rules.**
1. A second `start` within 10 minutes returns the same sign-in (`reused: true`: same link, `state` and verifier), restarting its listener if it has stopped; `force: true` starts a fresh one (the old listener stops and the old link is then refused).
2. `complete` accepts only a redirect address (or its query string) carrying `code` and `state`. A bare code, or an address without `state`, is refused (`whole_url_required`) and nothing is exchanged.
3. A pasted address whose `state` doesn't match the sign-in in progress (an earlier attempt, another computer) is refused (`state_mismatch`) and the waiting sign-in is kept: its link is returned again. With nothing waiting, `pending_kept: false`: call `start` without `force`.
4. One port (3939) for every install on a computer: if something else holds it, the sign-in uses the paste flow (`port_busy: true`).

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "action": {
      "type": "string",
      "enum": ["start", "complete"],
      "description": "'start' initiates the sign-in and returns the link. 'complete' finishes it. Inferred as 'complete' when auth_code is given without action.",
      "default": "start"
    },
    "auth_code": {
      "type": "string",
      "description": "With action='complete': the whole address from the browser's address bar after signing in (it carries code and state), or its query string. A bare code is refused. Omit it on the no-paste flow: complete then waits up to 20 s for the listener."
    },
    "force": {
      "type": "boolean",
      "description": "With action='start': start a fresh sign-in instead of returning the one already waiting (for example to use a different account)."
    }
  },
  "required": []
}
```

**Returns (action=start):**
```json
{
  "status": "awaiting_callback",
  "flow": "loopback",
  "auth_url": "https://accounts.google.com/o/oauth2/v2/auth?...&state=...&code_challenge=...",
  "reused": false,
  "message": "Show member_message. When the member says they've signed in, call action:\"complete\" with no auth_code ...",
  "member_message": "Open this link and sign in: https://... I'll pick up the sign-in as soon as you finish; there's no need to paste anything back."
}
```

| Field | Values |
|---|---|
| `status` | `awaiting_callback` (no-paste flow, a listener is waiting) · `awaiting_code` (paste flow) · `authenticated` (complete) |
| `flow` | `loopback` \| `paste` |
| `reused` | `true` when the sign-in already waiting was returned (rule 1) |
| `port_busy` | `true` when port 3939 was held by something else (paste flow) |
| `member_message` | The final member wording, with the link filled in; show it as written |
| `message` | Agent-facing instruction |

**Returns (action=complete):**
```json
{
  "status": "authenticated",
  "user_identity": "bill@agent-index.ai",
  "message": "Signed in to Google Drive as bill@agent-index.ai. Show member_message.",
  "member_message": "You're signed in to Google Drive as bill@agent-index.ai."
}
```
On the no-paste flow, `complete` with no `auth_code` that receives nothing within 20 s returns `{ "status": "awaiting_callback", "flow": "loopback", "auth_url": "...", "waited": true, "member_message": "I haven't received your sign-in yet. ..." }`.

**Errors:**
- `AUTH_FAILED` — The sign-in failed or was refused. Fields: `reason`, `pending_kept` (whether the sign-in in progress is still waiting; when `true`, `auth_url` is its link: don't call `start`), `retryable`, `member_message`. `reason`:
  - `whole_url_required` — only a code was pasted; ask for the whole address (`retryable: true`). Nothing exchanged, record untouched.
  - `state_mismatch` — the address is from another sign-in attempt (rule 3).
  - `code_missing` — `complete` with nothing pasted on a paste-flow sign-in.
  - `no_pending_sign_in` — `complete` with no sign-in in progress here (it may have expired after 10 minutes): call `start` without `force`.
  - `provider_error` — Google or Microsoft returned an error (cancelled, access denied); the same link still works.
  - `pending_not_saved` — the sign-in in progress couldn't be saved in the credential folder (read-only or full); nothing was started.
  - No `reason`, `retryable: true` — the authorization code expired or was already used (`invalid_grant`). The sign-in stays waiting: open the same link again.
  - No `reason`, `retryable: false` — a configuration error like `redirect_uri_mismatch`. Requires a manual fix before retrying.
- `BACKEND_ERROR` — Could not reach the auth provider

Adapters before gdrive 2.13.0 / onedrive 2.9.0 accepted a bare code and ran an in-process callback server; their responses have no `flow`, `member_message` or refusal `reason`.

---

### aifs_share

Grant a subject (email or group address) a role at a path. Wraps the backend's native ACL system (Drive Permissions API, OneDrive permissions, S3 IAM/bucket policy). All ACL changes execute under the calling member's OAuth identity — adapters must not elevate privilege.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": {
      "type": "string",
      "description": "Path of the resource to share. For folders, the share is applied at folder level and inheritance covers descendants by default."
    },
    "subject": {
      "type": "string",
      "description": "Email address (individual) or group address (e.g., a Google Group). Adapters translate to backend-native identity."
    },
    "role": {
      "type": "string",
      "enum": ["reader", "commenter", "writer"],
      "description": "Backend-agnostic role. Adapters map to native role: Drive (reader/commenter/writer), OneDrive (read/write — commenter maps to read), S3 (corresponding IAM actions). Adapters that don't support 'commenter' map it to the closest equivalent and document the mapping."
    },
    "inherit": {
      "type": "boolean",
      "description": "Optional. Default true. When false, the share is applied as an explicit override that takes precedence over parent-folder inheritance — the subject sees ONLY this resource, not the parent. Used for path-B initial member directories and Phase-5 scoped-idea ACLs.",
      "default": true
    }
  },
  "required": ["path", "subject", "role"]
}
```

**Returns:**
```json
{
  "shared": true,
  "permission_id": "anyqAJyJK1wjz5tYDGYdkM3JL5jJSSCExm0OwSBpcg8",
  "path": "/shared/projects/foo/"
}
```

The `permission_id` is the backend-native handle for the grant. May be `null` for backends without persistent permission identifiers.

Optional result fields:
- `inherit_disabled` (boolean) — whether the grant was applied as an `inherit: false` override. Always `false` on backends that ignore `inherit: false` (OneDrive applies every grant additively).
- `external` (boolean, onedrive 2.7.1+) — the subject is an email address outside the tenant's verified domains (or, when those can't be read, one that doesn't resolve to a tenant user).
- `invitation_sent` (boolean, onedrive 2.7.1+) — the backend sent its own sharing invitation to the subject. On OneDrive this is `true` exactly when `external` is: an outside recipient has no account to grant silently and must redeem the invitation; tenant users get a silent grant. Adapters that don't report these fields send no invitations.

**Errors:**
- `ACCESS_DENIED` — Authenticated but lacks permission to share this resource
- `INVALID_SUBJECT` — The `subject` is not a valid email or group address recognized by the backend
- `EXTERNAL_SHARE_BLOCKED` — (onedrive 2.7.1+) The subject is a valid address outside the organization, and the tenant's or site's external-sharing policy refused the share. Not an identity problem: don't ask for a different address. See § "Error Response Format" for its fields.
- `INVALID_ROLE` — The `role` value is not accepted, or the backend does not support it at this path
- `NOT_AUTHENTICATED` — No valid credential
- `PATH_NOT_FOUND` — The resource at `path` does not exist
- `BACKEND_ERROR` — Storage backend error

---

### aifs_unshare

Revoke a subject's access at a path. Symmetric inverse of `aifs_share`. Removes the explicit grant; inherited grants from parent folders persist unless they are also unshared.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "description": "Path of the resource." },
    "subject": { "type": "string", "description": "Email or group address whose access should be revoked." }
  },
  "required": ["path", "subject"]
}
```

**Returns:**
```json
{ "unshared": true, "path": "/shared/projects/foo/" }
```

The `unshared` field is `false` if the subject had no explicit grant on this exact path (e.g., they had inherited access only). This is not an error — the recommended pattern is to surface it as a soft outcome.

**Errors:**
- `ACCESS_DENIED` — Authenticated but lacks permission to revoke shares on this resource
- `NOT_AUTHENTICATED` — No valid credential
- `PATH_NOT_FOUND` — The resource at `path` does not exist
- `BACKEND_ERROR` — Storage backend error

---

### aifs_get_permissions

List current permissions at a path. Returns explicit grants on the resource and, optionally, inherited grants from ancestors.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "description": "Path of the resource." },
    "include_inherited": {
      "type": "boolean",
      "description": "Optional. Default true. If false, only explicit grants on this exact path are returned.",
      "default": true
    }
  },
  "required": ["path"]
}
```

**Returns (listing version 2; gdrive 2.13.0+, onedrive 2.9.0+).** One shape with a `visible` flag. Visible:
```json
{
  "listing_version": 2,
  "visible": true,
  "path": "/shared/projects/mlr-ready",
  "item_id": "1KYS...",
  "drive_id": "0AP3...",
  "parent": { "id": "1PRJ...", "drive_id": "0AP3..." },
  "caller_can_edit": true,
  "permissions": [
    { "subject": "agent-index-all@acme.com", "subject_type": "group", "role": "reader",
      "backend_role": "reader", "backend_role_name": "Viewer", "permission_id": "0812...",
      "inherited": true, "inherited_from": "/shared", "inherited_from_id": "1SHR...",
      "inherited_via": "folder", "granted_date": null },
    { "subject": "jeff@acme.com", "subject_type": "user", "role": "writer",
      "backend_role": "fileOrganizer", "backend_role_name": "Content manager", "permission_id": "0412...",
      "inherited": true, "inherited_from": "/", "inherited_from_id": "0AP3...",
      "inherited_via": "shared_drive", "granted_date": null },
    { "subject": "sam@acme.com", "subject_type": "user", "role": "writer",
      "backend_role": "writer", "backend_role_name": "Contributor", "permission_id": "0377...",
      "inherited": false, "inherited_from": null, "inherited_from_id": null,
      "inherited_via": null, "granted_date": null }
  ]
}
```
Hidden (the caller can't see the item's sharing):
```json
{
  "listing_version": 2,
  "visible": false,
  "reason": "not_editor",
  "message": "I can't see who has access to /shared/projects/mlr-ready; only people who can edit it can see its sharing. That doesn't mean nobody has access.",
  "path": "/shared/projects/mlr-ready",
  "item_id": "1KYS...",
  "drive_id": "0AP3...",
  "parent": { "id": "1PRJ...", "drive_id": "0AP3..." },
  "caller_can_edit": false,
  "permissions": [],
  "partial_permissions": []
}
```

Kept with the same meaning: `permissions[]`, `subject`, `role` (`owner` | `writer` | `commenter` | `reader`), `permission_id`, `inherited_from` (`null` for a direct grant; a path or `gdrive-id:` / `onedrive-id:` / `id:` reference for an inherited one), `granted_date`. New: the top-level fields above (`parent` is the containing folder's `{ id, drive_id }`, `null` for a drive root or when not returned; `caller_can_edit` is `null` on OneDrive); per entry `subject_type` (`user`, `group`, `domain`, `anyone`, and on OneDrive `site_group`, `link`, `unknown`), `backend_role` and `backend_role_name` (the backend's own role and its display name, e.g. a Shared Drive "Content manager" vs "Contributor"), `inherited` (`true` / `false` / `null` = the backend didn't say), `inherited_from_id` (the raw id of the item the grant is inherited from), `inherited_via` (`shared_drive` | `folder` | `null`); OneDrive adds `inherited_from_drive_id`. Changed values on gdrive: a domain subject is `domain:{domain}` (was `"domain"`); a grant inherited from the Shared Drive root is `inherited_from: "/"`.

**Double listing (gdrive 2.11.2+, intended).** A principal with access from two sources (an inherited reader grant and a direct writer grant) appears once per source. A caller that wants a subject's best access takes the highest `role` across its entries.

**When `visible` is false** the item's sharing is **unknown**: never read it as "no grants" or "removed", and never read `partial_permissions` (what the backend did show) as the full list. `message` is the sentence to show. `reason`:

| `reason` | gdrive | onedrive |
|---|---|---|
| `not_editor` | the caller can't edit the item (`capabilities.canEdit`, or `canAddChildren` on a folder) | the listing came back empty |
| `backend_refused` | `permissions.list` returned 403 (permission reasons) | `/permissions` returned 403 (permission reasons) |
| `incomplete_listing` | the caller can edit but no entry for a user or group has role owner or writer | entries came back but none for a user, group or site group has owner, write or full control |

Every item has an owner or editor (a user, group or site group; sharing links, `anyone` and `domain` entries don't count), and editors can see the sharing, so a listing without one was filtered. The decision is made on the unfiltered entries, before `include_inherited: false` is applied. On OneDrive `backend_refused` usually means the caller lacks Full Control rather than edit access, so there the sentence is approximate. A 403 for rate-limit or quota reasons is `BACKEND_ERROR` with `reason`, never `visible: false`.

**Telling the shapes apart.** New: `typeof result.visible === "boolean"` (`listing_version` 2). Old (gdrive 2.12.0 and earlier, onedrive 2.8.0 and earlier): `{ "permissions": [...] }` with no `visible`, where an empty list can't be told from "can't see" and must be read as "not confirmed". Adapters build both shapes with the shared library's `permissions.js` (`listingVisible`, `listingHidden`, `hasOwnerOrEditor`, `isListingV2`).

**Errors:**
- `NOT_AUTHENTICATED` — No valid credential
- `PATH_NOT_FOUND` — The resource at `path` does not exist
- `BACKEND_ERROR` — Storage backend error (including a 403 for rate-limit or quota reasons, with `reason`)
- `ACCESS_DENIED` — only from gdrive 2.12.0 / onedrive 2.8.0 and earlier, for a listing the backend refused; from gdrive 2.13.0 / onedrive 2.9.0 that is `visible: false` with `reason: "backend_refused"`

---

### aifs_transfer_ownership

Transfer ownership of a path (and its contents) to a new owner. Used during member offboarding when content should be retained but the original owner is leaving the org. **Optional operation** — adapters whose backend has no concept of transferable ownership may omit this op and return `NOT_IMPLEMENTED`.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "path": { "type": "string", "description": "Path of the resource." },
    "new_owner": {
      "type": "string",
      "description": "Email address of the new owner. Must be a valid identity in the backend (typically a Workspace user or admin)."
    }
  },
  "required": ["path", "new_owner"]
}
```

**Returns:**
```json
{ "transferred": true, "path": "/members/abc1234.../", "new_owner": "admin@brainly.com" }
```

**Errors:**
- `ACCESS_DENIED` — Caller is not the current owner and not authorized to transfer
- `NOT_AUTHENTICATED` — No valid credential
- `PATH_NOT_FOUND` — The resource at `path` does not exist
- `INVALID_RECIPIENT` — `new_owner` is not a valid identity, or is outside the workspace where transfer is permitted
- `NOT_IMPLEMENTED` — This adapter does not support ownership transfer (legitimate response for backends without an ownership concept)
- `BACKEND_ERROR` — Storage backend error

**Backend notes:**
- Google Drive: `permissions.update` with `transferOwnership=true`. Both old and new owners must be in the same Workspace. Some file types (e.g., shortcuts) may not be transferable.
- OneDrive: ownership is implicit per drive; transfer-equivalent is moving content to a new drive. May implement as copy + delete, or return `NOT_IMPLEMENTED`.
- S3: bucket owner is fixed; should return `NOT_IMPLEMENTED`.

---

### aifs_search

Permission-aware enumeration. Returns resources the caller has access to under a given scope. Replaces enumeration patterns that would otherwise require a central manifest. Implementations leverage the backend's native search/list APIs (Drive `files.list?q=`, OneDrive `search`, S3 `ListObjectsV2` with prefix); permission-awareness comes naturally — every backend already returns only what the calling identity can see.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "scope": { "type": "string", "description": "Path prefix to search under. Use '/' to search the entire filesystem the caller can see." },
    "type": {
      "type": "string",
      "enum": ["folder", "file", "any"],
      "default": "any",
      "description": "Optional. Filter by resource type."
    },
    "name_contains": { "type": "string", "description": "Optional. Substring match on resource name (case-insensitive)." },
    "max_results": { "type": "integer", "default": 100, "description": "Optional. Cap on returned results. Adapters may impose their own caps regardless." }
  },
  "required": ["scope"]
}
```

**Returns:**
```json
{
  "results": [
    {
      "path": "/shared/projects/pricing-refresh/",
      "type": "folder",
      "name": "pricing-refresh",
      "owner": "bill@agent-index.ai",
      "modified": "2026-04-29T18:00:00Z"
    }
  ],
  "truncated": false
}
```

The `truncated` field indicates whether the result set was capped. When `truncated: true`, the caller should narrow the query.

**Errors:**
- `ACCESS_DENIED` — Caller has no read permission anywhere under `scope` (rare — typically search returns empty results rather than erroring)
- `NOT_AUTHENTICATED` — No valid credential
- `INVALID_SCOPE` — `scope` is malformed or refers to a non-folder path
- `BACKEND_ERROR` — Storage backend error

**Query-language portability:** The minimal portable query language is `(scope, type, name_contains)`. Backends with richer query syntax may support additional filtering through future SPEC versions, but no consumer collection should rely on backend-specific features.

---

### aifs_write_batch

Write many files in one executor process. Optional: an adapter supports it when its manifest lists `writeBatch` in `supported_operations` (gdrive 2.9.0+, advertised from 2.10.0; onedrive 2.6.0+). Callers that don't find it there should fall back to one `aifs_write` per file.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "entries": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "properties": {
          "path": { "type": "string", "description": "Path to write, as for aifs_write" },
          "content": { "type": "string", "description": "Content inline, as for aifs_write" },
          "content_file": { "type": "string", "description": "Path to a local file whose bytes are the content, as for aifs_write" },
          "encoding": { "type": "string", "enum": ["utf8", "base64"], "default": "utf8", "description": "As for aifs_write" }
        },
        "required": ["path"],
        "oneOf": [
          { "required": ["content"] },
          { "required": ["content_file"] }
        ]
      }
    }
  },
  "required": ["entries"]
}
```

Each entry takes `content` or `content_file`, never `content_stdin`: standard input is one stream and can't carry many entries. As with `aifs_write`, `content` wins when both are given. An entry with neither, or with no `path`, fails the whole call with `INVALID_ARGS` before anything is written. `if_revision` is not supported per entry.

**Returns:**
```json
{
  "total": 3,
  "succeeded": 2,
  "failed": 1,
  "results": [
    { "path": "/shared/dist/a.json", "success": true, "revision": "0BxYz..." },
    { "path": "/shared/dist/b.json", "success": true, "revision": "0BxYa..." },
    { "path": "/shared/dist/c.json", "success": false, "error": { "code": "ACCESS_DENIED", "message": "..." } }
  ]
}
```

A failed entry does not fail the call. Check `failed` and each entry's `success`. The gdrive adapter creates each distinct parent folder once before writing, so concurrent writes into the same new folder can't create duplicate folders.

**Errors (whole call):**
- `INVALID_ARGS` — `entries` missing or empty, or an entry without `path` or content
- `NOT_AUTHENTICATED` — No valid credential
- `NOT_IMPLEMENTED` — The adapter doesn't support `writeBatch`

---

### aifs_stat_batch

Get metadata for many paths in one executor process. Optional: an adapter supports it when its manifest lists `statBatch` in `supported_operations` (gdrive 2.9.0+, advertised from 2.10.0; onedrive 2.6.0+).

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "paths": {
      "type": "array",
      "minItems": 1,
      "items": { "type": "string" },
      "description": "Paths to get metadata for"
    }
  },
  "required": ["paths"]
}
```

**Returns:**
```json
{
  "total": 3,
  "results": [
    { "path": "/shared/dist/a.json", "exists": true, "id": "1AbC...", "name": "a.json", "size": 1024, "mimeType": "application/json", "md5": "9e107d9d...", "revision": "0BxYz..." },
    { "path": "/shared/dist/b.json", "exists": false },
    { "path": "/shared/dist/c.json", "success": false, "error": { "code": "BACKEND_ERROR", "message": "..." } }
  ]
}
```

A missing path is `exists: false`, not an error. A path that couldn't be checked carries `success: false` and an `error`. `md5` is the backend's own checksum, for change detection only. It isn't an integrity check: the canonical check is SHA-256 on the bytes. Fields a backend can't supply are `null` or absent: onedrive 2.7.1 returns no `name` or `md5`, and `mimeType` is `"folder"` for a folder and `null` for a file.

**Errors (whole call):**
- `INVALID_ARGS` — `paths` missing or empty
- `NOT_AUTHENTICATED` — No valid credential
- `NOT_IMPLEMENTED` — The adapter doesn't support `statBatch`

---

### aifs_resolve_identity

**onedrive only (2.2.0+).** Resolve a member reference (email, UPN or object id) to the tenant's grantable identity. On Microsoft 365 the roster email often isn't the address Graph can share to, so invite-member resolves it once and stores the result as the member's `sharing_identity`.

**gdrive doesn't implement this tool:** it returns `UNKNOWN_TOOL`. On gdrive the email is the grantable identity, so callers use the email as is.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "ref": {
      "type": "string",
      "description": "Email, UPN or Entra object id. A leading mailto: is ignored. The executor also accepts the same value under email, subject, identity, upn, user, member or recipient."
    }
  },
  "required": ["ref"]
}
```

**Returns:**
```json
{ "id": "3f2504e0-4f89-11d3-9a0c-0305e82c3301", "upn": "kallista@contoso.onmicrosoft.com", "mail": "kallista@contoso.com" }
```
`id` (the Entra object id) is the most reliable recipient for a share. The lookup tries a direct `GET /users/{ref}` (a UPN or object id), then a filter on `mail`, `userPrincipalName` and SMTP `proxyAddresses`, so vanity addresses resolve.

**Errors:**
- `INVALID_SUBJECT` — No user in the tenant matches (or `ref` is empty)
- `ACCESS_DENIED` — The app registration lacks the delegated Graph permission `User.Read.All`. The user most likely exists: add the permission, grant admin consent, then re-authenticate.
- `NOT_AUTHENTICATED` — No valid credential
- `BACKEND_ERROR` — Graph error

---

### aifs_resolve_site

**onedrive only (2.0.1+); not a `BackendAdapter` contract operation.** An executor tool create-org uses to turn a SharePoint site URL into the ids the connection config needs. gdrive returns `UNKNOWN_TOOL`.

**Input Schema:**
```json
{
  "type": "object",
  "properties": {
    "site_url": { "type": "string", "description": "SharePoint site URL including the /sites/<name> path, e.g. https://contoso.sharepoint.com/sites/agent-index" }
  },
  "required": ["site_url"]
}
```

**Returns:**
```json
{ "site_id": "contoso.sharepoint.com,1234...,5678...", "drive_id": "b!AbC...", "site_web_url": "https://contoso.sharepoint.com/sites/agent-index", "drive_name": "Documents" }
```

**Errors:**
- `INVALID_ARGS` — Not a URL, or no `/sites/<name>` path
- `NOT_AUTHENTICATED` — No valid credential
- `BACKEND_ERROR` — Graph error (e.g. no such site)

---

## Error Response Format

All errors are returned as MCP tool errors with a structured JSON message:

```json
{
  "error": "FILE_NOT_FOUND",
  "message": "No file exists at path: /org-config.json",
  "path": "/org-config.json"
}
```

The `error` field is a machine-readable code from the error sets defined above. The `message` field is human-readable. Additional fields (like `path`) provide context.

For `AUTH_FAILED` errors, the response may include a `retryable` boolean:
```json
{
  "error": "AUTH_FAILED",
  "message": "The authorization code has expired or was already used.",
  "retryable": true
}
```

`NOT_AUTHENTICATED` errors, from any operation, carry `reason` and a top-level `needs_auth` boolean, so callers branch on one flag instead of parsing the message. When the error comes from a failed token refresh (gdrive 2.11.5+), it also carries `refresh_reason` (one of the `aifs_auth_status` reasons: `expired`, `refresh_failed`, `network_error`, `tls_or_proxy_error`, `credential_write_failed`) and `refresh_detail`, and `needs_auth` is `true` only for `expired` and `refresh_failed`:
```json
{
  "error": "NOT_AUTHENTICATED",
  "message": "Not authenticated: Token refresh failed: getaddrinfo ENOTFOUND oauth2.googleapis.com",
  "reason": "Token refresh failed: getaddrinfo ENOTFOUND oauth2.googleapis.com",
  "needs_auth": false,
  "refresh_reason": "network_error",
  "refresh_detail": "getaddrinfo ENOTFOUND oauth2.googleapis.com"
}
```
With `needs_auth: false`, don't start `aifs_authenticate`: report the problem and stop the remote part of the task. On gdrive 2.12.0 and earlier `reason` is free text here; from gdrive 2.13.0 / onedrive 2.9.0 it is the classified reason (the same value as `refresh_reason`). Branch on `refresh_reason`. A data operation that meets a busy credential lock returns `BACKEND_ERROR` with `reason: "credential_lock_busy"` and `needs_auth: false` (retry once after a few seconds; never sign in on it).

`EXTERNAL_SHARE_BLOCKED` errors (onedrive 2.7.1+, `aifs_share`) carry the backend's own explanation:
```json
{
  "error": "EXTERNAL_SHARE_BLOCKED",
  "message": "Your organization's sharing settings don't allow sharing with people outside the organization",
  "path": "/shared/library/doc-1",
  "subject": "someone@example.com",
  "reason": "Sharing is not allowed for external users.",
  "graph_status": 403,
  "graph_code": "accessDenied/notAllowed",
  "policy_inferred": false
}
```
`reason` is Graph's message (or `null`), `graph_status` the HTTP status and `graph_code` Graph's error code(s), `/`-joined. `policy_inferred: true` means Graph refused with only a generic error (`sharingFailed`, "There was a problem sharing") and no policy wording, so the external-sharing policy is the likely cause, not a certain one: word it as "usually the tenant's external-sharing setting". Other OneDrive permission errors (`ACCESS_DENIED`, `INVALID_SUBJECT`, `BACKEND_ERROR`) include Graph's status, code and message in `message` (onedrive 2.7.1+).

`INVALID_ARGS` for an argument a tool doesn't take (gdrive 2.13.0+, onedrive 2.9.0+; § "Argument checking") names it, the suggestion and the accepted arguments:
```json
{
  "error": "INVALID_ARGS",
  "message": "aifs_list doesn't take `recurse` (did you mean `recursive`?). It takes: path, recursive.",
  "tool": "aifs_list",
  "unknown": ["recurse"],
  "accepted": ["path", "recursive"],
  "suggestions": { "recurse": "recursive" }
}
```
An `aifs_write_batch` entry adds `index`. Arguments that aren't a JSON object give `tool` and `got`.

`DUPLICATE_FILE` (gdrive 2.13.0+) carries `path`, `folder`, `name`, `ours` (this write's id) and `others`; the write landed.

`REVISION_CONFLICT` (gdrive 2.13.0+, onedrive 2.9.0+) adds `stage`, `reason`, `our_write_current`, `restored` and the revision fields listed under § "aifs_write"; `our_write_current: true` means the change is already in the file and must not be re-applied.

A 403 for rate-limit, quota or file-limit reasons is `BACKEND_ERROR` with `reason` (the backend's reason, e.g. `storageQuotaExceeded`); only a permission 403 is `ACCESS_DENIED`. The backend's reason is read with the shared library's `errorReason(err)` (Drive's `errors[0].reason`, Graph's `error.code`). An error the adapter didn't wrap goes through the shared library's `responseForUnknownError`: a permission 403 is `ACCESS_DENIED`, another 403 `BACKEND_ERROR` with `reason`, a 401 `NOT_AUTHENTICATED` (`reason: "expired"`, `needs_auth: true`), anything else `BACKEND_ERROR` (shared library 2.4.0).

## Argument checking

Shared library 2.4.0 (`checkArgs`, `src/arg-check.js`); gdrive 2.13.0+, onedrive 2.9.0+ (O25, CI-036). Each executor checks a call's arguments against its own table (`src/tool-args.mjs`) **before** configuration, sign-in or any network call, so a misspelt call costs nothing and fails the same way signed in or out.

- **Refused** (`INVALID_ARGS`, exit 1, nothing sent to the backend): a top-level argument the tool doesn't take; a key in an `aifs_write_batch` entry other than `path`, `content`, `content_file`, `encoding`; arguments that aren't a JSON object. The message names the argument, a suggestion when there is a likely one (a known confusion such as `query` → `name_contains`, a case difference, a prefix, or a name within a small edit distance; never a name the tool doesn't take) and the arguments the tool takes.
- **Accepted:** every argument a tool defines, including those the contract defines but an adapter doesn't act on (`aifs_share.inherit` on OneDrive); `aifs_resolve_identity`'s aliases on OneDrive.
- **Warned, for one release:** arguments an older core or collection version an org may still run is known to send are listed in the adapter's `WARN_ONLY_ARGS`; they keep the stderr warning "ignored unknown argument … From {next adapter version} this argument is refused" and the call runs. The list shipped empty with gdrive 2.13.0 / onedrive 2.9.0 (the survey of released versions found none).
- **Unchanged:** missing required arguments, unknown tools (`UNKNOWN_TOOL`), argument values, and the stderr warning when `aifs_write` gets more than one content source. There is no switch to turn the check off.
- **A fault in the checker never fails the call:** `checkArgs` returns `{ error: null, warnings: [], skipped: "<message>" }` and the executor writes `aifs-exec: warning: argument check skipped (<message>)` to stderr.

## Token Management

OAuth-based adapters (Google Drive, OneDrive) must handle token lifecycle transparently so that members never encounter auth prompts during normal use after their initial setup.

### Token Storage

Credentials are stored as JSON at `{credential_store}/{backend}.json` (e.g., `.agent-index/credentials/gdrive.json` relative to the project root). The file contains the full token set: `access_token`, `refresh_token`, `expiry_date`, `token_type`, and any backend-specific fields.

### Silent Token Refresh

Access tokens are short-lived (typically 1 hour for Google). Adapters must handle refresh transparently:

1. **Library-level auto-refresh:** The OAuth client library (e.g., `google-auth-library`) automatically refreshes expired access tokens when a valid refresh token is present. Adapters should enable this by setting credentials on the client during initialization.

2. **Persistence on refresh:** Adapters must listen for token refresh events (e.g., the `tokens` event on Google's `OAuth2Client`) and write the new tokens to the credential file immediately. This ensures refreshed tokens are available to subsequent invocations. The listener must merge new tokens with existing ones to preserve the refresh token (refresh events may only include the new access token and expiry).

3. **Retry on 401:** Despite library-level auto-refresh, edge cases (race conditions, clock skew, stale cached tokens) can produce 401 errors. Adapters must wrap all backend API calls with a retry mechanism that catches 401 errors, attempts a manual token refresh, and retries the operation exactly once. If the retry also fails, the error propagates.

### Refresh Token Validity

Refresh tokens are long-lived but can be revoked by the user, the admin, or the identity provider. When a refresh token is invalid, the adapter should throw `NotAuthenticatedError('expired')`, which signals Claude to guide the member through re-authentication via `aifs_authenticate`. A refresh that fails for any other reason must not be reported as `expired`: classify it as § "aifs_auth_status" lists and set `needs_auth` accordingly (§ "Error Response Format").

For Google OAuth apps in "testing" status (not verified), refresh tokens expire after 7 days. Production-verified apps have indefinite refresh tokens. Admins should verify their OAuth app to avoid weekly re-authentication.

## Path Conventions

- All paths are relative to the remote filesystem root
- Paths use forward slashes regardless of backend
- Paths start with `/`
- No trailing slashes on directory paths
- The root path is `/`
- Backend adapters handle mapping logical paths to backend-native identifiers (e.g., Google Drive file IDs, S3 object keys)
- Instead of a path, any tool's `path` can be an **id anchor**, described below. `aifs_search`'s `scope` can be one on onedrive only: gdrive requires an absolute path (`/...`) and returns `INVALID_SCOPE` otherwise

### ID anchors

An id anchor addresses an item by its backend id. Org locations (`/org-config.json`, `/members-registry.json`, `/shared/...`, `/{collection}/...`) are addressed by plain path on every backend (§ "Org Path Resolution"); id anchors are for items a plain org path can't reach, such as content shared from another member's drive. The `id` value is what `aifs_stat` returns.

| Form | Means | gdrive | onedrive |
|---|---|---|---|
| `id:{id}` | the item itself | Yes. Drive ids are global, so it resolves wherever the item lives. | Yes. Looked up on the caller's **own** OneDrive (`/me/drive`) first, then the site drive; see below. |
| `id:{id}/a/b` | a path below that folder | Yes | Yes, same drive as `id:{id}` |
| `id:{drive_id}:{id}` (`/a/b` optional) | the item on that specific drive (cross-drive) | **No.** The whole `{drive_id}:{id}` is read as one id, so the lookup fails. Use `id:{id}`. | Yes, on that drive, with no fallback |

The `id:` prefix is required. A bare `{id}/child` is read as a literal path. Drive ids and item ids contain no `:` or `/`, so the first `:` after `id:` separates the qualified form from the bare one.

**onedrive bare-id retry on the site drive (2.7.1+, finding 63).** On onedrive a bare `id:{id}` means the caller's own OneDrive, but org items (org-config, collection folders) live in the SharePoint site drive. So when the connection has a configured drive and the item isn't on `/me/drive` (404 or `itemNotFound`), the adapter retries once on the configured site drive and, if it is found there, keeps using the site drive for that id for the rest of the process. It never falls back the other way, never applies to absolute paths or to `id:{drive_id}:{id}`, and never re-points the drive-relative aliases `id:root`, `id:approot` or `id:special/...`, which always mean the caller's own drive. Any other error on the first lookup (auth, throttling) leaves the anchor on `/me/drive`. This is a safety net: callers on onedrive should address org files by path (core `runtime-reference.md` § "Addressing: Owned Content and Sharing").

## Org Path Resolution

Shared library 2.3.0 (adapters gdrive 2.12.0, onedrive 2.8.0; core 4.2.0; Core Improvements CI-025). Callers address the org's locations **by plain path on every backend**: `/org-config.json`, `/members-registry.json`, the shared root (`/shared`, or org-config `paths.shared_root` when customised), and `/{collection}` for each installed collection. The executor resolves them for the signed-in member whether or not they can enumerate the drive root.

**The map.** Built only from org-config (read as `id:{org_config_id}` on Google Drive, `/org-config.json` on OneDrive) plus the local `org_config_id`:

| Plain prefix | Id from |
|---|---|
| `/org-config.json` | local `agent-index.json` `remote_filesystem.connection.org_config_id` |
| `/members-registry.json` | org-config `resource_ids.members_registry` |
| shared root | org-config `resource_ids.shared_root` |
| `/{name}` | each `installed_collections[]` entry's `folder_id` |

Entries without an id are absent. Each folder is checked to be in the org's drive (`stat` → `drive_id`); one outside it is dropped and reported on stderr. A collection name that collides with the shared root, `org-config.json` or `members-registry.json` is dropped. The first path segment is matched case-insensitively and rewritten to the map's spelling.

**The local file** `{credential_store}/org-map.json` (`schema`, `backend`, `drive_id`, `org_config_id`, `org_config_revision`, `built_at`, `shared_prefix`, `prefixes`, `misses`) is used only when `schema`, `backend`, `drive_id` and `org_config_id` match the install. It is rebuilt when absent; when a call names a top-level entry the map lacks and org-config's revision has changed (a miss is remembered per revision); and when a mapped read, exists, stat, list, search, get_permissions or stat_batch returns not found and org-config's revision has changed, in which case the call is retried once. There is no time-based expiry.

**Applying it.** Before each call that names a plain top-level path, the executor seeds the adapter: Google Drive puts the prefixes in its path cache (a prefix whose id changed first purges every entry cached under it), so resolution walks from the seeded folder and never queries the drive root; OneDrive registers the org's item ids on the site drive, so a bare `id:` for an org item skips the own-drive probe. Results under a plain scope come back as plain paths.

**Never fails a call.** With no usable map (no `org_config_id`, as during create-org before it is stamped; org-config unreadable; offline) the call runs exactly as without the resolver, and stderr says `aifs: org map unavailable (<reason>); paths resolved without it`.

**Unchanged:** `id:` addresses pass through untouched. A top-level name that isn't in the map (for example `/CLAUDE.md`) resolves as before, through the adapter's in-drive lookup. `aifs_delete` on a mapped prefix itself fails with `PROTECTED_ORG_PATH`.

**Saved path lookups.** The executor also keeps the path lookups it made in `{credential_store}/path-cache.json` (`schema` 2, the drive scope, the time of its first save, the entries; shared library 2.4.0 `path-cache.js`, used by both adapters from gdrive 2.13.0 / onedrive 2.9.0). It is written only when a call changed it, and it expires 30 minutes after its **first** save, however often it is updated, after which the next call starts with an empty cache. A file of another schema or drive scope (including onedrive 2.8.0's, which had none) is discarded once.

**Session state (same release).** `aifs_auth_status` adds `bootstrap` (`ready` | `needs_auth` | `needs_setup`), `member_hash` and, when not ready, `bootstrap_reason`, computed from local files; the signed-in email is saved to `{credential_store}/identity.json`. `aifs_authenticate` with `action: "start"` returns the sign-in already in progress (`reused: true`) when one under 10 minutes old exists (`{credential_store}/pending-auth.json`); `force: true` starts over. (Shared library 2.4.0 extends both: § "aifs_auth_status" and § "aifs_authenticate".)

## Backend Adapter Contract

Each backend adapter must implement the following interface. **Contract version 2.0** adds five access-control methods, a `search` method, and an `ifRevision` parameter to `write`. Adapters declare which contract version they implement via the `contract_version` field in their `adapter.json` (§ "Adapter Manifest").

```typescript
interface BackendAdapter {
  // Lifecycle
  initialize(connection: object, credentialStore: string): Promise<void>;

  // Contract metadata
  readonly contractVersion: string;     // e.g., "2.0.0"

  // Auth
  getAuthStatus(): Promise<AuthStatus>;
  // Deprecated (shared library 2.4.0): they throw. Sign-in goes through the
  // library's startSignIn / completeSignIn, which call the hooks below.
  startAuth(): Promise<AuthStartResult>;
  completeAuth(authCode: string): Promise<AuthCompleteResult>;

  // Sign-in hooks (shared library 2.4.0; OAuth-based adapters)
  readonly signInProvider: { backend: string; service: string; account: string };  // e.g. gdrive, "Google Drive", "Google"
  createSignIn(opts: { fresh: boolean; state: string }): Promise<{ auth_url: string; state: string; code_verifier?: string }>;
  signInSecrets(record: PendingSignIn): Promise<{ state: string; code_verifier: string } | null>;
  exchangeCode(opts: { code: string; code_verifier: string }): Promise<{ user_identity: string }>;  // called with the credential lock held; must not take it
  clearSignInSecrets(): Promise<void>;
  withCredentialLock<T>(fn: () => Promise<T>): Promise<T>;

  // File operations (v2.0: write returns revision; stat includes revision)
  read(path: string): Promise<{ content: string; revision: string | null }>;
  write(path: string, content: string, options?: WriteOptions): Promise<{ revision: string | null }>;
  list(path: string, recursive: boolean): Promise<DirectoryEntry[]>;
  exists(path: string): Promise<ExistsResult>;
  stat(path: string): Promise<FileMetadata>;     // FileMetadata includes `revision` in v2.0
  delete(path: string): Promise<void>;
  copy(source: string, destination: string): Promise<void>;

  // Search (v2.0+)
  search(query: SearchQuery): Promise<SearchResult>;

  // Access control (v2.0+)
  share(path: string, subject: string, role: Role, options?: ShareOptions): Promise<ShareResult>;
  unshare(path: string, subject: string): Promise<{ unshared: boolean }>;
  getPermissions(path: string, options?: GetPermissionsOptions): Promise<PermissionList>;

  // Optional. Adapters whose backend has no transferable ownership omit this method entirely.
  transferOwnership?(path: string, newOwner: string): Promise<TransferResult>;

  // Optional batch ops (aifs_write_batch / aifs_stat_batch). Advertise them as
  // "writeBatch" / "statBatch" in supported_operations. The executor resolves
  // content_file before calling writeBatch, so entries always carry content.
  writeBatch?(entries: Array<{ path: string; content: string }>, options?: WriteOptions): Promise<WriteBatchResult>;
  statBatch?(paths: string[]): Promise<StatBatchResult>;
}

interface WriteOptions {
  ifRevision?: string;     // Reject with REVISION_CONFLICT if current revision differs.
  encoding?: 'utf8' | 'base64';
}

interface SearchQuery {
  scope: string;
  type?: 'folder' | 'file' | 'any';
  nameContains?: string;
  maxResults?: number;
}

interface SearchResult {
  results: Array<{ path: string; type: 'folder' | 'file'; name: string; owner?: string; modified?: string }>;
  truncated: boolean;
}

type Role = 'reader' | 'commenter' | 'writer';

interface ShareOptions {
  inherit?: boolean;     // Default true; false applies as explicit override below parent inheritance
}

interface ShareResult {
  shared: boolean;
  permissionId: string | null;
}

interface GetPermissionsOptions {
  includeInherited?: boolean;     // Default true
}

interface PermissionList {
  permissions: Array<{
    subject: string;
    role: Role;
    permissionId: string | null;
    inheritedFrom: string | null;
    grantedDate: string | null;
  }>;
  // Listing version 2 (shared library 2.4.0): the result also carries listing_version,
  // visible, reason / message (when hidden), path, item_id, drive_id, parent,
  // caller_can_edit, partial_permissions (when hidden), and per entry subject_type,
  // backend_role, backend_role_name, inherited, inherited_from_id, inherited_via
  // (§ "aifs_get_permissions"). Build it with permissions.js listingVisible / listingHidden.
}

interface PendingSignIn {   // {credential_store}/pending-auth.json, schema 2 (shared library 2.4.0)
  schema: 2;
  backend: string;
  status: 'pending' | 'completed' | 'failed';
  created: number;          // ms; the sign-in (and its listener) lives 10 minutes from here
  link: string;             // the sign-in link (responses call it auth_url)
  state: string;            // 32 random bytes, base64url
  code_verifier?: string;   // gdrive only; OneDrive keeps its verifier in its own files
  flow: 'loopback' | 'paste';
  listener: { pid: number | null; stop_token: string; started: number; port: number } | null;
  install_key: string;      // 16 hex of sha256(resolved credential_store path)
  user_identity: string | null;
  error: string | null;
}

interface TransferResult {
  transferred: boolean;
}

interface WriteBatchResult {
  total: number;
  succeeded: number;
  failed: number;
  // From gdrive 2.13.0 / onedrive 2.9.0 a success entry may carry guard_check, duplicates and
  // superseded_by, and a failure entry's error carries the error's details (e.g. ours / others,
  // folder / action, restored / our_write_current).
  results: Array<{ path: string; success: boolean; revision?: string | null; error?: { code: string; message: string; [detail: string]: unknown } }>;
}

interface StatBatchResult {
  total: number;
  results: Array<{ path: string; exists?: boolean; id?: string; name?: string; size?: number | null; mimeType?: string; md5?: string | null; revision?: string | null; success?: false; error?: { code: string; message: string } }>;
}
```

Adapters throw typed errors (e.g., `FileNotFoundError`, `NotAuthenticatedError`, `RevisionConflictError`, `InvalidSubjectError`, `NotImplementedError`) which the executor translates into the standard error response format.

### Adapter Manifest

Each adapter package's `adapter.json` declares the contract version it implements and which optional methods and write features it supports. Keys are snake_case. Operation names in `supported_operations` are the method names of the `BackendAdapter` interface. An excerpt, with the values gdrive 2.11.4 ships:

```json
{
  "name": "agent-index-filesystem-gdrive",
  "version": "2.11.4",
  "backend_id": "gdrive",
  "contract_version": "2.0.0",
  "supported_operations": [
    "read", "write", "list", "exists", "stat", "delete", "copy",
    "share", "unshare", "getPermissions", "search", "transferOwnership",
    "writeBatch", "statBatch"
  ],
  "write_supports_if_revision": true,
  "write_supports_content_file": true,
  "write_supports_content_stdin": true
}
```

`write_supports_content_file` and `write_supports_content_stdin` say the adapter's executor accepts those `aifs_write` content sources (§ "aifs_write"). They describe the executor, not the adapter: the `BackendAdapter` `write` method always receives content.

Adapters that ship a partial v2.0 implementation (e.g., not yet implementing `share`/`unshare`) declare `contract_version: "1.0.0"` and let consumers know not to call the missing ops. The executor uses the manifest to surface clear `NOT_IMPLEMENTED` errors when a consumer attempts an unsupported op rather than letting the call fail mysteriously inside the adapter.


### Additional Adapter Requirements

**Sign-in listener (OAuth-based adapters; shared library 2.4.0, replacing the in-process 5-minute callback server).** Outside a sandbox (`isSandboxedEnv()`: `AIFS_SANDBOXED`, `COWORK` / `COWORK_SESSION`, `CI`, a `/sessions/` working directory), `startSignIn` starts a detached listener: the adapter's own executor run with `--aifs-auth-listener` (each executor passes its own file as `listenerEntry`; the library's MCP entry passes none and always uses the paste flow). The executor enters listener mode before any argument check or org-map work, after initialising the environment (proxy dispatcher), loading the config and initialising the adapter. No secret is passed on the command line or in the environment: the listener reads the pending record from the credential folder.
- It binds `127.0.0.1:3939` and treats any path carrying `code`, `state` or `error` as a sign-in reply (both registered apps redirect to `localhost:3939`: gdrive `/callback`, onedrive `/`). A reply whose `state` doesn't match is answered with a "Different sign-in" page and used for nothing; a matching `error` marks the record `failed` and the listener keeps waiting; a matching `code` is exchanged under the credential lock (the record is marked `completed` inside the lock, so a paste of the same reply never exchanges the code twice).
- `GET /aifs-listener-status` returns `{ "listener": "aifs-signin", "install_key", "state_digest", "pid", "expires" }` (no secret); `POST /aifs-listener-stop` with header `X-Aifs-Stop: {stop_token from the record}` stops it (204; a wrong token is 403). Anything else without reply parameters is 404.
- It lives exactly as long as the record it serves (10 minutes from the sign-in's start, also when restarted) and exits when the record is completed, cleared or replaced.
- **One port per computer.** A start probes the port: free → start a listener; our own listener for this sign-in → reuse it; held by anything else (another install's listener, an older adapter's in-process server, another program) → paste flow with `port_busy: true`. A listener is stopped only through its stop request, or killed only when its own status reports the pid the record holds.
- **Whole address only.** `complete` accepts only an address (or query string) with `code` and `state`; see § "aifs_authenticate".
- Diagnostics go to `{project_dir}/.agent-index/auth-listener.log`, outside the credential folder, and never contain a code, verifier, state or token.

**Token refresh persistence (OAuth-based adapters):** `initialize()` must set up a listener for token refresh events and persist refreshed tokens to the credential file. See the Token Management section above.

**401 auto-retry:** All backend API calls must be wrapped with retry logic that catches 401 (unauthorized) errors, attempts a token refresh, and retries the operation once. This is transparent to the caller.

**Specific error detection in `exchangeCode()` (was `completeAuth()`):** When the token exchange fails, detect specific error types and throw `AuthFailedError` with appropriate details:
- `invalid_grant` (expired or already-used auth code) → `{ retryable: true }`
- `redirect_uri_mismatch` (configuration error) → `{ retryable: false }`
- Other errors → generic `AuthFailedError` with the backend's error message

## Adapter Packaging

How an adapter repository is laid out and built. This section replaces `agent-index-meta-docs/filesystem-adapter-spec.md` (CI-012). How a built adapter reaches an org and its members, and how it is updated, is distribution, owned by core: `admin-distribution.md` § "Distribution: backend-first (Release C — the current model)" and § "Release procedure (admin-side)". In short: the adapter's maintainers build it (§ "Build") and release it with the bundle committed. An org never rebuilds it: the org admin's setup (create-org) clones the adapter repository at its release tag, verifies the committed bundle's checksum and stages it into the org's bootstrap zip. Members receive it from that zip and through `@ai:update`, never from GitHub.

### Repository layout

```
agent-index-filesystem-{backend}/
├── adapter.json              # Adapter manifest (below)
├── package.json              # Source dependencies and the build scripts
├── package-lock.json
├── .gitignore                # node_modules/ (dist/ is committed)
├── .gitattributes            # LF everywhere; dist/ bundle and wrapper pinned to LF
├── README.md, LICENSE
├── scripts/
│   └── build.js              # npm run build
├── src/
│   ├── exec.mjs              # On-demand executor entry point (routeToolCall)
│   ├── aifs-exec.sh          # Shell wrapper (copied to dist/ by the build)
│   ├── index.js              # MCP server entry (not used by the on-demand executor)
│   └── adapters/
│       ├── {backend}.js      # BackendAdapter implementation
│       └── {backend}.test.js # node --test
└── dist/                     # Built output, committed: this is what ships
    ├── aifs-exec.bundle.js
    └── aifs-exec.sh
```

`dist/` is committed and is the distribution artifact; `src/aifs-exec.sh` and `dist/aifs-exec.sh` are identical. `.gitattributes` forces LF so the committed bundle and wrapper keep the bytes their checksum was computed over on every host OS.

### Manifest fields

The full `adapter.json` field list (the excerpt in § "Adapter Manifest" shows the contract fields):

| Field | Description |
|---|---|
| `name` | `agent-index-filesystem-{backend_id}` |
| `display_name` | Human-readable name shown during org setup |
| `version` | Semver version of the adapter |
| `description` | Release notes by version, newest first |
| `author`, `license` | Author or organization; license identifier |
| `core_version` | Minimum compatible `@agent-index/filesystem` version |
| `contract_version` | The `BackendAdapter` contract version implemented (§ "Adapter Manifest") |
| `supported_operations` | Implemented `BackendAdapter` methods |
| `supported_operations_pending` | Methods declared but not yet implemented (an empty array on current adapters) |
| `write_supports_if_revision`, `write_supports_content_file`, `write_supports_content_stdin` | Write features (§ "Adapter Manifest") |
| `backend_id` | Short id used in `agent-index.json` `remote_filesystem.backend`: `gdrive` or `onedrive` |
| `auth_method` | `oauth2` (both current adapters) |
| `connection_schema` | The connection fields the admin provides at org setup, each with `type`, `required` and `description`. gdrive: `client_id`, `client_secret`, `drive_id`, `root_folder_id`, `all_members_group`. onedrive: `tenant_id`, `client_id`, `site_id`, `drive_id`, `all_members_group` (public client with PKCE, no secret). |
| `required_domains` | Hosts the adapter must reach at runtime, used for network-allowlist checks. Wildcards are allowed (onedrive: `*.sharepoint.com`, `*-my.sharepoint.com`). |
| `required_domains_note` | Optional explanation of the domains (onedrive) |
| `node_min_version` | Minimum Node.js version (`18.0.0`) |
| `exec_bundle_entry` | `dist/aifs-exec.bundle.js` |
| `exec_shell_wrapper` | `dist/aifs-exec.sh` |
| `bundle_built_at` | ISO 8601 UTC time of the last build; written by the build |
| `exec_bundle_checksum` | `sha256:<hex>` of `dist/aifs-exec.bundle.js`; written by the build |

### Exec bundle

`dist/aifs-exec.bundle.js` is a single ES-module file built by esbuild from `src/exec.mjs` (`--platform=node --target=node18 --format=esm`, with a `createRequire` banner). It inlines every dependency, including `@agent-index/filesystem` (a `file:../agent-index-filesystem` dependency, so building needs a sibling clone of this repo) and the backend SDK, so at runtime it needs only Node.js: no `npm install`, no package resolution. It runs one `aifs_*` call per process: reads the config, runs the tool, prints JSON to stdout, exits. A path cache persisted in the credential store saves backend lookups between calls.

### Shell wrapper

`aifs-exec.sh <tool_name> '<json_args>'` (or `--help`):
- **Config:** `AIFS_CONFIG_PATH` if set; otherwise walk up from the wrapper's directory for `agent-index.json`; otherwise the first `$HOME/mnt/*/agent-index.json` (Cowork mounts).
- **Bundle:** `aifs-exec.bundle.js` in the wrapper's directory (installed layout, `mcp-servers/filesystem/`); otherwise `../dist/aifs-exec.bundle.js` (source repo); otherwise `exec.mjs` in the same directory (development).
- Neither found: prints `{"error":"CONFIG_ERROR",…}` or `{"error":"EXEC_ERROR",…}` and exits 1. Otherwise it runs `node --no-deprecation --no-warnings` on the bundle and exits with its code.

### Build

`npm run build` (`scripts/build.js`):
1. `npm run build:exec`: esbuild writes `dist/aifs-exec.bundle.js`.
2. Computes the bundle's SHA-256.
3. Copies `src/aifs-exec.sh` to `dist/aifs-exec.sh`.
4. Stamps `adapter.json`: `bundle_built_at` and `exec_bundle_checksum` (`sha256:<hex>`).

Commit `dist/` and `adapter.json` together. `npm test` runs `node --test` on the adapter tests.

### Integrity rule

`exec_bundle_checksum` must equal `sha256:` followed by the SHA-256 of the committed `dist/aifs-exec.bundle.js` as Git stores it: the git-blob (LF) bytes, `git show HEAD:dist/aifs-exec.bundle.js`. Never hash a working-tree copy: a Windows checkout converts LF to CRLF and changes the hash (create-org, ms-install-6). The bundle must also pass `node --check`. Release tooling enforces it (developer collection: `release-prep` and preflight Check 14), and every install path verifies it before deploying a bundle (create-org, edit-org, `apply-updates` Phase 3): a mismatch aborts; it is never retried or ignored.

---

## Contract changelog

Changes to this specification that don't change the contract version. None of them requires an adapter to change, except where an entry says the adapter-facing `BackendAdapter` interface changed (2026-12, part A).

- **2026-10-15:** `aifs_write`'s input schema changed from `"required": ["path", "content"]` to `path` plus exactly one of `content`, `content_file` or `content_stdin` (`oneOf`). This is a schema change, though it describes behaviour every gdrive executor since 2.6.0 already had: the executor resolves the extra sources before calling `write`, so the `BackendAdapter` contract is unchanged. (First published in agent-index-filesystem#1, 2026-09-30.)
- **2026-10-15:** documented `aifs_write_batch` and `aifs_stat_batch` (gdrive 2.9.0+) as optional operations, with their `BackendAdapter` methods `writeBatch` / `statBatch`.
- **2026-10-15:** the Adapter Manifest example now uses the snake_case keys real `adapter.json` files use, and shows `write_supports_content_file` / `write_supports_content_stdin`.
- **2026-10-17 (adapters for core 4.0.1):** documented what gdrive 2.11.5 and onedrive 2.7.1 added. `aifs_auth_status` gains the `reason` values `refresh_failed`, `network_error`, `tls_or_proxy_error` and `credential_write_failed` and a `detail` field (gdrive); `NOT_AUTHENTICATED` documents `needs_auth`, `refresh_reason` and `refresh_detail`; `aifs_share` gains the result fields `external` and `invitation_sent` and the error `EXTERNAL_SHARE_BLOCKED` with `reason`, `graph_status`, `graph_code` and `policy_inferred` (onedrive). The batch operations note onedrive 2.6.0+. All additive: callers that ignore the new fields and values behave as before, except that a caller treating every `authenticated: false` as "sign in again" should now check `reason`.
- **2026-10-20 (CI-014):** documented behaviour the adapters already have. Path Conventions gains § "ID anchors" (`id:{id}`, `id:{id}/rel`, `id:{drive_id}:{id}`, which gdrive doesn't accept) and onedrive 2.7.1's bare-id retry on the site drive (finding 63). `aifs_read` gains the `encoding` input (gdrive 2.11.3), § "Read integrity" (gdrive 2.11.6's size and md5 check, bug 733b) and the `AIFS_READ_UNRELIABLE` error. `aifs_stat` documents `id`, `drive_id` and `web_url` (and onedrive's `is_dir`). `aifs_delete` documents gdrive's Shared Drive trash fallback. New sections for the onedrive-only `aifs_resolve_identity` and `aifs_resolve_site`. No adapter changes.
- **2026-10-21 (CI-012):** new § "Adapter Packaging" (repository layout, the full manifest field list, the exec bundle, the shell wrapper, the build and the integrity rule), replacing `agent-index-meta-docs/filesystem-adapter-spec.md`; distribution is left to core `admin-distribution.md`. § "aifs_write" notes the onedrive executor has accepted `content_file` / `content_stdin` since 2.0.1. No adapter changes.
- **2026-10-28 (shared library 2.3.0, adapters gdrive 2.12.0 / onedrive 2.8.0, CI-025):** new § "Org Path Resolution": plain paths for org locations on every backend, resolved by the executor from org-config; `aifs_auth_status` `bootstrap` / `member_hash`; `aifs_authenticate` start reuse and `force`; `aifs_delete` `PROTECTED_ORG_PATH`; OneDrive reads check the body size (`AIFS_READ_UNRELIABLE`, `reason: size_mismatch`). The executor does this, so the `BackendAdapter` contract is unchanged except for the optional `seedOrgPrefixes(prefixes)` method.
- **2026-12 (shared library 2.4.0, gdrive 2.13.0, onedrive 2.9.0, part A: signing in; core 4.3.0):** `aifs_auth_status` adds `auth_reason` and `saved_identity`, the `reason` `credential_lock_busy`, and `needs_auth` on every not-signed-in answer; `bootstrap` is `ready` (or `needs_setup` with no workspace) for a busy or unreachable sign-in with a saved identity, and `needs_auth` / `identity_unknown` with `auth_reason` without one (the rule lives in the shared library's `bootstrapState` / `authStatusResponse`). A 5xx or 429 from the sign-in server is `network_error`. `aifs_authenticate complete` accepts only a redirect address (or its query string) carrying `code` and `state`; start and complete responses add `flow`, `port_busy` and `member_message`, and refusals are `AUTH_FAILED` with `reason` (`whole_url_required`, `state_mismatch`, `no_pending_sign_in`, `code_missing`, `provider_error`, `pending_not_saved`), `pending_kept`, `auth_url` when kept, `retryable` and `member_message`. The pending sign-in record is schema 2 (stores the link as `link`, so an older adapter ignores it after a rollback). The in-process 5-minute callback server is replaced by the detached sign-in listener (§ "Additional Adapter Requirements"): port-3939 rules, whole-address rule, `.agent-index/auth-listener.log`. The tool contract version (`contract_version: "2.0.0"`) is unchanged: no tool or argument is added or removed. The **adapter-facing** `BackendAdapter` interface does change: `startAuth()` / `completeAuth()` are deprecated (they throw; the library's MCP entry no longer calls them) and the sign-in hooks `signInProvider`, `createSignIn`, `signInSecrets`, `exchangeCode`, `clearSignInSecrets` and `withCredentialLock` are added; sign-in goes through the library's `startSignIn` / `completeSignIn` (`src/sign-in.js`).
- **2026-12 (shared library 2.4.0, gdrive 2.13.0, onedrive 2.9.0, part E: write safety and the executor):** `aifs_read` with `encoding: "base64"` returns the `base64:` form on both adapters (onedrive 2.9.0+). `aifs_write`: a guarded write to a deleted or trashed file is `REVISION_CONFLICT` (`reason: "file_missing"`); gdrive checks a guarded write after the upload too and restores another writer's version on a conflict (`stage: "after_write"`, `restored`, `our_write_current`, the revision fields), or reports `guard_check: "unconfirmed"` on success; new success fields `duplicates`, `superseded_by`; new error `DUPLICATE_FILE`; a refused create is `ACCESS_DENIED` with `folder` and `action: "create"`; `AIFS_WRITE_VERIFY_FAILED` gains `reason: "superseded_before_retry"` / `"unverifiable"`; the `content_file` + `encoding: "base64"` rule (finding 145) is stated. `aifs_get_permissions` returns listing version 2 (`listing_version`, `visible`, `parent`, `caller_can_edit`, per-entry `subject_type`, `backend_role`, `backend_role_name`, `inherited`, `inherited_from_id`, `inherited_via`), and a refused listing is `visible: false` instead of `ACCESS_DENIED`. A 403 for rate-limit, quota or file-limit reasons is `BACKEND_ERROR` with `reason` (shared `classify403`). New § "Argument checking": an argument a tool doesn't take is refused with `INVALID_ARGS` (`tool`, `unknown`, `accepted`, `suggestions`, `index`). § "Org Path Resolution" documents `path-cache.json` (written only when changed; 30 minutes from its first save). The `BackendAdapter` contract is unchanged except that `getPermissions` results gain the version-2 fields and adapters should construct them with `permissions.js`; `writeBatch` failure entries carry the error's details. `contract_version` stays `2.0.0`. Shared library additions used by both adapters: `errors.js` (`CreateDeniedError`, `DuplicateFileError`, `RevisionConflictError`'s `extra`, `BackendError`'s `details`, `classify403`, `errorReason`, `responseForUnknownError`), `arg-check.js`, `path-cache.js`, `trace.js` (`AIFS_VERBOSE=1` path-resolution trace), `permissions.js`, `exec-util.js` (`stripDebugFields`).
