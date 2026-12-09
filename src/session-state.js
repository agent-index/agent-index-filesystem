/**
 * Session state shared by both adapters' executors (CI-025, shared library 2.3.0;
 * extended in 2.4.0 for core 4.3.0, technical design part A §2.1-§2.3).
 *
 *   - Pending sign-in: the sign-in in progress, `{credential_store}/pending-auth.json`
 *     (schema 2 from 2.4.0: link, state, PKCE verifier on gdrive, flow, listener).
 *     sign-in.js reuses it for 10 minutes unless force:true.
 *   - Identity: the signed-in member's email, saved locally so later checks
 *     (and the session hook) need no network call.
 *   - Bootstrap state: ready | needs_auth | needs_setup, computed from local
 *     files only, returned by aifs_auth_status. A sign-in that is busy or
 *     unreachable (not rejected) with a saved identity resolves like a signed-in
 *     one (D1, finding 150).
 *
 * Everything here is best-effort and never throws to the caller.
 */
import { readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';

export const PENDING_AUTH_FILENAME = 'pending-auth.json';
export const IDENTITY_FILENAME = 'identity.json';
export const PENDING_AUTH_MAX_AGE_MS = 10 * 60 * 1000;
export const PENDING_AUTH_SCHEMA = 2;

/** Atomic JSON write (temp + rename). Returns { ok, error }. */
async function writeAtomicResult(path, data) {
  const tmp = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmp, JSON.stringify(data), 'utf-8');
    await rename(tmp, path);
    return { ok: true, error: null };
  } catch (error) {
    try { await unlink(tmp); } catch { /* nothing to clean up */ }
    return { ok: false, error };
  }
}

async function writeAtomic(path, data) {
  return (await writeAtomicResult(path, data)).ok;
}

async function readJson(path) {
  try { return JSON.parse(await readFile(path, 'utf-8')); } catch { return null; }
}

// ─── Pending sign-in ──────────────────────────────────────────────────

/**
 * The pending sign-in, only when it is a schema-2 record that is still
 * `pending`, carries a `state` and is younger than 10 minutes; else null.
 * A 2.3.0 record (no `schema`) is ignored, so a sign-in started on the old
 * adapter is simply started again.
 */
export async function readPendingAuth(credentialStore, now = Date.now()) {
  const p = await readPendingAuthAny(credentialStore);
  if (!p || p.schema !== PENDING_AUTH_SCHEMA || p.status !== 'pending') return null;
  if (typeof p.state !== 'string' || typeof p.created !== 'number') return null;
  if (now - p.created >= PENDING_AUTH_MAX_AGE_MS) return null;
  return p;
}

/** The raw record whatever its status or age, or null. */
export async function readPendingAuthAny(credentialStore) {
  if (!credentialStore) return null;
  const p = await readJson(join(credentialStore, PENDING_AUTH_FILENAME));
  return p && typeof p === 'object' && !Array.isArray(p) ? p : null;
}

/**
 * Write the full record atomically. A record without `created` is stamped
 * with `now`. Returns true / false.
 */
export async function writePendingAuth(credentialStore, record, now = Date.now()) {
  return (await writePendingAuthResult(credentialStore, record, now)).ok;
}

/** As writePendingAuth, returning { ok, error } so a caller can say why it failed. */
export async function writePendingAuthResult(credentialStore, record, now = Date.now()) {
  if (!credentialStore || !record || typeof record !== 'object') {
    return { ok: false, error: new Error('no credential store or record') };
  }
  const data = typeof record.created === 'number' ? record : { ...record, created: now };
  return writeAtomicResult(join(credentialStore, PENDING_AUTH_FILENAME), data);
}

/**
 * Read, merge `patch`, atomic write. Returns the merged record, or null (no record,
 * the write failed, or `expect` didn't match). `expect` = { state, status }: only
 * update when the record on disk still has that state (and, if given, status),
 * so a stale writer never overwrites a replaced or completed sign-in.
 */
