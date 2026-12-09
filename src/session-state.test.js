// CI-025 session state — unit tests (technical design §4, §5).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readPendingAuth, readPendingAuthAny, writePendingAuth, updatePendingAuth, clearPendingAuth, reusedAuthResponse,
  writeIdentity, readIdentity, memberHash, bootstrapState, authStatusResponse, isTransientAuth,
  TRANSIENT_AUTH_REASONS, PENDING_AUTH_MAX_AGE_MS,
} from './session-state.js';

const dir = () => mkdtemp(join(tmpdir(), 'sess-'));

const rec2 = (over = {}) => ({
  schema: 2, backend: 'gdrive', status: 'pending', created: 1000, link: 'https://x/auth?state=S',
  state: 'S', code_verifier: 'V', flow: 'paste', listener: null, install_key: '0123456789abcdef',
  user_identity: null, error: null, ...over,
});

test('pending sign-in (schema 2): round trip, reused for 10 minutes then not; clear removes it', async () => {
  const d = await dir();
  assert.equal(await readPendingAuth(d), null);
  assert.equal(await writePendingAuth(d, rec2()), true);
  assert.deepEqual(await readPendingAuthAny(d), rec2());
  assert.equal((await readPendingAuth(d, 1000 + 60_000)).link, 'https://x/auth?state=S');
  assert.equal((await readPendingAuth(d, 1000 + PENDING_AUTH_MAX_AGE_MS - 1000)).state, 'S'); // 9:59
  assert.equal(await readPendingAuth(d, 1000 + PENDING_AUTH_MAX_AGE_MS), null); // 10:00
  await clearPendingAuth(d);
  assert.equal(await readPendingAuth(d, 1001), null);
  assert.equal(await readPendingAuthAny(d), null);
});

test('pending sign-in: a 2.3.0 record is not reused; completed / failed are not reused but readable; update merges', async () => {
  const d = await dir();
  await writePendingAuth(d, { auth_url: 'https://x/auth', message: null, created: 1000 });
  assert.equal(await readPendingAuth(d, 1001), null);
  await writePendingAuth(d, rec2({ status: 'completed', user_identity: 'a@b.c' }));
  assert.equal(await readPendingAuth(d, 1001), null);
  assert.equal((await readPendingAuthAny(d)).status, 'completed');
  await writePendingAuth(d, rec2({ status: 'failed', error: 'access_denied' }));
  assert.equal(await readPendingAuth(d, 1001), null);
  assert.equal((await readPendingAuthAny(d)).error, 'access_denied');
  await writePendingAuth(d, rec2({ state: undefined }));
  assert.equal(await readPendingAuth(d, 1001), null);
  await writePendingAuth(d, rec2());
  const merged = await updatePendingAuth(d, { flow: 'loopback', listener: { pid: 5, port: 3939 } });
  assert.equal(merged.flow, 'loopback');
  assert.equal(merged.state, 'S');
  assert.deepEqual((await readPendingAuthAny(d)).listener, { pid: 5, port: 3939 });
  // a record without `created` is stamped with now
  await writePendingAuth(d, { ...rec2(), created: undefined }, 4242);
  assert.equal((await readPendingAuthAny(d)).created, 4242);
  // updatePendingAuth with no record: null
  await clearPendingAuth(d);
  assert.equal(await updatePendingAuth(d, { flow: 'paste' }), null);
  // deprecated response no longer mentions a bare code
  const r = reusedAuthResponse(rec2());
  assert.equal(r.reused, true);
  assert.equal(r.auth_url, 'https://x/auth?state=S');
  assert.doesNotMatch(r.message, /bare code/);
});

test('identity is saved lower-cased and only when it looks like an email', async () => {
  const d = await dir();
  assert.equal(await writeIdentity(d, 'unknown'), false);
  await writeIdentity(d, 'Member.Three@Agent-Index.ai');
  assert.equal(await readIdentity(d), 'member.three@agent-index.ai');
  assert.equal(memberHash('Member.Three@Agent-Index.ai'), memberHash('member.three@agent-index.ai'));
  assert.equal(memberHash('a@b.c').length, 16);
});

test('bootstrap state: needs_setup / needs_auth / ready from local files only', async () => {
  const d = await dir();
  const cfg = join(d, 'agent-index.json');
  assert.equal(bootstrapState({ configPath: cfg, authenticated: true, email: 'a@b.c' }).bootstrap, 'needs_setup');
  await writeFile(cfg, JSON.stringify({ remote_filesystem: {} }));
  assert.equal(bootstrapState({ configPath: cfg, authenticated: true, email: 'a@b.c' }).reason, 'no_backend_configured');
  await writeFile(cfg, JSON.stringify({ remote_filesystem: { backend: 'gdrive' } }));
  assert.equal(bootstrapState({ configPath: cfg, authenticated: false, email: 'a@b.c' }).bootstrap, 'needs_auth');
  assert.equal(bootstrapState({ configPath: cfg, authenticated: true, email: 'unknown' }).bootstrap, 'needs_auth');
  const s1 = bootstrapState({ configPath: cfg, authenticated: true, email: 'a@b.c' });
  assert.equal(s1.bootstrap, 'needs_setup');
  assert.equal(s1.reason, 'no_member_workspace');
  await mkdir(join(d, 'members', s1.member_hash), { recursive: true });
  await writeFile(join(d, 'members', s1.member_hash, 'member-index.json'), '{}');
  assert.deepEqual(bootstrapState({ configPath: cfg, authenticated: true, email: 'A@B.C' }), { bootstrap: 'ready', member_hash: s1.member_hash });
});

test('bootstrap state: a signed-in account that is not the agent-index email (finding 108)', async () => {
  const d = await dir();
  const cfg = join(d, 'agent-index.json');
  await writeFile(cfg, JSON.stringify({ remote_filesystem: { backend: 'onedrive' } }));
  const ws = (h) => mkdir(join(d, 'members', h), { recursive: true }).then(() => writeFile(join(d, 'members', h, 'member-index.json'), '{}'));
  const upn = 'billsalak@agentindex.onmicrosoft.com';
  // no workspace at all: the only needs_setup case
  assert.equal(bootstrapState({ configPath: cfg, authenticated: true, email: upn }).bootstrap, 'needs_setup');
  // a members/ folder without member-index.json is not a workspace
  await mkdir(join(d, 'members', 'ffffffffffffffff'), { recursive: true });
  assert.equal(bootstrapState({ configPath: cfg, authenticated: true, email: upn }).bootstrap, 'needs_setup');
  // one workspace under the agent-index email's hash: ready with that workspace, flagged
  const real = memberHash('bill@agent-index.ai');
  await ws(real);
  assert.deepEqual(bootstrapState({ configPath: cfg, authenticated: true, email: upn }), {
    bootstrap: 'ready', member_hash: real, identity_match: false,
    reason: 'signed_in_account_differs', signed_in_hash: memberHash(upn),
  });
  // the account's own workspace wins when it exists
  assert.deepEqual(bootstrapState({ configPath: cfg, authenticated: true, email: 'bill@agent-index.ai' }), { bootstrap: 'ready', member_hash: real });
  // several workspaces and no match: ready, member_hash null, list the candidates
  const other = memberHash('member.three@agent-index.ai');
  await ws(other);
  const s = bootstrapState({ configPath: cfg, authenticated: true, email: upn });
  assert.equal(s.bootstrap, 'ready');
  assert.equal(s.member_hash, null);
  assert.equal(s.reason, 'several_workspaces');
  assert.deepEqual(s.local_member_hashes, [real, other].sort());
  // local.members_root is honoured
  await writeFile(cfg, JSON.stringify({ remote_filesystem: { backend: 'onedrive' }, local: { members_root: 'ws/' } }));
  assert.equal(bootstrapState({ configPath: cfg, authenticated: true, email: upn }).bootstrap, 'needs_setup');
});

// ─── 2.4.0: a busy or unreachable sign-in is not a rejected one (D1) ───

async function install() {
  const d = await dir();
  const cfg = join(d, 'agent-index.json');
  await writeFile(cfg, JSON.stringify({ remote_filesystem: { backend: 'gdrive' } }));
  const ws = async (email) => {
    const h = memberHash(email);
    await mkdir(join(d, 'members', h), { recursive: true });
    await writeFile(join(d, 'members', h, 'member-index.json'), '{}');
    return h;
  };
  return { d, cfg, ws };
}

test('isTransientAuth: the four reasons without the flag, needs_auth false with any reason; never when authenticated', () => {
  assert.deepEqual([...TRANSIENT_AUTH_REASONS].sort(), ['credential_lock_busy', 'credential_write_failed', 'network_error', 'tls_or_proxy_error']);
  for (const r of TRANSIENT_AUTH_REASONS) assert.equal(isTransientAuth({ authenticated: false, authReason: r }), true);
  assert.equal(isTransientAuth({ authenticated: false, needsAuth: false, authReason: 'something_new' }), true);
  assert.equal(isTransientAuth({ authenticated: false, needsAuth: true, authReason: 'network_error' }), false);
  assert.equal(isTransientAuth({ authenticated: false, authReason: 'expired' }), false);
  assert.equal(isTransientAuth({ authenticated: true, needsAuth: false }), false);
});