export async function updatePendingAuth(credentialStore, patch, expect = null) {
  const cur = await readPendingAuthAny(credentialStore);
  if (!cur) return null;
  if (expect) {
    if (expect.state !== undefined && cur.state !== expect.state) return null;
    if (expect.status !== undefined && cur.status !== expect.status) return null;
  }
  const merged = { ...cur, ...patch };
  return (await writeAtomic(join(credentialStore, PENDING_AUTH_FILENAME), merged)) ? merged : null;
}

export async function clearPendingAuth(credentialStore) {
  // The Cowork mount can refuse deletes; overwrite with an expired record as a fallback.
  const path = join(credentialStore, PENDING_AUTH_FILENAME);
  try { await unlink(path); } catch { await writeAtomic(path, { created: 0 }); }
}

/**
 * Deprecated (2.4.0): sign-in responses now come from sign-in.js. Kept for
 * one release for callers built against 2.3.0. Accepts a 2.3.0 record
 * (`auth_url`) or a schema-2 record (`link`).
 */
export function reusedAuthResponse(pending) {
  return {
    status: 'awaiting_code',
    reused: true,
    auth_url: pending.auth_url ?? pending.link,
    message:
      'A sign-in is already in progress; this is the same link. Open it, sign in, then paste the whole ' +
      'address from the browser\'s address bar back and call aifs_authenticate with action:"complete". ' +
      'To start over instead (for example to use a different account), call action:"start" with force:true.',
  };
}

// ─── Identity ─────────────────────────────────────────────────────────

export async function writeIdentity(credentialStore, email) {
  if (typeof email !== 'string' || !email.includes('@')) return false;
  return writeAtomic(join(credentialStore, IDENTITY_FILENAME), { email: email.toLowerCase(), saved: new Date().toISOString() });
}

export async function readIdentity(credentialStore) {
  const d = await readJson(join(credentialStore, IDENTITY_FILENAME));
  return d && typeof d.email === 'string' ? d.email : null;
}

export function memberHash(email, length = 16) {
  return createHash('sha256').update(String(email).toLowerCase()).digest('hex').slice(0, length);
}

// ─── Bootstrap state ──────────────────────────────────────────────────

/** Adapter reasons meaning "the sign-in is fine but couldn't be used just now" (D1). */
export const TRANSIENT_AUTH_REASONS = new Set([
  'credential_lock_busy', 'network_error', 'tls_or_proxy_error', 'credential_write_failed',
]);

/** True when the adapter says the sign-in is fine but couldn't be used just now. */
export function isTransientAuth({ authenticated, needsAuth, authReason } = {}) {
  if (authenticated) return false;
  if (needsAuth === false) return true;
  return needsAuth === undefined && TRANSIENT_AUTH_REASONS.has(authReason);
}

/** Hashes of the local member workspaces (members/{hash}/member-index.json), sorted. */
export function localWorkspaces(installDir, membersRoot = 'members') {
  try {
    const root = join(installDir, membersRoot);
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && existsSync(join(root, e.name, 'member-index.json')))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * ready | needs_auth | needs_setup, from local state only.
 *   configPath    path to agent-index.json (AIFS_CONFIG_PATH)
 *   authenticated whether the adapter holds a usable credential
 *   email         the signed-in account (from the auth status or identity.json)
 *   needsAuth     the adapter's needs_auth flag, when it reported one
 *   authReason    the adapter's reason, when not authenticated
 *
 * A sign-in that is busy or unreachable (isTransientAuth) is not a rejected one:
 * with a saved identity the normal workspace resolution runs and the result
 * carries `auth_reason`; without one it is needs_auth / identity_unknown, with
 * `auth_reason` (D1).
 *
 * The signed-in account is the backend's (a Microsoft UPN, a Google account), which
 * need not be the member's agent-index email, so its hash can miss an existing
 * workspace (finding 108). needs_setup therefore means "no member workspace on this
 * install at all", the same rule as CLAUDE.md's fallback. When the account's hash
 * misses: one local workspace -> ready with that workspace (identity_match false);
 * several -> ready with member_hash null, to be resolved from the member's
 * agent-index email (CLAUDE.md § Identity Resolution).
 */
export function bootstrapState({ configPath, authenticated, email, needsAuth, authReason }) {
  try {
    if (!configPath || !existsSync(configPath)) {
      return { bootstrap: 'needs_setup', reason: 'no_agent_index_json' };
    }
    let cfg = {};
    try { cfg = JSON.parse(readFileSync(configPath, 'utf-8')); } catch { /* treat as unconfigured */ }
    if (!cfg?.remote_filesystem?.backend) {
      return { bootstrap: 'needs_setup', reason: 'no_backend_configured' };
    }
    const transient = isTransientAuth({ authenticated, needsAuth, authReason });
    const withReason = (r) => (transient ? { ...r, auth_reason: authReason || 'needs_auth_false' } : r);
    if (!authenticated && !transient) return { bootstrap: 'needs_auth', reason: 'not_signed_in' };
    if (!email || email === 'unknown') return withReason({ bootstrap: 'needs_auth', reason: 'identity_unknown' });
    const length = Number(cfg?.identity_resolution?.hash_length) || 16;
    const hash = memberHash(email, length);
    const installDir = dirname(configPath);
    const membersRoot = (typeof cfg?.local?.members_root === 'string' && cfg.local.members_root) || 'members';
    if (existsSync(join(installDir, membersRoot, hash, 'member-index.json'))) {
      return withReason({ bootstrap: 'ready', member_hash: hash });
    }
    const workspaces = localWorkspaces(installDir, membersRoot);
    if (workspaces.length === 0) {
      return withReason({ bootstrap: 'needs_setup', reason: 'no_member_workspace', member_hash: hash });
    }
    if (workspaces.length === 1) {
      return withReason({
        bootstrap: 'ready', member_hash: workspaces[0], identity_match: false,
        reason: 'signed_in_account_differs', signed_in_hash: hash,
      });
    }
    return withReason({
      bootstrap: 'ready', member_hash: null, identity_match: false,
      reason: 'several_workspaces', signed_in_hash: hash, local_member_hashes: workspaces,
    });
  } catch (err) {
    return { bootstrap: 'needs_setup', reason: `check_failed:${err?.message || 'error'}` };
  }
}

/**
 * The aifs_auth_status answer (2.4.0, part A §2.2): the adapter's status plus
 * the bootstrap state, so both adapters answer the same way.
 *   status          adapter.getAuthStatus()'s result
 *   credentialStore where identity.json lives
 *   configPath      agent-index.json (AIFS_CONFIG_PATH)
 * Adds `auth_reason` for a busy or unreachable sign-in, and `saved_identity`
 * (the saved email) when not authenticated and one was read.
 */
export async function authStatusResponse({ status, credentialStore, configPath }) {
  const s = status && typeof status === 'object' ? status : {};
  let email = s.user_identity && s.user_identity !== 'unknown' ? s.user_identity : null;
  let saved = null;
  if (email && credentialStore) await writeIdentity(credentialStore, email);
  if (!email && credentialStore) {
    saved = await readIdentity(credentialStore);
    email = saved;
  }
  const b = bootstrapState({
    configPath, authenticated: !!s.authenticated, email, needsAuth: s.needs_auth, authReason: s.reason,
  });
  return {
    ...s,
    bootstrap: b.bootstrap,
    ...(b.member_hash !== undefined ? { member_hash: b.member_hash } : {}),
    ...(b.reason ? { bootstrap_reason: b.reason } : {}),
    // finding 108: the signed-in account isn't always the agent-index email
    ...(b.identity_match === false ? { identity_match: false, signed_in_hash: b.signed_in_hash } : {}),
    ...(b.local_member_hashes ? { local_member_hashes: b.local_member_hashes } : {}),
    ...(b.auth_reason ? { auth_reason: b.auth_reason } : {}),
    ...(!s.authenticated && saved ? { saved_identity: saved } : {}),
  };
}