test('bootstrap state: lock busy with a saved email resolves the workspace as usual, with auth_reason', async () => {
  const { cfg, ws } = await install();
  const busy = { authenticated: false, needsAuth: false, authReason: 'credential_lock_busy' };
  const email = 'member.three@agent-index.ai';
  // no workspace: needs_setup, never hidden by the busy lock
  assert.deepEqual(bootstrapState({ configPath: cfg, email, ...busy }), {
    bootstrap: 'needs_setup', reason: 'no_member_workspace', member_hash: memberHash(email), auth_reason: 'credential_lock_busy',
  });
  // one other workspace: ready, identity_match false
  const other = await ws('bill@agent-index.ai');
  const one = bootstrapState({ configPath: cfg, email, ...busy });
  assert.equal(one.bootstrap, 'ready');
  assert.equal(one.member_hash, other);
  assert.equal(one.identity_match, false);
  assert.equal(one.auth_reason, 'credential_lock_busy');
  // own workspace: ready
  const own = await ws(email);
  assert.deepEqual(bootstrapState({ configPath: cfg, email, ...busy }), { bootstrap: 'ready', member_hash: own, auth_reason: 'credential_lock_busy' });
  // several, none matching
  await ws('someone@agent-index.ai');
  const many = bootstrapState({ configPath: cfg, email: 'upn@tenant.onmicrosoft.com', ...busy });
  assert.equal(many.bootstrap, 'ready');
  assert.equal(many.member_hash, null);
  assert.equal(many.auth_reason, 'credential_lock_busy');
});

test('bootstrap state: transient reasons without needs_auth, unknown reason with needs_auth false, no email, rejections', async () => {
  const { cfg, ws } = await install();
  const email = 'member.three@agent-index.ai';
  const h = await ws(email);
  for (const authReason of ['network_error', 'tls_or_proxy_error', 'credential_write_failed']) {
    assert.deepEqual(bootstrapState({ configPath: cfg, authenticated: false, email, authReason }), { bootstrap: 'ready', member_hash: h, auth_reason: authReason });
  }
  assert.equal(bootstrapState({ configPath: cfg, authenticated: false, email, needsAuth: false, authReason: 'odd' }).auth_reason, 'odd');
  assert.equal(bootstrapState({ configPath: cfg, authenticated: false, email, needsAuth: false }).auth_reason, 'needs_auth_false');
  assert.deepEqual(bootstrapState({ configPath: cfg, authenticated: false, authReason: 'network_error' }), {
    bootstrap: 'needs_auth', reason: 'identity_unknown', auth_reason: 'network_error',
  });
  for (const authReason of ['expired', 'refresh_failed', 'no_credential']) {
    for (const needsAuth of [undefined, true]) {
      assert.deepEqual(bootstrapState({ configPath: cfg, authenticated: false, email, needsAuth, authReason }), { bootstrap: 'needs_auth', reason: 'not_signed_in' });
    }
  }
});

test('authStatusResponse: identity saved and used; transient status reads identity.json; saved_identity only when not authenticated', async () => {
  const { d, cfg, ws } = await install();
  const store = join(d, 'creds');
  const h = await ws('member.three@agent-index.ai');
  const signedIn = { authenticated: true, backend: 'gdrive', user_identity: 'Member.Three@agent-index.ai', expires_at: 'x' };
  const a = await authStatusResponse({ status: signedIn, credentialStore: store, configPath: cfg });
  assert.deepEqual(a, { ...signedIn, bootstrap: 'ready', member_hash: h });
  assert.equal(await readIdentity(store), 'member.three@agent-index.ai');

  const busy = { authenticated: false, backend: 'gdrive', reason: 'credential_lock_busy', needs_auth: false, detail: 'Timed out waiting' };
  const b = await authStatusResponse({ status: busy, credentialStore: store, configPath: cfg });
  assert.deepEqual(b, { ...busy, bootstrap: 'ready', member_hash: h, auth_reason: 'credential_lock_busy', saved_identity: 'member.three@agent-index.ai' });

  const rejected = { authenticated: false, backend: 'gdrive', reason: 'expired', needs_auth: true };
  const c = await authStatusResponse({ status: rejected, credentialStore: store, configPath: cfg });
  assert.equal(c.bootstrap, 'needs_auth');
  assert.equal(c.bootstrap_reason, 'not_signed_in');
  assert.equal(c.auth_reason, undefined);
  assert.equal(c.saved_identity, 'member.three@agent-index.ai');

  // no saved identity: needs_auth / identity_unknown with auth_reason, no member_hash
  const e = await authStatusResponse({ status: busy, credentialStore: join(d, 'empty'), configPath: cfg });
  assert.equal(e.bootstrap, 'needs_auth');
  assert.equal(e.bootstrap_reason, 'identity_unknown');
  assert.equal(e.auth_reason, 'credential_lock_busy');
  assert.equal(e.member_hash, undefined);
  assert.equal(e.saved_identity, undefined);
});
